import { PACKAGE_LIMITS } from "@kiko/protocol/packages";
import { init as initEsModuleLexer, parse as parseEsModule } from "es-module-lexer/minimal/js";
import type {
  ActorStatus,
  CallActorInput,
  CallActorResult,
  DestroyActorResult,
  InitActorInput,
  InitActorResult,
} from "../do/TockActorDO.js";
import type { SandboxOptions } from "../runtime/djs-wasm.js";
import type { ActorDispatcher, ActorStub } from "./Actors.js";
import { PackageActorError } from "./errors.js";

/** Free-tier virtual actors floor alarm delays at 60s unless overridden for tests. */
export const MIN_VIRTUAL_ALARM_DELAY_SECONDS = 60;
export const MAX_VIRTUAL_ALARMS_PER_ACTOR = 16;
export const MAX_VIRTUAL_LOG_ENTRIES = 500;
export const MAX_KV_KEYS = 256;
export const MAX_STATE_BYTES = 1_500_000;

const VIRTUAL_ACTOR_TABLE_STATEMENT = `CREATE TABLE IF NOT EXISTS tock_virtual_actors (
  actor_key TEXT PRIMARY KEY,
  package_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID, STRICT`;

const ensuredVirtualSql = new WeakSet<SqlStorage>();

const textEncoder = new TextEncoder();

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asPlainRecord(value: unknown): Readonly<Record<string, unknown>> {
  return isRecord(value) ? value : {};
}

function jsonString(value: unknown): string {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? "null" : encoded;
}

function parseRecordJson(raw: string): Readonly<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function encodeConfigJson(config: Readonly<Record<string, unknown>>): string {
  const encoded = JSON.stringify(config);
  if (typeof encoded !== "string") throw new Error("virtual_actor_config_encode_failed");
  return encoded;
}

interface VirtualActorMeta {
  readonly owner: string;
  readonly packageId: string;
  readonly actorId: string;
  readonly label: string;
  readonly status: "active" | "paused" | "archived";
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface VirtualActorKvEntry {
  readonly value: unknown;
  readonly updatedAt: number;
}

interface VirtualActorLogEntry {
  readonly seq: number;
  readonly level: string;
  readonly message: string;
  readonly data: unknown;
  readonly createdAt: number;
}

interface VirtualActorAlarmEntry {
  readonly id: string;
  readonly dueAt: number;
  readonly payload: unknown;
  readonly createdAt: number;
}

interface MutableVirtualActorState {
  meta: VirtualActorMeta;
  serverSource: string;
  configJson: string;
  kv: Record<string, VirtualActorKvEntry>;
  log: VirtualActorLogEntry[];
  alarms: VirtualActorAlarmEntry[];
  nextLogSeq: number;
}

interface LoadedVirtualActor {
  readonly version: number;
  readonly state: MutableVirtualActorState;
}

function ensureVirtualActorTable(sql: SqlStorage): void {
  if (ensuredVirtualSql.has(sql)) return;
  sql.exec(VIRTUAL_ACTOR_TABLE_STATEMENT);
  ensuredVirtualSql.add(sql);
}

function readVirtualActorRow(
  sql: SqlStorage,
  actorKey: string,
): Record<string, SqlStorageValue> | null {
  const query = "SELECT version, state_json FROM tock_virtual_actors WHERE actor_key = ?";
  try {
    ensureVirtualActorTable(sql);
    const rows = sql.exec<Record<string, SqlStorageValue>>(query, actorKey).toArray();
    return rows[0] ?? null;
  } catch {
    // `storage.deleteAll()` can drop the table underneath a long-lived SqlStorage handle.
    ensuredVirtualSql.delete(sql);
    ensureVirtualActorTable(sql);
    const rows = sql.exec<Record<string, SqlStorageValue>>(query, actorKey).toArray();
    return rows[0] ?? null;
  }
}

function decodeState(raw: unknown): MutableVirtualActorState {
  if (typeof raw !== "string") throw new Error("virtual_actor_state_corrupt");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("virtual_actor_state_corrupt");
  }
  if (!isRecord(parsed) || !isRecord(parsed.meta)) {
    throw new Error("virtual_actor_state_corrupt");
  }
  const metaRaw = parsed.meta;
  const rawStatus = metaRaw.status;
  const status: VirtualActorMeta["status"] =
    rawStatus === "paused" || rawStatus === "archived" ? rawStatus : "active";
  const meta: VirtualActorMeta = {
    owner: typeof metaRaw.owner === "string" ? metaRaw.owner : "",
    packageId: typeof metaRaw.packageId === "string" ? metaRaw.packageId : "",
    actorId: typeof metaRaw.actorId === "string" ? metaRaw.actorId : "",
    label: typeof metaRaw.label === "string" ? metaRaw.label : "",
    status,
    createdAt: typeof metaRaw.createdAt === "number" ? metaRaw.createdAt : 0,
    updatedAt: typeof metaRaw.updatedAt === "number" ? metaRaw.updatedAt : 0,
  };

  const kv = Object.create(null) as Record<string, VirtualActorKvEntry>;
  if (isRecord(parsed.kv)) {
    for (const [key, entry] of Object.entries(parsed.kv)) {
      if (!isRecord(entry)) continue;
      kv[key] = {
        value: entry.value === undefined ? null : entry.value,
        updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
      };
    }
  }

  const log: VirtualActorLogEntry[] = [];
  if (Array.isArray(parsed.log)) {
    for (const entry of parsed.log) {
      if (!isRecord(entry)) continue;
      log.push({
        seq: typeof entry.seq === "number" ? entry.seq : log.length + 1,
        level: typeof entry.level === "string" ? entry.level : "info",
        message: typeof entry.message === "string" ? entry.message : "",
        data: entry.data === undefined ? null : entry.data,
        createdAt: typeof entry.createdAt === "number" ? entry.createdAt : 0,
      });
    }
  }

  const alarms: VirtualActorAlarmEntry[] = [];
  if (Array.isArray(parsed.alarms)) {
    for (const entry of parsed.alarms) {
      if (!isRecord(entry) || typeof entry.id !== "string") continue;
      alarms.push({
        id: entry.id,
        dueAt: typeof entry.dueAt === "number" ? entry.dueAt : 0,
        payload: entry.payload === undefined ? {} : entry.payload,
        createdAt: typeof entry.createdAt === "number" ? entry.createdAt : 0,
      });
    }
  }

  const fallbackSeq = log.reduce((max, entry) => Math.max(max, entry.seq), 0) + 1;
  return {
    meta,
    serverSource: typeof parsed.serverSource === "string" ? parsed.serverSource : "",
    configJson: typeof parsed.configJson === "string" ? parsed.configJson : "{}",
    kv,
    log: log.slice(-MAX_VIRTUAL_LOG_ENTRIES),
    alarms: alarms.slice(-MAX_VIRTUAL_ALARMS_PER_ACTOR),
    nextLogSeq: typeof parsed.nextLogSeq === "number" ? parsed.nextLogSeq : fallbackSeq,
  };
}

function loadVirtualActor(sql: SqlStorage, actorKey: string): LoadedVirtualActor | null {
  const row = readVirtualActorRow(sql, actorKey);
  if (!row) return null;
  const version = typeof row.version === "number" ? row.version : 1;
  return { version, state: decodeState(row.state_json) };
}

function serializeState(state: MutableVirtualActorState): string {
  const json = JSON.stringify(state);
  if (typeof json !== "string") throw new Error("virtual_actor_state_encode_failed");
  const bytes = textEncoder.encode(json).byteLength;
  if (bytes > MAX_STATE_BYTES) {
    throw new Error(`virtual_actor_state_too_large:max_${MAX_STATE_BYTES}`);
  }
  return json;
}

function writeVirtualActorRow(
  sql: SqlStorage,
  actorKey: string,
  state: MutableVirtualActorState,
  version: number,
): void {
  const stateJson = serializeState(state);
  sql.exec(
    `INSERT INTO tock_virtual_actors (actor_key, package_id, actor_id, version, state_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(actor_key) DO UPDATE SET
       package_id = excluded.package_id,
       actor_id = excluded.actor_id,
       version = excluded.version,
       state_json = excluded.state_json,
       updated_at = excluded.updated_at`,
    actorKey,
    state.meta.packageId,
    state.meta.actorId,
    version,
    stateJson,
    state.meta.updatedAt,
  );
}

interface PreparedModule {
  readonly body: string;
  readonly exportNames: ReadonlySet<string>;
}

const VALID_IDENT_RE = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;
const PREPARED_MODULE_CACHE_MAX = 32;
const preparedModuleCache = new Map<string, PreparedModule>();

function prepareActorModule(source: string): Promise<PreparedModule> {
  const cached = preparedModuleCache.get(source);
  if (cached) return Promise.resolve(cached);

  return initEsModuleLexer().then(() => {
    const [imports, exports] = parseEsModule(source);
    if (imports.length > 0) {
      const first = imports[0];
      throw new Error(`actor_imports_disallowed:${first?.n ?? "dynamic"}`);
    }

    const exportNames = new Set<string>();
    const exportBindings: string[] = [];

    for (const exp of exports) {
      exportNames.add(exp.n);
      if (exp.n === "default") {
        const local = exp.ln && VALID_IDENT_RE.test(exp.ln) ? exp.ln : "__tock_default__";
        exportBindings.push(`__exports["default"] = ${local};`);
      } else {
        const local = exp.ln && VALID_IDENT_RE.test(exp.ln) ? exp.ln : exp.n;
        if (VALID_IDENT_RE.test(local)) {
          exportBindings.push(`__exports[${JSON.stringify(exp.n)}] = ${local};`);
        }
      }
    }

    const transformed = source
      .replace(/^\s*export\s+default\s+(?=(?:async\s+)?function\s+[a-zA-Z_$][a-zA-Z0-9_$]*)/gm, "")
      .replace(/^\s*export\s+default\s+/gm, "const __tock_default__ = ")
      .replace(/^\s*export\s*\{[^}]*\}\s*;?/gm, "")
      .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "");

    const body = ["const __exports = Object.create(null);", transformed, ...exportBindings].join(
      "\n",
    );

    const prepared: PreparedModule = { body, exportNames };
    if (preparedModuleCache.size >= PREPARED_MODULE_CACHE_MAX) {
      const oldest = preparedModuleCache.keys().next().value;
      if (oldest !== undefined) preparedModuleCache.delete(oldest);
    }
    preparedModuleCache.set(source, prepared);
    return prepared;
  });
}

const compiledActorScripts = new Map<string, string>();

function buildActorInvokeScript(source: string, body: string, passActorOnly: boolean): string {
  const key = `${passActorOnly ? "1" : "0"}:${source}`;
  const existing = compiledActorScripts.get(key);
  if (existing !== undefined) return existing;
  const invokeLine = passActorOnly
    ? "return { __tock_missing__: false, value: await __fn(actor) };"
    : "return { __tock_missing__: false, value: await __fn(__payload, actor) };";
  const script = [
    "const actor = Object.freeze({",
    "  id: __meta.actorId,",
    "  packageId: __meta.packageId,",
    "  label: __meta.label,",
    "  config: __meta.config,",
    "  kv: Object.freeze({",
    "    get: (key) => __actor.kvGet(key),",
    "    set: (key, value) => __actor.kvSet(key, value),",
    "    delete: (key) => __actor.kvDelete(key),",
    "    list: (prefix) => __actor.kvList(prefix),",
    "  }),",
    "  log: Object.freeze({",
    "    append: (a, b, c) => __actor.logAppend(a, b, c),",
    "    recent: (limit) => __actor.logRecent(limit),",
    "  }),",
    "  sql: (query, bindings) => __actor.sql(query, bindings),",
    "  alarm: Object.freeze({",
    "    schedule: (delaySeconds, payload) => __actor.alarmSchedule(delaySeconds, payload),",
    "    cancel: (alarmId) => __actor.alarmCancel(alarmId),",
    "  }),",
    "});",
    body,
    "const __fn = typeof __exports[__action] === 'function'",
    "  ? __exports[__action]",
    "  : (__exports.default && typeof __exports.default[__action] === 'function'",
    "      ? __exports.default[__action]",
    "      : undefined);",
    "if (!__fn) {",
    "  if (__optional) return { __tock_missing__: true };",
    "  throw new Error('actor_action_not_found:' + __action);",
    "}",
    invokeLine,
  ].join("\n");
  if (compiledActorScripts.size >= 128) compiledActorScripts.clear();
  compiledActorScripts.set(key, script);
  return script;
}

const MAX_SANDBOX_LOGS = 100;

interface PendingAlarmSchedule {
  readonly alarmId: string;
  readonly delaySeconds: number;
  readonly payload: Readonly<Record<string, unknown>>;
}

interface VirtualActorHostContext {
  readonly state: MutableVirtualActorState;
  readonly nowMs: () => number;
  readonly minAlarmDelaySeconds: number;
  readonly allowAlarmSchedule: () => boolean;
  readonly markDirty: () => void;
  readonly pendingAlarms: PendingAlarmSchedule[];
}

function buildVirtualActorHostFunctions(
  ctx: VirtualActorHostContext,
): NonNullable<SandboxOptions["asyncFunctions"]> {
  const { state, nowMs } = ctx;
  const maxDelayLabel = ctx.minAlarmDelaySeconds;
  return {
    "__actor.kvGet": (rawKey: unknown) => {
      if (typeof rawKey !== "string" || rawKey.length === 0) {
        throw new Error("actor_kv_invalid_key");
      }
      const entry = state.kv[rawKey];
      return entry ? entry.value : null;
    },
    "__actor.kvSet": (rawKey: unknown, value: unknown) => {
      if (typeof rawKey !== "string" || rawKey.length === 0) {
        throw new Error("actor_kv_invalid_key");
      }
      const normalized = value === undefined ? null : value;
      const encoded = jsonString(normalized);
      if (textEncoder.encode(encoded).byteLength > MAX_STATE_BYTES) {
        throw new Error(`virtual_actor_state_too_large:max_${MAX_STATE_BYTES}`);
      }
      if (!Object.hasOwn(state.kv, rawKey) && Object.keys(state.kv).length >= MAX_KV_KEYS) {
        throw new Error(`virtual_actor_kv_limit_exceeded:max_${MAX_KV_KEYS}`);
      }
      const now = nowMs();
      state.kv[rawKey] = { value: normalized, updatedAt: now };
      ctx.markDirty();
      return { ok: true, key: rawKey };
    },
    "__actor.kvDelete": (rawKey: unknown) => {
      if (typeof rawKey !== "string" || rawKey.length === 0) {
        throw new Error("actor_kv_invalid_key");
      }
      if (!Object.hasOwn(state.kv, rawKey)) return false;
      delete state.kv[rawKey];
      ctx.markDirty();
      return true;
    },
    "__actor.kvList": (rawPrefix?: unknown) => {
      const prefix = typeof rawPrefix === "string" ? rawPrefix : "";
      const keys = Object.keys(state.kv)
        .filter((key) => prefix.length === 0 || key.startsWith(prefix))
        .sort();
      return keys.slice(0, MAX_KV_KEYS).map((key) => {
        const entry = state.kv[key]!;
        return { key, value: entry.value, updatedAt: entry.updatedAt };
      });
    },
    "__actor.logAppend": (first: unknown, second?: unknown, third?: unknown) => {
      let level = "info";
      let message = "";
      let data: unknown = undefined;
      if (isRecord(first)) {
        level = typeof first.level === "string" && first.level.length > 0 ? first.level : "info";
        message =
          typeof first.message === "string" ? first.message : jsonString(first.message ?? "");
        data = first.data;
      } else if (second === undefined) {
        level = "info";
        message = typeof first === "string" ? first : jsonString(first ?? "");
      } else {
        level = typeof first === "string" && first.length > 0 ? first : "info";
        message = typeof second === "string" ? second : jsonString(second ?? "");
        data = third;
      }
      const now = nowMs();
      const entry: VirtualActorLogEntry = {
        seq: state.nextLogSeq,
        level,
        message,
        data: data === undefined ? null : data,
        createdAt: now,
      };
      state.nextLogSeq += 1;
      state.log.push(entry);
      if (state.log.length > MAX_VIRTUAL_LOG_ENTRIES) {
        state.log.splice(0, state.log.length - MAX_VIRTUAL_LOG_ENTRIES);
      }
      ctx.markDirty();
      return { seq: entry.seq, createdAt: now };
    },
    "__actor.logRecent": (rawLimit?: unknown) => {
      const limit =
        typeof rawLimit === "number" && Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
          : 50;
      return state.log.slice(-limit).map((entry) => ({
        seq: entry.seq,
        level: entry.level,
        message: entry.message,
        data: entry.data,
        createdAt: entry.createdAt,
      }));
    },
    "__actor.sql": () => {
      throw new Error("virtual_actor_sql_not_supported");
    },
    "__actor.alarmSchedule": (rawDelaySeconds: unknown, rawPayload?: unknown) => {
      if (!ctx.allowAlarmSchedule()) {
        throw new Error("actor_alarm_schedule_blocked_during_destroy");
      }
      if (
        typeof rawDelaySeconds !== "number" ||
        !Number.isFinite(rawDelaySeconds) ||
        rawDelaySeconds < 0
      ) {
        throw new Error("actor_alarm_invalid_delay");
      }
      if (rawDelaySeconds < maxDelayLabel) {
        throw new Error(`virtual_actor_alarm_delay_below_minimum:${maxDelayLabel}`);
      }
      if (state.alarms.length >= MAX_VIRTUAL_ALARMS_PER_ACTOR) {
        throw new Error(`virtual_actor_alarm_limit_exceeded:max_${MAX_VIRTUAL_ALARMS_PER_ACTOR}`);
      }
      const now = nowMs();
      const dueAt = now + Math.round(rawDelaySeconds * 1_000);
      const alarmId = `alm_${crypto.randomUUID()}`;
      const payload = asPlainRecord(rawPayload);
      state.alarms.push({ id: alarmId, dueAt, payload, createdAt: now });
      ctx.pendingAlarms.push({ alarmId, delaySeconds: rawDelaySeconds, payload });
      ctx.markDirty();
      return { alarmId, dueAt };
    },
    "__actor.alarmCancel": (rawAlarmId: unknown) => {
      if (typeof rawAlarmId !== "string" || rawAlarmId.length === 0) {
        throw new Error("actor_alarm_invalid_id");
      }
      const index = state.alarms.findIndex((alarm) => alarm.id === rawAlarmId);
      if (index < 0) return false;
      state.alarms.splice(index, 1);
      ctx.markDirty();
      return true;
    },
  };
}

interface SandboxExecutionInput {
  readonly state: MutableVirtualActorState;
  readonly source: string;
  readonly action: string;
  readonly payload: unknown;
  readonly optional: boolean;
  readonly passActorOnly: boolean;
  readonly allowAlarmSchedule: boolean;
  readonly minAlarmDelaySeconds: number;
  readonly markDirty: () => void;
  readonly pendingAlarms: PendingAlarmSchedule[];
}

interface SandboxActionOutcome {
  readonly missing: boolean;
  readonly value: unknown;
  readonly logs: readonly string[];
}

async function executeVirtualActorExport(
  input: SandboxExecutionInput,
): Promise<SandboxActionOutcome> {
  const prepared = await prepareActorModule(input.source);
  if (
    input.optional &&
    !prepared.exportNames.has(input.action) &&
    !prepared.exportNames.has("default")
  ) {
    return { missing: true, value: undefined, logs: [] };
  }

  const logs: string[] = [];
  const pushLog = (...args: unknown[]) => {
    if (logs.length >= MAX_SANDBOX_LOGS) return;
    logs.push(args.map((arg) => (typeof arg === "string" ? arg : jsonString(arg))).join(" "));
  };
  const nowMs = () => Date.now();
  const hostFunctions = buildVirtualActorHostFunctions({
    state: input.state,
    nowMs,
    minAlarmDelaySeconds: input.minAlarmDelaySeconds,
    allowAlarmSchedule: () => input.allowAlarmSchedule,
    markDirty: input.markDirty,
    pendingAlarms: input.pendingAlarms,
  });

  const { createDjsSandbox } = await import("../runtime/djs-wasm.js");
  const sandbox = await createDjsSandbox({
    memoryLimit: PACKAGE_LIMITS.maxActionMemoryBytes,
    maxFuel: PACKAGE_LIMITS.maxActionFuel,
    jsonBoundary: true,
    frozenBuiltins: true,
    typescript: false,
    now: nowMs,
    console: {
      log: pushLog,
      info: pushLog,
      warn: pushLog,
      error: pushLog,
      debug: pushLog,
    },
    asyncFunctions: hostFunctions,
  });
  try {
    const script = buildActorInvokeScript(input.source, prepared.body, input.passActorOnly);
    const raw = await sandbox.runAsync(script, {
      __meta: {
        actorId: input.state.meta.actorId,
        packageId: input.state.meta.packageId,
        label: input.state.meta.label,
        config: parseRecordJson(input.state.configJson),
      },
      __action: input.action,
      __payload: input.payload,
      __optional: input.optional,
    });
    const record = asPlainRecord(raw);
    return {
      missing: record.__tock_missing__ === true,
      value: record.value,
      logs,
    };
  } finally {
    sandbox.dispose();
  }
}

export interface VirtualActorAlarmRunResult {
  readonly alarmId: string;
  readonly ok: boolean;
  readonly fired: boolean;
  readonly value?: unknown;
  readonly error?: string;
  readonly remaining: number;
}

export interface CreateVirtualActorDispatcherDeps {
  readonly sql: SqlStorage;
  /**
   * Hooks TockDO's existing scheduler. The third argument is
   * `{ alarmId, payload }` so the scheduler can later call
   * `runVirtualActorAlarm(actorKey, alarmId)`.
   */
  readonly scheduleAlarm?: (
    actorKey: string,
    delaySeconds: number,
    payload: unknown,
  ) => Promise<void> | void;
  readonly minAlarmDelaySeconds?: number;
}

export interface VirtualActorDispatcher extends ActorDispatcher {
  readonly runVirtualActorAlarm: (
    actorKey: string,
    alarmId: string,
  ) => Promise<VirtualActorAlarmRunResult>;
}

function createActorLock(): <T>(actorKey: string, fn: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<void>>();
  return async <T>(actorKey: string, fn: () => Promise<T>): Promise<T> => {
    const previous = tails.get(actorKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(
      () => gate,
      () => gate,
    );
    tails.set(actorKey, chained);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(actorKey) === chained) tails.delete(actorKey);
    }
  };
}

export function createVirtualActorDispatcher(
  deps: CreateVirtualActorDispatcherDeps,
): VirtualActorDispatcher {
  const { sql, scheduleAlarm } = deps;
  const configuredMinDelay = deps.minAlarmDelaySeconds;
  const minAlarmDelaySeconds =
    typeof configuredMinDelay === "number" && Number.isFinite(configuredMinDelay)
      ? Math.max(0, configuredMinDelay)
      : MIN_VIRTUAL_ALARM_DELAY_SECONDS;
  const withActorLock = createActorLock();

  const flushPendingAlarms = async (
    actorKey: string,
    pending: readonly PendingAlarmSchedule[],
  ): Promise<void> => {
    if (!scheduleAlarm || pending.length === 0) return;
    for (const alarm of pending) {
      await scheduleAlarm(actorKey, alarm.delaySeconds, {
        alarmId: alarm.alarmId,
        payload: alarm.payload,
      });
    }
  };

  const makeStub = (actorKey: string): ActorStub => {
    const initActor = async (input: InitActorInput): Promise<InitActorResult> => {
      if (!input.actorId.trim() || !input.packageId.trim() || !input.owner.trim()) {
        throw new PackageActorError({
          packageId: input.packageId,
          actorId: input.actorId,
          message: "actor_init_invalid_identity",
        });
      }

      return withActorLock(actorKey, async () => {
        const now = Date.now();
        const existing = loadVirtualActor(sql, actorKey);
        if (existing) {
          const nextConfigJson =
            input.config !== undefined ? encodeConfigJson(input.config) : existing.state.configJson;
          const nextState: MutableVirtualActorState = {
            ...existing.state,
            meta: {
              ...existing.state.meta,
              label: input.label,
              status: "active",
              updatedAt: now,
            },
            serverSource: input.serverSource,
            configJson: nextConfigJson,
          };
          try {
            writeVirtualActorRow(sql, actorKey, nextState, existing.version + 1);
          } catch (cause) {
            throw new PackageActorError({
              packageId: existing.state.meta.packageId,
              actorId: existing.state.meta.actorId,
              message: `actor_init_failed:${errorMessage(cause)}`,
            });
          }
          return {
            initialized: true,
            created: false,
            actorId: existing.state.meta.actorId,
            packageId: existing.state.meta.packageId,
            label: input.label,
            status: "active",
          };
        }

        let configJson: string;
        try {
          configJson = encodeConfigJson(input.config ?? {});
        } catch (cause) {
          throw new PackageActorError({
            packageId: input.packageId,
            actorId: input.actorId,
            message: `actor_on_init_failed:${errorMessage(cause)}`,
          });
        }
        const state: MutableVirtualActorState = {
          meta: {
            owner: input.owner,
            packageId: input.packageId,
            actorId: input.actorId,
            label: input.label,
            status: "active",
            createdAt: now,
            updatedAt: now,
          },
          serverSource: input.serverSource,
          configJson,
          kv: Object.create(null) as Record<string, VirtualActorKvEntry>,
          log: [],
          alarms: [],
          nextLogSeq: 1,
        };
        const pendingAlarms: PendingAlarmSchedule[] = [];
        let outcome: SandboxActionOutcome;
        try {
          outcome = await executeVirtualActorExport({
            state,
            source: input.serverSource,
            action: "onInit",
            payload: input.init ?? {},
            optional: true,
            passActorOnly: false,
            allowAlarmSchedule: true,
            minAlarmDelaySeconds,
            markDirty: () => undefined,
            pendingAlarms,
          });
        } catch (cause) {
          throw new PackageActorError({
            packageId: input.packageId,
            actorId: input.actorId,
            message: `actor_on_init_failed:${errorMessage(cause)}`,
          });
        }
        state.meta = { ...state.meta, updatedAt: Date.now() };
        try {
          writeVirtualActorRow(sql, actorKey, state, 1);
          await flushPendingAlarms(actorKey, pendingAlarms);
        } catch (cause) {
          // Never leave a half-initialized virtual actor behind.
          try {
            sql.exec("DELETE FROM tock_virtual_actors WHERE actor_key = ?", actorKey);
          } catch {
            // Best-effort cleanup.
          }
          throw new PackageActorError({
            packageId: input.packageId,
            actorId: input.actorId,
            message: `actor_on_init_failed:${errorMessage(cause)}`,
          });
        }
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
    };

    const callActor = async (input: CallActorInput): Promise<CallActorResult> => {
      if (!input.action.trim()) {
        throw new PackageActorError({
          packageId: "",
          actorId: "",
          message: "actor_action_required",
        });
      }
      return withActorLock(actorKey, async () => {
        const loaded = loadVirtualActor(sql, actorKey);
        if (!loaded) {
          throw new PackageActorError({
            packageId: "",
            actorId: "",
            message: "actor_not_initialized",
          });
        }
        const state = loaded.state;
        let dirty = false;
        const pendingAlarms: PendingAlarmSchedule[] = [];
        const source = input.serverSource ?? state.serverSource;
        if (source !== state.serverSource) {
          state.serverSource = source;
          dirty = true;
        }
        let outcome: SandboxActionOutcome;
        try {
          outcome = await executeVirtualActorExport({
            state,
            source,
            action: input.action,
            payload: input.args ?? {},
            optional: false,
            passActorOnly: false,
            allowAlarmSchedule: true,
            minAlarmDelaySeconds,
            markDirty: () => {
              dirty = true;
            },
            pendingAlarms,
          });
        } catch (cause) {
          if (dirty) {
            state.meta = { ...state.meta, updatedAt: Date.now() };
            try {
              writeVirtualActorRow(sql, actorKey, state, loaded.version + 1);
              await flushPendingAlarms(actorKey, pendingAlarms);
            } catch {
              // Best-effort persistence; the original action error wins.
            }
          }
          throw new PackageActorError({
            packageId: state.meta.packageId,
            actorId: state.meta.actorId,
            message: `actor_call_failed:${input.action}:${errorMessage(cause)}`,
          });
        }
        if (dirty) {
          state.meta = { ...state.meta, updatedAt: Date.now() };
          try {
            writeVirtualActorRow(sql, actorKey, state, loaded.version + 1);
          } catch (cause) {
            throw new PackageActorError({
              packageId: state.meta.packageId,
              actorId: state.meta.actorId,
              message: `actor_call_failed:${input.action}:${errorMessage(cause)}`,
            });
          }
          try {
            await flushPendingAlarms(actorKey, pendingAlarms);
          } catch (cause) {
            throw new PackageActorError({
              packageId: state.meta.packageId,
              actorId: state.meta.actorId,
              message: `actor_call_failed:${input.action}:${errorMessage(cause)}`,
            });
          }
        }
        return { ok: true, value: outcome.value, logs: outcome.logs };
      });
    };

    const getStatus = async (): Promise<ActorStatus> => {
      return withActorLock(actorKey, async () => {
        const loaded = loadVirtualActor(sql, actorKey);
        if (!loaded) {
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
        const { state } = loaded;
        return {
          initialized: true,
          actorId: state.meta.actorId,
          packageId: state.meta.packageId,
          label: state.meta.label,
          status: state.meta.status,
          kvCount: Object.keys(state.kv).length,
          logCount: state.log.length,
          alarmCount: state.alarms.length,
          updatedAt: state.meta.updatedAt,
        };
      });
    };

    const destroyActor = async (): Promise<DestroyActorResult> => {
      return withActorLock(actorKey, async () => {
        const loaded = loadVirtualActor(sql, actorKey);
        if (!loaded) {
          return { destroyed: true, hadState: false };
        }
        const state = loaded.state;
        const pendingAlarms: PendingAlarmSchedule[] = [];
        try {
          await executeVirtualActorExport({
            state,
            source: state.serverSource,
            action: "onDestroy",
            payload: {},
            optional: true,
            passActorOnly: true,
            allowAlarmSchedule: false,
            minAlarmDelaySeconds,
            markDirty: () => undefined,
            pendingAlarms,
          });
        } catch {
          // `onDestroy` is best-effort, matching TockActorDO.
        }
        sql.exec("DELETE FROM tock_virtual_actors WHERE actor_key = ?", actorKey);
        return { destroyed: true, hadState: true };
      });
    };

    return { initActor, callActor, getStatus, destroyActor };
  };

  const runVirtualActorAlarm = async (
    actorKey: string,
    alarmId: string,
  ): Promise<VirtualActorAlarmRunResult> => {
    return withActorLock(actorKey, async () => {
      const loaded = loadVirtualActor(sql, actorKey);
      if (!loaded) {
        return { alarmId, ok: true, fired: false, remaining: 0 };
      }
      const state = loaded.state;
      const alarmIndex = state.alarms.findIndex((alarm) => alarm.id === alarmId);
      if (alarmIndex < 0) {
        return { alarmId, ok: true, fired: false, remaining: state.alarms.length };
      }
      const [alarm] = state.alarms.splice(alarmIndex, 1);
      const pendingAlarms: PendingAlarmSchedule[] = [];
      let dirty = true;
      let outcome: SandboxActionOutcome | null = null;
      let actionError: unknown = null;
      try {
        outcome = await executeVirtualActorExport({
          state,
          source: state.serverSource,
          action: "onAlarm",
          payload: alarm?.payload ?? {},
          optional: true,
          passActorOnly: false,
          allowAlarmSchedule: true,
          minAlarmDelaySeconds,
          markDirty: () => {
            dirty = true;
          },
          pendingAlarms,
        });
      } catch (cause) {
        actionError = cause;
      }
      if (dirty) {
        state.meta = { ...state.meta, updatedAt: Date.now() };
        try {
          writeVirtualActorRow(sql, actorKey, state, loaded.version + 1);
        } catch (cause) {
          return {
            alarmId,
            ok: false,
            fired: true,
            error: errorMessage(cause),
            remaining: state.alarms.length,
          };
        }
      }
      try {
        await flushPendingAlarms(actorKey, pendingAlarms);
      } catch (cause) {
        return {
          alarmId,
          ok: false,
          fired: true,
          error: errorMessage(cause),
          remaining: state.alarms.length,
        };
      }
      if (actionError !== null) {
        return {
          alarmId,
          ok: false,
          fired: true,
          error: errorMessage(actionError),
          remaining: state.alarms.length,
        };
      }
      return {
        alarmId,
        ok: true,
        fired: true,
        ...(outcome && !outcome.missing ? { value: outcome.value } : {}),
        remaining: state.alarms.length,
      };
    });
  };

  return {
    getStub: makeStub,
    runVirtualActorAlarm,
  };
}
