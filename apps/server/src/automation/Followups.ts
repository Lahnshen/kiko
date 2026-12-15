import { ROOT_SESSION } from "agents/harness/pi";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DoStorage } from "../platform/DoStorage.js";
import { DoTasks } from "../platform/DoTasks.js";
import { Settings } from "../storage/Settings.js";
import {
  evaluateSchedule,
  resolveFollowupWhen,
  type FollowupWhenInput,
  type ScheduleInvalid,
} from "./schedule.js";

export interface FollowupRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly note: string;
  readonly runAt: number;
  readonly type: "scheduled" | "delayed";
}

const isFollowupPayload = Schema.is(Schema.Struct({ sessionId: Schema.String, note: Schema.String }));

const MAX_FOLLOWUPS_IN_LIST = 100;
const MAX_SETTLED_FOLLOWUPS = 100;
const MAX_RECONCILED_FOLLOWUPS = 1000;

const FOLLOWUPS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS tock_followups (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  note TEXT NOT NULL,
  run_at INTEGER NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  settled_at INTEGER
)`;

const FOLLOWUPS_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_followups_status_settled
  ON tock_followups(status, settled_at DESC)`;

const ensuredFollowupSql = new WeakSet<SqlStorage>();

/** Idempotent, once-per-SqlStorage probe/create (no sqlite_master scan on warm calls). */
function ensureFollowupSchema(sql: SqlStorage): void {
  if (ensuredFollowupSql.has(sql)) return;
  try {
    sql.exec(`SELECT 1 FROM tock_followups LIMIT 1`).toArray();
    ensuredFollowupSql.add(sql);
    return;
  } catch {
    // Fresh DO or database created before the followup ledger existed.
  }
  sql.exec(FOLLOWUPS_TABLE_SQL);
  sql.exec(FOLLOWUPS_INDEX_SQL);
  ensuredFollowupSql.add(sql);
}

/** Scheduler reports seconds; the in-memory test scheduler reports milliseconds. */
function taskTimeMs(time: number): number {
  return time > 1e12 ? time : time * 1000;
}

function boundedListLimit(limit: number): number {
  const value = Number.isFinite(limit) ? Math.floor(limit) : MAX_FOLLOWUPS_IN_LIST;
  return Math.max(1, Math.min(MAX_FOLLOWUPS_IN_LIST, value));
}

/** Keeps the newest `keep` settled rows, breaking equal timestamps by insertion order (`rowid`). */
function pruneSettledFollowups(sql: SqlStorage, keep: number): void {
  const cutoff = sql
    .exec<{ settled_key: number; rid: number }>(
      `SELECT COALESCE(settled_at, created_at) AS settled_key, rowid AS rid
       FROM tock_followups WHERE status <> 'scheduled'
       ORDER BY COALESCE(settled_at, created_at) DESC, rowid DESC LIMIT 1 OFFSET ?`,
      keep,
    )
    .toArray()[0];
  if (cutoff === undefined) return;
  sql.exec(
    `DELETE FROM tock_followups
     WHERE status <> 'scheduled'
       AND (COALESCE(settled_at, created_at) < ?
         OR (COALESCE(settled_at, created_at) = ? AND rowid <= ?))`,
    cutoff.settled_key,
    cutoff.settled_key,
    cutoff.rid,
  );
}

/** Durable reminders that wake a session later, armed as `runFollowup` alarms in the owner's timezone. */
export class Followups extends Context.Service<
  Followups,
  {
    readonly schedule: (
      when: FollowupWhenInput,
      note: string,
      sessionId?: string,
    ) => Effect.Effect<string, ScheduleInvalid>;
    readonly list: (sessionId?: string, limit?: number) => Effect.Effect<FollowupRecord[]>;
    readonly cancel: (scheduleId: string) => Effect.Effect<boolean>;
  }
>()("@kiko/server/automation/Followups") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const tasks = yield* DoTasks;
  const settings = yield* Settings;

  /**
   * Marks tracked followups whose scheduler job is gone as completed, then prunes settled history to
   * the newest 100. Returns the scheduler snapshot so `list` does not call `tasks.list()` twice.
   */
  const reconcile = Effect.fnUntraced(function* (now: number) {
    const scheduledTasks = yield* tasks.list();
    const active = new Set<string>();
    for (const task of scheduledTasks) {
      if (task.callback === "runFollowup" && isFollowupPayload(task.payload)) active.add(task.id);
    }
    const tracked = sql
      .exec<{ id: string }>(
        `SELECT id FROM tock_followups WHERE status = 'scheduled'
         ORDER BY run_at ASC, rowid ASC LIMIT ?`,
        MAX_RECONCILED_FOLLOWUPS,
      )
      .toArray();
    let settled = false;
    for (const row of tracked) {
      if (active.has(String(row.id))) continue;
      sql.exec(
        `UPDATE tock_followups SET status = 'completed', settled_at = ? WHERE id = ? AND status = 'scheduled'`,
        now,
        row.id,
      );
      settled = true;
    }
    if (settled) pruneSettledFollowups(sql, MAX_SETTLED_FOLLOWUPS);
    return scheduledTasks;
  });

  const schedule = Effect.fn("Followups.schedule")(function* (
    when: FollowupWhenInput,
    note: string,
    sessionId: string = ROOT_SESSION,
  ) {
    ensureFollowupSchema(sql);
    const { timezone } = yield* settings.get();
    const now = DateTime.toDateUtc(yield* DateTime.now);
    const nowMs = now.getTime();
    const resolved = yield* evaluateSchedule(() => resolveFollowupWhen(when, timezone, now));
    yield* reconcile(nowMs);
    const job = yield* tasks.schedule(resolved, "runFollowup", { sessionId, note });
    const runAt = typeof resolved === "number" ? nowMs + resolved * 1000 : resolved.getTime();
    const type: FollowupRecord["type"] = typeof resolved === "number" ? "delayed" : "scheduled";
    sql.exec(
      `INSERT INTO tock_followups (id, session_id, note, run_at, type, status, created_at, settled_at)
       VALUES (?, ?, ?, ?, ?, 'scheduled', ?, NULL)
       ON CONFLICT(id) DO UPDATE SET
         session_id = excluded.session_id,
         note = excluded.note,
         run_at = excluded.run_at,
         type = excluded.type,
         status = 'scheduled',
         settled_at = NULL`,
      job.id,
      sessionId,
      note,
      runAt,
      type,
      nowMs,
    );
    pruneSettledFollowups(sql, MAX_SETTLED_FOLLOWUPS);
    return job.id;
  });

  const list = Effect.fn("Followups.list")(function* (sessionId?: string, limit = MAX_FOLLOWUPS_IN_LIST) {
    ensureFollowupSchema(sql);
    const now = yield* Clock.currentTimeMillis;
    const scheduledTasks = yield* reconcile(now);
    const bounded = boundedListLimit(limit);
    const out: FollowupRecord[] = [];
    for (const task of scheduledTasks) {
      if (task.callback !== "runFollowup" || !isFollowupPayload(task.payload)) continue;
      if (sessionId && task.payload.sessionId !== sessionId) continue;
      out.push({
        id: task.id,
        sessionId: task.payload.sessionId,
        note: task.payload.note,
        runAt: taskTimeMs(task.time),
        type: task.type === "delayed" ? "delayed" : "scheduled",
      });
    }
    return out.sort((a, b) => a.runAt - b.runAt).slice(0, bounded);
  });

  const cancel = Effect.fn("Followups.cancel")(function* (scheduleId: string) {
    ensureFollowupSchema(sql);
    const existing = yield* tasks.get(scheduleId);
    if (existing?.callback !== "runFollowup") return false;
    const cancelled = yield* tasks.cancel(scheduleId);
    if (!cancelled) return false;
    const now = yield* Clock.currentTimeMillis;
    const payload = isFollowupPayload(existing.payload) ? existing.payload : null;
    if (payload) {
      sql.exec(
        `INSERT INTO tock_followups (id, session_id, note, run_at, type, status, created_at, settled_at)
         VALUES (?, ?, ?, ?, ?, 'cancelled', ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = 'cancelled', settled_at = excluded.settled_at`,
        scheduleId,
        payload.sessionId,
        payload.note,
        taskTimeMs(existing.time),
        existing.type === "delayed" ? "delayed" : "scheduled",
        now,
        now,
      );
    } else {
      sql.exec(
        `UPDATE tock_followups SET status = 'cancelled', settled_at = ? WHERE id = ?`,
        now,
        scheduleId,
      );
    }
    pruneSettledFollowups(sql, MAX_SETTLED_FOLLOWUPS);
    return true;
  });

  return Followups.of({ schedule, list, cancel });
});

export const layer = Layer.effect(Followups, make);
