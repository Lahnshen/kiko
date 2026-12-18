import type { ConversationWatch } from "@earendil-works/pi-durable";
import type { AssistantMessage, ChatEvent, EntryRecord } from "@kiko/protocol";
import * as Effect from "effect/Effect";
import type { ChatLog, ChatPatch } from "../runtime/ChatLog.js";
import type { DoState } from "./DoState.js";
import { blockLengthsOf, computeStreamingDiff, type StreamingEmitted } from "./stream-diff.js";
import { broadcastChatEvent } from "./socket-subscriptions.js";
import { readAttachment } from "./ws-codec.js";

/** Coalesce streaming text deltas so bursts emit at most one frame per window with the newest text. */
const STREAMING_WINDOW_MS = 50;

/** How many idle/inactive threads keep their per-thread caches; active watches, runs and subscribed sockets are never evicted. */
const MAX_CACHED_IDLE_THREADS = 64;

export function makeStreamHubCaches({
  ctx,
  state,
  chatLog,
  activeWatches,
  closedWatches,
  watchStarting,
  watchThreads,
  fork,
  survive,
}: {
  readonly ctx: Pick<DurableObjectState, "getWebSockets">;
  readonly state: DoState["Service"];
  readonly chatLog: ChatLog["Service"];
  readonly activeWatches: ReadonlyMap<string, ConversationWatch>;
  readonly closedWatches: WeakSet<ConversationWatch>;
  readonly watchStarting: ReadonlyMap<string, unknown>;
  readonly watchThreads: ReadonlyMap<string, string>;
  readonly fork: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<void>;
  readonly survive: <A, E>(
    effect: Effect.Effect<A, E>,
    key: string,
    message: string,
  ) => Effect.Effect<void, E>;
}) {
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
  /** LRU order of threads with entries in the per-thread cache maps below; oldest first. */
  const cacheLru = new Map<string, true>();
  let seededFromSockets = false;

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

  /**
   * A side reply's text so far (null: gone), at the stream's current sequence and revision. It never takes a revision of
   * its own, so the main answer's appends stay contiguous and a client that does not know `midrun` drops the event.
   */
  const sendSideReply = Effect.fnUntraced(function* (threadId: string, operationId: string, text: string | null, done = false) {
    yield* seedFromSockets();
    const rev = cacheGet(revisions, threadId) ?? 0;
    yield* broadcast(threadId, {
      type: "streaming",
      seq: (yield* chatLog.stream(threadId)).seq,
      rev,
      midrun: { [operationId]: text },
      ...(done ? { midrunDone: [operationId] } : {}),
    });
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

  return {
    revisions,
    liveSent,
    streamingEmitted,
    submissionIds,
    streamingPending,
    queuedSent,
    ephemeralSentEntry,
    lastViewEntries,
    lastProcessedRaw,
    evictThreadCaches,
    activeThreadKeys,
    cacheGet,
    cacheSet,
    cacheDelete,
    releaseHeavyThreadCaches,
    hasThreadViewer,
    seedFromSockets,
    broadcast,
    change,
    stampLiveMessage,
    queueStreaming,
    flushStreaming,
    sendSideReply,
  };
}
