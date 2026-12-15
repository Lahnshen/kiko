-- D1 Free cold archive schema for Tock (Workstream W16).
-- Every archive table is partitioned by owner_hash (the SHA-256 hex prefix of the
-- owner id) so a shared D1 database stays strictly owner-isolated and every hot
-- lookup can use a (owner_hash, ...) composite index.
--
-- D1 Free gives a separate quota on top of Durable Object SQLite:
--   5 GB storage, 100,000 writes/day, 5,000,000 reads/day.
-- Keep hot writes in DO SQLite and compact cold rows here in idempotent batches.

CREATE TABLE IF NOT EXISTS d1_memory_archive (
  owner_hash TEXT NOT NULL,
  id TEXT NOT NULL,
  kind TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT 'other',
  content TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '',
  source_session_id TEXT,
  channel_id TEXT,
  superseded_by TEXT,
  created_at INTEGER NOT NULL,
  archived_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS d1_memory_archive_fts USING fts5(
  owner_hash UNINDEXED,
  id UNINDEXED,
  content,
  keywords,
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS d1_memory_archive_ai AFTER INSERT ON d1_memory_archive BEGIN
  INSERT INTO d1_memory_archive_fts(rowid, owner_hash, id, content, keywords)
  VALUES (new.rowid, new.owner_hash, new.id, new.content, new.keywords);
END;

CREATE TRIGGER IF NOT EXISTS d1_memory_archive_ad AFTER DELETE ON d1_memory_archive BEGIN
  DELETE FROM d1_memory_archive_fts WHERE rowid = old.rowid;
END;

CREATE TRIGGER IF NOT EXISTS d1_memory_archive_au AFTER UPDATE ON d1_memory_archive BEGIN
  DELETE FROM d1_memory_archive_fts WHERE rowid = old.rowid;
  INSERT INTO d1_memory_archive_fts(rowid, owner_hash, id, content, keywords)
  VALUES (new.rowid, new.owner_hash, new.id, new.content, new.keywords);
END;

CREATE INDEX IF NOT EXISTS idx_d1_memory_archive_owner_created
  ON d1_memory_archive(owner_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_memory_archive_owner_topic
  ON d1_memory_archive(owner_hash, topic, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_memory_archive_owner_kind
  ON d1_memory_archive(owner_hash, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_memory_archive_owner_session
  ON d1_memory_archive(owner_hash, source_session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS d1_transcript_archive (
  owner_hash TEXT NOT NULL,
  id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT,
  role TEXT,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  archived_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, id)
);

CREATE VIRTUAL TABLE IF NOT EXISTS d1_transcript_fts USING fts5(
  owner_hash UNINDEXED,
  id UNINDEXED,
  content,
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS d1_transcript_archive_ai AFTER INSERT ON d1_transcript_archive BEGIN
  INSERT INTO d1_transcript_fts(rowid, owner_hash, id, content)
  VALUES (new.rowid, new.owner_hash, new.id, new.content);
END;

CREATE TRIGGER IF NOT EXISTS d1_transcript_archive_ad AFTER DELETE ON d1_transcript_archive BEGIN
  DELETE FROM d1_transcript_fts WHERE rowid = old.rowid;
END;

CREATE TRIGGER IF NOT EXISTS d1_transcript_archive_au AFTER UPDATE ON d1_transcript_archive BEGIN
  DELETE FROM d1_transcript_fts WHERE rowid = old.rowid;
  INSERT INTO d1_transcript_fts(rowid, owner_hash, id, content)
  VALUES (new.rowid, new.owner_hash, new.id, new.content);
END;

CREATE INDEX IF NOT EXISTS idx_d1_transcript_archive_owner_session
  ON d1_transcript_archive(owner_hash, session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_transcript_archive_owner_thread
  ON d1_transcript_archive(owner_hash, thread_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_transcript_archive_owner_created
  ON d1_transcript_archive(owner_hash, created_at DESC);

CREATE TABLE IF NOT EXISTS d1_routine_runs (
  owner_hash TEXT NOT NULL,
  id TEXT NOT NULL,
  routine_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  changed INTEGER NOT NULL DEFAULT 0,
  woke_model INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  summary TEXT,
  session_id TEXT,
  operation_id TEXT,
  archived_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, id)
);

CREATE INDEX IF NOT EXISTS idx_d1_routine_runs_owner_routine
  ON d1_routine_runs(owner_hash, routine_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_routine_runs_owner_status
  ON d1_routine_runs(owner_hash, status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_routine_runs_owner_started
  ON d1_routine_runs(owner_hash, started_at DESC);

CREATE TABLE IF NOT EXISTS d1_script_journal (
  owner_hash TEXT NOT NULL,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  op_kind TEXT NOT NULL,
  op_key TEXT NOT NULL,
  safe_to_repeat INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  value_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  archived_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, run_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_d1_script_journal_owner_op_key
  ON d1_script_journal(owner_hash, op_key);
CREATE INDEX IF NOT EXISTS idx_d1_script_journal_owner_status
  ON d1_script_journal(owner_hash, status, created_at DESC);

CREATE TABLE IF NOT EXISTS d1_artifact_records_cold (
  owner_hash TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  collection TEXT NOT NULL,
  id TEXT NOT NULL,
  data_json TEXT NOT NULL,
  sort_key TEXT,
  receipt_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, artifact_id, collection, id)
);

CREATE INDEX IF NOT EXISTS idx_d1_artifact_records_cold_owner_artifact_collection
  ON d1_artifact_records_cold(owner_hash, artifact_id, collection, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_artifact_records_cold_owner_artifact
  ON d1_artifact_records_cold(owner_hash, artifact_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_artifact_records_cold_owner_collection
  ON d1_artifact_records_cold(owner_hash, collection, updated_at DESC);

CREATE TABLE IF NOT EXISTS d1_artifact_public_submissions (
  owner_hash TEXT NOT NULL,
  id TEXT NOT NULL,
  publication_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL DEFAULT '',
  collection TEXT NOT NULL DEFAULT '',
  record_id TEXT NOT NULL DEFAULT '',
  receipt_id TEXT,
  data_json TEXT NOT NULL DEFAULT '{}',
  sort_key TEXT,
  status TEXT NOT NULL DEFAULT 'received',
  client_ip_hash TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, id)
);

CREATE INDEX IF NOT EXISTS idx_d1_artifact_public_submissions_owner_publication
  ON d1_artifact_public_submissions(owner_hash, publication_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_artifact_public_submissions_owner_publication_status
  ON d1_artifact_public_submissions(owner_hash, publication_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_artifact_public_submissions_owner_receipt
  ON d1_artifact_public_submissions(owner_hash, receipt_id);

CREATE TABLE IF NOT EXISTS d1_file_index (
  owner_hash TEXT NOT NULL,
  file_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  storage_kind TEXT NOT NULL DEFAULT 'r2',
  r2_key TEXT,
  session_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, file_id)
);

CREATE INDEX IF NOT EXISTS idx_d1_file_index_owner_session
  ON d1_file_index(owner_hash, session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_file_index_owner_created
  ON d1_file_index(owner_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_file_index_owner_mime
  ON d1_file_index(owner_hash, mime);

CREATE TABLE IF NOT EXISTS d1_watch_state (
  owner_hash TEXT NOT NULL,
  watch_id TEXT NOT NULL,
  routine_id TEXT,
  kind TEXT,
  target TEXT,
  last_hash TEXT,
  status TEXT,
  state_json TEXT NOT NULL DEFAULT '{}',
  last_checked_at INTEGER,
  changed_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, watch_id)
);

CREATE INDEX IF NOT EXISTS idx_d1_watch_state_owner_routine
  ON d1_watch_state(owner_hash, routine_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_watch_state_owner_updated
  ON d1_watch_state(owner_hash, updated_at DESC);

CREATE TABLE IF NOT EXISTS d1_workflow_dlq (
  owner_hash TEXT NOT NULL,
  id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  run_id TEXT,
  step_id TEXT,
  error TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (owner_hash, id)
);

CREATE INDEX IF NOT EXISTS idx_d1_workflow_dlq_owner_workflow
  ON d1_workflow_dlq(owner_hash, workflow_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_workflow_dlq_owner_status
  ON d1_workflow_dlq(owner_hash, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_d1_workflow_dlq_owner_run
  ON d1_workflow_dlq(owner_hash, run_id);
