import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Workspace } from "../src/files/Workspace.js";
import {
  WORKSPACE_CAS_PREFIX,
  WORKSPACE_CAS_THRESHOLD_BYTES,
} from "../src/files/workspace-revisions.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed, type DomainRuntime } from "./support/domain.js";

const testEnv = env as unknown as Env;
const encoder = new TextEncoder();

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

function makeBucket() {
  const objects = new Map<string, Uint8Array>();
  const putKeys: string[] = [];
  const getKeys: string[] = [];
  let failPut = false;

  const bucket = {
    async put(key: string, value: Uint8Array | ArrayBuffer | string) {
      putKeys.push(key);
      if (failPut) throw new Error("r2_put_failed");
      const bytes =
        typeof value === "string"
          ? encoder.encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : new Uint8Array(value);
      objects.set(key, bytes);
      return null;
    },
    async get(key: string) {
      getKeys.push(key);
      const stored = objects.get(key);
      if (!stored) return null;
      const copy = stored.slice();
      return { arrayBuffer: async () => copy.buffer };
    },
  };

  return {
    bucket: bucket as unknown as R2Bucket,
    objects,
    putKeys,
    getKeys,
    setFailPut: (value: boolean) => {
      failPut = value;
    },
    reset: () => {
      putKeys.length = 0;
      getKeys.length = 0;
    },
  };
}

const withWorkspace = (
  name: string,
  bucket: R2Bucket | undefined,
  body: (domain: DomainRuntime, state: DurableObjectState) => Promise<void>,
) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(name),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => {
    const domain = makeDomainRuntime(
      testSeed({
        ctx: state,
        env: { ...(testEnv as unknown as Env), FILES: bucket },
      }),
    );
    return body(domain, state);
  });
};

const LARGE_BYTES = 128 * 1024;

const makeLargeContent = (): string => {
  const head =
    "line with NEEDLE_ALPHA payload\nline with UNIQUE_EDIT_TARGET payload\n";
  const tail =
    "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ\n";
  let content = head;
  while (content.length < LARGE_BYTES) content += tail;
  return content.slice(0, LARGE_BYTES);
};

const storedRow = (state: DurableObjectState, path: string) =>
  state.storage.sql
    .exec<{ content: string; size: number }>(
      "SELECT content, size FROM tock_workspace_files WHERE path = ?",
      path,
    )
    .one();

describe("Workspace CasR2 offloading", () => {
  it("offloads a 128 KiB file to one small SQLite row and hydrates read/edit/grep/search/rollback/no-op", async () => {
    const fake = makeBucket();
    await withWorkspace("ws-cas-r2-happy@test", fake.bucket, async (domain, state) => {
      const ws = domain.runSync(Workspace);
      const path = "/workspace/large.txt";
      const content = makeLargeContent();
      expect(encoder.encode(content).byteLength).toBe(LARGE_BYTES);

      const first = await domain.runPromise(ws.write(path, content, { now: 1_000 }));
      expect(first).toEqual({ path, size: LARGE_BYTES, updatedAt: 1_000 });
      expect(fake.putKeys).toHaveLength(1);
      expect(fake.putKeys[0]).toMatch(/^cas\/workspace\//);

      const stored = storedRow(state, path);
      expect(stored.content.startsWith(WORKSPACE_CAS_PREFIX)).toBe(true);
      expect(encoder.encode(stored.content).byteLength).toBeLessThan(400);
      expect(Number(stored.size)).toBe(LARGE_BYTES);

      // Evict both memory caches so the next read must hydrate from R2.
      expect(
        await domain.runPromise(ws.evictCache(Number.MAX_SAFE_INTEGER)),
      ).toBeGreaterThanOrEqual(LARGE_BYTES);
      fake.reset();

      expect(await domain.runPromise(ws.read(path))).toBe(content);
      expect(fake.getKeys).toHaveLength(1);

      // Warm reads come from the workspace read cache: zero R2 reads and zero SQL queries.
      fake.reset();
      const meter = installSqlMeter(state.storage);
      expect(await domain.runPromise(ws.read(path))).toBe(content);
      expect(fake.getKeys).toHaveLength(0);
      expect(meter.queries()).toEqual([]);
      const warmStats = await domain.runPromise(ws.cacheStats());
      expect(warmStats.entries).toBe(1);
      expect(warmStats.bytes).toBe(2 * LARGE_BYTES);

      // Warm identical-content write is a strict no-op.
      meter.reset();
      const warmNoop = await domain.runPromise(ws.write(path, content, { now: 2_000 }));
      expect(warmNoop).toEqual(first);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => /^(INSERT|UPDATE|DELETE)\b/i.test(query))).toEqual([]);
      expect(fake.getKeys).toHaveLength(0);

      // Cold identical-content write still skips all SQLite writes after hydrating the pointer.
      await domain.runPromise(ws.evictCache(Number.MAX_SAFE_INTEGER));
      fake.reset();
      meter.reset();
      const coldNoop = await domain.runPromise(ws.write(path, content, { now: 3_000 }));
      expect(coldNoop).toEqual(first);
      expect(fake.getKeys).toHaveLength(1);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => /^(INSERT|UPDATE|DELETE)\b/i.test(query))).toEqual([]);

      // Cold edit hydrates the current pointer, applies the edit, and re-offloads the new body.
      await domain.runPromise(ws.evictCache(Number.MAX_SAFE_INTEGER));
      fake.reset();
      const editedContent = content.replace("UNIQUE_EDIT_TARGET", "EDITED_TARGET_NAME");
      expect(editedContent).not.toBe(content);
      const edited = await domain.runPromise(
        ws.edit(path, "UNIQUE_EDIT_TARGET", "EDITED_TARGET_NAME"),
      );
      expect(edited.size).toBe(encoder.encode(editedContent).byteLength);
      expect(fake.getKeys.length).toBeGreaterThanOrEqual(1);
      expect(fake.putKeys.length).toBeGreaterThanOrEqual(1);
      expect(await domain.runPromise(ws.read(path))).toBe(editedContent);
      const editedRow = storedRow(state, path);
      expect(editedRow.content.startsWith(WORKSPACE_CAS_PREFIX)).toBe(true);
      expect(encoder.encode(editedRow.content).byteLength).toBeLessThan(400);
      expect(editedRow.content).not.toBe(stored.content);
      expect(Number(editedRow.size)).toBe(encoder.encode(editedContent).byteLength);

      // grep hydrates CAS pointers from cold storage.
      await domain.runPromise(ws.evictCache(Number.MAX_SAFE_INTEGER));
      fake.reset();
      const matches = await domain.runPromise(ws.grep("EDITED_TARGET_NAME", "/workspace"));
      expect(matches).toHaveLength(1);
      expect(matches[0]).toMatchObject({
        path,
        line: 2,
        text: "line with EDITED_TARGET_NAME payload",
      });
      expect(fake.getKeys).toHaveLength(1);

      // search hydrates CAS pointers from cold storage too.
      await domain.runPromise(ws.evictCache(Number.MAX_SAFE_INTEGER));
      fake.reset();
      const hits = await domain.runPromise(ws.search("EDITED_TARGET_NAME"));
      expect(hits.map((hit) => hit.path)).toEqual([path]);
      expect(hits[0]?.size).toBe(edited.size);
      expect(fake.getKeys).toHaveLength(1);

      // rollback hydrates the current body, reconstructs the previous revision, and re-offloads it.
      const history = await domain.runPromise(ws.history(path));
      expect(history).toHaveLength(1);
      const rolledBack = await domain.runPromise(ws.rollback(path, history[0]!.id));
      expect(rolledBack.size).toBe(LARGE_BYTES);
      expect(await domain.runPromise(ws.read(path))).toBe(content);
      const rolledRow = storedRow(state, path);
      expect(rolledRow.content.startsWith(WORKSPACE_CAS_PREFIX)).toBe(true);
      expect(Number(rolledRow.size)).toBe(LARGE_BYTES);
    });
  });

  it("offloads at the 16 KiB UTF-8 threshold and keeps smaller content inline", async () => {
    const fake = makeBucket();
    await withWorkspace("ws-cas-r2-threshold@test", fake.bucket, async (domain, state) => {
      const ws = domain.runSync(Workspace);
      const below = "a".repeat(WORKSPACE_CAS_THRESHOLD_BYTES - 1);
      const atThreshold = "a".repeat(WORKSPACE_CAS_THRESHOLD_BYTES);
      const multibyte = "é".repeat(9_000);
      expect(encoder.encode(multibyte).byteLength).toBe(18_000);

      await domain.runPromise(ws.write("/workspace/small.txt", below));
      expect(storedRow(state, "/workspace/small.txt").content).toBe(below);
      expect(fake.putKeys).toHaveLength(0);

      await domain.runPromise(ws.write("/workspace/threshold.txt", atThreshold));
      const thresholdRow = storedRow(state, "/workspace/threshold.txt");
      expect(thresholdRow.content.startsWith(WORKSPACE_CAS_PREFIX)).toBe(true);
      expect(Number(thresholdRow.size)).toBe(WORKSPACE_CAS_THRESHOLD_BYTES);
      expect(fake.putKeys).toHaveLength(1);

      await domain.runPromise(ws.write("/workspace/multibyte.txt", multibyte));
      const multibyteRow = storedRow(state, "/workspace/multibyte.txt");
      expect(multibyteRow.content.startsWith(WORKSPACE_CAS_PREFIX)).toBe(true);
      expect(Number(multibyteRow.size)).toBe(18_000);
      expect(await domain.runPromise(ws.read("/workspace/multibyte.txt"))).toBe(multibyte);
      expect(fake.putKeys).toHaveLength(2);
    });
  });

  it("keeps large files inline when FILES is unbound", async () => {
    await withWorkspace("ws-cas-r2-unbound@test", undefined, async (domain, state) => {
      const ws = domain.runSync(Workspace);
      const path = "/workspace/inline.txt";
      const content = makeLargeContent();

      const written = await domain.runPromise(ws.write(path, content, { now: 5_000 }));
      expect(written).toEqual({ path, size: LARGE_BYTES, updatedAt: 5_000 });
      const row = storedRow(state, path);
      expect(row.content).toBe(content);
      expect(Number(row.size)).toBe(LARGE_BYTES);
      expect(await domain.runPromise(ws.read(path))).toBe(content);
      expect(await domain.runPromise(ws.edit(path, "NEEDLE_ALPHA", "NEEDLE_BRAVO"))).toMatchObject({
        path,
        size: LARGE_BYTES,
      });
      expect(await domain.runPromise(ws.read(path))).toContain("NEEDLE_BRAVO");
      expect(storedRow(state, path).content.startsWith(WORKSPACE_CAS_PREFIX)).toBe(false);
    });
  });

  it("falls back to inline SQLite when R2 put fails", async () => {
    const fake = makeBucket();
    fake.setFailPut(true);
    await withWorkspace("ws-cas-r2-put-fail@test", fake.bucket, async (domain, state) => {
      const ws = domain.runSync(Workspace);
      const path = "/workspace/put-fail.txt";
      const content = makeLargeContent();

      const written = await domain.runPromise(ws.write(path, content, { now: 6_000 }));
      expect(written).toEqual({ path, size: LARGE_BYTES, updatedAt: 6_000 });
      expect(fake.putKeys).toHaveLength(1);
      const row = storedRow(state, path);
      expect(row.content).toBe(content);
      expect(Number(row.size)).toBe(LARGE_BYTES);
      expect(await domain.runPromise(ws.read(path))).toBe(content);

      // Identical-content no-op still works after falling back inline.
      const meter = installSqlMeter(state.storage);
      const repeated = await domain.runPromise(ws.write(path, content, { now: 7_000 }));
      expect(repeated).toEqual(written);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.queries().filter((query) => /^(INSERT|UPDATE|DELETE)\b/i.test(query))).toEqual([]);
    });
  });
});
