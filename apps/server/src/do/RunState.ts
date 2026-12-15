import type { TaskId } from "@earendil-works/pi-durable";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DoSessions } from "../platform/DoSessions.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DoTasks } from "../platform/DoTasks.js";
import { encodeJson } from "../platform/Json.js";
import { OwnerAnswer, type OwnerAsk } from "../runtime/tools/index.js";
import type { VerifiedChannelHandoff } from "../types.js";
import { DoInstance, pi, type PiError } from "./DoInstance.js";
import { DoState } from "./DoState.js";
import { StreamHub } from "./StreamHub.js";

/** How close a send must follow an ask answer to count as the same gesture (picks plus a message), in ms. */
export const ANSWER_SEND_WINDOW_MS = 10_000;
/** How long an answered ask may sit with its run not resuming before the sweep treats the run as wedged and ends it. */
const ANSWER_WEDGE_MS = 60_000;

const FOUR_HOURS_MS = 4 * 3_600_000;
const TWENTY_FOUR_HOURS_MS = 24 * 3_600_000;

export interface PendingAskRecord {
  readonly taskId: TaskId;
  readonly ask: OwnerAsk;
  readonly createdAt: number;
  readonly reminded: boolean;
  readonly answered: boolean;
  readonly answeredAt: number | null;
}

type PendingAskRow = {
  readonly task_id: string;
  readonly ask: string;
  readonly created_at: number;
  readonly reminded: number;
  readonly answered: number;
  readonly answered_at: number | null;
};

function mapPendingAskRow(row: PendingAskRow): PendingAskRecord {
  return {
    taskId: JSON.parse(row.task_id) as TaskId,
    ask: JSON.parse(row.ask) as OwnerAsk,
    createdAt: Number(row.created_at),
    reminded: Number(row.reminded) === 1,
    answered: Number(row.answered) === 1,
    answeredAt: row.answered_at === null ? null : Number(row.answered_at),
  };
}

/** An answer came for a session that has no ask waiting. */
export class NoPendingAsk extends Schema.TaggedError<NoPendingAsk>()("NoPendingAsk", {
  message: Schema.String,
}) {}

/** The alarms the run state arms: the hourly reminder and expiry sweep, and the wedge check after an answer. */
export interface AskScheduler {
  set(
    when: Date | string | number,
    callback: "sweepStuck" | "sweepAnswered",
    payload: Record<string, never>,
    options?: { idempotent?: boolean },
  ): Promise<unknown>;
}

/** What a session's runs are waiting on: the owner's open ask, and the current turn's query and visual context. */
export class RunState extends Context.Service<
  RunState,
  {
    readonly readRunContext: (
      sessionId: string,
    ) => Effect.Effect<{
      lastUserQuery: string;
      lastVisualContext: string;
      handoff: VerifiedChannelHandoff | null;
    }>;
    readonly writeRunContext: (
      sessionId: string,
      lastUserQuery: string,
      lastVisualContext?: string,
      handoff?: VerifiedChannelHandoff | null,
    ) => Effect.Effect<void>;
    readonly clearRunContext: (sessionId: string) => Effect.Effect<void>;
    readonly getPendingAsk: (sessionId: string) => Effect.Effect<PendingAskRecord | undefined>;
    readonly listPendingAsks: Effect.Effect<Map<string, PendingAskRecord>>;
    readonly trackAsk: (sessionId: string, taskId: TaskId, ask: OwnerAsk | null) => Effect.Effect<void>;
    readonly answerAsk: (sessionId: string, answer: string) => Effect.Effect<{ answered: boolean }, NoPendingAsk | PiError>;
    /** Wakes any session sleeping on an inline OAuth card for `serverId` or `serverName` when `/mcp/oauth/callback` completes. */
    readonly resumeOAuthWaiters: (serverId: string, answer: string, serverName?: string) => Effect.Effect<number>;
    /** Ends wedged answered runs, reminds the owner at four hours and expires an ask at a day; re-arms while asks wait. */
    readonly sweepStuck: Effect.Effect<void>;
  }
>()("@kiko/server/do/RunState") {}

export const layer = (scheduler: AskScheduler) =>
  Layer.effect(
    RunState,
    Effect.gen(function* () {
      const { sql } = yield* DoStorage;
      const { harness } = yield* DoInstance;
      const state = yield* DoState;
      const hub = yield* StreamHub;
      const sessions = yield* DoSessions;
      const tasks = yield* DoTasks;

      /**
       * The current turn's query and visual context, for tools that run inside it. Held in memory; only a turn with a
       * visual context is persisted (one row), so an ordinary warm turn writes no row here, and a turn that outlives an
       * eviction keeps the part the transcript cannot give back.
       */
      const runContext = new Map<
        string,
        {
          lastUserQuery: string;
          lastVisualContext: string;
          handoff: VerifiedChannelHandoff | null;
        }
      >();

      /** A step a sweep or an answer must survive: its failure (or defect) is logged and the rest goes on. */
      const logged = <A, E>(effect: Effect.Effect<A, E>, what: string) =>
        effect.pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logWarning(`${what} failed`, Cause.squash(cause)),
          ),
        );

      const arm = (when: number, callback: "sweepStuck" | "sweepAnswered", idempotent: boolean) =>
        pi(() => scheduler.set(when, callback, {}, { idempotent }));

      /**
       * Pending asks are only ever written through this service, so keep a lazily loaded per-instance index. The
       * one-row probe keeps an idle sweep/reconnect to a single indexed read; only an instance with at least one ask
       * loads the table, and a loaded index makes later lookups/sweeps free of SQLite scans.
       */
      let pendingAsks: Map<string, PendingAskRecord> | null = null;
      let oauthWaiters = 0;

      const isOAuthWait = (pending: PendingAskRecord | undefined): boolean =>
        pending !== undefined &&
        !pending.answered &&
        pending.ask.kind === "oauth" &&
        pending.ask.oauth !== null &&
        pending.ask.oauth !== undefined;

      const setPendingAsk = (sessionId: string, next: PendingAskRecord | undefined): void => {
        if (pendingAsks === null) return;
        const previous = pendingAsks.get(sessionId);
        if (isOAuthWait(previous)) oauthWaiters -= 1;
        if (next === undefined) pendingAsks.delete(sessionId);
        else pendingAsks.set(sessionId, next);
        if (isOAuthWait(next)) oauthWaiters += 1;
      };

      const loadPendingAsks = (): Map<string, PendingAskRecord> => {
        if (pendingAsks !== null) return pendingAsks;
        const map = new Map<string, PendingAskRecord>();
        const any = sql.exec<{ present: number }>("SELECT 1 AS present FROM pending_asks LIMIT 1").toArray().length > 0;
        if (any) {
          for (const row of sql.exec<PendingAskRow & { session_id: string }>(
            "SELECT session_id, task_id, ask, created_at, reminded, answered, answered_at FROM pending_asks",
          )) {
            const pending = mapPendingAskRow(row);
            map.set(row.session_id, pending);
            if (isOAuthWait(pending)) oauthWaiters += 1;
          }
        }
        pendingAsks = map;
        return map;
      };

      const getPendingAsk = Effect.fn("RunState.getPendingAsk")((sessionId: string) =>
        Effect.sync(() => {
          if (pendingAsks !== null) return pendingAsks.get(sessionId);
          const row = sql
            .exec<PendingAskRow>(
              "SELECT task_id, ask, created_at, reminded, answered, answered_at FROM pending_asks WHERE session_id = ?",
              sessionId,
            )
            .toArray()[0];
          return row ? mapPendingAskRow(row) : undefined;
        }),
      );

      const listPendingAsks = Effect.sync(() => new Map(loadPendingAsks())).pipe(
        Effect.withSpan("RunState.listPendingAsks"),
      );

      const trackAsk = Effect.fn("RunState.trackAsk")(function* (sessionId: string, taskId: TaskId, ask: OwnerAsk | null) {
        if (ask) {
          const createdAt = yield* Clock.currentTimeMillis;
          sql.exec(
            "INSERT OR REPLACE INTO pending_asks (session_id, task_id, ask, created_at, reminded, answered, answered_at) VALUES (?, ?, ?, ?, 0, 0, NULL)",
            sessionId,
            yield* encodeJson(taskId),
            yield* encodeJson(ask),
            createdAt,
          );
          setPendingAsk(sessionId, { taskId, ask, createdAt, reminded: false, answered: false, answeredAt: null });
          // Armed in the background, so tracking an ask stays synchronous for the tool that opened it.
          yield* tasks.fork(logged(arm(3600, "sweepStuck", true), `trackAsk sweepStuck schedule(${sessionId})`));
        } else {
          sql.exec("DELETE FROM pending_asks WHERE session_id = ?", sessionId);
          setPendingAsk(sessionId, undefined);
        }
        yield* hub.announce("session.needs", {
          sessionId,
          needs: ask?.question ?? null,
          needsKind: ask?.kind ?? null,
          ...(ask?.oauth ? { needsData: ask.oauth } : {}),
        });
      });

      const answerAsk = Effect.fn("RunState.answerAsk")(function* (sessionId: string, answer: string) {
        const pending = yield* getPendingAsk(sessionId);
        if (!pending) return yield* new NoPendingAsk({ message: "no_pending_ask" });
        yield* hub.ensureSessionWatch(sessionId);
        // Use harness.signal (not pi().signal) so PiHarness schedules the wake job before signaling.
        const result = yield* pi(() => harness.signal(pending.taskId, OwnerAnswer, "answer", { answer }));
        const answered = result === "delivered" || result === "duplicate";
        if (answered) {
          const answeredAt = yield* Clock.currentTimeMillis;
          const result = sql.exec(
            "UPDATE pending_asks SET answered = 1, answered_at = ? WHERE session_id = ?",
            answeredAt,
            sessionId,
          );
          if (result.rowsWritten > 0) {
            const current = pendingAsks?.get(sessionId) ?? pending;
            setPendingAsk(sessionId, { ...current, answered: true, answeredAt });
          }
          // Non-idempotent so a second answer retimes the wedge sweep instead of
          // deduplicating onto the earlier job's (now stale) fire time.
          yield* logged(arm(ANSWER_WEDGE_MS / 1000 + 5, "sweepAnswered", false), `answerAsk sweepAnswered schedule(${sessionId})`);
        }
        return { answered };
      });

      const resumeOAuthWaiters = Effect.fn("RunState.resumeOAuthWaiters")(function* (
        serverId: string,
        answer: string,
        serverName?: string,
      ) {
        if (!serverId && !serverName) return 0;
        const pending = loadPendingAsks();
        if (oauthWaiters === 0) return 0;
        let resumed = 0;
        for (const [sessionId, record] of Array.from(pending)) {
          if (!isOAuthWait(record)) continue;
          const oauth = record.ask.oauth;
          if (!oauth) continue;
          const matchesId = Boolean(serverId && (oauth.serverId === serverId || oauth.serverName === serverId));
          const matchesName = Boolean(serverName && oauth.serverName === serverName);
          if (!matchesId && !matchesName) continue;
          yield* logged(answerAsk(sessionId, answer), `resumeOAuthWaiters(${sessionId}, ${serverId})`);
          resumed += 1;
        }
        return resumed;
      });

      const sweepStuck = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const pending = loadPendingAsks();
        if (pending.size === 0) return;
        for (const [sessionId, record] of Array.from(pending)) {
          if (record.answered && now - (record.answeredAt ?? 0) >= ANSWER_WEDGE_MS) {
            yield* logged(sessions.endRun(sessionId), `sweepStuck endRun(${sessionId})`);
            const queued = yield* hub.queuedSends(sessionId).pipe(
              Effect.catch((failure) => Effect.as(Effect.logWarning(`sweepStuck queuedSends(${sessionId}) failed`, failure), [])),
            );
            if (queued.length > 0) yield* logged(pi(() => harness.session(sessionId).continue()), `sweepStuck continue(${sessionId})`);
            yield* logged(hub.announceQueue(sessionId), `sweepStuck announceQueue(${sessionId})`);
            continue;
          }
          const age = now - record.createdAt;
          if (age >= TWENTY_FOUR_HOURS_MS) {
            yield* logged(answerAsk(sessionId, "expired_no_response"), `sweepStuck expire answerAsk(${sessionId})`);
            yield* trackAsk(sessionId, record.taskId, null);
          } else if (age >= FOUR_HOURS_MS && !record.reminded) {
            const updated = sql.exec("UPDATE pending_asks SET reminded = 1 WHERE session_id = ?", sessionId);
            if (updated.rowsWritten > 0) setPendingAsk(sessionId, { ...record, reminded: true });
            yield* logged(
              sessions.notifyOwner("Waiting on your answer", record.ask.question.slice(0, 180), "normal", sessionId),
              `sweepStuck remind notifyOwner(${sessionId})`,
            );
          }
        }
        // Re-read the live index rather than SQLite: a wedge/expiry may have removed the last ask above.
        if ((pendingAsks?.size ?? pending.size) > 0) {
          // Non-idempotent: the currently-executing sweepStuck job still exists
          // while this runs, so an idempotent re-arm would deduplicate onto it
          // and the reminder/expiry chain would die after one hour.
          yield* arm(3600, "sweepStuck", false).pipe(
            Effect.catch((cause) => state.warn("sweepStuck:rearm", "failed to re-arm sweepStuck", cause)),
          );
        }
      }).pipe(Effect.withSpan("RunState.sweepStuck"));

      return RunState.of({
        readRunContext: Effect.fn("RunState.readRunContext")((sessionId: string) =>
          Effect.sync(() => {
            const held = runContext.get(sessionId);
            if (held) return held;
            const row = sql
              .exec<{ last_user_query: string; last_visual_context: string }>(
                "SELECT last_user_query, last_visual_context FROM tock_run_context WHERE session_id = ?",
                sessionId,
              )
              .toArray()[0];
            return row
              ? {
                  lastUserQuery: String(row.last_user_query ?? ""),
                  lastVisualContext: String(row.last_visual_context ?? ""),
                  handoff: null,
                }
              : { lastUserQuery: "", lastVisualContext: "", handoff: null };
          }),
        ),
        writeRunContext: Effect.fn("RunState.writeRunContext")(function* (
          sessionId: string,
          lastUserQuery: string,
          lastVisualContext = "",
          handoff: VerifiedChannelHandoff | null = null,
        ) {
          runContext.set(sessionId, { lastUserQuery, lastVisualContext, handoff });
          if (!lastVisualContext) {
            // Drops a visual context an earlier turn persisted; writes nothing when there is none.
            sql.exec("DELETE FROM tock_run_context WHERE session_id = ?", sessionId);
            return;
          }
          sql.exec(
            `INSERT INTO tock_run_context (session_id, last_user_query, last_visual_context, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(session_id) DO UPDATE SET
               last_user_query = excluded.last_user_query,
               last_visual_context = excluded.last_visual_context,
               updated_at = excluded.updated_at`,
            sessionId,
            lastUserQuery,
            lastVisualContext,
            yield* Clock.currentTimeMillis,
          );
        }),
        clearRunContext: Effect.fn("RunState.clearRunContext")((sessionId: string) =>
          Effect.sync(() => {
            runContext.delete(sessionId);
            sql.exec("DELETE FROM tock_run_context WHERE session_id = ?", sessionId);
          }),
        ),
        getPendingAsk,
        listPendingAsks,
        trackAsk,
        answerAsk,
        resumeOAuthWaiters,
        sweepStuck,
      });
    }),
  );
