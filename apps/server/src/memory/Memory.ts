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
import type { MemoryTopic } from "@kiko/protocol";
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
import { EmbeddingFailed, Embeddings, encodeEmbedding } from "./Embeddings.js";
import {
  applyBatchWithEmbeddingsEffect,
  channelFilter,
  formatRecallHits,
  ITEM_COLS,
  makeMemoryVectorIndex,
  mapMemoryItem,
  mergeArchivedMemory,
  normalizeFact,
  type AddedHotVector,
  type SearchWithArchiveOptions,
} from "./memory-vector-index.js";

export type {
  SearchArchiveHandle,
  SearchWithArchiveOptions,
} from "./memory-vector-index.js";

const MAX_RECALL_CACHE_ENTRIES = 64;

export interface MemoryResetResult {
  readonly clearedCore: boolean;
  readonly clearedChannels: number;
  readonly clearedItems: number;
}

export class Memory extends Context.Service<
  Memory,
  {
    readonly hasEmbedder: () => Effect.Effect<boolean>;
    readonly invalidateCaches: () => Effect.Effect<void>;
    readonly cacheBytes: () => Effect.Effect<number>;
    readonly evictCache: (targetBytes: number) => Effect.Effect<number>;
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
  const vectorIndex = makeMemoryVectorIndex({
    sql,
    isEmbedderConfigured: () => embeddings.configured,
    getQueryVector: (text) => Cache.get(queryVectors, text),
    searchFts: (query, limit, channelId) => search(query, limit, channelId),
    recent: (limit, channelId) => recent(limit, channelId),
  });

  function bumpRecallEpoch(): void {
    recallEpoch += 1;
    recallCache.clear();
    vectorIndex.clearVectorCaches();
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
    yield* Effect.try({
      try: () => sql.exec("DELETE FROM tock_packed_blobs WHERE ns = 'mem_vec'"),
      catch: () => undefined,
    }).pipe(Effect.ignore);
  });

  const cacheBytes = Effect.fn("Memory.cacheBytes")(() =>
    Effect.sync(() => vectorIndex.estimateShardCacheBytes()),
  );

  const evictCache = Effect.fn("Memory.evictCache")((targetBytes: number) =>
    Effect.sync(() => vectorIndex.evictShardCache(targetBytes)),
  );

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

  const searchHybrid = Effect.fn("Memory.searchHybrid")(vectorIndex.searchHybrid);

  const searchWithArchive = Effect.fn("Memory.searchWithArchive")(function* (
    query: string,
    limit = 6,
    opts: SearchWithArchiveOptions = {},
  ) {
    const channelId = opts.channelId ?? null;
    const hotHits = yield* searchHybrid(query, limit, channelId);
    return yield* mergeArchivedMemory(query, limit, opts, channelId, hotHits);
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
    if (!channelId || removedIds.length > 0) vectorIndex.deleteHotShard();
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

  const applyBatchWithEmbeddings = Effect.fn("Memory.applyBatchWithEmbeddings")(
    (batch: MemoryBatchInput) =>
      applyBatchWithEmbeddingsEffect({
        batch,
        configured: embeddings.configured,
        embed: (texts) => embeddings.embed(texts),
        applyBatch: (next) => applyBatch(next),
        drain: () => vectorIndex.drainPendingHotShardWork(),
      }),
  );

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
          vectorIndex.deleteHotShard();
        }
        return deleted.count;
      }),
  );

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
      vectorIndex.enqueueHotShardWork(() => vectorIndex.syncHotShardMutation(added, removed));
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
    cacheBytes,
    evictCache,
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
