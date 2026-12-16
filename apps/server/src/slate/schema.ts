export const SLATE_APP_TABLE_SQL = `CREATE TABLE IF NOT EXISTS slate_apps (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT,
  surface TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  lifecycle TEXT NOT NULL DEFAULT 'active',
  active_version_id TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  source_thread_id TEXT,
  has_server INTEGER NOT NULL DEFAULT 0,
  share_token_hash TEXT,
  pinned_version_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  archived_at INTEGER
) STRICT`;

export const SLATE_VERSION_TABLE_SQL = `CREATE TABLE IF NOT EXISTS slate_versions (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  version_number INTEGER NOT NULL,
  source_manifest_json TEXT NOT NULL,
  compiled_manifest_json TEXT NOT NULL,
  server_meta_json TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(app_id, version_number)
) STRICT`;

export const SLATE_ERROR_TABLE_SQL = `CREATE TABLE IF NOT EXISTS slate_errors (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  message TEXT NOT NULL,
  stack TEXT,
  message_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT`;

export const SLATE_BLOB_TABLE_SQL = `CREATE TABLE IF NOT EXISTS slate_blobs (
  digest TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  r2_key TEXT,
  inline_blob BLOB,
  created_at INTEGER NOT NULL
) STRICT`;

const SLATE_SCHEMA_STATEMENTS: readonly string[] = [
  SLATE_APP_TABLE_SQL,
  SLATE_VERSION_TABLE_SQL,
  SLATE_ERROR_TABLE_SQL,
  SLATE_BLOB_TABLE_SQL,
];

const ensuredSlateTables = new WeakSet<SqlStorage>();

export function ensureSlateTablesOnce(sql: SqlStorage): void {
  if (ensuredSlateTables.has(sql)) return;
  for (const statement of SLATE_SCHEMA_STATEMENTS) sql.exec(statement);
  const columns = sql
    .exec<{ name: string }>("PRAGMA table_info(slate_apps)")
    .toArray()
    .map((column) => String(column.name));
  if (!columns.includes("pinned_version_id")) {
    sql.exec("ALTER TABLE slate_apps ADD COLUMN pinned_version_id TEXT");
  }
  if (!columns.includes("share_token_hash")) {
    sql.exec("ALTER TABLE slate_apps ADD COLUMN share_token_hash TEXT");
    if (columns.includes("share_secret_hash")) {
      sql.exec("UPDATE slate_apps SET share_token_hash = share_secret_hash");
    }
  }
  ensuredSlateTables.add(sql);
}
