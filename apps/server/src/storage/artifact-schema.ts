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
    created_at INTEGER NOT NULL,
    UNIQUE(artifact_id, request_id)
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
];

const ensuredStorage = new WeakSet<SqlStorage>();

export function ensureArtifactTablesOnce(sql: SqlStorage): void {
  if (ensuredStorage.has(sql)) return;
  ensuredStorage.add(sql);
  const exists = sql
    .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tock_artifacts' LIMIT 1`)
    .toArray()[0];
  if (exists) return;
  for (const stmt of ARTIFACT_TABLE_STATEMENTS) sql.exec(stmt);
  for (const stmt of ARTIFACT_INDEX_STATEMENTS) sql.exec(stmt);
}
