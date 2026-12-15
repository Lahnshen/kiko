import type { TaskId } from "@earendil-works/pi-durable";
import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { describe, expect, it } from "vitest";
import type { ThreadRow } from "../src/channels/thread-row.js";
import { Threads } from "../src/channels/Threads.js";
import { DoInstance } from "../src/do/DoInstance.js";
import { DoState } from "../src/do/DoState.js";
import * as RunState from "../src/do/RunState.js";
import * as SessionList from "../src/do/SessionList.js";
import { StreamHub } from "../src/do/StreamHub.js";
import { DoSessions } from "../src/platform/DoSessions.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { DoTasks } from "../src/platform/DoTasks.js";
import type { OwnerAsk } from "../src/runtime/tools/index.js";
import { Subagents } from "../src/runtime/Subagents.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { doState } from "./support/hub-fakes.js";

const workerEnv = env as unknown as WorkerEnv;

const inDO = (
  name: string,
  body: (state: DurableObjectState) => Promise<void>,
) =>
  runInDurableObject(workerEnv.TOCK_DO.get(workerEnv.TOCK_DO.idFromName(name)), async (_instance, state) =>
    body(state),
  );

function installMeter(sql: SqlStorage) {
  const original = sql.exec.bind(sql);
  let calls: Array<{ query: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }> = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    calls.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    reset: () => {
      calls = [];
    },
    queries: () => calls.map((entry) => entry.query),
    writes: () => calls.filter((entry) => /^(INSERT|UPDATE|DELETE)\b/i.test(entry.query)),
    rowsWritten: () => calls.reduce((sum, entry) => sum + entry.cursor.rowsWritten, 0),
    restore: () => {
      sql.exec = original as typeof sql.exec;
    },
  };
}

const task = (n: number) => n as unknown as TaskId;
const ask = (question: string, kind: OwnerAsk["kind"] = "question", oauth?: OwnerAsk["oauth"]): OwnerAsk => ({
  kind,
  question,
  options: ["a", "b"],
  ...(oauth ? { oauth } : {}),
});

function runStateHarness(storage: DurableObjectStorage, script: { signal?: () => Promise<string> } = {}) {
  const calls = {
    armed: [] as Array<{ callback: string; idempotent?: boolean }>,
    announced: [] as Array<{ event: string; payload: unknown }>,
    signals: [] as Array<{ taskId: unknown; answer: unknown }>,
    ended: [] as string[],
    watched: [] as string[],
    notified: [] as string[],
  };
  const scheduler: RunState.AskScheduler = {
    set: async (_when, callback, _payload, options) => {
      calls.armed.push({ callback, idempotent: options?.idempotent });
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
              session: (id: string) => ({ continue: async () => void calls.ended.push(id) }),
            } as never,
            lifecycle: { start: async () => undefined },
            owner: () => "o",
          }),
        ),
        Layer.succeed(StreamHub, {
          announce: (event: string, payload: unknown) => Effect.sync(() => void calls.announced.push({ event, payload })),
          ensureSessionWatch: (id: string) => Effect.sync(() => void calls.watched.push(id)),
          queuedSends: () => Effect.succeed([]),
          announceQueue: () => Effect.void,
        } as never),
        Layer.succeed(DoSessions, {
          endRun: (id: string) => Effect.sync(() => void calls.ended.push(id)),
          notifyOwner: (title: string, body: string, _urgency?: string, sessionId?: string) =>
            Effect.sync(() => {
              calls.notified.push(`${title}:${sessionId ?? ""}:${body}`);
              return { delivered: true, queued: false, urgency: "normal" };
            }),
        } as never),
        Layer.succeed(DoTasks, { fork: <A, E>(effect: Effect.Effect<A, E>) => Effect.ignore(effect) } as never),
        Layer.succeed(DoState, doState()),
      ),
    ),
  );
  return { calls, layer };
}

async function withRunState(
  storage: DurableObjectStorage,
  script: { signal?: () => Promise<string> },
  body: (runs: RunState.RunState["Service"], calls: ReturnType<typeof runStateHarness>["calls"]) => Effect.Effect<void>,
) {
  const { calls, layer } = runStateHarness(storage, script);
  const runtime = ManagedRuntime.make(layer);
  try {
    await runtime.runPromise(RunState.RunState.use((runs) => body(runs, calls)));
  } finally {
    await runtime.dispose();
  }
}

const row = (id: string, session: string): ThreadRow => ({
  id,
  session,
  meta: {
    title: null,
    titleSource: null,
    icon: null,
    tone: null,
    readAt: 0,
    pinned: false,
    pinnedAt: null,
    folder: null,
    snoozedUntil: null,
    archived: false,
    settledAt: null,
    unread: false,
    config: null,
  },
  title: "Chat",
  preview: "Preview",
  messageCount: 1,
  updatedAt: 1,
  mine: false,
});

interface ListScript {
  readonly sessions?: ReadonlyArray<{ id: string; busy: boolean }>;
  readonly rows?: readonly ThreadRow[];
  readonly heldSession?: string;
}

function sessionListHarness(storage: DurableObjectStorage, script: ListScript = {}) {
  const warnings: string[] = [];
  const state = doState(warnings);
  const calls = {
    sessionsList: 0,
    watched: [] as Array<{ session: string; reconcileInitial: boolean | undefined }>,
    repaired: [] as string[],
    autoSettle: 0,
    held: [] as boolean[],
  };
  const harness = {
    sessions: {
      list: async () => {
        calls.sessionsList += 1;
        return [...(script.sessions ?? [])];
      },
    },
    session: () => ({ messages: async () => [] }),
  };
  const layer = SessionList.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(DoStorage, DoStorage.of({ storage, sql: storage.sql })),
        Layer.succeed(
          DoInstance,
          DoInstance.of({
            ctx: {} as never,
            harness: harness as never,
            lifecycle: { start: async () => undefined },
            owner: () => "owner@test",
          }),
        ),
        Layer.succeed(DoState, state),
        Layer.succeed(StreamHub, {
          ensureSessionWatch: (session: string, opts?: { reconcileInitial?: boolean }) =>
            Effect.sync(() => void calls.watched.push({ session, reconcileInitial: opts?.reconcileInitial })),
          announce: () => Effect.void,
        } as never),
        Layer.succeed(RunState.RunState, { listPendingAsks: Effect.succeed(new Map()) } as never),
        Layer.succeed(Threads, {
          threadOfSession: (session: string) => Effect.succeed(`thread-${session}`),
          thread: (session: string) =>
            Effect.sync(() => {
              calls.repaired.push(session);
              return `thread-${session}`;
            }),
          unsummarized: () => Effect.succeed([]),
          summarize: () => Effect.void,
          markSummaryAttempted: () => Effect.void,
          autoSettle: (_now: number, held: (session: string) => boolean) =>
            Effect.sync(() => {
              calls.autoSettle += 1;
              if (script.heldSession !== undefined) calls.held.push(held(script.heldSession));
              return [];
            }),
          settledCut: () => Effect.succeed(null),
          meta: () => Effect.undefined,
          list: () => Effect.succeed([...(script.rows ?? [])]),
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
  return {
    calls,
    state,
    warnings,
    runtime,
    busySessions: () => runtime.runPromise(SessionList.SessionList.use((list) => list.busySessions)),
    list: () => runtime.runPromise(SessionList.SessionList.use((list) => list.list)),
  };
}

function seedPiTables(sql: SqlStorage): void {
  sql.exec(
    `CREATE TABLE IF NOT EXISTS pi_conversations (
      id INTEGER PRIMARY KEY,
      owner_task INTEGER,
      owner_conversation INTEGER,
      record BLOB NOT NULL
    ) STRICT`,
  );
  sql.exec(
    `CREATE TABLE IF NOT EXISTS pi_conv_state (
      conversation_id INTEGER PRIMARY KEY,
      active INTEGER NOT NULL,
      state BLOB NOT NULL
    ) WITHOUT ROWID, STRICT`,
  );
  sql.exec(
    `CREATE INDEX IF NOT EXISTS idx_pi_conv_state_active ON pi_conv_state(conversation_id) WHERE active = 1`,
  );
}

describe("RunState pending-ask fast path", () => {
  it("idle sweepStuck does one bounded probe, zero writes, no rearm, and a cached repeat touches no SQL", async () => {
    await inDO("w42-runstate-idle-sweep@test", async (state) => {
      const meter = installMeter(state.storage.sql);
      try {
        await withRunState(state.storage, {}, (runs, calls) =>
          Effect.gen(function* () {
            meter.reset();
            yield* runs.sweepStuck;
            expect(meter.rowsWritten()).toBe(0);
            expect(meter.writes()).toEqual([]);
            expect(meter.queries().filter((query) => /pending_asks/i.test(query))).toEqual([
              "SELECT 1 AS present FROM pending_asks LIMIT 1",
            ]);
            expect(meter.queries().some((query) => /^SELECT .*FROM pending_asks(?! LIMIT 1)/i.test(query))).toBe(false);
            expect(calls.armed).toEqual([]);
            expect(calls.ended).toEqual([]);
            expect(calls.notified).toEqual([]);

            meter.reset();
            yield* runs.sweepStuck;
            expect(meter.queries()).toEqual([]);
            expect(meter.rowsWritten()).toBe(0);
            expect(calls.armed).toEqual([]);
          }),
        );
      } finally {
        meter.restore();
      }
    });
  });

  it("sweepStuck with an ask that is not due yet performs zero SQLite writes and no repeat scan after caching", async () => {
    await inDO("w42-runstate-noop-active-sweep@test", async (state) => {
      const meter = installMeter(state.storage.sql);
      try {
        await withRunState(state.storage, {}, (runs, calls) =>
          Effect.gen(function* () {
            yield* runs.trackAsk("s1", task(1), ask("Still waiting?"));
            const armedAfterTrack = calls.armed.length;

            meter.reset();
            yield* runs.sweepStuck;
            expect(meter.writes()).toEqual([]);
            expect(meter.rowsWritten()).toBe(0);
            expect(calls.notified).toEqual([]);
            expect(calls.ended).toEqual([]);
            expect(calls.armed).toHaveLength(armedAfterTrack + 1);

            meter.reset();
            yield* runs.sweepStuck;
            expect(meter.queries()).toEqual([]);
            expect(meter.rowsWritten()).toBe(0);
          }),
        );
      } finally {
        meter.restore();
      }
    });
  });

  it("short-circuits OAuth waiter lookups when none exist and still rehydrates a persisted OAuth ask after a cold wake", async () => {
    await inDO("w42-runstate-oauth-fast@test", async (state) => {
      const meter = installMeter(state.storage.sql);
      try {
        await withRunState(state.storage, {}, (runs) =>
          Effect.gen(function* () {
            meter.reset();
            expect(yield* runs.resumeOAuthWaiters("srv", "connected")).toBe(0);
            expect(meter.writes()).toEqual([]);
            expect(meter.queries().filter((query) => /pending_asks/i.test(query))).toEqual([
              "SELECT 1 AS present FROM pending_asks LIMIT 1",
            ]);
          }),
        );

        await withRunState(state.storage, {}, (runs) =>
          runs.trackAsk(
            "s1",
            task(7),
            ask("Connect the server", "oauth", {
              kind: "oauth",
              serverId: "srv",
              serverName: "my-server",
              serverUrl: "https://mcp.example/mcp",
              authMode: "oauth",
            }),
          ),
        );

        await withRunState(state.storage, { signal: async () => "delivered" }, (runs, calls) =>
          Effect.gen(function* () {
            expect(yield* runs.resumeOAuthWaiters("srv", "connected")).toBe(1);
            expect(calls.signals).toEqual([{ taskId: 7, answer: "connected" }]);
            expect(yield* runs.getPendingAsk("s1")).toMatchObject({ answered: true });
          }),
        );
      } finally {
        meter.restore();
      }
    });
  });
});

describe("SessionList busy/list fast path", () => {
  it("idle cold wake checks busy without listing pi sessions and repairs missing threads boundedly in list", async () => {
    await inDO("w42-sessionlist-idle@test", async (state) => {
      const sql = state.storage.sql;
      seedPiTables(sql);
      sql.exec(
        "INSERT INTO pi_conversations (id, owner_task, owner_conversation, record) VALUES (?, NULL, NULL, ?)",
        42,
        new ArrayBuffer(0),
      );
      sql.exec("INSERT INTO pi_conv_state (conversation_id, active, state) VALUES (?, 0, ?)", 42, new ArrayBuffer(0));

      const meter = installMeter(sql);
      const list = sessionListHarness(state.storage, {
        rows: [row("t-existing", "9")],
        heldSession: "9",
      });
      try {
        meter.reset();
        const busy = await list.busySessions();
        expect([...busy]).toEqual([]);
        expect(list.calls.sessionsList).toBe(0);
        expect(list.calls.watched).toEqual([]);
        expect(list.calls.repaired).toEqual([]);
        expect(meter.queries().some((query) => /pi_conversations/i.test(query))).toBe(false);

        meter.reset();
        const listed = await list.list();
        expect(list.calls.sessionsList).toBe(0);
        expect(list.calls.repaired).toEqual(["42"]);
        expect(list.calls.autoSettle).toBe(1);
        expect(list.calls.held).toEqual([false]);
        expect(listed.threads).toHaveLength(1);
        expect(listed.threads[0]).toMatchObject({ id: "t-existing", busy: false, needs: null, needsKind: null, subagents: [] });
        expect("session" in listed.threads[0]!).toBe(false);
        const repairQuery = meter.queries().find((query) => /FROM pi_conversations c/i.test(query));
        expect(repairQuery).toContain("LIMIT ?2");
        expect(meter.queries().some((query) => /SELECT record/i.test(query))).toBe(false);
      } finally {
        await list.runtime.dispose();
      }
    });
  });

  it("still uses pi inventory and watches busy sessions when persisted or in-memory work exists", async () => {
    await inDO("w42-sessionlist-active@test", async (state) => {
      const sql = state.storage.sql;
      seedPiTables(sql);
      sql.exec(
        "INSERT INTO pi_conversations (id, owner_task, owner_conversation, record) VALUES (?, NULL, NULL, ?)",
        42,
        new ArrayBuffer(0),
      );
      sql.exec("INSERT INTO pi_conv_state (conversation_id, active, state) VALUES (?, 1, ?)", 42, new ArrayBuffer(0));

      const active = sessionListHarness(state.storage, {
        sessions: [
          { id: "42", busy: true },
          { id: "9", busy: false },
        ],
      });
      try {
        const busy = await active.busySessions();
        expect([...busy]).toEqual(["42"]);
        expect(active.calls.sessionsList).toBe(1);
        expect(active.calls.watched).toEqual([{ session: "42", reconcileInitial: true }]);
        expect(active.state.runningSessions.has("42")).toBe(true);
      } finally {
        await active.runtime.dispose();
      }

      sql.exec("UPDATE pi_conv_state SET active = 0 WHERE conversation_id = 42");
      const warm = sessionListHarness(state.storage, {
        sessions: [{ id: "9", busy: true }],
      });
      try {
        warm.state.runningSessions.add("warm");
        const busy = await warm.busySessions();
        expect(warm.calls.sessionsList).toBe(1);
        expect([...busy]).toEqual(["9"]);
        expect(warm.calls.watched).toEqual([{ session: "9", reconcileInitial: true }]);
      } finally {
        await warm.runtime.dispose();
      }
    });
  });
});
