import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import { DoStorage } from "../platform/DoStorage.js";
import {
  type ChannelMemoryDoc,
  makeMemoryDocs,
  type MemoryRevision,
  type MemoryScope,
} from "./memory-docs.js";
import type { VaultKeyMissing } from "../storage/Vault.js";
import * as Clock from "effect/Clock";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import { MEMORY_TOPICS, type MemoryTopic } from "@kiko/protocol";
import { sanitizeFtsQuery } from "../lib/sql.js";
import type { MemoryItem } from "../types.js";
import {
  consolidateMemoryWithModel,
  listConsolidationFailureRows,
  recordConsolidationFailureRow,
  type MemoryBatchInput,
  type MemoryConsolidationFailure,
  ConsolidationFailed,
} from "./consolidate.js";
import {
  decodeEmbedding,
  decodeVectorMatrixShard,
  EmbeddingFailed,
  Embeddings,
  encodeEmbedding,
  encodeVectorMatrixShard,
  MAX_VECTOR_MATRIX_VECTORS,
  rankEmbeddedRows,
  reciprocalRankFusion,
  scoreVectorMatrixShard,
  type VectorMatrixShard,
} from "./Embeddings.js";
import { hashOwner, type ArchivedMemoryItem } from "../storage/ArchiveD1.js";
import {
  deletePackedBlob,
  ensurePackedBlobsTable,
  getPackedBlob,
  PackedBlobError,
  putPackedBlob,
} from "../storage/PackedBlobStore.js";

const MAX_RECALL_CACHE_ENTRIES = 64;
const VECTOR_CANDIDATE_LIMIT = 150;
const MAX_VECTOR_CACHE_ENTRIES = 150;
const HOT_VECTOR_NS = "mem_vec";
const HOT_VECTOR_KEY = "hot:0";
const MAX_HOT_SHARD_VECTORS = MAX_VECTOR_MATRIX_VECTORS;
const pendingHotShardWork = new WeakMap<SqlStorage, Promise<void>>();
const MEMORY_TOPIC_SET: ReadonlySet<string> = new Set(MEMORY_TOPICS);
const ITEM_COLS =
  "id, kind, topic, content, keywords, source_session_id, channel_id, superseded_by, created_at";

export interface MemoryResetResult {
  readonly clearedCore: boolean;
  readonly clearedChannels: number;
  readonly clearedItems: number;
}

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

function normalizeFact(text: string): string {
  return text
    .replace(/^\s*[-*]\s*/, "")
    .replace(/\s+/g, " ")
    .replace(/[.!]+$/, "")
    .trim()
    .toLowerCase();
}

function channelFilter(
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

export class Memory extends Context.Service<
  Memory,
  {
    readonly hasEmbedder: () => Effect.Effect<boolean>;
    readonly invalidateCaches: () => Effect.Effect<void>;
    readonly getCore: () => Effect.Effect<{ content: string; version: number; updatedAt: number }>;
    readonly getChannelMemory: (channelId: string) => Effect.Effect<ChannelMemoryDoc>;
    readonly listRevisions: (scope: MemoryScope, limit?: number) => Effect.Effect<MemoryRevision[]>;
    readonly listCoreRevisions: (limit?: number) => Effect.Effect<MemoryRevision[]>;
    readonly listChannelRevisions: (
      channelId: string,
      limit?: number,
    ) => Effect.Effect<MemoryRevision[]>;
    readonly restoreRevision: (
      scope: MemoryScope,
      revisionId: number,
    ) => Effect.Effect<{ restored: boolean; version?: number }>;
    readonly restoreCoreRevision: (
      revisionId: number,
    ) => Effect.Effect<{ restored: boolean; version?: number }>;
    readonly restoreChannelRevision: (
      channelId: string,
      revisionId: number,
    ) => Effect.Effect<{ restored: boolean; version?: number }>;
    readonly search: (
      query: string,
      limit?: number,
      channelId?: string | null,
    ) => Effect.Effect<MemoryItem[]>;
    readonly searchHybrid: (
      query: string,
      limit?: number,
      channelId?: string | null,
    ) => Effect.Effect<MemoryItem[], EmbeddingFailed>;
    readonly searchWithArchive: (
      query: string,
      limit?: number,
      opts?: SearchWithArchiveOptions,
    ) => Effect.Effect<MemoryItem[], EmbeddingFailed>;
    readonly reset: (channelId?: string | null) => Effect.Effect<MemoryResetResult>;
    readonly recordConsolidationFailure: (sessionId: string, error: string) => Effect.Effect<void>;
    readonly listConsolidationFailures: (
      limit?: number,
    ) => Effect.Effect<MemoryConsolidationFailure[]>;
    readonly applyBatchWithEmbeddings: (
      batch: MemoryBatchInput,
    ) => Effect.Effect<{ addedIds: string[] }, EmbeddingFailed>;
    readonly recent: (limit?: number, channelId?: string | null) => Effect.Effect<MemoryItem[]>;
    readonly listTopics: (
      channelId?: string | null,
    ) => Effect.Effect<Array<{ topic: MemoryTopic; count: number; items: MemoryItem[] }>>;
    readonly deleteTopic: (topic: MemoryTopic, channelId?: string | null) => Effect.Effect<number>;
    readonly applyBatch: (batch: MemoryBatchInput) => Effect.Effect<{ addedIds: string[] }>;
    readonly renderStableContext: (channelId?: string | null) => Effect.Effect<string>;
    readonly renderQueryRecall: (
      queryText: string,
      limit?: number,
      channelId?: string | null,
    ) => Effect.Effect<string>;
    readonly renderQueryRecallHybrid: (
      queryText: string,
      limit?: number,
      channelId?: string | null,
    ) => Effect.Effect<string, EmbeddingFailed>;
    readonly renderAutoContext: (
      queryText: string,
      channelId?: string | null,
    ) => Effect.Effect<string>;
    readonly consolidateWithModel: (
      models: Models,
      model: Model<Api>,
      sessionId: string,
      transcriptText: string,
      redact?: (text: string) => Effect.Effect<string, VaultKeyMissing>,
      channelId?: string | null,
    ) => Effect.Effect<
      { updated: boolean; addedFacts: number },
      EmbeddingFailed | ConsolidationFailed | VaultKeyMissing
    >;
  }
>()("@kiko/server/memory/Memory") {}

const make = Effect.gen(function* () {
  const { storage, sql } = yield* DoStorage;
  const embeddings = yield* Embeddings;
  /** Query vectors, cached briefly so repeated recall of the same text costs one provider call. */
  const queryVectors = yield* Cache.make({
    capacity: 32,
    timeToLive: "5 minutes",
    lookup: (text: string) =>
      embeddings
        .embed([text])
        .pipe(
          Effect.flatMap(([vec]) =>
            vec && vec.length > 0
              ? Effect.succeed(vec)
              : Effect.fail(
                  new EmbeddingFailed({ reason: "invalid_response", provider: "", detail: "" }),
                ),
          ),
        ),
  });
  const docs = makeMemoryDocs(sql);

  let recallEpoch = 0;

  const recallCache = new Map<string, string>();
  /** Bounded LRU of encoded embedding BLOBs keyed by item id so warm searches skip vector reads. */
  const vectorCache = new Map<string, SqlStorageValue>();
  let hotShardCache: { readonly key: string; readonly shard: VectorMatrixShard } | undefined;

  function bumpRecallEpoch(): void {
    recallEpoch += 1;
    recallCache.clear();
    vectorCache.clear();
    hotShardCache = undefined;
  }

  interface AddedHotVector {
    readonly id: string;
    readonly vector: Float32Array;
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

  /** @mutants-skip A cache: recall returns the same text with or without it. */
  function setRecallCache(key: string, value: string): void {
    if (recallCache.size >= MAX_RECALL_CACHE_ENTRIES && !recallCache.has(key)) {
      const oldest = recallCache.keys().next().value;
      if (oldest !== undefined) recallCache.delete(oldest);
    }
    recallCache.set(key, value);
  }

  const hasEmbedder = Effect.fn("Memory.hasEmbedder")(() => Effect.succeed(embeddings.configured));

  const invalidateCaches = Effect.fn("Memory.invalidateCaches")(function* () {
    docs.clear();
    yield* Cache.invalidateAll(queryVectors);
    bumpRecallEpoch();
  });

  const getCore = Effect.fn("Memory.getCore")(() => Effect.sync(docs.readCore));

  const getChannelMemory = Effect.fn("Memory.getChannelMemory")((channelId: string) =>
    Effect.sync(() => docs.readChannelMemory(channelId)),
  );

  const listRevisions = Effect.fn("Memory.listRevisions")((scope: MemoryScope, limit = 20) =>
    Effect.sync(() => docs.listRevisions(scope, limit)),
  );

  const listCoreRevisions = Effect.fn("Memory.listCoreRevisions")(function* (limit = 20) {
    return yield* listRevisions({ kind: "core" }, limit);
  });

  const listChannelRevisions = Effect.fn("Memory.listChannelRevisions")(function* (
    channelId: string,
    limit = 20,
  ) {
    return yield* listRevisions({ kind: "channel", channelId }, limit);
  });

  const restoreRevision = Effect.fn("Memory.restoreRevision")(function* (
    scope: MemoryScope,
    revisionId: number,
  ): Effect.fn.Return<{ restored: boolean; version?: number }> {
    const content = docs.revisionContent(scope, revisionId);
    if (content === undefined) return { restored: false };
    if (scope.kind === "core") {
      yield* applyBatch({ coreContent: content, coreSource: `restore:${revisionId}` });
      return { restored: true, version: (yield* getCore()).version };
    }
    yield* applyBatch({
      channelId: scope.channelId,
      channelContent: content,
      coreSource: `restore:${revisionId}`,
    });
    return { restored: true, version: (yield* getChannelMemory(scope.channelId)).version };
  });

  const restoreCoreRevision = Effect.fn("Memory.restoreCoreRevision")(function* (
    revisionId: number,
  ): Effect.fn.Return<{ restored: boolean; version?: number }> {
    return yield* restoreRevision({ kind: "core" }, revisionId);
  });

  const restoreChannelRevision = Effect.fn("Memory.restoreChannelRevision")(function* (
    channelId: string,
    revisionId: number,
  ): Effect.fn.Return<{ restored: boolean; version?: number }> {
    return yield* restoreRevision({ kind: "channel", channelId }, revisionId);
  });

  const search = Effect.fn("Memory.search")(function* (
    query: string,
    limit = 6,
    channelId?: string | null,
  ) {
    const fts = sanitizeFtsQuery(query, { maxTokens: 12 });
    if (!fts) return yield* recent(limit, channelId);
    const cf = channelFilter(channelId, "m.channel_id", { prioritize: true });
    return sql
      .exec(
        `SELECT m.id, m.kind, m.topic, m.content, m.keywords, m.source_session_id, m.channel_id, m.superseded_by, m.created_at
         FROM tock_memory_fts f JOIN tock_memory_items m ON m.id = f.id
         WHERE tock_memory_fts MATCH ? AND m.superseded_by IS NULL${cf.clause}
         ORDER BY ${cf.orderPrefix}bm25(tock_memory_fts) ASC, m.created_at DESC LIMIT ?`,
        fts,
        ...cf.whereParams,
        ...cf.orderParams,
        limit,
      )
      .toArray()
      .map((r) => mapMemoryItem(r));
  });

  const searchHybrid = Effect.fn("Memory.searchHybrid")(function* (
    query: string,
    limit = 6,
    channelId?: string | null,
  ) {
    const trimmed = query.trim();
    if (!trimmed) return yield* recent(limit, channelId);
    const candidateLimit = Math.min(Math.max(limit * 3, 20), VECTOR_CANDIDATE_LIMIT);
    const ftsHits = yield* search(trimmed, candidateLimit, channelId);
    if (!embeddings.configured) return ftsHits.slice(0, limit);

    const shard = yield* Effect.promise(async () => {
      await drainPendingHotShardWork();
      return loadHotShard();
    });
    if (shard) {
      const queryVec = yield* Cache.get(queryVectors, trimmed);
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
    const queryVec = yield* Cache.get(queryVectors, trimmed);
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
  });

  const searchWithArchive = Effect.fn("Memory.searchWithArchive")(function* (
    query: string,
    limit = 6,
    opts: SearchWithArchiveOptions = {},
  ) {
    const channelId = opts.channelId ?? null;
    const hotHits = yield* searchHybrid(query, limit, channelId);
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

  const reset = Effect.fn("Memory.reset")(function* (channelId?: string | null) {
    const now = yield* Clock.currentTimeMillis;
    let clearedCore = false;
    let clearedChannels = 0;
    let clearedItems = 0;
    let removedIds: string[] = [];
    storage.transactionSync(() => {
      if (channelId) {
        removedIds = sql
          .exec<{ id: string }>(
            "SELECT id FROM tock_memory_items WHERE channel_id = ?",
            channelId,
          )
          .toArray()
          .map((row) => String(row.id));
        clearedItems = removedIds.length;
        if (clearedItems > 0) {
          sql.exec(
            "DELETE FROM tock_memory_fts WHERE id IN (SELECT id FROM tock_memory_items WHERE channel_id = ?)",
            channelId,
          );
          sql.exec("DELETE FROM tock_memory_items WHERE channel_id = ?", channelId);
        }
        clearedChannels = sql
          .exec<{ channel_id: string }>(
            `SELECT channel_id FROM tock_channel_memory WHERE channel_id = ?`,
            channelId,
          )
          .toArray().length;
        sql.exec(`DELETE FROM tock_channel_memory WHERE channel_id = ?`, channelId);
        sql.exec(`DELETE FROM tock_channel_memory_revisions WHERE channel_id = ?`, channelId);
        docs.forgetChannel(channelId);
        return;
      }
      clearedItems = Number(
        sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM tock_memory_items`).one().c ?? 0,
      );
      clearedChannels = Number(
        sql.exec<{ c: number }>(`SELECT COUNT(*) AS c FROM tock_channel_memory`).one().c ?? 0,
      );
      sql.exec(
        `UPDATE tock_memory_core SET content = '', version = 1, updated_at = ? WHERE id = 1`,
        now,
      );
      for (const tbl of [
        "tock_memory_revisions",
        "tock_channel_memory",
        "tock_channel_memory_revisions",
        "tock_memory_items",
        "tock_memory_fts",
      ]) {
        sql.exec(`DELETE FROM ${tbl}`);
      }
      clearedCore = true;
      docs.clear();
    });
    bumpRecallEpoch();
    if (!channelId || removedIds.length > 0) deleteHotShard();
    return { clearedCore, clearedChannels, clearedItems };
  });

  const recordConsolidationFailure = Effect.fn("Memory.recordConsolidationFailure")(
    (sessionId: string, error: string) =>
      Effect.map(Clock.currentTimeMillis, (now): void => {
        recordConsolidationFailureRow(sql, sessionId, error, now);
      }),
  );

  const listConsolidationFailures = Effect.fn("Memory.listConsolidationFailures")((limit = 20) =>
    Effect.sync((): MemoryConsolidationFailure[] => {
      return listConsolidationFailureRows(sql, limit);
    }),
  );

  const applyBatchWithEmbeddings = Effect.fn("Memory.applyBatchWithEmbeddings")(function* (
    batch: MemoryBatchInput,
  ) {
    const items = batch.addItems ?? [];
    if (!embeddings.configured || items.length === 0) {
      const result = yield* applyBatch(batch);
      yield* Effect.promise(() => drainPendingHotShardWork());
      return result;
    }
    const missing = items.flatMap((item, idx) =>
      item.embedding ? [] : [{ idx, text: item.content }],
    );
    if (missing.length === 0) {
      const result = yield* applyBatch(batch);
      yield* Effect.promise(() => drainPendingHotShardWork());
      return result;
    }
    const vectors = yield* embeddings.embed(missing.map((m) => m.text));
    const enriched = items.map((item) => ({ ...item }));
    missing.forEach((m, j) => {
      enriched[m.idx]!.embedding = vectors[j];
    });
    const result = yield* applyBatch({ ...batch, addItems: enriched });
    yield* Effect.promise(() => drainPendingHotShardWork());
    return result;
  });

  const recent = Effect.fn("Memory.recent")((limit = 8, channelId?: string | null) =>
    Effect.sync((): MemoryItem[] => {
      const cf = channelFilter(channelId, "channel_id", { prioritize: true });
      return sql
        .exec(
          `SELECT ${ITEM_COLS} FROM tock_memory_items WHERE superseded_by IS NULL${cf.clause} ORDER BY ${cf.orderPrefix}created_at DESC LIMIT ?`,
          ...cf.whereParams,
          ...cf.orderParams,
          limit,
        )
        .toArray()
        .map((r) => mapMemoryItem(r));
    }),
  );

  const listTopics = Effect.fn("Memory.listTopics")((channelId?: string | null) =>
    Effect.sync((): Array<{ topic: MemoryTopic; count: number; items: MemoryItem[] }> => {
      const cf = channelFilter(channelId);
      const rows = sql
        .exec(
          `SELECT ${ITEM_COLS} FROM tock_memory_items WHERE superseded_by IS NULL${cf.clause} ORDER BY topic ASC, created_at DESC LIMIT 100`,
          ...cf.whereParams,
        )
        .toArray();
      const groups = new Map<MemoryTopic, MemoryItem[]>();
      for (const r of rows) {
        const item = mapMemoryItem(r);
        const t = item.topic ?? "other";
        const list = groups.get(t) ?? [];
        list.push(item);
        groups.set(t, list);
      }
      return [...groups.entries()].map(([topic, items]) => ({ topic, count: items.length, items }));
    }),
  );

  const deleteTopic = Effect.fn("Memory.deleteTopic")(
    (topic: MemoryTopic, channelId?: string | null) =>
      Effect.sync((): number => {
        const cf = channelFilter(channelId, "channel_id", { exact: true });
        const condition = `topic = ? AND superseded_by IS NULL${cf.clause}`;
        const params = [topic, ...cf.whereParams];
        const deleted = storage.transactionSync(() => {
          const ids = sql
            .exec<{ id: string }>(`SELECT id FROM tock_memory_items WHERE ${condition}`, ...params)
            .toArray()
            .map((row) => String(row.id));
          if (ids.length === 0) return { count: 0, ids };
          // FTS5 cannot seek on id. Match the entire set before superseding the source rows.
          sql.exec(`DELETE FROM tock_memory_fts WHERE id IN (SELECT id FROM tock_memory_items WHERE ${condition})`, ...params);
          sql.exec(`UPDATE tock_memory_items SET superseded_by = 'deleted' WHERE ${condition}`, ...params);
          return { count: ids.length, ids };
        });
        if (deleted.count > 0) {
          bumpRecallEpoch();
          deleteHotShard();
        }
        return deleted.count;
      }),
  );

  function mapMemoryItem(r: Record<string, SqlStorageValue>): MemoryItem {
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

  function insertMemoryItem(
    item: NonNullable<MemoryBatchInput["addItems"]>[number],
    now: number,
  ): {
    readonly id: string;
    readonly supersededId: string | null;
    readonly vector: Float32Array | null;
  } {
    const id = crypto.randomUUID();
    const supersedesId = item.supersedesId?.trim() || undefined;
    const keywords = (item.keywords ?? "").trim();
    const vector = item.embedding
      ? item.embedding instanceof Float32Array
        ? item.embedding
        : new Float32Array(item.embedding)
      : null;
    sql.exec(
      `INSERT INTO tock_memory_items (id, kind, topic, content, keywords, source_session_id, channel_id, superseded_by, created_at, embedding)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      id,
      item.kind,
      item.topic ?? "other",
      item.content,
      keywords,
      item.sourceSessionId ?? null,
      item.channelId ?? null,
      now,
      vector ? encodeEmbedding(vector) : null,
    );
    sql.exec(
      `INSERT INTO tock_memory_fts (id, content, keywords) VALUES (?, ?, ?)`,
      id,
      item.content,
      keywords,
    );
    let supersededId: string | null = null;
    if (supersedesId) {
      // Validate the target: must exist, still be active, and live in the same
      // channel scope (both global or the same channel). Otherwise ignore it.
      const target = sql
        .exec<{ channel_id: string | null; superseded_by: string | null }>(
          `SELECT channel_id, superseded_by FROM tock_memory_items WHERE id = ?`,
          supersedesId,
        )
        .toArray()[0];
      if (
        target &&
        target.superseded_by === null &&
        (target.channel_id ?? null) === (item.channelId ?? null)
      ) {
        sql.exec(`UPDATE tock_memory_items SET superseded_by = ? WHERE id = ?`, id, supersedesId);
        sql.exec(`DELETE FROM tock_memory_fts WHERE id = ?`, supersedesId);
        supersededId = supersedesId;
      }
    }
    return { id, supersededId, vector };
  }

  const applyBatch = Effect.fn("Memory.applyBatch")(function* (
    batch: MemoryBatchInput,
  ): Effect.fn.Return<{ addedIds: string[] }> {
    const now = yield* Clock.currentTimeMillis;
    const addedIds: string[] = [];
    const addedVectors: AddedHotVector[] = [];
    const removedIds = new Set<string>();
    let mutated = false;
    storage.transactionSync(() => {
      if (typeof batch.coreContent === "string") {
        mutated =
          docs.writeDocWithRevision(
            { kind: "core" },
            batch.coreContent,
            batch.coreSource ?? "write",
            now,
          ) || mutated;
      }
      if (batch.channelId && typeof batch.channelContent === "string") {
        mutated =
          docs.writeDocWithRevision(
            { kind: "channel", channelId: batch.channelId },
            batch.channelContent,
            batch.coreSource ?? "write",
            now,
          ) || mutated;
      }
      if ((batch.addItems?.length ?? 0) > 0) {
        const existingNorm = new Set(
          sql
            .exec<{ content: string; channel_id: string | null }>(
              `SELECT content, channel_id FROM tock_memory_items WHERE superseded_by IS NULL ORDER BY created_at DESC LIMIT 250`,
            )
            .toArray()
            .map((r) => `${r.channel_id ?? ""}:${normalizeFact(String(r.content))}`),
        );
        for (const item of batch.addItems ?? []) {
          const supersedesId = item.supersedesId?.trim() || undefined;
          const normKey = `${item.channelId ?? ""}:${normalizeFact(item.content)}`;
          if (!supersedesId && existingNorm.has(normKey)) continue;
          existingNorm.add(normKey);
          const inserted = insertMemoryItem(item, now);
          addedIds.push(inserted.id);
          if (inserted.vector) addedVectors.push({ id: inserted.id, vector: inserted.vector });
          if (inserted.supersededId) removedIds.add(inserted.supersededId);
          mutated = true;
        }
      }
    });
    if (mutated) bumpRecallEpoch();
    if (addedVectors.length > 0 || removedIds.size > 0) {
      const added = addedVectors;
      const removed = new Set(removedIds);
      enqueueHotShardWork(() => syncHotShardMutation(added, removed));
      yield* Effect.promise(() => drainPendingHotShardWork());
    }
    return { addedIds };
  });

  const renderStableContext = Effect.fn("Memory.renderStableContext")(function* (
    channelId?: string | null,
  ) {
    const parts: string[] = [];
    const core = yield* getCore();
    if (core.content.trim()) parts.push(`## Core Memory\n${core.content.trim()}`);
    if (channelId) {
      const ch = yield* getChannelMemory(channelId);
      if (ch.content.trim()) parts.push(`## Channel Memory\n${ch.content.trim()}`);
    }
    return parts.join("\n\n");
  });

  function formatRecallHits(hits: readonly MemoryItem[]): string {
    if (hits.length === 0) return "";
    return `## Relevant Memory\n${hits.map((h) => `- (${h.kind}, ${h.channelId ? "channel" : "global"}) ${h.content}`).join("\n")}`;
  }

  const renderQueryRecall = Effect.fn("Memory.renderQueryRecall")(function* (
    queryText: string,
    limit = 6,
    channelId?: string | null,
  ) {
    const trimmed = queryText.trim();
    if (!trimmed) return "";
    const key = `${recallEpoch}\0fts\0${channelId ?? ""}\0${limit}\0${trimmed}`;
    const cached = recallCache.get(key);
    if (cached !== undefined) return cached;
    const rendered = formatRecallHits(yield* search(trimmed, limit, channelId));
    setRecallCache(key, rendered);
    return rendered;
  });

  const renderQueryRecallHybrid = Effect.fn("Memory.renderQueryRecallHybrid")(function* (
    queryText: string,
    limit = 6,
    channelId?: string | null,
  ) {
    const trimmed = queryText.trim();
    if (!trimmed) return "";
    const key = `${recallEpoch}\0hybrid\0${channelId ?? ""}\0${limit}\0${trimmed}`;
    const cached = recallCache.get(key);
    if (cached !== undefined) return cached;
    const epochBefore = recallEpoch;
    const rendered = formatRecallHits(yield* searchHybrid(trimmed, limit, channelId));
    if (recallEpoch === epochBefore) setRecallCache(key, rendered);
    return rendered;
  });

  const renderAutoContext = Effect.fn("Memory.renderAutoContext")(function* (
    queryText: string,
    channelId?: string | null,
  ) {
    return [
      yield* renderStableContext(channelId),
      yield* renderQueryRecall(queryText, 6, channelId),
    ]
      .filter(Boolean)
      .join("\n\n");
  });

  const consolidateWithModel = (
    models: Models,
    model: Model<Api>,
    sessionId: string,
    transcriptText: string,
    redact?: (text: string) => Effect.Effect<string, VaultKeyMissing>,
    channelId?: string | null,
  ) =>
    consolidateMemoryWithModel(
      { getCore, getChannelMemory, search, recent, applyBatchWithEmbeddings },
      models,
      model,
      sessionId,
      transcriptText,
      redact,
      channelId,
    );

  return Memory.of({
    hasEmbedder,
    invalidateCaches,
    getCore,
    getChannelMemory,
    listRevisions,
    listCoreRevisions,
    listChannelRevisions,
    restoreRevision,
    restoreCoreRevision,
    restoreChannelRevision,
    search,
    searchHybrid,
    searchWithArchive,
    reset,
    recordConsolidationFailure,
    listConsolidationFailures,
    applyBatchWithEmbeddings,
    recent,
    listTopics,
    deleteTopic,
    applyBatch,
    renderStableContext,
    renderQueryRecall,
    renderQueryRecallHybrid,
    renderAutoContext,
    consolidateWithModel,
  });
});

export const layer = Layer.effect(Memory, make);
