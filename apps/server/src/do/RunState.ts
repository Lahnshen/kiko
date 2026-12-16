import type { TaskId } from "@earendil-works/pi-durable";
import type { PendingAskItem } from "@kiko/protocol";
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
  readonly askId: string;
  readonly taskId: TaskId;
  readonly ask: OwnerAsk;
  readonly createdAt: number;
  readonly reminded: boolean;
  readonly answered: boolean;
  readonly answeredAt: number | null;
}

export interface AnswerAskTarget {
  readonly askId?: string;
  readonly askIds?: readonly string[];
  readonly all?: boolean;
}

type PendingAskRow = {
  readonly ask_id: string;
  readonly task_id: string;
  readonly ask: string;
  readonly created_at: number;
  readonly reminded: number;
  readonly answered: number;
  readonly answered_at: number | null;
};

function mapPendingAskRow(row: PendingAskRow): PendingAskRecord {
  return {
    askId: row.ask_id,
    taskId: JSON.parse(row.task_id) as TaskId,
    ask: JSON.parse(row.ask) as OwnerAsk,
    createdAt: Number(row.created_at),
    reminded: Number(row.reminded) === 1,
    answered: Number(row.answered) === 1,
    answeredAt: row.answered_at === null ? null : Number(row.answered_at),
  };
}

export function toPendingAskItem(record: PendingAskRecord): PendingAskItem {
  return {
    askId: record.askId,
    ...(record.ask.callId ? { callId: record.ask.callId } : {}),
    kind: record.ask.kind,
    question: record.ask.question,
    ...(record.ask.summary ? { summary: record.ask.summary } : {}),
    options: record.ask.options,
    ...(record.ask.questions?.length ? { questions: record.ask.questions } : {}),
    ...(record.ask.oauth ? { oauth: record.ask.oauth } : {}),
    ...(record.ask.method ? { method: record.ask.method } : {}),
    ...(record.ask.groupKey ? { groupKey: record.ask.groupKey } : {}),
    ...(record.ask.targetLabel ? { targetLabel: record.ask.targetLabel } : {}),
    createdAt: record.createdAt,
    answered: record.answered,
  };
}

function summarizePendingAsks(unanswered: readonly PendingAskRecord[]): {
  readonly needs: string | null;
  readonly needsKind: OwnerAsk["kind"] | null;
  readonly needsCount: number;
  readonly needsData?: OwnerAsk["oauth"];
} {
  if (unanswered.length === 0) {
    return { needs: null, needsKind: null, needsCount: 0 };
  }
  const first = unanswered[0]!;
  const oauth = unanswered.find((r) => r.ask.kind === "oauth" && r.ask.oauth)?.ask.oauth;
  const allApprovals = unanswered.every((r) => r.ask.kind === "approval");
  const needs =
    unanswered.length === 1
      ? first.ask.question
      : allApprovals
        ? `${unanswered.length} actions need approval`
        : `${unanswered.length} items waiting on you`;
  return {
    needs,
    needsKind: first.ask.kind,
    needsCount: unanswered.length,
    ...(oauth ? { needsData: oauth } : {}),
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

/** What a session's runs are waiting on: the owner's open asks, and the current turn's query, visual context, and handoff metadata. */
export class RunState extends Context.Service<
  RunState,
  {
    readonly readRunContext: (sessionId: string) => Effect.Effect<{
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
    readonly getPendingAsks: (sessionId: string) => Effect.Effect<readonly PendingAskRecord[]>;
    readonly listPendingAsks: Effect.Effect<Map<string, PendingAskRecord>>;
    readonly listAllPendingAsks: Effect.Effect<Map<string, readonly PendingAskRecord[]>>;
    readonly trackAsk: (sessionId: string, taskId: TaskId, ask: OwnerAsk | null) => Effect.Effect<void>;
    readonly clearSessionAsks: (sessionId: string) => Effect.Effect<void>;
    readonly answerAsk: (
      sessionId: string,
      answer: string,
      target?: AnswerAskTarget,
    ) => Effect.Effect<{ answered: boolean; count?: number }, NoPendingAsk | PiError>;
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

      const runContext = new Map<
        string,
        { lastUserQuery: string; lastVisualContext: string; handoff: VerifiedChannelHandoff | null }
      >();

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
       * Lazily loaded index of all pending asks, grouped by `sessionId -> Map<askId, PendingAskRecord>`.
       * Supports multiple concurrent asks (e.g., parallel destructive `backend_call`s) without overwriting siblings.
       */
      let pendingAsks: Map<string, Map<string, PendingAskRecord>> | null = null;
      let oauthWaiters = 0;

      const isOAuthWait = (pending: PendingAskRecord | undefined): boolean =>
        pending !== undefined &&
        !pending.answered &&
        pending.ask.kind === "oauth" &&
        pending.ask.oauth !== null &&
        pending.ask.oauth !== undefined;

      const setPendingAsk = (sessionId: string, askId: string, next: PendingAskRecord | undefined): void => {
        if (pendingAsks === null) return;
        const bucket = pendingAsks.get(sessionId);
        const previous = bucket?.get(askId);
        if (isOAuthWait(previous)) oauthWaiters -= 1;
        if (next === undefined) {
          bucket?.delete(askId);
          if (bucket && bucket.size === 0) pendingAsks.delete(sessionId);
        } else {
          const targetBucket = bucket ?? new Map<string, PendingAskRecord>();
          targetBucket.set(askId, next);
          if (!bucket) pendingAsks.set(sessionId, targetBucket);
          if (isOAuthWait(next)) oauthWaiters += 1;
        }
      };

      const clearCachedSession = (sessionId: string): void => {
        if (pendingAsks === null) return;
        const bucket = pendingAsks.get(sessionId);
        if (!bucket) return;
        for (const rec of bucket.values()) {
          if (isOAuthWait(rec)) oauthWaiters -= 1;
        }
        pendingAsks.delete(sessionId);
      };

      const loadPendingAsks = (): Map<string, Map<string, PendingAskRecord>> => {
        if (pendingAsks !== null) return pendingAsks;
        const map = new Map<string, Map<string, PendingAskRecord>>();
        const any = sql.exec<{ present: number }>("SELECT 1 AS present FROM pending_asks LIMIT 1").toArray().length > 0;
        if (any) {
          for (const row of sql.exec<PendingAskRow & { session_id: string }>(
            "SELECT session_id, ask_id, task_id, ask, created_at, reminded, answered, answered_at FROM pending_asks ORDER BY created_at ASC",
          )) {
            const pending = mapPendingAskRow(row);
            let bucket = map.get(row.session_id);
            if (!bucket) {
              bucket = new Map();
              map.set(row.session_id, bucket);
            }
            bucket.set(pending.askId, pending);
            if (isOAuthWait(pending)) oauthWaiters += 1;
          }
        }
        pendingAsks = map;
        return map;
      };

      const sortRecords = (records: Iterable<PendingAskRecord>): PendingAskRecord[] =>
        Array.from(records).sort((a, b) => a.createdAt - b.createdAt || a.askId.localeCompare(b.askId));

      const readSessionRecords = (sessionId: string): PendingAskRecord[] => {
        if (pendingAsks !== null) {
          const bucket = pendingAsks.get(sessionId);
          return bucket ? sortRecords(bucket.values()) : [];
        }
        return sql
          .exec<PendingAskRow>(
            "SELECT ask_id, task_id, ask, created_at, reminded, answered, answered_at FROM pending_asks WHERE session_id = ? ORDER BY created_at ASC",
            sessionId,
          )
          .toArray()
          .map(mapPendingAskRow);
      };

      const announceSessionNeeds = (sessionId: string, records: readonly PendingAskRecord[]) => {
        const unanswered = records.filter((r) => !r.answered);
        const summary = summarizePendingAsks(unanswered);
        return hub.announce("session.needs", {
          sessionId,
          needs: summary.needs,
          needsKind: summary.needsKind,
          ...(summary.needsCount > 1 ? { needsCount: summary.needsCount } : {}),
          ...(summary.needsData ? { needsData: summary.needsData } : {}),
          ...(unanswered.length > 0 ? { pendingAsks: unanswered.map(toPendingAskItem) } : {}),
        });
      };

      const getPendingAsks = Effect.fn("RunState.getPendingAsks")((sessionId: string) =>
        Effect.sync(() => readSessionRecords(sessionId)),
      );

      const getPendingAsk = Effect.fn("RunState.getPendingAsk")((sessionId: string) =>
        Effect.sync(() => {
          const records = readSessionRecords(sessionId);
          if (records.length === 0) return undefined;
          const unanswered = records.find((r) => !r.answered);
          if (unanswered) return unanswered;
          return records.reduce((latest, rec) => ((rec.answeredAt ?? 0) >= (latest.answeredAt ?? 0) ? rec : latest));
        }),
      );

      const listAllPendingAsks = Effect.sync(() => {
        const loaded = loadPendingAsks();
        const out = new Map<string, readonly PendingAskRecord[]>();
        for (const [sessionId, bucket] of loaded) {
          if (bucket.size > 0) out.set(sessionId, sortRecords(bucket.values()));
        }
        return out;
      }).pipe(Effect.withSpan("RunState.listAllPendingAsks"));

      const listPendingAsks = Effect.map(listAllPendingAsks, (all) => {
        const summary = new Map<string, PendingAskRecord>();
        for (const [sessionId, records] of all) {
          const unanswered = records.filter((r) => !r.answered);
          if (unanswered.length > 0) {
            const first = unanswered[0]!;
            const info = summarizePendingAsks(unanswered);
            summary.set(sessionId, {
              ...first,
              ask: {
                ...first.ask,
                question: info.needs ?? first.ask.question,
                ...(info.needsData ? { oauth: info.needsData } : {}),
              },
            });
          } else if (records.length > 0) {
            summary.set(sessionId, records[0]!);
          }
        }
        return summary;
      }).pipe(Effect.withSpan("RunState.listPendingAsks"));

      const trackAsk = Effect.fn("RunState.trackAsk")(function* (sessionId: string, taskId: TaskId, ask: OwnerAsk | null) {
        const askId = String(taskId);
        if (ask) {
          const createdAt = yield* Clock.currentTimeMillis;
          sql.exec(
            "INSERT OR REPLACE INTO pending_asks (session_id, ask_id, task_id, ask, created_at, reminded, answered, answered_at) VALUES (?, ?, ?, ?, ?, 0, 0, NULL)",
            sessionId,
            askId,
            yield* encodeJson(taskId),
            yield* encodeJson(ask),
            createdAt,
          );
          setPendingAsk(sessionId, askId, {
            askId,
            taskId,
            ask,
            createdAt,
            reminded: false,
            answered: false,
            answeredAt: null,
          });
          yield* tasks.fork(logged(arm(3600, "sweepStuck", true), `trackAsk sweepStuck schedule(${sessionId})`));
        } else {
          sql.exec("DELETE FROM pending_asks WHERE session_id = ? AND ask_id = ?", sessionId, askId);
          setPendingAsk(sessionId, askId, undefined);
        }
        const remaining = readSessionRecords(sessionId);
        yield* announceSessionNeeds(sessionId, remaining);
      });

      const clearSessionAsks = Effect.fn("RunState.clearSessionAsks")(function* (sessionId: string) {
        const existing = readSessionRecords(sessionId);
        if (existing.length === 0) return;
        sql.exec("DELETE FROM pending_asks WHERE session_id = ?", sessionId);
        clearCachedSession(sessionId);
        yield* announceSessionNeeds(sessionId, []);
      });

      const selectTargets = (
        unanswered: readonly PendingAskRecord[],
        answer: string,
        target?: AnswerAskTarget,
      ): readonly PendingAskRecord[] => {
        if (unanswered.length === 0) return [];
        if (target?.all) {
          const approvals = unanswered.filter((r) => r.ask.kind === "approval");
          return approvals.length > 0 ? approvals : unanswered;
        }
        if (target?.askIds && target.askIds.length > 0) {
          const wanted = new Set(target.askIds);
          return unanswered.filter((r) => wanted.has(r.askId) || (r.ask.callId !== undefined && wanted.has(r.ask.callId)));
        }
        if (target?.askId) {
          const match = unanswered.find(
            (r) => r.askId === target.askId || (r.ask.callId !== undefined && r.ask.callId === target.askId),
          );
          return match ? [match] : [];
        }
        if (answer === "Deny") {
          const approvals = unanswered.filter((r) => r.ask.kind === "approval");
          return approvals.length > 0 ? approvals : unanswered;
        }
        if (unanswered.length > 1) {
          if (answer === "stored") {
            const secret = unanswered.find((r) => r.ask.kind === "secret");
            if (secret) return [secret];
          } else if (answer === "connected") {
            const oauth = unanswered.find((r) => r.ask.kind === "oauth");
            if (oauth) return [oauth];
          } else if (answer === "Approve") {
            const approval = unanswered.find((r) => r.ask.kind === "approval");
            if (approval) return [approval];
          }
        }
        return [unanswered[0]!];
      };

      const answerAsk = Effect.fn("RunState.answerAsk")(function* (
        sessionId: string,
        answer: string,
        target?: AnswerAskTarget,
      ) {
        const records = readSessionRecords(sessionId);
        const unanswered = records.filter((r) => !r.answered);
        const targets = selectTargets(unanswered, answer, target);
        if (targets.length === 0) {
          return yield* new NoPendingAsk({ message: "no_pending_ask" });
        }
        yield* hub.ensureSessionWatch(sessionId);
        const answeredAt = yield* Clock.currentTimeMillis;
        let signaledCount = 0;
        for (const pending of targets) {
          const result = yield* pi(() => harness.signal(pending.taskId, OwnerAnswer, "answer", { answer }));
          const ok = result === "delivered" || result === "duplicate";
          if (!ok) continue;
          signaledCount += 1;
          const updated = sql.exec(
            "UPDATE pending_asks SET answered = 1, answered_at = ? WHERE session_id = ? AND ask_id = ?",
            answeredAt,
            sessionId,
            pending.askId,
          );
          if (updated.rowsWritten > 0) {
            setPendingAsk(sessionId, pending.askId, { ...pending, answered: true, answeredAt });
          }
        }
        if (signaledCount > 0) {
          yield* logged(
            arm(ANSWER_WEDGE_MS / 1000 + 5, "sweepAnswered", false),
            `answerAsk sweepAnswered schedule(${sessionId})`,
          );
          const after = readSessionRecords(sessionId);
          const remainingUnanswered = after.filter((r) => !r.answered);
          if (remainingUnanswered.length !== unanswered.length && remainingUnanswered.length > 0) {
            yield* announceSessionNeeds(sessionId, after);
          }
        }
        return signaledCount > 1 ? { answered: true, count: signaledCount } : { answered: signaledCount > 0 };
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
        for (const [sessionId, bucket] of Array.from(pending)) {
          for (const record of Array.from(bucket.values())) {
            if (!isOAuthWait(record)) continue;
            const oauth = record.ask.oauth;
            if (!oauth) continue;
            const matchesId = Boolean(serverId && (oauth.serverId === serverId || oauth.serverName === serverId));
            const matchesName = Boolean(serverName && oauth.serverName === serverName);
            if (!matchesId && !matchesName) continue;
            yield* logged(
              answerAsk(sessionId, answer, { askId: record.askId }),
              `resumeOAuthWaiters(${sessionId}, ${serverId})`,
            );
            resumed += 1;
          }
        }
        return resumed;
      });

      const sweepStuck = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const pending = loadPendingAsks();
        if (pending.size === 0) return;
        for (const [sessionId, bucket] of Array.from(pending)) {
          const records = sortRecords(bucket.values());
          const wedged = records.find((r) => r.answered && now - (r.answeredAt ?? 0) >= ANSWER_WEDGE_MS);
          if (wedged) {
            yield* logged(sessions.endRun(sessionId), `sweepStuck endRun(${sessionId})`);
            const queued = yield* hub.queuedSends(sessionId).pipe(
              Effect.catch((failure) => Effect.as(Effect.logWarning(`sweepStuck queuedSends(${sessionId}) failed`, failure), [])),
            );
            if (queued.length > 0) yield* logged(pi(() => harness.session(sessionId).continue()), `sweepStuck continue(${sessionId})`);
            yield* logged(hub.announceQueue(sessionId), `sweepStuck announceQueue(${sessionId})`);
            continue;
          }
          for (const record of records) {
            if (record.answered) continue;
            const age = now - record.createdAt;
            if (age >= TWENTY_FOUR_HOURS_MS) {
              yield* logged(
                answerAsk(sessionId, "expired_no_response", { askId: record.askId }),
                `sweepStuck expire answerAsk(${sessionId}:${record.askId})`,
              );
              yield* trackAsk(sessionId, record.taskId, null);
            } else if (age >= FOUR_HOURS_MS && !record.reminded) {
              const updated = sql.exec(
                "UPDATE pending_asks SET reminded = 1 WHERE session_id = ? AND ask_id = ?",
                sessionId,
                record.askId,
              );
              if (updated.rowsWritten > 0) setPendingAsk(sessionId, record.askId, { ...record, reminded: true });
              yield* logged(
                sessions.notifyOwner("Waiting on your answer", record.ask.question.slice(0, 180), "normal", sessionId),
                `sweepStuck remind notifyOwner(${sessionId})`,
              );
            }
          }
        }
        if ((pendingAsks?.size ?? pending.size) > 0) {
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
        getPendingAsks,
        listPendingAsks,
        listAllPendingAsks,
        trackAsk,
        clearSessionAsks,
        answerAsk,
        resumeOAuthWaiters,
        sweepStuck,
      });
    }),
  );
