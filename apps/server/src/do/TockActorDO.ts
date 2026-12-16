import { DurableObject } from "cloudflare:workers";
import { PACKAGE_LIMITS } from "@kiko/protocol/packages";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Predicate from "effect/Predicate";
import type { Env } from "../env.js";
import { PackageActorError } from "../packages/errors.js";
import { encodeJson } from "../platform/Json.js";
import {
  ACTOR_TABLE_STATEMENTS,
  createWarmActorSandbox,
  decodeRecordJson,
  defaultCreateActorSandbox,
  DEFAULT_MIN_ACTOR_ALARM_DELAY_SECONDS,
  ensuredActorSql,
  ensureActorTablesOnce,
  errorMessage,
  MAX_ACTOR_LOG_ROWS,
  MAX_ACTOR_SQL_ROWS,
  MAX_DUE_ALARMS_PER_TICK,
  MAX_PENDING_ALARMS_PER_ACTOR,
  readActorMeta,
  readTableCount,
  runActorExportInSandbox,
  syncNextAlarm,
  validateActorSql,
  type ActorAlarmFireResult,
  type ActorCoreContext,
  type ActorCoreOptions,
  type ActorMetaRow,
  type ActorSandboxFactory,
  type ActorStatus,
  type ActorStorageLike,
  type CallActorInput,
  type CallActorResult,
  type DestroyActorResult,
  type InitActorInput,
  type InitActorResult,
  type RunAlarmResult,
} from "./actor-sandbox.js";
import {
  slateActorApplyMigrations,
  slateActorDestroyDb,
  slateActorKvOp,
  slateActorSqlQuery,
  type SlateActorKvRequest,
  type SlateActorSqlQueryResult,
  type SlateMigrationResult,
} from "./actor-slate-sql.js";
import {
  SlateActorRealtimeHub,
  type SlatePresenceSnapshot,
  type SlateRealtimeEvent,
} from "./actor-slate-realtime.js";

export { slateActorDoName } from "./actor-slate-sql.js";
export type {
  SlateActorKvListEntry,
  SlateActorKvRequest,
  SlateActorSqlQueryResult,
  SlateMigrationResult,
} from "./actor-slate-sql.js";
export type { SlatePresenceSnapshot, SlateRealtimeEvent } from "./actor-slate-realtime.js";

export {
  ACTOR_TABLE_STATEMENTS,
  DEFAULT_MIN_ACTOR_ALARM_DELAY_SECONDS,
  ensureActorTablesOnce,
  MAX_ACTOR_LOG_ROWS,
  MAX_ACTOR_SQL_ROWS,
  MAX_PENDING_ALARMS_PER_ACTOR,
  validateActorSql,
  type ActorAlarmFireResult,
  type ActorCoreContext,
  type ActorCoreOptions,
  type ActorSandboxFactory,
  type ActorStatus,
  type ActorStorageLike,
  type CallActorInput,
  type CallActorResult,
  type DestroyActorResult,
  type InitActorInput,
  type InitActorResult,
  type RunAlarmResult,
};

export interface SlateActorRpcStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  slateApplyMigrations(migrations: readonly string[]): Promise<SlateMigrationResult>;
  slateSqlQuery(
    query: string,
    bindings?: readonly (string | number | null)[],
  ): Promise<SlateActorSqlQueryResult>;
  slateKvOp(op: SlateActorKvRequest): Promise<unknown>;
  slateDestroyDb(): Promise<{ readonly destroyed: true }>;
  slateBroadcast(topic: string, payload: unknown): Promise<SlateRealtimeEvent>;
  slatePresence(): Promise<SlatePresenceSnapshot>;
  slateRecentEvents(sinceId?: number): Promise<readonly SlateRealtimeEvent[]>;
}

export interface ActorCore {
  readonly initActor: (input: InitActorInput) => Effect.Effect<InitActorResult, PackageActorError>;
  readonly callActor: (input: CallActorInput) => Effect.Effect<CallActorResult, PackageActorError>;
  readonly getStatus: () => Effect.Effect<ActorStatus>;
  readonly destroyActor: () => Effect.Effect<DestroyActorResult, PackageActorError>;
  readonly runAlarm: () => Effect.Effect<RunAlarmResult, PackageActorError>;
}

export function createActorCore(
  storage: ActorStorageLike,
  _ctx?: ActorCoreContext,
  options?: ActorCoreOptions,
): ActorCore {
  const createSandbox = options?.createSandbox ?? defaultCreateActorSandbox;
  const maxFuel = options?.maxFuel ?? PACKAGE_LIMITS.maxActionFuel;
  const memoryLimit = options?.memoryLimit ?? PACKAGE_LIMITS.maxActionMemoryBytes;
  const warmSandbox = createWarmActorSandbox(
    storage,
    createSandbox,
    maxFuel,
    memoryLimit,
    options?.minAlarmDelaySeconds,
  );

  const initActor = Effect.fn("TockActorDO.initActor")(function* (
    input: InitActorInput,
  ): Effect.fn.Return<InitActorResult, PackageActorError> {
    if (!input.actorId.trim() || !input.packageId.trim() || !input.owner.trim()) {
      return yield* new PackageActorError({
        packageId: input.packageId,
        actorId: input.actorId,
        message: "actor_init_invalid_identity",
      });
    }

    ensureActorTablesOnce(storage.sql);
    const clock = yield* Clock.clockWith(Effect.succeed);
    const now = yield* Clock.currentTimeMillis;
    const existing = readActorMeta(storage.sql);

    if (existing) {
      const nextConfig = input.config ?? existing.config;
      const configJson = yield* encodeJson(nextConfig);
      storage.sql.exec(
        `UPDATE actor_meta
         SET label = ?, server_source = ?, config_json = ?, status = 'active', updated_at = ?
         WHERE id = 1`,
        input.label,
        input.serverSource,
        configJson,
        now,
      );
      return {
        initialized: true,
        created: false,
        actorId: existing.actorId,
        packageId: existing.packageId,
        label: input.label,
        status: "active",
      };
    }

    const config = input.config ?? {};
    const configJson = yield* encodeJson(config);
    storage.sql.exec(
      `INSERT INTO actor_meta (id, owner, package_id, actor_id, label, status, server_source, config_json, created_at, updated_at)
       VALUES (1, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      input.owner,
      input.packageId,
      input.actorId,
      input.label,
      input.serverSource,
      configJson,
      now,
      now,
    );

    const meta: ActorMetaRow = {
      owner: input.owner,
      packageId: input.packageId,
      actorId: input.actorId,
      label: input.label,
      status: "active",
      serverSource: input.serverSource,
      config,
      createdAt: now,
      updatedAt: now,
    };

    const outcome = yield* Effect.tryPromise({
      try: () =>
        runActorExportInSandbox({
          storage,
          meta,
          source: input.serverSource,
          action: "onInit",
          payload: input.init ?? {},
          optional: true,
          passActorOnly: false,
          nowMs: () => clock.currentTimeMillisUnsafe(),
          warmSandbox,
        }),
      catch: (cause) =>
        new PackageActorError({
          packageId: input.packageId,
          actorId: input.actorId,
          message: `actor_on_init_failed:${errorMessage(cause)}`,
        }),
    }).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          storage.sql.exec("DELETE FROM actor_meta WHERE id = 1");
        }),
      ),
    );

    return {
      initialized: true,
      created: true,
      actorId: input.actorId,
      packageId: input.packageId,
      label: input.label,
      status: "active",
      ...(outcome.missing ? {} : { initResult: outcome.value }),
    };
  });

  const callActor = Effect.fn("TockActorDO.callActor")(function* (
    input: CallActorInput,
  ): Effect.fn.Return<CallActorResult, PackageActorError> {
    if (!input.action.trim()) {
      return yield* new PackageActorError({
        packageId: "",
        actorId: "",
        message: "actor_action_required",
      });
    }

    ensureActorTablesOnce(storage.sql);
    const meta = readActorMeta(storage.sql);
    if (!meta) {
      return yield* new PackageActorError({
        packageId: "",
        actorId: "",
        message: "actor_not_initialized",
      });
    }

    const clock = yield* Clock.clockWith(Effect.succeed);
    const source = input.serverSource ?? meta.serverSource;
    const effectiveMeta = source !== meta.serverSource ? { ...meta, serverSource: source } : meta;

    const outcome = yield* Effect.tryPromise({
      try: () =>
        runActorExportInSandbox({
          storage,
          meta: effectiveMeta,
          source,
          action: input.action,
          payload: input.args ?? {},
          optional: false,
          passActorOnly: false,
          nowMs: () => clock.currentTimeMillisUnsafe(),
          warmSandbox,
        }),
      catch: (cause) =>
        new PackageActorError({
          packageId: meta.packageId,
          actorId: meta.actorId,
          message: `actor_call_failed:${input.action}:${errorMessage(cause)}`,
        }),
    });

    if (source !== meta.serverSource) {
      const updatedAt = yield* Clock.currentTimeMillis;
      storage.sql.exec(
        "UPDATE actor_meta SET server_source = ?, updated_at = ? WHERE id = 1",
        source,
        updatedAt,
      );
    }

    return {
      ok: true,
      value: outcome.value,
      logs: outcome.logs,
    };
  });

  const getStatus = Effect.fn("TockActorDO.getStatus")(() =>
    Effect.sync((): ActorStatus => {
      ensureActorTablesOnce(storage.sql);
      const meta = readActorMeta(storage.sql);
      if (!meta) {
        return {
          initialized: false,
          actorId: null,
          packageId: null,
          label: null,
          status: "uninitialized",
          kvCount: 0,
          logCount: 0,
          alarmCount: 0,
          updatedAt: null,
        };
      }
      return {
        initialized: true,
        actorId: meta.actorId,
        packageId: meta.packageId,
        label: meta.label,
        status: meta.status,
        kvCount: readTableCount(storage.sql, "actor_kv"),
        logCount: readTableCount(storage.sql, "actor_log"),
        alarmCount: readTableCount(storage.sql, "actor_alarms"),
        updatedAt: meta.updatedAt,
      };
    }),
  );

  const destroyActor = Effect.fn("TockActorDO.destroyActor")(function* (): Effect.fn.Return<
    DestroyActorResult,
    PackageActorError
  > {
    ensureActorTablesOnce(storage.sql);
    const meta = readActorMeta(storage.sql);
    const clock = yield* Clock.clockWith(Effect.succeed);

    yield* Effect.tryPromise({
      try: () => storage.deleteAlarm(),
      catch: (cause) =>
        new PackageActorError({
          packageId: meta?.packageId ?? "",
          actorId: meta?.actorId ?? "",
          message: `actor_delete_alarm_failed:${errorMessage(cause)}`,
        }),
    });

    if (meta) {
      yield* Effect.tryPromise({
        try: () =>
          runActorExportInSandbox({
            storage,
            meta,
            source: meta.serverSource,
            action: "onDestroy",
            payload: {},
            optional: true,
            passActorOnly: true,
            allowAlarmSchedule: false,
            nowMs: () => clock.currentTimeMillisUnsafe(),
            warmSandbox,
          }),
        catch: () => undefined,
      }).pipe(Effect.ignore);
    }

    yield* Effect.tryPromise({
      try: () => storage.deleteAlarm(),
      catch: (cause) =>
        new PackageActorError({
          packageId: meta?.packageId ?? "",
          actorId: meta?.actorId ?? "",
          message: `actor_delete_alarm_failed:${errorMessage(cause)}`,
        }),
    });

    yield* Effect.tryPromise({
      try: () => storage.deleteAll(),
      catch: (cause) =>
        new PackageActorError({
          packageId: meta?.packageId ?? "",
          actorId: meta?.actorId ?? "",
          message: `actor_delete_all_failed:${errorMessage(cause)}`,
        }),
    });
    ensuredActorSql.delete(storage.sql);
    warmSandbox.dispose();

    return {
      destroyed: true,
      hadState: meta !== null,
    };
  });

  const runAlarm = Effect.fn("TockActorDO.runAlarm")(function* (): Effect.fn.Return<
    RunAlarmResult,
    PackageActorError
  > {
    ensureActorTablesOnce(storage.sql);
    const meta = readActorMeta(storage.sql);
    const clock = yield* Clock.clockWith(Effect.succeed);
    const now = yield* Clock.currentTimeMillis;

    const dueRows = storage.sql
      .exec(
        "SELECT id, due_at, payload_json FROM actor_alarms WHERE due_at <= ? ORDER BY due_at ASC, id ASC LIMIT ?",
        now,
        MAX_DUE_ALARMS_PER_TICK,
      )
      .toArray();

    const results: ActorAlarmFireResult[] = [];
    for (const row of dueRows) {
      const alarmId = Predicate.isString(row.id) ? row.id : "";
      if (!alarmId) continue;
      storage.sql.exec("DELETE FROM actor_alarms WHERE id = ?", alarmId);
      if (!meta) continue;

      const payload = decodeRecordJson(row.payload_json);
      const outcome = yield* Effect.tryPromise({
        try: () =>
          runActorExportInSandbox({
            storage,
            meta,
            source: meta.serverSource,
            action: "onAlarm",
            payload,
            optional: true,
            passActorOnly: false,
            nowMs: () => clock.currentTimeMillisUnsafe(),
            warmSandbox,
          }),
        catch: (cause) => errorMessage(cause),
      }).pipe(
        Effect.match({
          onSuccess: (res): ActorAlarmFireResult => ({
            alarmId,
            ok: true,
            ...(res.missing ? {} : { value: res.value }),
          }),
          onFailure: (err): ActorAlarmFireResult => ({
            alarmId,
            ok: false,
            error: err,
          }),
        }),
      );
      results.push(outcome);
    }

    yield* Effect.tryPromise({
      try: () => syncNextAlarm(storage),
      catch: (cause) =>
        new PackageActorError({
          packageId: meta?.packageId ?? "",
          actorId: meta?.actorId ?? "",
          message: `actor_reschedule_alarm_failed:${errorMessage(cause)}`,
        }),
    });

    const remaining = readTableCount(storage.sql, "actor_alarms");
    return {
      fired: results.length,
      remaining,
      results,
    };
  });

  return {
    initActor,
    callActor,
    getStatus,
    destroyActor,
    runAlarm,
  };
}

export class TockActorDO extends DurableObject<Env> {
  private readonly runtime = ManagedRuntime.make(Layer.empty);
  private readonly core: ActorCore;
  private readonly realtime: SlateActorRealtimeHub;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = createActorCore(ctx.storage, ctx);
    this.realtime = new SlateActorRealtimeHub(ctx);
  }

  override async fetch(request: Request): Promise<Response> {
    return this.realtime.handleFetch(request);
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.realtime.handleWebSocketMessage(ws, message);
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.realtime.handleWebSocketClose(ws, code, reason);
  }

  override async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.realtime.handleWebSocketError(ws);
  }

  initActor(input: InitActorInput): Promise<InitActorResult> {
    return this.runtime.runPromise(this.core.initActor(input));
  }

  callActor(input: CallActorInput): Promise<CallActorResult> {
    return this.runtime.runPromise(this.core.callActor(input));
  }

  getStatus(): Promise<ActorStatus> {
    return this.runtime.runPromise(this.core.getStatus());
  }

  destroyActor(): Promise<DestroyActorResult> {
    return this.runtime.runPromise(this.core.destroyActor());
  }

  async slateApplyMigrations(migrations: readonly string[]): Promise<SlateMigrationResult> {
    return await slateActorApplyMigrations(this.ctx.storage.sql, migrations);
  }

  async slateSqlQuery(
    query: string,
    bindings?: readonly (string | number | null)[],
  ): Promise<SlateActorSqlQueryResult> {
    return slateActorSqlQuery(this.ctx.storage.sql, query, bindings);
  }

  async slateKvOp(op: SlateActorKvRequest): Promise<unknown> {
    return slateActorKvOp(this.ctx.storage.sql, op);
  }

  async slateDestroyDb(): Promise<{ destroyed: true }> {
    return await slateActorDestroyDb(this.ctx.storage);
  }

  async slateBroadcast(topic: string, payload: unknown): Promise<SlateRealtimeEvent> {
    return this.realtime.broadcast(topic, payload);
  }

  async slatePresence(): Promise<SlatePresenceSnapshot> {
    return this.realtime.presence();
  }

  async slateRecentEvents(sinceId?: number): Promise<readonly SlateRealtimeEvent[]> {
    return this.realtime.recentEvents(sinceId);
  }

  override async alarm(): Promise<void> {
    await this.runtime.runPromise(this.core.runAlarm());
  }
}
