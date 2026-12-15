export const ARTIFACT_TABLE_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tock_artifacts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    source_thread_id TEXT,
    provenance_json TEXT,
    draft_revision_id TEXT,
    active_revision_id TEXT,
    revision_number INTEGER NOT NULL DEFAULT 0,
    lifecycle TEXT NOT NULL DEFAULT 'active',
    runtime_version TEXT NOT NULL DEFAULT '1',
    layout TEXT NOT NULL DEFAULT 'auto',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_revisions (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL,
    revision_number INTEGER NOT NULL,
    parent_revision_id TEXT,
    manifest_digest TEXT NOT NULL,
    manifest_json TEXT NOT NULL,
    files_json TEXT NOT NULL,
    entry TEXT NOT NULL,
    runtime_version TEXT NOT NULL,
    author TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(artifact_id, revision_number)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_blobs (
    digest TEXT PRIMARY KEY,
    bytes INTEGER NOT NULL,
    media_type TEXT NOT NULL,
    r2_key TEXT,
    inline_content TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_state (
    artifact_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    principal TEXT NOT NULL DEFAULT 'owner',
    version INTEGER NOT NULL DEFAULT 0,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(artifact_id, scope, principal)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_datasets (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL,
    slot TEXT NOT NULL,
    schema_version INTEGER NOT NULL DEFAULT 1,
    sequence INTEGER NOT NULL DEFAULT 0,
    snapshot_json TEXT NOT NULL DEFAULT 'null',
    cursor TEXT,
    last_source_event_id TEXT,
    last_source_ts INTEGER,
    last_checked_at INTEGER,
    last_success_at INTEGER,
    last_error TEXT,
    freshness_ms INTEGER,
    updated_at INTEGER NOT NULL,
    UNIQUE(artifact_id, slot)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_bindings (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL,
    dataset_slot TEXT NOT NULL,
    trigger_kind TEXT NOT NULL,
    trigger_ref TEXT,
    selected_fields_json TEXT NOT NULL DEFAULT '[]',
    transform_script TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    paused_reason TEXT,
    failure_count INTEGER NOT NULL DEFAULT 0,
    last_run_at INTEGER,
    last_success_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    artifact_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    cause_id TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(artifact_id, seq)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_publications (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    title TEXT NOT NULL,
    refresh_mode TEXT NOT NULL DEFAULT 'frozen',
    mode TEXT NOT NULL DEFAULT 'view',
    submit_collections_json TEXT NOT NULL DEFAULT '[]',
    read_collections_json TEXT NOT NULL DEFAULT '[]',
    wake_agent INTEGER NOT NULL DEFAULT 0,
    projections_json TEXT NOT NULL DEFAULT '[]',
    frozen_datasets_json TEXT NOT NULL DEFAULT '{}',
    secret_hash TEXT NOT NULL,
    allow_remix INTEGER NOT NULL DEFAULT 0,
    allow_download INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER,
    revoked_at INTEGER,
    revocation_epoch INTEGER NOT NULL DEFAULT 1,
    access_count INTEGER NOT NULL DEFAULT 0,
    last_accessed_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_library (
    artifact_id TEXT PRIMARY KEY,
    pinned INTEGER NOT NULL DEFAULT 0,
    pin_order INTEGER,
    last_opened_at INTEGER,
    last_view TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_action_receipts (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL,
    action_name TEXT NOT NULL,
    request_id TEXT NOT NULL,
    status TEXT NOT NULL,
    result_json TEXT,
    error TEXT,
    duration_ms INTEGER,
    logs_json TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(artifact_id, request_id)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_records (
    artifact_id TEXT NOT NULL,
    collection TEXT NOT NULL,
    id TEXT NOT NULL,
    data_json TEXT NOT NULL,
    sort_key TEXT,
    receipt_id TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, collection, id)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_errors (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL,
    revision_id TEXT NOT NULL,
    revision_number INTEGER NOT NULL,
    message_hash TEXT NOT NULL,
    message TEXT NOT NULL,
    stack TEXT,
    phase TEXT NOT NULL DEFAULT 'runtime',
    source TEXT NOT NULL DEFAULT 'runtime',
    self_heal_queued INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE(artifact_id, revision_id, message_hash)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_mcp_grants (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL,
    server TEXT NOT NULL,
    tools_json TEXT,
    granted_by TEXT NOT NULL DEFAULT 'owner',
    granted_at INTEGER NOT NULL,
    revoked_at INTEGER,
    UNIQUE(artifact_id, server)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_pub_rate_limits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    publication_id TEXT NOT NULL,
    bucket_key TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_migrations (
    artifact_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    sql_hash TEXT NOT NULL,
    applied_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, version)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_cache (
    artifact_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, key)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_data_blobs (
    artifact_id TEXT NOT NULL,
    key TEXT NOT NULL,
    content TEXT NOT NULL,
    content_type TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    uploaded_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, key)
  ) WITHOUT ROWID`,
];

export const ARTIFACT_INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_artifacts_lifecycle_updated ON tock_artifacts(lifecycle, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_thread ON tock_artifacts(source_thread_id)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_bindings_artifact ON tock_artifact_bindings(artifact_id)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_bindings_trigger ON tock_artifact_bindings(trigger_kind, trigger_ref)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_publications_artifact ON tock_artifact_publications(artifact_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_library_pinned ON tock_artifact_library(pinned, pin_order ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_records_collection ON tock_artifact_records(artifact_id, collection, sort_key, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_records_receipt ON tock_artifact_records(artifact_id, collection, receipt_id) WHERE receipt_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_receipts_artifact_created ON tock_artifact_action_receipts(artifact_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_errors_artifact_rev ON tock_artifact_errors(artifact_id, revision_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_pub_rate_limits ON tock_artifact_pub_rate_limits(publication_id, bucket_key, created_at)`,
];

export const ARTIFACT_SCHEMA_VERSION = "1";

const ARTIFACT_TABLE_NAMES = [
  "tock_artifacts",
  "tock_artifact_revisions",
  "tock_artifact_blobs",
  "tock_artifact_state",
  "tock_artifact_datasets",
  "tock_artifact_bindings",
  "tock_artifact_events",
  "tock_artifact_publications",
  "tock_artifact_library",
  "tock_artifact_action_receipts",
  "tock_artifact_records",
  "tock_artifact_errors",
  "tock_artifact_mcp_grants",
  "tock_artifact_pub_rate_limits",
  "tock_artifact_migrations",
  "tock_artifact_cache",
  "tock_artifact_data_blobs",
] as const;

const ARTIFACT_TABLE_PLACEHOLDERS = ARTIFACT_TABLE_NAMES.map(() => "?").join(", ");

const ensuredStorage = new WeakSet<SqlStorage>();

function tableColumns(sql: SqlStorage, table: string): Set<string> {
  return new Set(
    sql
      .exec<{ name: string }>(`PRAGMA table_info(${table})`)
      .toArray()
      .map((r) => String(r.name)),
  );
}

export function ensureArtifactTablesOnce(sql: SqlStorage): void {
  if (ensuredStorage.has(sql)) return;

  // Persist the artifact schema version in tock_meta so DO hibernation does not re-run
  // 36 idempotent DDL statements (or scan sqlite_master) on the first artifact touch of every cold wake.
  try {
    // One fast query: the persisted artifact schema version plus the count of existing required tables.
    // Any dropped table (even outside tock_artifact_records) falls through to recreate the missing DDL.
    const row = sql
      .exec<{ value: string | null; tables: number }>(
        `SELECT (SELECT value FROM tock_meta WHERE key = 'artifact_schema_v') AS value,
                (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN (${ARTIFACT_TABLE_PLACEHOLDERS})) AS tables`,
        ...ARTIFACT_TABLE_NAMES,
      )
      .toArray()[0];
    if (
      row?.value === ARTIFACT_SCHEMA_VERSION &&
      Number(row.tables) === ARTIFACT_TABLE_NAMES.length
    ) {
      ensuredStorage.add(sql);
      return;
    }
  } catch {
    // `tock_meta` may be missing; fall through and ensure tables.
  }

  ensuredStorage.add(sql);
  for (const stmt of ARTIFACT_TABLE_STATEMENTS) sql.exec(stmt);
  // Idempotently add columns on existing Durable Objects created before newer artifact revisions.
  const receiptCols = tableColumns(sql, "tock_artifact_action_receipts");
  if (!receiptCols.has("duration_ms")) {
    sql.exec(`ALTER TABLE tock_artifact_action_receipts ADD COLUMN duration_ms INTEGER`);
  }
  if (!receiptCols.has("logs_json")) {
    sql.exec(`ALTER TABLE tock_artifact_action_receipts ADD COLUMN logs_json TEXT`);
  }
  const pubCols = tableColumns(sql, "tock_artifact_publications");
  if (!pubCols.has("mode")) {
    sql.exec(`ALTER TABLE tock_artifact_publications ADD COLUMN mode TEXT NOT NULL DEFAULT 'view'`);
  }
  if (!pubCols.has("submit_collections_json")) {
    sql.exec(`ALTER TABLE tock_artifact_publications ADD COLUMN submit_collections_json TEXT NOT NULL DEFAULT '[]'`);
  }
  if (!pubCols.has("read_collections_json")) {
    sql.exec(`ALTER TABLE tock_artifact_publications ADD COLUMN read_collections_json TEXT NOT NULL DEFAULT '[]'`);
  }
  if (!pubCols.has("wake_agent")) {
    sql.exec(`ALTER TABLE tock_artifact_publications ADD COLUMN wake_agent INTEGER NOT NULL DEFAULT 0`);
  }
  const recordCols = tableColumns(sql, "tock_artifact_records");
  if (!recordCols.has("receipt_id")) {
    sql.exec(`ALTER TABLE tock_artifact_records ADD COLUMN receipt_id TEXT`);
  }
  for (const stmt of ARTIFACT_INDEX_STATEMENTS) sql.exec(stmt);
  try {
    sql.exec(
      `INSERT INTO tock_meta (key, value) VALUES ('artifact_schema_v', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ARTIFACT_SCHEMA_VERSION,
    );
  } catch {
    // Standalone tests may call ensureArtifactTablesOnce without `tock_meta`; ignore.
  }
}
