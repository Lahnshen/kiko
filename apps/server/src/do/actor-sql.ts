import { tokenizeSqliteSql } from "../packages/SqlSandbox.js";

export const ACTOR_TABLE_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS actor_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    package_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    server_source TEXT NOT NULL,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS actor_kv (
    k TEXT PRIMARY KEY,
    v_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS actor_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    level TEXT NOT NULL DEFAULT 'info',
    message TEXT NOT NULL,
    data_json TEXT,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS actor_alarms (
    id TEXT PRIMARY KEY,
    due_at INTEGER NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_actor_alarms_due ON actor_alarms(due_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_actor_log_seq ON actor_log(seq DESC)`,
];

export const ensuredActorSql = new WeakSet<SqlStorage>();

export function ensureActorTablesOnce(sql: SqlStorage): void {
  // Warm path: once verified in this isolate, avoid all SQL/DDL probes.
  // destroyActor removes the entry from ensuredActorSql after storage.deleteAll().
  if (ensuredActorSql.has(sql)) return;

  // Cold wake path: probe the singleton meta table instead of running all DDL.
  // A successful probe means the schema already exists in durable storage.
  try {
    sql.exec("SELECT 1 FROM actor_meta LIMIT 1").toArray();
    ensuredActorSql.add(sql);
    return;
  } catch {
    // Table missing on a fresh DO, legacy schema, or after deleteAll().
  }

  for (const stmt of ACTOR_TABLE_STATEMENTS) {
    sql.exec(stmt);
  }
  ensuredActorSql.add(sql);
}

export const MAX_ACTOR_SQL_ROWS = 500;
export const MAX_ACTOR_LOG_ROWS = 500;
export const MAX_KV_LIST_LIMIT = 500;
export const MAX_LOG_RECENT_LIMIT = 200;
export const MAX_SANDBOX_LOGS = 100;
export const MAX_DUE_ALARMS_PER_TICK = 50;

const FORBIDDEN_ACTOR_SQL_KEYWORDS = new Set([
  "ATTACH", "DETACH", "PRAGMA", "VACUUM", "REINDEX", "LOAD_EXTENSION",
  "TEMP", "TEMPORARY", "SAVEPOINT", "RELEASE", "BEGIN", "COMMIT", "ROLLBACK", "TRIGGER",
]);

const PROTECTED_ACTOR_SQL_IDENT_RE =
  /^(?:actor_meta|actor_alarms|sqlite_[a-zA-Z0-9_]*|_cf_[a-zA-Z0-9_]*|cf_[a-zA-Z0-9_]*|pragma_[a-zA-Z0-9_]*)$/i;

export function validateActorSql(query: string): void {
  const allTokens = tokenizeSqliteSql(query);
  if (allTokens.length === 0) {
    throw new Error("actor_sql_empty_query");
  }
  const last = allTokens[allTokens.length - 1]!;
  const tokens = last.kind === "punct" && last.value === ";" ? allTokens.slice(0, -1) : allTokens;
  if (tokens.length === 0) {
    throw new Error("actor_sql_empty_query");
  }
  for (const tok of tokens) {
    if (tok.kind === "punct" && tok.value === ";") {
      throw new Error("actor_sql_multiple_statements_not_allowed");
    }
    if (tok.kind === "word" && FORBIDDEN_ACTOR_SQL_KEYWORDS.has(tok.upper)) {
      throw new Error(`actor_sql_forbidden_keyword:${tok.upper}`);
    }
    if ((tok.kind === "word" || tok.kind === "quoted_ident") && PROTECTED_ACTOR_SQL_IDENT_RE.test(tok.value)) {
      throw new Error(`actor_sql_protected_identifier:${tok.value.toLowerCase()}`);
    }
  }
}
