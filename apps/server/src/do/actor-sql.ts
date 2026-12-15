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
  if (ensuredActorSql.has(sql)) {
    try {
      sql.exec(`SELECT 1 FROM actor_meta LIMIT 1`).toArray();
      return;
    } catch {
      // Tables were wiped via storage.deleteAll().
    }
  }
  for (const stmt of ACTOR_TABLE_STATEMENTS) {
    sql.exec(stmt);
  }
  ensuredActorSql.add(sql);
}

export const MAX_ACTOR_SQL_ROWS = 500;
export const MAX_KV_LIST_LIMIT = 500;
export const MAX_LOG_RECENT_LIMIT = 200;
export const MAX_SANDBOX_LOGS = 100;
export const MAX_DUE_ALARMS_PER_TICK = 50;

const FORBIDDEN_ACTOR_SQL_KEYWORD_RE =
  /\b(?:ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|LOAD_EXTENSION|TEMP|TEMPORARY|SAVEPOINT|RELEASE|BEGIN|COMMIT|ROLLBACK|TRIGGER)\b/i;

const PROTECTED_ACTOR_SQL_IDENT_RE =
  /\b(?:actor_meta|actor_alarms|sqlite_[a-zA-Z0-9_]*|_cf_[a-zA-Z0-9_]*|cf_[a-zA-Z0-9_]*)\b/i;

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

export function validateActorSql(query: string): void {
  const stripped = stripSqlLiteralsAndComments(query).trim();
  if (!stripped) {
    throw new Error("actor_sql_empty_query");
  }
  const withoutTrailingSemi = stripped.replace(/;\s*$/, "");
  if (withoutTrailingSemi.includes(";")) {
    throw new Error("actor_sql_multiple_statements_not_allowed");
  }
  const forbiddenKw = FORBIDDEN_ACTOR_SQL_KEYWORD_RE.exec(withoutTrailingSemi);
  if (forbiddenKw) {
    throw new Error(`actor_sql_forbidden_keyword:${forbiddenKw[0].toUpperCase()}`);
  }
  const protectedIdent = PROTECTED_ACTOR_SQL_IDENT_RE.exec(withoutTrailingSemi);
  if (protectedIdent) {
    throw new Error(`actor_sql_protected_identifier:${protectedIdent[0].toLowerCase()}`);
  }
}

