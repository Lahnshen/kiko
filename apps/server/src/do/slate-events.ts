import type { SlateApp } from "@kiko/protocol/slate";
import type * as Effect from "effect/Effect";
import { unpublishPublicSlateApp } from "../slate/edge-public.js";

export interface SlateEventSubscriptionRecord {
  readonly id: string;
  readonly appSlug: string;
  readonly eventName: string;
  readonly targetKind: "routine" | "agent";
  readonly targetId: string;
  readonly promptTemplate: string | null;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly lastFiredAt: number | null;
}

export interface SlateEventSubscriptionInput {
  readonly id?: string;
  readonly appSlug: string;
  readonly eventName: string;
  readonly targetKind: "routine" | "agent";
  readonly targetId: string;
  readonly promptTemplate?: string | null;
  readonly enabled?: boolean;
  readonly createdAt?: number;
}

interface SlateEventSubscriptionRow {
  readonly [key: string]: SqlStorageValue;
  readonly id: string;
  readonly app_slug: string;
  readonly event_name: string;
  readonly target_kind: string;
  readonly target_id: string;
  readonly prompt_template: string | null;
  readonly enabled: number;
  readonly created_at: number;
  readonly last_fired_at: number | null;
}

const SLATE_EVENT_SUBSCRIPTIONS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS slate_event_subscriptions (
  id TEXT PRIMARY KEY,
  app_slug TEXT NOT NULL,
  event_name TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  prompt_template TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_fired_at INTEGER
) STRICT`;

const SLATE_EVENT_SUBSCRIPTIONS_INDEX_SQL = "CREATE INDEX IF NOT EXISTS idx_slate_event_subscriptions_target ON slate_event_subscriptions (app_slug, event_name)";
const ensuredSlateEventTables = new WeakSet<SqlStorage>();
export function ensureSlateEventTablesOnce(sql: SqlStorage): void {
  if (ensuredSlateEventTables.has(sql)) return;
  sql.exec(SLATE_EVENT_SUBSCRIPTIONS_TABLE_SQL);
  sql.exec(SLATE_EVENT_SUBSCRIPTIONS_INDEX_SQL);
  ensuredSlateEventTables.add(sql);
}

const ROW_COLUMNS = "id, app_slug, event_name, target_kind, target_id, prompt_template, enabled, created_at, last_fired_at";
function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function mapSubscriptionRow(row: SlateEventSubscriptionRow): SlateEventSubscriptionRecord {
  return {
    id: String(row.id),
    appSlug: String(row.app_slug),
    eventName: String(row.event_name),
    targetKind: row.target_kind === "agent" ? "agent" : "routine",
    targetId: String(row.target_id),
    promptTemplate: row.prompt_template == null ? null : String(row.prompt_template),
    enabled: Number(row.enabled) !== 0,
    createdAt: Number(row.created_at),
    lastFiredAt: nullableNumber(row.last_fired_at),
  };
}

export function listSlateEventSubscriptions(
  sql: SqlStorage,
  slug?: string,
): SlateEventSubscriptionRecord[] {
  ensureSlateEventTablesOnce(sql);
  const normalized = slug?.trim();
  if (normalized && normalized.length > 0) {
    return sql
      .exec<SlateEventSubscriptionRow>(
        `SELECT ${ROW_COLUMNS} FROM slate_event_subscriptions
         WHERE app_slug = ? OR app_slug = '*' ORDER BY created_at ASC, id ASC`,
        normalized,
      )
      .toArray()
      .map(mapSubscriptionRow);
  }
  return sql
    .exec<SlateEventSubscriptionRow>(
      `SELECT ${ROW_COLUMNS} FROM slate_event_subscriptions ORDER BY created_at ASC, id ASC`,
    )
    .toArray()
    .map(mapSubscriptionRow);
}

export function subscribeSlateEvent(
  sql: SqlStorage,
  input: SlateEventSubscriptionInput,
): SlateEventSubscriptionRecord {
  ensureSlateEventTablesOnce(sql);
  const appSlug = input.appSlug.trim();
  const eventName = input.eventName.trim();
  const targetId = input.targetId.trim();
  if (!appSlug) throw new Error("slate_event_subscription_app_slug_required");
  if (!eventName) throw new Error("slate_event_subscription_event_name_required");
  if (input.targetKind !== "routine" && input.targetKind !== "agent") throw new Error("slate_event_subscription_target_kind_invalid");
  if (!targetId) throw new Error("slate_event_subscription_target_id_required");
  const id = input.id?.trim() || `sub_${crypto.randomUUID()}`;
  const createdAt = input.createdAt !== undefined && Number.isFinite(input.createdAt) ? Math.floor(input.createdAt) : Date.now();
  const enabled = input.enabled !== false;
  const promptTemplate = typeof input.promptTemplate === "string" ? input.promptTemplate : null;
  sql.exec(
    `INSERT INTO slate_event_subscriptions
      (id, app_slug, event_name, target_kind, target_id, prompt_template, enabled, created_at, last_fired_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    id,
    appSlug,
    eventName,
    input.targetKind,
    targetId,
    promptTemplate,
    enabled ? 1 : 0,
    createdAt,
  );
  return {
    id,
    appSlug,
    eventName,
    targetKind: input.targetKind,
    targetId,
    promptTemplate,
    enabled,
    createdAt,
    lastFiredAt: null,
  };
}

export function unsubscribeSlateEvent(sql: SqlStorage, id: string): boolean {
  ensureSlateEventTablesOnce(sql);
  const trimmed = id.trim();
  if (!trimmed) return false;
  return sql.exec("DELETE FROM slate_event_subscriptions WHERE id = ?", trimmed).rowsWritten > 0;
}

export interface SlateEventDispatchDeps {
  readonly sql?: SqlStorage;
  readonly ctx?: { readonly storage: { readonly sql: SqlStorage } };
  readonly now?: () => number;
  readonly executeRoutine: (routineId: string) => void | Promise<void>;
  readonly notifyAgent: (
    subscription: SlateEventSubscriptionRecord,
    payload: unknown,
  ) => void | Promise<void>;
  readonly warn?: (key: string, message: string, cause: unknown) => void;
}

const EVENT_SUBSCRIPTION_COOLDOWN_MS = 5_000;
/** Fires enabled subscriptions matching an app event, honoring a 5s per-subscription cooldown. */
export async function dispatchSlateEmittedEvent(
  deps: SlateEventDispatchDeps,
  appSlug: string,
  eventName: string,
  payload: unknown,
): Promise<number> {
  const sql = deps.sql ?? deps.ctx?.storage.sql;
  if (!sql) return 0;
  ensureSlateEventTablesOnce(sql);
  const subscriptions = sql
    .exec<SlateEventSubscriptionRow>(
      `SELECT ${ROW_COLUMNS} FROM slate_event_subscriptions
       WHERE enabled = 1
         AND (app_slug = ? OR app_slug = '*')
         AND (event_name = ? OR event_name = '*')
       ORDER BY created_at ASC, id ASC`,
      appSlug,
      eventName,
    )
    .toArray()
    .map(mapSubscriptionRow);
  const now = deps.now?.() ?? Date.now();
  let fired = 0;
  for (const subscription of subscriptions) {
    if (subscription.lastFiredAt !== null && now - subscription.lastFiredAt < EVENT_SUBSCRIPTION_COOLDOWN_MS) continue;
    sql.exec(
      "UPDATE slate_event_subscriptions SET last_fired_at = ? WHERE id = ?",
      now,
      subscription.id,
    );
    try {
      if (subscription.targetKind === "routine") {
        await deps.executeRoutine(subscription.targetId);
      } else {
        await deps.notifyAgent(subscription, payload);
      }
      fired += 1;
    } catch (cause) {
      deps.warn?.(`slate:events:${subscription.id}`, "Slate event subscription dispatch failed", cause);
    }
  }
  return fired;
}

export interface SlateIdleArchiveScheduler {
  list(): Promise<readonly { readonly id: string; readonly callback: string; readonly payload: unknown }[]>;
  cancel(id: string): Promise<boolean>;
}

export interface SlateIdleArchiveDeps {
  readonly owner: string;
  readonly domain?: {
    readonly runPromise: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>;
  };
  readonly slate: {
    readonly list: (opts?: { readonly lifecycle?: "active" | "archived" }) =>
      Effect.Effect<readonly SlateApp[], never, never> | Promise<readonly SlateApp[]>;
    readonly archiveIdleApps: (nowMs: number, idleDays?: number) =>
      Effect.Effect<number, never, never> | Promise<number>;
  };
  readonly scheduler?: SlateIdleArchiveScheduler;
  readonly cancelCronSchedules?: (app: SlateApp) => void | Promise<void>;
  readonly r2?: R2Bucket;
  readonly now?: () => number;
  readonly warn?: (key: string, message: string, cause: unknown) => void;
}

const DAY_MS = 86_400_000;

async function settleIdleValue<T>(
  deps: SlateIdleArchiveDeps,
  value: Effect.Effect<T, never, never> | Promise<T>,
): Promise<T> {
  if (typeof (value as { readonly then?: unknown } | null)?.then === "function") return await (value as Promise<T>);
  if (deps.domain) return await deps.domain.runPromise(value as Effect.Effect<T, never, never>);
  return await (value as unknown as Promise<T>);
}

async function cancelArchivedCron(deps: SlateIdleArchiveDeps, app: SlateApp): Promise<void> {
  if (deps.cancelCronSchedules) {
    await deps.cancelCronSchedules(app);
    return;
  }
  if (!deps.scheduler) return;
  const jobs = await deps.scheduler.list();
  for (const job of jobs) {
    if (job.callback !== "runSlateCronJob") continue;
    const payload = job.payload;
    if (payload && typeof payload === "object" && (payload as { readonly appId?: unknown }).appId === app.id) {
      await deps.scheduler.cancel(job.id);
    }
  }
}

/** Archives active apps idle for `idleDays`, cancels their cron jobs and revokes public R2 copies. */
export async function runSlateIdleArchiveHousekeeping(
  deps: SlateIdleArchiveDeps,
  idleDays = 14,
): Promise<{ readonly archivedCount: number }> {
  const now = deps.now?.() ?? Date.now();
  const cutoff = now - idleDays * DAY_MS;
  const active = await settleIdleValue(deps, deps.slate.list({ lifecycle: "active" }));
  const stale = active.filter((app) => {
    const accessed = (app as { readonly lastAccessedAt?: unknown }).lastAccessedAt;
    const activeAt = typeof app.lastActiveAt === "number" && Number.isFinite(app.lastActiveAt) ? app.lastActiveAt : null;
    const accessedAt = typeof accessed === "number" && Number.isFinite(accessed) ? accessed : null;
    const lastSeen = activeAt ?? accessedAt ?? app.updatedAt;
    return Number.isFinite(lastSeen) && lastSeen < cutoff;
  });
  const archivedCount = await settleIdleValue(deps, deps.slate.archiveIdleApps(now, idleDays));
  for (const app of stale) {
    const archived: SlateApp = { ...app, lifecycle: "archived", archivedAt: now, updatedAt: now };
    try {
      await cancelArchivedCron(deps, archived);
    } catch (cause) {
      deps.warn?.("slate:idle-archive", "Slate idle cron cleanup failed", cause);
    }
    if (deps.r2) {
      try {
        await unpublishPublicSlateApp(deps.r2, { owner: deps.owner, slug: app.slug });
      } catch (cause) {
        deps.warn?.("slate:idle-archive", "Slate idle unpublish failed", cause);
      }
    }
  }
  return { archivedCount };
}
