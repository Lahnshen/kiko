import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { decodeVectorMatrixShard } from "../src/memory/Embeddings.js";
import { makeMemoryVectorIndex } from "../src/memory/memory-vector-index.js";
import { getPackedBlob } from "../src/storage/PackedBlobStore.js";
import { estimateVisualBytes, MAX_CACHED_VISUAL_BYTES, Visuals } from "../src/storage/Visuals.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, memoryRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

const withState = (
  name: string,
  body: (state: DurableObjectState) => Promise<void>,
) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${name}-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(state));
};

const withVisuals = (
  body: (
    domain: ReturnType<typeof makeDomainRuntime>,
    state: DurableObjectState,
  ) => Promise<void>,
) =>
  withState("visuals-eviction", async (state) => {
    const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
    await body(domain, state);
  });

function installSqlMeter(sql: SqlStorage) {
  const original = sql.exec.bind(sql);
  let queries: string[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    queries.push(query.replace(/\s+/g, " ").trim());
    return original(query, ...bindings);
  }) as typeof sql.exec;
  return {
    take: () => {
      const out = queries;
      queries = [];
      return out;
    },
    reset: () => {
      queries = [];
    },
    restore: () => {
      sql.exec = original as typeof sql.exec;
    },
  };
}

function visualPointReads(queries: readonly string[]): number {
  return queries.filter(
    (query) => /FROM tock_html_visuals/i.test(query) && /\bWHERE id = \?/i.test(query),
  ).length;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomVector(dim: number, seed: number): Float32Array {
  const random = mulberry32(seed);
  const vec = new Float32Array(dim);
  for (let i = 0; i < dim; i++) vec[i] = (random() * 2 - 1) * (0.5 + random());
  return vec;
}

describe("Visuals byte accounting and eviction", () => {
  it("enforces the 2 MiB byte cap with fewer than 8 entries and reports cacheBytes accurately", async () => {
    await withVisuals(async (domain, state) => {
      const visuals = domain.runSync(Visuals);
      expect(await domain.runPromise(visuals.cacheBytes())).toBe(0);

      // Each valid HTML visual is just under the 160k-byte protocol limit (~308 KiB in UTF-16 RAM).
      const html = (ch: string) => `<p>${ch.repeat(154_000)}</p>`;
      const saved = [];
      for (let i = 0; i < 6; i += 1) {
        const result = await domain.runPromise(
          visuals.upsert({
            id: `cap-${i}`,
            title: `Cap ${i}`,
            html: html(String.fromCharCode(97 + i)),
          }),
        );
        if (!result.ok) throw new Error(result.problems.join(", "));
        saved.push(result.visual);
      }
      const expectedSix = saved.reduce((sum, record) => sum + estimateVisualBytes(record), 0);
      expect(expectedSix).toBeGreaterThan(1_800_000);
      expect(expectedSix).toBeLessThanOrEqual(MAX_CACHED_VISUAL_BYTES);
      expect(await domain.runPromise(visuals.cacheBytes())).toBe(expectedSix);

      const seventh = await domain.runPromise(
        visuals.upsert({ id: "cap-6", title: "Cap 6", html: html("g") }),
      );
      if (!seventh.ok) throw new Error(seventh.problems.join(", "));
      saved.push(seventh.visual);

      // Only 7 entries were inserted (< MAX_CACHED_VISUALS = 8), so the byte cap must evict cap-0.
      const expectedAfterCap = saved
        .slice(1)
        .reduce((sum, record) => sum + estimateVisualBytes(record), 0);
      const bytesAfterCap = await domain.runPromise(visuals.cacheBytes());
      expect(bytesAfterCap).toBe(expectedAfterCap);
      expect(bytesAfterCap).toBeLessThanOrEqual(MAX_CACHED_VISUAL_BYTES);

      const meter = installSqlMeter(state.storage.sql);
      try {
        meter.reset();
        expect((await domain.runPromise(visuals.get("cap-6")))?.id).toBe("cap-6");
        expect(visualPointReads(meter.take())).toBe(0);

        meter.reset();
        expect((await domain.runPromise(visuals.get("cap-0")))?.id).toBe("cap-0");
        expect(visualPointReads(meter.take())).toBe(1);
        expect(await domain.runPromise(visuals.cacheBytes())).toBeLessThanOrEqual(
          MAX_CACHED_VISUAL_BYTES,
        );
      } finally {
        meter.restore();
      }
    });
  });

  it("evicts oldest LRU entries first, reports freed bytes, and re-hydrates from SQLite", async () => {
    await withState("visuals-eviction-lru", async (state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const visuals = domain.runSync(Visuals);
      const saved = new Map<string, ReturnType<typeof estimateVisualBytes>>();
      const records = [];
      for (let i = 0; i < 4; i += 1) {
        const result = await domain.runPromise(
          visuals.upsert({
            id: `ev-${i}`,
            title: `Evict ${i}`,
            html: `<p>${String(i).repeat(400)}</p>`,
          }),
        );
        if (!result.ok) throw new Error(result.problems.join(", "));
        records.push(result.visual);
        saved.set(result.visual.id, estimateVisualBytes(result.visual));
      }
      const totalFour = [...saved.values()].reduce((sum, bytes) => sum + bytes, 0);
      expect(await domain.runPromise(visuals.cacheBytes())).toBe(totalFour);

      // Replacing an entry adjusts cached bytes by dropping the previous record size.
      const replaced = await domain.runPromise(
        visuals.upsert({ id: "ev-0", title: "Evict 0", html: "<p>short</p>" }),
      );
      if (!replaced.ok) throw new Error(replaced.problems.join(", "));
      const totalAfterReplace = totalFour - saved.get("ev-0")! + estimateVisualBytes(replaced.visual);
      expect(await domain.runPromise(visuals.cacheBytes())).toBe(totalAfterReplace);

      // Touch ev-0 so it becomes most recently used; LRU order is now ev-1, ev-2, ev-3, ev-0.
      expect(await domain.runPromise(visuals.get("ev-0"))).toEqual(replaced.visual);
      expect(await domain.runPromise(visuals.evictCache(0))).toBe(0);
      expect(await domain.runPromise(visuals.cacheBytes())).toBe(totalAfterReplace);

      const sql = state.storage.sql;
      const meter = installSqlMeter(sql);
      try {
        const oldestBytes = estimateVisualBytes(records[1]!);
        const freed = await domain.runPromise(visuals.evictCache(oldestBytes));
        expect(freed).toBeGreaterThanOrEqual(oldestBytes);
        expect(freed).toBe(oldestBytes);
        expect(await domain.runPromise(visuals.cacheBytes())).toBe(totalAfterReplace - freed);

        meter.reset();
        expect(await domain.runPromise(visuals.get("ev-2"))).toBeDefined();
        expect(visualPointReads(meter.take())).toBe(0);
        const rehydrated = await domain.runPromise(visuals.get("ev-1"));
        expect(rehydrated?.id).toBe("ev-1");
        expect(visualPointReads(meter.take())).toBe(1);

        const beforeClear = await domain.runPromise(visuals.cacheBytes());
        const cleared = await domain.runPromise(visuals.evictCache(Number.MAX_SAFE_INTEGER));
        expect(cleared).toBe(beforeClear);
        expect(await domain.runPromise(visuals.cacheBytes())).toBe(0);

        meter.reset();
        expect((await domain.runPromise(visuals.get("ev-0")))?.id).toBe("ev-0");
        expect(visualPointReads(meter.take())).toBe(1);
      } finally {
        meter.restore();
      }
    });
  });
});

describe("memory-vector-index shard accounting and eviction", () => {
  it("evicts hot:1 before hot:0, reports exact freed bytes, and rehydrates with identical recall", async () => {
    await withState("memory-vector-eviction", async (state) => {
      const dims = 32;
      const count = 1024 + 1;
      const vectors = Array.from({ length: count }, (_, i) => randomVector(dims, 5000 + i));
      const embedQuery = async (texts: readonly string[]) =>
        texts.map(() => new Float32Array(dims));
      const seeder = memoryRuntime(state, embedQuery);
      const inserted = await seeder.runtime.runPromise(
        seeder.memory.applyBatchWithEmbeddings({
          addItems: vectors.map((embedding, i) => ({
            kind: "fact" as const,
            topic: "projects" as const,
            content: `eviction memory ${i}`,
            keywords: `evict${i}`,
            embedding,
          })),
        }),
      );
      expect(inserted.addedIds).toHaveLength(count);

      const sql = state.storage.sql;
      const shardKeys = ["hot:0", "hot:1"] as const;
      const idsByShard: Record<string, string[]> = {};
      for (const key of shardKeys) {
        const entry = await getPackedBlob(sql, "mem_vec", key);
        expect(entry).toBeDefined();
        const shard = decodeVectorMatrixShard(entry!.bytes);
        expect(shard).not.toBeNull();
        idsByShard[key] = [...shard!.ids];
      }
      expect(idsByShard["hot:0"]).toHaveLength(1024);
      expect(idsByShard["hot:1"]).toHaveLength(1);

      const idToVector = new Map(inserted.addedIds.map((id, i) => [id, vectors[i]!]));
      const targetByShard = {
        "hot:0": idsByShard["hot:0"]![512]!,
        "hot:1": idsByShard["hot:1"]![0]!,
      };

      let activeQuery: Float32Array = new Float32Array(dims);
      const index = makeMemoryVectorIndex({
        sql,
        isEmbedderConfigured: () => true,
        getQueryVector: () => Effect.succeed(activeQuery),
        searchFts: () => Effect.succeed([]),
        recent: () => Effect.succeed([]),
      });
      const runIndexSearch = Effect.fn("eviction-test.searchHybrid")(index.searchHybrid);
      const search = (targetId: string, limit = 5) => {
        activeQuery = idToVector.get(targetId)!;
        return Effect.runPromise(runIndexSearch("pure semantic query without lexical overlap", limit));
      };

      expect(index.estimateShardCacheBytes()).toBe(0);
      const baseline = new Map<string, Awaited<ReturnType<typeof search>>>();
      for (const key of shardKeys) {
        const targetId = targetByShard[key];
        const hits = await search(targetId);
        expect(hits[0]?.id).toBe(targetId);
        baseline.set(targetId, hits);
      }

      const bytesAll = index.estimateShardCacheBytes();
      expect(bytesAll).toBeGreaterThan(0);
      expect(index.evictShardCache(0)).toBe(0);
      expect(index.evictShardCache(-1)).toBe(0);
      expect(index.estimateShardCacheBytes()).toBe(bytesAll);

      // hot:1 (1 vector) is colder than hot:0 (1,024 vectors) and must be evicted first.
      const freedHot1 = index.evictShardCache(1);
      expect(freedHot1).toBeGreaterThan(0);
      const hot0OnlyBytes = bytesAll - freedHot1;
      expect(hot0OnlyBytes).toBeGreaterThan(freedHot1);
      expect(index.estimateShardCacheBytes()).toBe(hot0OnlyBytes);

      // A search seamlessly rehydrates the evicted shard from SQLite with identical recall.
      expect(await search(targetByShard["hot:1"])).toEqual(
        baseline.get(targetByShard["hot:1"]),
      );
      expect(index.estimateShardCacheBytes()).toBe(bytesAll);

      // Evict one shard at a time: hot:1 first, then hot:0 last.
      const firstFreed = index.evictShardCache(1);
      expect(firstFreed).toBe(freedHot1);
      const secondFreed = index.evictShardCache(1);
      expect(secondFreed).toBe(hot0OnlyBytes);
      expect(index.estimateShardCacheBytes()).toBe(0);

      // hot:0 remained hottest until last, and the next search rehydrates both shards.
      expect(await search(targetByShard["hot:0"])).toEqual(
        baseline.get(targetByShard["hot:0"]),
      );
      const allCached = index.estimateShardCacheBytes();
      expect(allCached).toBe(bytesAll);

      const freedAll = index.evictShardCache(bytesAll);
      expect(freedAll).toBe(allCached);
      expect(index.estimateShardCacheBytes()).toBe(0);

      expect(await search(targetByShard["hot:1"])).toEqual(
        baseline.get(targetByShard["hot:1"]),
      );
      expect(index.estimateShardCacheBytes()).toBe(allCached);
    });
  });
});
