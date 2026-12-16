import { newHookId } from "@kiko/protocol";
import { ROOT_SESSION } from "agents/harness/pi";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Layer from "effect/Layer";
import { Threads } from "../channels/Threads.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import { Artifacts } from "../storage/Artifacts.js";
import { applyTriggerToArtifactBindings } from "./artifact-living.js";
import {
  decodeManagedWebhookFilter,
  extractActionSignals,
  isManagedArtifactWebhookId,
} from "./artifact-trigger-tags.js";
import { deleteReturningChanged } from "../lib/sql.js";
import { DoSessions } from "../platform/DoSessions.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DoTasks, type WebhookDeliveryPayload } from "../platform/DoTasks.js";
import { encodeJson } from "../platform/Json.js";
import { verifyWebhookAuth } from "../security/webhook-auth.js";
import { Vault, type VaultKeyMissing } from "../storage/Vault.js";
import { Djs } from "../runtime/Djs.js";

const DEFAULT_WEBHOOK_DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_WEBHOOK_ERRORS = 200;
const MAX_WEBHOOK_DELIVERIES = 200;

function defaultWebhookSecretName(hookId: string): string {
  return `webhook_${hookId}`;
}

export interface WebhookRecord {
  readonly id: string;
  readonly name: string;
  readonly secretName: string;
  readonly filterScript: string | null;
  readonly channelId: string | null;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WebhookUpsertInput {
  /** Pass blank to mint a new canonical `hook_...` ULID; a supplied id is kept. */
  readonly id: string;
  readonly name?: string;
  readonly secretName?: string;
  readonly filterScript?: string | null;
  readonly channelId?: string | null;
  readonly enabled?: boolean;
}

export interface WebhookErrorRecord {
  readonly id: string;
  readonly hookId: string;
  readonly deliveryId: string;
  readonly filterScript: string | null;
  readonly error: string;
  readonly createdAt: number;
}

export interface WebhookIngestInput {
  readonly hookId: string;
  readonly deliveryId: string;
  readonly token: string;
  readonly headers: Record<string, string>;
  readonly rawBody: Uint8Array;
  readonly payload: unknown;
  readonly verifiedAtEdge: boolean;
  readonly filterPlugin?: string;
  readonly channelId?: string;
}

type RejectCode = "webhook_disabled" | "unauthorized";

export interface WebhookEnqueueResult {
  readonly accepted: boolean;
  readonly queued?: boolean;
  readonly duplicate?: boolean;
  readonly deliveryId?: string;
  readonly code?: RejectCode;
  readonly reason?: string;
}

interface WebhookRow {
  [key: string]: SqlStorageValue;
  id: string;
  name: string;
  secret_name: string;
  filter_script: string | null;
  channel_id: string | null;
  enabled: number;
  created_at: number;
  updated_at: number;
}

interface WebhookErrorRow {
  [key: string]: SqlStorageValue;
  id: string;
  hook_id: string;
  delivery_id: string;
  filter_script: string | null;
  error: string;
  created_at: number;
}

const HOOK_COLUMNS = "id, name, secret_name, filter_script, channel_id, enabled, created_at, updated_at";
const ERROR_COLUMNS = "id, hook_id, delivery_id, filter_script, error, created_at";

function mapHookRow(row: WebhookRow): WebhookRecord {
  return {
    id: row.id,
    name: row.name,
    secretName: row.secret_name,
    filterScript: row.filter_script,
    channelId: row.channel_id,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapErrorRow(row: WebhookErrorRow): WebhookErrorRecord {
  return {
    id: row.id,
    hookId: row.hook_id,
    deliveryId: row.delivery_id,
    filterScript: row.filter_script,
    error: row.error,
    createdAt: row.created_at,
  };
}

/** Keeps the newest `keep` rows, breaking equal timestamps by insertion order (`rowid`). */
function pruneNewest(sql: SqlStorage, keep: number): void {
  const cutoff = sql
    .exec<{ created_at: number; rid: number }>(
      `SELECT created_at, rowid AS rid FROM tock_webhook_errors
       ORDER BY created_at DESC, rowid DESC LIMIT 1 OFFSET ?`,
      keep,
    )
    .toArray()[0];
  if (cutoff === undefined) return;
  sql.exec(
    `DELETE FROM tock_webhook_errors
     WHERE created_at < ? OR (created_at = ? AND rowid <= ?)`,
    cutoff.created_at,
    cutoff.created_at,
    cutoff.rid,
  );
}

/** Keeps the newest `keep` delivery dedupe keys, breaking equal timestamps by primary key. */
function pruneDeliveries(sql: SqlStorage, keep: number): void {
  const cutoff = sql
    .exec<{ received_at: number; hook_id: string; delivery_id: string }>(
      `SELECT received_at, hook_id, delivery_id FROM tock_webhook_deliveries
       ORDER BY received_at DESC, hook_id DESC, delivery_id DESC LIMIT 1 OFFSET ?`,
      keep,
    )
    .toArray()[0];
  if (cutoff === undefined) return;
  sql.exec(
    `DELETE FROM tock_webhook_deliveries
     WHERE received_at < ?
        OR (received_at = ? AND (hook_id < ? OR (hook_id = ? AND delivery_id <= ?)))`,
    cutoff.received_at,
    cutoff.received_at,
    cutoff.hook_id,
    cutoff.hook_id,
    cutoff.delivery_id,
  );
}

/** Inbound webhooks: the hook registry, delivery dedupe and error log, and ingress that wakes the routed session. */
export class Webhooks extends Context.Service<
  Webhooks,
  {
    readonly upsertHook: (input: WebhookUpsertInput, now?: number) => Effect.Effect<WebhookRecord>;
    readonly getHook: (id: string) => Effect.Effect<WebhookRecord | null>;
    readonly listHooks: () => Effect.Effect<WebhookRecord[]>;
    readonly deleteHook: (id: string) => Effect.Effect<boolean>;
    /** Records a delivery unless it was seen within the TTL; false for a duplicate. */
    readonly recordDelivery: (
      hookId: string,
      deliveryId: string,
      now?: number,
      ttlMs?: number,
    ) => Effect.Effect<boolean>;
    readonly recordError: (input: {
      hookId: string;
      deliveryId: string;
      filterScript?: string | null;
      error: string;
      now?: number;
    }) => Effect.Effect<WebhookErrorRecord>;
    readonly listErrors: (hookId?: string, limit?: number) => Effect.Effect<WebhookErrorRecord[]>;
    /** Authenticates a delivery and queues it for the `processWebhook` alarm. */
    readonly enqueue: (input: WebhookIngestInput) => Effect.Effect<WebhookEnqueueResult, VaultKeyMissing>;
    /** The `processWebhook` alarm: processes a queued delivery and logs a failure as a webhook error. */
    readonly processQueued: (delivery: WebhookDeliveryPayload) => Effect.Effect<void>;
  }
>()("@kiko/server/automation/Webhooks") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const tasks = yield* DoTasks;
  const sessions = yield* DoSessions;
  const threads = yield* Threads;
  const artifactLive = yield* ArtifactLiveStore;
  const artifacts = yield* Artifacts;
  const domainEvents = yield* DomainEvents;
  const vault = yield* Vault;
  const djs = yield* Djs;
  const random = yield* SecureRandom.SecureRandom;

  const readHook = (id: string): WebhookRecord | null => {
    const row = sql
      .exec<WebhookRow>(`SELECT ${HOOK_COLUMNS} FROM tock_webhooks WHERE id = ? LIMIT 1`, id)
      .toArray()[0];
    return row ? mapHookRow(row) : null;
  };

  const upsertHook = Effect.fn("Webhooks.upsertHook")(function* (input: WebhookUpsertInput, now?: number) {
    const at = now ?? (yield* Clock.currentTimeMillis);
    const id = input.id?.trim() || newHookId();
    const existing = readHook(id);
    const name = input.name !== undefined ? input.name.trim() || id : (existing?.name ?? id);
    const secretName =
      input.secretName !== undefined
        ? input.secretName.trim() || defaultWebhookSecretName(id)
        : (existing?.secretName ?? defaultWebhookSecretName(id));
    const filterScript =
      input.filterScript !== undefined ? input.filterScript?.trim() || null : (existing?.filterScript ?? null);
    const channelId =
      input.channelId !== undefined ? input.channelId?.trim() || null : (existing?.channelId ?? null);
    const enabled = input.enabled !== undefined ? input.enabled : (existing?.enabled ?? true);
    const createdAt = existing?.createdAt ?? at;
    sql.exec(
      `INSERT INTO tock_webhooks (id, name, secret_name, filter_script, channel_id, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         secret_name = excluded.secret_name,
         filter_script = excluded.filter_script,
         channel_id = excluded.channel_id,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
      id,
      name,
      secretName,
      filterScript,
      channelId,
      enabled ? 1 : 0,
      createdAt,
      at,
    );
    return { id, name, secretName, filterScript, channelId, enabled, createdAt, updatedAt: at };
  });

  const getHook = Effect.fn("Webhooks.getHook")((id: string) => Effect.sync(() => readHook(id)));

  const listHooks = Effect.fn("Webhooks.listHooks")(() =>
    Effect.sync(() =>
      sql
        .exec<WebhookRow>(`SELECT ${HOOK_COLUMNS} FROM tock_webhooks ORDER BY created_at DESC, id ASC`)
        .toArray()
        .map(mapHookRow),
    ),
  );

  const deleteHook = Effect.fn("Webhooks.deleteHook")((id: string) =>
    Effect.sync(() => {
      sql.exec(`DELETE FROM tock_webhook_deliveries WHERE hook_id = ?`, id);
      sql.exec(`DELETE FROM tock_webhook_errors WHERE hook_id = ?`, id);
      return deleteReturningChanged(sql, `DELETE FROM tock_webhooks WHERE id = ?`, id);
    }),
  );

  const seenSince = (hookId: string, deliveryId: string, cutoff: number): boolean => {
    const existing = sql
      .exec<{ received_at: number }>(
        `SELECT received_at FROM tock_webhook_deliveries WHERE hook_id = ? AND delivery_id = ? LIMIT 1`,
        hookId,
        deliveryId,
      )
      .toArray();
    return existing.length > 0 && Number(existing[0]!.received_at) >= cutoff;
  };

  const forgetDelivery = (hookId: string, deliveryId: string) =>
    Effect.sync(() =>
      sql.exec(`DELETE FROM tock_webhook_deliveries WHERE hook_id = ? AND delivery_id = ?`, hookId, deliveryId),
    );

  const recordDelivery = Effect.fn("Webhooks.recordDelivery")(function* (
    hookId: string,
    deliveryId: string,
    now?: number,
    ttlMs = DEFAULT_WEBHOOK_DELIVERY_TTL_MS,
  ) {
    const at = now ?? (yield* Clock.currentTimeMillis);
    const cutoff = at - Math.max(1_000, ttlMs);
    if (seenSince(hookId, deliveryId, cutoff)) return false;
    sql.exec(
      `INSERT INTO tock_webhook_deliveries (hook_id, delivery_id, received_at) VALUES (?, ?, ?)
       ON CONFLICT(hook_id, delivery_id) DO UPDATE SET received_at = excluded.received_at`,
      hookId,
      deliveryId,
      at,
    );
    sql.exec(`DELETE FROM tock_webhook_deliveries WHERE received_at < ?`, cutoff);
    pruneDeliveries(sql, MAX_WEBHOOK_DELIVERIES);
    return true;
  });

  const recordError = Effect.fn("Webhooks.recordError")(function* (input: {
    hookId: string;
    deliveryId: string;
    filterScript?: string | null;
    error: string;
    now?: number;
  }) {
    const id = yield* random.uuidV4();
    const createdAt = input.now ?? (yield* Clock.currentTimeMillis);
    const errorText = input.error.slice(0, 1000);
    const filterScript = input.filterScript ?? null;
    sql.exec(
      `INSERT INTO tock_webhook_errors (id, hook_id, delivery_id, filter_script, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      input.hookId,
      input.deliveryId,
      filterScript,
      errorText,
      createdAt,
    );
    pruneNewest(sql, MAX_WEBHOOK_ERRORS);
    return { id, hookId: input.hookId, deliveryId: input.deliveryId, filterScript, error: errorText, createdAt };
  });

  const listErrors = Effect.fn("Webhooks.listErrors")((hookId?: string, limit = 25) =>
    Effect.sync(() => {
      const clamped = Math.max(1, Math.min(100, Math.floor(limit)));
      const rows = hookId
        ? sql
            .exec<WebhookErrorRow>(
              `SELECT ${ERROR_COLUMNS} FROM tock_webhook_errors WHERE hook_id = ? ORDER BY created_at DESC LIMIT ?`,
              hookId,
              clamped,
            )
            .toArray()
        : sql
            .exec<WebhookErrorRow>(
              `SELECT ${ERROR_COLUMNS} FROM tock_webhook_errors ORDER BY created_at DESC LIMIT ?`,
              clamped,
            )
            .toArray();
      return rows.map(mapErrorRow);
    }),
  );

  /** The hook's gate: enabled and authenticated (unless verified at the edge). */
  const accept = Effect.fnUntraced(function* (input: WebhookIngestInput) {
    const hook = readHook(input.hookId);
    if (hook && !hook.enabled) {
      return { status: "rejected", code: "webhook_disabled", reason: `webhook_disabled:${input.hookId}` } as const;
    }
    if (!input.verifiedAtEdge) {
      const expected = yield* vault.resolve(hook ? hook.secretName : defaultWebhookSecretName(input.hookId));
      if (!expected) return { status: "rejected", code: "unauthorized", reason: "invalid_webhook_token" } as const;
      const auth = yield* Effect.promise(() =>
        verifyWebhookAuth({ secret: expected, rawBody: input.rawBody, headers: input.headers, token: input.token }),
      );
      if (!auth.ok) return { status: "rejected", code: "unauthorized", reason: auth.reason } as const;
    }
    const delivery: WebhookDeliveryPayload = {
      hookId: input.hookId,
      deliveryId: input.deliveryId,
      headers: input.headers,
      payload: input.payload,
      filterPlugin: input.filterPlugin ?? hook?.filterScript ?? undefined,
      channelId: input.channelId ?? hook?.channelId ?? undefined,
    };
    return { status: "accepted", delivery } as const;
  });

  const process = Effect.fnUntraced(function* (delivery: WebhookDeliveryPayload) {
    const decodedFilter = decodeManagedWebhookFilter(delivery.filterPlugin);
    const isManagedArtifactHook =
      isManagedArtifactWebhookId(delivery.hookId) ||
      decodedFilter.kind === "artifact-only" ||
      decodedFilter.kind === "artifact-filter";

    if (decodedFilter.kind === "artifact-filter") {
      const verdict = yield* djs.runWebhookFilter(decodedFilter.script, {
        headers: delivery.headers,
        payload: delivery.payload,
      });
      if (!verdict.ok) {
        yield* recordError({
          hookId: delivery.hookId,
          deliveryId: delivery.deliveryId,
          filterScript: decodedFilter.script,
          error: verdict.error,
        });
        return;
      }
      if (!verdict.pass) return;
    }

    // Feed any bound living artifact datasets or `@action:` handlers with zero LLM tokens.
    const outcomes = yield* applyTriggerToArtifactBindings(
      { live: artifactLive, djs, events: domainEvents, artifacts, vault },
      "webhook",
      delivery.hookId,
      delivery.payload,
      { sourceEventId: delivery.deliveryId },
    );

    if (isManagedArtifactHook) {
      const signals = extractActionSignals(outcomes.map((o) => o.result));
      const targetSession = (delivery.channelId ? yield* threads.session(delivery.channelId) : undefined) ?? ROOT_SESSION;
      for (const note of signals.notifications) {
        yield* sessions.notifyOwner(note.title, note.body, note.urgency, targetSession);
      }
      if (signals.wakeMessages.length > 0) {
        yield* sessions.wake({
          sessionId: targetSession,
          text: `[webhook:${delivery.hookId}] ${signals.wakeMessages.join("\n")}`,
          background: true,
          useBackgroundModel: true,
          entry: {
            kind: "kiko.webhook",
            data: {
              hookId: delivery.hookId,
              deliveryId: delivery.deliveryId,
              ...(delivery.channelId ? { channelId: delivery.channelId } : {}),
            },
          },
        });
      }
      return;
    }

    let summary: string | undefined;
    let routedChannelId = delivery.channelId;
    if (delivery.filterPlugin) {
      const verdict = yield* djs.runWebhookFilter(delivery.filterPlugin, {
        headers: delivery.headers,
        payload: delivery.payload,
      });
      if (!verdict.ok) {
        yield* recordError({
          hookId: delivery.hookId,
          deliveryId: delivery.deliveryId,
          filterScript: delivery.filterPlugin,
          error: verdict.error,
        });
        return;
      }
      if (!verdict.pass) return;
      summary = verdict.summary;
      if (verdict.channelId) routedChannelId = verdict.channelId;
    }
    const targetSession = (routedChannelId ? yield* threads.session(routedChannelId) : undefined) ?? ROOT_SESSION;
    const text = summary
      ? `[webhook:${delivery.hookId}] ${summary}`
      : `[webhook:${delivery.hookId}] ${(yield* encodeJson(delivery.payload)).slice(0, 4000)}`;
    yield* sessions.wake({
      sessionId: targetSession,
      text,
      background: true,
      useBackgroundModel: true,
      entry: {
        kind: "kiko.webhook",
        data: {
          hookId: delivery.hookId,
          deliveryId: delivery.deliveryId,
          ...(routedChannelId ? { channelId: routedChannelId } : {}),
        },
      },
    });
  }, (effect, delivery) =>
    Effect.onError(effect, () => forgetDelivery(delivery.hookId, delivery.deliveryId)),
  );

  // Scheduler.set yields. Serialize the dedupe check through the marker write for this owner,
  // leaving authentication and delivery processing outside the critical section.
  const queueLock = yield* Semaphore.make(1);
  const enqueue = Effect.fn("Webhooks.enqueue")(function* (input: WebhookIngestInput) {
    const gate = yield* accept(input);
    if (gate.status === "rejected") return { accepted: false, code: gate.code, reason: gate.reason };
    return yield* queueLock.withPermits(1)(Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (seenSince(input.hookId, input.deliveryId, now - DEFAULT_WEBHOOK_DELIVERY_TTL_MS)) {
        return { accepted: true, duplicate: true, deliveryId: input.deliveryId };
      }
      yield* tasks.schedule(0, "processWebhook", gate.delivery);
      yield* recordDelivery(input.hookId, input.deliveryId);
      return { accepted: true, queued: true, deliveryId: input.deliveryId };
    }));
  });

  const processQueued = Effect.fn("Webhooks.processQueued")((delivery: WebhookDeliveryPayload) =>
    process(delivery).pipe(
      Effect.catchCause((cause) => {
        const failure = Cause.squash(cause);
        const message = failure instanceof Error ? failure.message : String(failure);
        return recordError({
          hookId: delivery.hookId,
          deliveryId: delivery.deliveryId,
          filterScript: delivery.filterPlugin ?? null,
          error: `webhook_delivery_failed:${message}`,
        }).pipe(
          Effect.andThen(Effect.logWarning(`processWebhook(${delivery.hookId}/${delivery.deliveryId}) failed: ${message}`)),
        );
      }),
    ),
  );

  return Webhooks.of({
    upsertHook,
    getHook,
    listHooks,
    deleteHook,
    recordDelivery,
    recordError,
    listErrors,
    enqueue,
    processQueued,
  });
});

export const layer = Layer.effect(Webhooks, make);
