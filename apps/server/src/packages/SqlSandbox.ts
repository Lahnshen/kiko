import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { splitSqlStatements } from "../storage/ArtifactSql.js";
import { ensurePackageTablesOnce } from "./schema.js";

const MAX_SQL_ROWS = 500;
const MAX_CACHE_VALUE_BYTES = 128 * 1024;
const MAX_CACHE_KEY_LEN = 128;
const MAX_BLOB_BYTES = 5 * 1024 * 1024;
const MAX_BLOB_KEY_LEN = 256;
const VALID_MACRO_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/;
const VALID_SQL_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const utf8 = new TextEncoder();
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** Deterministic SQLite table prefix scoped strictly to one package (`plg_<8hex>_`). */
export function packageTablePrefix(packageId: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < packageId.length; i += 1) {
    h ^= packageId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hex = (h >>> 0).toString(16).padStart(8, "0");
  return `plg_${hex}_`;
}

/** Expands `{{table_name}}` macros into `<packageTablePrefix>table_name`. */
export function expandPackageSqlMacros(packageId: string, query: string): string {
  const prefix = packageTablePrefix(packageId);
  return query.replace(/\{\{\s*([^}\s]+)\s*\}\}/g, (_m, rawName: string) => {
    if (!VALID_MACRO_NAME_RE.test(rawName)) {
      throw new Error(`sql_invalid_table_macro:${rawName}`);
    }
    return `${prefix}${rawName}`;
  });
}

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

const FORBIDDEN_SQL_KEYWORD_RE =
  /\b(?:ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|LOAD_EXTENSION|TEMP|TEMPORARY|SAVEPOINT|RELEASE|BEGIN|COMMIT|ROLLBACK|TRIGGER)\b/i;

const FORBIDDEN_SYSTEM_IDENT_RE = /\b(?:tock_|sqlite_|_cf_|cf_|art_)[a-zA-Z0-9_]*/i;

const ANY_PACKAGE_PREFIX_RE = /\bplg_[0-9a-f]{8}_[a-zA-Z0-9_]*/gi;

const TABLE_REF_RE =
  /\b(?:FROM|JOIN|INTO|UPDATE|ALTER\s+TABLE|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|CREATE\s+(?:VIRTUAL\s+)?TABLE(?:\s+IF\s+NOT\s+EXISTS)?|CREATE\s+VIEW(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+VIEW(?:\s+IF\s+EXISTS)?|CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+INDEX(?:\s+IF\s+EXISTS)?)\s+(?:(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([a-zA-Z_][a-zA-Z0-9_]*))(?:\s*\.\s*(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*)))?)/gi;

const INDEX_ON_TABLE_RE =
  /\bCREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[a-zA-Z_][a-zA-Z0-9_]*)\s+ON\s+(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([a-zA-Z_][a-zA-Z0-9_]*))/gi;

const FTS_CONTENT_OPT_RE = /\bcontent\s*=\s*['"]?([a-zA-Z_][a-zA-Z0-9_]*)['"]?/gi;

const CTE_NAME_RE = /\b(?:WITH(?:\s+RECURSIVE)?|,)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*(?:\([^)]*\))?\s*AS\s*\(/gi;

const IGNORED_FROM_KEYWORDS = new Set(["SELECT", "VALUES", "LATERAL", "UNNEST", "JSON_EACH", "JSON_TREE"]);

/**
 * Enforces strict per-package SQLite isolation:
 * - Single statement only
 * - Blocks ATTACH/DETACH/PRAGMA/VACUUM/transaction keywords & any `tock_*`/`sqlite_*`/`cf_*`/`art_*` identifiers
 * - Blocks cross-package `plg_<other>_*` references
 * - Requires every referenced table/view/index (other than query-local CTEs) to carry this package's prefix
 */
export function validateScopedPackageSql(packageId: string, expandedSql: string): void {
  const prefix = packageTablePrefix(packageId);
  const stripped = stripSqlLiteralsAndComments(expandedSql).trim();
  if (!stripped) throw new Error("sql_empty_query");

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

  for (const m of withoutTrailingSemi.matchAll(ANY_PACKAGE_PREFIX_RE)) {
    const ident = m[0];
    if (!ident.startsWith(prefix)) {
      throw new Error(`sql_cross_package_table:${ident}`);
    }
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

export interface PackageSqlExecResult {
  readonly rows: readonly Record<string, unknown>[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
  readonly truncated: boolean;
}

export function execPackageSql(
  sql: SqlStorage,
  packageId: string,
  query: string,
  bindings: readonly unknown[] = [],
): PackageSqlExecResult {
  ensurePackageTablesOnce(sql);
  const expanded = expandPackageSqlMacros(packageId, query);
  validateScopedPackageSql(packageId, expanded);
  const safeBindings = bindings.map((v) =>
    v === undefined ? null : Predicate.isBoolean(v) ? (v ? 1 : 0) : v,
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

export interface PackageSqlMigration {
  readonly id: string;
  readonly sql: string;
}

export function migratePackageSql(
  sql: SqlStorage,
  packageId: string,
  migrations: readonly PackageSqlMigration[],
  nowMs = 0,
): { readonly applied: readonly string[] } {
  ensurePackageTablesOnce(sql);
  const existing = sql
    .exec<{ migration_id: string }>(
      `SELECT migration_id FROM tock_package_migrations WHERE package_id = ?`,
      packageId,
    )
    .toArray();
  const appliedSet = new Set<string>(existing.map((r) => String(r.migration_id)));
  const applied: string[] = [];

  for (const step of migrations) {
    const id = step.id.trim();
    if (!id) throw new Error("sql_migration_id_required");
    if (appliedSet.has(id)) continue;
    const statements = splitSqlStatements(step.sql);
    for (const stmt of statements) {
      execPackageSql(sql, packageId, stmt, []);
    }
    sql.exec(
      `INSERT OR IGNORE INTO tock_package_migrations (package_id, migration_id, applied_at) VALUES (?, ?, ?)`,
      packageId,
      id,
      nowMs,
    );
    appliedSet.add(id);
    applied.push(id);
  }

  return { applied };
}

/** Drops every `plg_<hash>_*` table/view and cleans package migrations/cache/blobs rows. */
export function dropPackageTables(
  sql: SqlStorage,
  packageId: string,
): { readonly dropped: readonly string[] } {
  ensurePackageTablesOnce(sql);
  const prefix = packageTablePrefix(packageId);
  const objects = sql
    .exec<{ type: string; name: string }>(
      `SELECT type, name FROM sqlite_master WHERE type IN ('view', 'table') ORDER BY CASE type WHEN 'view' THEN 0 ELSE 1 END, name ASC`,
    )
    .toArray();
  const dropped: string[] = [];

  for (const obj of objects) {
    const name = String(obj.name);
    if (!name.startsWith(prefix) || !VALID_SQL_IDENT_RE.test(name)) continue;
    const stmt = obj.type === "view" ? `DROP VIEW IF EXISTS "${name}"` : `DROP TABLE IF EXISTS "${name}"`;
    try {
      sql.exec(stmt);
      dropped.push(name);
    } catch {
      // Shadow tables of virtual FTS tables may already be removed when their parent virtual table is dropped.
    }
  }

  sql.exec(`DELETE FROM tock_package_migrations WHERE package_id = ?`, packageId);
  sql.exec(`DELETE FROM tock_package_cache WHERE package_id = ?`, packageId);
  sql.exec(`DELETE FROM tock_package_blobs WHERE package_id = ?`, packageId);
  return { dropped };
}

export function packageCacheGet(
  sql: SqlStorage,
  packageId: string,
  key: string,
  nowMs: number,
): { readonly hit: boolean; readonly value?: unknown } {
  ensurePackageTablesOnce(sql);
  const k = key.trim();
  if (!k || k.length > MAX_CACHE_KEY_LEN) return { hit: false };
  const row = sql
    .exec<{ value_json: string; expires_at: number | null }>(
      `SELECT value_json, expires_at FROM tock_package_cache WHERE package_id = ? AND cache_key = ?`,
      packageId,
      k,
    )
    .toArray()[0];
  if (!row) return { hit: false };
  const expiresAt = row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at);
  if (expiresAt !== null && expiresAt > 0 && expiresAt <= nowMs) {
    sql.exec(`DELETE FROM tock_package_cache WHERE package_id = ? AND cache_key = ?`, packageId, k);
    return { hit: false };
  }
  const decoded = decodeUnknownJson(String(row.value_json));
  return { hit: true, value: Option.isSome(decoded) ? decoded.value : null };
}

export function packageCacheSet(
  sql: SqlStorage,
  packageId: string,
  key: string,
  value: unknown,
  ttlSeconds: number | undefined,
  nowMs: number,
): void {
  ensurePackageTablesOnce(sql);
  const k = key.trim();
  if (!k || k.length > MAX_CACHE_KEY_LEN) throw new Error("invalid_cache_key");
  const serialized = JSON.stringify(value === undefined ? null : value);
  if (utf8.encode(serialized).byteLength > MAX_CACHE_VALUE_BYTES) {
    throw new Error("cache_value_too_large");
  }
  const expiresAt =
    ttlSeconds !== undefined && Number.isFinite(ttlSeconds)
      ? nowMs + Math.max(1, Math.min(30 * 24 * 3600, Math.floor(ttlSeconds))) * 1000
      : null;
  sql.exec(
    `INSERT INTO tock_package_cache (package_id, cache_key, value_json, expires_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(package_id, cache_key) DO UPDATE SET
       value_json = excluded.value_json,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
    packageId,
    k,
    serialized,
    expiresAt,
    nowMs,
  );
  sql.exec(
    `DELETE FROM tock_package_cache WHERE package_id = ? AND expires_at IS NOT NULL AND expires_at > 0 AND expires_at <= ?`,
    packageId,
    nowMs,
  );
}

export function packageCacheDelete(sql: SqlStorage, packageId: string, key: string): boolean {
  ensurePackageTablesOnce(sql);
  const k = key.trim();
  if (!k) return false;
  const cursor = sql.exec(`DELETE FROM tock_package_cache WHERE package_id = ? AND cache_key = ?`, packageId, k);
  return cursor.rowsWritten > 0;
}

function normalizePackageBlobKey(raw: string): string {
  const cleaned = raw.trim().replace(/^\/+/, "").replace(/\/+/g, "/");
  if (!cleaned || cleaned.length > MAX_BLOB_KEY_LEN) throw new Error("invalid_blob_key");
  const segments = cleaned.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("\0")) {
      throw new Error("invalid_blob_key");
    }
  }
  return cleaned;
}

export function packageBlobPut(
  sql: SqlStorage,
  packageId: string,
  key: string,
  content: string,
  contentType = "text/plain;charset=utf-8",
  nowMs = 0,
): { readonly key: string; readonly bytes: number } {
  ensurePackageTablesOnce(sql);
  const cleanKey = normalizePackageBlobKey(key);
  const bytes = utf8.encode(content).byteLength;
  if (bytes > MAX_BLOB_BYTES) throw new Error("blob_too_large");
  const mime = contentType.trim() || "text/plain;charset=utf-8";
  sql.exec(
    `INSERT INTO tock_package_blobs (package_id, blob_key, content_type, bytes, content_text, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(package_id, blob_key) DO UPDATE SET
       content_type = excluded.content_type,
       bytes = excluded.bytes,
       content_text = excluded.content_text,
       updated_at = excluded.updated_at`,
    packageId,
    cleanKey,
    mime,
    bytes,
    content,
    nowMs,
  );
  return { key: cleanKey, bytes };
}

export function packageBlobGet(
  sql: SqlStorage,
  packageId: string,
  key: string,
): { readonly content: string; readonly contentType: string } | null {
  ensurePackageTablesOnce(sql);
  const cleanKey = normalizePackageBlobKey(key);
  const row = sql
    .exec<{ content_text: string; content_type: string }>(
      `SELECT content_text, content_type FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`,
      packageId,
      cleanKey,
    )
    .toArray()[0];
  if (!row) return null;
  return {
    content: String(row.content_text),
    contentType: String(row.content_type),
  };
}

function normalizePackageBlobPrefix(raw: string): string {
  const trailingSlash = raw.trim().endsWith("/");
  const stripped = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "").replace(/\/+/g, "/");
  if (!stripped) return "";
  const clean = normalizePackageBlobKey(stripped);
  return trailingSlash ? `${clean}/` : clean;
}

export function packageBlobList(
  sql: SqlStorage,
  packageId: string,
  prefix?: string,
): readonly { readonly key: string; readonly bytes: number; readonly contentType: string }[] {
  ensurePackageTablesOnce(sql);
  const cleanPrefix = prefix && prefix.trim() ? normalizePackageBlobPrefix(prefix) : "";
  const rows = sql
    .exec<{ blob_key: string; bytes: number; content_type: string }>(
      `SELECT blob_key, bytes, content_type FROM tock_package_blobs WHERE package_id = ? ORDER BY blob_key ASC LIMIT 200`,
      packageId,
    )
    .toArray();
  const out: { readonly key: string; readonly bytes: number; readonly contentType: string }[] = [];
  for (const r of rows) {
    const k = String(r.blob_key);
    if (cleanPrefix && !k.startsWith(cleanPrefix)) continue;
    out.push({ key: k, bytes: Number(r.bytes), contentType: String(r.content_type) });
  }
  return out;
}

export function packageBlobDelete(sql: SqlStorage, packageId: string, key: string): boolean {
  ensurePackageTablesOnce(sql);
  const cleanKey = normalizePackageBlobKey(key);
  const cursor = sql.exec(
    `DELETE FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`,
    packageId,
    cleanKey,
  );
  return cursor.rowsWritten > 0;
}
