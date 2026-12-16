export const OBSOLETE_INDEXES: readonly string[] = [
  "idx_script_journal_run", "idx_html_visuals_share_token", "idx_memory_failures_created", "idx_reported_at",
  "idx_memory_items_topic", "idx_notif_queue_created", "idx_webhooks_created", "idx_plugins_updated",
  "idx_actor_log_seq", "idx_artifact_cache_expires", "idx_tock_packages_enabled", "idx_tock_package_cache_expires",
  "idx_artifact_revisions_artifact", "idx_artifact_datasets_artifact", "idx_artifact_events_artifact_seq",
  "idx_artifact_mcp_grants_artifact", "idx_tock_package_patches_scope",
];

/** Indexes converted from full to partial: drop the old full definition before creating the partial one. */
export const PARTIAL_INDEX_NAMES: readonly string[] = [
  "idx_memory_items_active", "idx_memory_items_channel", "idx_routine_runs_session", "idx_routine_runs_operation",
  "idx_threads_parent", "idx_email_threads_message_id", "idx_artifact_records_receipt",
];

export const ARTIFACT_RECEIPT_INDEX_SQL =
  "CREATE INDEX IF NOT EXISTS idx_artifact_records_receipt ON tock_artifact_records(artifact_id, collection, receipt_id) WHERE receipt_id IS NOT NULL";

function ensureSettledMarkerColumn(sql: SqlStorage): void {
  try {
    sql.exec("ALTER TABLE tock_threads ADD COLUMN settled_marker TEXT");
  } catch (error) {
    if (!/duplicate column name/i.test(error instanceof Error ? error.message : String(error))) throw error;
  }
}

/** Idempotent 1 -> 2 migration for databases created before settled_marker and the partial-index pass. */
export function migrateV1ToV2(sql: SqlStorage, indexStatements: readonly string[]): void {
  ensureSettledMarkerColumn(sql);
  for (const index of OBSOLETE_INDEXES) sql.exec(`DROP INDEX IF EXISTS ${index}`);
  for (const index of PARTIAL_INDEX_NAMES) sql.exec(`DROP INDEX IF EXISTS ${index}`);
  for (const stmt of indexStatements) {
    if (
      !stmt.includes("pending_asks") &&
      !stmt.includes("tock_channel_subscriptions") &&
      !stmt.includes("tock_chat_inbox")
    ) {
      sql.exec(stmt);
    }
  }
  try {
    sql.exec(ARTIFACT_RECEIPT_INDEX_SQL);
  } catch {
    /* artifact tables are created lazily */
  }
  sql.exec(`UPDATE tock_meta SET value = '2' WHERE key = 'schema_version'`);
}

/** Idempotent 2 -> 3 migration: multi-ask pending_asks table + cross-chat subscriptions & durable inbox. */
export function migrateV2ToV3(sql: SqlStorage, targetVersion: string): void {
  const columns = new Set(
    sql.exec<{ name: string }>("PRAGMA table_info(pending_asks)").toArray().map((col) => col.name),
  );
  if (!columns.has("ask_id")) {
    const existing = sql
      .exec<{
        session_id: string;
        task_id: string;
        ask: string;
        created_at: number;
        reminded: number;
        answered: number;
        answered_at: number | null;
      }>("SELECT session_id, task_id, ask, created_at, reminded, answered, answered_at FROM pending_asks")
      .toArray();
    sql.exec("DROP TABLE IF EXISTS pending_asks");
    sql.exec(`CREATE TABLE IF NOT EXISTS pending_asks (
      session_id TEXT NOT NULL,
      ask_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      ask TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      reminded INTEGER NOT NULL DEFAULT 0,
      answered INTEGER NOT NULL DEFAULT 0,
      answered_at INTEGER,
      PRIMARY KEY (session_id, ask_id)
    ) WITHOUT ROWID`);
    for (const row of existing) {
      let askId = row.task_id;
      try {
        const parsed = JSON.parse(row.task_id);
        if (typeof parsed === "string" && parsed.length > 0) askId = parsed;
      } catch {
        // Keep raw task_id when non-JSON.
      }
      sql.exec(
        "INSERT OR REPLACE INTO pending_asks (session_id, ask_id, task_id, ask, created_at, reminded, answered, answered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        row.session_id,
        askId,
        row.task_id,
        row.ask,
        row.created_at,
        row.reminded,
        row.answered,
        row.answered_at,
      );
    }
  }
  sql.exec(`CREATE TABLE IF NOT EXISTS tock_channel_subscriptions (
    subscriber_thread_id TEXT NOT NULL,
    source_thread_id TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'replies',
    delivery TEXT NOT NULL DEFAULT 'wake',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (subscriber_thread_id, source_thread_id)
  ) WITHOUT ROWID`);
  sql.exec(`CREATE TABLE IF NOT EXISTS tock_chat_inbox (
    id TEXT PRIMARY KEY,
    target_thread_id TEXT NOT NULL,
    source_thread_id TEXT,
    kind TEXT NOT NULL,
    correlation_id TEXT,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    delivered_at INTEGER
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS idx_pending_asks_session ON pending_asks(session_id, answered, created_at ASC)");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_channel_subs_source ON tock_channel_subscriptions(source_thread_id)");
  sql.exec("CREATE INDEX IF NOT EXISTS idx_chat_inbox_target_status ON tock_chat_inbox(target_thread_id, status, created_at ASC)");
  sql.exec(`UPDATE tock_meta SET value = ? WHERE key = 'schema_version'`, targetVersion);
}
