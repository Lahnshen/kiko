import type { ArtifactActionReceipt } from "@kiko/protocol/artifacts";
import { ensureArtifactTablesOnce } from "./artifact-schema.js";

const MAX_SQL_ROWS = 500;
const MAX_CACHE_VALUE_BYTES = 128 * 1024;
const MAX_CACHE_KEY_LEN = 128;
const CACHE_PRUNE_EVERY = 32;
const VALID_MACRO_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/;
const utf8 = new TextEncoder();
/** Per-SqlStorage write counter so expired-row cleanup runs every 32nd cache write, not every write. */
const cacheWriteCounts = new WeakMap<SqlStorage, number>();

/** Deterministic SQLite table prefix scoped strictly to one artifact (`art_<8hex>_`). */
export function artifactTablePrefix(artifactId: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < artifactId.length; i += 1) {
    h ^= artifactId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hex = (h >>> 0).toString(16).padStart(8, "0");
  return `art_${hex}_`;
}

/** Expands `{{table_name}}` macros into `<artifactTablePrefix>table_name`. */
export function expandArtifactSqlMacros(artifactId: string, query: string): string {
  const prefix = artifactTablePrefix(artifactId);
  return query.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, rawName: string) => {
    if (!VALID_MACRO_NAME_RE.test(rawName)) {
      throw new Error(`sql_invalid_table_macro:${rawName}`);
    }
    return `${prefix}${rawName}`;
  });
}

/** Strips SQL comments and string literals so the firewall inspects only SQL structure & identifiers. */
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

/** Splits a migration script into individual top-level semicolon-delimited statements. */
export function splitSqlStatements(script: string): readonly string[] {
  const stmts: string[] = [];
  let start = 0;
  let i = 0;
  const n = script.length;
  while (i < n) {
    const ch = script[i]!;
    const next = script[i + 1];
    if (ch === "-" && next === "-") {
      while (i < n && script[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(script[i] === "*" && script[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < n) {
        if (script[i] === "'" && script[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (script[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === ";") {
      const chunk = script.slice(start, i).trim();
      if (chunk) stmts.push(chunk);
      start = i + 1;
    }
    i += 1;
  }
  const tail = script.slice(start).trim();
  if (tail) stmts.push(tail);
  return stmts;
}

const FORBIDDEN_SQL_KEYWORD_RE =
  /\b(?:ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|LOAD_EXTENSION|TEMP|TEMPORARY|SAVEPOINT|RELEASE|BEGIN|COMMIT|ROLLBACK|TRIGGER)\b/i;

const FORBIDDEN_SYSTEM_IDENT_RE = /\b(?:tock_|sqlite_|_cf_|cf_)[a-zA-Z0-9_]*/i;

const TABLE_REF_RE =
  /\b(?:FROM|JOIN|INTO|UPDATE|ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|CREATE\s+(?:VIRTUAL\s+)?TABLE(?:\s+IF\s+NOT\s+EXISTS)?|CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+INDEX(?:\s+IF\s+EXISTS)?)\s+(?:(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([a-zA-Z_][a-zA-Z0-9_]*))(?:\s*\.\s*(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*)))?)/gi;

const INDEX_ON_TABLE_RE =
  /\bCREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[a-zA-Z_][a-zA-Z0-9_]*)\s+ON\s+(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([a-zA-Z_][a-zA-Z0-9_]*))/gi;

const FTS_CONTENT_OPT_RE = /\bcontent\s*=\s*['"]?([a-zA-Z_][a-zA-Z0-9_]*)['"]?/gi;

const CTE_NAME_RE = /\b(?:WITH(?:\s+RECURSIVE)?|,)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\([^)]*\))?\s*AS\s*\(/gi;

const IGNORED_FROM_KEYWORDS = new Set(["SELECT", "VALUES", "LATERAL", "UNNEST", "JSON_EACH", "JSON_TREE"]);

/**
 * Enforces strict per-artifact SQLite isolation:
 * - Single statement only
 * - Blocks system/PRAGMA/ATTACH/transaction keywords & any `tock_*`/`sqlite_*`/`cf_*` identifiers
 * - Requires every referenced table/index (other than query-local CTEs) to carry this artifact's prefix
 */
export function validateScopedArtifactSql(artifactId: string, expandedSql: string): void {
  const prefix = artifactTablePrefix(artifactId);
  const stripped = stripSqlLiteralsAndComments(expandedSql).trim();
  if (!stripped) throw new Error("sql_empty_query");

  // Reject multiple statements in a single exec call
  const withoutTrailingSemi = stripped.replace(/;\s*$/, "");
  if (withoutTrailingSemi.includes(";")) {
    throw new Error("sql_multiple_statements_not_allowed");
  }

  const forbiddenKw = FORBIDDEN_SQL_KEYWORD_RE.exec(withoutTrailingSemi);
  if (forbiddenKw) {
    throw new Error(`sql_forbidden_keyword:${forbiddenKw[0].toUpperCase()}`);
  }

  const forbiddenIdent = FORBIDDEN_SYSTEM_IDENT_RE.exec(withoutTrailingSemi);
  if (forbiddenIdent) {
    throw new Error(`sql_forbidden_identifier:${forbiddenIdent[0]}`);
  }

  const cteNames = new Set<string>();
  for (const m of withoutTrailingSemi.matchAll(CTE_NAME_RE)) {
    if (m[1]) cteNames.add(m[1].toLowerCase());
  }

  for (const m of withoutTrailingSemi.matchAll(TABLE_REF_RE)) {
    const schemaOrTable = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").trim();
    const dottedTable = (m[5] ?? m[6] ?? "").trim();
    if (dottedTable) {
      throw new Error(`sql_schema_qualifier_not_allowed:${schemaOrTable}.${dottedTable}`);
    }
    if (!schemaOrTable) continue;
    const upper = schemaOrTable.toUpperCase();
    if (IGNORED_FROM_KEYWORDS.has(upper)) continue;
    if (cteNames.has(schemaOrTable.toLowerCase())) continue;
    if (!schemaOrTable.startsWith(prefix)) {
      throw new Error(
        `sql_unscoped_table:${schemaOrTable} (use {{${schemaOrTable}}} or prefix with "${prefix}")`,
      );
    }
  }

  for (const m of withoutTrailingSemi.matchAll(INDEX_ON_TABLE_RE)) {
    const tbl = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (tbl && !tbl.startsWith(prefix)) {
      throw new Error(`sql_unscoped_table:${tbl} (use {{${tbl}}} or prefix with "${prefix}")`);
    }
  }

  for (const m of expandedSql.matchAll(FTS_CONTENT_OPT_RE)) {
    const target = (m[1] ?? "").trim();
    if (target && !target.startsWith(prefix)) {
      throw new Error(`sql_unscoped_fts_content:${target}`);
    }
  }
}

export interface ArtifactSqlExecResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly truncated: boolean;
}

export function execArtifactSql(
  sql: SqlStorage,
  artifactId: string,
  query: string,
  bindings: readonly unknown[] = [],
): ArtifactSqlExecResult {
  ensureArtifactTablesOnce(sql);
  const expanded = expandArtifactSqlMacros(artifactId, query);
  validateScopedArtifactSql(artifactId, expanded);
  const safeBindings = bindings.map((v) =>
    v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v,
  );
  const cursor = sql.exec(expanded, ...safeBindings);
  const allRows = cursor.toArray() as Record<string, unknown>[];
  const truncated = allRows.length > MAX_SQL_ROWS;
  return {
    rows: truncated ? allRows.slice(0, MAX_SQL_ROWS) : allRows,
    rowsRead: cursor.rowsRead,
    rowsWritten: cursor.rowsWritten,
    truncated,
  };
}

function quickHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function runArtifactMigrations(
  sql: SqlStorage,
  artifactId: string,
  migrations: readonly string[],
  now = Date.now(),
): { readonly applied: number; readonly currentVersion: number } {
  ensureArtifactTablesOnce(sql);
  const row = sql
    .exec<{ max_v: number | null }>(
      `SELECT MAX(version) AS max_v FROM tock_artifact_migrations WHERE artifact_id = ?`,
      artifactId,
    )
    .toArray()[0];
  let currentVersion = Number(row?.max_v ?? 0);
  let applied = 0;

  for (let idx = currentVersion; idx < migrations.length; idx += 1) {
    const version = idx + 1;
    const raw = migrations[idx];
    if (typeof raw !== "string" || !raw.trim()) continue;
    const statements = splitSqlStatements(raw);
    for (const stmt of statements) {
      execArtifactSql(sql, artifactId, stmt, []);
    }
    sql.exec(
      `INSERT INTO tock_artifact_migrations (artifact_id, version, sql_hash, applied_at) VALUES (?, ?, ?, ?)`,
      artifactId,
      version,
      quickHash(raw),
      now,
    );
    currentVersion = version;
    applied += 1;
  }

  return { applied, currentVersion };
}

export function artifactCacheGet(
  sql: SqlStorage,
  artifactId: string,
  key: string,
  now = Date.now(),
): { readonly hit: boolean; readonly value: unknown; readonly expiresAt: number | null } {
  ensureArtifactTablesOnce(sql);
  const k = key.trim();
  if (!k || k.length > MAX_CACHE_KEY_LEN) return { hit: false, value: null, expiresAt: null };
  const row = sql
    .exec<{ value_json: string; expires_at: number }>(
      `SELECT value_json, expires_at FROM tock_artifact_cache WHERE artifact_id = ? AND key = ?`,
      artifactId,
      k,
    )
    .toArray()[0];
  if (!row) return { hit: false, value: null, expiresAt: null };
  const expiresAt = Number(row.expires_at);
  if (expiresAt > 0 && expiresAt <= now) {
    sql.exec(`DELETE FROM tock_artifact_cache WHERE artifact_id = ? AND key = ?`, artifactId, k);
    return { hit: false, value: null, expiresAt: null };
  }
  try {
    return { hit: true, value: JSON.parse(String(row.value_json)), expiresAt };
  } catch {
    return { hit: true, value: null, expiresAt };
  }
}

export function artifactCacheSet(
  sql: SqlStorage,
  artifactId: string,
  key: string,
  value: unknown,
  ttlSeconds = 300,
  now = Date.now(),
): { readonly ok: true; readonly expiresAt: number } | { readonly ok: false; readonly error: string } {
  ensureArtifactTablesOnce(sql);
  const k = key.trim();
  if (!k || k.length > MAX_CACHE_KEY_LEN) return { ok: false, error: "invalid_cache_key" };
  const serialized = JSON.stringify(value === undefined ? null : value);
  if (utf8.encode(serialized).byteLength > MAX_CACHE_VALUE_BYTES) {
    return { ok: false, error: "cache_value_too_large" };
  }
  const clampedTtl = Math.max(1, Math.min(30 * 24 * 3600, Math.floor(ttlSeconds)));
  const expiresAt = now + clampedTtl * 1000;
  sql.exec(
    `INSERT INTO tock_artifact_cache (artifact_id, key, value_json, expires_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(artifact_id, key) DO UPDATE SET
       value_json = excluded.value_json,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
    artifactId,
    k,
    serialized,
    expiresAt,
    now,
  );
  // Opportunistic expired-row cleanup, throttled per storage handle.
  const writes = (cacheWriteCounts.get(sql) ?? 0) + 1;
  cacheWriteCounts.set(sql, writes);
  if (writes % CACHE_PRUNE_EVERY === 0) {
    sql.exec(`DELETE FROM tock_artifact_cache WHERE expires_at > 0 AND expires_at <= ?`, now);
  }
  return { ok: true, expiresAt };
}

export function artifactCacheDelete(sql: SqlStorage, artifactId: string, key: string): boolean {
  ensureArtifactTablesOnce(sql);
  const k = key.trim();
  if (!k) return false;
  const cursor = sql.exec(`DELETE FROM tock_artifact_cache WHERE artifact_id = ? AND key = ?`, artifactId, k);
  return cursor.rowsWritten > 0;
}

type RawReceiptRow = {
  readonly id: string;
  readonly artifact_id: string;
  readonly action_name: string;
  readonly request_id: string;
  readonly status: string;
  readonly result_json: string | null;
  readonly error: string | null;
  readonly duration_ms: number | null;
  readonly logs_json: string | null;
  readonly created_at: number;
};

export function listArtifactActionReceipts(
  sql: SqlStorage,
  artifactId: string,
  limit = 50,
): readonly ArtifactActionReceipt[] {
  ensureArtifactTablesOnce(sql);
  const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
  const rows = sql
    .exec<RawReceiptRow>(
      `SELECT id, artifact_id, action_name, request_id, status, result_json, error, duration_ms, logs_json, created_at
       FROM tock_artifact_action_receipts WHERE artifact_id = ? ORDER BY created_at DESC LIMIT ?`,
      artifactId,
      clamped,
    )
    .toArray();
  return rows.map((row) => {
    let result: unknown = null;
    if (row.result_json) {
      try {
        result = JSON.parse(String(row.result_json));
      } catch {
        result = null;
      }
    }
    let logs: readonly string[] | undefined;
    if (row.logs_json) {
      try {
        const parsed: unknown = JSON.parse(String(row.logs_json));
        if (Array.isArray(parsed)) logs = parsed.map(String);
      } catch {
        logs = undefined;
      }
    }
    return {
      id: String(row.id),
      artifactId: String(row.artifact_id),
      actionName: String(row.action_name),
      requestId: String(row.request_id),
      status: row.status as ArtifactActionReceipt["status"],
      result,
      error: row.error ? String(row.error) : null,
      ...(row.duration_ms !== null && row.duration_ms !== undefined ? { durationMs: Number(row.duration_ms) } : {}),
      ...(logs ? { logs } : {}),
      createdAt: Number(row.created_at),
    };
  });
}
