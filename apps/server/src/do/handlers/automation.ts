import { MAIN_THREAD_ID } from "@kiko/protocol";
import { ROOT_SESSION } from "agents/harness/pi";
import * as Effect from "effect/Effect";
import { Pipelines } from "../../automation/Pipelines.js";
import { Push } from "../../automation/Push.js";
import { Routines } from "../../automation/Routines.js";
import { Threads } from "../../channels/Threads.js";
import { DoSessions } from "../../platform/DoSessions.js";
import { DomainEvents } from "../../platform/DomainEvents.js";
import { Settings } from "../../storage/Settings.js";
import { DoInstance } from "../DoInstance.js";
import { asRpcFailure } from "./failure.js";
import type { Payload } from "./types.js";

const refreshSchedules = Effect.fnUntraced(function* (routineId: string) {
  const events = yield* DomainEvents;
  yield* events.announce("domain.changed", {
    domain: "schedules",
    action: "refresh",
    id: routineId,
  });
});

export const routineHandlers = {
  "routine.list": Effect.fn("Rpc.routine.list")(function* (_payload: Payload<"routine.list">) {
    const routines = yield* Routines;
    const { timezone } = yield* (yield* Settings).get();
    return yield* routines.listViews(timezone);
  }),
  "routine.runs": Effect.fn("Rpc.routine.runs")(function* (payload: Payload<"routine.runs">) {
    const routines = yield* Routines;
    const threads = yield* Threads;
    const runs = yield* routines.listRuns(payload.routineId, payload.limit ?? 25);
    return yield* Effect.forEach(runs, (run) =>
      Effect.map(
        run.sessionId ? threads.threadOfSession(run.sessionId) : Effect.undefined,
        (threadId) => ({
          ...run,
          threadId: run.sessionId
            ? (threadId ?? (run.sessionId === ROOT_SESSION ? MAIN_THREAD_ID : null))
            : null,
        }),
      ),
    );
  }),
  "routine.upsert": Effect.fn("Rpc.routine.upsert")(function* (payload: Payload<"routine.upsert">) {
    const routines = yield* Routines;
    const { timezone } = yield* (yield* Settings).get();
    const saved = yield* routines
      .upsert(payload.routine, timezone)
      .pipe(asRpcFailure);
    yield* refreshSchedules(saved.id);
    return yield* routines.toView(saved, timezone);
  }),
  "routine.delete": Effect.fn("Rpc.routine.delete")(function* (payload: Payload<"routine.delete">) {
    const routines = yield* Routines;
    const deleted = yield* routines.delete(payload.routineId);
    if (deleted) yield* refreshSchedules(payload.routineId);
    return { deleted };
  }),
  "routine.runNow": Effect.fn("Rpc.routine.runNow")(function* (payload: Payload<"routine.runNow">) {
    const routines = yield* Routines;
    const res = yield* routines.execute(payload.routineId, false, { manual: true });
    if (res.ran) yield* refreshSchedules(payload.routineId);
    return {
      started: res.ran,
      routineId: payload.routineId,
      ...(res.runId ? { runId: res.runId } : {}),
    };
  }),
  "routine.stopRun": Effect.fn("Rpc.routine.stopRun")(function* (
    payload: Payload<"routine.stopRun">,
  ) {
    const routines = yield* Routines;
    const run = yield* routines.getActiveRun(payload.routineId, payload.runId);
    if (!run) return { stopped: false, routineId: payload.routineId };
    if (run.sessionId) {
      const { sessionId, operationId } = run;
      const { harness } = yield* DoInstance;
      const withdrawn = operationId
        ? yield* Effect.promise(() =>
            harness.withdraw(sessionId, operationId).catch(() => false),
          )
        : false;
      if (!withdrawn) yield* (yield* DoSessions).endRun(sessionId).pipe(Effect.ignoreCause);
    }
    yield* routines.finishRun(run.id, { status: "skipped", summary: "Stopped by user" });
    yield* refreshSchedules(payload.routineId);
    return { stopped: true, routineId: payload.routineId, runId: run.id };
  }),
  "proactive.sync": Effect.fn("Rpc.proactive.sync")(function* (
    _payload: Payload<"proactive.sync">,
  ) {
    const routines = yield* Routines;
    const settings = yield* (yield* Settings).get();
    return yield* routines.syncBuiltins(settings);
  }),
};

export const pipelineHandlers = {
  "pipeline.list": Effect.fn("Rpc.pipeline.list")(function* (_payload: Payload<"pipeline.list">) {
    const pipelines = yield* Pipelines;
    return yield* pipelines.list();
  }),
  "pipeline.upsert": Effect.fn("Rpc.pipeline.upsert")(function* (
    payload: Payload<"pipeline.upsert">,
  ) {
    const pipelines = yield* Pipelines;
    return yield* pipelines.upsert(payload.pipeline).pipe(asRpcFailure);
  }),
  "pipeline.delete": Effect.fn("Rpc.pipeline.delete")(function* (
    payload: Payload<"pipeline.delete">,
  ) {
    const pipelines = yield* Pipelines;
    return { deleted: yield* pipelines.delete(payload.pipelineId) };
  }),
  "pipeline.run": Effect.fn("Rpc.pipeline.run")(function* (payload: Payload<"pipeline.run">) {
    const pipelines = yield* Pipelines;
    return yield* pipelines
      .run(payload.pipelineId, payload.input ?? "")
      .pipe(asRpcFailure);
  }),
  "pipeline.resume": Effect.fn("Rpc.pipeline.resume")(function* (
    payload: Payload<"pipeline.resume">,
  ) {
    const pipelines = yield* Pipelines;
    return yield* pipelines
      .resume(payload.runId, payload.approved ?? true, payload.note)
      .pipe(asRpcFailure);
  }),
  "pipeline.runs": Effect.fn("Rpc.pipeline.runs")(function* (payload: Payload<"pipeline.runs">) {
    const pipelines = yield* Pipelines;
    return yield* pipelines.listRuns(payload.pipelineId, payload.limit ?? 20);
  }),
};

export const pushHandlers = {
  "push.subscribe": Effect.fn("Rpc.push.subscribe")(function* (payload: Payload<"push.subscribe">) {
    const push = yield* Push;
    return yield* push.subscribe(payload.endpoint, payload.p256dh, payload.auth, payload.label);
  }),
  "push.list": Effect.fn("Rpc.push.list")(function* (payload: Payload<"push.list">) {
    const push = yield* Push;
    return { devices: yield* push.listDevices(payload.endpoint) };
  }),
  "push.unsubscribe": Effect.fn("Rpc.push.unsubscribe")(function* (
    payload: Payload<"push.unsubscribe">,
  ) {
    const push = yield* Push;
    return { deleted: yield* push.unsubscribe(payload.endpoint) };
  }),
  "notifications.list": Effect.fn("Rpc.notifications.list")(function* (
    _payload: Payload<"notifications.list">,
  ) {
    const push = yield* Push;
    return yield* push.listQueued();
  }),
  "notifications.flush": Effect.fn("Rpc.notifications.flush")(function* (
    _payload: Payload<"notifications.flush">,
  ) {
    const push = yield* Push;
    return yield* push.flush();
  }),
};
