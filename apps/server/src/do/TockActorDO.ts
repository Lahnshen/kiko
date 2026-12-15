import { DurableObject } from "cloudflare:workers";
import { PACKAGE_LIMITS } from "@kiko/protocol/packages";
import { init as initEsModuleLexer, parse as parseEsModule } from "es-module-lexer/minimal/js";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type { Env } from "../env.js";
import { PackageActorError } from "../packages/errors.js";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import type { Sandbox, SandboxOptions } from "../runtime/djs-wasm.js";

export const ACTOR_TABLE_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS actor_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    package_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    server_source TEXT NOT NULL,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS actor_kv (
    k TEXT PRIMARY KEY,
    v_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS actor_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT NOT NULL DEFAULT 'info',
    message TEXT NOT NULL,
    data_json TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS actor_alarms (
    id TEXT PRIMARY KEY,
    due_at INTEGER NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_actor_alarms_due ON actor_alarms(due_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_actor_log_seq ON actor_log(seq DESC)`,
];

const ensuredActorSql = new WeakSet<SqlStorage>();

export function ensureActorTablesOnce(sql: SqlStorage): void {
  if (ensuredActorSql.has(sql)) return;
  for (const stmt of ACTOR_TABLE_STATEMENTS) {
    sql.exec(stmt);
  }
  ensuredActorSql.add(sql);
}

const MAX_ACTOR_SQL_ROWS = 500;
const MAX_KV_LIST_LIMIT = 500;
const MAX_LOG_RECENT_LIMIT = 200;
const MAX_SANDBOX_LOGS = 100;
const MAX_DUE_ALARMS_PER_TICK = 50;

const FORBIDDEN_ACTOR_SQL_KEYWORD_RE =
  /\b(?:ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|LOAD_EXTENSION|TEMP|TEMPORARY|SAVEPOINT|RELEASE|BEGIN|COMMIT|ROLLBACK|TRIGGER)\b/i;

const PROTECTED_ACTOR_SQL_IDENT_RE =
  /\b(?:actor_meta|actor_alarms|sqlite_[a-zA-Z0-9_]*|_cf_[a-zA-Z0-9_]*|cf_[a-zA-Z0-9_]*)\b/i;

function stripSqlLiteralsAndComments(sqlText: string): string {
  const out: string[] = [];
  let i = 0;
  const n = sqlText.length;
  while (i < n) {
    const ch = sqlText[i]!;
    const next = sqlText[i + 1];
    if (ch === "-" && next === "-") {
      while (i < n && sqlText[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n && !(sqlText[i] === "*" && sqlText[i + 1] === "/")) {
        out.push(sqlText[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      if (i < n) {
        out.push(" ", " ");
        i += 2;
      }
      continue;
    }
    if (ch === "'") {
      out.push("'", "'");
      i += 1;
      while (i < n) {
        if (sqlText[i] === "'" && sqlText[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sqlText[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

export function validateActorSql(query: string): void {
  const stripped = stripSqlLiteralsAndComments(query).trim();
  if (!stripped) {
    throw new Error("actor_sql_empty_query");
  }
  const withoutTrailingSemi = stripped.replace(/;\s*$/, "");
  if (withoutTrailingSemi.includes(";")) {
    throw new Error("actor_sql_multiple_statements_not_allowed");
  }
  const forbiddenKw = FORBIDDEN_ACTOR_SQL_KEYWORD_RE.exec(withoutTrailingSemi);
  if (forbiddenKw) {
    throw new Error(`actor_sql_forbidden_keyword:${forbiddenKw[0].toUpperCase()}`);
  }
  const protectedIdent = PROTECTED_ACTOR_SQL_IDENT_RE.exec(withoutTrailingSemi);
  if (protectedIdent) {
    throw new Error(`actor_sql_protected_identifier:${protectedIdent[0].toLowerCase()}`);
  }
}

const UnknownJson = Schema.fromJsonString(Schema.Unknown);
const encodeJsonValueSync = Schema.encodeSync(UnknownJson);
const decodeRecordJson = decodeJsonOr(Schema.Record(Schema.String, Schema.Unknown), {});
const decodeUnknownJson = decodeJsonOr(Schema.Unknown, null);

let alarmSeq = 0;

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

function errorMessage(cause: unknown): string {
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

interface ActorMetaRow {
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

  return initEsModuleLexer().then(() => {
    const [imports, exports] = parseEsModule(source);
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

function readActorMeta(sql: SqlStorage): ActorMetaRow | null {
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

function readTableCount(sql: SqlStorage, table: "actor_kv" | "actor_log" | "actor_alarms"): number {
  const rows = sql.exec(`SELECT COUNT(*) AS cnt FROM ${table}`).toArray();
  const raw = rows[0]?.cnt;
  return Predicate.isNumber(raw) ? raw : 0;
}

async function syncNextAlarm(storage: ActorStorageLike): Promise<number | null> {
  const rows = storage.sql.exec("SELECT MIN(due_at) AS next_due FROM actor_alarms").toArray();
  const nextDue = rows[0]?.next_due;
  if (Predicate.isNumber(nextDue)) {
    await storage.setAlarm(nextDue);
    return nextDue;
  }
  await storage.deleteAlarm();
  return null;
}

const defaultCreateActorSandbox: ActorSandboxFactory = async (opts) => {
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
      const rows = cursor.toArray().slice(0, MAX_ACTOR_SQL_ROWS);
      return {
        rows,
        rowsRead: cursor.rowsRead,
        rowsWritten: cursor.rowsWritten,
      };
    },
    "__actor.alarmSchedule": async (rawDelaySeconds: unknown, rawPayload?: unknown) => {
      if (!Predicate.isNumber(rawDelaySeconds) || !Number.isFinite(rawDelaySeconds) || rawDelaySeconds < 0) {
        throw new Error("actor_alarm_invalid_delay");
      }
      const now = nowMs();
      const dueAt = now + Math.round(rawDelaySeconds * 1_000);
      const id = `alm_${now}_${++alarmSeq}`;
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

async function runActorExportInSandbox(input: {
  readonly storage: ActorStorageLike;
  readonly meta: ActorMetaRow;
  readonly source: string;
  readonly action: string;
  readonly payload: unknown;
  readonly optional: boolean;
  readonly passActorOnly: boolean;
  readonly nowMs: () => number;
  readonly createSandbox: ActorSandboxFactory;
  readonly maxFuel: number;
  readonly memoryLimit: number;
}): Promise<SandboxActionOutcome> {
  const prepared = await prepareActorModule(input.source);
  if (input.optional && !prepared.exportNames.has(input.action) && !prepared.exportNames.has("default")) {
    return { missing: true, value: undefined, logs: [] };
  }

  const logs: string[] = [];
  const pushLog = (...args: unknown[]) => {
    if (logs.length >= MAX_SANDBOX_LOGS) return;
    logs.push(args.map((a) => (Predicate.isString(a) ? a : encodeJsonValueSync(a))).join(" "));
  };

  const sb = await input.createSandbox({
    memoryLimit: input.memoryLimit,
    maxFuel: input.maxFuel,
    jsonBoundary: true,
    typescript: true,
    now: input.nowMs,
    console: {
      log: pushLog,
      info: pushLog,
      warn: pushLog,
      error: pushLog,
      debug: pushLog,
    },
    asyncFunctions: buildActorHostFunctions(input.storage, input.nowMs),
  });

  const invokeLine = input.passActorOnly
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
    prepared.body,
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
  } finally {
    sb.dispose();
  }
}

export interface ActorCore {
  readonly initActor: (input: InitActorInput) => Effect.Effect<InitActorResult, PackageActorError>;
  readonly callActor: (input: CallActorInput) => Effect.Effect<CallActorResult, PackageActorError>;
  readonly getStatus: () => Effect.Effect<ActorStatus>;
  readonly destroyActor: () => Effect.Effect<DestroyActorResult, PackageActorError>;
  readonly runAlarm: () => Effect.Effect<RunAlarmResult, PackageActorError>;
}

/** Pure, unit-testable core logic of `TockActorDO` over any SQLite-backed `ActorStorageLike`. */
export function createActorCore(
  storage: ActorStorageLike,
  _ctx?: ActorCoreContext,
  options?: ActorCoreOptions,
): ActorCore {
  const createSandbox = options?.createSandbox ?? defaultCreateActorSandbox;
  const maxFuel = options?.maxFuel ?? PACKAGE_LIMITS.maxActionFuel;
  const memoryLimit = options?.memoryLimit ?? PACKAGE_LIMITS.maxActionMemoryBytes;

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
          createSandbox,
          maxFuel,
          memoryLimit,
        }),
      catch: (cause) =>
        new PackageActorError({
          packageId: input.packageId,
          actorId: input.actorId,
          message: `actor_on_init_failed:${errorMessage(cause)}`,
        }),
    });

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

    const outcome = yield* Effect.tryPromise({
      try: () =>
        runActorExportInSandbox({
          storage,
          meta,
          source,
          action: input.action,
          payload: input.args ?? {},
          optional: false,
          passActorOnly: false,
          nowMs: () => clock.currentTimeMillisUnsafe(),
          createSandbox,
          maxFuel,
          memoryLimit,
        }),
      catch: (cause) =>
        new PackageActorError({
          packageId: meta.packageId,
          actorId: meta.actorId,
          message: `actor_call_failed:${input.action}:${errorMessage(cause)}`,
        }),
    });

    const updatedAt = yield* Clock.currentTimeMillis;
    storage.sql.exec("UPDATE actor_meta SET updated_at = ? WHERE id = 1", updatedAt);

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
            nowMs: () => clock.currentTimeMillisUnsafe(),
            createSandbox,
            maxFuel,
            memoryLimit,
          }),
        catch: () => undefined,
      }).pipe(Effect.ignore);
    }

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
            createSandbox,
            maxFuel,
            memoryLimit,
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

/**
 * Reusable generic SQLite Durable Object for multi-agent / stateful backend packages.
 * Enables `coworkers`-style isolated actors on Cloudflare Free Tier with zero per-package DO migrations.
 */
export class TockActorDO extends DurableObject<Env> {
  private readonly runtime = ManagedRuntime.make(Layer.empty);
  private readonly core: ActorCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.core = createActorCore(ctx.storage, ctx);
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

  override async alarm(): Promise<void> {
    await this.runtime.runPromise(this.core.runAlarm());
  }
}
