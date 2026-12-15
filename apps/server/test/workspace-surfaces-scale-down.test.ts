import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Workspace } from "../src/files/Workspace.js";
import { Deliverables } from "../src/storage/Deliverables.js";
import { Surfaces } from "../src/storage/Surfaces.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { runtimeFor, type DomainRuntime } from "./support/domain.js";

const testEnv = env as unknown as Env;

interface SqlMeter {
  readonly queries: () => string[];
  readonly rowsWritten: () => number;
  readonly reset: () => void;
}

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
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
    rowsWritten: () => calls.reduce((sum, entry) => sum + entry.cursor.rowsWritten, 0),
    reset: () => {
      calls = [];
    },
  };
}

const inDo = (
  name: string,
  body: (domain: DomainRuntime, state: DurableObjectState) => Promise<void>,
) =>
  runInDurableObject(
    testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)) as DurableObjectStub<TockDO>,
    async (_instance, state) => body(runtimeFor(state), state),
  );

const WRITE_QUERY = /^(INSERT|UPDATE|DELETE)\b/i;

describe("Workspace scale-down", () => {
  it("performs zero SQLite writes when writing identical workspace content", () =>
    inDo("ws-scale-noop@test", async (domain, state) => {
      const ws = domain.runSync(Workspace);
      const first = await domain.runPromise(
        ws.write("/workspace/notes.md", "same content", { now: 1_000 }),
      );
      const meter = installSqlMeter(state.storage);

      const second = await domain.runPromise(
        ws.write("/workspace/notes.md", "same content", { now: 2_000 }),
      );
      expect(second).toEqual(first);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => WRITE_QUERY.test(query))).toEqual([]);
      expect(
        Number(
          state.storage.sql
            .exec("SELECT COUNT(*) AS n FROM tock_workspace_revisions WHERE path = ?", "/workspace/notes.md")
            .one().n,
        ),
      ).toBe(0);

      meter.reset();
      const changed = await domain.runPromise(
        ws.write("/workspace/notes.md", "new content", { now: 3_000 }),
      );
      expect(changed.updatedAt).toBe(3_000);
      expect(meter.rowsWritten()).toBeGreaterThan(0);
      expect(
        Number(
          state.storage.sql
            .exec("SELECT COUNT(*) AS n FROM tock_workspace_revisions WHERE path = ?", "/workspace/notes.md")
            .one().n,
        ),
      ).toBe(1);
    }));

  it("prunes old workspace revisions to a bounded per-path cap", () =>
    inDo("ws-scale-revisions@test", async (domain, state) => {
      const ws = domain.runSync(Workspace);
      for (let i = 1; i <= 25; i++) {
        await domain.runPromise(ws.write("/workspace/hot.txt", `v${i}`, { now: i }));
        if (i % 3 === 0) {
          await domain.runPromise(ws.write("/workspace/other.txt", `o${i}`, { now: i }));
        }
      }
      const countFor = (path: string) =>
        Number(
          state.storage.sql
            .exec("SELECT COUNT(*) AS n FROM tock_workspace_revisions WHERE path = ?", path)
            .one().n,
        );
      const hotCount = countFor("/workspace/hot.txt");
      expect(hotCount).toBeGreaterThan(0);
      expect(hotCount).toBeLessThanOrEqual(20);
      expect(countFor("/workspace/other.txt")).toBeLessThanOrEqual(20);

      const history = await domain.runPromise(ws.history("/workspace/hot.txt", 100));
      expect(history).toHaveLength(hotCount);
      const oldestRetained = history[history.length - 1]!;
      const rolled = await domain.runPromise(ws.rollback("/workspace/hot.txt", oldestRetained.id));
      expect(rolled.path).toBe("/workspace/hot.txt");
      expect(await domain.runPromise(ws.read("/workspace/hot.txt"))).toMatch(/^v\d+$/);
    }));

  it("caches workspace reads and invalidates the cache on write, move and delete", () =>
    inDo("ws-scale-read-cache@test", async (domain, state) => {
      const ws = domain.runSync(Workspace);
      await domain.runPromise(ws.write("/workspace/cache.txt", "first"));
      const meter = installSqlMeter(state.storage);

      expect(await domain.runPromise(ws.read("/workspace/cache.txt"))).toBe("first");
      meter.reset();
      expect(await domain.runPromise(ws.read("/workspace/cache.txt"))).toBe("first");
      expect(await domain.runPromise(ws.readEntry("/workspace/cache.txt"))).toMatchObject({
        path: "/workspace/cache.txt",
        content: "first",
        size: 5,
      });
      expect(meter.queries()).toEqual([]);
      expect(meter.rowsWritten()).toBe(0);

      await domain.runPromise(ws.write("/workspace/cache.txt", "second"));
      meter.reset();
      expect(await domain.runPromise(ws.read("/workspace/cache.txt"))).toBe("second");
      expect(meter.queries().some((query) => /^SELECT\b/i.test(query))).toBe(true);

      meter.reset();
      expect(await domain.runPromise(ws.read("/workspace/cache.txt"))).toBe("second");
      expect(meter.queries()).toEqual([]);

      await domain.runPromise(ws.move("/workspace/cache.txt", "/workspace/moved.txt"));
      meter.reset();
      expect(await domain.runPromise(ws.read("/workspace/cache.txt"))).toBeNull();
      expect(await domain.runPromise(ws.read("/workspace/moved.txt"))).toBe("second");

      meter.reset();
      expect(await domain.runPromise(ws.read("/workspace/moved.txt"))).toBe("second");
      expect(meter.queries()).toEqual([]);
      await domain.runPromise(ws.delete("/workspace/moved.txt"));
      meter.reset();
      expect(await domain.runPromise(ws.read("/workspace/moved.txt"))).toBeNull();
      expect(meter.queries().some((query) => /^SELECT\b/i.test(query))).toBe(true);
    }));

  it("caps the workspace read cache at 32 paths", () =>
    inDo("ws-scale-cache-paths@test", async (domain, state) => {
      const ws = domain.runSync(Workspace);
      const paths = Array.from({ length: 40 }, (_, index) => `/workspace/file-${index}.txt`);
      for (const path of paths) await domain.runPromise(ws.write(path, "body"));
      const meter = installSqlMeter(state.storage);
      for (const path of paths) expect(await domain.runPromise(ws.read(path))).toBe("body");

      meter.reset();
      expect(await domain.runPromise(ws.read(paths[39]!))).toBe("body");
      expect(meter.queries()).toEqual([]);
      expect(await domain.runPromise(ws.read(paths[0]!))).toBe("body");
      expect(meter.queries().some((query) => /^SELECT\b/i.test(query))).toBe(true);
    }));

  it("caps the workspace read cache at 512 KiB", () =>
    inDo("ws-scale-cache-bytes@test", async (domain, state) => {
      const ws = domain.runSync(Workspace);
      const body = "x".repeat(32 * 1024);
      const paths = Array.from({ length: 30 }, (_, index) => `/workspace/big-${index}.txt`);
      for (const path of paths) await domain.runPromise(ws.write(path, body));
      const meter = installSqlMeter(state.storage);
      for (const path of paths) {
        expect((await domain.runPromise(ws.read(path)))?.length).toBe(body.length);
      }

      meter.reset();
      expect((await domain.runPromise(ws.read(paths[29]!)))?.length).toBe(body.length);
      expect(meter.queries()).toEqual([]);
      expect((await domain.runPromise(ws.read(paths[0]!)))?.length).toBe(body.length);
      expect(meter.queries().some((query) => /^SELECT\b/i.test(query))).toBe(true);
    }));
});

describe("Surfaces and Deliverables scale-down", () => {
  it("skips redundant surface writes when the payload is unchanged", () =>
    inDo("surfaces-scale-noop@test", async (domain, state) => {
      const surfaces = domain.runSync(Surfaces);
      const input = {
        id: "board",
        channelId: "c1",
        title: "Board",
        layout: [{ type: "Stats", items: [{ label: "Total", value: { $bind: "/total" } }] }],
        data: { total: "$10" },
      };
      const first = await domain.runPromise(surfaces.upsert(input));
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const meter = installSqlMeter(state.storage);

      const second = await domain.runPromise(surfaces.upsert(input));
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.surface.version).toBe(first.surface.version);
      expect(second.surface.updatedAt).toBe(first.surface.updatedAt);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => WRITE_QUERY.test(query))).toEqual([]);

      meter.reset();
      const unchanged = await domain.runPromise(surfaces.update({ id: "board" }));
      expect(unchanged.ok).toBe(true);
      if (!unchanged.ok) return;
      expect(unchanged.surface.version).toBe(first.surface.version);
      expect(meter.rowsWritten()).toBe(0);

      meter.reset();
      const updated = await domain.runPromise(
        surfaces.update({
          id: "board",
          dataPatches: [{ path: "/total", value: "$20" }],
        }),
      );
      expect(updated.ok).toBe(true);
      if (!updated.ok) return;
      expect(updated.surface.version).toBe(first.surface.version + 1);
      expect(meter.rowsWritten()).toBeGreaterThan(0);

      expect((await domain.runPromise(surfaces.close("board")))?.status).toBe("closed");
      meter.reset();
      const closedAgain = await domain.runPromise(surfaces.close("board"));
      expect(closedAgain?.status).toBe("closed");
      expect(meter.rowsWritten()).toBe(0);
    }));

  it("skips redundant visual writes when the OpenUI program and state are unchanged", () =>
    inDo("surfaces-scale-visual-noop@test", async (domain, state) => {
      const surfaces = domain.runSync(Surfaces);
      const code = `root = AnimatedMetric("Score", 1, "", "")`;
      const first = await domain.runPromise(
        surfaces.upsertVisual({ id: "metric", channelId: "c1", title: "Metric", code, state: { value: 1 } }),
      );
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const meter = installSqlMeter(state.storage);

      const second = await domain.runPromise(
        surfaces.upsertVisual({ id: "metric", channelId: "c1", title: "Metric", code, state: { value: 1 } }),
      );
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.surface.version).toBe(first.surface.version);
      expect(meter.rowsWritten()).toBe(0);

      meter.reset();
      const updated = await domain.runPromise(surfaces.updateVisual({ id: "metric", state: { value: 1 } }));
      expect(updated.ok).toBe(true);
      if (!updated.ok) return;
      expect(updated.surface.version).toBe(first.surface.version);
      expect(meter.rowsWritten()).toBe(0);
    }));

  it("bounds surface list queries to at most 200 rows", () =>
    inDo("surfaces-scale-list@test", async (domain, state) => {
      const surfaces = domain.runSync(Surfaces);
      const seed = await domain.runPromise(
        surfaces.upsert({
          id: "seed",
          title: "Seed",
          layout: [{ type: "Stats", items: [{ label: "Total", value: { $bind: "/total" } }] }],
          data: { total: "$1" },
        }),
      );
      expect(seed.ok).toBe(true);
      const specJson = state.storage.sql
        .exec<{ spec_json: string }>("SELECT spec_json FROM tock_surfaces WHERE id = 'seed'")
        .one().spec_json;
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 230)
         INSERT INTO tock_surfaces (id, channel_id, title, spec_json, status, version, updated_at)
         SELECT 'bulk-' || i, NULL, 'Bulk ' || i, ?, 'closed', 1, i FROM n`,
        specJson,
      );

      const all = await domain.runPromise(surfaces.list({ status: "all" }));
      expect(all).toHaveLength(200);
      const capped = await domain.runPromise(surfaces.list({ status: "all", limit: 1_000 }));
      expect(capped).toHaveLength(200);
      const small = await domain.runPromise(surfaces.list({ status: "all", limit: 2 }));
      expect(small).toHaveLength(2);
    }));

  it("skips redundant deliverable writes and bounds deliverable list queries", () =>
    inDo("deliverables-scale@test", async (domain, state) => {
      const deliverables = domain.runSync(Deliverables);
      const input = {
        id: "deliverable-1",
        taskId: "task-1",
        channelId: "c1",
        kind: "file" as const,
        refId: "/workspace/report.md",
        title: "Report",
        summary: "Q4",
        sources: ["/workspace/a.csv"],
      };
      const first = domain.runSync(deliverables.publish(input));
      const meter = installSqlMeter(state.storage);
      const second = domain.runSync(deliverables.publish(input));
      expect(second).toEqual(first);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => WRITE_QUERY.test(query))).toEqual([]);

      meter.reset();
      const changed = domain.runSync(
        deliverables.publish({ ...input, title: "Report v2" }),
      );
      expect(changed.id).toBe(first.id);
      expect(changed.title).toBe("Report v2");
      expect(meter.rowsWritten()).toBeGreaterThan(0);

      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 230)
         INSERT INTO tock_deliverables
           (id, task_id, channel_id, kind, ref_id, title, summary, sources_json, created_at, updated_at)
         SELECT 'bulk-' || i, NULL, NULL, 'workspace', '/workspace/' || i || '.md',
                'Bulk ' || i, '', '[]', i, i FROM n`,
      );
      expect(domain.runSync(deliverables.list())).toHaveLength(200);
      expect(domain.runSync(deliverables.list({ limit: 1_000 }))).toHaveLength(200);
      expect(domain.runSync(deliverables.list({ limit: 3 }))).toHaveLength(3);
    }));
});
