import * as Effect from "effect/Effect";
import { MEMORY_TOPICS, type MemoryTopic } from "@kiko/protocol";
import type { MemoryItem } from "../types.js";
import { hashOwner, type ArchivedMemoryItem } from "../storage/ArchiveD1.js";
import {
  deletePackedBlob,
  ensurePackedBlobsTable,
  getPackedBlob,
  PackedBlobError,
  putPackedBlob,
} from "../storage/PackedBlobStore.js";
import type { MemoryBatchInput } from "./consolidate.js";
import {
  decodeEmbedding,
  decodeVectorMatrixShard,
  type EmbeddingFailed,
  encodeVectorMatrixShard,
  MAX_VECTOR_MATRIX_VECTORS,
  rankEmbeddedRows,
  reciprocalRankFusion,
  scoreVectorMatrixShard,
  type VectorMatrixShard,
} from "./Embeddings.js";

const VECTOR_CANDIDATE_LIMIT = 150;
const MAX_VECTOR_CACHE_ENTRIES = 150;
const HOT_VECTOR_NS = "mem_vec";
const MAX_HOT_SHARD_VECTORS = MAX_VECTOR_MATRIX_VECTORS;
export const MAX_HOT_SHARDS = 8;
const MAX_HOT_VECTORS = MAX_HOT_SHARD_VECTORS * MAX_HOT_SHARDS;
const hotShardKey = (index: number) => `hot:${index}`;
const pendingHotShardWork = new WeakMap<SqlStorage, Promise<void>>();
const knownHotShardCount = new WeakMap<SqlStorage, number>();
const MEMORY_TOPIC_SET: ReadonlySet<string> = new Set(MEMORY_TOPICS);
export const ITEM_COLS =
  "id, kind, topic, content, keywords, source_session_id, channel_id, superseded_by, created_at";

export type SearchArchiveHandle = {
  readonly searchArchivedMemory: (ownerHash: string, query: string, limit?: number) =>
    Promise<readonly ArchivedMemoryItem[]> | Effect.Effect<readonly ArchivedMemoryItem[]>;
};

export interface SearchWithArchiveOptions {
  readonly channelId?: string | null; readonly archive?: SearchArchiveHandle; readonly archiveD1?: SearchArchiveHandle;
  readonly archiveClient?: SearchArchiveHandle; readonly ownerHash?: string; readonly owner?: string; readonly archiveLimit?: number;
}
export interface AddedHotVector { readonly id: string; readonly vector: Float32Array; }

const HOT_SHARD_ENTRY_OVERHEAD_BYTES = 64;

/** Approximate resident bytes for a decoded packed vector shard (typed arrays plus string ids). */
export function estimateVectorShardBytes(shard: VectorMatrixShard, key = ""): number {
  let bytes = HOT_SHARD_ENTRY_OVERHEAD_BYTES + key.length * 2 + shard.data.byteLength +
    shard.scales.byteLength + shard.invNorms.byteLength;
  for (const id of shard.ids) bytes += 16 + id.length * 2;
  return bytes;
}
interface CachedHotShard { readonly key: string; readonly shard: VectorMatrixShard; readonly bytes: number; }

export function formatRecallHits(hits: readonly MemoryItem[]): string {
  if (hits.length === 0) return "";
  return `## Relevant Memory\n${hits.map((h) => `- (${h.kind}, ${h.channelId ? "channel" : "global"}) ${h.content}`).join("\n")}`;
}

export function normalizeFact(text: string): string {
  return text.replace(/^\s*[-*]\s*/, "").replace(/\s+/g, " ").replace(/[.!]+$/, "").trim().toLowerCase();
}

export function channelFilter(
  channelId: string | null | undefined,
  col = "channel_id",
  opts: { readonly exact?: boolean; readonly prioritize?: boolean } = {},
) {
  if (!channelId) return { clause: "", orderPrefix: "", whereParams: [] as SqlStorageValue[], orderParams: [] as SqlStorageValue[] };
  return {
    clause: opts.exact ? ` AND ${col} = ?` : ` AND (${col} IS NULL OR ${col} = ?)`,
    orderPrefix: opts.prioritize ? `CASE WHEN ${col} = ? THEN 0 ELSE 1 END, ` : "",
    whereParams: [channelId] as SqlStorageValue[],
    orderParams: (opts.prioritize ? [channelId] : []) as SqlStorageValue[],
  };
}

export function mapMemoryItem(r: Record<string, SqlStorageValue>): MemoryItem {
  const t = String(r.topic ?? "other");
  return {
    id: String(r.id), kind: (String(r.kind) as MemoryItem["kind"]) || "fact",
    topic: MEMORY_TOPIC_SET.has(t) ? (t as MemoryTopic) : "other", content: String(r.content),
    keywords: r.keywords ? String(r.keywords) : "", sourceSessionId: r.source_session_id ? String(r.source_session_id) : null,
    channelId: r.channel_id ? String(r.channel_id) : null, supersededBy: r.superseded_by ? String(r.superseded_by) : null,
    createdAt: Number(r.created_at),
  };
}

export function makeMemoryVectorIndex(deps: {
  readonly sql: SqlStorage; readonly isEmbedderConfigured: () => boolean;
  readonly getQueryVector: (text: string) => Effect.Effect<Float32Array, EmbeddingFailed>;
  readonly searchFts: (query: string, limit: number, channelId?: string | null) => Effect.Effect<MemoryItem[]>;
  readonly recent: (limit?: number, channelId?: string | null) => Effect.Effect<MemoryItem[]>;
}) {
  const { sql, isEmbedderConfigured, getQueryVector, searchFts, recent } = deps;
  /** Bounded LRU of encoded embedding BLOBs keyed by item id so warm searches skip vector reads. */
  const vectorCache = new Map<string, SqlStorageValue>();
  const hotShardCache = new Map<number, CachedHotShard>();

  function clearVectorCaches(): void {
    vectorCache.clear();
    hotShardCache.clear();
  }

  function estimateShardCacheBytes(): number {
    let bytes = 0;
    for (const entry of hotShardCache.values()) bytes += entry.bytes;
    return bytes;
  }

  /** Evicts coldest shards first (hot:7 -> hot:1, keeping hot:0 hottest until last); returns exact freed bytes. */
  function evictShardCache(targetBytes: number): number {
    if (!(targetBytes > 0)) return 0;
    let freed = 0;
    for (let i = MAX_HOT_SHARDS - 1; i >= 0 && freed < targetBytes; i--) {
      const entry = hotShardCache.get(i);
      if (!entry) continue;
      hotShardCache.delete(i);
      freed += entry.bytes;
    }
    return freed;
  }

  async function loadHotShard(index: number): Promise<VectorMatrixShard | null> {
    try {
      ensurePackedBlobsTable(sql);
      const entry = await getPackedBlob(sql, HOT_VECTOR_NS, hotShardKey(index));
      if (entry === undefined) { hotShardCache.delete(index); return null; }
      const key = `${entry.version}:${entry.crc32}:${entry.updatedAt}`;
      const cached = hotShardCache.get(index);
      if (cached?.key === key) return cached.shard;
      const shard = decodeVectorMatrixShard(entry.bytes);
      if (!shard) { hotShardCache.delete(index); return null; }
      hotShardCache.set(index, { key, shard, bytes: estimateVectorShardBytes(shard, key) });
      return shard;
    } catch (cause) {
      console.warn("memory_packed_shard_read_failed", cause instanceof Error ? cause.message : String(cause));
      hotShardCache.delete(index);
      return null;
    }
  }

  async function loadActiveShards(): Promise<VectorMatrixShard[]> {
    const shards: VectorMatrixShard[] = [];
    const known = knownHotShardCount.get(sql);
    const probeLimit = known !== undefined && known > 0 ? Math.min(known, MAX_HOT_SHARDS) : MAX_HOT_SHARDS;
    for (let i = 0; i < probeLimit; i++) {
      const shard = await loadHotShard(i);
      if (!shard) break;
      shards.push(shard);
      if (i + 1 >= probeLimit || shard.count < MAX_HOT_SHARD_VECTORS) break;
    }
    knownHotShardCount.set(sql, shards.length);
    return shards;
  }

  async function rebuildHotShardFromDb(): Promise<void> {
    try {
      ensurePackedBlobsTable(sql);
      const rows = sql.exec<{ id: string; embedding: SqlStorageValue }>(
        `SELECT id, embedding FROM tock_memory_items
         WHERE superseded_by IS NULL AND embedding IS NOT NULL
         ORDER BY created_at DESC LIMIT ?`,
        MAX_HOT_VECTORS,
      ).toArray();
      const ids: string[] = [], vectors: Float32Array[] = [];
      let dims = 0;
      for (const row of rows) {
        const vec = decodeEmbedding(row.embedding);
        if (!vec || vec.length === 0) continue;
        if (dims === 0) dims = vec.length;
        if (vec.length !== dims) continue;
        ids.push(String(row.id)); vectors.push(vec);
      }
      const shardCount = Math.ceil(ids.length / MAX_HOT_SHARD_VECTORS);
      for (let i = 0; i < MAX_HOT_SHARDS; i++) {
        hotShardCache.delete(i);
        if (i >= shardCount) { deletePackedBlob(sql, HOT_VECTOR_NS, hotShardKey(i)); continue; }
        const start = i * MAX_HOT_SHARD_VECTORS;
        const end = Math.min(ids.length, start + MAX_HOT_SHARD_VECTORS);
        const bytes = encodeVectorMatrixShard({ dims, ids: ids.slice(start, end), vectors: vectors.slice(start, end) });
        await putPackedBlob(sql, HOT_VECTOR_NS, hotShardKey(i), bytes);
      }
      knownHotShardCount.set(sql, shardCount);
    } catch (cause) {
      console.warn("memory_packed_shard_rebuild_failed", cause instanceof Error ? cause.message : String(cause));
      hotShardCache.clear();
      knownHotShardCount.delete(sql);
    }
  }

  async function syncHotShardMutation(
    added: readonly AddedHotVector[],
    removed: ReadonlySet<string>,
  ): Promise<void> {
    if (added.length === 0 && removed.size === 0) return;
    try {
      const shards = await loadActiveShards();
      if (shards.length === 0) {
        if (added.length > 0) await rebuildHotShardFromDb();
        return;
      }
      const dims = shards[0]!.dims;
      const addedCompatible = added.filter((entry) => entry.vector.length === dims);
      let keptCount = 0;
      let totalCount = 0;
      for (const shard of shards) {
        totalCount += shard.count;
        for (const id of shard.ids) if (!removed.has(id)) keptCount += 1;
      }
      if (keptCount === totalCount && addedCompatible.length === 0) return;
      if (keptCount + addedCompatible.length > MAX_HOT_VECTORS) {
        await rebuildHotShardFromDb();
        return;
      }
      const count = keptCount + addedCompatible.length;
      if (count === 0) {
        ensurePackedBlobsTable(sql);
        for (let i = 0; i < shards.length; i++) {
          deletePackedBlob(sql, HOT_VECTOR_NS, hotShardKey(i));
          hotShardCache.delete(i);
        }
        knownHotShardCount.set(sql, 0);
        return;
      }
      const ids: string[] = [];
      const scales = new Float32Array(count);
      const invNorms = new Float32Array(count);
      const data = new Int8Array(count * dims);
      let out = 0;
      for (const shard of shards) {
        for (let i = 0; i < shard.count; i++) {
          if (removed.has(shard.ids[i]!)) continue;
          const base = i * dims;
          data.set(shard.data.subarray(base, base + dims), out * dims);
          scales[out] = shard.scales[i]!;
          invNorms[out] = shard.invNorms[i]!;
          ids.push(shard.ids[i]!);
          out += 1;
        }
      }
      if (addedCompatible.length > 0) {
        const addedBytes = encodeVectorMatrixShard({
          dims,
          ids: addedCompatible.map((entry) => entry.id),
          vectors: addedCompatible.map((entry) => entry.vector),
        });
        const addedShard = decodeVectorMatrixShard(addedBytes);
        if (addedShard) {
          for (let i = 0; i < addedShard.count; i++) {
            const base = i * dims;
            data.set(addedShard.data.subarray(base, base + dims), out * dims);
            scales[out] = addedShard.scales[i]!;
            invNorms[out] = addedShard.invNorms[i]!;
            ids.push(addedShard.ids[i]!);
            out += 1;
          }
        }
      }
      ensurePackedBlobsTable(sql);
      const shardCount = Math.ceil(out / MAX_HOT_SHARD_VECTORS);
      for (let i = 0; i < shardCount; i++) {
        const start = i * MAX_HOT_SHARD_VECTORS;
        const end = Math.min(out, start + MAX_HOT_SHARD_VECTORS);
        const existing = shards[i];
        let unchanged = existing !== undefined && existing.count === end - start;
        if (unchanged) {
          for (let j = 0; j < end - start; j++) {
            if (existing!.ids[j] !== ids[start + j]) {
              unchanged = false;
              break;
            }
          }
        }
        if (unchanged) continue;
        const bytes = encodeVectorMatrixShard({
          dims,
          ids: ids.slice(start, end),
          scales: scales.slice(start, end),
          invNorms: invNorms.slice(start, end),
          data: data.slice(start * dims, end * dims),
        });
        await putPackedBlob(sql, HOT_VECTOR_NS, hotShardKey(i), bytes);
        hotShardCache.delete(i);
      }
      for (let i = shardCount; i < shards.length; i++) {
        deletePackedBlob(sql, HOT_VECTOR_NS, hotShardKey(i));
        hotShardCache.delete(i);
      }
      knownHotShardCount.set(sql, shardCount);
    } catch (cause) {
      console.warn(
        "memory_packed_shard_sync_failed",
        cause instanceof Error ? cause.message : String(cause),
      );
      hotShardCache.clear();
      knownHotShardCount.delete(sql);
    }
  }

  function deleteHotShard(): void {
    try {
      ensurePackedBlobsTable(sql);
      for (let i = 0; i < MAX_HOT_SHARDS; i++) {
        deletePackedBlob(sql, HOT_VECTOR_NS, hotShardKey(i));
      }
    } catch (cause) {
      console.warn(
        "memory_packed_shard_delete_failed",
        cause instanceof Error ? cause.message : String(cause),
      );
    }
    hotShardCache.clear();
    knownHotShardCount.set(sql, 0);
  }

  function enqueueHotShardWork(task: () => Promise<void>): void {
    const previous = pendingHotShardWork.get(sql) ?? Promise.resolve();
    const next = previous.then(task, task).catch((cause: unknown) => {
      console.warn(
        "memory_packed_shard_work_failed",
        cause instanceof Error ? cause.message : String(cause),
      );
      hotShardCache.clear();
      knownHotShardCount.delete(sql);
    });
    pendingHotShardWork.set(sql, next);
  }

  async function drainPendingHotShardWork(): Promise<void> {
    let current = pendingHotShardWork.get(sql);
    while (current) {
      await current;
      const next = pendingHotShardWork.get(sql);
      if (next === current || next === undefined) {
        pendingHotShardWork.delete(sql);
        return;
      }
      current = next;
    }
  }

  function hydrateMemoryItems(
    ids: readonly string[],
    channelId?: string | null,
  ): Map<string, MemoryItem> {
    const byId = new Map<string, MemoryItem>();
    if (ids.length === 0) return byId;
    const chunkSize = 90;
    for (let start = 0; start < ids.length; start += chunkSize) {
      const chunk = ids.slice(start, start + chunkSize);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = sql
        .exec(
          `SELECT ${ITEM_COLS} FROM tock_memory_items WHERE id IN (${placeholders})`,
          ...chunk,
        )
        .toArray();
      for (const row of rows) {
        const item = mapMemoryItem(row);
        if (item.supersededBy !== null) continue;
        if (channelId && item.channelId !== null && item.channelId !== channelId) continue;
        byId.set(item.id, item);
      }
    }
    return byId;
  }

  function activeItemIdSet(channelId: string): Set<string> {
    const cf = channelFilter(channelId);
    return new Set(
      sql
        .exec<{ id: string }>(
          `SELECT id FROM tock_memory_items WHERE superseded_by IS NULL${cf.clause}`,
          ...cf.whereParams,
        )
        .toArray()
        .map((row) => String(row.id)),
    );
  }

  function rankWithHotShards(
    shards: readonly VectorMatrixShard[],
    queryVec: Float32Array,
    candidateLimit: number,
    channelId?: string | null,
    hydrateLimit = candidateLimit,
  ): Array<{ readonly id: string; readonly item: MemoryItem }> {
    const allowedIds = channelId ? activeItemIdSet(channelId) : undefined;
    const merged: Array<{ readonly id: string; readonly score: number }> = [];
    for (const shard of shards) {
      if (shard.dims !== queryVec.length) continue;
      for (const hit of scoreVectorMatrixShard(shard, queryVec, candidateLimit, { allowedIds })) {
        merged.push(hit);
      }
    }
    merged.sort((a, b) => b.score - a.score);
    const limited = merged.slice(0, candidateLimit);
    const toHydrate = limited.slice(0, Math.min(hydrateLimit, limited.length));
    const itemsById = hydrateMemoryItems(
      toHydrate.map((hit) => hit.id),
      channelId,
    );
    const ranking: Array<{ readonly id: string; readonly item: MemoryItem }> = [];
    for (const hit of toHydrate) {
      const item = itemsById.get(hit.id);
      if (item) ranking.push({ id: hit.id, item });
    }
    return ranking;
  }

  function readCachedVector(id: string): SqlStorageValue | undefined {
    const blob = vectorCache.get(id);
    if (blob === undefined) return undefined;
    vectorCache.delete(id);
    vectorCache.set(id, blob);
    return blob;
  }

  function writeCachedVector(id: string, blob: SqlStorageValue): void {
    if (blob === null) return;
    if (vectorCache.has(id)) vectorCache.delete(id);
    while (vectorCache.size >= MAX_VECTOR_CACHE_ENTRIES) {
      const oldest = vectorCache.keys().next().value;
      if (oldest === undefined) break;
      vectorCache.delete(oldest);
    }
    vectorCache.set(id, blob);
  }

  const searchHybrid = function* (
    query: string,
    limit = 6,
    channelId?: string | null,
  ) {
    const trimmed = query.trim();
    if (!trimmed) return yield* recent(limit, channelId);
    const candidateLimit = Math.min(Math.max(limit * 3, 20), VECTOR_CANDIDATE_LIMIT);
    const ftsHits = yield* searchFts(trimmed, candidateLimit, channelId);
    if (!isEmbedderConfigured()) return ftsHits.slice(0, limit);

    const shards = yield* Effect.promise(async () => {
      await drainPendingHotShardWork();
      return loadActiveShards();
    });
    if (shards.length > 0) {
      const queryVec = yield* getQueryVector(trimmed);
      if (shards[0]!.dims === queryVec.length) {
        const vectorRanking = rankWithHotShards(
          shards,
          queryVec,
          candidateLimit,
          channelId,
          ftsHits.length === 0 ? limit : candidateLimit,
        );
        if (ftsHits.length === 0) {
          return vectorRanking.slice(0, limit).map((entry) => entry.item);
        }
        if (vectorRanking.length === 0) return ftsHits.slice(0, limit);
        return reciprocalRankFusion([
          ftsHits.map((item) => ({ id: item.id, item })),
          vectorRanking,
        ]).slice(0, limit);
      }
    }

    const cf = channelFilter(channelId);
    // FTS-matched rows win ties so older lexical hits are not crowded out by recency alone.
    const ftsPriority =
      ftsHits.length > 0
        ? `CASE WHEN id IN (${ftsHits.map(() => "?").join(", ")}) THEN 0 ELSE 1 END, `
        : "";
    const rows = sql
      .exec(
        `SELECT ${ITEM_COLS} FROM tock_memory_items
         WHERE superseded_by IS NULL AND embedding IS NOT NULL${cf.clause}
         ORDER BY ${ftsPriority}created_at DESC LIMIT ?`,
        ...cf.whereParams,
        ...ftsHits.map((item) => item.id),
        VECTOR_CANDIDATE_LIMIT,
      )
      .toArray();
    if (rows.length === 0) return ftsHits.slice(0, limit);

    const blobsById = new Map<string, SqlStorageValue>();
    const missingIds: string[] = [];
    for (const row of rows) {
      const id = String(row.id);
      const cached = readCachedVector(id);
      if (cached !== undefined && cached !== null) {
        blobsById.set(id, cached);
      } else {
        missingIds.push(id);
      }
    }
    if (missingIds.length > 0) {
      const placeholders = missingIds.map(() => "?").join(", ");
      const fetched = sql
        .exec(
          `SELECT id, embedding FROM tock_memory_items WHERE embedding IS NOT NULL AND id IN (${placeholders})`,
          ...missingIds,
        )
        .toArray();
      for (const row of fetched) {
        if (row.embedding === null || row.embedding === undefined) continue;
        const id = String(row.id);
        writeCachedVector(id, row.embedding);
        blobsById.set(id, row.embedding);
      }
    }
    const rowsWithEmbeddings = rows.flatMap((row) => {
      const embedding = blobsById.get(String(row.id));
      return embedding === undefined
        ? []
        : [{ ...row, embedding } satisfies Record<string, SqlStorageValue>];
    });
    if (rowsWithEmbeddings.length === 0) return ftsHits.slice(0, limit);
    const queryVec = yield* getQueryVector(trimmed);
    const vectorRanking = rankEmbeddedRows(rowsWithEmbeddings, queryVec, candidateLimit, (r) =>
      mapMemoryItem(r),
    );
    if (shards.length === 0) {
      yield* Effect.promise(() => rebuildHotShardFromDb());
    }
    if (vectorRanking.length === 0) return ftsHits.slice(0, limit);
    return reciprocalRankFusion([
      ftsHits.map((item) => ({ id: item.id, item })),
      vectorRanking,
    ]).slice(0, limit);
  };

  return {
    searchHybrid,
    clearVectorCaches,
    deleteHotShard,
    syncHotShardMutation,
    enqueueHotShardWork,
    drainPendingHotShardWork,
    estimateShardCacheBytes,
    evictShardCache,
  };
}

export function mergeArchivedMemory(
  query: string,
  limit: number,
  opts: SearchWithArchiveOptions,
  channelId: string | null,
  hotHits: MemoryItem[],
): Effect.Effect<MemoryItem[]> {
  return Effect.gen(function* () {
    const archive = opts.archive ?? opts.archiveD1 ?? opts.archiveClient;
    const trimmed = query.trim();
    if (!archive || !trimmed || limit <= 0) return hotHits;

    let ownerHash = opts.ownerHash;
    if (!ownerHash && opts.owner) {
      const owner = opts.owner;
      ownerHash = yield* Effect.promise(() => hashOwner(owner));
    }
    if (!ownerHash) return hotHits;
    const archiveLimit = opts.archiveLimit ?? Math.min(Math.max(limit * 3, 20), 100);
    const rawResult = archive.searchArchivedMemory(ownerHash, trimmed, archiveLimit);
    const empty: readonly ArchivedMemoryItem[] = [];
    const archivedHits: readonly ArchivedMemoryItem[] =
      rawResult !== null && typeof (rawResult as PromiseLike<unknown>).then === "function"
        ? yield* Effect.tryPromise({
            try: () => rawResult as Promise<readonly ArchivedMemoryItem[]>,
            catch: (cause) =>
              new PackedBlobError({
                code: "storage",
                message: `archive_search_failed:${cause instanceof Error ? cause.message : String(cause)}`,
              }),
          }).pipe(Effect.orElseSucceed(() => empty))
        : yield* (rawResult as Effect.Effect<readonly ArchivedMemoryItem[]>);
    const archivedItems = archivedHits
      .filter(
        (item) =>
          item.supersededBy === null &&
          (!channelId || item.channelId === null || item.channelId === channelId),
      )
      .map((item): MemoryItem => {
        const topic = MEMORY_TOPIC_SET.has(item.topic) ? (item.topic as MemoryTopic) : "other";
        return {
          id: item.id,
          kind: (item.kind as MemoryItem["kind"]) || "fact",
          topic,
          content: item.content,
          keywords: item.keywords,
          sourceSessionId: item.sourceSessionId,
          channelId: item.channelId,
          supersededBy: item.supersededBy,
          createdAt: item.createdAt,
        };
      });
    if (archivedItems.length === 0) return hotHits;
    return reciprocalRankFusion([
      hotHits.map((item) => ({ id: item.id, item })),
      archivedItems.map((item) => ({ id: item.id, item })),
    ]).slice(0, limit);
  });
}

export function applyBatchWithEmbeddingsEffect(options: {
  readonly batch: MemoryBatchInput;
  readonly configured: boolean;
  readonly embed: (
    texts: readonly string[],
  ) => Effect.Effect<readonly Float32Array[], EmbeddingFailed>;
  readonly applyBatch: (
    batch: MemoryBatchInput,
  ) => Effect.Effect<{ addedIds: string[] }, EmbeddingFailed>;
  readonly drain: () => Promise<void>;
}): Effect.Effect<{ addedIds: string[] }, EmbeddingFailed> {
  return Effect.gen(function* () {
    const { batch, configured, embed, applyBatch, drain } = options;
    const items = batch.addItems ?? [];
    if (!configured || items.length === 0) {
      const result = yield* applyBatch(batch);
      yield* Effect.promise(drain);
      return result;
    }
    const missing = items.flatMap((item, idx) =>
      item.embedding ? [] : [{ idx, text: item.content }],
    );
    if (missing.length === 0) {
      const result = yield* applyBatch(batch);
      yield* Effect.promise(drain);
      return result;
    }
    const vectors = yield* embed(missing.map((m) => m.text));
    const enriched = items.map((item) => ({ ...item }));
    missing.forEach((m, j) => {
      enriched[m.idx]!.embedding = vectors[j];
    });
    const result = yield* applyBatch({ ...batch, addItems: enriched });
    yield* Effect.promise(drain);
    return result;
  });
}
