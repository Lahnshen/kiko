import type { SlateApp, SlateVersionDetail } from "@kiko/protocol/slate";
import type { Env } from "../env.js";
import * as Slate from "../slate/index.js";
import { resolveAppSqlBackend } from "./slate-actor-adapter.js";
import type { DoRuntime } from "./runtime.js";

export interface SlateCronScheduledJob {
  readonly id: string;
  readonly callback: string;
  readonly payload: unknown;
  readonly time: number;
  readonly type?: "scheduled" | "delayed" | "cron" | "interval";
  readonly cron?: string;
}

export interface SlateCronScheduler {
  set(
    when: Date | string | number,
    callback: "runSlateCronJob",
    payload: SlateCronPayload,
    options?: { readonly idempotent?: boolean },
  ): Promise<{ readonly id: string }>;
  list(): Promise<readonly SlateCronScheduledJob[]>;
  cancel(id: string): Promise<boolean>;
}

export interface SlateCronSyncHost {
  readonly scheduler: SlateCronScheduler;
  readonly warn?: (key: string, message: string, cause: unknown) => void;
}

export interface SlateCronSyncAppHost extends SlateCronSyncHost {
  readonly domain: DoRuntime;
  readonly slate: Slate.SlateStore["Service"];
}

export interface SlateCronRuntimeHost extends SlateCronSyncAppHost {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  readonly getOwner: () => string;
  readonly warn: (key: string, message: string, cause: unknown) => void;
}

export interface SlateCronHost extends SlateCronRuntimeHost {
  readonly serverDeps: () => Slate.SlateServerDeps;
}

export function createSlateCronHost(
  host: SlateCronRuntimeHost,
  serverDeps: () => Slate.SlateServerDeps,
): SlateCronHost {
  return {
    ctx: host.ctx,
    env: host.env,
    domain: host.domain,
    slate: host.slate,
    scheduler: host.scheduler,
    getOwner: host.getOwner,
    warn: host.warn,
    serverDeps,
  };
}

/** Re-reads an app's active version and reconciles its Scheduler entries with declared cron. */
export async function syncSlateCronForApp(
  host: SlateCronSyncAppHost,
  app: SlateApp | null,
): Promise<void> {
  if (!app) return;
  try {
    const version = await host.domain.runPromise(
      host.slate.getVersion(app.id, app.activeVersionId),
    );
    await syncSlateCronSchedules(host, app, version ?? null);
  } catch (cause) {
    host.warn?.("slate:cron", "Slate cron sync failed", cause);
  }
}

export interface SlateCronPayload {
  readonly appId: string;
  readonly cronName: string;
}

export interface SlateCronExecutionResult {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly reason?: string;
  readonly result?: unknown;
  readonly error?: string;
  readonly logs: readonly string[];
}

function readCronPayload(payload: unknown): SlateCronPayload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { appId, cronName } = payload as {
    readonly appId?: unknown;
    readonly cronName?: unknown;
  };
  if (typeof appId !== "string" || typeof cronName !== "string") return null;
  return { appId, cronName };
}

/**
 * Reconciles TockDO's Scheduler with one Slate app's active cron export.
 * Stale jobs for the app are cancelled; active apps get one job per declared cron.
 */
export async function syncSlateCronSchedules(
  host: SlateCronSyncHost,
  app: SlateApp,
  version: SlateVersionDetail | null | undefined,
): Promise<void> {
  const desired = app.lifecycle === "active" ? (version?.serverMeta?.cron ?? []) : [];
  const desiredByKey = new Map<
    string,
    { readonly name: string; readonly schedule: string }
  >();
  for (const spec of desired) {
    if (!spec.name || !spec.schedule) continue;
    desiredByKey.set(`${spec.name}\u0000${spec.schedule}`, spec);
  }

  const existing = await host.scheduler.list();
  const kept = new Set<string>();
  for (const job of existing) {
    if (job.callback !== "runSlateCronJob") continue;
    const payload = readCronPayload(job.payload);
    if (!payload || payload.appId !== app.id) continue;
    const key = `${payload.cronName}\u0000${job.cron ?? ""}`;
    if (desiredByKey.has(key) && !kept.has(key)) {
      kept.add(key);
      continue;
    }
    await host.scheduler.cancel(job.id);
  }

  for (const [key, spec] of desiredByKey) {
    if (kept.has(key)) continue;
    try {
      await host.scheduler.set(
        spec.schedule,
        "runSlateCronJob",
        { appId: app.id, cronName: spec.name },
        { idempotent: true },
      );
    } catch (cause) {
      host.warn?.(
        `slate:cron:${spec.name}`,
        `Slate cron schedule "${spec.name}" is invalid`,
        cause,
      );
    }
  }
}

async function recordCronError(
  host: SlateCronHost,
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

/** Runs one declared Slate cron job directly in QuickJS, without waking a model. */
export async function executeSlateCronJob(
  host: SlateCronHost,
  payload: SlateCronPayload,
): Promise<SlateCronExecutionResult> {
  const app = await host.domain.runPromise(host.slate.get(payload.appId));
  if (!app || app.lifecycle !== "active") {
    return {
      ok: true,
      skipped: true,
      reason: app ? `app_${app.lifecycle}` : "app_not_found",
      logs: [],
    };
  }
  const version = await host.domain.runPromise(
    host.slate.getVersion(app.id, app.activeVersionId),
  );
  if (!version || version.serverMeta === null) {
    return { ok: true, skipped: true, reason: "no_server_backend", logs: [] };
  }
  const serverJs = version.compiledFiles["server.js"];
  if (serverJs === undefined) {
    return { ok: true, skipped: true, reason: "server_file_missing", logs: [] };
  }
  const declared = version.serverMeta.cron.some(
    (spec) => spec.name === payload.cronName,
  );
  if (!declared) {
    return { ok: true, skipped: true, reason: "cron_not_found", logs: [] };
  }
  const resolved = resolveAppSqlBackend(host, app.id);
  try {
    await resolved.applyMigrations(version.serverMeta.migrations);
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    await recordCronError(host, app.id, version.id, error);
    return { ok: false, error, logs: [] };
  }
  const result = await Slate.runSlateCron({
    serverJs,
    serverMeta: version.serverMeta,
    appStorage: resolved.backend,
    cronName: payload.cronName,
    deps: host.serverDeps(),
  });
  if (!result.ok) {
    await recordCronError(host, app.id, version.id, result.error ?? "cron_failed");
  }
  return result;
}
