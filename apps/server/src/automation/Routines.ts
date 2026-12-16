import { CLOCK_TIME_RE, newRoutineId, newRunId, type RoutineView } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { DoStorage } from "../platform/DoStorage.js";
import { DoTasks } from "../platform/DoTasks.js";
import { DoSessions } from "../platform/DoSessions.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { ArchiveD1, hashOwner } from "../storage/ArchiveD1.js";
import type { OwnerSettings, RoutineRecord } from "../types.js";
import { makeExecute } from "./routine-execute.js";
import * as Ledger from "./routine-ledger.js";
import {
  builtinRoutines,
  builtinUnchanged,
  deriveTriggerKind,
  EMPTY_RUN_STATS,
  HEARTBEAT_ROUTINE_ID,
  mapRoutineRow,
  MORNING_BRIEF_ROUTINE_ID,
  ROUTINE_COLUMNS,
  RoutineInvalid,
  type RoutineExecution,
  type RoutineInput,
  type RoutineRunOutcome,
  type RoutineRunRecord,
  type RoutineRunStats,
} from "./routine-records.js";
import {
  anchorRrule,
  DTSTART_LINE_RE,
  evaluateSchedule,
  nextCronOccurrence,
  nextLocalOccurrence,
  nextRrule,
  type ScheduleInvalid,
} from "./schedule.js";

type ScheduleError = RoutineInvalid | ScheduleInvalid;

export const ROUTINE_MAX_CONSECUTIVE_FAILURES = 5;
export const ROUTINE_BACKOFF_BASE_MS = 5 * 60_000;
export const ROUTINE_MAX_BACKOFF_MS = 24 * 60 * 60_000;
const AUTH_FAILURE_RE = /(?:unauthorized|forbidden|invalid[_ ]?api[_ ]?key|authentication[_ ]?error|permission[_ ]?error|invalid[_ ]?credentials|http[_ ]?401|http[_ ]?403|(?<!\d)(?:401|403)(?!\d))/i;
const ensuredBreakerSql = new WeakSet<SqlStorage>();
function ensureBreakerColumns(sql: SqlStorage): void {
  if (ensuredBreakerSql.has(sql)) return;
  const cols = new Set(sql.exec<{ name: string }>("PRAGMA table_info(tock_routines)").toArray().map((r) => String(r.name)));
  if (!cols.has("consecutive_failures")) sql.exec("ALTER TABLE tock_routines ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0");
  if (!cols.has("next_run_at")) sql.exec("ALTER TABLE tock_routines ADD COLUMN next_run_at INTEGER");
  ensuredBreakerSql.add(sql);
}

/** Scheduled and watch-driven routines: definitions, their alarms, the run ledger, and execution. */
export class Routines extends Context.Service<
  Routines,
  {
    readonly list: () => Effect.Effect<RoutineRecord[]>;
    readonly get: (id: string) => Effect.Effect<RoutineRecord | undefined>;
    readonly toView: (routine: RoutineRecord, timezone?: string, now?: Date) => Effect.Effect<RoutineView>;
    readonly listViews: (timezone?: string, now?: Date) => Effect.Effect<RoutineView[]>;
    readonly upsert: (input: RoutineInput, timezone?: string, now?: Date) => Effect.Effect<RoutineRecord, ScheduleError>;
    /** Re-arms every routine's alarm, disabling consumed one-shots (after a backup import). */
    readonly resyncAll: (timezone: string) => Effect.Effect<void, ScheduleError>;
    /** Arms the next occurrence of a daily, cron or RRULE routine; disables a finished RRULE or consumed one-shot. */
    readonly reschedule: (
      id: string,
      timezone: string,
      now?: Date,
    ) => Effect.Effect<RoutineRecord | undefined, ScheduleInvalid>;
    readonly syncBuiltins: (
      settings: OwnerSettings,
      forceRescheduleDaily?: boolean,
    ) => Effect.Effect<{ heartbeat: RoutineRecord; morningBrief: RoutineRecord }>;
    readonly delete: (id: string) => Effect.Effect<boolean>;
    readonly hasActiveRun: (routineId: string) => Effect.Effect<boolean>;
    readonly getActiveRun: (routineId: string, runId?: string) => Effect.Effect<RoutineRunRecord | null>;
    readonly startRun: (routineId: string) => Effect.Effect<string>;
    readonly attachOperation: (runId: string, sessionId: string, operationId: string) => Effect.Effect<void>;
    readonly settleByOperationOrSession: (
      operationId: string | null | undefined,
      sessionId: string,
      outcome: { status: "done" | "failed"; error?: string | null; summary?: string | null },
    ) => Effect.Effect<RoutineRunRecord | null>;
    readonly finishRun: (runId: string, outcome: RoutineRunOutcome) => Effect.Effect<void>;
    readonly listRuns: (routineId?: string, limit?: number) => Effect.Effect<RoutineRunRecord[]>;
    readonly listRunningRuns: (limit?: number) => Effect.Effect<RoutineRunRecord[]>;
    /** Runs a routine now: its watch or check, then a surface patch or a model wake. A failure is recorded, then retried once. */
    readonly execute: (
      routineId: string,
      isRetry?: boolean,
      opts?: { readonly manual?: boolean },
    ) => Effect.Effect<RoutineExecution>;
  }
>()("@kiko/server/automation/Routines") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const tasks = yield* DoTasks;
  const events = yield* DomainEvents;
  ensureBreakerColumns(sql);
  const readBreaker = (id: string) => {
    const row = sql.exec<{ consecutive_failures: number | null; next_run_at: number | null }>(`SELECT consecutive_failures, next_run_at FROM tock_routines WHERE id = ?`, id).toArray()[0];
    return { failures: Number(row?.consecutive_failures ?? 0), nextRunAt: row?.next_run_at == null ? null : Number(row.next_run_at) };
  };
  // Resolved lazily from the operation context: ArchiveD1 is an optional sibling layer, so it is not visible while
  // this layer is being constructed. Cached once resolved; unbound archives stay on the synchronous prune path.
  let spillArchive:
    | {
        readonly archive: ArchiveD1["Service"];
        readonly sessions: DoSessions["Service"];
      }
    | null
    | undefined;
  const resolveSpillArchive = Effect.gen(function* () {
    if (spillArchive !== undefined) return spillArchive;
    const archiveOpt = yield* Effect.serviceOption(ArchiveD1);
    const sessionsOpt = yield* Effect.serviceOption(DoSessions);
    if (Option.isNone(archiveOpt) || Option.isNone(sessionsOpt)) return (spillArchive = null);
    if (!(yield* archiveOpt.value.isAvailable())) return (spillArchive = null);
    return (spillArchive = { archive: archiveOpt.value, sessions: sessionsOpt.value });
  });
  /** The settings signature and records of the last completed builtin sync, per service instance. */
  let builtinSync: {
    readonly signature: string;
    readonly result: { readonly heartbeat: RoutineRecord; readonly morningBrief: RoutineRecord };
  } | null = null;
  const invalidateBuiltins = (id: string) => {
    if (id === HEARTBEAT_ROUTINE_ID || id === MORNING_BRIEF_ROUTINE_ID) builtinSync = null;
  };

  const read = (id: string): RoutineRecord | undefined => {
    const row = sql.exec(`SELECT ${ROUTINE_COLUMNS} FROM tock_routines WHERE id = ?`, id).toArray()[0];
    return row ? mapRoutineRow(row) : undefined;
  };
  const wallClock = Effect.map(DateTime.now, DateTime.toDateUtc);
  const changed = (action: "upsert" | "delete", id: string, channelId: string | null | undefined) =>
    events.changed("schedules", { action, id, ...(channelId ? { channelId } : {}) });

  const list = Effect.fn("Routines.list")(() =>
    Effect.sync(() =>
      sql.exec(`SELECT ${ROUTINE_COLUMNS} FROM tock_routines ORDER BY name ASC`).toArray().map(mapRoutineRow),
    ),
  );
  const get = Effect.fn("Routines.get")((id: string) => Effect.sync(() => read(id)));

  /** The scheduled job's own time when it has one (seconds or ms), else null. */
  const jobTime = Effect.fnUntraced(function* (jobId: string | null) {
    if (!jobId) return { found: false, time: null };
    const job = yield* tasks.get(jobId);
    if (job && Number.isFinite(job.time)) return { found: true, time: job.time > 1e12 ? job.time : job.time * 1000 };
    return { found: job !== undefined, time: null };
  });

  const occurrenceTime = (next: Effect.Effect<Date | null, ScheduleInvalid>) =>
    next.pipe(
      Effect.map((date) => date?.getTime() ?? null),
      Effect.catchTag("ScheduleInvalid", () => Effect.succeed(null)),
    );

  const computeNextRunAt = Effect.fnUntraced(
    function* (routine: RoutineRecord, timezone: string, now: Date) {
      if (!routine.enabled) return null;
      const breaker = readBreaker(routine.id);
      if (breaker.nextRunAt !== null && breaker.nextRunAt > now.getTime()) return breaker.nextRunAt;
      switch (routine.scheduleType) {
        case "daily":
          return yield* occurrenceTime(evaluateSchedule(() => nextLocalOccurrence(routine.schedule, timezone, now)));
        case "rrule":
          return yield* occurrenceTime(nextRrule(routine.schedule, timezone, now));
        case "cron":
          return yield* occurrenceTime(evaluateSchedule(() => nextCronOccurrence(routine.schedule, timezone, now)));
        case "interval": {
          const job = yield* jobTime(routine.schedulerJobId);
          if (job.time !== null) return job.time;
          const secs = Math.max(10, Number(routine.schedule));
          return Number.isFinite(secs) ? (routine.lastRunAt ?? routine.updatedAt) + secs * 1000 : null;
        }
        case "delayed": {
          const job = yield* jobTime(routine.schedulerJobId);
          if (job.time !== null) return job.time;
          if (routine.schedulerJobId && !job.found) return null;
          if (routine.lastRunAt !== null && routine.schedulerJobId === null) return null;
          const secs = Math.max(1, Number(routine.schedule));
          return Number.isFinite(secs) ? routine.updatedAt + secs * 1000 : null;
        }
      }
    },
  );

  /** A one-shot `delayed` routine that already ran or whose job already fired. */
  const isDelayedConsumed = Effect.fnUntraced(function* (routine: RoutineRecord) {
    if (routine.scheduleType !== "delayed") return false;
    if (routine.lastRunAt !== null && !routine.schedulerJobId) return true;
    if (!routine.schedulerJobId) return false;
    const job = yield* tasks.get(routine.schedulerJobId).pipe(Effect.catchCause(() => Effect.succeed(null)));
    return !job;
  });

  const disable = Effect.fnUntraced(function* (routine: RoutineRecord) {
    sql.exec(`UPDATE tock_routines SET enabled = 0, scheduler_job_id = NULL, updated_at = ? WHERE id = ?`, yield* Clock.currentTimeMillis, routine.id);
    invalidateBuiltins(routine.id);
    yield* changed("upsert", routine.id, routine.channelId);
  });

  const toView = Effect.fn("Routines.toView")(function* (
    routine: RoutineRecord,
    timezone = "UTC",
    now?: Date,
    preloaded?: RoutineRunStats,
  ) {
    const at = now ?? (yield* wallClock);
    const stats =
      preloaded ??
      Ledger.loadRunStats(sql, yield* Clock.currentTimeMillis, at.getTime(), routine.id).get(routine.id) ??
      EMPTY_RUN_STATS;
    return {
      ...routine,
      triggerKind: deriveTriggerKind(routine),
      nextRunAt: yield* computeNextRunAt(routine, timezone, at),
      ...stats,
    } satisfies RoutineView;
  });

  const listViews = Effect.fn("Routines.listViews")(function* (timezone = "UTC", now?: Date) {
    const items = yield* list();
    if (items.length === 0) return [];
    const at = now ?? (yield* wallClock);
    const stats = Ledger.loadRunStats(sql, yield* Clock.currentTimeMillis, at.getTime());
    return yield* Effect.forEach(items, (r) => toView(r, timezone, at, stats.get(r.id) ?? EMPTY_RUN_STATS));
  });

  /** Validates the schedule and arms its first job when enabled; RRULEs get a stored DTSTART anchor. */
  const armSchedule = Effect.fnUntraced(function* (input: RoutineInput, id: string, timezone: string, now: Date) {
    const trimmed = input.schedule.trim();
    const seconds = trimmed.length > 0 ? Number(trimmed) : Number.NaN;
    switch (input.scheduleType) {
      case "interval": {
        if (!Number.isFinite(seconds) || seconds <= 0) {
          return yield* new RoutineInvalid({ reason: "interval", schedule: input.schedule });
        }
        if (!input.enabled) return { schedule: trimmed, enabled: false, jobId: null };
        const job = yield* tasks.every(Math.max(10, seconds), "runRoutine", { routineId: id });
        return { schedule: trimmed, enabled: true, jobId: job.id };
      }
      case "delayed": {
        if (!Number.isFinite(seconds) || seconds <= 0) {
          return yield* new RoutineInvalid({ reason: "delayed", schedule: input.schedule });
        }
        if (!input.enabled) return { schedule: trimmed, enabled: false, jobId: null };
        const job = yield* tasks.schedule(Math.max(1, seconds), "runRoutine", { routineId: id });
        return { schedule: trimmed, enabled: true, jobId: job.id };
      }
      case "daily": {
        if (!CLOCK_TIME_RE.test(trimmed)) {
          return yield* new RoutineInvalid({ reason: "daily", schedule: input.schedule });
        }
        const when = yield* evaluateSchedule(() => nextLocalOccurrence(trimmed, timezone, now));
        if (!input.enabled) return { schedule: trimmed, enabled: false, jobId: null };
        const job = yield* tasks.schedule(when, "runRoutine", { routineId: id });
        return { schedule: trimmed, enabled: true, jobId: job.id };
      }
      case "rrule": {
        const when = yield* nextRrule(trimmed, timezone, now);
        // Every DTSTART-less RRULE is stored anchored, so later reschedules keep its phase.
        const schedule = anchorRrule(trimmed, when ?? now, timezone);
        if (!input.enabled || !when) return { schedule, enabled: false, jobId: null };
        const job = yield* tasks.schedule(when, "runRoutine", { routineId: id });
        return { schedule, enabled: true, jobId: job.id };
      }
      case "cron": {
        const when = yield* evaluateSchedule(() => nextCronOccurrence(trimmed, timezone, now));
        if (!Number.isFinite(when.getTime())) {
          return yield* new RoutineInvalid({ reason: "cron", schedule: input.schedule });
        }
        if (!input.enabled) return { schedule: trimmed, enabled: false, jobId: null };
        const job = yield* tasks.schedule(when, "runRoutine", { routineId: id });
        return { schedule: trimmed, enabled: true, jobId: job.id };
      }
    }
  });

  const upsert = Effect.fn("Routines.upsert")(function* (input: RoutineInput, timezone = "UTC", now?: Date) {
    const name = input.name.trim(), prompt = input.prompt.trim();
    if (!name) return yield* new RoutineInvalid({ reason: "name_required", schedule: input.schedule });
    if (!prompt) return yield* new RoutineInvalid({ reason: "prompt_required", schedule: input.schedule });
    const id = input.id || newRoutineId();
    const existing = read(id);
    const armed = yield* armSchedule(input, id, timezone, now ?? (yield* wallClock));
    if (existing?.schedulerJobId && existing.schedulerJobId !== armed.jobId) {
      yield* tasks.cancel(existing.schedulerJobId);
    }
    const description =
      input.description === undefined
        ? (existing?.description ?? null)
        : input.description === null
          ? null
          : input.description.trim() || null;
    const keep = <K extends keyof RoutineInput & keyof RoutineRecord>(key: K, fallback: RoutineRecord[K]) =>
      input[key] !== undefined ? input[key] : (existing?.[key] ?? fallback);
    const channelId = keep("channelId", null);
    invalidateBuiltins(id);
    sql.exec(
      `INSERT INTO tock_routines (${ROUTINE_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         trigger_kind = excluded.trigger_kind,
         schedule = excluded.schedule,
         schedule_type = excluded.schedule_type,
         prompt = excluded.prompt,
         check_script = excluded.check_script,
         quiet_if_unchanged = excluded.quiet_if_unchanged,
         enabled = excluded.enabled,
         scheduler_job_id = excluded.scheduler_job_id,
         updated_at = excluded.updated_at,
         channel_id = excluded.channel_id,
         watch_kind = excluded.watch_kind,
         watch_target = excluded.watch_target,
         auto_delete_on_match = excluded.auto_delete_on_match,
         surface_id = excluded.surface_id`,
      id,
      name,
      description,
      keep("triggerKind", null),
      armed.schedule,
      input.scheduleType,
      prompt,
      input.checkScript ?? null,
      input.quietIfUnchanged ? 1 : 0,
      existing?.lastHash ?? null,
      armed.enabled ? 1 : 0,
      armed.jobId,
      existing?.lastRunAt ?? null,
      yield* Clock.currentTimeMillis,
      channelId,
      keep("watchKind", null),
      keep("watchTarget", null),
      keep("autoDeleteOnMatch", false) ? 1 : 0,
      keep("surfaceId", null),
    );
    yield* changed("upsert", id, channelId);
    return read(id)!;
  });

  const resyncAll = Effect.fn("Routines.resyncAll")(function* (timezone: string) {
    builtinSync = null;
    for (const routine of yield* list()) {
      if (!routine.enabled && !routine.schedulerJobId) continue;
      if (routine.enabled && (yield* isDelayedConsumed(routine))) {
        if (routine.schedulerJobId) yield* tasks.cancel(routine.schedulerJobId).pipe(Effect.ignoreCause);
        yield* disable(routine);
        continue;
      }
      yield* upsert(routine, timezone);
    }
  });

  const reschedule = Effect.fn("Routines.reschedule")(function* (id: string, timezone: string, now?: Date) {
    const routine = read(id);
    if (!routine || !routine.enabled) return routine;
    if (routine.scheduleType === "delayed") {
      if (!(yield* isDelayedConsumed(routine))) return routine;
      if (routine.schedulerJobId) yield* tasks.cancel(routine.schedulerJobId).pipe(Effect.ignoreCause);
      yield* disable(routine);
      return read(id);
    }
    if (routine.scheduleType === "interval") return routine;
    const at = now ?? (yield* wallClock);
    const next =
      routine.scheduleType === "rrule"
        ? yield* nextRrule(routine.schedule, timezone, at)
        : yield* evaluateSchedule(() =>
            routine.scheduleType === "daily"
              ? nextLocalOccurrence(routine.schedule, timezone, at)
              : nextCronOccurrence(routine.schedule, timezone, at),
          );
    if (!next) {
      if (routine.schedulerJobId) yield* tasks.cancel(routine.schedulerJobId);
      yield* disable(routine);
      return read(id);
    }
    const breaker = readBreaker(routine.id);
    const desired = breaker.nextRunAt !== null && breaker.nextRunAt > at.getTime() ? DateTime.toDateUtc(DateTime.makeUnsafe(Math.max(next.getTime(), breaker.nextRunAt))) : next;
    const job = yield* tasks.schedule(desired, "runRoutine", { routineId: routine.id });
    if (routine.schedulerJobId && routine.schedulerJobId !== job.id) yield* tasks.cancel(routine.schedulerJobId);
    const schedule =
      routine.scheduleType === "rrule" && !DTSTART_LINE_RE.test(routine.schedule)
        ? anchorRrule(routine.schedule, next, timezone)
        : routine.schedule;
    sql.exec(`UPDATE tock_routines SET scheduler_job_id = ?, schedule = ?, updated_at = ? WHERE id = ?`, job.id, schedule, yield* Clock.currentTimeMillis, id);
    invalidateBuiltins(id);
    yield* changed("upsert", id, routine.channelId);
    return read(id);
  });

  const syncBuiltins = Effect.fn("Routines.syncBuiltins")(function* (
    settings: OwnerSettings,
    forceRescheduleDaily = false,
  ) {
    const signature = `${settings.timezone}\n${settings.proactiveHeartbeat ? "1" : "0"}\n${settings.morningBriefTime ?? ""}`;
    if (!forceRescheduleDaily && builtinSync?.signature === signature) return builtinSync.result;
    const sync = Effect.fnUntraced(function* (input: RoutineInput) {
      const current = input.id ? read(input.id) : undefined;
      if (!forceRescheduleDaily && current && builtinUnchanged(current, input)) return current;
      return yield* Effect.orDie(upsert(input, settings.timezone));
    });
    const builtins = builtinRoutines(settings);
    const result = {
      heartbeat: yield* sync(builtins.heartbeat),
      morningBrief: yield* sync(builtins.morningBrief),
    };
    builtinSync = { signature, result };
    return result;
  });

  const remove = Effect.fn("Routines.delete")(function* (id: string) {
    const existing = read(id);
    if (!existing) return false;
    if (existing.schedulerJobId) yield* tasks.cancel(existing.schedulerJobId);
    sql.exec(`DELETE FROM tock_routines WHERE id = ?`, id);
    sql.exec(`DELETE FROM tock_routine_runs WHERE routine_id = ?`, id);
    invalidateBuiltins(id);
    yield* changed("delete", id, existing.channelId);
    return true;
  });

  /** Records a run's change hash; a `delayed` routine is one-shot, so running it disables it and clears its job. */
  const markRun = Effect.fnUntraced(function* (id: string, nextHash: string | null) {
    const existing = read(id);
    if (!existing) return;
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      existing.scheduleType === "delayed"
        ? `UPDATE tock_routines SET last_hash = ?, last_run_at = ?, updated_at = ?, enabled = 0, scheduler_job_id = NULL WHERE id = ?`
        : `UPDATE tock_routines SET last_hash = ?, last_run_at = ?, updated_at = ? WHERE id = ?`,
      nextHash, now, now, id,
    );
    invalidateBuiltins(id);
    yield* changed("upsert", id, existing.channelId);
  });

  const swipeIgnore = <A, E>(fx: Effect.Effect<A, E>) => fx.pipe(Effect.catchCause(() => Effect.succeed(null)));
  const recordBreakerOutcome = Effect.fnUntraced(function* (runId: string, outcome: RoutineRunOutcome, now: number) {
    const run = sql.exec<{ routine_id: string }>(`SELECT routine_id FROM tock_routine_runs WHERE id = ?`, runId).toArray()[0];
    if (!run) return;
    const routineId = String(run.routine_id), routine = read(routineId), prev = readBreaker(routineId);
    if (outcome.status !== "failed") {
      if (prev.failures === 0 && prev.nextRunAt === null) return;
      sql.exec(`UPDATE tock_routines SET consecutive_failures = 0, next_run_at = NULL, updated_at = ? WHERE id = ?`, now, routineId);
      if (prev.nextRunAt !== null && routine?.enabled && routine.scheduleType === "interval") {
        if (routine.schedulerJobId) yield* swipeIgnore(tasks.cancel(routine.schedulerJobId));
        const secs = Number(routine.schedule);
        const job = yield* swipeIgnore(tasks.every(Number.isFinite(secs) ? Math.max(10, secs) : 3600, "runRoutine", { routineId }));
        if (job) sql.exec(`UPDATE tock_routines SET scheduler_job_id = ? WHERE id = ?`, job.id, routineId);
      }
      invalidateBuiltins(routineId);
      if (routine) yield* changed("upsert", routineId, routine.channelId);
      return;
    }
    const failures = prev.failures + 1;
    const shouldBackoff = failures >= ROUTINE_MAX_CONSECUTIVE_FAILURES || AUTH_FAILURE_RE.test(outcome.error ?? "");
    if (!shouldBackoff) {
      sql.exec(`UPDATE tock_routines SET consecutive_failures = ?, updated_at = ? WHERE id = ?`, failures, now, routineId);
      invalidateBuiltins(routineId);
      return;
    }
    const delay = Math.min(ROUTINE_MAX_BACKOFF_MS, ROUTINE_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1)), nextRunAt = now + delay;
    sql.exec(`UPDATE tock_routines SET consecutive_failures = ?, next_run_at = ?, updated_at = ? WHERE id = ?`, failures, nextRunAt, now, routineId);
    if (routine?.enabled) {
      if (routine.schedulerJobId) yield* swipeIgnore(tasks.cancel(routine.schedulerJobId));
      const job = yield* swipeIgnore(tasks.schedule(nextRunAt, "runRoutine", { routineId }));
      if (job) sql.exec(`UPDATE tock_routines SET scheduler_job_id = ? WHERE id = ?`, job.id, routineId);
    }
    invalidateBuiltins(routineId);
    if (routine) yield* changed("upsert", routineId, routine.channelId);
  });

  const hasActiveRun = Effect.fn("Routines.hasActiveRun")(function* (routineId: string) {
    return Ledger.hasActiveRun(sql, routineId, yield* Clock.currentTimeMillis);
  });
  const getActiveRun = Effect.fn("Routines.getActiveRun")(function* (routineId: string, runId?: string) {
    return Ledger.getActiveRun(sql, routineId, runId, yield* Clock.currentTimeMillis);
  });
  const SPILL_BATCH_SIZE = 75;
  let spillHadSuccess = false;
  /** One archive attempt; resolves false instead of failing so the caller decides which rows are safe to delete. */
  const tryArchiveRuns = Effect.fnUntraced(function* (
    spill: { readonly archive: ArchiveD1["Service"]; readonly sessions: DoSessions["Service"] },
    rows: readonly RoutineRunRecord[],
  ) {
    const owner = yield* spill.sessions.owner.pipe(Effect.catchCause(() => Effect.succeed("")));
    if (!owner) return false;
    const ownerHash = yield* Effect.promise(() => hashOwner(owner));
    yield* spill.archive.archiveRoutineRuns(ownerHash, rows);
    return true;
  });
  const archiveRunBatch = Effect.fnUntraced(function* (
    spill: { readonly archive: ArchiveD1["Service"]; readonly sessions: DoSessions["Service"] },
    rows: readonly RoutineRunRecord[],
  ) {
    const attempt = (batch: readonly RoutineRunRecord[]) =>
      tryArchiveRuns(spill, batch).pipe(Effect.catchCause(() => Effect.succeed(false)));
    if (yield* attempt(rows)) return true;
    return yield* attempt(rows);
  });
  const deleteRunIds = (ids: readonly string[]) => {
    if (ids.length === 0) return;
    sql.exec(
      `DELETE FROM tock_routine_runs WHERE id IN (${ids.map(() => "?").join(", ")})`,
      ...ids,
    );
  };
  const applyRunPrune = Effect.fn("Routines.applyRunPrune")(function* (
    spill: { readonly archive: ArchiveD1["Service"]; readonly sessions: DoSessions["Service"] },
    where: string | undefined,
    params: readonly SqlStorageValue[],
    keep: number,
  ) {
    const plan = Ledger.planRunPrune(sql, where, params, keep);
    if (plan.rows.length === 0) return;
    let archivedBatches = 0;
    for (let offset = 0; offset < plan.rows.length; offset += SPILL_BATCH_SIZE) {
      const chunk = plan.rows.slice(offset, offset + SPILL_BATCH_SIZE);
      if (!(yield* archiveRunBatch(spill, chunk))) continue;
      archivedBatches += 1;
      spillHadSuccess = true;
      deleteRunIds(chunk.map((row) => row.id));
    }
    // Complete archive outage (no prior success) still caps the hot ledger; partial success keeps failed rows
    // hot until a retry instead of dropping unarchived history.
    if (archivedBatches === 0 && !spillHadSuccess) plan.deleteRows();
  });

  const startRun = Effect.fn("Routines.startRun")(function* (routineId: string) {
    const id = newRunId();
    const now = yield* Clock.currentTimeMillis;
    const spill = yield* resolveSpillArchive;
    if (!spill) {
      // Prune on every insert so the cap holds across DO hibernations, where any in-memory counter resets.
      Ledger.insertRun(sql, id, routineId, now, true);
      return id;
    }
    // Two-phase spillover: insert, archive the rows about to be evicted, then delete exactly those rows.
    Ledger.insertRun(sql, id, routineId, now, false);
    yield* applyRunPrune(spill, "routine_id = ?", [routineId], Ledger.MAX_RUNS_PER_ROUTINE);
    yield* applyRunPrune(spill, undefined, [], Ledger.MAX_RUNS_TOTAL);
    return id;
  });
  const attachOperation = Effect.fn("Routines.attachOperation")(
    (runId: string, sessionId: string, operationId: string) =>
      Effect.sync(() => Ledger.attachOperation(sql, runId, sessionId, operationId)),
  );
  const settleByOperationOrSession = Effect.fn("Routines.settleByOperationOrSession")(function* (
    operationId: string | null | undefined,
    sessionId: string,
    outcome: { status: "done" | "failed"; error?: string | null; summary?: string | null },
  ) {
    const now = yield* Clock.currentTimeMillis;
    const record = Ledger.settleRun(sql, operationId, sessionId, outcome, now);
    if (record) yield* recordBreakerOutcome(record.id, { status: outcome.status, changed: true, wokeModel: true, error: outcome.error ?? null, summary: outcome.summary ?? null }, now);
    return record;
  });
  const finishRun = Effect.fn("Routines.finishRun")(function* (runId: string, outcome: RoutineRunOutcome) {
    const now = yield* Clock.currentTimeMillis;
    Ledger.finishRun(sql, runId, outcome, now);
    yield* recordBreakerOutcome(runId, outcome, now);
  });
  const listRuns = Effect.fn("Routines.listRuns")(function* (routineId?: string, limit = 25) {
    return Ledger.listRuns(sql, routineId, limit, yield* Clock.currentTimeMillis);
  });
  const listRunningRuns = Effect.fn("Routines.listRunningRuns")(function* (limit = 50) {
    return Ledger.listRunningRuns(sql, limit, yield* Clock.currentTimeMillis);
  });

  const runExecute = yield* makeExecute({ read, reschedule, remove, markRun, hasActiveRun, startRun, finishRun, attachOperation });
  const execute = Effect.fn("Routines.execute")(function* (routineId: string, isRetry = false, opts?: { readonly manual?: boolean }) {
    const now = yield* Clock.currentTimeMillis, routine = read(routineId), breaker = routine ? readBreaker(routineId) : null;
    if (!opts?.manual && routine?.enabled && breaker?.nextRunAt != null && breaker.nextRunAt > now) {
      return { ran: false, skippedUnchanged: false, wokeModel: false } satisfies RoutineExecution;
    }
    const result = yield* runExecute(routineId, isRetry, opts);
    const after = readBreaker(routineId);
    if (after.nextRunAt !== null && after.nextRunAt > now) {
      const jobs = yield* swipeIgnore(tasks.list());
      for (const job of jobs ?? []) if (job.callback === "retryRoutine" && (job.payload as { routineId?: string } | undefined)?.routineId === routineId) yield* swipeIgnore(tasks.cancel(job.id));
    }
    return result;
  });

  return Routines.of({
    list,
    get,
    toView,
    listViews,
    upsert,
    resyncAll,
    reschedule,
    syncBuiltins,
    delete: remove,
    hasActiveRun,
    getActiveRun,
    startRun,
    attachOperation,
    settleByOperationOrSession,
    finishRun,
    listRuns,
    listRunningRuns,
    execute,
  });
});

export const layer = Layer.effect(Routines, make);
