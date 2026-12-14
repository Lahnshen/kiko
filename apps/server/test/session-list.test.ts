import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { describe, expect, it } from "vitest";
import type { SessionSummary } from "../src/channels/summary.js";
import { Threads } from "../src/channels/Threads.js";
import { DoInstance, PiError } from "../src/do/DoInstance.js";
import { DoState } from "../src/do/DoState.js";
import { RunState } from "../src/do/RunState.js";
import * as SessionList from "../src/do/SessionList.js";
import { StreamHub } from "../src/do/StreamHub.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { DoTasks } from "../src/platform/DoTasks.js";
import { Subagents } from "../src/runtime/Subagents.js";
import { doState } from "./support/hub-fakes.js";

interface Script {
  readonly inventoryUnavailable?: boolean;
  readonly sessions?: ReadonlyArray<{ id: string; busy: boolean }>;
  readonly messages?: Record<string, unknown[]>;
  readonly unreadable?: ReadonlySet<string>;
  readonly unsummarized?: ReadonlyArray<{ id: string; session: string }>;
  readonly failingWatch?: ReadonlySet<string>;
}

function makeList(script: Script) {
  let sweeps = 0;
  let queries = 0;
  const warnings: string[] = [];
  const watched: Array<{ session: string; reconcileInitial: boolean | undefined }> = [];
  const summaries = new Map<string, SessionSummary>();
  const attempted: string[] = [];
  const harness = {
    sessions: { list: async () => script.inventoryUnavailable ? Promise.reject(new Error("offline")) : script.sessions ?? [] },
    session: (id: string) => ({
      messages: () => (script.unreadable?.has(id) ? Promise.reject(new Error(`pi ${id} unreadable`)) : Promise.resolve(script.messages?.[id] ?? [])),
    }),
  };
  const layer = SessionList.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DoStorage, { sql: { exec: () => { queries++; return { toArray: () => [] }; } }, storage: {} } as never),
        Layer.succeed(DoInstance, DoInstance.of({ ctx: {} as never, harness: harness as never, lifecycle: { start: async () => undefined }, owner: () => "owner@test" })),
        Layer.succeed(DoState, doState(warnings)),
        Layer.succeed(StreamHub, {
          ensureSessionWatch: (session: string, opts?: { reconcileInitial?: boolean }) =>
            script.failingWatch?.has(session)
              ? Effect.fail(new PiError({ message: `watch ${session} failed` }))
              : Effect.sync(() => void watched.push({ session, reconcileInitial: opts?.reconcileInitial })),
          announce: () => Effect.void,
        } as never),
        Layer.succeed(RunState, { listPendingAsks: Effect.succeed(new Map()) } as never),
        Layer.succeed(Threads, {
          threadOfSession: (session: string) => Effect.succeed(`thread-${session}`),
          thread: (session: string) => Effect.succeed(`thread-${session}`),
          unsummarized: () => Effect.succeed([...(script.unsummarized ?? [])]),
          summarize: (threadId: string, summary: SessionSummary) => Effect.sync(() => void summaries.set(threadId, summary)),
          markSummaryAttempted: (threadId: string) => Effect.sync(() => void attempted.push(threadId)),
          autoSettle: () => Effect.sync(() => { sweeps++; return []; }),
          settledCut: () => Effect.succeed(null),
          meta: () => Effect.undefined,
          list: () => Effect.succeed([]),
        } as never),
        Layer.succeed(Subagents, {
          isSubagentConversation: () => Effect.succeed(false),
          listBadgesByParent: () => Effect.succeed(new Map()),
        } as never),
        Layer.succeed(DoTasks, { fork: (effect: Effect.Effect<unknown>) => Effect.asVoid(effect) } as never),
      ),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  const list = () => runtime.runPromise(SessionList.SessionList.use((service) => service.list));
  return { list, counts: () => ({ queries, sweeps }), warnings, watched, summaries, attempted };
}

const turn = (user: string, reply: string) => ({
  model: [
    { role: "user", content: user, timestamp: 1 },
    { role: "assistant", content: [{ type: "text", text: reply }], timestamp: 2 },
  ],
});

describe("SessionList.list", () => {
  it("skips auto-settlement when the busy inventory is unavailable", async () => {
    const fakes = makeList({ inventoryUnavailable: true });
    await fakes.list();
    expect(fakes.warnings).toEqual(["session.list"]);
    expect(fakes.counts().sweeps).toBe(0);
  });

  it("checks 1,000 existing sessions with one heartbeat and two batched queries", async () => {
    const fakes = makeList({ sessions: Array.from({ length: 1000 }, (_, i) => ({ id: String(i), busy: false })) });
    await fakes.list();
    expect(fakes.counts()).toEqual({ queries: 3, sweeps: 1 });
  });

  it("watches every session pi reports busy, reconciling it first, and leaves idle ones alone", async () => {
    const fakes = makeList({ sessions: [{ id: "s-busy", busy: true }, { id: "s-idle", busy: false }] });
    await fakes.list();
    expect(fakes.watched).toEqual([{ session: "s-busy", reconcileInitial: true }]);
  });

  it("warns once about a busy session whose watch fails and still answers the list", async () => {
    const fakes = makeList({ sessions: [{ id: "s-broken", busy: true }], failingWatch: new Set(["s-broken"]) });
    await expect(fakes.list()).resolves.toMatchObject({ threads: [] });
    expect(fakes.warnings).toEqual(["ensureSessionWatch:s-broken"]);
  });

  it("summarizes an unsummarized thread from its pi transcript", async () => {
    const fakes = makeList({ unsummarized: [{ id: "t1", session: "s1" }], messages: { s1: [turn("plan the trip", "Here is a plan.")] } });
    await fakes.list();
    expect(fakes.summaries.get("t1")).toMatchObject({ preview: "Here is a plan.", messageCount: 2 });
    expect(fakes.attempted).toEqual([]);
  });

  it("marks an unreadable thread's summary as attempted, with a warning, so the next list does not retry it", async () => {
    const fakes = makeList({ unsummarized: [{ id: "t2", session: "s2" }], unreadable: new Set(["s2"]) });
    await fakes.list();
    expect(fakes.summaries.size).toBe(0);
    expect(fakes.attempted).toEqual(["t2"]);
    expect(fakes.warnings).toEqual(["session.list:t2"]);
  });
});
