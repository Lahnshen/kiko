import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  cosineSimilarity,
  cosineSimilarityEncoded,
  cosineSimilarityQ8,
  decodeEmbedding,
  encodeEmbedding,
  rankEmbeddedRows,
} from "../src/memory/Embeddings.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { memoryRuntime } from "./support/domain.js";

const testEnv = env as unknown as Env;
const inDO = (name: string, run: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)), (_instance, state) =>
    run(state),
  );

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

function legacyFloat32Blob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength).slice();
}

function q8Scale(encoded: Uint8Array): number {
  return new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength).getFloat32(4, true);
}

describe("Q8 embedding quantization", () => {
  it("round-trips 1536-dim vectors as 1544-byte Q8 blobs with >0.995 cosine recall", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const query = randomVector(1536, seed * 2);
      const stored = randomVector(1536, seed * 2 + 1);
      const encoded = encodeEmbedding(stored);
      expect(encoded.byteLength).toBe(8 + 1536);
      expect(encoded.byteLength).toBeLessThan(stored.byteLength / 3.9);
      expect(Array.from(encoded.slice(0, 4))).toEqual([0x51, 0x38, 0x00, 0x01]);

      const decoded = decodeEmbedding(encoded);
      expect(decoded).not.toBeNull();
      expect(decoded!.length).toBe(1536);
      expect(cosineSimilarity(stored, decoded!)).toBeGreaterThan(0.995);

      const exact = cosineSimilarity(query, stored);
      const fast = cosineSimilarityEncoded(query, encoded);
      expect(Math.abs(fast - exact)).toBeLessThan(0.005);
      const direct = cosineSimilarityQ8(
        query,
        new Int8Array(encoded.buffer, encoded.byteOffset + 8, 1536),
        q8Scale(encoded),
      );
      expect(direct).toBeCloseTo(fast, 10);
    }
  });

  it("handles zero vectors with scale 1 and zero quantized bytes", () => {
    const zero = new Float32Array(1536);
    const encoded = encodeEmbedding(zero);
    expect(encoded.byteLength).toBe(1544);
    expect(q8Scale(encoded)).toBe(1);
    expect(encoded.slice(8).every((byte) => byte === 0)).toBe(true);
    const decoded = decodeEmbedding(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded!.every((value) => value === 0)).toBe(true);
    expect(cosineSimilarity(zero, decoded!)).toBe(0);
    expect(cosineSimilarityEncoded(randomVector(1536, 7), encoded)).toBe(0);
    expect(cosineSimilarityEncoded(zero, encoded)).toBe(0);
  });

  it("dual-reads legacy Float32 BLOBs and new Q8 BLOBs", () => {
    const vec = randomVector(256, 42);
    const legacy = legacyFloat32Blob(vec);
    const legacyFromBytes = decodeEmbedding(legacy);
    expect(legacyFromBytes).not.toBeNull();
    expect(Array.from(legacyFromBytes!)).toEqual(Array.from(vec));
    const legacyBuffer = legacy.buffer.slice(legacy.byteOffset, legacy.byteOffset + legacy.byteLength);
    const legacyFromArrayBuffer = decodeEmbedding(legacyBuffer);
    expect(legacyFromArrayBuffer).not.toBeNull();
    expect(Array.from(legacyFromArrayBuffer!)).toEqual(Array.from(vec));

    const q8 = encodeEmbedding(vec);
    const decodedQ8 = decodeEmbedding(q8);
    expect(decodedQ8).not.toBeNull();
    expect(cosineSimilarity(vec, decodedQ8!)).toBeGreaterThan(0.995);

    const query = randomVector(256, 43);
    expect(cosineSimilarityEncoded(query, legacy)).toBeCloseTo(cosineSimilarity(query, vec), 6);
    expect(cosineSimilarityEncoded(query, q8)).toBeCloseTo(
      cosineSimilarity(query, decodedQ8!),
      6,
    );
    expect(decodeEmbedding(null)).toBeNull();
    expect(decodeEmbedding(new Uint8Array())).toBeNull();
    expect(decodeEmbedding(new Uint8Array([1, 2, 3]))).toBeNull();
    expect(cosineSimilarityEncoded(query, new Uint8Array([1, 2, 3]))).toBe(0);

    const similarQuery = new Float32Array(vec.map((value) => value * 2));
    const ranked = rankEmbeddedRows(
      [
        { id: "legacy", embedding: legacy },
        { id: "q8", embedding: q8 },
        { id: "null", embedding: null },
      ],
      similarQuery,
      10,
      (row) => ({ id: row.id }),
    );
    expect(ranked.map((entry) => entry.id).sort()).toEqual(["legacy", "q8"]);
  });
});

describe("Memory.searchHybrid quantization and vector cache", () => {
  const embeddingFor = (text: string): Float32Array => {
    const lower = text.toLowerCase();
    const category =
      lower.includes("coffee") ||
      lower.includes("cortado") ||
      lower.includes("espresso") ||
      lower.includes("flat white")
        ? 0
      : lower.includes("design") || lower.includes("typography")
        ? 1
        : 2;
    const vec = new Float32Array(1536);
    for (let i = 0; i < 1536; i++) vec[i] = Math.sin(i * 0.013 + category) * 0.05;
    vec[category * 2] = 1;
    vec[category * 2 + 1] = 0.25;
    return vec;
  };
  const embedByText = async (texts: readonly string[]) =>
    texts.map((text) => embeddingFor(text));

  it("recalls Q8-encoded memories and reflects insert, supersede, and delete mutations", () =>
    inDO("memory-quantization-hybrid@test", async (state) => {
      const { runtime, memory } = memoryRuntime(state, embedByText);
      const first = await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [
            { kind: "preference", topic: "preferences", content: "Orders an oat milk cortado" },
          ],
        }),
      );
      expect(first.addedIds).toHaveLength(1);
      const firstId = first.addedIds[0]!;

      const recalled = await runtime.runPromise(memory.searchHybrid("my usual morning coffee", 5));
      expect(recalled.map((item) => item.content)).toEqual(["Orders an oat milk cortado"]);

      const stored = state.storage.sql
        .exec<{ len: number; magic: string }>(
          "SELECT length(embedding) AS len, hex(substr(embedding, 1, 4)) AS magic FROM tock_memory_items WHERE id = ?",
          firstId,
        )
        .toArray()[0];
      expect(Number(stored?.len)).toBe(1544);
      expect(stored?.magic.toLowerCase()).toBe("51380001");

      // Inserting another semantically related memory is visible after the warm cache.
      await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [
            { kind: "preference", topic: "preferences", content: "Prefers an espresso roast" },
          ],
        }),
      );
      const afterInsert = await runtime.runPromise(
        memory.searchHybrid("my usual morning coffee", 5),
      );
      expect(afterInsert.map((item) => item.content)).toContain("Prefers an espresso roast");

      // Superseding adds the replacement and drops the superseded item from recall.
      await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [
            {
              kind: "preference",
              topic: "preferences",
              content: "Drinks a flat white now",
              supersedesId: firstId,
            },
          ],
        }),
      );
      const afterSupersede = await runtime.runPromise(
        memory.searchHybrid("my usual morning coffee", 5),
      );
      expect(afterSupersede.map((item) => item.content)).not.toContain(
        "Orders an oat milk cortado",
      );
      expect(afterSupersede.map((item) => item.content)).toContain("Drinks a flat white now");

      // Deleting the topic clears matching items even though their vectors were cached.
      expect(runtime.runSync(memory.deleteTopic("preferences"))).toBe(2);
      const afterDelete = await runtime.runPromise(
        memory.searchHybrid("my usual morning coffee", 5),
      );
      expect(afterDelete).toEqual([]);
    }));

  it("returns cold-cache and warm-cache recall without stale deleted vectors", () =>
    inDO("memory-quantization-cache@test", async (state) => {
      const { runtime, memory } = memoryRuntime(state, embedByText);
      await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [
            { kind: "fact", topic: "projects", content: "Typography tokens use 12px grid" },
          ],
        }),
      );
      const query = "design typography";
      const warm1 = await runtime.runPromise(memory.searchHybrid(query, 5));
      const warm2 = await runtime.runPromise(memory.searchHybrid(query, 5));
      expect(warm1.map((item) => item.content)).toEqual(["Typography tokens use 12px grid"]);
      expect(warm2.map((item) => item.content)).toEqual(["Typography tokens use 12px grid"]);

      runtime.runSync(memory.deleteTopic("projects"));
      expect(await runtime.runPromise(memory.searchHybrid(query, 5))).toEqual([]);
    }));
});
