/**
 * Idempotent SQLite DDL for the Tock Package System inside `TockDO`.
 * Works cleanly on both fresh and existing production Durable Objects without bumping `schema_version`.
 */
export const PACKAGE_TABLE_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tock_packages (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    source TEXT NOT NULL,
    source_ref TEXT,
    active_version TEXT NOT NULL,
    previous_version TEXT,
    trust TEXT NOT NULL DEFAULT 'sandboxed',
    enabled INTEGER NOT NULL DEFAULT 1,
    auto_update INTEGER NOT NULL DEFAULT 0,
    failure_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    granted_permissions_json TEXT NOT NULL DEFAULT '{}',
    installed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_package_revisions (
    package_id TEXT NOT NULL,
    version TEXT NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    api_version TEXT NOT NULL DEFAULT '^1.0.0',
    manifest_json TEXT NOT NULL,
    permissions_json TEXT NOT NULL DEFAULT '{}',
    files_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    PRIMARY KEY(package_id, version)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_package_deps (
    parent_id TEXT NOT NULL,
    child_id TEXT NOT NULL,
    version_range TEXT NOT NULL DEFAULT '*',
    pinned_by_user INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(parent_id, child_id)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_package_patches (
    scope TEXT NOT NULL,
    target_id TEXT NOT NULL,
    patch_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(scope, target_id)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_package_state (
    package_id TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'global',
    version INTEGER NOT NULL DEFAULT 0,
    value_json TEXT NOT NULL DEFAULT 'null',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(package_id, scope)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_package_actors (
    actor_id TEXT PRIMARY KEY,
    package_id TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_package_cache (
    package_id TEXT NOT NULL,
    cache_key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    expires_at INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(package_id, cache_key)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_package_blobs (
    package_id TEXT NOT NULL,
    blob_key TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'text/plain',
    bytes INTEGER NOT NULL,
    content_text TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(package_id, blob_key)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_package_migrations (
    package_id TEXT NOT NULL,
    migration_id TEXT NOT NULL,
    applied_at INTEGER NOT NULL,
    PRIMARY KEY(package_id, migration_id)
  )`,
];

export const PACKAGE_INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_tock_packages_enabled ON tock_packages(enabled, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_tock_package_deps_child ON tock_package_deps(child_id)`,
  `CREATE INDEX IF NOT EXISTS idx_tock_package_patches_scope ON tock_package_patches(scope)`,
  `CREATE INDEX IF NOT EXISTS idx_tock_package_actors_pkg ON tock_package_actors(package_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_tock_package_cache_expires ON tock_package_cache(expires_at)`,
];

const ensuredPackageSql = new WeakSet<SqlStorage>();

/** Forces the next `ensurePackageTablesOnce(sql)` call to re-probe/recreate tables (e.g. after `deleteAll()` or import). */
export function resetPackageTablesCache(sql: SqlStorage): void {
  ensuredPackageSql.delete(sql);
}

/**
 * Ensures all package tables and indexes exist idempotently.
 * Warm calls are a zero-query `WeakSet` fast path; the first call per `SqlStorage` uses a 1-row
 * `tock_packages` probe (not a `sqlite_master` scan). Call `resetPackageTablesCache(sql)` after a
 * storage wipe/import that drops tables.
 */
export function ensurePackageTablesOnce(sql: SqlStorage): void {
  if (ensuredPackageSql.has(sql)) return;
  try {
    sql.exec(`SELECT 1 FROM tock_packages LIMIT 1`).toArray();
    ensuredPackageSql.add(sql);
    return;
  } catch {
    // Table missing on fresh DO, legacy upgrade, or post-deleteAll reset.
  }
  for (const stmt of PACKAGE_TABLE_STATEMENTS) sql.exec(stmt);
  for (const stmt of PACKAGE_INDEX_STATEMENTS) sql.exec(stmt);
  ensuredPackageSql.add(sql);
}
