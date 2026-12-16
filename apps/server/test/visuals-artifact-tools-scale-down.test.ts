import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Visuals } from "../src/storage/Visuals.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

const withState = (
  body: (
    open: () => ReturnType<typeof makeDomainRuntime>,
    state: DurableObjectState,
  ) => Promise<void>,
) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`visuals-scale-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) =>
    body(() => makeDomainRuntime(testSeed({ ctx: state, env: testEnv })), state),
  );
};

interface SqlMeter {
  readonly queries: () => readonly { query: string; rowsRead: number; rowsWritten: number }[];
  readonly rowsRead: () => number;
  readonly reset: () => void;
  readonly restore: () => void;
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
    queries: () =>
      calls.map(({ query, cursor }) => ({
        query,
        rowsRead: cursor.rowsRead,
        rowsWritten: cursor.rowsWritten,
      })),
    rowsRead: () => calls.reduce((sum, { cursor }) => sum + cursor.rowsRead, 0),
    reset: () => {
      calls = [];
    },
    restore: () => {
      sql.exec = original as typeof sql.exec;
    },
  };
}

describe("Visuals bounded LRU and deterministic pruning", () => {
  it("point-loads one row on a cold get, serves warm LRU hits from memory, and caps the LRU at 8", async () => {
    await withState(async (open, state) => {
      const domain = open();
      const visuals = domain.runSync(Visuals);
      const seed = await domain.runPromise(
        visuals.upsert({ id: "vis-seed", title: "Seed", html: "<p>seed</p>" }),
      );
      expect(seed.ok).toBe(true);

      const sql = state.storage.sql;
      for (let i = 1; i <= 99; i += 1) {
        const id = `vis-${String(i).padStart(3, "0")}`;
        sql.exec(
          `INSERT INTO tock_html_visuals (id, channel_id, title, html, height, version, updated_at)
           VALUES (?, NULL, ?, ?, NULL, 1, ?)`,
          id,
          `Visual ${i}`,
          `<p>visual ${i}</p>`,
          i,
        );
      }

      // Fresh runtime => fresh Visuals LRU cache over the same 100 stored rows.
      const fresh = open();
      const freshVisuals = fresh.runSync(Visuals);
      const meter = installSqlMeter(sql);
      try {
        meter.reset();
        const cold = await fresh.runPromise(freshVisuals.get("vis-050"));
        expect(cold?.title).toBe("Visual 50");
        const readQueries = meter.queries().filter((entry) => /FROM tock_html_visuals/i.test(entry.query));
        expect(readQueries).toHaveLength(1);
        expect(readQueries[0]?.query).toContain("WHERE id = ?");
        expect(meter.rowsRead()).toBe(1);

        meter.reset();
        const warm = await fresh.runPromise(freshVisuals.get("vis-050"));
        expect(warm).toEqual(cold);
        expect(meter.queries()).toHaveLength(0);
        expect(meter.rowsRead()).toBe(0);

        // Touch 9 distinct visuals: with MAX_CACHED_VISUALS = 8 the oldest entry must be evicted.
        for (let i = 1; i <= 9; i += 1) {
          const id = `vis-${String(i).padStart(3, "0")}`;
          expect(await fresh.runPromise(freshVisuals.get(id))).toBeDefined();
        }

        meter.reset();
        expect(await fresh.runPromise(freshVisuals.get("vis-009"))).toBeDefined();
        expect(meter.queries()).toHaveLength(0);
        expect(meter.rowsRead()).toBe(0);

        meter.reset();
        expect(await fresh.runPromise(freshVisuals.get("vis-001"))).toBeDefined();
        expect(
          meter.queries().filter((entry) => /FROM tock_html_visuals/i.test(entry.query)),
        ).toHaveLength(1);
        expect(meter.rowsRead()).toBe(1);
      } finally {
        meter.restore();
      }
    });
  });

  it("prunes excess stored visuals to 100 without hydrating the table and evicts pruned rows from the cache", async () => {
    await withState(async (open, state) => {
      const domain = open();
      const visuals = domain.runSync(Visuals);
      const seed = await domain.runPromise(
        visuals.upsert({ id: "prune-seed", title: "Seed", html: "<p>seed</p>" }),
      );
      expect(seed.ok).toBe(true);

      const sql = state.storage.sql;
      for (let i = 1; i <= 99; i += 1) {
        sql.exec(
          `INSERT INTO tock_html_visuals (id, channel_id, title, html, height, version, updated_at)
           VALUES (?, NULL, ?, ?, NULL, 1, ?)`,
          `old-${String(i).padStart(3, "0")}`,
          `Old ${i}`,
          `<p>old ${i}</p>`,
          i,
        );
      }
      const before = sql
        .exec<{ total: number }>(`SELECT COUNT(*) AS total FROM tock_html_visuals`)
        .toArray()[0];
      expect(Number(before?.total)).toBe(100);

      const fresh = open();
      const freshVisuals = fresh.runSync(Visuals);
      // Warm the LRU with the oldest row that pruning will remove.
      expect(await fresh.runPromise(freshVisuals.get("old-001"))).toBeDefined();

      const saved = await fresh.runPromise(
        freshVisuals.upsert({ id: "newest", title: "Newest", html: "<p>newest</p>" }),
      );
      expect(saved.ok).toBe(true);

      const after = sql
        .exec<{ total: number }>(`SELECT COUNT(*) AS total FROM tock_html_visuals`)
        .toArray()[0];
      expect(Number(after?.total)).toBe(100);
      const oldest = sql
        .exec<{ id: string }>(`SELECT id FROM tock_html_visuals WHERE id = ?`, "old-001")
        .toArray();
      expect(oldest).toHaveLength(0);
      expect(await fresh.runPromise(freshVisuals.get("old-001"))).toBeUndefined();
      expect(await fresh.runPromise(freshVisuals.get("newest"))).toMatchObject({
        id: "newest",
        title: "Newest",
      });
    });
  });
});
