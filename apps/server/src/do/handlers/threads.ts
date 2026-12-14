import * as Effect from "effect/Effect";
import { Threads } from "../../channels/Threads.js";
import { DomainEvents } from "../../platform/DomainEvents.js";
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
    const threads = yield* Threads;
    const sessionId = yield* threads.session(payload.threadId);
    const runs = yield* RunState;
    yield* runs.clearRunContext(payload.threadId);
    if (sessionId) yield* runs.clearRunContext(sessionId);
    // Release before removing the row so stream caches keyed by the session/thread ids are dropped with the thread.
    yield* (yield* StreamHub).releaseThreadState(sessionId ?? payload.threadId);
    return { deleted: yield* threads.remove(payload.threadId) };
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
};
