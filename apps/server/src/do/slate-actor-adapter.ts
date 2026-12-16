import type * as Effect from "effect/Effect";
import type { Env } from "../env.js";
import { base64ToBytes } from "../lib/crypto.js";
import { extractDeliveryId, verifyWebhookAuth } from "../security/webhook-auth.js";
import {
  applySlateMigrations,
  createLocalSqlBackend,
  runSlateView,
  runSlateWebhook,
  type SlateKvListEntry,
  type SlateMigrationResult,
  type SlateServerDeps,
  type SlateSqlBackend,
  type SlateSqlQueryResult,
} from "../slate/server-runner.js";
import type { SlateRouterDeps, SlateRuntimeUser } from "../slate/http-types.js";
import type { SlateStore } from "../slate/store.js";
import { verifyDelegatedToken } from "../slate/tokens.js";
import type { Vault } from "../storage/Vault.js";
import {
  listSlateEventSubscriptions,
  subscribeSlateEvent,
  unsubscribeSlateEvent,
  type SlateEventSubscriptionInput,
} from "./slate-events.js";
import { slateActorDoName, type SlateActorRpcStub, type SlatePresenceSnapshot, type SlateRealtimeEvent } from "./TockActorDO.js";

export interface SlateActorHost {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  readonly getOwner: () => string;
}

export interface ResolvedSlateSqlBackend {
  readonly backend: SlateSqlBackend;
  readonly applyMigrations: (migrations: readonly string[]) => Promise<SlateMigrationResult>;
  readonly destroyDb: () => Promise<void>;
  readonly broadcast: (topic: string, payload: unknown) => Promise<SlateRealtimeEvent>;
  readonly presence: () => Promise<SlatePresenceSnapshot>;
}

export interface SlateWebhookInput {
  readonly slug: string;
  readonly hookName: string;
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  readonly rawBodyBase64?: string;
}

export interface SlateRealtimeAuthInput {
  readonly slug: string;
  readonly path: string;
  readonly isOwner: boolean;
  readonly bearerToken?: string | null;
  readonly shareToken?: string | null;
  readonly owner: string;
}

export type SlateRealtimeAuthResult =
  | { readonly ok: true; readonly appId: string; readonly owner: string; readonly viewer: "owner" | "public" | "share" | "mcp" }
  | { readonly ok: false; readonly status: number; readonly error: string };

export interface SlateHostOpsHost {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  readonly domain: { readonly runPromise: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A> };
  readonly slate: SlateStore["Service"];
  readonly warn: (key: string, message: string, cause: unknown) => void;
  readonly getOwner: () => string;
}

interface SlateReadViewInput {
  readonly owner?: string;
  readonly app: import("@kiko/protocol/slate").SlateApp;
  readonly version: import("@kiko/protocol/slate").SlateVersionDetail;
  readonly uri: string;
  readonly user: SlateRuntimeUser;
}

/** Host-side Slate callbacks shared by the router deps and the agent/helper deps. */
export function createHostSlateOps(
  host: SlateHostOpsHost,
  serverDepsForApp: (app: import("@kiko/protocol/slate").SlateApp) => SlateServerDeps,
): {
  readonly readView: NonNullable<SlateRouterDeps["readView"]>;
  readonly createShareLink: NonNullable<SlateRouterDeps["createShareLink"]>;
  readonly revokeShareLink: NonNullable<SlateRouterDeps["revokeShareLink"]>;
  readonly verifyShareToken: NonNullable<SlateRouterDeps["verifyShareToken"]>;
  readonly listEventSubscriptions: NonNullable<SlateRouterDeps["listEventSubscriptions"]>;
  readonly subscribeEvent: NonNullable<SlateRouterDeps["subscribeEvent"]>;
  readonly unsubscribeEvent: NonNullable<SlateRouterDeps["unsubscribeEvent"]>;
} {
  const sql = host.ctx.storage.sql;
  const readView = async (input: SlateReadViewInput) => {
    const serverJs = input.version.compiledFiles["server.js"];
    const serverMeta = input.version.serverMeta;
    if (serverJs === undefined || serverMeta === null) return { ok: false, error: "no_server_backend" };
    const resolved = resolveAppSqlBackend(host, input.app.id);
    try {
      await resolved.applyMigrations(serverMeta.migrations);
    } catch (cause) {
      return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
    return await runSlateView({
      serverJs,
      serverMeta,
      appStorage: resolved.backend,
      viewUri: input.uri,
      user: { viewer: input.user.viewer, owner: input.user.owner },
      deps: serverDepsForApp(input.app),
    });
  };
  const createShareLink = async (_owner: string, app: import("@kiko/protocol/slate").SlateApp, versionId?: string) => {
    try {
      return await host.domain.runPromise(host.slate.createShareLink(app.id, versionId));
    } catch (cause) {
      host.warn("slate:share", "Slate create share link failed", cause);
      return null;
    }
  };
  const revokeShareLink = async (_owner: string, app: import("@kiko/protocol/slate").SlateApp) => {
    try {
      return await host.domain.runPromise(host.slate.revokeShareLink(app.id));
    } catch (cause) {
      host.warn("slate:share", "Slate revoke share link failed", cause);
      return null;
    }
  };
  const verifyShareToken = async (_owner: string, appIdOrSlug: string, token: string) => {
    try {
      return await host.domain.runPromise(host.slate.verifyShareToken(appIdOrSlug, token));
    } catch {
      return { valid: false as const };
    }
  };
  const listEventSubscriptions = async (first: string, second?: string) =>
    listSlateEventSubscriptions(sql, second ?? first);
  const subscribeEvent = async (
    first: string | SlateEventSubscriptionInput,
    second?: SlateEventSubscriptionInput,
  ) => subscribeSlateEvent(sql, typeof first === "string" ? second! : first);
  const unsubscribeEvent = async (first: string, second?: string) =>
    unsubscribeSlateEvent(sql, second ?? first);
  return {
    readView,
    createShareLink,
    revokeShareLink,
    verifyShareToken,
    listEventSubscriptions,
    subscribeEvent,
    unsubscribeEvent,
  };
}

/** Authorizes `/ws`, `/events` and MCP SSE `/mcp` before forwarding to the app's TockActorDO. */
export async function slateAuthorizeRealtime(
  host: SlateHostOpsHost,
  input: SlateRealtimeAuthInput,
): Promise<SlateRealtimeAuthResult> {
  const app = await host.domain.runPromise(host.slate.get(input.slug));
  if (!app || app.lifecycle !== "active") return { ok: false, status: 404, error: "app_not_found" };
  const owner = host.getOwner();
  const ok = (viewer: "owner" | "public" | "share" | "mcp"): SlateRealtimeAuthResult => ({
    ok: true, appId: app.id, owner, viewer,
  });
  if (input.path === "/mcp") {
    if (input.isOwner) return ok("owner");
    const token = input.bearerToken?.trim();
    if (token) {
      const key = hostSlateSigningKey(host);
      if (key !== null) {
        const result = await verifyDelegatedToken(key, token, { expectedAppId: app.id });
        const nowSeconds = Math.floor(Date.now() / 1000);
        if (result.ok && result.claims.appId === app.id && result.claims.exp > nowSeconds) {
          return ok("mcp");
        }
      }
    }
    return { ok: false, status: 401, error: "unauthorized" };
  }
  if (input.isOwner) return ok("owner");
  if (app.visibility === "public") return ok("public");
  const shareToken = input.shareToken?.trim();
  if (shareToken) {
    try {
      const verified = await host.domain.runPromise(host.slate.verifyShareToken(app.id, shareToken));
      if (verified.valid) return ok("share");
    } catch {
      // Invalid or revoked share token falls through to 401.
    }
  }
  return { ok: false, status: 401, error: "unauthorized" };
}

function hostSlateSigningKey(host: Pick<SlateHostOpsHost, "env">): string | null {
  const master = host.env.VAULT_MASTER_KEY?.trim();
  if (master) return master;
  const access = host.env.KIKO_ACCESS_KEY?.trim();
  return access ? access : null;
}

export function ensureSlateIdleArchiveScheduled(host: {
  readonly scheduler: { list(): Promise<readonly { readonly callback: string }[]> };
}): Promise<void> {
  return (async () => {
    const jobs = await host.scheduler.list();
    if (jobs.some((job) => job.callback === "runSlateIdleArchive")) return;
    const scheduler = host.scheduler as unknown as {
      readonly every?: (seconds: number, callback: string, payload: Record<string, never>) => Promise<{ readonly id: string }>;
      readonly set: (when: number, callback: string, payload: Record<string, never>) => Promise<{ readonly id: string }>;
    };
    if (typeof scheduler.every === "function") {
      await scheduler.every(86_400, "runSlateIdleArchive", {});
    } else {
      await scheduler.set(Date.now() + 86_400_000, "runSlateIdleArchive", {});
    }
  })();
}

export interface SlateWebhookResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface SlateWebhookHost extends SlateActorHost {
  readonly domain: { runPromise: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A> };
  readonly slate: SlateStore["Service"];
  readonly vault: Vault["Service"];
  readonly warn: (key: string, message: string, cause: unknown) => void;
  readonly serverDeps: () => SlateServerDeps;
}

function isDurableObjectNamespace(
  value: unknown,
): value is DurableObjectNamespace {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<DurableObjectNamespace>).idFromName === "function" &&
    typeof (value as Partial<DurableObjectNamespace>).get === "function"
  );
}

/** Whether the Worker env has a usable TOCK_ACTOR_DO namespace binding. */
export function hasSlateActorBinding(env: Env): boolean {
  return isDurableObjectNamespace(
    (env as Env & { readonly TOCK_ACTOR_DO?: unknown }).TOCK_ACTOR_DO,
  );
}

/** Resolves the dedicated TockActorDO stub that holds one Slate app's SQLite and KV. */
export function resolveSlateActorStub(
  env: Env,
  owner: string,
  appId: string,
): SlateActorRpcStub | null {
  const candidate = (env as Env & { readonly TOCK_ACTOR_DO?: unknown }).TOCK_ACTOR_DO;
  if (!isDurableObjectNamespace(candidate)) return null;
  const id = candidate.idFromName(slateActorDoName(owner, appId));
  return candidate.get(id) as unknown as SlateActorRpcStub;
}

/** Resolves the TockActorDO stub that serves a Slate app's realtime `/ws`, `/events` and `/presence`. */
export function resolveSlateActorRealtimeStub(
  env: Env,
  owner: string,
  appId: string,
): SlateActorRpcStub | null {
  return resolveSlateActorStub(env, owner, appId);
}

const fallbackRealtimeSeq = new WeakMap<object, number>();

function fallbackRealtime(host: SlateActorHost) {
  const key = host.ctx as unknown as object;
  return {
    broadcast: async (topic: string, payload: unknown): Promise<SlateRealtimeEvent> => {
      const seq = (fallbackRealtimeSeq.get(key) ?? 0) + 1;
      fallbackRealtimeSeq.set(key, seq);
      return { id: seq, topic, payload, at: Date.now() };
    },
    presence: async (): Promise<SlatePresenceSnapshot> => ({ count: 0, viewers: [] }),
  };
}

/** Adapts a TockActorDO Slate RPC stub to the runner's async SQL/KV backend. */
export function createActorSlateBackend(stub: SlateActorRpcStub): SlateSqlBackend {
  return {
    query: async (
      query: string,
      bindings?: readonly (string | number | null)[],
    ): Promise<SlateSqlQueryResult> => await stub.slateSqlQuery(query, bindings),
    kvGet: async (key: string): Promise<unknown> =>
      await stub.slateKvOp({ op: "get", key }),
    kvSet: async (
      key: string,
      value: unknown,
      ttlSeconds?: number | null,
    ): Promise<{ readonly ok: true; readonly key: string }> =>
      (await stub.slateKvOp({
        op: "set",
        key,
        value,
        ...(ttlSeconds !== undefined && ttlSeconds !== null ? { ttlSeconds } : {}),
      })) as { readonly ok: true; readonly key: string },
    kvDelete: async (key: string): Promise<boolean> =>
      (await stub.slateKvOp({ op: "delete", key })) as boolean,
    kvList: async (prefix?: string): Promise<readonly SlateKvListEntry[]> =>
      (await stub.slateKvOp({
        op: "list",
        ...(prefix !== undefined ? { prefix } : {}),
      })) as readonly SlateKvListEntry[],
  };
}

/**
 * Resolves the SQLite/KV backend for one Slate app: its own TockActorDO when bound,
 * otherwise the host DO's SqlStorage (single-owner local/test fallback).
 */
export function resolveAppSqlBackend(
  host: SlateActorHost,
  appId: string,
): ResolvedSlateSqlBackend {
  const stub = resolveSlateActorStub(host.env, host.getOwner(), appId);
  if (stub !== null) {
    return {
      backend: createActorSlateBackend(stub),
      applyMigrations: async (migrations) => await stub.slateApplyMigrations(migrations),
      destroyDb: async () => {
        await stub.slateDestroyDb();
      },
      broadcast: async (topic, payload) => await stub.slateBroadcast(topic, payload),
      presence: async () => await stub.slatePresence(),
    };
  }
  const fallback = fallbackRealtime(host);
  return {
    backend: createLocalSqlBackend(host.ctx.storage.sql),
    applyMigrations: async (migrations) =>
      await applySlateMigrations(host.ctx.storage.sql, migrations),
    destroyDb: async () => {
      // Fallback apps share the host DO's SQLite; dropping it would destroy unrelated Tock state.
    },
    ...fallback,
  };
}

function webhookJsonResponse(status: number, body: unknown): SlateWebhookResponse {
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
    body: JSON.stringify(body),
  };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function recordWebhookError(
  host: SlateWebhookHost,
  appId: string,
  versionId: string,
  message: string,
): Promise<void> {
  await host.domain
    .runPromise(
      host.slate.recordError({
        appId,
        versionId,
        phase: "server",
        message,
        stack: null,
      }),
    )
    .catch(() => undefined);
}

/** Verified inbound Slate webhook execution, against the app's isolated backend. */
export async function runSlateWebhookRequest(
  host: SlateWebhookHost,
  input: SlateWebhookInput,
): Promise<SlateWebhookResponse> {
  if (input.method.toUpperCase() !== "POST") {
    return {
      ...webhookJsonResponse(405, { ok: false, error: "method_not_allowed" }),
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        allow: "POST",
      },
    };
  }
  try {
    const app = await host.domain.runPromise(host.slate.get(input.slug));
    if (!app || app.lifecycle !== "active") {
      return webhookJsonResponse(404, { ok: false, error: "app_not_found" });
    }
    const version = await host.domain.runPromise(
      host.slate.getVersion(app.id, app.activeVersionId),
    );
    const serverMeta = version?.serverMeta ?? null;
    if (!version || serverMeta === null) {
      return webhookJsonResponse(404, { ok: false, error: "version_not_found" });
    }
    const webhook = serverMeta.webhooks?.find((entry) => entry.name === input.hookName);
    if (!webhook) {
      return webhookJsonResponse(404, { ok: false, error: "webhook_not_found" });
    }
    const secretName =
      webhook.secretName ?? `slate_webhook_${input.slug}_${input.hookName}`;
    const secret = await host.domain
      .runPromise(host.vault.resolve(secretName))
      .catch(() => undefined);
    if (!secret) {
      return webhookJsonResponse(403, { ok: false, error: "webhook_secret_missing" });
    }
    let rawBody: Uint8Array;
    if (typeof input.rawBodyBase64 === "string") {
      try {
        rawBody = base64ToBytes(input.rawBodyBase64);
      } catch {
        return webhookJsonResponse(400, { ok: false, error: "invalid_body" });
      }
    } else {
      rawBody = new TextEncoder().encode(input.body ?? "");
    }
    const auth = await verifyWebhookAuth({ secret, rawBody, headers: input.headers });
    if (!auth.ok) {
      return webhookJsonResponse(401, { ok: false, error: auth.reason });
    }
    let payload: unknown = {};
    const bodyText = new TextDecoder().decode(rawBody);
    if (bodyText.trim()) {
      try {
        payload = JSON.parse(bodyText);
      } catch {
        return webhookJsonResponse(400, { ok: false, error: "invalid_json" });
      }
    }
    const serverJs = version.compiledFiles["server.js"];
    if (serverJs === undefined) {
      return webhookJsonResponse(501, { ok: false, error: "no_server_backend" });
    }
    const resolved = resolveAppSqlBackend(host, app.id);
    try {
      await resolved.applyMigrations(serverMeta.migrations);
    } catch (cause) {
      const message = errorMessage(cause);
      await recordWebhookError(host, app.id, version.id, message);
      return webhookJsonResponse(500, {
        ok: false,
        error: "migrations_failed",
        message,
      });
    }
    const deliveryId = await extractDeliveryId(input.headers, rawBody);
    const result = await runSlateWebhook({
      serverJs,
      serverMeta,
      appStorage: resolved.backend,
      webhookName: input.hookName,
      payload,
      headers: input.headers,
      deliveryId,
      deps: host.serverDeps(),
    });
    if (!result.ok) {
      const message = result.error ?? "webhook_failed";
      await recordWebhookError(host, app.id, version.id, message);
      return webhookJsonResponse(500, { ok: false, error: message });
    }
    return webhookJsonResponse(200, { ok: true, result: result.result ?? null });
  } catch (cause) {
    host.warn("slate:webhook", "Slate webhook handling failed", cause);
    return webhookJsonResponse(500, { ok: false, error: "internal_error" });
  }
}
