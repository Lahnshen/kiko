import * as Effect from "effect/Effect";
import { DomainEvents } from "../../platform/DomainEvents.js";
import { Deliverables } from "../../storage/Deliverables.js";
import { Tasks } from "../../storage/Tasks.js";
import { asRpcFailure } from "./failure.js";
import type { Payload } from "./types.js";

export const taskHandlers = {
  "task.list": Effect.fn("Rpc.task.list")(function* (payload: Payload<"task.list">) {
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
    const tasks = yield* Tasks;
    const events = yield* DomainEvents;
    const task = yield* tasks
      .decideByOwner(payload.taskId, payload.status)
      .pipe(asRpcFailure);
    yield* events.announce("task.updated", task);
    return task;
  }),
  "task.delete": Effect.fn("Rpc.task.delete")(function* (payload: Payload<"task.delete">) {
    const tasks = yield* Tasks;
    const events = yield* DomainEvents;
    const deleted = yield* tasks.delete(payload.taskId);
    if (deleted) yield* events.announce("domain.changed", { domain: "tasks", action: "delete", id: payload.taskId });
    return { deleted };
  }),
  "deliverable.list": Effect.fn("Rpc.deliverable.list")(function* (
    payload: Payload<"deliverable.list">,
  ) {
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
