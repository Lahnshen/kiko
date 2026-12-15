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
const HOT_VECTOR_KEY = "hot:0";
const MAX_HOT_SHARD_VECTORS = MAX_VECTOR_MATRIX_VECTORS;
const pendingHotShardWork = new WeakMap<SqlStorage, Promise<void>>();
const MEMORY_TOPIC_SET: ReadonlySet<string> = new Set(MEMORY_TOPICS);
export const ITEM_COLS =
  "id, kind, topic, content, keywords, source_session_id, channel_id, superseded_by, created_at";

export type SearchArchiveHandle = {
  readonly searchArchivedMemory: (
    ownerHash: string,
    query: string,
    limit?: number,
  ) => Promise<readonly ArchivedMemoryItem[]> | Effect.Effect<readonly ArchivedMemoryItem[]>;
};

export interface SearchWithArchiveOptions {
  readonly channelId?: string | null;
  readonly archive?: SearchArchiveHandle;
  readonly archiveD1?: SearchArchiveHandle;
  readonly archiveClient?: SearchArchiveHandle;
  readonly ownerHash?: string;
  readonly owner?: string;
  readonly archiveLimit?: number;
}

export interface AddedHotVector {
  readonly id: string;
  readonly vector: Float32Array;
}

export function formatRecallHits(hits: readonly MemoryItem[]): string {
  if (hits.length === 0) return "";
  return `## Relevant Memory\n${hits.map((h) => `- (${h.kind}, ${h.channelId ? "channel" : "global"}) ${h.content}`).join("\n")}`;
}

export function normalizeFact(text: string): string {
  return text
    .replace(/^\s*[-*]\s*/, "")
    .replace(/\s+/g, " ")
    .replace(/[.!]+$/, "")
    .trim()
    .toLowerCase();
}

export function channelFilter(
  channelId: string | null | undefined,
  col = "channel_id",
  opts: { readonly exact?: boolean; readonly prioritize?: boolean } = {},
) {
  if (!channelId) {
    return {
      clause: "",
      orderPrefix: "",
      whereParams: [] as SqlStorageValue[],
      orderParams: [] as SqlStorageValue[],
    };
  }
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
    id: String(r.id),
    kind: (String(r.kind) as MemoryItem["kind"]) || "fact",
    topic: MEMORY_TOPIC_SET.has(t) ? (t as MemoryTopic) : "other",
    content: String(r.content),
    keywords: r.keywords ? String(r.keywords) : "",
    sourceSessionId: r.source_session_id ? String(r.source_session_id) : null,
    channelId: r.channel_id ? String(r.channel_id) : null,
    supersededBy: r.superseded_by ? String(r.superseded_by) : null,
    createdAt: Number(r.created_at),
  };
}

export function makeMemoryVectorIndex(deps: {
  readonly sql: SqlStorage;
  readonly isEmbedderConfigured: () => boolean;
  readonly getQueryVector: (text: string) => Effect.Effect<Float32Array, EmbeddingFailed>;
  readonly searchFts: (
    query: string,
    limit: number,
    channelId?: string | null,
  ) => Effect.Effect<MemoryItem[]>;
  readonly recent: (limit?: number, channelId?: string | null) => Effect.Effect<MemoryItem[]>;
}) {
  const { sql, isEmbedderConfigured, getQueryVector, searchFts, recent } = deps;
  /** Bounded LRU of encoded embedding BLOBs keyed by item id so warm searches skip vector reads. */
  const vectorCache = new Map<string, SqlStorageValue>();
  let hotShardCache: { readonly key: string; readonly shard: VectorMatrixShard } | undefined;

  function clearVectorCaches(): void {
    vectorCache.clear();
    hotShardCache = undefined;
  }

  async function loadHotShard(): Promise<VectorMatrixShard | null> {
    try {
      ensurePackedBlobsTable(sql);
      const entry = await getPackedBlob(sql, HOT_VECTOR_NS, HOT_VECTOR_KEY);
      if (entry === undefined) {
        hotShardCache = undefined;
        return null;
      }
      const key = `${entry.version}:${entry.crc32}:${entry.updatedAt}`;
      if (hotShardCache?.key === key) return hotShardCache.shard;
      const shard = decodeVectorMatrixShard(entry.bytes);
      if (!shard) return null;
      hotShardCache = { key, shard };
      return shard;
    } catch (cause) {
      console.warn(
        "memory_packed_shard_read_failed",
        cause instanceof Error ? cause.message : String(cause),
      );
      hotShardCache = undefined;
      return null;
    }
  }

  async function rebuildHotShardFromDb(): Promise<void> {
    try {
      ensurePackedBlobsTable(sql);
      const rows = sql
        .exec<{ id: string; embedding: SqlStorageValue }>(
          `SELECT id, embedding FROM tock_memory_items
           WHERE superseded_by IS NULL AND embedding IS NOT NULL
           ORDER BY created_at DESC LIMIT ?`,
          MAX_HOT_SHARD_VECTORS,
        )
        .toArray();
      const ids: string[] = [];
      const vectors: Float32Array[] = [];
      let dims = 0;
      for (const row of rows) {
        const vec = decodeEmbedding(row.embedding);
        if (!vec || vec.length === 0) continue;
        if (dims === 0) dims = vec.length;
        if (vec.length !== dims) continue;
        ids.push(String(row.id));
        vectors.push(vec);
      }
      if (vectors.length === 0) {
        deletePackedBlob(sql, HOT_VECTOR_NS, HOT_VECTOR_KEY);
        hotShardCache = undefined;
        return;
      }
      const bytes = encodeVectorMatrixShard({ dims, ids, vectors });
      await putPackedBlob(sql, HOT_VECTOR_NS, HOT_VECTOR_KEY, bytes);
      hotShardCache = undefined;
    } catch (cause) {
      console.warn(
        "memory_packed_shard_rebuild_failed",
        cause instanceof Error ? cause.message : String(cause),
      );
      hotShardCache = undefined;
    }
  }

  async function syncHotShardMutation(
    added: readonly AddedHotVector[],
    removed: ReadonlySet<string>,
  ): Promise<void> {
    if (added.length === 0 && removed.size === 0) return;
    try {
      const current = await loadHotShard();
      if (!current) {
        if (added.length > 0) await rebuildHotShardFromDb();
        return;
      }
      const dims = current.dims;
      const addedCompatible = added.filter((entry) => entry.vector.length === dims);
      const keptIndices: number[] = [];
      for (let i = 0; i < current.count; i++) {
        if (!removed.has(current.ids[i]!)) keptIndices.push(i);
      }
      if (keptIndices.length === current.count && addedCompatible.length === 0) return;
      if (keptIndices.length + addedCompatible.length > MAX_HOT_SHARD_VECTORS) {
        await rebuildHotShardFromDb();
        return;
      }
      const count = keptIndices.length + addedCompatible.length;
      if (count === 0) {
        ensurePackedBlobsTable(sql);
        deletePackedBlob(sql, HOT_VECTOR_NS, HOT_VECTOR_KEY);
        hotShardCache = undefined;
        return;
      }
      const ids: string[] = [];
      const scales = new Float32Array(count);
      const invNorms = new Float32Array(count);
      const data = new Int8Array(count * dims);
      let outIndex = 0;
      for (const oldIndex of keptIndices) {
        const outBase = outIndex * dims;
        const oldBase = oldIndex * dims;
        data.set(current.data.subarray(oldBase, oldBase + dims), outBase);
        scales[outIndex] = current.scales[oldIndex]!;
        invNorms[outIndex] = current.invNorms[oldIndex]!;
        ids.push(current.ids[oldIndex]!);
        outIndex += 1;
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
            const outBase = outIndex * dims;
            const addedBase = i * dims;
            data.set(addedShard.data.subarray(addedBase, addedBase + dims), outBase);
            scales[outIndex] = addedShard.scales[i]!;
            invNorms[outIndex] = addedShard.invNorms[i]!;
            ids.push(addedShard.ids[i]!);
            outIndex += 1;
          }
        }
      }
      const bytes = encodeVectorMatrixShard({ dims, ids, scales, invNorms, data });
      ensurePackedBlobsTable(sql);
      await putPackedBlob(sql, HOT_VECTOR_NS, HOT_VECTOR_KEY, bytes);
      hotShardCache = undefined;
    } catch (cause) {
      console.warn(
        "memory_packed_shard_sync_failed",
        cause instanceof Error ? cause.message : String(cause),
      );
      hotShardCache = undefined;
    }
  }

  function deleteHotShard(): void {
    try {
      ensurePackedBlobsTable(sql);
      deletePackedBlob(sql, HOT_VECTOR_NS, HOT_VECTOR_KEY);
    } catch (cause) {
      console.warn(
        "memory_packed_shard_delete_failed",
        cause instanceof Error ? cause.message : String(cause),
      );
    }
    hotShardCache = undefined;
  }

  function enqueueHotShardWork(task: () => Promise<void>): void {
    const previous = pendingHotShardWork.get(sql) ?? Promise.resolve();
    const next = previous.then(task, task).catch((cause: unknown) => {
      console.warn(
        "memory_packed_shard_work_failed",
        cause instanceof Error ? cause.message : String(cause),
      );
      hotShardCache = undefined;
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

  function rankWithHotShard(
    shard: VectorMatrixShard,
    queryVec: Float32Array,
    candidateLimit: number,
    channelId?: string | null,
    hydrateLimit = candidateLimit,
  ): Array<{ readonly id: string; readonly item: MemoryItem }> {
    const allowedIds = channelId ? activeItemIdSet(channelId) : undefined;
    const scores = scoreVectorMatrixShard(
      shard,
      queryVec,
      allowedIds ? shard.count : candidateLimit,
      { allowedIds },
    );
    const limited = allowedIds ? scores.slice(0, candidateLimit) : scores;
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

    const shard = yield* Effect.promise(async () => {
      await drainPendingHotShardWork();
      return loadHotShard();
    });
    if (shard) {
      const queryVec = yield* getQueryVector(trimmed);
      if (shard.dims === queryVec.length) {
        const vectorRanking = rankWithHotShard(
          shard,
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
    if (!shard) {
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
