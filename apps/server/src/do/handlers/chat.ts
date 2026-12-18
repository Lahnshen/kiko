import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, EntryId } from "@earendil-works/pi-durable";
import { RpcFailure, type EntryRecord } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { summarizeSend } from "../../channels/summary.js";
import { Threads } from "../../channels/Threads.js";
import { DoEnv } from "../../platform/DoEnv.js";
import { DomainEvents } from "../../platform/DomainEvents.js";
import { createCasR2Store, isCasPointer, type CasPointer, type CasR2Bucket, type CasR2Store } from "../../storage/CasR2.js";
import { DoInstance } from "../DoInstance.js";
import { DoState } from "../DoState.js";
import { DoWork } from "../DoWork.js";
import { ANSWER_SEND_WINDOW_MS, RunState } from "../RunState.js";
import { requestedModel, SessionOps } from "../SessionOps.js";
import { publicEntries, publicEntryById, publicWindow } from "../stream-diff.js";
import { StreamHub } from "../StreamHub.js";
import { boundSession, sendSession, sessionOf, takeOverAndFoldBacklog } from "./chat-session.js";
import { ROOT_SESSION } from "agents/harness/pi";
import { isBareStop, midRunEnabled, sendMode } from "../midrun/decide.js";
import { claimEdgeSend, edgeTurnHandled, expireEdgeTurns, findEdgeTurn, queueEdgeFollowUp, stopEdgeTurn } from "../midrun/edgeTurn.js";
import { abortSideReplies, replyBeside, settleEdgeTurn, sideReceipt } from "../midrun/MidRun.js";
import { Models } from "../../runtime/Models.js";
import { Settings } from "../../storage/Settings.js";
import { Vault } from "../../storage/Vault.js";
import { asRpcFailure, promised } from "./failure.js";
import type { Payload } from "./types.js";

const sanitizeVisualContext = (visualContext: string | undefined): string => {
  if (!visualContext) return "";
  return [...visualContext]
    .map((ch) => {
      const c = ch.charCodeAt(0);
      return c < 32 && c !== 10 && c !== 9 ? " " : ch;
    })
    .join("")
    .trim()
    .slice(0, 2000);
};

/** Runs `work` with the session marked waking, so neither the MCP idle closer nor a watch stop treats it as idle. */
const waking = <A, E, R>(state: DoState["Service"], session: string, work: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => state.wakingSessions.add(session)),
    () => work,
    () => Effect.sync(() => state.wakingSessions.delete(session)),
  );

/** The pi session bound to a session's thread, or undefined when no live thread names it. */
const boundOf = Effect.fnUntraced(function* (session: string) {
  const threads = yield* Threads;
  return yield* threads.session((yield* threads.threadOfSession(session)) ?? session);
});

/** A chat's raw transcript; a session no thread names has none. */
const transcript = Effect.fn("Rpc.chat.transcript")(function* (session: string) {
  const ctx = yield* DoInstance;
  const bound = yield* boundOf(session);
  return bound === undefined ? [] : yield* promised(() => ctx.harness.session(bound).messages());
});

/**
 * One entry by its id, decoded straight from pi's storage when the id and storage support it, so an on-demand tool
 * body never decodes every entry in the conversation.
 */
const directEntry = Effect.fnUntraced(function* (session: string, entryId: string) {
  const numeric = Number(entryId);
  if (!Number.isSafeInteger(numeric) || numeric < 1 || String(numeric) !== entryId) return { supported: false as const };
  const bound = yield* boundOf(session);
  if (bound === undefined) return { supported: true as const, entry: undefined };
  const conversationId = Number(bound);
  if (!Number.isSafeInteger(conversationId) || conversationId < 1 || String(conversationId) !== bound) {
    return { supported: false as const };
  }
  const { harness } = yield* DoInstance;
  if (typeof harness.storage !== "function") return { supported: false as const };
  const storage = yield* promised(() => harness.storage()).pipe(Effect.orElseSucceed(() => undefined));
  if (!storage || typeof storage.entry !== "function") return { supported: false as const };
  const found = yield* promised(() =>
    storage.entry(conversationId as ConversationId, numeric as EntryId, BACKGROUND_CONTEXT),
  );
  return { supported: true as const, entry: found ? publicEntries([found.entry])[0] : undefined };
});

const sendLockUsers = new WeakMap<Semaphore.Semaphore, number>();

/** One send at a time per session: a replay waits for the send it repeats to be accepted before it looks for it. */
const withSendLock = <A, E, R>(
  state: DoState["Service"],
  session: string,
  work: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      let lock = state.sendLocks.get(session);
      if (!lock) {
        lock = Semaphore.makeUnsafe(1);
        state.sendLocks.set(session, lock);
      }
      sendLockUsers.set(lock, (sendLockUsers.get(lock) ?? 0) + 1);
      return lock;
    }),
    (lock) => lock.withPermits(1)(work),
    (lock) =>
      Effect.sync(() => {
        const remaining = (sendLockUsers.get(lock) ?? 1) - 1;
        if (remaining > 0) {
          sendLockUsers.set(lock, remaining);
          return;
        }
        sendLockUsers.delete(lock);
        if (state.sendLocks.get(session) === lock) state.sendLocks.delete(session);
      }),
  );

/**
 * The receipt for a send pi has already seen under `operationId`: queued, running, or settled. pi's `pending` and
 * `wait` only read, so finding out costs no billed write, and a replayed send never ends or folds the turn it repeats.
 */
const earlierReceipt = Effect.fnUntraced(function* (session: string, operationId: string) {
  const { harness } = yield* DoInstance;
  const inFlight = (yield* promised(() => harness.pending({ session }))).some((operation) => operation.operationId === operationId);
  const known = inFlight || (yield* promised(() => harness.wait(operationId, { session }))).reason !== "not_found";
  return known ? Option.some({ operationId, session, accepted: false }) : Option.none();
});

const CAS_TEXT_PREFIX = "__cas1__:";

const casFallback = (pointer: CasPointer): string => pointer.preview ?? "[external blob unavailable]";

const resolveCasText = async (pointer: CasPointer, cas: CasR2Store | undefined): Promise<string> => {
  try {
    return (cas && (await cas.hydrateString(pointer))) ?? casFallback(pointer);
  } catch {
    return casFallback(pointer);
  }
};

const isToolResultNode = (record: Record<string, unknown>): boolean =>
  record.role === "toolResult" || record.type === "toolResult" || record.type === "result";

async function mapCas(value: unknown, cas: CasR2Store | undefined, inTool: boolean): Promise<unknown> {
  if (typeof value === "string") {
    if (!inTool || !value.startsWith(CAS_TEXT_PREFIX)) return value;
    let pointer: unknown;
    try {
      pointer = JSON.parse(value.slice(CAS_TEXT_PREFIX.length));
    } catch {
      return value;
    }
    return isCasPointer(pointer) ? resolveCasText(pointer, cas) : value;
  }
  if (isCasPointer(value)) return inTool ? resolveCasText(value, cas) : value;
  if (Array.isArray(value)) {
    const items = await Promise.all(value.map((item) => mapCas(item, cas, inTool)));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  const hydrate = inTool || isToolResultNode(record);
  const entries = await Promise.all(
    Object.keys(record).map(async (key) => [key, await mapCas(record[key], cas, hydrate)] as const),
  );
  return entries.some(([key, item]) => item !== record[key]) ? Object.fromEntries(entries) : value;
}

/** Replaces CAS string/object pointers in `value` with hydrated text, sharing unchanged arrays and objects. */
export async function hydrateCasTextValue(value: unknown, cas: CasR2Store | undefined): Promise<unknown> {
  return mapCas(value, cas, true);
}

/** Hydrates CAS-backed tool-result bodies lazily; entries with no CAS pointers pass through untouched. */
export async function hydrateEntryCasOutputs(entry: EntryRecord, cas: CasR2Store | undefined): Promise<EntryRecord> {
  return (await mapCas(entry, cas, entry.kind.toLowerCase().includes("tool"))) as EntryRecord;
}

/**
 * The keys a session's edge turn may be recorded under: the browser leases edge turns by its own chat id, while
 * `chat.send` resolves the pi session.
 */
const edgeKeys = (requested: string | undefined, session: string): readonly string[] => [
  requested === undefined || requested === "root" ? ROOT_SESSION : requested,
  session,
];

export const chatHandlers = {
  "chat.send": Effect.fn("Rpc.chat.send")(function* (payload: Payload<"chat.send">) {
    const state = yield* DoState;
    const ops = yield* SessionOps;
    const hub = yield* StreamHub;
    const threads = yield* Threads;
    const model = yield* requestedModel(payload.model).pipe(asRpcFailure);
    yield* ops.requireConnectedModel(model).pipe(asRpcFailure);
    const session = yield* sendSession(payload.sessionId);
    return yield* withSendLock(
      state,
      session,
      Effect.gen(function* () {
        const sql = (yield* DoInstance).ctx.storage.sql;
        const keys = edgeKeys(payload.sessionId, session);
        if (payload.operationId !== undefined) {
          const earlier = yield* earlierReceipt(session, payload.operationId);
          if (Option.isSome(earlier)) return { ...earlier.value, sessionId: session, queued: yield* hub.announceQueue(session).pipe(asRpcFailure) };
          if (edgeTurnHandled(sql, keys, payload.operationId) || (yield* sideReceipt(session, payload.operationId))) {
            return { operationId: payload.operationId, session, accepted: false, sessionId: session, mode: "side" as const, queued: yield* hub.announceQueue(session).pipe(asRpcFailure) };
          }
        }
        const visualContext = sanitizeVisualContext(payload.visualContext);
        const threadId = yield* threads.thread(session);
        const now = yield* Clock.currentTimeMillis;
        const resumed = yield* threads.sent(threadId, summarizeSend(payload.text), now);
        if (resumed) yield* hub.announce("thread.meta", { threadId, meta: resumed });
        const allAsks = yield* (yield* RunState).getPendingAsks(session);
        const hasUnansweredAsk = allAsks.some((item) => !item.answered);
        const latestAnsweredAt = allAsks.reduce((max, item) => (item.answered ? Math.max(max, item.answeredAt ?? 0) : max), 0);
        // Only treat a send as paired with an ask answer when NO unanswered asks remain in the batch.
        const answeredAsk = !hasUnansweredAsk && latestAnsweredAt > 0 && now - latestAnsweredAt < ANSWER_SEND_WINDOW_MS;
        // An edge turn whose Worker died without committing: settle what it held before deciding anything.
        for (const left of expireEdgeTurns(sql, keys, now)) yield* settleEdgeTurn(left, true);
        const edge = findEdgeTurn(sql, keys, now);
        const live = yield* hub.conversationDoc(session, "pi.live").pipe(Effect.orElseSucceed(() => undefined));
        const busy = (live as { run?: unknown } | undefined)?.run !== undefined || state.runningSessions.has(session) || edge !== undefined;
        const env = yield* Effect.serviceOption(DoEnv);
        const mode = sendMode({
          busy,
          answeredAsk,
          text: payload.text,
          enabled: payload.operationId !== undefined && midRunEnabled(Option.isSome(env) ? env.value.KIKO_MIDRUN_REPLIES : undefined),
        });
        if (mode === "side" && payload.operationId !== undefined) {
          // Answered beside the running work, which keeps going; the reply and any handoff happen off this request.
          if (edge !== undefined) claimEdgeSend(sql, edge.session, payload.operationId, now, { piSession: session, threadId });
          const sideContext = yield* Effect.context<DoEnv | DoInstance | DoState | Models | RunState | SessionOps | Settings | StreamHub | Threads | Vault>();
          yield* (yield* DoWork).start(
            replyBeside({
              session,
              threadId,
              operationId: payload.operationId,
              text: payload.text,
              ...(edge !== undefined ? { edgeSession: edge.session } : {}),
            }).pipe(
              Effect.provideContext(sideContext),
              Effect.catchCause((cause) => state.warn(`midrun:${session}`, "side reply crashed", cause)),
            ),
          );
          return { operationId: payload.operationId, session, accepted: true, sessionId: session, mode, queued: yield* hub.announceQueue(session).pipe(asRpcFailure) };
        }
        if (edge !== undefined) {
          // An edge turn cannot take this send now and nothing may run beside it: it runs when the turn ends, as a
          // queued send would. A bare stop word also ends the turn at its next hop boundary.
          const operationId = payload.operationId ?? `edge-follow-up:${now}`;
          queueEdgeFollowUp(sql, edge.session, now, { operationId, text: payload.text }, { piSession: session, threadId });
          if (isBareStop(payload.text)) {
            stopEdgeTurn(sql, edge.session, now);
            yield* abortSideReplies(session);
          }
          return { operationId, session, accepted: true, sessionId: session, mode: "edge-queued" as const, queued: yield* hub.announceQueue(session).pipe(asRpcFailure) };
        }
        const receipt = yield* waking(
          state,
          session,
          Effect.gen(function* () {
            const text = yield* takeOverAndFoldBacklog(session, payload.text, answeredAsk, payload.operationId);
            return yield* ops
              .wake({
                sessionId: session,
                // Always carry the thread id so ensureLiveSession rebinds a healed fresh pi session to this thread
                // instead of spawning a ghost.
                threadId,
                text,
                runContextQuery: payload.text,
                visualContext,
                model,
                thinkingLevel: payload.thinkingLevel,
                operationId: payload.operationId,
                onAbort: "keep",
              })
              .pipe(asRpcFailure);
          }),
        );
        yield* (yield* DoWork).start(ops.nameThread(session, payload.text, payload.model));
        return { ...receipt, queued: yield* hub.announceQueue(session).pipe(asRpcFailure) };
      }),
    );
  }),
  "chat.steer": Effect.fn("Rpc.chat.steer")(function* (payload: Payload<"chat.steer">) {
    const { harness } = yield* DoInstance;
    const state = yield* DoState;
    const ops = yield* SessionOps;
    const hub = yield* StreamHub;
    const threads = yield* Threads;
    const session = yield* boundSession(payload.sessionId);
    const queued = yield* hub.queuedSends(session).pipe(asRpcFailure);
    const target = queued.find((send) => send.operationId === payload.operationId);
    if (!target) return { accepted: false, queued };
    const receipt = yield* waking(
      state,
      session,
      Effect.gen(function* () {
        yield* promised(() => harness.abort({ session, operationId: payload.operationId }));
        yield* promised(() => harness.abort({ session }));
        const threadId = (yield* threads.threadOfSession(session)) ?? null;
        const operationId = `${payload.operationId}:steer:${yield* Clock.currentTimeMillis}`;
        return yield* ops.wake({ sessionId: session, threadId, text: target.text, operationId, onAbort: "keep" }).pipe(asRpcFailure);
      }),
    );
    return { ...receipt, queued: yield* hub.announceQueue(session).pipe(asRpcFailure) };
  }),
  "chat.abort": Effect.fn("Rpc.chat.abort")(function* (payload: Payload<"chat.abort">) {
    const { harness } = yield* DoInstance;
    const hub = yield* StreamHub;
    const session = yield* sessionOf(payload.sessionId);
    if (session === undefined) return { aborted: false };
    const aborted = yield* promised(() => harness.abort({ session, operationId: payload.operationId }));
    if (payload.operationId === undefined) {
      // Stop also stops side replies in flight, so none of them hands work to a run the user just stopped, and ends
      // an edge turn at its next hop boundary with every handoff it has not taken withdrawn.
      yield* abortSideReplies(session);
      const now = yield* Clock.currentTimeMillis;
      for (const key of edgeKeys(payload.sessionId, session)) stopEdgeTurn((yield* DoInstance).ctx.storage.sql, key, now);
      const runs = yield* RunState;
      yield* runs.clearSessionAsks(session);
      if ((yield* hub.queuedSends(session).pipe(asRpcFailure)).length > 0) {
        yield* hub.ensureSessionWatch(session).pipe(asRpcFailure);
        yield* promised(() => harness.session(session).continue());
      }
      if (!aborted) {
        (yield* DoState).runningSessions.delete(session);
        yield* hub.clearLiveSent((yield* (yield* Threads).threadOfSession(session)) ?? session);
        yield* (yield* DomainEvents).announce("session.status", { sessionId: session, busy: false });
      }
    }
    return { aborted, queued: yield* hub.announceQueue(session).pipe(asRpcFailure) };
  }),
  "chat.history": Effect.fn("Rpc.chat.history")(function* (payload: Payload<"chat.history">) {
    const entries = yield* transcript(yield* boundSession(payload.sessionId));
    return publicWindow(entries, payload.before, payload.limit);
  }),
  "chat.toolOutput": Effect.fn("Rpc.chat.toolOutput")(function* (payload: Payload<"chat.toolOutput">) {
    const session = yield* boundSession(payload.sessionId);
    const direct = yield* directEntry(session, payload.entryId);
    const entry = direct.supported
      ? direct.entry
      : publicEntryById(yield* transcript(session), payload.entryId);
    if (!entry) return yield* new RpcFailure({ code: "request_failed", message: "tool_output_not_found" });
    const env = yield* Effect.serviceOption(DoEnv);
    const files = Option.isSome(env) ? env.value.FILES : undefined;
    const cas = files ? createCasR2Store(files as unknown as CasR2Bucket) : undefined;
    const hydrated = yield* promised(() => hydrateEntryCasOutputs(entry, cas));
    const result = hydrated.model?.find((message) => message.role === "toolResult");
    return { body: result?.role === "toolResult" ? result.content : [], entry: hydrated };
  }),
  "ask.answer": Effect.fn("Rpc.ask.answer")(function* (payload: Payload<"ask.answer">) {
    const session = yield* boundSession(payload.sessionId);
    const target =
      payload.askId !== undefined || payload.askIds !== undefined || payload.all !== undefined
        ? {
            ...(payload.askId !== undefined ? { askId: payload.askId } : {}),
            ...(payload.askIds !== undefined ? { askIds: payload.askIds } : {}),
            ...(payload.all !== undefined ? { all: payload.all } : {}),
          }
        : undefined;
    return yield* (yield* RunState).answerAsk(session, payload.answer, target).pipe(asRpcFailure);
  }),
};
