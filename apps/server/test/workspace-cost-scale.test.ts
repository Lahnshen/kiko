import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Workspace } from "../src/files/Workspace.js";
import {
  makeWorkspaceReadCache,
  MAX_REVISIONS_PER_FILE,
  REVISION_PRUNE_SLACK,
  type WorkspaceReadEntry,
} from "../src/files/workspace-revisions.js";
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
const REVISION_DELETE_QUERY = /^DELETE FROM tock_workspace_revisions\b/i;

const revisionCount = (state: DurableObjectState, path: string): number =>
  Number(
    state.storage.sql
      .exec("SELECT COUNT(*) AS n FROM tock_workspace_revisions WHERE path = ?", path)
      .one().n,
  );

describe("Workspace cost and memory scale", () => {
  it("skips all SQLite writes and revisions when writing identical content", () =>
    inDo("ws-cost-noop@test", async (domain, state) => {
      const ws = domain.runSync(Workspace);
      const content = "héllo 🌍\nline two\n";
      const path = "/workspace/stable.md";
      const first = await domain.runPromise(ws.write(path, content, { now: 1_000 }));
      const meter = installSqlMeter(state.storage);

      const second = await domain.runPromise(ws.write(path, content, { now: 2_000 }));
      expect(second).toEqual(first);
      expect(second).toEqual({ path, size: first.size, updatedAt: 1_000 });
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => WRITE_QUERY.test(query))).toEqual([]);
      expect(revisionCount(state, path)).toBe(0);

      const edited = await domain.runPromise(ws.write(path, "changed body", { now: 3_000 }));
      expect(edited.updatedAt).toBe(3_000);
      expect(revisionCount(state, path)).toBe(1);

      meter.reset();
      const unchanged = await domain.runPromise(ws.write(path, "changed body", { now: 4_000 }));
      expect(unchanged).toEqual(edited);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => WRITE_QUERY.test(query))).toEqual([]);
      expect(revisionCount(state, path)).toBe(1);
    }));

  it("prunes revisions in batches while bounding revision count with slack", () =>
    inDo("ws-cost-batched-prune@test", async (domain, state) => {
      const ws = domain.runSync(Workspace);
      const path = "/workspace/hot.txt";
      const maxCount = MAX_REVISIONS_PER_FILE + REVISION_PRUNE_SLACK;
      await domain.runPromise(ws.write(path, "v0", { now: 0 }));
      const meter = installSqlMeter(state.storage);
      const writes = 30;
      const deletesBeforeSlack = MAX_REVISIONS_PER_FILE + REVISION_PRUNE_SLACK;

      for (let i = 1; i <= writes; i++) {
        await domain.runPromise(ws.write(path, `v${i}`, { now: i }));
        const count = revisionCount(state, path);
        expect(count).toBeGreaterThan(0);
        expect(count).toBeLessThanOrEqual(maxCount);
        if (i <= deletesBeforeSlack) {
          expect(
            meter.queries().filter((query) => REVISION_DELETE_QUERY.test(query)),
          ).toHaveLength(0);
        }
      }

      const deletes = meter
        .queries()
        .filter((query) => REVISION_DELETE_QUERY.test(query)).length;
      expect(deletes).toBeGreaterThan(0);
      expect(deletes).toBeLessThan(writes);
      expect(deletes).toBeLessThanOrEqual(Math.ceil(writes / REVISION_PRUNE_SLACK));

      const history = await domain.runPromise(ws.history(path, 100));
      expect(history).toHaveLength(revisionCount(state, path));
    }));

  it("evicts LRU read-cache entries by bytes and reports freed bytes", () => {
    const cache = makeWorkspaceReadCache();
    const entry = (path: string, bytes: number): WorkspaceReadEntry => ({
      path,
      content: "x".repeat(bytes),
      size: bytes,
      updatedAt: 1,
    });
    cache.cacheSet("/workspace/a", entry("/workspace/a", 1_000));
    cache.cacheSet("/workspace/b", entry("/workspace/b", 2_000));
    cache.cacheSet("/workspace/c", entry("/workspace/c", 3_000));
    expect(cache.entries()).toBe(3);
    expect(cache.bytes()).toBe(6_000);

    // Touch /workspace/a so /workspace/b becomes the least recently used entry.
    expect(cache.cacheGet("/workspace/a").hit).toBe(true);
    expect(cache.evict(2_000)).toBe(2_000);
    expect(cache.bytes()).toBe(4_000);
    expect(cache.entries()).toBe(2);
    expect(cache.cacheGet("/workspace/b").hit).toBe(false);
    expect(cache.cacheGet("/workspace/a").hit).toBe(true);
    expect(cache.cacheGet("/workspace/c").hit).toBe(true);

    expect(cache.evict(10_000)).toBe(4_000);
    expect(cache.bytes()).toBe(0);
    expect(cache.entries()).toBe(0);
    expect(cache.evict(1_000)).toBe(0);

    cache.cacheSet("/workspace/d", entry("/workspace/d", 500));
    expect(cache.evict(0)).toBe(0);
    expect(cache.bytes()).toBe(500);
    expect(cache.evict(1)).toBe(500);
    expect(cache.bytes()).toBe(0);
  });

  it("exposes cacheStats and evictCache on the Workspace service", () =>
    inDo("ws-cost-cache-service@test", async (domain, state) => {
      const ws = domain.runSync(Workspace);
      const files = [
        { path: "/workspace/a.txt", body: "a".repeat(1_000) },
        { path: "/workspace/b.txt", body: "b".repeat(2_000) },
        { path: "/workspace/c.txt", body: "c".repeat(3_000) },
      ];
      for (const file of files) await domain.runPromise(ws.write(file.path, file.body));
      for (const file of files) {
        expect(await domain.runPromise(ws.read(file.path))).toBe(file.body);
      }

      const stats = await domain.runPromise(ws.cacheStats());
      expect(stats).toEqual({ entries: 3, bytes: 6_000 });

      // Touch /workspace/a.txt last, making /workspace/b.txt oldest.
      expect(await domain.runPromise(ws.read(files[0]!.path))).toBe(files[0]!.body);
      const meter = installSqlMeter(state.storage);
      expect(await domain.runPromise(ws.evictCache(2_000))).toBe(2_000);
      expect(meter.queries()).toEqual([]);
      expect(await domain.runPromise(ws.cacheStats())).toEqual({ entries: 2, bytes: 4_000 });

      meter.reset();
      expect(await domain.runPromise(ws.read(files[0]!.path))).toBe(files[0]!.body);
      expect(await domain.runPromise(ws.read(files[2]!.path))).toBe(files[2]!.body);
      expect(meter.queries()).toEqual([]);
      expect(await domain.runPromise(ws.read(files[1]!.path))).toBe(files[1]!.body);
      expect(meter.queries().some((query) => /^SELECT\b/i.test(query))).toBe(true);
    }));
});
