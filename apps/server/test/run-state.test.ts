import { env as testEnv, runInDurableObject } from "cloudflare:test";
import type { TaskId } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "vitest";
import { DoInstance, type PiError } from "../src/do/DoInstance.js";
import { DoState } from "../src/do/DoState.js";
import * as RunState from "../src/do/RunState.js";
import { StreamHub } from "../src/do/StreamHub.js";
import { DoSessions } from "../src/platform/DoSessions.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { DoTasks } from "../src/platform/DoTasks.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { doState } from "./support/hub-fakes.js";

const env = testEnv as unknown as WorkerEnv;
const HOUR = 3_600_000;

const failure = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (Exit.isSuccess(exit)) throw new Error("expected a failure");
  const found = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  if (!found || found._tag !== "Fail") throw new Error(`expected a typed failure, got ${String(exit.cause)}`);
  return found.error;
};

interface Script {
  signal?: () => Promise<string>;
  failArm?: boolean;
  queued?: Array<{ operationId: string; text: string }>;
}

function harness(storage: DurableObjectStorage, script: Script = {}) {
  const calls = {
    armed: [] as Array<{ when: unknown; callback: string; idempotent?: boolean }>,
    announced: [] as Array<{ event: string; payload: unknown }>,
    watched: [] as string[],
    signals: [] as Array<{ taskId: unknown; answer: unknown }>,
    ended: [] as string[],
    continued: [] as string[],
    notified: [] as Array<{ title: string; body: string; sessionId?: string }>,
    queueAnnounced: [] as string[],
    warnings: [] as string[],
  };
  const scheduler: RunState.AskScheduler = {
    set: async (when, callback, _payload, options) => {
      if (script.failArm) throw new Error("scheduler down");
      calls.armed.push({ when, callback, idempotent: options?.idempotent });
      return { id: "job" };
    },
  };
  const layer = RunState.layer(scheduler).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DoStorage, DoStorage.of({ storage, sql: storage.sql })),
        Layer.succeed(
          DoInstance,
          DoInstance.of({
            ctx: {} as never,
            harness: {
              signal: async (taskId: unknown, _signal: unknown, _name: unknown, payload: { answer: unknown }) => {
                calls.signals.push({ taskId, answer: payload.answer });
                return (script.signal ?? (async () => "delivered"))();
              },
              session: (id: string) => ({ continue: async () => void calls.continued.push(id) }),
            } as never,
            lifecycle: { start: async () => undefined },
            owner: () => "o",
          }),
        ),
        Layer.succeed(StreamHub, {
          announce: (event: string, payload: unknown) => Effect.sync(() => void calls.announced.push({ event, payload })),
          ensureSessionWatch: (id: string) => Effect.sync(() => void calls.watched.push(id)),
          queuedSends: () => Effect.succeed(script.queued ?? []),
          announceQueue: (id: string) => Effect.sync(() => (calls.queueAnnounced.push(id), [])),
        } as never),
        Layer.succeed(DoSessions, {
          endRun: (id: string) => Effect.sync(() => void calls.ended.push(id)),
          notifyOwner: (title: string, body: string, _urgency?: string, sessionId?: string) =>
            Effect.sync(() => (calls.notified.push({ title, body, sessionId }), { delivered: true, queued: false, urgency: "normal" })),
        } as never),
        Layer.succeed(DoTasks, { fork: <A, E>(effect: Effect.Effect<A, E>) => Effect.ignore(effect) } as never),
        Layer.succeed(DoState, doState(calls.warnings)),
      ),
    ),
  );
  return { calls, layer };
}

const ask = (question: string, kind: "question" | "approval" = "question") => ({ kind, question, options: ["a", "b"] });
const task = (n: number) => n as unknown as TaskId;

async function withRunState(
  name: string,
  script: Script,
  body: (runs: RunState.RunState["Service"], calls: ReturnType<typeof harness>["calls"]) => Effect.Effect<void, RunState.NoPendingAsk | PiError>,
) {
  const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(name));
  await runInDurableObject(stub, async (_instance, state) => {
    const { calls, layer } = harness(state.storage, script);
    const runtime = ManagedRuntime.make(Layer.merge(layer, TestClock.layer()));
    try {
      await runtime.runPromise(RunState.RunState.use((runs) => body(runs, calls)));
    } finally {
      await runtime.dispose();
    }
  });
}

describe("RunState asks", () => {
  it("tracks an open ask, announces it, arms the hourly sweep, and clears it", async () => {
    await withRunState("runstate-track@test", {}, (runs, calls) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(5_000);
        yield* runs.trackAsk("s1", task(9), ask("Which branch?"));
        expect(yield* runs.getPendingAsk("s1")).toEqual({
          askId: "9",
          taskId: 9,
          ask: ask("Which branch?"),
          createdAt: 5_000,
          reminded: false,
          answered: false,
          answeredAt: null,
        });
        expect([...(yield* runs.listPendingAsks).keys()]).toEqual(["s1"]);
        expect(calls.announced).toEqual([
          {
            event: "session.needs",
            payload: {
              sessionId: "s1",
              needs: "Which branch?",
              needsKind: "question",
              pendingAsks: [
                {
                  askId: "9",
                  kind: "question",
                  question: "Which branch?",
                  options: ["a", "b"],
                  createdAt: 5_000,
                  answered: false,
                },
              ],
            },
          },
        ]);
        expect(calls.armed).toEqual([{ when: 3600, callback: "sweepStuck", idempotent: true }]);
        yield* runs.trackAsk("s1", task(9), null);
        expect(yield* runs.getPendingAsk("s1")).toBeUndefined();
        expect((yield* runs.listPendingAsks).size).toBe(0);
        expect(calls.announced.at(-1)).toEqual({ event: "session.needs", payload: { sessionId: "s1", needs: null, needsKind: null } });
        expect(calls.armed).toHaveLength(1);
      }),
    );
  });

  it("refuses an answer with no ask waiting, and fails with pi's error when the answer cannot be delivered", async () => {
    await withRunState("runstate-refuse@test", { signal: () => Promise.reject(new Error("task gone")) }, (runs) =>
      Effect.gen(function* () {
        expect(failure(yield* Effect.exit(runs.answerAsk("s1", "yes")))).toMatchObject({ _tag: "NoPendingAsk", message: "no_pending_ask" });
        yield* runs.trackAsk("s1", task(1), ask("Go?"));
        expect(failure(yield* Effect.exit(runs.answerAsk("s1", "yes")))).toMatchObject({ _tag: "PiError", message: "task gone" });
        expect((yield* runs.getPendingAsk("s1"))?.answered).toBe(false);
      }),
    );
  });

  it("delivers an answer to the waiting task, marks the ask answered and arms the wedge check", async () => {
    await withRunState("runstate-answer@test", {}, (runs, calls) =>
      Effect.gen(function* () {
        yield* runs.trackAsk("s1", task(4), ask("Ship it?", "approval"));
        yield* TestClock.setTime(42_000);
        expect(yield* runs.answerAsk("s1", "yes")).toEqual({ answered: true });
        expect(calls.watched).toEqual(["s1"]);
        expect(calls.signals).toEqual([{ taskId: 4, answer: "yes" }]);
        expect(yield* runs.getPendingAsk("s1")).toMatchObject({ answered: true, answeredAt: 42_000 });
        expect(calls.armed.at(-1)).toEqual({ when: 65, callback: "sweepAnswered", idempotent: false });
      }),
    );
    await withRunState("runstate-duplicate@test", { signal: async () => "duplicate" }, (runs) =>
      Effect.gen(function* () {
        yield* runs.trackAsk("s1", task(4), ask("Again?"));
        expect(yield* runs.answerAsk("s1", "yes")).toEqual({ answered: true });
      }),
    );
    await withRunState("runstate-undelivered@test", { signal: async () => "no-waiter" }, (runs, calls) =>
      Effect.gen(function* () {
        yield* runs.trackAsk("s1", task(4), ask("Late?"));
        expect(yield* runs.answerAsk("s1", "yes")).toEqual({ answered: false });
        expect((yield* runs.getPendingAsk("s1"))?.answered).toBe(false);
        expect(calls.armed.map((job) => job.callback)).toEqual(["sweepStuck"]);
      }),
    );
  });

  it("still answers when the scheduler cannot arm the wedge check", async () => {
    await withRunState("runstate-arm-fails@test", { failArm: true }, (runs, calls) =>
      Effect.gen(function* () {
        yield* runs.trackAsk("s1", task(4), ask("Ok?"));
        expect(yield* runs.answerAsk("s1", "yes")).toEqual({ answered: true });
        expect(calls.armed).toEqual([]);
      }),
    );
  });
});

describe("RunState sweep", () => {
  it("ends a run wedged after an answer, resumes its queued sends and re-announces the queue", async () => {
    await withRunState("runstate-wedge@test", { queued: [{ operationId: "op", text: "next" }] }, (runs, calls) =>
      Effect.gen(function* () {
        yield* runs.trackAsk("s1", task(1), ask("Go?"));
        yield* runs.answerAsk("s1", "yes");
        yield* TestClock.adjust("59 seconds");
        yield* runs.sweepStuck;
        expect(calls.ended).toEqual([]);
        yield* TestClock.adjust("2 seconds");
        yield* runs.sweepStuck;
        expect(calls.ended).toEqual(["s1"]);
        expect(calls.continued).toEqual(["s1"]);
        expect(calls.queueAnnounced).toEqual(["s1"]);
        expect(calls.armed.at(-1)).toEqual({ when: 3600, callback: "sweepStuck", idempotent: false });
      }),
    );
  });

  it("reminds the owner once after four hours and expires the ask after a day", async () => {
    await withRunState("runstate-remind@test", {}, (runs, calls) =>
      Effect.gen(function* () {
        yield* runs.trackAsk("s1", task(2), ask("Pick a date for the launch review meeting"));
        yield* TestClock.setTime(4 * HOUR - 1);
        yield* runs.sweepStuck;
        expect(calls.notified).toEqual([]);
        yield* TestClock.setTime(4 * HOUR);
        yield* runs.sweepStuck;
        yield* runs.sweepStuck;
        expect(calls.notified).toEqual([{ title: "Waiting on your answer", body: "Pick a date for the launch review meeting", sessionId: "s1" }]);
        expect((yield* runs.getPendingAsk("s1"))?.reminded).toBe(true);
        expect(calls.armed.filter((job) => job.idempotent === false)).toHaveLength(3);
        yield* TestClock.setTime(24 * HOUR);
        yield* runs.sweepStuck;
        expect(calls.signals).toEqual([{ taskId: 2, answer: "expired_no_response" }]);
        expect(yield* runs.getPendingAsk("s1")).toBeUndefined();
        const rearms = calls.armed.filter((job) => job.idempotent === false && job.callback === "sweepStuck").length;
        yield* runs.sweepStuck;
        expect(calls.armed.filter((job) => job.idempotent === false && job.callback === "sweepStuck")).toHaveLength(rearms);
      }),
    );
  });

  it("warns when it cannot re-arm itself while asks still wait", async () => {
    await withRunState("runstate-rearm-fails@test", { failArm: true }, (runs, calls) =>
      Effect.gen(function* () {
        yield* runs.trackAsk("s1", task(2), ask("Still there?"));
        yield* runs.sweepStuck;
        expect(calls.warnings).toEqual(["sweepStuck:rearm"]);
      }),
    );
  });
});

describe("RunState run context", () => {
  it("holds a turn's query in memory and persists only a visual context", async () => {
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName("runstate-context@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const read = async (sessionId: string) => {
        const runtime = ManagedRuntime.make(Layer.merge(harness(state.storage).layer, TestClock.layer()));
        try {
          return await runtime.runPromise(RunState.RunState.use((runs) => runs.readRunContext(sessionId)));
        } finally {
          await runtime.dispose();
        }
      };
      const { layer } = harness(state.storage);
      const runtime = ManagedRuntime.make(Layer.merge(layer, TestClock.layer()));
      await runtime.runPromise(
        RunState.RunState.use((runs) =>
          Effect.gen(function* () {
            expect(yield* runs.readRunContext("s1")).toEqual({ lastUserQuery: "", lastVisualContext: "", handoff: null });
            yield* runs.writeRunContext("s1", "plain question");
            expect(yield* runs.readRunContext("s1")).toEqual({ lastUserQuery: "plain question", lastVisualContext: "", handoff: null });
            yield* runs.writeRunContext("s2", "about the chart", "chart: revenue");
          }),
        ),
      );
      await runtime.dispose();
      expect(await read("s1")).toEqual({ lastUserQuery: "", lastVisualContext: "", handoff: null });
      expect(await read("s2")).toEqual({ lastUserQuery: "about the chart", lastVisualContext: "chart: revenue", handoff: null });
      const again = ManagedRuntime.make(Layer.merge(harness(state.storage).layer, TestClock.layer()));
      await again.runPromise(
        RunState.RunState.use((runs) =>
          Effect.gen(function* () {
            yield* runs.writeRunContext("s2", "no chart now");
            expect(yield* runs.readRunContext("s2")).toEqual({ lastUserQuery: "no chart now", lastVisualContext: "", handoff: null });
            yield* runs.writeRunContext("s3", "q", "v");
            yield* runs.clearRunContext("s3");
            expect(yield* runs.readRunContext("s3")).toEqual({ lastUserQuery: "", lastVisualContext: "", handoff: null });
          }),
        ),
      );
      await again.dispose();
      expect(await read("s2")).toEqual({ lastUserQuery: "", lastVisualContext: "", handoff: null });
      expect(await read("s3")).toEqual({ lastUserQuery: "", lastVisualContext: "", handoff: null });
    });
  });
});
