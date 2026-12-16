import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  cosineSimilarity,
  decodeVectorMatrixShard,
  encodeVectorMatrixShard,
  scoreVectorMatrixShard,
} from "../src/memory/Embeddings.js";
import {
  deletePackedBlob,
  getPackedBlob,
  STRIPE_LIMIT_BYTES,
} from "../src/storage/PackedBlobStore.js";
import type { ArchivedMemoryItem } from "../src/storage/ArchiveD1.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { memoryRuntime } from "./support/domain.js";

const testEnv = env as unknown as Env;
const inDO = (name: string, run: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)), (_instance, state) =>
    run(state),
  );

type SqlMeter = {
  readonly rowsRead: () => number;
  readonly rowsWritten: () => number;
  readonly detail: () => Array<{ query: string; read: number; written: number }>;
  readonly reset: () => void;
};

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let held: Array<{
    query: string;
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  }> = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    held.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    rowsRead: () => held.reduce((sum, item) => sum + item.cursor.rowsRead, 0),
    rowsWritten: () => held.reduce((sum, item) => sum + item.cursor.rowsWritten, 0),
    detail: () =>
      held.map((item) => ({
        query: item.query,
        read: item.cursor.rowsRead,
        written: item.cursor.rowsWritten,
      })),
    reset: () => {
      held = [];
    },
  };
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

function packedRowCount(sql: SqlStorage, key = "hot:0"): number {
  return Number(
    sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM tock_packed_blobs WHERE ns = 'mem_vec' AND k = ?",
        key,
      )
      .one().n,
  );
}

function packedKeys(sql: SqlStorage): string[] {
  return sql
    .exec<{ k: string }>(
      "SELECT k FROM tock_packed_blobs WHERE ns = 'mem_vec' ORDER BY k ASC",
    )
    .toArray()
    .map((row) => String(row.k));
}

async function packedIdsByShard(sql: SqlStorage): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {};
  for (const key of packedKeys(sql)) {
    const entry = await getPackedBlob(sql, "mem_vec", key);
    const shard = entry ? decodeVectorMatrixShard(entry.bytes) : null;
    if (shard) result[key] = [...shard.ids];
  }
  return result;
}

function packedRowVersion(sql: SqlStorage): number {
  const row = sql
    .exec<{ ver: number }>(
      "SELECT ver FROM tock_packed_blobs WHERE ns = 'mem_vec' AND k = 'hot:0'",
    )
    .toArray()[0];
  return Number(row?.ver ?? 0);
}

describe("packed vector matrix shard", () => {
  it("packs 1,024 x 1,536 Int8 vectors into one ~1.6 MiB buffer and round-trips", () => {
    const dims = 1536;
    const count = 1024;
    const ids = Array.from({ length: count }, (_, i) => `item-${i}`);
    const vectors = Array.from({ length: count }, (_, i) => randomVector(dims, i + 1));
    const encoded = encodeVectorMatrixShard({ dims, ids, vectors });
    expect(encoded.byteLength).toBeLessThan(1_700_000);
    expect(encoded.byteLength).toBeGreaterThan(1_500_000);
    expect(encoded.byteLength).toBeLessThan(STRIPE_LIMIT_BYTES);

    const decoded = decodeVectorMatrixShard(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded!.dims).toBe(dims);
    expect(decoded!.count).toBe(count);
    expect(decoded!.ids[0]).toBe("item-0");
    expect(decoded!.ids[count - 1]).toBe(`item-${count - 1}`);
    expect(decoded!.data.length).toBe(count * dims);
    expect(decoded!.scales.length).toBe(count);
    expect(decoded!.invNorms.length).toBe(count);
    expect(cosineSimilarity(vectors[0]!, decodeEmbeddingForTest(decoded!, 0))).toBeGreaterThan(
      0.995,
    );
  });

  it("recovers the exact top-10 with >0.99 recall across queries over 200 vectors", () => {
    const dims = 1536;
    const count = 200;
    const ids = Array.from({ length: count }, (_, i) => `v-${i}`);
    const vectors = Array.from({ length: count }, (_, i) => randomVector(dims, 9000 + i));
    const encoded = encodeVectorMatrixShard({ dims, ids, vectors });
    const decoded = decodeVectorMatrixShard(encoded)!;

    let hits = 0;
    const queries = 20;
    const topK = 10;
    for (let q = 0; q < queries; q++) {
      const query = randomVector(dims, 50_000 + q);
      const exact = vectors
        .map((vec, index) => ({ id: ids[index]!, score: cosineSimilarity(query, vec) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, topK)
        .map((entry) => entry.id);
      const fast = scoreVectorMatrixShard(decoded, query, topK).map((entry) => entry.id);
      expect(fast).toHaveLength(topK);
      const exactSet = new Set(exact);
      for (const id of fast) if (exactSet.has(id)) hits += 1;
    }
    expect(hits / (queries * topK)).toBeGreaterThan(0.99);
  });
});

function decodeEmbeddingForTest(
  shard: {
    readonly dims: number;
    readonly data: Int8Array;
    readonly scales: Float32Array;
  },
  index: number,
): Float32Array {
  const out = new Float32Array(shard.dims);
  const base = index * shard.dims;
  const scale = shard.scales[index]!;
  for (let i = 0; i < shard.dims; i++) out[i] = shard.data[base + i]! * scale;
  return out;
}

describe("packed hot matrix in Memory.searchHybrid", () => {
  it("cold-wake search over 200 embedded memories reads the vector matrix in one packed row", () =>
    inDO("memory-packed-cold-wake@test", async (state) => {
      const dims = 1536;
      const count = 200;
      const queryVec = randomVector(dims, 777_777);
      const embedQuery = async (texts: readonly string[]) =>
        texts.map(() => queryVec);

      const vectors = Array.from({ length: count }, (_, i) => randomVector(dims, 20_000 + i));
      const seeder = memoryRuntime(state, embedQuery);
      const inserted = await seeder.runtime.runPromise(
        seeder.memory.applyBatchWithEmbeddings({
          addItems: vectors.map((embedding, i) => ({
            kind: "fact" as const,
            topic: "projects" as const,
            content: `memory item ${i}`,
            keywords: `kw${i}`,
            embedding,
          })),
        }),
      );
      expect(inserted.addedIds).toHaveLength(count);

      const expectedTop = vectors
        .map((vec, index) => ({ index, score: cosineSimilarity(queryVec, vec) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 10)
        .map((entry) => `memory item ${entry.index}`);

      const cold = memoryRuntime(state, embedQuery);
      const meter = installSqlMeter(state.storage);
      meter.reset();
      const hits = await cold.runtime.runPromise(
        cold.memory.searchHybrid("semantic query without lexical overlap", 10),
      );
      const detail = meter.detail();
      const packedBlobQueries = detail.filter((entry) =>
        entry.query.includes("tock_packed_blobs") && entry.query.startsWith("SELECT ver"),
      );
      expect(packedBlobQueries).toHaveLength(1);
      expect(packedBlobQueries.reduce((sum, entry) => sum + entry.read, 0)).toBe(1);
      expect(
        detail.some(
          (entry) =>
            entry.query.includes("tock_memory_items") && entry.query.includes("embedding"),
        ),
      ).toBe(false);

      const rowsRead = meter.rowsRead();
      // The old path scanned 150 item rows and read up to 150 embedding BLOBs (300+ rows).
      expect(rowsRead, JSON.stringify(detail)).toBeLessThan(30);
      expect(count - rowsRead).toBeGreaterThan(170);
      expect(hits.map((item) => item.content)).toEqual(expectedTop);
      expect(packedRowCount(state.storage.sql)).toBe(1);
    }));

  it("invalidates and refreshes the packed shard on insert and delete", () =>
    inDO("memory-packed-invalidation@test", async (state) => {
      const dims = 128;
      const queryVec = randomVector(dims, 31337);
      const embedQuery = async (texts: readonly string[]) => texts.map(() => queryVec);
      const { runtime, memory } = memoryRuntime(state, embedQuery);
      const baseVec = randomVector(dims, 100);
      await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [
            {
              kind: "fact",
              topic: "projects",
              content: "Base project memory",
              keywords: "base",
              embedding: baseVec,
            },
          ],
        }),
      );
      expect(packedRowCount(state.storage.sql)).toBe(1);
      const versionBefore = packedRowVersion(state.storage.sql);

      const inserted = await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [
            {
              kind: "fact",
              topic: "projects",
              content: "Freshly inserted flash memory",
              keywords: "flash",
              embedding: queryVec,
            },
          ],
        }),
      );
      expect(inserted.addedIds).toHaveLength(1);

      const afterInsert = await runtime.runPromise(memory.searchHybrid("flash query", 5));
      expect(afterInsert[0]?.content).toBe("Freshly inserted flash memory");
      expect(packedRowCount(state.storage.sql)).toBe(1);
      expect(packedRowVersion(state.storage.sql)).toBeGreaterThan(versionBefore);

      const meter = installSqlMeter(state.storage);
      meter.reset();
      const afterInsertCold = await runtime.runPromise(memory.searchHybrid("flash query", 5));
      expect(afterInsertCold[0]?.content).toBe("Freshly inserted flash memory");
      expect(meter.rowsRead()).toBeLessThan(30);

      expect(runtime.runSync(memory.deleteTopic("projects"))).toBe(2);
      const afterDelete = await runtime.runPromise(memory.searchHybrid("flash query", 5));
      expect(afterDelete).toEqual([]);
      expect(packedRowCount(state.storage.sql)).toBe(0);
    }));

  it("falls back to legacy per-row embeddings when the packed shard is absent and rematerializes it", () =>
    inDO("memory-packed-legacy@test", async (state) => {
      const dims = 64;
      const queryVec = randomVector(dims, 4242);
      const embedQuery = async (texts: readonly string[]) => texts.map(() => queryVec);
      const { runtime, memory } = memoryRuntime(state, embedQuery);
      await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [
            {
              kind: "fact",
              topic: "projects",
              content: "Legacy row memory",
              keywords: "legacy",
              embedding: queryVec,
            },
          ],
        }),
      );
      deletePackedBlob(state.storage.sql, "mem_vec", "hot:0");
      expect(packedRowCount(state.storage.sql)).toBe(0);

      const hits = await runtime.runPromise(memory.searchHybrid("legacy query", 5));
      expect(hits.map((item) => item.content)).toEqual(["Legacy row memory"]);
      expect(packedRowCount(state.storage.sql)).toBe(1);
    }));

  it("merges hot results with ArchiveD1.searchArchivedMemory via reciprocal rank fusion", () =>
    inDO("memory-packed-archive@test", async (state) => {
      const dims = 32;
      const queryVec = randomVector(dims, 88);
      const embedQuery = async (texts: readonly string[]) => texts.map(() => queryVec);
      const { runtime, memory } = memoryRuntime(state, embedQuery);
      await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [
            {
              kind: "fact",
              topic: "projects",
              content: "Hot memory about coffee",
              keywords: "coffee",
              embedding: queryVec,
            },
          ],
        }),
      );

      let seenOwner = "";
      const archive: ArchivedMemoryItem = {
        id: "archived-1",
        kind: "fact",
        topic: "projects",
        content: "Archived memory about coffee",
        keywords: "coffee",
        sourceSessionId: null,
        channelId: null,
        supersededBy: null,
        createdAt: 123,
        archivedAt: 456,
      };
      const archiveHandle = {
        searchArchivedMemory: (ownerHash: string, _query: string, _limit?: number) => {
          seenOwner = ownerHash;
          return Effect.succeed([archive]);
        },
      };
      const merged = await runtime.runPromise(
        memory.searchWithArchive("coffee", 5, {
          archive: archiveHandle,
          ownerHash: "owner-hash-123",
        }),
      );
      expect(seenOwner).toBe("owner-hash-123");
      expect(merged.map((item) => item.content)).toContain("Hot memory about coffee");
      expect(merged.map((item) => item.content)).toContain("Archived memory about coffee");

      const promiseArchiveHandle = {
        searchArchivedMemory: async () => [archive],
      };
      const mergedPromise = await runtime.runPromise(
        memory.searchWithArchive("coffee", 5, {
          archive: promiseArchiveHandle,
          ownerHash: "owner-hash-123",
        }),
      );
      expect(mergedPromise.map((item) => item.content)).toContain(
        "Archived memory about coffee",
      );

      const failingArchiveHandle = {
        searchArchivedMemory: async () => {
          throw new Error("d1 down");
        },
      };
      const degraded = await runtime.runPromise(
        memory.searchWithArchive("coffee", 5, {
          archive: failingArchiveHandle,
          ownerHash: "owner-hash-123",
        }),
      );
      expect(degraded.map((item) => item.content)).toEqual(["Hot memory about coffee"]);
    }));

  it("keeps 1,024 vectors in hot:0 and serves a cold search in one packed row read", () =>
    inDO("memory-packed-single-shard-full@test", async (state) => {
      const dims = 64;
      const count = 1024;
      const queryVec = new Float32Array(dims);
      queryVec[0] = 1;
      const embedQuery = async (texts: readonly string[]) => texts.map(() => queryVec);
      const vectors = Array.from({ length: count }, (_, i) => randomVector(dims, 70_000 + i));
      for (let i = 0; i < 5; i++) {
        const aligned = new Float32Array(dims);
        aligned[0] = 1;
        aligned[1] = (i + 1) * 0.1;
        vectors[i] = aligned;
      }
      const { runtime, memory } = memoryRuntime(state, embedQuery);
      const inserted = await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: vectors.map((embedding, i) => ({
            kind: "fact" as const,
            topic: "projects" as const,
            content: `single shard memory ${i}`,
            keywords: `single${i}`,
            embedding,
          })),
        }),
      );
      expect(inserted.addedIds).toHaveLength(count);
      expect(packedKeys(state.storage.sql)).toEqual(["hot:0"]);
      expect((await packedIdsByShard(state.storage.sql))["hot:0"]).toHaveLength(count);

      const cold = memoryRuntime(state, embedQuery);
      const meter = installSqlMeter(state.storage);
      meter.reset();
      const hits = await cold.runtime.runPromise(
        cold.memory.searchHybrid("pure semantic query with no lexical match", 5),
      );
      const detail = meter.detail();
      const packedReads = detail.filter(
        (entry) =>
          entry.query.includes("tock_packed_blobs") && entry.query.startsWith("SELECT ver"),
      );
      expect(packedReads).toHaveLength(1);
      expect(packedReads.reduce((sum, entry) => sum + entry.read, 0)).toBe(1);
      expect(hits.map((item) => item.content)).toEqual(
        Array.from({ length: 5 }, (_, i) => `single shard memory ${i}`),
      );
    }));

  it("spills beyond 1,024 vectors into hot:1 and recalls/updates across both shards", () =>
    inDO("memory-packed-multi-shard@test", async (state) => {
      const dims = 128;
      const count = 1050;
      let queryVec = randomVector(dims, 999);
      const embedQuery = async (texts: readonly string[]) => texts.map(() => queryVec);
      const vectors = Array.from({ length: count }, (_, i) => randomVector(dims, 90_000 + i));
      const { runtime, memory } = memoryRuntime(state, embedQuery);
      const inserted = await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: vectors.map((embedding, i) => ({
            kind: "fact" as const,
            topic: "projects" as const,
            content: `multi shard memory ${i}`,
            keywords: `multi${i}`,
            embedding,
          })),
        }),
      );
      expect(inserted.addedIds).toHaveLength(count);
      expect(packedKeys(state.storage.sql)).toEqual(["hot:0", "hot:1"]);

      const before = await packedIdsByShard(state.storage.sql);
      expect(before["hot:0"]).toHaveLength(1024);
      expect(before["hot:1"]).toHaveLength(26);
      const idToIndex = new Map(inserted.addedIds.map((id, i) => [id, i]));
      const hot0Id = before["hot:0"]![10]!;
      const hot1Id = before["hot:1"]![5]!;
      const hot0Index = idToIndex.get(hot0Id)!;
      const hot1Index = idToIndex.get(hot1Id)!;
      const unit = (vec: Float32Array): Float32Array => {
        let normSq = 0;
        for (let i = 0; i < vec.length; i++) normSq += vec[i]! * vec[i]!;
        const inv = 1 / Math.sqrt(normSq);
        return vec.map((value) => value * inv);
      };
      const unit0 = unit(vectors[hot0Index]!);
      const unit1 = unit(vectors[hot1Index]!);
      queryVec = new Float32Array(dims);
      for (let i = 0; i < dims; i++) queryVec[i] = unit0[i]! + unit1[i]!;

      const cold = memoryRuntime(state, embedQuery);
      const meter = installSqlMeter(state.storage);
      meter.reset();
      const hits = await cold.runtime.runPromise(
        cold.memory.searchHybrid("semantic query without lexical overlap", 10),
      );
      const packedReads = meter.detail().filter(
        (entry) =>
          entry.query.includes("tock_packed_blobs") && entry.query.startsWith("SELECT ver"),
      );
      expect(packedReads).toHaveLength(2);
      expect(packedReads.reduce((sum, entry) => sum + entry.read, 0)).toBe(2);
      expect(new Set(hits.slice(0, 2).map((item) => item.id))).toEqual(
        new Set([hot0Id, hot1Id]),
      );

      const replacedHot1 = await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [
            {
              kind: "fact",
              topic: "projects",
              content: "Replacement memory in hot spill",
              keywords: "replacement1",
              embedding: queryVec,
              supersedesId: hot1Id,
            },
          ],
        }),
      );
      expect(replacedHot1.addedIds).toHaveLength(1);
      const afterHot1 = await packedIdsByShard(state.storage.sql);
      expect(afterHot1["hot:0"]).toEqual(before["hot:0"]);
      expect(afterHot1["hot:1"]).not.toContain(hot1Id);
      expect(afterHot1["hot:1"]).toContain(replacedHot1.addedIds[0]!);
      const hitsAfterHot1 = await cold.runtime.runPromise(
        cold.memory.searchHybrid("semantic query without lexical overlap", 10),
      );
      const contentsAfterHot1 = hitsAfterHot1.map((item) => item.content);
      expect(contentsAfterHot1).toContain("Replacement memory in hot spill");
      expect(contentsAfterHot1).toContain(`multi shard memory ${hot0Index}`);
      expect(contentsAfterHot1).not.toContain(`multi shard memory ${hot1Index}`);

      const replacedHot0 = await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [
            {
              kind: "fact",
              topic: "projects",
              content: "Replacement memory in hot base",
              keywords: "replacement0",
              embedding: queryVec,
              supersedesId: hot0Id,
            },
          ],
        }),
      );
      expect(replacedHot0.addedIds).toHaveLength(1);
      const afterHot0 = await packedIdsByShard(state.storage.sql);
      expect(afterHot0["hot:0"]).toHaveLength(1024);
      expect(afterHot0["hot:1"]).toHaveLength(26);
      expect(afterHot0["hot:0"]).not.toContain(hot0Id);
      const hitsAfterHot0 = await cold.runtime.runPromise(
        cold.memory.searchHybrid("semantic query without lexical overlap", 10),
      );
      const contentsAfterHot0 = hitsAfterHot0.map((item) => item.content);
      expect(contentsAfterHot0).toContain("Replacement memory in hot spill");
      expect(contentsAfterHot0).toContain("Replacement memory in hot base");
      expect(contentsAfterHot0).not.toContain(`multi shard memory ${hot0Index}`);

      expect(runtime.runSync(memory.deleteTopic("projects"))).toBe(1050);
      expect(packedKeys(state.storage.sql)).toEqual([]);
      expect(
        await cold.runtime.runPromise(
          cold.memory.searchHybrid("semantic query without lexical overlap", 10),
        ),
      ).toEqual([]);
    }));
});
