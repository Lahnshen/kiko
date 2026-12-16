import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import type { Sandbox, SandboxOptions } from "../runtime/djs-wasm.js";
import {
  layerWith as sandboxGovernorLayerWith,
  SandboxGovernor,
  type DisposableSandbox,
  type SandboxLease,
} from "../runtime/SandboxGovernor.js";

export interface VirtualActorGovernorHandle {
  readonly run: <A, E>(effect: Effect.Effect<A, E, SandboxGovernor>) => Promise<A>;
}

/** Creates a DO-scoped governor runtime for virtual actors (no cross-DO sharing, no stale-closure sandbox pooling). */
export function createVirtualActorGovernor(): VirtualActorGovernorHandle {
  const runtime = ManagedRuntime.make(sandboxGovernorLayerWith({ maxPoolSize: 0 }));
  return {
    run: (effect) => runtime.runPromise(effect),
  };
}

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

export function errorMessage(cause: unknown): string {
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

export function encodeConfigJson(config: Readonly<Record<string, unknown>>): string {
  const encoded = JSON.stringify(config);
  if (typeof encoded !== "string") throw new Error("virtual_actor_config_encode_failed");
  return encoded;
}

export interface VirtualActorMeta {
  readonly owner: string;
  readonly packageId: string;
  readonly actorId: string;
  readonly label: string;
  readonly status: "active" | "paused" | "archived";
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface VirtualActorKvEntry {
  readonly value: unknown;
  readonly updatedAt: number;
}

export interface VirtualActorLogEntry {
  readonly seq: number;
  readonly level: string;
  readonly message: string;
  readonly data: unknown;
  readonly createdAt: number;
}

export interface VirtualActorAlarmEntry {
  readonly id: string;
  readonly dueAt: number;
  readonly payload: unknown;
  readonly createdAt: number;
}

export interface MutableVirtualActorState {
  meta: VirtualActorMeta;
  serverSource: string;
  configJson: string;
  kv: Record<string, VirtualActorKvEntry>;
  log: VirtualActorLogEntry[];
  alarms: VirtualActorAlarmEntry[];
  nextLogSeq: number;
}

export interface LoadedVirtualActor {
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

export function loadVirtualActor(sql: SqlStorage, actorKey: string): LoadedVirtualActor | null {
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

export function writeVirtualActorRow(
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

type EsmLexerModule = typeof import("es-module-lexer/minimal/js");

let esmLexerModulePromise: Promise<EsmLexerModule> | undefined;
let esmLexerReadyPromise: Promise<EsmLexerModule> | undefined;

const loadEsmLexer = (): Promise<EsmLexerModule> =>
  (esmLexerModulePromise ??= import("es-module-lexer/minimal/js"));

const ensureEsmLexer = (): Promise<EsmLexerModule> =>
  (esmLexerReadyPromise ??= loadEsmLexer().then(async (mod) => {
    await mod.init();
    return mod;
  }));

function prepareActorModule(source: string): Promise<PreparedModule> {
  const cached = preparedModuleCache.get(source);
  if (cached) return Promise.resolve(cached);

  return ensureEsmLexer().then(({ parse }) => {
    const [imports, exports] = parse(source);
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

export interface PendingAlarmSchedule {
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
  readonly governor?: VirtualActorGovernorHandle;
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
  readonly governor?: VirtualActorGovernorHandle;
}

export interface SandboxActionOutcome {
  readonly missing: boolean;
  readonly value: unknown;
  readonly logs: readonly string[];
}

type SettledActorOutcome =
  | { readonly ok: true; readonly outcome: SandboxActionOutcome }
  | { readonly ok: false; readonly cause: unknown };

async function createGovernedActorSandbox(limits: SandboxLease, options: Omit<SandboxOptions, "module">) {
  const { createDjsSandbox } = await import("../runtime/djs-wasm.js");
  return createDjsSandbox({
    ...options,
    memoryLimit: limits.memoryLimitBytes,
    maxFuel: limits.maxFuel,
  });
}

export async function executeVirtualActorExport(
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
  const sandboxOptions: Omit<SandboxOptions, "module"> = {
    memoryLimit: 0,
    maxFuel: 0,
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
  };
  const governorHandle = input.governor ?? createVirtualActorGovernor();
  const key = `${input.state.meta.packageId}:${input.state.meta.actorId}:${input.action}`;
  let settled: SettledActorOutcome;
  try {
    settled = await governorHandle.run(
      Effect.flatMap(SandboxGovernor, (governor) =>
        governor.withLease({
          key,
          tier: "action",
          acquire: (limits) =>
            Effect.promise(async (): Promise<DisposableSandbox> => {
              try {
                return await createGovernedActorSandbox(limits, sandboxOptions);
              } catch (cause) {
                throw cause instanceof Error ? cause : new Error(errorMessage(cause));
              }
            }),
          run: (sandbox) =>
            Effect.promise(async (): Promise<SettledActorOutcome> => {
              try {
                const script = buildActorInvokeScript(input.source, prepared.body, input.passActorOnly);
                const raw = await (sandbox as Sandbox).runAsync(script, {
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
                  ok: true,
                  outcome: {
                    missing: record.__tock_missing__ === true,
                    value: record.value,
                    logs,
                  },
                };
              } catch (cause) {
                return { ok: false, cause };
              }
            }),
        }),
      ),
    );
  } catch (cause) {
    throw cause instanceof Error ? cause : new Error(errorMessage(cause));
  }
  if (!settled.ok) throw settled.cause;
  return settled.outcome;
}
