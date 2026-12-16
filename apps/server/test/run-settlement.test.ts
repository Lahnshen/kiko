import type { ConversationView } from "@earendil-works/pi-durable";
import { env as testEnv, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { Routines } from "../src/automation/Routines.js";
import { Threads, layer as threadsLayer } from "../src/channels/Threads.js";
import { DoInstance } from "../src/do/DoInstance.js";
import { DoState } from "../src/do/DoState.js";
import { McpIdle } from "../src/do/McpIdle.js";
import * as RunSettlement from "../src/do/RunSettlement.js";
import { SessionOps } from "../src/do/SessionOps.js";
import { clearMetaCache, settledTurnMarker } from "../src/do/session-meta.js";
import { StreamHub } from "../src/do/StreamHub.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { DoTasks } from "../src/platform/DoTasks.js";
import { DomainEvents } from "../src/platform/DomainEvents.js";
import { Guards } from "../src/runtime/Guards.js";
import { Subagents } from "../src/runtime/Subagents.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { doState } from "./support/hub-fakes.js";

const env = testEnv as unknown as WorkerEnv;

function installWriteMeter(sql: SqlStorage) {
  const original = sql.exec.bind(sql);
  let calls: { query: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    calls.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    rowsWritten: () => calls.reduce((sum, { cursor }) => sum + cursor.rowsWritten, 0),
    queries: () => calls.map(({ query, cursor }) => ({ query, rowsWritten: cursor.rowsWritten })),
    reset: () => {
      calls = [];
    },
    restore: () => {
      sql.exec = original;
    },
  };
}

function settlement(opts: {
  readonly sql?: SqlStorage;
  readonly messages: () => Promise<unknown[]>;
  readonly subagent?: { taskId: string; status: string };
  readonly realThreads?: boolean;
}) {
  const warnings: string[] = [];
  const progress: Array<{ taskId: string; text: string; kind: string }> = [];
  const announced: string[] = [];
  const notified: Array<{ title: string; body: string }> = [];
  const consolidated: string[] = [];
  const domainEvents: Array<{ domain: string; action: string; id?: string }> = [];
  const storageLayer = Layer.succeed(DoStorage, { sql: opts.sql ?? {} } as never);
  const eventsLayer = Layer.succeed(DomainEvents, {
    changed: (domain: string, detail: { action: string; id?: string }) =>
      Effect.sync(() => void domainEvents.push({ domain, ...detail })),
  } as never);
  const threadServiceLayer = opts.realThreads
    ? threadsLayer.pipe(Layer.provide(storageLayer), Layer.provide(eventsLayer))
    : Layer.succeed(Threads, { threadOfSession: () => Effect.undefined, replied: () => Effect.succeed(null) } as never);
  const layer = RunSettlement.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        storageLayer,
        Layer.succeed(
          DoInstance,
          DoInstance.of({
            ctx: {} as never,
            harness: { session: () => ({ messages: opts.messages }) } as never,
            lifecycle: { start: async () => undefined },
            owner: () => "o",
          }),
        ),
        Layer.succeed(DoState, doState(warnings)),
        Layer.succeed(StreamHub, {
          observeRuns: () => Effect.void,
          announce: (event: string) => Effect.sync(() => void announced.push(event)),
          stopIdleWatch: () => Effect.void,
          viewed: () => Effect.succeed(false),
          watchers: Effect.succeed(0),
        } as never),
        threadServiceLayer,
        Layer.succeed(Guards, { noteSpoke: () => Effect.void, startTurn: () => Effect.void } as never),
        Layer.succeed(Subagents, {
          getByConversationId: () => Effect.succeed(opts.subagent),
          updateProgress: (taskId: string, text: string, kind: string) => Effect.sync(() => void progress.push({ taskId, text, kind })),
        } as never),
        Layer.succeed(Routines, { settleByOperationOrSession: () => Effect.undefined } as never),
        Layer.succeed(SessionOps, {
          notifyOwner: (title: string, body: string) => Effect.sync(() => void notified.push({ title, body })),
          consolidateMemory: (sessionId: string) => Effect.sync(() => void consolidated.push(sessionId)),
        } as never),
        Layer.succeed(DoTasks, { fork: <A, E>(effect: Effect.Effect<A, E>) => Effect.asVoid(effect) } as never),
        Layer.succeed(McpIdle, { schedule: Effect.void, cancel: Effect.void } as never),
      ),
    ),
  );
  const observe = (sessionId: string, view: ConversationView) =>
    Effect.runPromise(RunSettlement.RunSettlement.use((runs) => runs.observe(sessionId, view)).pipe(Effect.provide(layer)));
  return { warnings, announced, notified, consolidated, domainEvents, progress, observe, threadServiceLayer };
}

const idle = { docs: { "pi.live": {} } } as unknown as ConversationView;
const turn = [
  { id: "e1", model: [{ role: "user", content: "summarize the report", timestamp: 1 }] },
  { id: "e2", model: [{ role: "assistant", content: [{ type: "text", text: "Revenue rose 4%." }], timestamp: 2 }] },
];

describe("settling a finished turn", () => {
  it("warns when the transcript cannot be read, and settles nothing", async () => {
    const run = settlement({ messages: () => Promise.reject(new Error("transcript unreadable")) });
    await run.observe("s1", idle);
    expect(run.announced).toEqual(["session.status"]);
    expect(run.warnings).toEqual([expect.stringContaining("s1")]);
    expect(run.notified).toEqual([]);
  });

  it("tells the owner about a finished turn once, even when a fresh instance reconciles it again after hibernation", async () => {
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName("run-settlement-once@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const before = settlement({ sql: state.storage.sql, messages: async () => turn });
      await before.observe("s7", idle);
      expect(before.notified).toEqual([{ title: expect.any(String), body: "Revenue rose 4%." }]);
      const after = settlement({ sql: state.storage.sql, messages: async () => turn });
      await after.observe("s7", idle);
      expect(after.notified).toEqual([]);
      const nextTurn = settlement({ sql: state.storage.sql, messages: async () => [...turn, { id: "e3", model: [{ role: "assistant", content: [{ type: "text", text: "Costs fell." }], timestamp: 3 }] }] });
      await nextTurn.observe("s7", idle);
      expect(nextTurn.notified).toEqual([{ title: expect.any(String), body: "Costs fell." }]);
    });
  });

  it("folds settled_marker into tock_threads with zero tock_meta writes and deduplicates notifications and consolidations across restarts", async () => {
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName("run-settlement-folded@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const tenMessages = Array.from({ length: 5 }, (_, i) => [
        { id: `u${i + 1}`, model: [{ role: "user", content: `question ${i + 1}`, timestamp: i * 2 + 1 }] },
        { id: `a${i + 1}`, model: [{ role: "assistant", content: [{ type: "text", text: `answer ${i + 1}` }], timestamp: i * 2 + 2 }] },
      ]).flat();

      const first = settlement({ sql, messages: async () => tenMessages, realThreads: true });
      await Effect.runPromise(Threads.use((t) => t.bind("chat-fold", "sess-fold")).pipe(Effect.provide(first.threadServiceLayer)));

      const meter = installWriteMeter(sql);
      try {
        await first.observe("sess-fold", idle);
        expect(first.notified).toEqual([{ title: expect.any(String), body: "answer 5" }]);
        expect(first.consolidated).toEqual(["sess-fold"]);
        expect(meter.queries().filter((q) => q.rowsWritten > 0 && q.query.includes("tock_meta"))).toEqual([]);
        expect(meter.queries().filter((q) => q.rowsWritten > 0 && q.query.includes("UPDATE tock_threads"))).toHaveLength(1);
        expect(sql.exec<{ settled_marker: string | null }>("SELECT settled_marker FROM tock_threads WHERE id = 'chat-fold'").one().settled_marker).toBe("a5||10");
        expect(sql.exec("SELECT value FROM tock_meta WHERE key = 'settled_turn:sess-fold'").toArray()).toEqual([]);

        // Fresh instance reconciling the same tail writes zero rows and never re-notifies or re-consolidates.
        meter.reset();
        const afterRestart = settlement({ sql, messages: async () => tenMessages, realThreads: true });
        await afterRestart.observe("sess-fold", idle);
        expect(afterRestart.notified).toEqual([]);
        expect(afterRestart.consolidated).toEqual([]);
        expect(meter.rowsWritten()).toBe(0);

        // Next turn updates settled_marker inside the single UPDATE tock_threads with zero tock_meta reads or writes.
        meter.reset();
        const nextEntries = [
          ...tenMessages,
          { id: "a6", model: [{ role: "assistant", content: [{ type: "text", text: "follow-up" }], timestamp: 11 }] },
        ];
        const nextRun = settlement({ sql, messages: async () => nextEntries, realThreads: true });
        await nextRun.observe("sess-fold", idle);
        expect(nextRun.notified).toEqual([{ title: expect.any(String), body: "follow-up" }]);
        expect(nextRun.consolidated).toEqual([]);
        expect(meter.rowsWritten()).toBe(1);
        expect(meter.queries().filter((q) => q.query.includes("settled_turn:"))).toEqual([]);
        expect(sql.exec<{ settled_marker: string | null }>("SELECT settled_marker FROM tock_threads WHERE id = 'chat-fold'").one().settled_marker).toBe("a6||11");
      } finally {
        meter.restore();
      }
    });
  });

  it("keeps tock_meta fallback for triage sessions without touching tock_threads", async () => {
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName("run-settlement-triage@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const first = settlement({ sql, messages: async () => turn, realThreads: true });
      await first.observe("triage:morning", idle);
      expect(first.notified).toHaveLength(1);
      clearMetaCache(sql);
      expect(settledTurnMarker(sql, "triage:morning")).toBe("e2||2");

      const again = settlement({ sql, messages: async () => turn, realThreads: true });
      await again.observe("triage:morning", idle);
      expect(again.notified).toEqual([]);
    });
  });

  it("upgrades legacy tock_threads missing settled_marker and honors an existing tock_meta marker without duplicate notifications", async () => {
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName("run-settlement-legacy@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE tock_threads DROP COLUMN settled_marker");
      sql.exec("INSERT INTO tock_threads (id, session, created_at, summary_at) VALUES ('chat-legacy', 'sess-legacy', 1, 1)");
      sql.exec("INSERT INTO tock_meta (key, value) VALUES ('settled_turn:sess-legacy', 'e2||2')");

      const reconciled = settlement({ sql, messages: async () => turn, realThreads: true });
      await reconciled.observe("sess-legacy", idle);
      expect(reconciled.notified).toEqual([]);
      expect(sql.exec<{ settled_marker: string | null }>("SELECT settled_marker FROM tock_threads WHERE id = 'chat-legacy'").one().settled_marker).toBe("e2||2");
    });
  });

  it("skips no-op Threads.write updates and bounds Threads.autoSettle to 50 rows per sweep", async () => {
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName("threads-noop-autosettle@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const run = settlement({ sql, messages: async () => [], realThreads: true });
      const runThreads = <A>(fn: (t: Threads["Service"]) => Effect.Effect<A>) =>
        Effect.runPromise(Threads.use(fn).pipe(Effect.provide(run.threadServiceLayer)));

      await runThreads((t) => t.bind("chat-noop", "sess-noop"));
      await runThreads((t) => t.update("chat-noop", { title: "Quarterly Review", folder: "work" }));

      const meter = installWriteMeter(sql);
      try {
        run.domainEvents.length = 0;
        const same = await runThreads((t) => t.update("chat-noop", { title: " Quarterly Review ", folder: "work", archived: false }));
        expect(same.title).toBe("Quarterly Review");
        expect(meter.rowsWritten()).toBe(0);
        expect(run.domainEvents).toEqual([]);
      } finally {
        meter.restore();
      }

      const oldCreated = 1_000;
      for (let i = 0; i < 65; i++) {
        sql.exec(
          "INSERT INTO tock_threads (id, session, created_at, updated_at, summary_at) VALUES (?, ?, ?, ?, ?)",
          `chat-old-${String(i).padStart(3, "0")}`,
          `sess-old-${i}`,
          oldCreated,
          oldCreated,
          oldCreated,
        );
      }
      const futureNow = oldCreated + 30 * 24 * 60 * 60 * 1_000;
      const firstSweep = await runThreads((t) => t.autoSettle(futureNow, () => false));
      expect(firstSweep).toHaveLength(50);
      const secondSweep = await runThreads((t) => t.autoSettle(futureNow, () => false));
      expect(secondSweep.length).toBeGreaterThanOrEqual(15);
    });
  });
});

describe("a running subagent's progress line", () => {
  const view = (live: unknown, entries: unknown[] = []) => ({ docs: { "pi.live": live }, entries }) as unknown as ConversationView;
  const progressOf = async (live: unknown, entries: unknown[] = []) => {
    const run = settlement({ messages: async () => [], subagent: { taskId: "task-1", status: "running" } });
    await run.observe("sub-1", view(live, entries));
    return run.progress;
  };

  it("names the running tool in words, with the arguments it was called with", async () => {
    const live = {
      run: {},
      tools: [{ callId: "a", name: "memory_search", status: "done" }, { callId: "b", name: "memory_search", status: "running" }],
      generation: { message: { content: [{ type: "toolCall", id: "b", arguments: { query: "invoices" } }] } },
    };
    expect(await progressOf(live)).toEqual([{ taskId: "task-1", text: "Searching memory for invoices", kind: "tool" }]);
  });

  it("finds a pending tool's arguments in the transcript once the generation moved on, and names an unknown tool as is", async () => {
    const pending = { run: {}, tools: [{ callId: "c", name: "memory_search", status: "pending" }], generation: { message: { content: [] } } };
    const entries = [{ model: [{ content: [{ type: "toolCall", id: "c", arguments: { query: "taxes" } }] }] }];
    expect(await progressOf(pending, entries)).toEqual([{ taskId: "task-1", text: "Searching memory for taxes", kind: "tool" }]);
    expect(await progressOf({ run: {}, tools: [{ callId: "d", name: "my_custom_tool", status: "running" }] })).toEqual([
      { taskId: "task-1", text: "my_custom_tool", kind: "tool" },
    ]);
  });

  it("says it is thinking, or quotes the first line of its text, cut to 120 characters", async () => {
    expect(await progressOf({ run: {}, generation: { message: { content: [{ type: "thinking", thinking: "hm" }] } } })).toEqual([
      { taskId: "task-1", text: "Thinking", kind: "thinking" },
    ]);
    expect(await progressOf({ run: {}, generation: { message: { content: [{ type: "text", text: "\n  First line  \nsecond" }] } } })).toEqual([
      { taskId: "task-1", text: "First line", kind: "text" },
    ]);
    const [long] = await progressOf({ run: {}, generation: { message: { content: [{ type: "text", text: "x".repeat(200) }] } } });
    expect(long?.text).toBe("x".repeat(120));
  });

  it("reports nothing while there is nothing to show, or once the subagent is done", async () => {
    expect(await progressOf({ run: {} })).toEqual([]);
    expect(await progressOf({ run: {}, generation: { message: { content: [{ type: "text", text: "  \n " }] } } })).toEqual([]);
    const finished = settlement({ messages: async () => [], subagent: { taskId: "task-1", status: "done" } });
    await finished.observe("sub-1", view({ run: {}, generation: { message: { content: [{ type: "thinking", thinking: "hm" }] } } }));
    expect(finished.progress).toEqual([]);
  });
});
