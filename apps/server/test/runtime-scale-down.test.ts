import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { SubagentRecord } from "@kiko/protocol";
import type { TockDO } from "../src/do/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { ChatLog } from "../src/runtime/ChatLog.js";
import { Steps } from "../src/runtime/Steps.js";
import { manualClock, runtimeFor, subagentsWith, syncView } from "./support/domain.js";

const testEnv = env as unknown as Env;

const inDO = (
  name: string,
  run: (
    sql: SqlStorage,
    state: DurableObjectState,
    original: SqlStorage["exec"],
  ) => Promise<void> | void,
) =>
  runInDurableObject(
    testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)) as DurableObjectStub<TockDO>,
    async (_instance, state) => {
      const sql = state.storage.sql;
      const original = sql.exec.bind(sql);
      await run(sql, state, original);
    },
  );

const loggingSql = (sql: SqlStorage) => {
  const queries: string[] = [];
  const original = sql.exec.bind(sql);
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    queries.push(query.replace(/\s+/g, " ").trim());
    return original(query, ...bindings);
  }) as typeof sql.exec;
  return { queries, original };
};

describe("runtime scale down", () => {
  it("keeps subagent progress in memory, broadcasts throttled updates, and persists at most once per 5s", async () => {
    await inDO("runtime-scale-subagents@test", async (_sql, state, original) => {
      const { queries } = loggingSql(state.storage.sql);
      let now = Date.now();
      const T = now;
      const updates: SubagentRecord[] = [];
      const { pool } = subagentsWith(
        state,
        undefined,
        (event, payload) => {
          if (event === "subagent.updated") updates.push(payload as SubagentRecord);
        },
        manualClock(() => now),
      );

      await pool.acquire({
        taskId: "scale-task",
        callId: "call-scale",
        conversationId: "scale-conv",
        parentThreadId: "scale-parent",
        childThreadId: "scale-child",
        title: "Scale",
        prompt: "Keep streaming cheap",
      });

      const storedProgress = () =>
        (
          original(
            "SELECT progress FROM tock_subagents WHERE task_id = ?",
            "scale-task",
          ).one() as { progress: string | null }
        ).progress;

      // First progress update persists immediately (persist bucket starts empty).
      now = T;
      queries.length = 0;
      expect(pool.updateProgress("scale-task", "scan 1", "tool")?.progress).toBe("scan 1");
      expect(queries.filter((q) => /^SELECT/i.test(q))).toEqual([]);
      expect(queries.filter((q) => /^UPDATE tock_subagents SET progress/i.test(q))).toHaveLength(1);
      expect(storedProgress()).toBe("scan 1");

      // Accepted live deltas within 5s broadcast from memory without touching SQLite.
      now = T + 1_000;
      queries.length = 0;
      expect(pool.updateProgress("scale-task", "scan 2", "tool")?.progress).toBe("scan 2");
      expect(queries).toEqual([]);
      expect(storedProgress()).toBe("scan 1");

      // Callers merging live progress see the fresher value while SQLite still has the older one.
      expect(pool.getByTaskId("scale-task")?.progress).toBe("scan 2");
      expect(pool.listByParent("scale-parent")[0]?.progress).toBe("scan 2");
      expect(updates.some((record) => record.progress === "scan 2")).toBe(true);

      // Once the 5s persist window elapses, the next accepted delta writes again (still no SELECT).
      now = T + 5_000;
      queries.length = 0;
      expect(pool.updateProgress("scale-task", "scan 3", "tool")?.progress).toBe("scan 3");
      expect(queries.filter((q) => /^SELECT/i.test(q))).toEqual([]);
      expect(queries.filter((q) => /^UPDATE tock_subagents SET progress/i.test(q))).toHaveLength(1);
      expect(storedProgress()).toBe("scan 3");

      // A final unpersisted delta is flushed immediately when status transitions.
      now = T + 5_500;
      queries.length = 0;
      expect(pool.updateProgress("scale-task", "scan 4", "tool")?.progress).toBe("scan 4");
      expect(queries).toEqual([]);
      pool.release("scale-task", { status: "completed", summary: "done" });
      const finalized = original(
        "SELECT status, result, progress FROM tock_subagents WHERE task_id = ?",
        "scale-task",
      ).one() as { status: string; result: string | null; progress: string | null };
      expect(finalized).toEqual({ status: "completed", result: "done", progress: "scan 4" });
      expect(pool.updateProgress("scale-task", "ignored", "tool")).toBeUndefined();
    });
  });

  it("serves hot conversation lookups and running counts from memory without repeated SQLite access", async () => {
    await inDO("runtime-scale-subagents-hot-cache@test", async (_sql, state) => {
      const { queries } = loggingSql(state.storage.sql);
      const { pool } = subagentsWith(state);

      // First probe may read SQLite, then a normal chat conversation is remembered as a miss.
      expect(pool.getByConversationId("normal-chat")).toBeUndefined();
      queries.length = 0;
      for (let i = 0; i < 25; i += 1) {
        expect(pool.getByConversationId("normal-chat")).toBeUndefined();
      }
      expect(queries.filter((q) => /^SELECT/i.test(q))).toEqual([]);
      expect(queries).toEqual([]);

      await pool.acquire({ taskId: "hot-task", conversationId: "hot-conv" });
      queries.length = 0;
      expect(pool.runningCount()).toBe(1);
      for (let i = 0; i < 25; i += 1) {
        expect(pool.runningCount()).toBe(1);
      }
      expect(queries.filter((q) => /^SELECT/i.test(q))).toEqual([]);
      expect(queries.filter((q) => /^(INSERT|UPDATE|DELETE|REPLACE)/i.test(q))).toEqual([]);
      expect(queries).toEqual([]);
    });
  });

  it("prunes stored turns past the newest 100 and caps list reads at 100", async () => {
    await inDO("runtime-scale-steps@test", (sql, state) => {
      let clock = 1_000;
      const domain = runtimeFor(state);
      const log = syncView(domain, domain.runSync(Steps), manualClock(() => clock));
      for (let i = 1; i <= 120; i += 1) {
        clock = 1_000 + i * 100;
        log.observe("s", {
          run: {},
          generation: { message: { timestamp: i, content: [{ type: "thinking" }] } },
        });
        clock += 50;
        log.observe("s", undefined);
      }

      const count = sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM tock_turn_steps WHERE session = ?", "s")
        .one().n;
      expect(count).toBe(100);

      const listed = log.list("s");
      expect(listed["1:0"]).toBeUndefined();
      expect(listed["20:0"]).toBeUndefined();
      expect(listed["21:0"]).toBeDefined();
      expect(listed["120:0"]).toBeDefined();
      expect(Object.keys(listed)).toHaveLength(200);

      // Even if a legacy database already has more than 100 turns, list reads only the newest 100.
      for (let i = 1; i <= 150; i += 1) {
        sql.exec(
          "INSERT OR REPLACE INTO tock_turn_steps (session, turn_id, steps_json) VALUES (?, ?, ?)",
          "legacy",
          `turn-${i}`,
          JSON.stringify([
            { id: `raw-${i}`, kind: "message", startedAt: i, endedAt: i + 1, status: "done" },
          ]),
        );
      }
      const legacyDomain = runtimeFor(state);
      const legacy = syncView(
        legacyDomain,
        legacyDomain.runSync(Steps),
        manualClock(() => clock),
      ).list("legacy");
      expect(Object.keys(legacy)).toHaveLength(100);
      expect(legacy["raw-1"]).toBeUndefined();
      expect(legacy["raw-50"]).toBeUndefined();
      expect(legacy["raw-51"]).toBeDefined();
      expect(legacy["raw-150"]).toBeDefined();
    });
  });

  it("restores the last sent chat entry without a LIKE scan, even after many trailing updates", async () => {
    await inDO("runtime-scale-chatlog@test", (_sql, state, original) => {
      const { queries } = loggingSql(state.storage.sql);
      const journal = () => {
        const domain = runtimeFor(state);
        return syncView(domain, domain.runSync(ChatLog));
      };
      const entry = (id: string) => ({ id, kind: "pi.user" });

      const before = journal();
      before.append("s", { entries: [entry("e1"), entry("e2")] } as never);
      for (let i = 0; i < 20; i += 1) before.append("s", { live: null });

      queries.length = 0;
      const after = journal();
      expect(after.stream("s").sentEntry).toBe("e2");
      expect(queries.some((q) => /LIKE/i.test(q))).toBe(false);

      // markSent still persists an entry that the journal itself never recorded.
      queries.length = 0;
      const quiet = journal();
      quiet.stream("quiet");
      quiet.markSent("quiet", "e9");
      expect(
        (
          original(
            "SELECT sent_entry FROM tock_chat_streams WHERE session_id = ?",
            "quiet",
          ).one() as { sent_entry: string | null }
        ).sent_entry,
      ).toBe("e9");
      queries.length = 0;
      expect(journal().stream("quiet").sentEntry).toBe("e9");
      expect(queries.some((q) => /LIKE/i.test(q))).toBe(false);
    });
  });
});
