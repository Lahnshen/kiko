import { MAIN_THREAD_ID, type OAuthNeedsData, type ThreadMeta, type ThreadSubagentBadge } from "@kiko/protocol";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { MISSING_THREADS, SESSION_BATCH } from "../channels/sidebar-sql.js";
import { summarizeEntries } from "../channels/summary.js";
import type { ThreadRow } from "../channels/thread-row.js";
import { Threads } from "../channels/Threads.js";
import { isTriageSession } from "../lib/text.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DoTasks } from "../platform/DoTasks.js";
import { Subagents } from "../runtime/Subagents.js";
import { DoInstance, pi } from "./DoInstance.js";
import { DoState } from "./DoState.js";
import { RunState, type PendingAskRecord } from "./RunState.js";
import { heartbeatSessionId } from "./session-meta.js";
import { StreamHub } from "./StreamHub.js";

const encodeSessions = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** One chat as the sidebar lists it: its row without the session, with busy, needs-you and subagent badges. */
export type ListedThread = Omit<ThreadRow, "session"> & {
  readonly busy: boolean;
  readonly needs: string | null;
  readonly needsKind: string | null;
  readonly needsData?: OAuthNeedsData | null;
  readonly subagents: readonly ThreadSubagentBadge[];
};

/** The thread list a client shows: rows with busy, needs-you and subagent badges, settling and summarizing on the way. */
export class SessionList extends Context.Service<
  SessionList,
  {
    /** Lists pi sessions, gives every user conversation a thread row, and watches the busy ones. */
    readonly busySessions: Effect.Effect<ReadonlySet<string>>;
    readonly listed: (
      rows: readonly ThreadRow[],
      busy: ReadonlySet<string>,
      asks?: ReadonlyMap<string, PendingAskRecord>,
    ) => Effect.Effect<ListedThread[]>;
    /** Every chat but the settled ones older than the cut, after settling idle chats and summarizing unsummarized ones. */
    readonly list: Effect.Effect<{ threads: ListedThread[]; olderSettled: { before: number; count: number } | null; mainMeta: ThreadMeta | null }>;
  }
>()("@kiko/server/do/SessionList") {}

export const layer = Layer.effect(
  SessionList,
  Effect.gen(function* () {
    const { sql } = yield* DoStorage;
    const { harness } = yield* DoInstance;
    const state = yield* DoState;
    const hub = yield* StreamHub;
    const runs = yield* RunState;
    const threads = yield* Threads;
    const subagents = yield* Subagents;
    const tasks = yield* DoTasks;

    const warned = <A, E>(effect: Effect.Effect<A, E>, key: string, message: string) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : state.warn(key, message, Cause.squash(cause)))),
      );

    const inspectSessions = Effect.gen(function* () {
      const sessions = yield* pi(() => harness.sessions.list()).pipe(
        Effect.catch((cause) => Effect.as(state.warn("session.list", "pi sessions could not be listed", cause), null)),
      );
      // An unavailable session inventory is not evidence that every chat is idle.
      if (!sessions) return null;
      const heartbeat = heartbeatSessionId(sql);
      for (let i = 0; i < sessions.length; i += SESSION_BATCH) {
        const ids = sessions.slice(i, i + SESSION_BATCH).map((s) => String(s.id));
        const missing = sql.exec<{ session: string }>(MISSING_THREADS, encodeSessions(ids)).toArray();
        for (const { session } of missing) {
          if (session !== heartbeat && !isTriageSession(session)) yield* threads.thread(session);
        }
      }
      const busyWatches: Effect.Effect<void>[] = [];
      for (const s of sessions) {
        const sid = String(s.id);
        if (s.busy) {
          state.runningSessions.add(sid);
          busyWatches.push(warned(hub.ensureSessionWatch(sid, { reconcileInitial: true }), `ensureSessionWatch:${sid}`, `session watch failed for ${sid}`));
        }
      }
      if (busyWatches.length) yield* Effect.all(busyWatches, { concurrency: "unbounded", discard: true });
      return new Set(sessions.filter((s) => s.busy).map((s) => String(s.id))) as ReadonlySet<string>;
    }).pipe(Effect.withSpan("SessionList.busySessions"));

    const busySessions = Effect.map(inspectSessions, (busy) => busy ?? new Set(state.runningSessions));

    const listed = Effect.fn("SessionList.listed")(function* (
      rows: readonly ThreadRow[],
      busy: ReadonlySet<string>,
      asks?: ReadonlyMap<string, PendingAskRecord>,
    ) {
      const pending = asks ?? (yield* runs.listPendingAsks);
      const badgesByParent = yield* subagents.listBadgesByParent();
      return rows.map(({ session, ...row }) => {
        const record = pending.get(session);
        const ask = record && !record.answered ? record.ask : undefined;
        return {
          ...row,
          busy: busy.has(session),
          needs: ask?.question ?? null,
          needsKind: ask?.kind ?? null,
          ...(ask?.oauth ? { needsData: ask.oauth } : {}),
          subagents: badgesByParent.get(row.id) ?? [],
        };
      });
    });

    const backfillSummary = (threadId: string, session: string) =>
      pi(() => harness.session(session).messages()).pipe(
        Effect.flatMap((entries) => threads.summarize(threadId, summarizeEntries(entries))),
        Effect.catch((cause) =>
          Effect.gen(function* () {
            yield* state.warn(`session.list:${threadId}`, `pi session ${session} could not be read for ${threadId}`, cause);
            yield* threads.markSummaryAttempted(threadId, yield* Clock.currentTimeMillis);
          }),
        ),
      );

    const list = Effect.gen(function* () {
      const inventory = yield* inspectSessions;
      const busy = inventory ?? new Set(state.runningSessions);
      const unsummarized = yield* threads.unsummarized();
      if (unsummarized.length > 0) {
        yield* Effect.forEach(unsummarized.slice(0, 3), ({ id, session }) => backfillSummary(id, session), { concurrency: "unbounded", discard: true });
        if (unsummarized.length > 3) {
          yield* tasks.fork(
            Effect.forEach(unsummarized.slice(3), ({ id, session }) => backfillSummary(id, session), { concurrency: 3, discard: true }),
          );
        }
      }
      const asks = yield* runs.listPendingAsks;
      const settled = inventory === null ? [] : yield* threads.autoSettle(
        yield* Clock.currentTimeMillis,
        (s) => busy.has(s) || asks.has(s) || state.queuedSessions.has(s),
      );
      if (settled.length) {
        yield* hub.announce("threads.settled", { settled: settled.map(({ threadId, meta }) => ({ threadId, settledAt: meta.settledAt })) });
      }
      const cut = yield* threads.settledCut();
      const rows = yield* threads.list(cut?.before);
      const mainMeta = (yield* threads.meta(MAIN_THREAD_ID)) ?? null;
      return { threads: yield* listed(rows, busy, asks), olderSettled: cut, mainMeta };
    }).pipe(Effect.withSpan("SessionList.list"));

    return SessionList.of({ busySessions, listed, list });
  }),
);
