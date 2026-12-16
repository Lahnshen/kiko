import { sha256Hex } from "../lib/crypto.js";
import { tokenizeSqliteSql } from "../packages/SqlSandbox.js";
import type {
  SlateKvListEntry,
  SlateSqlBackend,
  SlateSqlQueryResult,
} from "./runner-types.js";

export type {
  SlateKvListEntry,
  SlateSqlBackend,
  SlateSqlQueryResult,
} from "./runner-types.js";

export const MAX_SLATE_SQL_ROWS = 1_000;
export const MAX_SLATE_KV_BYTES = 128 * 1024;
export const MAX_SLATE_BROADCAST_BYTES = 64 * 1024;
export const MAX_SLATE_EMAILS_PER_DAY = 20;
export const MAX_SLATE_AI_CALLS_PER_RUN = 10;
export const MAX_SLATE_NOTIFY_PER_RUN = 5;
export const MAX_SLATE_MCP_CALLS_PER_RUN = 16;
export const MAX_SLATE_REDIRECTS = 3;
export const MAX_SLATE_FETCH_SUBREQUESTS = 16;
export const MAX_SLATE_LOGS = 100;

const APP_SQL_FORBIDDEN_KEYWORDS: ReadonlySet<string> = new Set([
  "ATTACH",
  "DETACH",
  "PRAGMA",
  "VACUUM",
  "LOAD_EXTENSION",
  "TRIGGER",
]);

const APP_SQL_SYSTEM_IDENT_RE =
  /^(?:_tock_|tock_|slate_|oauth_|pending_asks$|sqlite_|cf_|_cf_|pragma_)/i;

const utf8Encoder = new TextEncoder();

function splitSqliteStatements(script: string): readonly string[] {
  const tokens = tokenizeSqliteSql(script);
  const statements: string[] = [];
  let sliceStart = 0;
  for (const token of tokens) {
    if (token.kind === "punct" && token.value === ";") {
      const chunk = script.slice(sliceStart, token.start).trim();
      if (chunk) statements.push(chunk);
      sliceStart = token.end;
    }
  }
  const tail = script.slice(sliceStart).trim();
  if (tail) statements.push(tail);
  return statements;
}

export function validateAppSql(query: string): void {
  const allTokens = tokenizeSqliteSql(query);
  if (allTokens.length === 0) {
    throw new Error("app_sql_empty_query");
  }
  const last = allTokens[allTokens.length - 1];
  const tokens =
    last !== undefined && last.kind === "punct" && last.value === ";"
      ? allTokens.slice(0, -1)
      : allTokens;
  if (tokens.length === 0) {
    throw new Error("app_sql_empty_query");
  }
  for (const token of tokens) {
    if (token.kind === "punct" && token.value === ";") {
      throw new Error("app_sql_multiple_statements_not_allowed");
    }
    if (token.kind === "word" && APP_SQL_FORBIDDEN_KEYWORDS.has(token.upper)) {
      throw new Error(`app_sql_forbidden_keyword:${token.upper}`);
    }
    if (
      (token.kind === "word" || token.kind === "quoted_ident") &&
      APP_SQL_SYSTEM_IDENT_RE.test(token.value)
    ) {
      throw new Error(`app_sql_forbidden_identifier:${token.value.toLowerCase()}`);
    }
  }
}

const KV_KEY_RE = /^.{1,512}$/s;

function nextUtf16PrefixBound(prefix: string): string | null {
  if (prefix.length === 0) return null;
  const chars = prefix.split("");
  while (chars.length > 0) {
    const lastIndex = chars.length - 1;
    const code = chars[lastIndex]!.charCodeAt(0);
    if (code < 0xffff) {
      chars[lastIndex] = String.fromCharCode(code + 1);
      return chars.join("");
    }
    chars.pop();
  }
  return null;
}

function validateKvKey(raw: unknown): string {
  if (typeof raw !== "string" || !KV_KEY_RE.test(raw)) {
    throw new Error("slate_kv_invalid_key");
  }
  return raw;
}

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function encodeJsonValue(value: unknown): string {
  try {
    const encoded = JSON.stringify(value === undefined ? null : value);
    return encoded === undefined ? "null" : encoded;
  } catch {
    throw new Error("slate_kv_value_not_serializable");
  }
}

/**
 * Local fallback backend used when no per-app async storage backend is supplied.
 * It wraps the actor's SqlStorage with the same SQL guard and KV table semantics as
 * the durable backend so local/test and isolated 1-DO-per-app runs behave identically.
 */
export function createLocalSqlBackend(
  sql: SqlStorage,
  now: () => number = () => Date.now(),
): SlateSqlBackend {
  const query = async (
    rawQuery: string,
    bindings?: readonly (string | number | null)[],
  ): Promise<SlateSqlQueryResult> => {
    if (typeof rawQuery !== "string") {
      throw new Error("app_sql_query_must_be_string");
    }
    validateAppSql(rawQuery);
    const params = bindings ?? [];
    const cursor = sql.exec(rawQuery, ...params);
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
  };

  const kvGet = async (rawKey: string): Promise<unknown> => {
    const key = validateKvKey(rawKey);
    const row = sql
      .exec<{ value_json: string; expires_at: number | null }>(
        "SELECT value_json, expires_at FROM _tock_kv WHERE key = ?",
        key,
      )
      .toArray()[0];
    if (!row) return null;
    const current = now();
    if (
      typeof row.expires_at === "number" &&
      Number.isFinite(row.expires_at) &&
      row.expires_at <= current
    ) {
      sql.exec("DELETE FROM _tock_kv WHERE key = ?", key);
      return null;
    }
    return parseJsonValue(row.value_json);
  };

  const kvSet = async (
    rawKey: string,
    value: unknown,
    ttlSeconds?: number | null,
  ): Promise<{ readonly ok: true; readonly key: string }> => {
    const key = validateKvKey(rawKey);
    const encoded = encodeJsonValue(value);
    if (utf8Encoder.encode(encoded).byteLength > MAX_SLATE_KV_BYTES) {
      throw new Error(`slate_kv_value_too_large:max_${MAX_SLATE_KV_BYTES}`);
    }
    let expiresAt: number | null = null;
    if (ttlSeconds !== undefined && ttlSeconds !== null) {
      if (
        typeof ttlSeconds !== "number" ||
        !Number.isFinite(ttlSeconds) ||
        ttlSeconds <= 0
      ) {
        throw new Error("slate_kv_invalid_ttl");
      }
      expiresAt = now() + Math.round(ttlSeconds * 1000);
    }
    sql.exec(
      `INSERT INTO _tock_kv (key, value_json, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, expires_at = excluded.expires_at`,
      key,
      encoded,
      expiresAt,
    );
    return { ok: true, key };
  };

  const kvDelete = async (rawKey: string): Promise<boolean> => {
    const key = validateKvKey(rawKey);
    const cursor = sql.exec("DELETE FROM _tock_kv WHERE key = ?", key);
    return cursor.rowsWritten > 0;
  };

  const kvList = async (
    rawPrefix?: string,
  ): Promise<readonly SlateKvListEntry[]> => {
    if (rawPrefix !== undefined && typeof rawPrefix !== "string") {
      throw new Error("slate_kv_invalid_prefix");
    }
    const prefix = rawPrefix ?? "";
    const current = now();
    const clauses = [
      "substr(key, 1, 12) <> '__slate_sys_'",
      "(expires_at IS NULL OR expires_at > ?)",
    ];
    const bindings: Array<string | number | null> = [current];
    if (prefix.length > 0) {
      clauses.push("key >= ?");
      bindings.push(prefix);
      const upperBound = nextUtf16PrefixBound(prefix);
      if (upperBound !== null) {
        clauses.push("key < ?");
        bindings.push(upperBound);
      }
    }
    const rows = sql
      .exec<{ key: string; value_json: string; expires_at: number | null }>(
        `SELECT key, value_json, expires_at FROM _tock_kv WHERE ${clauses.join(" AND ")} ORDER BY key ASC LIMIT 500`,
        ...bindings,
      )
      .toArray();
    const out: SlateKvListEntry[] = [];
    for (const row of rows) {
      if (typeof row.key !== "string") continue;
      if (row.key.startsWith("__slate_sys_")) continue;
      if (prefix.length > 0 && !row.key.startsWith(prefix)) continue;
      if (
        typeof row.expires_at === "number" &&
        Number.isFinite(row.expires_at) &&
        row.expires_at <= current
      ) {
        continue;
      }
      out.push({
        key: row.key,
        value: parseJsonValue(row.value_json),
        expiresAt: typeof row.expires_at === "number" ? row.expires_at : null,
      });
    }
    return out;
  };

  return { query, kvGet, kvSet, kvDelete, kvList };
}

export interface SlateMigrationResult {
  readonly applied: readonly number[];
  readonly skipped: readonly number[];
  readonly total: number;
}

export async function applySlateMigrations(
  sql: SqlStorage,
  migrations: readonly string[],
): Promise<SlateMigrationResult> {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS _tock_migrations (
      idx INTEGER PRIMARY KEY,
      sha256 TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS _tock_kv (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      expires_at INTEGER
    )`,
  );

  const existingRows = sql
    .exec<{ idx: number; sha256: string }>(
      "SELECT idx, sha256 FROM _tock_migrations ORDER BY idx ASC",
    )
    .toArray();
  const existing = new Map<number, string>();
  for (const row of existingRows) {
    if (typeof row.idx !== "number" || typeof row.sha256 !== "string") {
      throw new Error("slate_migrations_corrupt_state");
    }
    existing.set(row.idx, row.sha256);
  }

  const applied: number[] = [];
  const skipped: number[] = [];
  for (let idx = 0; idx < migrations.length; idx += 1) {
    const migration = migrations[idx] ?? "";
    const hash = await sha256Hex(migration);
    const priorHash = existing.get(idx);
    if (priorHash !== undefined) {
      if (priorHash !== hash) {
        throw new Error(`slate_migration_hash_mismatch:${idx}`);
      }
      skipped.push(idx);
      continue;
    }
    const statements = splitSqliteStatements(migration);
    for (const statement of statements) {
      validateAppSql(statement);
      sql.exec(statement);
    }
    sql.exec(
      "INSERT INTO _tock_migrations (idx, sha256, applied_at) VALUES (?, ?, ?)",
      idx,
      hash,
      Date.now(),
    );
    applied.push(idx);
  }

  return { applied, skipped, total: migrations.length };
}
