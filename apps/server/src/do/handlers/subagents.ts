import { BUILTIN_RPC_HANDLER_TO_PACKAGE } from "@kiko/protocol/packages/builtins";
import * as Effect from "effect/Effect";
import { Threads } from "../../channels/Threads.js";
import { Subagents } from "../../runtime/Subagents.js";
import { cancelSubagentTask, DoInstance } from "../DoInstance.js";
import { asRpcFailure } from "./failure.js";
import { requireInBoxEnabled, scopeFromChannel } from "./inbox-gate.js";
import type { Payload } from "./types.js";

const SUBAGENTS_PACKAGE = BUILTIN_RPC_HANDLER_TO_PACKAGE.subagents ?? "@tock/subagents";

/** Aborts a child run in the harness; the slot is released by the caller. */
const cancelRun = Effect.fnUntraced(function* (taskId: string, conversationId: string) {
  const { harness } = yield* DoInstance;
  return yield* cancelSubagentTask(harness, taskId, conversationId).pipe(asRpcFailure);
});

export const subagentHandlers = {
  "subagent.list": Effect.fn("Rpc.subagent.list")(function* (payload: Payload<"subagent.list">) {
    const subagents = yield* Subagents;
    const threads = yield* Threads;
    if (payload.childThreadId) {
      const record = yield* subagents.getByChildThreadId(payload.childThreadId);
      const parent = yield* threads.parentOf(payload.childThreadId);
      const parentId = payload.parentThreadId ?? record?.parentThreadId ?? parent?.id;
      yield* requireInBoxEnabled(SUBAGENTS_PACKAGE, scopeFromChannel(parentId ?? payload.childThreadId));
      const list = parentId ? yield* subagents.listByParent(parentId) : record ? [record] : [];
      return { subagents: list, parent };
    }
    yield* requireInBoxEnabled(SUBAGENTS_PACKAGE, scopeFromChannel(payload.parentThreadId));
    if (payload.parentThreadId) {
      return {
        subagents: yield* subagents.listByParent(payload.parentThreadId),
        parent: yield* threads.parentOf(payload.parentThreadId),
      };
    }
    return { subagents: [], parent: null };
  }),
  "subagent.stop": Effect.fn("Rpc.subagent.stop")(function* (payload: Payload<"subagent.stop">) {
    const subagents = yield* Subagents;
    const slot = yield* subagents.getByTaskId(payload.taskId);
    yield* requireInBoxEnabled(SUBAGENTS_PACKAGE, scopeFromChannel(slot?.parentThreadId));
    const active = slot !== undefined && (slot.status === "queued" || slot.status === "running");
    if (active) {
      yield* cancelRun(payload.taskId, slot.conversationId);
      yield* subagents.release(payload.taskId, { status: "cancelled", summary: "Stopped by user" });
    }
    return { stopped: active, taskId: payload.taskId };
  }),
  "subagent.stopAll": Effect.fn("Rpc.subagent.stopAll")(function* (
    payload: Payload<"subagent.stopAll">,
  ) {
    yield* requireInBoxEnabled(SUBAGENTS_PACKAGE, scopeFromChannel(payload.parentThreadId));
    const subagents = yield* Subagents;
    const active = yield* subagents.listActiveByParent(payload.parentThreadId);
    for (const sub of active) {
      yield* cancelRun(sub.taskId, sub.conversationId);
      yield* subagents.release(sub.taskId, { status: "cancelled", summary: "Stopped by user" });
    }
    return { stoppedIds: active.map((s) => s.taskId) };
  }),
};
