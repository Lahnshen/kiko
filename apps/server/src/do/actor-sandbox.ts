import { PACKAGE_LIMITS } from "@kiko/protocol/packages";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { decodeJsonOr } from "../platform/Json.js";
import type { Sandbox, SandboxOptions } from "../runtime/djs-wasm.js";

import {
  ACTOR_TABLE_STATEMENTS,
  ensuredActorSql,
  ensureActorTablesOnce,
  MAX_ACTOR_LOG_ROWS,
  MAX_ACTOR_SQL_ROWS,
  MAX_DUE_ALARMS_PER_TICK,
  MAX_KV_LIST_LIMIT,
  MAX_LOG_RECENT_LIMIT,
  MAX_SANDBOX_LOGS,
  validateActorSql,
} from "./actor-sql.js";
export {
  ACTOR_TABLE_STATEMENTS,
  ensuredActorSql,
  ensureActorTablesOnce,
  MAX_ACTOR_LOG_ROWS,
  MAX_ACTOR_SQL_ROWS,
  MAX_DUE_ALARMS_PER_TICK,
  validateActorSql,
};

/** Cap pending actor alarms per actor to bound alarm table growth and wakeups. */
export const MAX_PENDING_ALARMS_PER_ACTOR = 16;
/**
 * Free-tier floor for actor alarm scheduling. Prevents delay=0 alarm churn while preserving
 * fast 1s test alarms; override via `ActorCoreOptions.minAlarmDelaySeconds` when needed.
 */
export const DEFAULT_MIN_ACTOR_ALARM_DELAY_SECONDS = 1;

const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const encodeJsonValueSync = Schema.encodeSync(UnknownJson);
export const decodeRecordJson = decodeJsonOr(Schema.Record(Schema.String, Schema.Unknown), {});
const decodeUnknownJson = decodeJsonOr(Schema.Unknown, null);

function toSqlBinding(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (Predicate.isString(value) || Predicate.isNumber(value)) return value;
  if (Predicate.isBoolean(value)) return value ? 1 : 0;
  return encodeJsonValueSync(value);
}

function asPlainRecord(value: unknown): Readonly<Record<string, unknown>> {
  if (Predicate.isObject(value) && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export interface ActorStorageLike {
  readonly sql: SqlStorage;
  readonly getAlarm: () => Promise<number | null>;
  readonly setAlarm: (scheduledTime: number | Date) => Promise<void>;
  readonly deleteAlarm: () => Promise<void>;
  readonly deleteAll: () => Promise<void>;
}

export interface ActorCoreContext {
  readonly id?: { readonly toString: () => string };
}

export type ActorSandboxFactory = (opts: Omit<SandboxOptions, "module">) => Promise<Sandbox>;

export interface ActorCoreOptions {
  readonly createSandbox?: ActorSandboxFactory;
  readonly maxFuel?: number;
  readonly memoryLimit?: number;
  readonly minAlarmDelaySeconds?: number;
}

export interface InitActorInput {
  readonly owner: string;
  readonly packageId: string;
  readonly actorId: string;
  readonly label: string;
  readonly serverSource: string;
  readonly config?: Readonly<Record<string, unknown>>;
  readonly init?: Readonly<Record<string, unknown>>;
}

export interface InitActorResult {
  readonly initialized: true;
  readonly created: boolean;
  readonly actorId: string;
  readonly packageId: string;
  readonly label: string;
  readonly status: "active";
  readonly initResult?: unknown;
}

export interface CallActorInput {
  readonly action: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly serverSource?: string;
}

export interface CallActorResult {
  readonly ok: true;
  readonly value: unknown;
  readonly logs: readonly string[];
}

export interface ActorStatus {
  readonly initialized: boolean;
  readonly actorId: string | null;
  readonly packageId: string | null;
  readonly label: string | null;
  readonly status: "uninitialized" | "active" | "paused" | "archived";
  readonly kvCount: number;
  readonly logCount: number;
  readonly alarmCount: number;
  readonly updatedAt: number | null;
}

export interface DestroyActorResult {
  readonly destroyed: true;
  readonly hadState: boolean;
}

export interface ActorAlarmFireResult {
  readonly alarmId: string;
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

export interface RunAlarmResult {
  readonly fired: number;
  readonly remaining: number;
  readonly results: readonly ActorAlarmFireResult[];
}

export interface ActorMetaRow {
  readonly owner: string;
  readonly packageId: string;
  readonly actorId: string;
  readonly label: string;
  readonly status: "active" | "paused" | "archived";
  readonly serverSource: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
  readonly updatedAt: number;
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

  return import("es-module-lexer/minimal/js").then(async ({ init, parse }) => {
    await init();
    const [imports, exports] = parse(source);
    if (imports.length > 0) {
      const first = imports[0]!;
      throw new Error(`actor_imports_disallowed:${first.n ?? "dynamic"}`);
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
          exportBindings.push(`__exports[${encodeJsonValueSync(exp.n)}] = ${local};`);
        }
      }
    }

    const transformed = source
      .replace(/^\s*export\s+default\s+(?=(?:async\s+)?function\s+[a-zA-Z_$][a-zA-Z0-9_$]*)/gm, "")
      .replace(/^\s*export\s+default\s+/gm, "const __tock_default__ = ")
      .replace(/^\s*export\s*\{[^}]*\}\s*;?/gm, "")
      .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "");

    const body = [
      "const __exports = Object.create(null);",
      transformed,
      ...exportBindings,
    ].join("\n");

    const prepared: PreparedModule = { body, exportNames };
    if (preparedModuleCache.size >= PREPARED_MODULE_CACHE_MAX) {
      const oldest = preparedModuleCache.keys().next().value;
      if (oldest !== undefined) preparedModuleCache.delete(oldest);
    }
    preparedModuleCache.set(source, prepared);
    return prepared;
  });
}

export function readActorMeta(sql: SqlStorage): ActorMetaRow | null {
  const rows = sql
    .exec(
      `SELECT owner, package_id, actor_id, label, status, server_source, config_json, created_at, updated_at
       FROM actor_meta WHERE id = 1`,
    )
    .toArray();
  const row = rows[0];
  if (!row) return null;
  const rawStatus = Predicate.isString(row.status) ? row.status : "active";
  const status: ActorMetaRow["status"] =
    rawStatus === "paused" || rawStatus === "archived" ? rawStatus : "active";
  return {
    owner: Predicate.isString(row.owner) ? row.owner : "",
    packageId: Predicate.isString(row.package_id) ? row.package_id : "",
    actorId: Predicate.isString(row.actor_id) ? row.actor_id : "",
    label: Predicate.isString(row.label) ? row.label : "",
    status,
    serverSource: Predicate.isString(row.server_source) ? row.server_source : "",
    config: decodeRecordJson(row.config_json),
    createdAt: Predicate.isNumber(row.created_at) ? row.created_at : 0,
    updatedAt: Predicate.isNumber(row.updated_at) ? row.updated_at : 0,
  };
}

export function readTableCount(sql: SqlStorage, table: "actor_kv" | "actor_log" | "actor_alarms"): number {
  const rows = sql.exec(`SELECT COUNT(*) AS cnt FROM ${table}`).toArray();
  const raw = rows[0]?.cnt;
  return Predicate.isNumber(raw) ? raw : 0;
}

export async function syncNextAlarm(storage: ActorStorageLike): Promise<number | null> {
  const rows = storage.sql.exec("SELECT MIN(due_at) AS next_due FROM actor_alarms").toArray();
  const nextDue = rows[0]?.next_due;
  if (Predicate.isNumber(nextDue)) {
    await storage.setAlarm(nextDue);
    return nextDue;
  }
  await storage.deleteAlarm();
  return null;
}

export const defaultCreateActorSandbox: ActorSandboxFactory = async (opts) => {
  const { createDjsSandbox } = await import("../runtime/djs-wasm.js");
  return createDjsSandbox(opts);
};

interface SandboxActionOutcome {
  readonly missing: boolean;
  readonly value: unknown;
  readonly logs: readonly string[];
}

function buildActorHostFunctions(
  storage: ActorStorageLike,
  nowMs: () => number,
  allowAlarmSchedule: () => boolean,
  minAlarmDelaySeconds: number,
): NonNullable<SandboxOptions["asyncFunctions"]> {
  const { sql } = storage;
  return {
    "__actor.kvGet": (rawKey: unknown) => {
      if (!Predicate.isString(rawKey) || rawKey.length === 0) {
        throw new Error("actor_kv_invalid_key");
      }
      const rows = sql.exec("SELECT v_json FROM actor_kv WHERE k = ?", rawKey).toArray();
      const row = rows[0];
      if (!row) return null;
      return decodeUnknownJson(row.v_json);
    },
    "__actor.kvSet": (rawKey: unknown, value: unknown) => {
      if (!Predicate.isString(rawKey) || rawKey.length === 0) {
        throw new Error("actor_kv_invalid_key");
      }
      const encoded = encodeJsonValueSync(value === undefined ? null : value);
      if (encoded.length > PACKAGE_LIMITS.maxStateBytes) {
        throw new Error(`actor_kv_value_too_large:max_${PACKAGE_LIMITS.maxStateBytes}`);
      }
      const now = nowMs();
      sql.exec(
        `INSERT INTO actor_kv (k, v_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(k) DO UPDATE SET v_json = excluded.v_json, updated_at = excluded.updated_at`,
        rawKey,
        encoded,
        now,
      );
      return { ok: true, key: rawKey };
    },
    "__actor.kvDelete": (rawKey: unknown) => {
      if (!Predicate.isString(rawKey) || rawKey.length === 0) {
        throw new Error("actor_kv_invalid_key");
      }
      const cursor = sql.exec("DELETE FROM actor_kv WHERE k = ?", rawKey);
      return cursor.rowsWritten > 0;
    },
    "__actor.kvList": (rawPrefix?: unknown) => {
      const prefix = Predicate.isString(rawPrefix) ? rawPrefix : "";
      const rows =
        prefix.length > 0
          ? sql
              .exec(
                "SELECT k, v_json, updated_at FROM actor_kv WHERE k LIKE ? ESCAPE '\\' ORDER BY k ASC LIMIT ?",
                `${prefix.replace(/[\\%_]/g, "\\$&")}%`,
                MAX_KV_LIST_LIMIT,
              )
              .toArray()
          : sql
              .exec("SELECT k, v_json, updated_at FROM actor_kv ORDER BY k ASC LIMIT ?", MAX_KV_LIST_LIMIT)
              .toArray();
      return rows.map((row) => ({
        key: Predicate.isString(row.k) ? row.k : "",
        value: decodeUnknownJson(row.v_json),
        updatedAt: Predicate.isNumber(row.updated_at) ? row.updated_at : 0,
      }));
    },
    "__actor.logAppend": (first: unknown, second?: unknown, third?: unknown) => {
      let level = "info";
      let message = "";
      let data: unknown = undefined;
      if (Predicate.isObject(first) && !Array.isArray(first)) {
        const entry = first as Record<string, unknown>;
        level = Predicate.isString(entry.level) && entry.level.length > 0 ? entry.level : "info";
        message = Predicate.isString(entry.message) ? entry.message : encodeJsonValueSync(entry.message ?? "");
        data = entry.data;
      } else if (second === undefined) {
        message = Predicate.isString(first) ? first : encodeJsonValueSync(first ?? "");
      } else {
        level = Predicate.isString(first) && first.length > 0 ? first : "info";
        message = Predicate.isString(second) ? second : encodeJsonValueSync(second ?? "");
        data = third;
      }
      const now = nowMs();
      const dataJson = data === undefined ? null : encodeJsonValueSync(data);
      const inserted = sql
        .exec(
          "INSERT INTO actor_log (level, message, data_json, created_at) VALUES (?, ?, ?, ?) RETURNING seq",
          level,
          message,
          dataJson,
          now,
        )
        .toArray();
      const seq = Predicate.isNumber(inserted[0]?.seq) ? inserted[0].seq : 0;
      if (seq > MAX_ACTOR_LOG_ROWS) {
        // seq is AUTOINCREMENT (strictly increasing), so bounding by cutoff keeps at most
        // MAX_ACTOR_LOG_ROWS rows (the newest ones) with a single indexed delete.
        sql.exec("DELETE FROM actor_log WHERE seq <= ?", seq - MAX_ACTOR_LOG_ROWS);
      }
      return { seq, createdAt: now };
    },
    "__actor.logRecent": (rawLimit?: unknown) => {
      const limit =
        Predicate.isNumber(rawLimit) && Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(MAX_LOG_RECENT_LIMIT, Math.floor(rawLimit)))
          : 50;
      const rows = sql
        .exec(
          "SELECT seq, level, message, data_json, created_at FROM actor_log ORDER BY seq DESC LIMIT ?",
          limit,
        )
        .toArray()
        .reverse();
      return rows.map((row) => ({
        seq: Predicate.isNumber(row.seq) ? row.seq : 0,
        level: Predicate.isString(row.level) ? row.level : "info",
        message: Predicate.isString(row.message) ? row.message : "",
        data: Predicate.isString(row.data_json) ? decodeUnknownJson(row.data_json) : null,
        createdAt: Predicate.isNumber(row.created_at) ? row.created_at : 0,
      }));
    },
    "__actor.sql": (rawQuery: unknown, rawBindings?: unknown) => {
      if (!Predicate.isString(rawQuery)) {
        throw new Error("actor_sql_query_must_be_string");
      }
      validateActorSql(rawQuery);
      const bindings = Array.isArray(rawBindings) ? rawBindings.map(toSqlBinding) : [];
      const cursor = sql.exec(rawQuery, ...bindings);
      const rows: Record<string, unknown>[] = [];
      let truncated = false;
      for (const row of cursor) {
        if (rows.length >= MAX_ACTOR_SQL_ROWS) {
          truncated = true;
          break;
        }
        rows.push(row);
      }
      return {
        rows,
        rowsRead: cursor.rowsRead,
        rowsWritten: cursor.rowsWritten,
        truncated,
      };
    },
    "__actor.alarmSchedule": async (rawDelaySeconds: unknown, rawPayload?: unknown) => {
      if (!allowAlarmSchedule()) {
        throw new Error("actor_alarm_schedule_blocked_during_destroy");
      }
      if (!Predicate.isNumber(rawDelaySeconds) || !Number.isFinite(rawDelaySeconds) || rawDelaySeconds < 0) {
        throw new Error("actor_alarm_invalid_delay");
      }
      const pendingRows = sql.exec("SELECT COUNT(*) AS cnt FROM actor_alarms").toArray();
      const pending = Predicate.isNumber(pendingRows[0]?.cnt) ? pendingRows[0].cnt : 0;
      if (pending >= MAX_PENDING_ALARMS_PER_ACTOR) {
        throw new Error(`actor_alarm_limit_exceeded:max_${MAX_PENDING_ALARMS_PER_ACTOR}`);
      }
      const effectiveDelaySeconds = Math.max(minAlarmDelaySeconds, rawDelaySeconds);
      const now = nowMs();
      const dueAt = now + Math.round(effectiveDelaySeconds * 1_000);
      const id = `alm_${crypto.randomUUID()}`;
      const payloadJson = encodeJsonValueSync(asPlainRecord(rawPayload));
      sql.exec(
        "INSERT INTO actor_alarms (id, due_at, payload_json, created_at) VALUES (?, ?, ?, ?)",
        id,
        dueAt,
        payloadJson,
        now,
      );
      await syncNextAlarm(storage);
      return { alarmId: id, dueAt };
    },
    "__actor.alarmCancel": async (rawAlarmId: unknown) => {
      if (!Predicate.isString(rawAlarmId) || rawAlarmId.length === 0) {
        throw new Error("actor_alarm_invalid_id");
      }
      const cursor = sql.exec("DELETE FROM actor_alarms WHERE id = ?", rawAlarmId);
      if (cursor.rowsWritten > 0) {
        await syncNextAlarm(storage);
        return true;
      }
      return false;
    },
  };
}

export interface WarmActorSandbox {
  acquire: (
    nowMs: () => number,
    logs: string[],
    allowAlarmSchedule?: boolean,
  ) => Promise<{ readonly sandbox: Sandbox; readonly pooled: boolean }>;
  release: (sandbox: Sandbox, pooled: boolean, poisoned: boolean) => void;
  dispose: () => void;
}

export function createWarmActorSandbox(
  storage: ActorStorageLike,
  createSandbox: ActorSandboxFactory,
  maxFuel: number,
  memoryLimit: number,
  minAlarmDelaySeconds: number = DEFAULT_MIN_ACTOR_ALARM_DELAY_SECONDS,
): WarmActorSandbox {
  const normalizedMinAlarmDelay =
    Predicate.isNumber(minAlarmDelaySeconds) &&
    Number.isFinite(minAlarmDelaySeconds) &&
    minAlarmDelaySeconds >= 0
      ? minAlarmDelaySeconds
      : DEFAULT_MIN_ACTOR_ALARM_DELAY_SECONDS;

  let cached: Sandbox | null = null;
  // Serialize sandbox leases so a single 128 MB TockActorDO never creates multiple
  // concurrent 32 MB QuickJS sandboxes (previously each concurrent call made an isolated one).
  let lockHeld = false;
  let disposeRequested = false;
  const waiters: Array<() => void> = [];
  let activeNowMs: () => number = () => 0;
  let activeLogs: string[] = [];
  let activeAllowAlarmSchedule = true;

  const acquireLock = (): Promise<void> => {
    if (!lockHeld) {
      lockHeld = true;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  };

  const releaseLock = (): void => {
    const next = waiters.shift();
    if (next) {
      next();
      return;
    }
    lockHeld = false;
  };

  const pushLog = (...args: unknown[]) => {
    if (activeLogs.length >= MAX_SANDBOX_LOGS) return;
    activeLogs.push(args.map((a) => (Predicate.isString(a) ? a : encodeJsonValueSync(a))).join(" "));
  };

  const hostFns = buildActorHostFunctions(
    storage,
    () => activeNowMs(),
    () => activeAllowAlarmSchedule,
    normalizedMinAlarmDelay,
  );

  return {
    acquire: async (nowMs, logs, allowAlarmSchedule = true) => {
      await acquireLock();
      activeNowMs = nowMs;
      activeLogs = logs;
      activeAllowAlarmSchedule = allowAlarmSchedule;
      try {
        if (!cached) {
          cached = await createSandbox({
            memoryLimit,
            maxFuel,
            jsonBoundary: true,
            frozenBuiltins: true,
            typescript: false,
            now: () => activeNowMs(),
            console: {
              log: pushLog,
              info: pushLog,
              warn: pushLog,
              error: pushLog,
              debug: pushLog,
            },
            asyncFunctions: hostFns,
          });
        }
        return { sandbox: cached, pooled: true };
      } catch (err) {
        disposeRequested = false;
        activeLogs = [];
        activeAllowAlarmSchedule = true;
        releaseLock();
        throw err;
      }
    },
    release: (sandbox, pooled, poisoned) => {
      if (!pooled) {
        sandbox.dispose();
        return;
      }
      if (poisoned) {
        if (cached === sandbox) cached = null;
        sandbox.dispose();
      }
      if (disposeRequested) {
        disposeRequested = false;
        if (cached) {
          cached.dispose();
          cached = null;
        }
      }
      activeLogs = [];
      activeAllowAlarmSchedule = true;
      releaseLock();
    },
    dispose: () => {
      if (!lockHeld) {
        if (cached) {
          cached.dispose();
          cached = null;
        }
        return;
      }
      disposeRequested = true;
    },
  };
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

export async function runActorExportInSandbox(input: {
  readonly storage: ActorStorageLike;
  readonly meta: ActorMetaRow;
  readonly source: string;
  readonly action: string;
  readonly payload: unknown;
  readonly optional: boolean;
  readonly passActorOnly: boolean;
  readonly allowAlarmSchedule?: boolean;
  readonly nowMs: () => number;
  readonly warmSandbox: WarmActorSandbox;
}): Promise<SandboxActionOutcome> {
  const prepared = await prepareActorModule(input.source);
  if (input.optional && !prepared.exportNames.has(input.action) && !prepared.exportNames.has("default")) {
    return { missing: true, value: undefined, logs: [] };
  }

  const script = buildActorInvokeScript(input.source, prepared.body, input.passActorOnly);
  const logs: string[] = [];
  const { sandbox: sb, pooled } = await input.warmSandbox.acquire(
    input.nowMs,
    logs,
    input.allowAlarmSchedule ?? true,
  );

  let poisoned = false;
  try {
    const raw = await sb.runAsync(script, {
      __meta: {
        actorId: input.meta.actorId,
        packageId: input.meta.packageId,
        label: input.meta.label,
        config: input.meta.config,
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
  } catch (err) {
    poisoned = true;
    throw err;
  } finally {
    input.warmSandbox.release(sb, pooled, poisoned);
  }
}

