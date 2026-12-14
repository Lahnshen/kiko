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
  )`,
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
    version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, collection, id)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_migrations (
    artifact_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    sql_hash TEXT NOT NULL,
    applied_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, version)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_cache (
    artifact_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, key)
  )`,
  `CREATE TABLE IF NOT EXISTS tock_artifact_data_blobs (
    artifact_id TEXT NOT NULL,
    key TEXT NOT NULL,
    content TEXT NOT NULL,
    content_type TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    uploaded_at INTEGER NOT NULL,
    PRIMARY KEY (artifact_id, key)
  )`,
];

export const ARTIFACT_INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_artifacts_lifecycle_updated ON tock_artifacts(lifecycle, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifacts_thread ON tock_artifacts(source_thread_id)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_revisions_artifact ON tock_artifact_revisions(artifact_id, revision_number DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_datasets_artifact ON tock_artifact_datasets(artifact_id, slot)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_bindings_artifact ON tock_artifact_bindings(artifact_id)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_bindings_trigger ON tock_artifact_bindings(trigger_kind, trigger_ref)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_events_artifact_seq ON tock_artifact_events(artifact_id, seq DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_publications_artifact ON tock_artifact_publications(artifact_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_library_pinned ON tock_artifact_library(pinned, pin_order ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_records_collection ON tock_artifact_records(artifact_id, collection, sort_key, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_cache_expires ON tock_artifact_cache(expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_artifact_receipts_artifact_created ON tock_artifact_action_receipts(artifact_id, created_at DESC)`,
];

const ensuredStorage = new WeakSet<SqlStorage>();

export function ensureArtifactTablesOnce(sql: SqlStorage): void {
  if (ensuredStorage.has(sql)) return;
  ensuredStorage.add(sql);
  for (const stmt of ARTIFACT_TABLE_STATEMENTS) sql.exec(stmt);
  // Idempotently add trace columns on existing Durable Objects created before v2.5.
  const cols = new Set(
    sql
      .exec<{ name: string }>(`PRAGMA table_info(tock_artifact_action_receipts)`)
      .toArray()
      .map((r) => String(r.name)),
  );
  if (!cols.has("duration_ms")) {
    sql.exec(`ALTER TABLE tock_artifact_action_receipts ADD COLUMN duration_ms INTEGER`);
  }
  if (!cols.has("logs_json")) {
    sql.exec(`ALTER TABLE tock_artifact_action_receipts ADD COLUMN logs_json TEXT`);
  }
  for (const stmt of ARTIFACT_INDEX_STATEMENTS) sql.exec(stmt);
}
