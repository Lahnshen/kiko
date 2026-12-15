import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Notes } from "../src/memory/Notes.js";
import { Reports } from "../src/memory/Reports.js";
import { Skills } from "../src/memory/Skills.js";
import { Tasks } from "../src/storage/Tasks.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { runtimeFor } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

const inDO = (
  name: string,
  run: (domain: ReturnType<typeof runtimeFor>, state: DurableObjectState) => Promise<void> | void,
) => {
  const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => {
    await run(runtimeFor(state), state);
  });
};

interface SqlMeter {
  readonly queries: () => string[];
  readonly rowsRead: () => number;
  readonly rowsWritten: () => number;
  readonly reset: () => void;
}

function installSqlMeter(sql: SqlStorage): SqlMeter {
  const original = sql.exec.bind(sql);
  let calls: {
    query: string;
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  }[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    calls.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    queries: () => calls.map((entry) => entry.query),
    rowsRead: () => calls.reduce((sum, entry) => sum + entry.cursor.rowsRead, 0),
    rowsWritten: () => calls.reduce((sum, entry) => sum + entry.cursor.rowsWritten, 0),
    reset: () => {
      calls = [];
    },
  };
}

describe("domain stores scale-down", () => {
  it("serves warm Skills.list() calls from cache, invalidates on upsert/delete, and skips no-op writes", async () => {
    await inDO("domain-scale-skills@test", async (domain, state) => {
      const skills = domain.runSync(Skills);
      const initial = {
        name: "trip-planner",
        description: "Plans trips",
        bodyMd: "# Trip planner",
        files: { "b.md": "second", "a.md": "first" },
      };
      await domain.runPromise(skills.upsert(initial));
      const first = await domain.runPromise(skills.list());
      expect(first.map((skill) => skill.name)).toEqual(["trip-planner"]);

      const meter = installSqlMeter(state.storage.sql);
      const warm = await domain.runPromise(skills.list());
      expect(warm).toEqual(first);
      expect(meter.queries()).toEqual([]);
      expect(meter.rowsRead()).toBe(0);

      // Same fields (including the same files in a different key order) must not write.
      meter.reset();
      const noop = await domain.runPromise(
        skills.upsert({ ...initial, files: { "a.md": "first", "b.md": "second" } }),
      );
      expect(noop).toEqual(first[0]);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => /^(INSERT|UPDATE|DELETE)\b/i.test(query))).toEqual(
        [],
      );

      // A real upsert and delete must invalidate the cache so the next list sees the change.
      meter.reset();
      await domain.runPromise(skills.upsert({ ...initial, description: "Plans trips end to end" }));
      expect(meter.rowsWritten()).toBeGreaterThan(0);
      const updated = await domain.runPromise(skills.list());
      expect(updated[0]).toMatchObject({ description: "Plans trips end to end" });
      expect(
        meter
          .queries()
          .some((query) => /^SELECT .* FROM tock_skills ORDER BY name ASC LIMIT/i.test(query)),
      ).toBe(true);

      meter.reset();
      await domain.runPromise(skills.list());
      expect(meter.rowsRead()).toBe(0);

      meter.reset();
      expect(await domain.runPromise(skills.delete("trip-planner"))).toBe(true);
      expect(await domain.runPromise(skills.list())).toEqual([]);
      expect(meter.queries().some((query) => /^SELECT .* FROM tock_skills/i.test(query))).toBe(
        true,
      );
    });
  });

  it("bounds Notes list scans and skips no-op note writes and reads", async () => {
    await inDO("domain-scale-notes@test", (domain, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 800)
         INSERT INTO tock_notes (id, chat, tone, title, body, at, read)
         SELECT 'seed-' || i, 'c', 'done', 'title-' || i, 'body-' || i, i, 0 FROM n`,
      );
      const notes = domain.runSync(Notes);
      const meter = installSqlMeter(sql);

      const listed = domain.runSync(notes.list());
      expect(listed).toHaveLength(300);
      expect(listed.length).toBeLessThanOrEqual(500);
      expect(meter.queries()[0]).toMatch(/LIMIT/);
      expect(meter.rowsRead()).toBeLessThanOrEqual(500);

      const note = { id: "noop-note", chat: "c", tone: "done" as const, title: "T", body: "B" };
      expect(domain.runSync(notes.put([note]))).toHaveLength(1);
      meter.reset();
      expect(domain.runSync(notes.put([note]))).toEqual([]);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => /^(INSERT|UPDATE)\b/i.test(query))).toEqual([]);

      domain.runSync(notes.read({ chat: "c" }));
      meter.reset();
      domain.runSync(notes.read({ chat: "c" }));
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => /^UPDATE\b/i.test(query))).toEqual([]);
      domain.runSync(notes.read({ all: true }));
      meter.reset();
      domain.runSync(notes.read({ all: true }));
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => /^UPDATE\b/i.test(query))).toEqual([]);
    });
  });

  it("bounds Tasks list scans and skips no-op agent/owner updates", async () => {
    await inDO("domain-scale-tasks@test", (domain, state) => {
      const sql = state.storage.sql;
      sql.exec(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 800)
         INSERT INTO tock_tasks (id, title, description, status, channel_id, source, summary, due_at, created_at, updated_at, completed_at)
         SELECT 'seed-' || i, 'Task ' || i, '', 'to_do', 'c', 'agent', '', NULL, i, i, NULL FROM n`,
      );
      const tasks = domain.runSync(Tasks);
      const meter = installSqlMeter(sql);

      const listed = domain.runSync(tasks.list({ status: "to_do", limit: 10_000 }));
      expect(listed).toHaveLength(200);
      expect(listed.length).toBeLessThanOrEqual(500);
      expect(meter.queries()[0]).toMatch(/LIMIT/);
      expect(meter.rowsRead()).toBeLessThanOrEqual(500);

      const active = domain.runSync(tasks.list({ status: "active" }));
      expect(active.length).toBeLessThanOrEqual(500);

      const task = domain.runSync(tasks.propose({ title: "No-op task", channelId: "c" }));
      meter.reset();
      expect(domain.runSync(tasks.updateByAgent(task.id, {}))).toEqual(task);
      expect(domain.runSync(tasks.move(task.id, task.channelId))).toEqual(task);
      expect(domain.runSync(tasks.decideByOwner(task.id, task.status))).toEqual(task);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => /^UPDATE\b/i.test(query))).toEqual([]);

      meter.reset();
      const saved = domain.runSync(tasks.updateByAgent(task.id, { summary: "updated" }));
      expect(saved.summary).toBe("updated");
      expect(meter.rowsWritten()).toBeGreaterThan(0);
    });
  });

  it("skips no-op Reports.markReported writes", async () => {
    await inDO("domain-scale-reports@test", (domain, state) => {
      const reports = domain.runSync(Reports);
      const input = { key: "alert:btc-100k", summary: "BTC crossed 100k", channelId: "c" };
      const first = domain.runSync(reports.markReported(input));
      const meter = installSqlMeter(state.storage.sql);

      const second = domain.runSync(reports.markReported(input));
      expect(second).toEqual(first);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => /^(INSERT|UPDATE|DELETE)\b/i.test(query))).toEqual(
        [],
      );
      expect(domain.runSync(reports.wasReported(input.key))).toEqual(first);

      // Repeating a TTL-bearing report while it is still live is also idempotent.
      meter.reset();
      const withTtl = { ...input, key: "alert:ttl", ttlSeconds: 3600 };
      const ttlFirst = domain.runSync(reports.markReported(withTtl));
      expect(meter.rowsWritten()).toBeGreaterThan(0);
      meter.reset();
      expect(domain.runSync(reports.markReported(withTtl))).toEqual(ttlFirst);
      expect(meter.rowsWritten()).toBe(0);

      meter.reset();
      const changed = domain.runSync(reports.markReported({ ...input, summary: "Changed" }));
      expect(changed.summary).toBe("Changed");
      expect(meter.rowsWritten()).toBeGreaterThan(0);
    });
  });
});
