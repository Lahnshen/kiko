import { BUILTIN_RPC_HANDLER_TO_PACKAGE } from "@kiko/protocol/packages/builtins";
import * as Effect from "effect/Effect";
import { DomainEvents } from "../../platform/DomainEvents.js";
import { Deliverables } from "../../storage/Deliverables.js";
import { Tasks } from "../../storage/Tasks.js";
import { asRpcFailure } from "./failure.js";
import { requireInBoxEnabled, scopeFromChannel } from "./inbox-gate.js";
import type { Payload } from "./types.js";

const TASKS_PACKAGE = BUILTIN_RPC_HANDLER_TO_PACKAGE.tasks ?? "@tock/tasks";

export const taskHandlers = {
  "task.list": Effect.fn("Rpc.task.list")(function* (payload: Payload<"task.list">) {
    yield* requireInBoxEnabled(TASKS_PACKAGE, scopeFromChannel(payload.channelId));
    const tasks = yield* Tasks;
    return {
      tasks: yield* tasks.list({
        channelId: payload.channelId,
        status: payload.status,
        limit: payload.limit,
      }),
    };
  }),
  "task.decide": Effect.fn("Rpc.task.decide")(function* (payload: Payload<"task.decide">) {
    yield* requireInBoxEnabled(TASKS_PACKAGE);
    const tasks = yield* Tasks;
    const events = yield* DomainEvents;
    const task = yield* tasks
      .decideByOwner(payload.taskId, payload.status)
      .pipe(asRpcFailure);
    yield* events.announce("task.updated", task);
    return task;
  }),
  "task.delete": Effect.fn("Rpc.task.delete")(function* (payload: Payload<"task.delete">) {
    yield* requireInBoxEnabled(TASKS_PACKAGE);
    const tasks = yield* Tasks;
    const events = yield* DomainEvents;
    const deleted = yield* tasks.delete(payload.taskId);
    if (deleted) yield* events.announce("domain.changed", { domain: "tasks", action: "delete", id: payload.taskId });
    return { deleted };
  }),
  "deliverable.list": Effect.fn("Rpc.deliverable.list")(function* (
    payload: Payload<"deliverable.list">,
  ) {
    yield* requireInBoxEnabled(TASKS_PACKAGE, scopeFromChannel(payload.channelId));
    const deliverables = yield* Deliverables;
    return {
      deliverables: yield* deliverables.list({
        channelId: payload.channelId,
        taskId: payload.taskId,
        limit: payload.limit,
      }),
    };
  }),
  "deliverable.delete": Effect.fn("Rpc.deliverable.delete")(function* (
    payload: Payload<"deliverable.delete">,
  ) {
    yield* requireInBoxEnabled(TASKS_PACKAGE);
    const deliverables = yield* Deliverables;
    const events = yield* DomainEvents;
    const deleted = yield* deliverables.delete(payload.deliverableId);
    if (deleted) {
      yield* events.announce("domain.changed", {
        domain: "deliverables",
        action: "delete",
        id: payload.deliverableId,
      });
    }
    return { deleted };
  }),
};
