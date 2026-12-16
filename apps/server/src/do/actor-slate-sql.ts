import { tokenizeSqliteSql } from "../packages/SqlSandbox.js";
import {
  applySlateMigrations,
  MAX_SLATE_KV_BYTES,
  MAX_SLATE_SQL_ROWS,
  validateAppSql,
  type SlateMigrationResult,
} from "../slate/runner-sql.js";

export type { SlateMigrationResult };

/** Deterministic Durable Object name for a Slate app's isolated SQLite/KV store. */
export function slateActorDoName(owner: string, appId: string): string {
  return `slate:${owner}:${appId}`;
}

export interface SlateActorSqlQueryResult {
  readonly rows: readonly Record<string, SqlStorageValue>[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly truncated: boolean;
}

export interface SlateActorKvGetRequest {
  readonly op: "get";
  readonly key: string;
}

export interface SlateActorKvSetRequest {
  readonly op: "set";
  readonly key: string;
  readonly value: unknown;
  readonly ttlSeconds?: number | null;
}

export interface SlateActorKvDeleteRequest {
  readonly op: "delete";
  readonly key: string;
}

export interface SlateActorKvListRequest {
  readonly op: "list";
  readonly prefix?: string;
}

export type SlateActorKvRequest =
  | SlateActorKvGetRequest
  | SlateActorKvSetRequest
  | SlateActorKvDeleteRequest
  | SlateActorKvListRequest;

export interface SlateActorKvListEntry {
  readonly key: string;
  readonly value: unknown;
  readonly expiresAt: number | null;
}

const SLATE_ACTOR_PROTECTED_IDENT_RE =
  /^(?:_tock_|tock_|slate_|sqlite_|cf_|_cf_|pragma_)/i;

const ensuredSlateKvSql = new WeakSet<SqlStorage>();
const utf8Encoder = new TextEncoder();
const KV_KEY_RE = /^.{1,512}$/s;
const KV_LIST_LIMIT = 500;

function validateSlateActorIdentifiers(sqlText: string): void {
  for (const token of tokenizeSqliteSql(sqlText)) {
    if (
      (token.kind === "word" || token.kind === "quoted_ident") &&
      SLATE_ACTOR_PROTECTED_IDENT_RE.test(token.value)
    ) {
      throw new Error(`app_sql_forbidden_identifier:${token.value.toLowerCase()}`);
    }
  }
}

function validateSlateActorSql(query: string): void {
  validateAppSql(query);
  validateSlateActorIdentifiers(query);
}

function ensureSlateKvTable(sql: SqlStorage): void {
  if (ensuredSlateKvSql.has(sql)) return;
  sql.exec(
    `CREATE TABLE IF NOT EXISTS _tock_kv (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      expires_at INTEGER
    )`,
  );
  ensuredSlateKvSql.add(sql);
}

function normalizeBindings(
  bindings: readonly (string | number | null)[] | undefined,
): readonly (string | number | null)[] {
  if (bindings === undefined) return [];
  if (!Array.isArray(bindings)) {
    throw new Error("app_sql_bindings_invalid");
  }
  for (const binding of bindings) {
    if (
      binding !== null &&
      typeof binding !== "string" &&
      typeof binding !== "number"
    ) {
      throw new Error("app_sql_bindings_invalid");
    }
  }
  return bindings;
}

export async function slateActorApplyMigrations(
  sql: SqlStorage,
  migrations: readonly string[],
): Promise<SlateMigrationResult> {
  if (!Array.isArray(migrations)) {
    throw new Error("slate_migrations_invalid");
  }
  for (const migration of migrations) {
    if (typeof migration !== "string") {
      throw new Error("slate_migrations_invalid");
    }
    validateSlateActorIdentifiers(migration);
  }
  const result = await applySlateMigrations(sql, migrations);
  ensuredSlateKvSql.add(sql);
  return result;
}

export function slateActorSqlQuery(
  sql: SqlStorage,
  query: string,
  bindings?: readonly (string | number | null)[],
): SlateActorSqlQueryResult {
  validateSlateActorSql(query);
  const params = normalizeBindings(bindings);
  const cursor = sql.exec(query, ...params);
  const rows: Record<string, SqlStorageValue>[] = [];
  let truncated = false;
  for (const row of cursor) {
    if (rows.length >= MAX_SLATE_SQL_ROWS) {
      truncated = true;
      break;
    }
    rows.push(row as Record<string, SqlStorageValue>);
  }
  return {
    rows,
    rowsRead: cursor.rowsRead,
    rowsWritten: cursor.rowsWritten,
    truncated,
  };
}

function validateKvKey(raw: unknown): string {
  if (typeof raw !== "string" || !KV_KEY_RE.test(raw)) {
    throw new Error("slate_kv_invalid_key");
  }
  return raw;
}

function encodeJsonValue(value: unknown): string {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value === undefined ? null : value);
  } catch {
    throw new Error("slate_kv_value_not_serializable");
  }
  if (encoded === undefined) {
    throw new Error("slate_kv_value_not_serializable");
  }
  return encoded;
}

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function isExpired(expiresAt: number | null, now: number): boolean {
  return (
    typeof expiresAt === "number" &&
    Number.isFinite(expiresAt) &&
    expiresAt <= now
  );
}

function nextPrefixUpperBound(prefix: string): string | null {
  const chars = prefix.split("");
  for (let index = chars.length - 1; index >= 0; index -= 1) {
    const code = chars[index]!.charCodeAt(0);
    if (code < 0xffff) {
      chars[index] = String.fromCharCode(code + 1);
      return chars.slice(0, index + 1).join("");
    }
  }
  return null;
}

export function slateActorKvOp(
  sql: SqlStorage,
  op: SlateActorKvGetRequest,
  now?: number,
): unknown;
export function slateActorKvOp(
  sql: SqlStorage,
  op: SlateActorKvSetRequest,
  now?: number,
): { readonly ok: true; readonly key: string };
export function slateActorKvOp(
  sql: SqlStorage,
  op: SlateActorKvDeleteRequest,
  now?: number,
): boolean;
export function slateActorKvOp(
  sql: SqlStorage,
  op: SlateActorKvListRequest,
  now?: number,
): readonly SlateActorKvListEntry[];
export function slateActorKvOp(
  sql: SqlStorage,
  op: SlateActorKvRequest,
  now?: number,
): unknown;
export function slateActorKvOp(
  sql: SqlStorage,
  op: SlateActorKvRequest,
  now: number = Date.now(),
): unknown {
  ensureSlateKvTable(sql);
  switch (op.op) {
    case "get": {
      const key = validateKvKey(op.key);
      const row = sql
        .exec<{ value_json: string; expires_at: number | null }>(
          "SELECT value_json, expires_at FROM _tock_kv WHERE key = ?",
          key,
        )
        .toArray()[0];
      if (!row) return null;
      const expiresAt =
        typeof row.expires_at === "number" ? row.expires_at : null;
      if (isExpired(expiresAt, now)) {
        sql.exec("DELETE FROM _tock_kv WHERE key = ?", key);
        return null;
      }
      return parseJsonValue(row.value_json);
    }
    case "set": {
      const key = validateKvKey(op.key);
      const encoded = encodeJsonValue(op.value);
      if (utf8Encoder.encode(encoded).byteLength > MAX_SLATE_KV_BYTES) {
        throw new Error(`slate_kv_value_too_large:max_${MAX_SLATE_KV_BYTES}`);
      }
      let expiresAt: number | null = null;
      if (op.ttlSeconds !== undefined && op.ttlSeconds !== null) {
        if (
          typeof op.ttlSeconds !== "number" ||
          !Number.isFinite(op.ttlSeconds) ||
          op.ttlSeconds <= 0
        ) {
          throw new Error("slate_kv_invalid_ttl");
        }
        expiresAt = now + Math.round(op.ttlSeconds * 1000);
      }
      sql.exec(
        `INSERT INTO _tock_kv (key, value_json, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, expires_at = excluded.expires_at`,
        key,
        encoded,
        expiresAt,
      );
      return { ok: true, key };
    }
    case "delete": {
      const key = validateKvKey(op.key);
      const cursor = sql.exec("DELETE FROM _tock_kv WHERE key = ?", key);
      return cursor.rowsWritten > 0;
    }
    case "list": {
      if (op.prefix !== undefined && typeof op.prefix !== "string") {
        throw new Error("slate_kv_invalid_prefix");
      }
      const prefix = op.prefix ?? "";
      const filters = ["(expires_at IS NULL OR expires_at > ?)"];
      const params: Array<string | number> = [now];
      if (prefix.length > 0) {
        const upper = nextPrefixUpperBound(prefix);
        if (upper !== null) {
          filters.push("key >= ?", "key < ?");
          params.push(prefix, upper);
        } else {
          filters.push("key >= ?");
          params.push(prefix);
        }
      }
      const rows = sql
        .exec<{ key: string; value_json: string; expires_at: number | null }>(
          `SELECT key, value_json, expires_at FROM _tock_kv
           WHERE ${filters.join(" AND ")}
           ORDER BY key ASC LIMIT ?`,
          ...params,
          KV_LIST_LIMIT,
        )
        .toArray();
      const out: SlateActorKvListEntry[] = [];
      for (const row of rows) {
        if (typeof row.key !== "string") continue;
        if (prefix.length > 0 && !row.key.startsWith(prefix)) continue;
        const expiresAt =
          typeof row.expires_at === "number" ? row.expires_at : null;
        if (isExpired(expiresAt, now)) continue;
        out.push({
          key: row.key,
          value: parseJsonValue(row.value_json),
          expiresAt,
        });
      }
      return out;
    }
    default:
      throw new Error("slate_kv_invalid_op");
  }
}

export async function slateActorDestroyDb(
  storage: DurableObjectStorage,
): Promise<{ destroyed: true }> {
  await storage.deleteAll();
  ensuredSlateKvSql.delete(storage.sql);
  return { destroyed: true };
}
