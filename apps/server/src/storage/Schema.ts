import { isTimeZone } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";

const SCHEMA_VERSION = "2";

const OBSOLETE_INDEXES: readonly string[] = [
  "idx_script_journal_run", "idx_html_visuals_share_token", "idx_memory_failures_created", "idx_reported_at",
  "idx_memory_items_topic", "idx_notif_queue_created", "idx_webhooks_created", "idx_plugins_updated",
  "idx_actor_log_seq", "idx_artifact_cache_expires", "idx_tock_packages_enabled", "idx_tock_package_cache_expires",
  "idx_artifact_revisions_artifact", "idx_artifact_datasets_artifact", "idx_artifact_events_artifact_seq",
  "idx_artifact_mcp_grants_artifact", "idx_tock_package_patches_scope",
];

/** Indexes converted from full to partial: drop the old full definition before creating the partial one. */
const PARTIAL_INDEX_NAMES: readonly string[] = [
  "idx_memory_items_active", "idx_memory_items_channel", "idx_routine_runs_session", "idx_routine_runs_operation",
  "idx_threads_parent", "idx_email_threads_message_id", "idx_artifact_records_receipt",
];

const ARTIFACT_RECEIPT_INDEX_SQL = "CREATE INDEX IF NOT EXISTS idx_artifact_records_receipt ON tock_artifact_records(artifact_id, collection, receipt_id) WHERE receipt_id IS NOT NULL";

const WORKSPACE_REVISIONS_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tock_workspace_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL,
    patch TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_workspace_revisions_path ON tock_workspace_revisions(path, id DESC)`,
];

const CREATE_FILES_FTS_SQL = `CREATE VIRTUAL TABLE IF NOT EXISTS tock_files_fts USING fts5(
  file_id UNINDEXED,
  name,
  mime UNINDEXED,
  text,
  created_at UNINDEXED,
  tokenize='porter unicode61'
)`;

const V1_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS tock_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    max_subagents INTEGER NOT NULL DEFAULT 3,
    model TEXT,
    background_model TEXT,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    proactive_heartbeat INTEGER NOT NULL DEFAULT 0,
    quiet_hours_start TEXT,
    quiet_hours_end TEXT,
    morning_brief_time TEXT DEFAULT '08:00',
    memory_paused INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_memory_core (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    content TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_memory_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    version INTEGER NOT NULL,
    source TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_memory_items (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    topic TEXT NOT NULL DEFAULT 'other',
    content TEXT NOT NULL,
    keywords TEXT NOT NULL DEFAULT '',
    source_session_id TEXT,
    channel_id TEXT,
    superseded_by TEXT,
    embedding BLOB,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_memory_failures (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    error TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS tock_memory_fts USING fts5(
    id UNINDEXED,
    content,
    keywords,
    tokenize='porter unicode61'
  )`,
  `CREATE TABLE IF NOT EXISTS tock_channel_memory (
    channel_id TEXT PRIMARY KEY,
    content TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_channel_memory_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    source TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_secrets (
    name TEXT PRIMARY KEY,
    description TEXT NOT NULL DEFAULT '',
    scopes TEXT NOT NULL DEFAULT '',
    origin TEXT NOT NULL DEFAULT '',
    ciphertext_b64 TEXT NOT NULL,
    iv_b64 TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_routines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    trigger_kind TEXT,
    schedule TEXT NOT NULL,
    schedule_type TEXT NOT NULL,
    prompt TEXT NOT NULL,
    check_script TEXT,
    quiet_if_unchanged INTEGER NOT NULL DEFAULT 1,
    last_hash TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    scheduler_job_id TEXT,
    last_run_at INTEGER,
    channel_id TEXT,
    watch_kind TEXT,
    watch_target TEXT,
    auto_delete_on_match INTEGER NOT NULL DEFAULT 0,
    surface_id TEXT,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_routine_runs (
    id TEXT PRIMARY KEY,
    routine_id TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    changed INTEGER NOT NULL DEFAULT 0,
    woke_model INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    summary TEXT,
    session_id TEXT,
    operation_id TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS tock_mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    url TEXT NOT NULL,
    headers_json TEXT NOT NULL DEFAULT '{}',
    auth_mode TEXT NOT NULL DEFAULT 'headers',
    manager_server_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    tool_count INTEGER,
    checked_at INTEGER,
    last_error TEXT,
    last_failure_kind TEXT,
    allow_tools_json TEXT,
    deny_tools_json TEXT,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_mcp_tools (
    server_name TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    input_schema_json TEXT NOT NULL DEFAULT '{}',
    read_only INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (server_name, tool_name)
  ) WITHOUT ROWID`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS tock_mcp_tools_fts USING fts5(
    server_name UNINDEXED,
    tool_name,
    description,
    tokenize='porter unicode61'
  )`,
  `CREATE TABLE IF NOT EXISTS tock_webhooks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    secret_name TEXT NOT NULL,
    filter_script TEXT,
    channel_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_webhook_deliveries (
    hook_id TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    PRIMARY KEY (hook_id, delivery_id)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS tock_webhook_errors (
    id TEXT PRIMARY KEY,
    hook_id TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    filter_script TEXT,
    error TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_files (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    storage_kind TEXT NOT NULL,
    r2_key TEXT,
    blob_data BLOB,
    extracted_json TEXT,
    session_id TEXT,
    created_at INTEGER NOT NULL
  )`,
  CREATE_FILES_FTS_SQL,
  `CREATE TABLE IF NOT EXISTS tock_skills (
    name TEXT PRIMARY KEY,
    description TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'manual',
    commit_sha TEXT,
    body_md TEXT NOT NULL,
    files_json TEXT NOT NULL DEFAULT '{}',
    channels_json TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_push_subs (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    last_delivered_at INTEGER,
    failed_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS tock_notification_queue (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    urgency TEXT NOT NULL DEFAULT 'normal',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_subagents (
    task_id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    parent_thread_id TEXT NOT NULL DEFAULT '',
    child_thread_id TEXT NOT NULL DEFAULT '',
    call_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL DEFAULT '',
    launch_index INTEGER NOT NULL DEFAULT 0,
    hue TEXT NOT NULL DEFAULT '#A78BFA',
    model TEXT,
    thinking_level TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    progress TEXT,
    result TEXT,
    ended_at INTEGER,
    updated_at INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS tock_threads (
    id TEXT PRIMARY KEY,
    session TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    title TEXT,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    unread INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    folder TEXT,
    snoozed_until INTEGER,
    icon TEXT,
    tone TEXT,
    title_source TEXT,
    read_at INTEGER NOT NULL DEFAULT 0,
    reply_at INTEGER NOT NULL DEFAULT 0,
    settled_at INTEGER,
    unsettled_at INTEGER,
    summary_title TEXT NOT NULL DEFAULT '',
    preview TEXT NOT NULL DEFAULT '',
    message_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER,
    mine INTEGER NOT NULL DEFAULT 0,
    summary_at INTEGER,
    brief TEXT,
    model TEXT,
    thinking_level TEXT,
    allowed_mcp_json TEXT,
    allowed_skills_json TEXT,
    email_alias TEXT,
    parent_thread_id TEXT,
    thread_kind TEXT NOT NULL DEFAULT 'channel',
    settled_marker TEXT
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS tock_notes (
    id TEXT PRIMARY KEY,
    chat TEXT,
    tone TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    at INTEGER NOT NULL,
    read INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS tock_pipelines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    steps_json TEXT NOT NULL,
    cron TEXT,
    scheduler_job_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_pipeline_runs (
    id TEXT PRIMARY KEY,
    pipeline_id TEXT NOT NULL,
    status TEXT NOT NULL,
    current_step INTEGER NOT NULL DEFAULT 0,
    steps_json TEXT NOT NULL,
    input_text TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    error TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS tock_workspace_files (
    path TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    size INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_workspace_folders (
    path TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_reported_items (
    key TEXT PRIMARY KEY,
    channel_id TEXT,
    summary TEXT NOT NULL DEFAULT '',
    reported_at INTEGER NOT NULL,
    expires_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS tock_surfaces (
    id TEXT PRIMARY KEY,
    channel_id TEXT,
    title TEXT NOT NULL,
    spec_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    version INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_email_threads (
    id TEXT PRIMARY KEY,
    channel_id TEXT,
    message_id TEXT,
    from_addr TEXT NOT NULL,
    to_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    received_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_tasks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'proposed',
    channel_id TEXT,
    source TEXT NOT NULL DEFAULT 'agent',
    summary TEXT NOT NULL DEFAULT '',
    due_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS tock_deliverables (
    id TEXT PRIMARY KEY,
    task_id TEXT,
    channel_id TEXT,
    kind TEXT NOT NULL,
    ref_id TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    sources_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_html_visuals (
    id TEXT PRIMARY KEY,
    channel_id TEXT,
    title TEXT NOT NULL,
    html TEXT NOT NULL,
    height INTEGER,
    version INTEGER NOT NULL DEFAULT 1,
    share_token TEXT,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS pending_asks (
    session_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    ask TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    reminded INTEGER NOT NULL DEFAULT 0,
    answered INTEGER NOT NULL DEFAULT 0,
    answered_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS tock_run_context (
    session_id TEXT PRIMARY KEY,
    last_user_query TEXT NOT NULL DEFAULT '',
    last_visual_context TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS tock_chat_streams (
    session_id TEXT PRIMARY KEY,
    stream_id TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    floor INTEGER NOT NULL DEFAULT 0,
    sent_entry TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_chat_events (
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (session_id, seq)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS tock_turn_steps (
    session TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    steps_json TEXT NOT NULL,
    PRIMARY KEY (session, turn_id)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY,
    client_name TEXT NOT NULL,
    redirect_uris_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    scope TEXT NOT NULL,
    label TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    scope TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_catalog_sources (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    url TEXT NOT NULL UNIQUE,
    enabled INTEGER NOT NULL DEFAULT 1,
    etag TEXT,
    cached_json TEXT,
    fetched_at INTEGER,
    last_error TEXT,
    commit_sha TEXT,
    auto_sync INTEGER NOT NULL DEFAULT 0,
    warning_count INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS tock_plugins (
    slug TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    version TEXT NOT NULL DEFAULT '0.0.0',
    source_id TEXT,
    repo_url TEXT NOT NULL,
    commit_sha TEXT,
    manifest_json TEXT NOT NULL DEFAULT '{}',
    files_json TEXT NOT NULL DEFAULT '{}',
    file_paths_json TEXT NOT NULL DEFAULT '[]',
    connectors_json TEXT NOT NULL DEFAULT '[]',
    skills_json TEXT NOT NULL DEFAULT '[]',
    commands_json TEXT NOT NULL DEFAULT '[]',
    agents_json TEXT NOT NULL DEFAULT '[]',
    hooks_json TEXT NOT NULL DEFAULT '[]',
    categories_json TEXT NOT NULL DEFAULT '[]',
    author TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    installed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  WORKSPACE_REVISIONS_STATEMENTS[0]!,
  `CREATE TABLE IF NOT EXISTS tock_script_runs (
    id TEXT PRIMARY KEY,
    channel_id TEXT,
    purpose TEXT NOT NULL,
    code TEXT NOT NULL,
    input_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    trusted_tools_json TEXT NOT NULL DEFAULT '[]',
    pending_interrupt_json TEXT,
    result_json TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tock_script_journal (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    op_kind TEXT NOT NULL,
    op_key TEXT NOT NULL,
    safe_to_repeat INTEGER NOT NULL,
    status TEXT NOT NULL,
    value_json TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (run_id, seq)
  ) WITHOUT ROWID`,
];

const INDEX_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_memory_items_active ON tock_memory_items(created_at DESC) WHERE superseded_by IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_memory_items_channel ON tock_memory_items(channel_id, created_at DESC) WHERE channel_id IS NOT NULL AND superseded_by IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_channel_mem_rev ON tock_channel_memory_revisions(channel_id, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_files_created ON tock_files(created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_notes_at ON tock_notes(at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_pipeline_runs_pipeline ON tock_pipeline_runs(pipeline_id, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_routine_runs_routine ON tock_routine_runs(routine_id, started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_surfaces_updated ON tock_surfaces(status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_email_threads_received ON tock_email_threads(received_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_email_threads_message_id ON tock_email_threads(message_id) WHERE message_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_status ON tock_tasks(status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_deliverables_updated ON tock_deliverables(updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_html_visuals_updated ON tock_html_visuals(updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_received ON tock_webhook_deliveries(received_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_webhook_errors_hook ON tock_webhook_errors(hook_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_oauth_codes_expires ON oauth_codes(expires_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_oauth_tokens_owner_expires ON oauth_tokens(owner, expires_at DESC, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_routine_runs_session ON tock_routine_runs(session_id, status) WHERE status = 'running'`,
  `CREATE INDEX IF NOT EXISTS idx_routine_runs_operation ON tock_routine_runs(operation_id) WHERE status = 'running' AND operation_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_subagents_parent ON tock_subagents(parent_thread_id, launch_index ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_subagents_child ON tock_subagents(child_thread_id)`,
  `CREATE INDEX IF NOT EXISTS idx_subagents_conv ON tock_subagents(conversation_id)`,
  `CREATE INDEX IF NOT EXISTS idx_threads_parent ON tock_threads(parent_thread_id) WHERE parent_thread_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_channel_status_updated ON tock_tasks(channel_id, status, updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_deliverables_task ON tock_deliverables(task_id)`,
  `CREATE INDEX IF NOT EXISTS idx_deliverables_channel ON tock_deliverables(channel_id)`,
  `CREATE INDEX IF NOT EXISTS idx_surfaces_channel_status_updated ON tock_surfaces(channel_id, status, updated_at)`,
  WORKSPACE_REVISIONS_STATEMENTS[1]!,
  `CREATE INDEX IF NOT EXISTS idx_script_runs_channel_status ON tock_script_runs(channel_id, status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_script_runs_updated ON tock_script_runs(updated_at DESC)`,
];

class SchemaVersionUnsupported extends Schema.TaggedError<SchemaVersionUnsupported>()(
  "SchemaVersionUnsupported",
  { found: Schema.String, expected: Schema.String },
) {
  override get message(): string {
    return `schema_version_unsupported:${this.found}`;
  }
}

function probeSchemaVersion(sql: SqlStorage): string | undefined {
  try {
    return sql
      .exec<{ value: string }>(`SELECT value FROM tock_meta WHERE key = 'schema_version'`)
      .toArray()[0]?.value;
  } catch {
    // `tock_meta` does not exist yet on a fresh database; create the schema below.
    return undefined;
  }
}

function ensureSettledMarkerColumn(sql: SqlStorage): void {
  try { sql.exec("ALTER TABLE tock_threads ADD COLUMN settled_marker TEXT"); } catch (error) {
    if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) throw error;
  }
}

/** Idempotent 1 -> 2 migration for databases created before settled_marker and the partial-index pass. */
function migrateV1ToV2(sql: SqlStorage): void {
  ensureSettledMarkerColumn(sql);
  for (const index of OBSOLETE_INDEXES) sql.exec(`DROP INDEX IF EXISTS ${index}`);
  for (const index of PARTIAL_INDEX_NAMES) sql.exec(`DROP INDEX IF EXISTS ${index}`);
  for (const stmt of INDEX_STATEMENTS) sql.exec(stmt);
  try { sql.exec(ARTIFACT_RECEIPT_INDEX_SQL); } catch { /* artifact tables are created lazily */ }
  sql.exec(`UPDATE tock_meta SET value = ? WHERE key = 'schema_version'`, SCHEMA_VERSION);
}

/**
 * Creates the single current schema on a fresh database, migrates a version-1 database once, and does nothing else
 * on every later wake: no index re-assertion and no cleanup statements. Any other schema version is refused.
 */
const ensure = Effect.fn("Schema.ensure")(function* () {
  const { sql } = yield* DoStorage;
  const env = yield* DoEnv;
  const found = probeSchemaVersion(sql);
  if (found === "1") migrateV1ToV2(sql);
  if (found === "1" || found === SCHEMA_VERSION) return;
  if (found !== undefined) return yield* Effect.die(new SchemaVersionUnsupported({ found, expected: SCHEMA_VERSION }));

  sql.exec(
    `CREATE TABLE IF NOT EXISTS tock_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID`,
  );
  for (const stmt of V1_STATEMENTS) sql.exec(stmt);
  for (const stmt of INDEX_STATEMENTS) sql.exec(stmt);

  const now = yield* Clock.currentTimeMillis;
  const defaultTimezone = env.DEFAULT_TIMEZONE?.trim() ?? "";
  sql.exec(
    `INSERT OR IGNORE INTO tock_settings (id, max_subagents, timezone, updated_at) VALUES (1, 3, ?, ?)`,
    isTimeZone(defaultTimezone) ? defaultTimezone : "UTC",
    now,
  );
  sql.exec(
    `INSERT OR IGNORE INTO tock_memory_core (id, content, version, updated_at) VALUES (1, '', 1, ?)`,
    now,
  );

  const defaults: readonly (readonly [string, string, string, string])[] = [
    [
      "default:composio-toolkits",
      "composio-toolkits",
      "Composio Toolkits",
      "https://backend.composio.dev/api/v3.1/toolkits",
    ],
  ];
  for (const [id, kind, label, url] of defaults) {
    sql.exec(
      `INSERT OR IGNORE INTO tock_catalog_sources (id, kind, label, url, enabled) VALUES (?, ?, ?, ?, 1)`,
      id,
      kind,
      label,
      url,
    );
  }

  sql.exec(`INSERT INTO tock_meta (key, value) VALUES ('schema_version', ?)`, SCHEMA_VERSION);
});

/** Runs before every other domain layer is built (see DomainLayer). */
export const layer = Layer.effectDiscard(ensure());
