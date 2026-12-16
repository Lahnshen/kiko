import { MAIN_THREAD_ID } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
  listRecentChatInbox,
  listSubscriptionsForSubscriber,
  subscribeChannelRow,
  unsubscribeChannelRow,
} from "../../channels/ChannelMessaging.js";
import { Threads } from "../../channels/Threads.js";
import { DomainEvents } from "../../platform/DomainEvents.js";
import { DoStorage } from "../../platform/DoStorage.js";
import { DoState } from "../DoState.js";
import { RunState } from "../RunState.js";
import { StreamHub } from "../StreamHub.js";
import type { Payload } from "./types.js";

export const threadHandlers = {
  "thread.update": Effect.fn("Rpc.thread.update")(function* (payload: Payload<"thread.update">) {
    const threads = yield* Threads;
    const { threadId, ...patch } = payload;
    const meta = yield* threads.update(threadId, patch);
    yield* (yield* StreamHub).announce("thread.meta", { threadId, meta });
    return { threadId, meta };
  }),
  "thread.read": Effect.fn("Rpc.thread.read")(function* (payload: Payload<"thread.read">) {
    const threads = yield* Threads;
    const meta = yield* threads.read(payload.threadId, payload.at);
    if (meta) yield* (yield* StreamHub).announce("thread.meta", { threadId: payload.threadId, meta });
    return {
      threadId: payload.threadId,
      meta: meta ?? (yield* threads.meta(payload.threadId)) ?? null,
    };
  }),
  "thread.delete": Effect.fn("Rpc.thread.delete")(function* (payload: Payload<"thread.delete">) {
    if (payload.threadId === MAIN_THREAD_ID) return { deleted: false };
    const threads = yield* Threads;
    const sessionId = yield* threads.session(payload.threadId);
    const runs = yield* RunState;
    yield* runs.clearRunContext(payload.threadId);
    if (sessionId) {
      yield* runs.clearRunContext(sessionId);
      yield* runs.clearSessionAsks(sessionId);
    }
    // Release before removing the row so stream caches keyed by the session/thread ids are dropped with the thread.
    yield* (yield* StreamHub).releaseThreadState(sessionId ?? payload.threadId);
    const deleted = yield* threads.remove(payload.threadId);
    if (deleted) {
      yield* (yield* DomainEvents).announce("thread.deleted", { threadIds: [payload.threadId] });
    }
    return { deleted };
  }),
  "thread.deleteMany": Effect.fn("Rpc.thread.deleteMany")(function* (payload: Payload<"thread.deleteMany">) {
    const threads = yield* Threads;
    const runs = yield* RunState;
    const hub = yield* StreamHub;
    const deleted: string[] = [];
    const missing: string[] = [];
    const uniqueIds = Array.from(new Set(payload.threadIds));
    for (const threadId of uniqueIds) {
      if (threadId === MAIN_THREAD_ID) {
        missing.push(threadId);
        continue;
      }
      const sessionId = yield* threads.session(threadId);
      yield* runs.clearRunContext(threadId);
      if (sessionId) {
        yield* runs.clearRunContext(sessionId);
        yield* runs.clearSessionAsks(sessionId);
      }
      yield* hub.releaseThreadState(sessionId ?? threadId);
      const removed = yield* threads.remove(threadId);
      if (removed) deleted.push(threadId);
      else missing.push(threadId);
    }
    if (deleted.length > 0) {
      yield* (yield* DomainEvents).announce("thread.deleted", { threadIds: deleted });
    }
    return { deleted, missing };
  }),
  "thread.configure": Effect.fn("Rpc.thread.configure")(function* (
    payload: Payload<"thread.configure">,
  ) {
    const threads = yield* Threads;
    const events = yield* DomainEvents;
    const config = yield* threads.configureChannel(payload.threadId, payload.patch);
    const sessionId = yield* threads.session(payload.threadId);
    if (sessionId) (yield* DoState).syncedModels.delete(sessionId);
    const meta = yield* threads.meta(payload.threadId);
    if (meta) yield* (yield* StreamHub).announce("thread.meta", { threadId: payload.threadId, meta });
    yield* events.announce("thread.configured", { threadId: payload.threadId, config });
    return { ...config };
  }),
  "channel.subscriptions.list": Effect.fn("Rpc.channel.subscriptions.list")(function* (
    payload: Payload<"channel.subscriptions.list">,
  ) {
    const { sql } = yield* DoStorage;
    const threads = yield* Threads;
    const subscriber = payload.subscriberThreadId ?? MAIN_THREAD_ID;
    const subs = listSubscriptionsForSubscriber(sql, subscriber);
    const items = [];
    for (const sub of subs) {
      const meta = yield* threads.meta(sub.sourceThreadId);
      items.push({
        ...sub,
        sourceTitle: meta?.title?.trim() || (sub.sourceThreadId === MAIN_THREAD_ID ? "Yuki" : "Untitled"),
      });
    }
    return { subscriptions: items };
  }),
  "channel.subscriptions.set": Effect.fn("Rpc.channel.subscriptions.set")(function* (
    payload: Payload<"channel.subscriptions.set">,
  ) {
    const { sql } = yield* DoStorage;
    const now = yield* Clock.currentTimeMillis;
    const sub = subscribeChannelRow(sql, {
      subscriberThreadId: payload.subscriberThreadId ?? MAIN_THREAD_ID,
      sourceThreadId: payload.sourceThreadId,
      mode: payload.mode ?? "replies",
      delivery: payload.delivery ?? "wake",
      now,
    });
    yield* (yield* DomainEvents).announce("domain.changed", { domain: "channels", action: "refresh" });
    return { subscription: sub };
  }),
  "channel.subscriptions.delete": Effect.fn("Rpc.channel.subscriptions.delete")(function* (
    payload: Payload<"channel.subscriptions.delete">,
  ) {
    const { sql } = yield* DoStorage;
    const removed = unsubscribeChannelRow(
      sql,
      payload.subscriberThreadId ?? MAIN_THREAD_ID,
      payload.sourceThreadId,
    );
    yield* (yield* DomainEvents).announce("domain.changed", { domain: "channels", action: "refresh" });
    return { removed };
  }),
  "channel.inbox.list": Effect.fn("Rpc.channel.inbox.list")(function* (
    payload: Payload<"channel.inbox.list">,
  ) {
    const { sql } = yield* DoStorage;
    return { items: listRecentChatInbox(sql, payload.targetThreadId, payload.limit ?? 30) };
  }),
};
