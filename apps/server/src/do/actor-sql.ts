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
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS actor_log (
    seq INTEGER PRIMARY KEY,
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

/** Pending alarms with the same owner/name firing inside this window coalesce into one row. */
export const ALARM_COALESCE_WINDOW_MS = 5_000;
/** Adaptive alarm backoff forgets history once the owner has been quiet for this long. */
export const ALARM_QUIET_WINDOW_MS = 60_000;
/** Bursts of 1-3 alarms stay unthrottled; the 4th tight-loop event starts backoff. */
export const ADAPTIVE_ALARM_EVENT_THRESHOLD = 4;
export const ADAPTIVE_ALARM_BACKOFF_SECONDS = [5, 15, 60] as const;

/**
 * In-memory rolling-window alarm tracker shared by package alarms and virtual actors.
 * Keeps normal bursts at their requested delay and only floors runaway loops, forgetting
 * history automatically once the owner has been quiet for 60 seconds.
 */
export class AdaptiveAlarmPolicy {
  private readonly recent = new Map<string, number[]>();
  readonly coalesceWindowMs: number;
  private readonly quietWindowMs: number;
  private readonly eventThreshold: number;
  private readonly backoffSeconds: readonly number[];

  constructor(options: {
    readonly coalesceWindowMs?: number;
    readonly quietWindowMs?: number;
    readonly eventThreshold?: number;
    readonly backoffSeconds?: readonly number[];
  } = {}) {
    this.coalesceWindowMs = options.coalesceWindowMs ?? ALARM_COALESCE_WINDOW_MS;
    this.quietWindowMs = options.quietWindowMs ?? ALARM_QUIET_WINDOW_MS;
    this.eventThreshold = options.eventThreshold ?? ADAPTIVE_ALARM_EVENT_THRESHOLD;
    this.backoffSeconds = options.backoffSeconds ?? ADAPTIVE_ALARM_BACKOFF_SECONDS;
  }

  private floorForCount(count: number): number {
    if (count < this.eventThreshold) return 0;
    const step = Math.min(count - this.eventThreshold, this.backoffSeconds.length - 1);
    return this.backoffSeconds[step] ?? 0;
  }

  private prune(key: string, now: number): number[] {
    const existing = this.recent.get(key);
    if (!existing) return [];
    const cutoff = now - this.quietWindowMs;
    const fresh = existing.filter((timestamp) => timestamp > cutoff);
    if (fresh.length === 0) {
      this.recent.delete(key);
      return [];
    }
    if (fresh.length !== existing.length) this.recent.set(key, fresh);
    return fresh;
  }

  /** Records an alarm event and returns the adaptive minimum delay in seconds (0 when not throttled). */
  record(key: string, now: number = Date.now()): number {
    const fresh = this.prune(key, now);
    fresh.push(now);
    this.recent.set(key, fresh);
    return this.floorForCount(fresh.length);
  }

  /** Returns the current adaptive minimum delay without recording another event. */
  currentFloor(key: string, now: number = Date.now()): number {
    return this.floorForCount(this.prune(key, now).length);
  }

  reset(key?: string): void {
    if (key === undefined) this.recent.clear();
    else this.recent.delete(key);
  }
}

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
