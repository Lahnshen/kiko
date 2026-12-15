import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationView, ConversationWatch, InboxItem, WatchCall } from "@earendil-works/pi-durable";
import { ROOT_SESSION } from "agents/harness/pi";
import { omitToolBodies } from "@kiko/protocol";
import type { AssistantMessage, ChatEvent, ChatSnapshot, ChatUpdate, EntryRecord, LiveState } from "@kiko/protocol";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import { isThreadId, Threads } from "../channels/Threads.js";
import { ChatLog, type ChatPatch } from "../runtime/ChatLog.js";
import { Guards } from "../runtime/Guards.js";
import { Steps } from "../runtime/Steps.js";
import type { QueuedSend } from "../types.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DoInstance, pi, type PiError } from "./DoInstance.js";
import { encodeJson } from "../platform/Json.js";
import { DoState } from "./DoState.js";
import {
  blockLengthsOf, computeStreamingDiff, inputText, liveMarker, loggedLive,
  omitOversizedLiveToolResults, pendingOAuthForSession, publicEntries, publicWindow, type StreamingEmitted,
} from "./stream-diff.js";
import { broadcastChatEvent, subscribeAppEvents, unsubscribe } from "./socket-subscriptions.js";
import {
  encodeChunk,
  encodeChunkPreSerialized,
  readAttachment,
  safeSend,
  writeAttachment,
  type ChatSubscribePayload,
  type RpcRequestId,
} from "./ws-codec.js";

/** Coalesce streaming text deltas so bursts emit at most one frame per window with the newest text. */
const STREAMING_WINDOW_MS = 50;

/** How many idle/inactive threads keep their per-thread caches; active watches, runs and subscribed sockets are never evicted. */
const MAX_CACHED_IDLE_THREADS = 64;

/** What a settled or running view means for the run: the hub hands every reconciled view to this observer. */
export type RunViewObserver = (sessionId: string, view: ConversationView) => Effect.Effect<void>;

/**
 * The live side of every chat: pi watches per session, the chat log and streaming frames per thread, the app event
 * broadcast, and the socket subscriptions that read them. Sockets hibernate, so everything a reconnect needs is in their
 * attachments or the chat log.
 */
export class StreamHub extends Context.Service<
  StreamHub,
  {
    readonly restoreSubscribedWatches: Effect.Effect<void>;
    readonly clearLiveSent: (threadId: string) => Effect.Effect<void>;
    readonly releaseThreadState: (sessionId: string) => Effect.Effect<void>;
    readonly watchers: Effect.Effect<number>;
    readonly viewed: (sessionId: string) => Effect.Effect<boolean>;
    readonly ensureSessionWatch: (sessionId: string, opts?: { readonly reconcileInitial?: boolean }) => Effect.Effect<void, PiError>;
    readonly stopSessionWatch: (sessionId: string) => Effect.Effect<void>;
    /** Stops a session's watch when nothing needs it: no run, no queued send, no wake in progress and no viewer. */
    readonly stopIdleWatch: (sessionId: string) => Effect.Effect<void>;
    readonly change: (threadId: string, patch: ChatPatch, sentEntry?: string, durable?: boolean) => Effect.Effect<ChatUpdate | null>;
    readonly onView: (sessionId: string, view: ConversationView) => Effect.Effect<void, PiError>;
    readonly queueStreaming: (threadId: string, message: AssistantMessage | null) => Effect.Effect<void>;
    readonly flushStreaming: (threadId: string) => Effect.Effect<void>;
    readonly conversationDoc: (sessionId: string, kind: string) => Effect.Effect<unknown, PiError>;
    readonly queuedSends: (sessionId: string, inbox?: unknown) => Effect.Effect<QueuedSend[], PiError>;
    readonly announceQueue: (sessionId: string) => Effect.Effect<QueuedSend[], PiError>;
    readonly announce: (event: string, payload: unknown) => Effect.Effect<void>;
    readonly subscribeEvents: (ws: WebSocket, requestId: RpcRequestId) => Effect.Effect<void>;
    readonly unsubscribeSocket: (ws: WebSocket, requestId: RpcRequestId) => Effect.Effect<readonly string[]>;
    readonly subscribeChat: (ws: WebSocket, requestId: RpcRequestId, payload: ChatSubscribePayload) => Effect.Effect<void, PiError>;
    /** Sets who hears reconciled views (run settlement). */
    readonly observeRuns: (observer: RunViewObserver) => Effect.Effect<void>;
  }
>()("@kiko/server/do/StreamHub") {}

/** One call a pi watch made, and how to tell the watch it was handled. */
interface HeldCall {
  readonly call: WatchCall<ConversationView>;
  readonly handled: () => void;
}

export const layer = Layer.effect(
  StreamHub,
  Effect.gen(function* () {
    const { ctx, harness } = yield* DoInstance;
    const { sql } = yield* DoStorage;
    const state = yield* DoState;
    const threads = yield* Threads;
    const chatLog = yield* ChatLog;
    const steps = yield* Steps;
    const guards = yield* Guards;
    const scope = yield* Effect.scope;

    const activeWatches = new Map<string, ConversationWatch>();
    const closedWatches = new WeakSet<ConversationWatch>();
    const watchStarting = new Map<string, Deferred.Deferred<void, PiError>>();
    const watchThreads = new Map<string, string>();
    const revisions = new Map<string, number>();
    const liveSent = new Map<string, string>();
    const streamingEmitted = new Map<string, StreamingEmitted>();
    const liveTimestamps = new Map<string, number>();
    const submissionIds = new Map<string, string | null>();
    const streamingPending = new Map<string, { message: AssistantMessage | null }>();
    const queuedSent = new Map<string, string>();
    const ephemeralSentEntry = new Map<string, string>();
    const lastViewEntries = new Map<string, { raw: readonly unknown[]; pub: readonly EntryRecord[] }>();
    const lastProcessedRaw = new Map<string, readonly unknown[]>();
    const pendingSubscribes = new WeakMap<WebSocket, Set<RpcRequestId>>();
    /** LRU order of threads with entries in the per-thread cache maps below; oldest first. */
    const cacheLru = new Map<string, true>();
    let seededFromSockets = false;
    let appSeq = 0;
    let observer: RunViewObserver = () => Effect.void;

    const evictThreadCaches = (threadId: string) => {
      revisions.delete(threadId);
      liveSent.delete(threadId);
      streamingEmitted.delete(threadId);
      liveTimestamps.delete(threadId);
      queuedSent.delete(threadId);
      ephemeralSentEntry.delete(threadId);
      lastViewEntries.delete(threadId);
      lastProcessedRaw.delete(threadId);
      cacheLru.delete(threadId);
    };

    /** Threads whose caches must survive LRU pressure: active watches, busy runs, streaming windows and subscribed sockets. */
    const activeThreadKeys = (): Set<string> => {
      const keys = new Set<string>();
      for (const [sessionId, watch] of activeWatches) {
        if (closedWatches.has(watch)) continue;
        keys.add(sessionId);
        const threadId = watchThreads.get(sessionId);
        if (threadId !== undefined) keys.add(threadId);
      }
      for (const sessionId of watchStarting.keys()) {
        keys.add(sessionId);
        const threadId = watchThreads.get(sessionId);
        if (threadId !== undefined) keys.add(threadId);
      }
      for (const sessions of [state.runningSessions, state.queuedSessions, state.wakingSessions]) {
        for (const sessionId of sessions) {
          keys.add(sessionId);
          const threadId = watchThreads.get(sessionId);
          if (threadId !== undefined) keys.add(threadId);
        }
      }
      for (const threadId of streamingPending.keys()) keys.add(threadId);
      for (const ws of ctx.getWebSockets()) {
        for (const sub of readAttachment(ws).chatSubs) keys.add(sub.threadId);
      }
      return keys;
    };

    const trimThreadCaches = (keepKey?: string) => {
      if (cacheLru.size <= MAX_CACHED_IDLE_THREADS) return;
      const protectedKeys = activeThreadKeys();
      for (const key of cacheLru.keys()) {
        if (cacheLru.size <= MAX_CACHED_IDLE_THREADS) break;
        if (key === keepKey || protectedKeys.has(key)) continue;
        evictThreadCaches(key);
      }
    };

    const touchThreadCache = (threadId: string) => {
      cacheLru.delete(threadId);
      cacheLru.set(threadId, true);
      trimThreadCaches(threadId);
    };

    const cacheGet = <V>(map: Map<string, V>, key: string): V | undefined => {
      const value = map.get(key);
      if (value !== undefined) touchThreadCache(key);
      return value;
    };

    const cacheSet = <V>(map: Map<string, V>, key: string, value: V): void => {
      map.set(key, value);
      touchThreadCache(key);
    };

    const hasAnyCachedEntry = (threadId: string): boolean =>
      revisions.has(threadId) ||
      liveSent.has(threadId) ||
      streamingEmitted.has(threadId) ||
      liveTimestamps.has(threadId) ||
      queuedSent.has(threadId) ||
      ephemeralSentEntry.has(threadId) ||
      lastViewEntries.has(threadId) ||
      lastProcessedRaw.has(threadId);

    const cacheDelete = <V>(map: Map<string, V>, key: string): void => {
      map.delete(key);
      if (!hasAnyCachedEntry(key)) cacheLru.delete(key);
    };

    /** Dropped view caches are large (raw + public entry arrays); release them as soon as a thread loses its last viewer. */
    const releaseHeavyThreadCaches = (threadId: string) => {
      cacheDelete(lastViewEntries, threadId);
      cacheDelete(lastProcessedRaw, threadId);
    };

    const hasThreadViewer = (threadId: string): boolean =>
      ctx.getWebSockets().some((ws) => readAttachment(ws).chatSubs.some((sub) => sub.threadId === threadId));

    /** The thread a session's events go to; a session no thread names (the triage chat) keys its own caches. */
    const threadOf = (sessionId: string) => Effect.map(threads.threadOfSession(sessionId), (thread) => thread ?? sessionId);
    // The hub's fibers outlive the request that started them and are woken by pi, outside any request: they resume on
    // microtasks, never on a scheduler timer that a finished request may drop (which would leave the fiber suspended).
    const ownScheduler = new Scheduler.MixedScheduler("sync");
    const fork = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.asVoid(Effect.forkIn(Effect.provideService(effect, Scheduler.Scheduler, ownScheduler), scope, { startImmediately: true }));
    /** A defect in one item never stops the fiber that handles the next; it is logged once per key. */
    const survive = <A, E>(effect: Effect.Effect<A, E>, key: string, message: string) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => state.warn(key, message, Cause.squash(cause)),
        ),
      );

    const seedFromSockets = Effect.fnUntraced(function* () {
      if (seededFromSockets) return;
      seededFromSockets = true;
      for (const ws of ctx.getWebSockets()) {
        for (const sub of readAttachment(ws).chatSubs) {
          const curRev = cacheGet(revisions, sub.threadId) ?? 0;
          if (sub.seenRev > curRev) cacheSet(revisions, sub.threadId, sub.seenRev);
          if (sub.seenSeq > 0) yield* chatLog.advanceSeq(sub.threadId, sub.seenSeq);
        }
      }
    });

    const broadcast = (threadId: string, event: ChatEvent) =>
      Effect.flatMap(seedFromSockets(), () =>
        broadcastChatEvent(ctx.getWebSockets(), threadId, event, (cause) => state.warn("broadcast:ws", "per-socket broadcast failed", cause)),
      );

    const change = Effect.fn("StreamHub.change")(function* (threadId: string, patch: ChatPatch, sentEntry?: string, durable = false) {
      if (Object.values(patch).every((value) => value === undefined)) return null;
      yield* seedFromSockets();
      const update = durable ? yield* chatLog.append(threadId, patch, sentEntry) : yield* chatLog.ephemeral(threadId, patch);
      yield* broadcast(threadId, update);
      return update;
    });

    const stampLiveMessage = (threadId: string, message: AssistantMessage | null): AssistantMessage | null => {
      if (message === null) {
        cacheDelete(liveTimestamps, threadId);
        return null;
      }
      if (message.timestamp !== undefined) {
        cacheSet(liveTimestamps, threadId, message.timestamp);
        return message;
      }
      const existing = cacheGet(liveTimestamps, threadId);
      const timestamp = existing ?? Date.now();
      if (existing === undefined) cacheSet(liveTimestamps, threadId, timestamp);
      return { ...message, timestamp };
    };

    /** Broadcasts one streaming event at the stream's current sequence and the next revision. */
    const sendStreaming = Effect.fnUntraced(function* (
      threadId: string,
      body: { readonly message: AssistantMessage | null } | { readonly append: ReadonlyArray<{ readonly index: number; readonly text: string }> },
    ) {
      yield* seedFromSockets();
      const rev = (cacheGet(revisions, threadId) ?? 0) + 1;
      cacheSet(revisions, threadId, rev);
      yield* broadcast(threadId, { type: "streaming", seq: (yield* chatLog.stream(threadId)).seq, rev, ...body });
    });

    /** The answer being generated is gone: tell subscribers once. */
    const clearStreaming = Effect.fnUntraced(function* (threadId: string) {
      if (cacheGet(streamingEmitted, threadId)?.message === null) return;
      cacheSet(streamingEmitted, threadId, { message: null, blockLengths: [] });
      yield* sendStreaming(threadId, { message: null });
    });

    const emitStreaming = Effect.fnUntraced(function* (threadId: string) {
      const pending = streamingPending.get(threadId);
      if (!pending) return;
      streamingPending.delete(threadId);
      if (pending.message === null) return yield* clearStreaming(threadId);
      const diff = computeStreamingDiff(cacheGet(streamingEmitted, threadId), pending.message);
      if (diff.kind === "same") return;
      cacheSet(streamingEmitted, threadId, { message: pending.message, blockLengths: blockLengthsOf(pending.message) });
      yield* sendStreaming(threadId, diff.kind === "append" ? { append: diff.append } : { message: pending.message });
    });

    const queueStreaming = Effect.fn("StreamHub.queueStreaming")(function* (threadId: string, rawMessage: AssistantMessage | null) {
      const message = stampLiveMessage(threadId, rawMessage);
      if (message === null) {
        streamingPending.delete(threadId);
        return yield* clearStreaming(threadId);
      }
      const pending = streamingPending.get(threadId);
      if (pending) {
        pending.message = message;
        return;
      }
      if (computeStreamingDiff(cacheGet(streamingEmitted, threadId), message).kind === "same") return;
      yield* seedFromSockets();
      const held = { message };
      streamingPending.set(threadId, held);
      // The window ends on a fiber the hub owns; a window that was flushed or dropped since finds another entry, or none.
      yield* fork(
        Effect.sleep(STREAMING_WINDOW_MS).pipe(
          Effect.andThen(Effect.suspend(() => (streamingPending.get(threadId) === held ? emitStreaming(threadId) : Effect.void))),
          (window) => survive(window, "stream:window", "streaming window failed"),
        ),
      );
    });

    const flushStreaming = Effect.fn("StreamHub.flushStreaming")(function* (threadId: string) {
      const pending = streamingPending.get(threadId);
      if (!pending) return;
      yield* emitStreaming(threadId);
    });

    const releaseThreadState = Effect.fn("StreamHub.releaseThreadState")(function* (sessionId: string) {
      const threadId = isThreadId(sessionId) ? sessionId : yield* threadOf(sessionId);
      for (const key of new Set([sessionId, threadId])) {
        evictThreadCaches(key);
        streamingPending.delete(key);
      }
      submissionIds.clear();
    });

    const viewed = Effect.fn("StreamHub.viewed")(function* (sessionId: string) {
      const threadId = yield* threadOf(sessionId);
      return hasThreadViewer(threadId);
    });

    const conversationDoc = Effect.fn("StreamHub.conversationDoc")(function* (sessionId: string, kind: string) {
      const conversationId = (yield* pi(() => harness.conversation(sessionId))).id;
      const storage = yield* pi(() => harness.storage());
      const record = yield* pi(() =>
        storage.findDocument({ kind, scope: { kind: "conversation", conversationId } }, "current", BACKGROUND_CONTEXT),
      );
      return record ? (yield* pi(() => storage.document(record.id, "current", BACKGROUND_CONTEXT)))?.value : undefined;
    });

    const queuedSends = Effect.fn("StreamHub.queuedSends")(function* (sessionId: string, inbox?: unknown) {
      const doc = inbox ?? (yield* conversationDoc(sessionId, "pi.inbox"));
      const items = (doc as { items?: InboxItem[] } | undefined)?.items?.filter((item) => item.mode !== "write") ?? [];
      if (items.length === 0) return [];
      const storage = yield* pi(() => harness.storage());
      const sends = yield* Effect.forEach(
        items,
        (item) =>
          Effect.gen(function* () {
            const key = String(item.id);
            let requestId = submissionIds.get(key);
            if (requestId === undefined) {
              requestId = (yield* pi(() => storage.submission(item.id, BACKGROUND_CONTEXT)))?.requestId ?? null;
              submissionIds.set(key, requestId);
            }
            return { requestId, text: inputText(item.content) };
          }),
        { concurrency: "unbounded" },
      );
      return sends.flatMap(({ requestId, text }) => (requestId === null ? [] : [{ operationId: requestId, text }]));
    });

    const announceQueue = Effect.fn("StreamHub.announceQueue")(function* (sessionId: string) {
      const threadId = yield* threadOf(sessionId);
      const queued = yield* queuedSends(sessionId);
      const had = state.queuedSessions.has(sessionId);
      if (queued.length > 0) state.queuedSessions.add(sessionId);
      else state.queuedSessions.delete(sessionId);
      const queuedJson = yield* encodeJson(queued);
      if ((had || queued.length > 0) && cacheGet(queuedSent, threadId) !== queuedJson) {
        cacheSet(queuedSent, threadId, queuedJson);
        yield* change(threadId, { queued });
      }
      return queued;
    });

    const onView = Effect.fn("StreamHub.onView")(function* (sessionId: string, view: ConversationView) {
      // Read path: never create a phantom thread row for a session that has no
      // mapping (e.g. the triage conversation); key caches by the raw id then.
      const threadId = yield* threadOf(sessionId);
      const stream = yield* chatLog.stream(threadId);
      const live = (view.docs["pi.live"] as LiveState | undefined) ?? null;
      const logged = loggedLive(live);
      const settled = live?.run === undefined;

      const cached = cacheGet(lastViewEntries, threadId);
      const sameRaw = cached !== undefined && cached.raw === view.entries;
      const entries = sameRaw ? cached.pub : publicEntries(view.entries);
      if (!sameRaw) cacheSet(lastViewEntries, threadId, { raw: view.entries, pub: entries });

      let fresh: readonly EntryRecord[];
      if (sameRaw && !settled && cacheGet(lastProcessedRaw, threadId) === view.entries) {
        fresh = [];
      } else if (settled) {
        const durableSeen = stream.sentEntry === null ? -1 : entries.findIndex((entry) => entry.id === stream.sentEntry);
        fresh = entries.slice(durableSeen + 1);
      } else {
        const ephId = cacheGet(ephemeralSentEntry, threadId) ?? stream.sentEntry;
        const ephSeen = ephId === null ? -1 : entries.findIndex((entry) => entry.id === ephId);
        fresh = entries.slice(ephSeen + 1);
      }

      const marker = liveMarker(logged);
      const liveChanged = cacheGet(liveSent, threadId) !== marker;
      if (liveChanged) cacheSet(liveSent, threadId, marker);

      const observed =
        "pi.live" in view.docs ? yield* steps.observe(sessionId, view.docs["pi.live"] as Parameters<Steps["Service"]["observe"]>[1]) : [];

      const placed: { operationId: string; entryId: string }[] = [];
      const runInputs = (live?.run as { inputs?: readonly number[] } | undefined)?.inputs ?? [];
      if (fresh.length > 0 && runInputs.length > 0) {
        const freshIds = new Set(fresh.map((entry) => entry.id));
        const storage = yield* pi(() => harness.storage());
        for (const subId of runInputs) {
          const sub = yield* pi(() => storage.submission(subId as never, BACKGROUND_CONTEXT));
          if (sub?.requestId && "entry" in sub && sub.entry !== undefined && freshIds.has(String(sub.entry))) {
            placed.push({ operationId: sub.requestId, entryId: String(sub.entry) });
            for (const folded of state.foldedInto.get(sub.requestId) ?? []) placed.push({ operationId: folded, entryId: String(sub.entry) });
            state.foldedInto.delete(sub.requestId);
            state.lastOperationId.set(sessionId, sub.requestId);
          }
        }
      }

      const queued = "pi.inbox" in view.docs ? yield* queuedSends(sessionId, view.docs["pi.inbox"]) : undefined;
      const queuedJson = queued === undefined ? undefined : yield* encodeJson(queued);
      const queuedChanged = queuedJson !== undefined && cacheGet(queuedSent, threadId) !== queuedJson;
      if (queuedChanged) cacheSet(queuedSent, threadId, queuedJson);

      const lastFreshId = fresh.at(-1)?.id;
      const durableCommit = settled && fresh.length > 0;
      if (durableCommit) {
        cacheDelete(ephemeralSentEntry, threadId);
        cacheDelete(lastProcessedRaw, threadId);
      } else {
        if (lastFreshId !== undefined) cacheSet(ephemeralSentEntry, threadId, lastFreshId);
        if (!settled) cacheSet(lastProcessedRaw, threadId, view.entries);
      }

      const spoke = fresh.some((entry) =>
        (entry.model ?? []).some((m) => m.role === "assistant" && inputText(m.content).trim().length > 0),
      );
      if (spoke) yield* guards.noteSpoke(sessionId);
      const streamingMsg = stampLiveMessage(threadId, live?.generation?.message ?? null);
      if (streamingMsg && inputText(streamingMsg.content).trim().length > 0) yield* guards.noteSpoke(sessionId);

      if (streamingPending.has(threadId) && (fresh.length > 0 || (liveChanged && (logged === null || logged.run === undefined)))) {
        yield* flushStreaming(threadId);
      }

      yield* change(
        threadId,
        {
          ...(fresh.length ? { entries: fresh.map(omitOversizedLiveToolResults) } : {}),
          ...(liveChanged ? { live: logged } : {}),
          ...(observed.length ? { steps: observed } : {}),
          ...(queuedChanged ? { queued } : {}),
          ...(placed.length ? { placed } : {}),
        },
        durableCommit ? lastFreshId : undefined,
        durableCommit,
      );
      yield* queueStreaming(threadId, streamingMsg);
    });

    const reconcileView = (sessionId: string, value: ConversationView) =>
      onView(sessionId, value).pipe(
        Effect.andThen(observer(sessionId, value)),
        Effect.catchCause(
          Effect.fnUntraced(function* (cause) {
            if (Cause.hasInterruptsOnly(cause)) return yield* Effect.interrupt;
            const failure = Cause.squash(cause);
            yield* state.warn(`watch:${sessionId}`, `onView failed for session ${sessionId}`, failure);
            yield* change(yield* threadOf(sessionId), { error: failure instanceof Error ? failure.message : String(failure) }, undefined, true);
          }),
        ),
      );

    const isWatchOpen = (watch: ConversationWatch | undefined): watch is ConversationWatch =>
      watch !== undefined && !closedWatches.has(watch);

    const forget = (sessionId: string, watch: ConversationWatch) => {
      closedWatches.add(watch);
      if (activeWatches.get(sessionId) === watch) {
        activeWatches.delete(sessionId);
        watchThreads.delete(sessionId);
      }
    };

    /** Re-attaches a watch that ended while its session still runs or is viewed. */
    const rearm = Effect.fnUntraced(function* (sessionId: string, what: string) {
      if (!state.runningSessions.has(sessionId) && !(yield* viewed(sessionId))) return;
      yield* fork(
        ensureSessionWatch(sessionId, { reconcileInitial: true }).pipe(
          Effect.catch((cause) => state.warn(`watch-rearm:${sessionId}`, `failed to re-arm ${what} for ${sessionId}`, cause)),
        ),
      );
    });

    const handleCall = (sessionId: string, watch: ConversationWatch, call: WatchCall<ConversationView>) =>
      call.kind === "value"
        ? reconcileView(sessionId, call.value)
        : Effect.gen(function* () {
            forget(sessionId, watch);
            yield* fork(Effect.promise(() => watch.stop().catch(() => undefined)));
            yield* change(yield* threadOf(sessionId), { error: String(call.error) }, undefined, true);
            yield* rearm(sessionId, "watch");
          });

    /**
     * Opens a session's watch. Its calls are handled in order, one at a time as pi expects, by a fiber the hub owns; the
     * queue is made on that fiber, so a call wakes it through the hub's scheduler.
     */
    const openWatch = Effect.fnUntraced(function* (sessionId: string) {
      const watch = yield* pi(() => harness.session(sessionId).watch());
      watchThreads.set(sessionId, yield* threadOf(sessionId));
      activeWatches.set(sessionId, watch);
      yield* fork(
        Effect.gen(function* () {
          const calls = yield* Queue.unbounded<HeldCall, Cause.Done>();
          yield* fork(
            Effect.gen(function* () {
              const end = yield* Effect.promise(() => watch.closed);
              forget(sessionId, watch);
              Queue.endUnsafe(calls);
              if (end.kind !== "stopped") yield* rearm(sessionId, "closed watch");
            }),
          );
          watch.start((call) => new Promise<void>((handled) => Queue.offerUnsafe(calls, { call, handled })));
          yield* Stream.runForEach(Stream.fromQueue(calls), ({ call, handled }) =>
            survive(handleCall(sessionId, watch, call), `watch:${sessionId}`, `watch call failed for session ${sessionId}`).pipe(
              Effect.ensuring(Effect.sync(handled)),
            ),
          );
        }),
      );
    });

    const reconcileCurrent = (sessionId: string) =>
      Effect.suspend(() => {
        const current = activeWatches.get(sessionId);
        return isWatchOpen(current) ? reconcileView(sessionId, current.value) : Effect.void;
      });

    const ensureSessionWatch: StreamHub["Service"]["ensureSessionWatch"] = Effect.fn("StreamHub.ensureSessionWatch")(function* (
      sessionId: string,
      opts?: { readonly reconcileInitial?: boolean },
    ) {
      const existing = activeWatches.get(sessionId);
      if (existing) {
        if (isWatchOpen(existing)) {
          if (opts?.reconcileInitial) yield* reconcileView(sessionId, existing.value);
          return;
        }
        activeWatches.delete(sessionId);
        watchThreads.delete(sessionId);
      }
      const inflight = watchStarting.get(sessionId);
      if (inflight) {
        yield* Deferred.await(inflight);
        if (opts?.reconcileInitial) yield* reconcileCurrent(sessionId);
        return;
      }
      const started = yield* Deferred.make<void, PiError>();
      watchStarting.set(sessionId, started);
      const opened = yield* Effect.exit(openWatch(sessionId));
      watchStarting.delete(sessionId);
      yield* Deferred.done(started, opened);
      if (Exit.isFailure(opened)) return yield* opened;
      if (opts?.reconcileInitial) yield* reconcileCurrent(sessionId);
    });

    const stopSessionWatch = Effect.fn("StreamHub.stopSessionWatch")(function* (sessionId: string) {
      watchThreads.delete(sessionId);
      const watch = activeWatches.get(sessionId);
      if (watch) {
        activeWatches.delete(sessionId);
        yield* pi(() => watch.stop()).pipe(Effect.catch((cause) => state.warn(`watch-stop:${sessionId}`, "watch.stop failed", cause)));
      }
      // Callers only stop watches when idle/unsubscribed; drop the per-thread
      // caches so nothing stale survives into the next watch.
      yield* releaseThreadState(sessionId);
    });

    /** Sessions are announced by their thread ids; a read never creates a thread row to translate one. */
    const publicPayload = Effect.fnUntraced(function* (payload: unknown) {
      if (!payload || typeof payload !== "object" || !("sessionId" in payload)) return payload;
      const sessionId = (payload as { sessionId: unknown }).sessionId;
      if (typeof sessionId !== "string" || isThreadId(sessionId)) return payload;
      return { ...payload, sessionId: (yield* threads.threadOfSession(sessionId)) ?? sessionId };
    });

    const announce = Effect.fn("StreamHub.announce")(function* (event: string, payload: unknown) {
      appSeq += 1;
      const normalized = yield* publicPayload(payload);
      const listening = ctx.getWebSockets().flatMap((ws) => {
        const { appSubIds } = readAttachment(ws);
        return appSubIds.length === 0 ? [] : [{ ws, appSubIds }];
      });
      if (listening.length === 0) return;
      const encodedValues = yield* encodeJson([{ seq: appSeq, event, payload: normalized === undefined ? null : normalized }]);
      for (const { ws, appSubIds } of listening) {
        for (const requestId of appSubIds) safeSend(ws, encodeChunkPreSerialized(requestId, encodedValues));
      }
    });

    const restoreSubscribedWatches = Effect.gen(function* () {
      yield* seedFromSockets();
      const subscribed = new Map<string, boolean>();
      for (const ws of ctx.getWebSockets()) {
        for (const sub of readAttachment(ws).chatSubs) {
          subscribed.set(sub.threadId, (subscribed.get(sub.threadId) ?? false) || sub.seenSeq > 0);
        }
      }
      yield* Effect.forEach(
        subscribed,
        ([threadId, hadSeenSeq]) =>
          Effect.gen(function* () {
            const sessionId = yield* threads.session(threadId);
            if (!sessionId) return;
            yield* ensureSessionWatch(sessionId, { reconcileInitial: true }).pipe(
              Effect.andThen(
                hadSeenSeq && !state.runningSessions.has(sessionId) ? announce("session.status", { sessionId, busy: false }) : Effect.void,
              ),
              Effect.catch((cause) => state.warn(`restoreWatch:${sessionId}`, `failed to restore watch for ${sessionId}`, cause)),
            );
          }),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.withSpan("StreamHub.restoreSubscribedWatches"));

    const snapshotFor = Effect.fnUntraced(function* (threadId: string, preserveSharedBaselines: boolean) {
      yield* seedFromSockets();
      const session = yield* threads.session(threadId);
      let live: LiveState | null = null;
      let rawEntries: readonly { readonly id: unknown }[] = [];
      let queued: QueuedSend[] = [];
      let stream = yield* chatLog.stream(threadId);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const seqBefore = (yield* chatLog.stream(threadId)).seq;
        if (session !== undefined) {
          [live, rawEntries, queued] = yield* Effect.all(
            [
              conversationDoc(session, "pi.live").pipe(
                Effect.map((doc) => (doc as LiveState | undefined) ?? null),
                Effect.orElseSucceed(() => null),
              ),
              pi(() => harness.session(session).messages()).pipe(Effect.orElseSucceed((): readonly { readonly id: unknown }[] => [])),
              queuedSends(session).pipe(Effect.orElseSucceed((): QueuedSend[] => [])),
            ],
            { concurrency: "unbounded" },
          );
        }
        yield* flushStreaming(threadId);
        stream = yield* chatLog.stream(threadId);
        if (stream.seq === seqBefore) break;
      }

      const window = publicWindow(rawEntries);
      const stamped = stampLiveMessage(threadId, live?.generation?.message ?? null);
      const logged = loggedLive(live);
      if (logged === null || logged.run === undefined) yield* chatLog.markSent(threadId, window.entries.at(-1)?.id);

      const hasBaseline = preserveSharedBaselines && cacheGet(liveSent, threadId) !== undefined;
      const streaming = hasBaseline ? (cacheGet(streamingEmitted, threadId)?.message ?? stamped) : stamped;
      if (!hasBaseline) {
        cacheDelete(lastProcessedRaw, threadId);
        cacheSet(liveSent, threadId, liveMarker(logged));
        cacheSet(streamingEmitted, threadId, { message: streaming, blockLengths: streaming ? blockLengthsOf(streaming) : [] });
      }
      const pendingOAuth = session === undefined ? null : pendingOAuthForSession(sql, session);
      const snapshot: ChatSnapshot = {
        type: "snapshot",
        streamId: stream.streamId,
        seq: stream.seq,
        entries: window.entries,
        window: { hasOlder: window.hasOlder, oldestCursor: window.oldestCursor },
        live: logged,
        streaming,
        rev: cacheGet(revisions, threadId) ?? 0,
        steps: session === undefined ? [] : Object.values(yield* steps.list(session)),
        queued,
        placed: [],
        ...(pendingOAuth ? { pendingOAuth } : {}),
      };
      return snapshot;
    });

    const isPendingSubscribe = (ws: WebSocket, requestId: RpcRequestId) => pendingSubscribes.get(ws)?.has(requestId) ?? false;

    const subscribeChat = Effect.fn("StreamHub.subscribeChat")(function* (ws: WebSocket, requestId: RpcRequestId, payload: ChatSubscribePayload) {
      yield* seedFromSockets();
      const held = pendingSubscribes.get(ws) ?? new Set<RpcRequestId>();
      pendingSubscribes.set(ws, held);
      held.add(requestId);
      const subscribe = Effect.gen(function* () {
        const asked = payload.sessionId ?? ROOT_SESSION;
        const threadId = isThreadId(asked) ? asked : yield* threadOf(asked);
        const session = yield* threads.session(threadId);
        const watchWasLive = session === undefined || isWatchOpen(activeWatches.get(session));

        // Attach the watch BEFORE reading the snapshot so zero commits can slip through between snapshot and live tail.
        // After an eviction the watch first reconciles: whatever pi committed while nothing watched is logged as
        // updates, so the persisted log covers the chat again and a client's cursor can resume from it (contract C4).
        if (session !== undefined && !watchWasLive) {
          yield* ensureSessionWatch(session, { reconcileInitial: true });
          if (!isPendingSubscribe(ws, requestId) || ws.readyState !== 1) return;
        }

        const resumed =
          payload.streamId !== undefined && payload.seq !== undefined && (yield* chatLog.replayable(threadId, payload.streamId, payload.seq));
        const snapshot = resumed ? undefined : yield* snapshotFor(threadId, watchWasLive);
        if (!isPendingSubscribe(ws, requestId) || ws.readyState !== 1) return;

        const from = resumed ? payload.seq! : snapshot!.seq;
        const updates = (yield* chatLog.after(threadId, from)).map((update) =>
          update.entries ? { ...update, entries: update.entries.map(omitToolBodies) } : update,
        );
        const lastSeq = updates.at(-1)?.seq ?? from;
        const activeStreaming = resumed ? (cacheGet(streamingEmitted, threadId)?.message ?? null) : null;
        const currentRev = cacheGet(revisions, threadId) ?? 0;
        const seenRev = snapshot !== undefined ? snapshot.rev : activeStreaming !== null ? currentRev : 0;
        const initial: ChatEvent[] = [
          ...(snapshot === undefined ? [] : [snapshot]),
          ...updates,
          ...(activeStreaming !== null ? [{ type: "streaming" as const, seq: lastSeq, rev: currentRev, message: activeStreaming }] : []),
          { type: "synced", seq: lastSeq, ...(resumed && session !== undefined ? { pendingOAuth: pendingOAuthForSession(sql, session) } : {}) },
        ];
        // Only advance seen cursors and persist the attachment once the initial
        // snapshot frame actually went out; a failed send must not make the
        // socket look caught-up on events it never received.
        if (!safeSend(ws, encodeChunk(requestId, initial))) return;

        const attachment = readAttachment(ws);
        const chatSubs = [
          ...attachment.chatSubs.filter((sub) => sub.requestId !== requestId && sub.threadId !== threadId),
          { requestId, threadId, seenSeq: lastSeq, seenRev },
        ];
        writeAttachment(ws, { ...attachment, chatSubs });

        if (session !== undefined) yield* ensureSessionWatch(session);
      });
      yield* subscribe.pipe(Effect.ensuring(Effect.sync(() => pendingSubscribes.get(ws)?.delete(requestId))));
    });

    const stopIdleWatch: StreamHub["Service"]["stopIdleWatch"] = Effect.fn("StreamHub.stopIdleWatch")(function* (sessionId: string) {
      if (state.runningSessions.has(sessionId) || state.queuedSessions.has(sessionId) || state.wakingSessions.has(sessionId)) return;
      if (yield* viewed(sessionId)) return;
      yield* stopSessionWatch(sessionId);
    });

    yield* (yield* DomainEvents).listen(announce);

    return StreamHub.of({
      restoreSubscribedWatches,
      clearLiveSent: Effect.fn("StreamHub.clearLiveSent")((threadId: string) => Effect.sync(() => void cacheDelete(liveSent, threadId))),
      releaseThreadState,
      watchers: Effect.sync(() => ctx.getWebSockets().length),
      viewed,
      ensureSessionWatch,
      stopSessionWatch,
      stopIdleWatch,
      change,
      onView,
      queueStreaming,
      flushStreaming,
      conversationDoc,
      queuedSends,
      announceQueue,
      announce,
      subscribeChat,
      subscribeEvents: Effect.fn("StreamHub.subscribeEvents")((ws: WebSocket, requestId: RpcRequestId) =>
        Effect.sync(() => subscribeAppEvents(ws, requestId, appSeq)),
      ),
      unsubscribeSocket: Effect.fn("StreamHub.unsubscribeSocket")(function* (ws: WebSocket, requestId: RpcRequestId) {
        const removed = yield* Effect.sync(() => {
          pendingSubscribes.get(ws)?.delete(requestId);
          return unsubscribe(ws, requestId);
        });
        for (const threadId of new Set(removed)) {
          if (hasThreadViewer(threadId)) continue;
          const sessionId = yield* threads.session(threadId);
          if (sessionId !== undefined) {
            yield* stopIdleWatch(sessionId);
            continue;
          }
          if (!activeThreadKeys().has(threadId)) releaseHeavyThreadCaches(threadId);
        }
        return removed;
      }),
      observeRuns: Effect.fn("StreamHub.observeRuns")((next: RunViewObserver) => Effect.sync(() => void (observer = next))),
    });
  }),
);
