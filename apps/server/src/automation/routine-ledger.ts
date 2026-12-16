import {
  ROUTINE_OVERLAP_TIMEOUT_MS,
  type RoutineRunOutcome,
  type RoutineRunRecord,
  type RoutineRunStats,
  type RoutineRunStatus,
} from "./routine-records.js";

/** SQL over `tock_routine_runs`, the ledger of routine runs. Every read first expires runs stuck in `running`. */

export const MAX_RUNS_PER_ROUTINE = 100;
export const MAX_RUNS_TOTAL = 500;
const MAX_RUN_STATS_ROWS = MAX_RUNS_PER_ROUTINE;

const asRunStatus = (value: unknown): RoutineRunStatus | null =>
  value === "running" || value === "done" || value === "skipped" || value === "failed" ? value : null;

const RUN_COLUMNS = "id, routine_id, status, started_at, ended_at, changed, woke_model, error, summary, session_id, operation_id";

function mapRunRow(r: Record<string, SqlStorageValue>): RoutineRunRecord {
  return {
    id: String(r.id),
    routineId: String(r.routine_id),
    status: asRunStatus(r.status) ?? "running",
    startedAt: Number(r.started_at),
    endedAt: r.ended_at === null ? null : Number(r.ended_at),
    changed: Number(r.changed) === 1,
    wokeModel: Number(r.woke_model) === 1,
    error: r.error === null ? null : String(r.error),
    summary: r.summary === null ? null : String(r.summary),
    sessionId: r.session_id ? String(r.session_id) : null,
    operationId: r.operation_id ? String(r.operation_id) : null,
  };
}

function expireStaleRuns(sql: SqlStorage, now: number): void {
  sql.exec(
    `UPDATE tock_routine_runs
     SET status = 'failed', ended_at = ?, error = COALESCE(error, 'stale_running_expired')
     WHERE status = 'running' AND started_at <= ?`,
    now,
    now - ROUTINE_OVERLAP_TIMEOUT_MS,
  );
}

/**
 * Keeps the newest `keep` rows matching `where`, using `(started_at, rowid)` so equal millisecond timestamps
 * still prune deterministically to the cap. The delete is skipped when the table is already within bounds.
 */
function pruneRuns(sql: SqlStorage, where: string | undefined, params: readonly SqlStorageValue[], keep: number): void {
  const whereClause = where ? `WHERE ${where}` : "";
  const cutoff = sql
    .exec<{ started_at: number; rid: number }>(
      `SELECT started_at, rowid AS rid FROM tock_routine_runs ${whereClause}
       ORDER BY started_at DESC, rowid DESC LIMIT 1 OFFSET ?`,
      ...params,
      keep - 1,
    )
    .toArray()[0];
  if (cutoff === undefined) return;
  const keepClause = where ? `(${where}) AND ` : "";
  sql.exec(
    `DELETE FROM tock_routine_runs WHERE ${keepClause}(started_at < ? OR (started_at = ? AND rowid < ?))`,
    ...params,
    cutoff.started_at,
    cutoff.started_at,
    cutoff.rid,
  );
}

export interface PlannedRunPrune {
  readonly rows: readonly RoutineRunRecord[];
  readonly deleteRows: () => void;
}

/**
 * Two-phase prune plan: reads the rows that would be evicted past `keep` and returns a delete closure that only
 * removes exactly those rows. Used when hot-to-cold D1 spillover is available; the unbound path keeps `pruneRuns`.
 */
export function planRunPrune(
  sql: SqlStorage,
  where: string | undefined,
  params: readonly SqlStorageValue[],
  keep: number,
): PlannedRunPrune {
  const whereClause = where ? `WHERE ${where}` : "";
  const cutoff = sql
    .exec<{ started_at: number; rid: number }>(
      `SELECT started_at, rowid AS rid FROM tock_routine_runs ${whereClause}
       ORDER BY started_at DESC, rowid DESC LIMIT 1 OFFSET ?`,
      ...params,
      keep - 1,
    )
    .toArray()[0];
  if (cutoff === undefined) return { rows: [], deleteRows: () => {} };
  const keepClause = where ? `(${where}) AND ` : "";
  const predicate = `${keepClause}(started_at < ? OR (started_at = ? AND rowid < ?))`;
  const rows = sql
    .exec(
      `SELECT ${RUN_COLUMNS} FROM tock_routine_runs WHERE ${predicate}
       ORDER BY started_at ASC, rowid ASC`,
      ...params,
      cutoff.started_at,
      cutoff.started_at,
      cutoff.rid,
    )
    .toArray()
    .map(mapRunRow);
  const deleteRows = () => {
    sql.exec(
      `DELETE FROM tock_routine_runs WHERE ${predicate}`,
      ...params,
      cutoff.started_at,
      cutoff.started_at,
      cutoff.rid,
    );
  };
  return { rows, deleteRows };
}

/**
 * Run count, last status and error, and whether a run is active (started after `activeAt` minus the overlap
 * timeout), per routine. Each routine is read through its `(routine_id, started_at DESC)` index, bounded to the
 * newest retained runs instead of scanning unbounded history.
 */
export function loadRunStats(
  sql: SqlStorage,
  now: number,
  activeAt: number,
  routineId?: string,
): Map<string, RoutineRunStats> {
  expireStaleRuns(sql, now);
  const cutoff = activeAt - ROUTINE_OVERLAP_TIMEOUT_MS;
  const routineIds =
    routineId !== undefined
      ? [routineId]
      : sql
          .exec<{ id: string }>("SELECT id FROM tock_routines")
          .toArray()
          .map((row) => String(row.id));
  const ids =
    routineIds.length > 0
      ? routineIds
      : sql
          .exec<{ routine_id: string }>("SELECT DISTINCT routine_id FROM tock_routine_runs")
          .toArray()
          .map((row) => String(row.routine_id));
  const out = new Map<string, RoutineRunStats>();
  for (const id of ids) {
    const rows = sql
      .exec<{ status: string; started_at: number; error: string | null }>(
        `SELECT status, started_at, error FROM tock_routine_runs
         WHERE routine_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?`,
        id,
        MAX_RUN_STATS_ROWS,
      )
      .toArray();
    if (rows.length === 0) continue;
    const last = rows[0]!;
    const hasActiveRun = rows.some((row) => row.status === "running" && Number(row.started_at) > cutoff);
    out.set(id, {
      runCount: rows.length,
      lastRunStatus: asRunStatus(last.status),
      lastRunError: last.error === null || last.error === undefined ? null : String(last.error),
      hasActiveRun,
    });
  }
  return out;
}

export function hasActiveRun(sql: SqlStorage, routineId: string, now: number): boolean {
  expireStaleRuns(sql, now);
  const row = sql
    .exec<{ id: string }>(
      `SELECT id FROM tock_routine_runs WHERE routine_id = ? AND status = 'running' AND started_at > ? LIMIT 1`,
      routineId,
      now - ROUTINE_OVERLAP_TIMEOUT_MS,
    )
    .toArray()[0];
  return Boolean(row);
}

export function getActiveRun(
  sql: SqlStorage,
  routineId: string,
  runId: string | undefined,
  now: number,
): RoutineRunRecord | null {
  expireStaleRuns(sql, now);
  const row = runId
    ? sql
        .exec(
          `SELECT ${RUN_COLUMNS} FROM tock_routine_runs WHERE routine_id = ? AND id = ? AND status = 'running' LIMIT 1`,
          routineId,
          runId,
        )
        .toArray()[0]
    : sql
        .exec(
          `SELECT ${RUN_COLUMNS} FROM tock_routine_runs WHERE routine_id = ? AND status = 'running' ORDER BY started_at DESC, rowid DESC LIMIT 1`,
          routineId,
        )
        .toArray()[0];
  return row ? mapRunRow(row) : null;
}

export function insertRun(sql: SqlStorage, id: string, routineId: string, now: number, prune: boolean): void {
  expireStaleRuns(sql, now);
  sql.exec(
    `INSERT INTO tock_routine_runs (id, routine_id, status, started_at, ended_at, changed, woke_model, error, summary)
     VALUES (?, ?, 'running', ?, NULL, 0, 0, NULL, NULL)`,
    id,
    routineId,
    now,
  );
  if (prune) {
    pruneRuns(sql, "routine_id = ?", [routineId], MAX_RUNS_PER_ROUTINE);
    pruneRuns(sql, undefined, [], MAX_RUNS_TOTAL);
  }
}

export function attachOperation(sql: SqlStorage, runId: string, sessionId: string, operationId: string): void {
  sql.exec(
    `UPDATE tock_routine_runs
     SET session_id = ?, operation_id = ?, changed = 1, woke_model = 1
     WHERE id = ? AND status = 'running'`,
    sessionId,
    operationId,
    runId,
  );
}

export function finishRun(sql: SqlStorage, runId: string, outcome: RoutineRunOutcome, now: number): void {
  sql.exec(
    `UPDATE tock_routine_runs
     SET status = ?, ended_at = ?, changed = ?, woke_model = ?, error = ?, summary = ?
     WHERE id = ? AND status = 'running'`,
    outcome.status,
    now,
    outcome.changed ? 1 : 0,
    outcome.wokeModel ? 1 : 0,
    outcome.error ? outcome.error.slice(0, 500) : null,
    outcome.summary ? outcome.summary.slice(0, 500) : null,
    runId,
  );
}

/**
 * Settles the running run a turn belongs to: by operation id when there is one (a miss settles nothing, so another
 * routine's run on the same session is never touched), else the session's latest running run.
 */
export function settleRun(
  sql: SqlStorage,
  operationId: string | null | undefined,
  sessionId: string,
  outcome: { status: "done" | "failed"; error?: string | null; summary?: string | null },
  now: number,
): RoutineRunRecord | null {
  expireStaleRuns(sql, now);
  const row = operationId
    ? sql
        .exec<{ id: string }>(
          `SELECT id FROM tock_routine_runs WHERE operation_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1`,
          operationId,
        )
        .toArray()[0]
    : sql
        .exec<{ id: string }>(
          `SELECT id FROM tock_routine_runs WHERE session_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1`,
          sessionId,
        )
        .toArray()[0];
  if (!row) return null;
  finishRun(
    sql,
    row.id,
    { status: outcome.status, changed: true, wokeModel: true, error: outcome.error ?? null, summary: outcome.summary ?? null },
    now,
  );
  const updated = sql.exec(`SELECT ${RUN_COLUMNS} FROM tock_routine_runs WHERE id = ?`, row.id).toArray()[0];
  return updated ? mapRunRow(updated) : null;
}

export function listRuns(sql: SqlStorage, routineId: string | undefined, limit: number, now: number): RoutineRunRecord[] {
  expireStaleRuns(sql, now);
  const bounded = Math.max(1, Math.trunc(limit));
  const rows = routineId
    ? sql
        .exec(`SELECT ${RUN_COLUMNS} FROM tock_routine_runs WHERE routine_id = ? ORDER BY started_at DESC LIMIT ?`, routineId, bounded)
        .toArray()
    : sql.exec(`SELECT ${RUN_COLUMNS} FROM tock_routine_runs ORDER BY started_at DESC LIMIT ?`, bounded).toArray();
  return rows.map(mapRunRow);
}

export function listRunningRuns(sql: SqlStorage, limit: number, now: number): RoutineRunRecord[] {
  expireStaleRuns(sql, now);
  const bounded = Math.max(1, Math.trunc(limit));
  const rows = sql
    .exec(
      `SELECT ${RUN_COLUMNS} FROM tock_routine_runs
       WHERE status = 'running'
       ORDER BY started_at DESC, rowid DESC LIMIT ?`,
      bounded,
    )
    .toArray();
  return rows.map(mapRunRow);
}
