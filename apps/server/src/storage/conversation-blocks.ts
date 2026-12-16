import { deflateRawSync, inflateRawSync } from "node:zlib";
import type { EntryRecord } from "@earendil-works/pi-durable";

/** Entries packed into one cold block per work item. */
export const DEFAULT_BLOCK_SIZE = 32;
/** Newest entries left in `pi_entries` for cheap hot reads and active-head checks. */
export const DEFAULT_KEEP_HOT_TAIL = 32;
/** SQLite bills a row as retired around 4 KiB; avoid churning blocks below two of these. */
export const RETIRED_ROW_THRESHOLD_BYTES = 4096;

const DEFAULT_MIN_TOTAL_BYTES = RETIRED_ROW_THRESHOLD_BYTES * 2;
const BLOCK_FORMAT_VERSION = 0x01;
const COMPRESSED_BLOB_MAGIC = 0x01;

const BLOCKS_TABLE = `CREATE TABLE IF NOT EXISTS pi_entry_blocks (
  conversation_id INTEGER NOT NULL,
  first_id        INTEGER NOT NULL,
  last_id         INTEGER NOT NULL,
  entry_count     INTEGER NOT NULL,
  raw_bytes       INTEGER NOT NULL,
  block           BLOB NOT NULL,
  dedupe_key      TEXT,
  PRIMARY KEY (conversation_id, first_id)
) WITHOUT ROWID, STRICT`;

const blocksSchemaReady = new WeakSet<SqlStorage>();
export const TURN_PACK_SYNC_KIND = "tock.turnpack.sync";
const TURN_PACK_DEDUPE_LIMIT = 64;
const TURN_PACK_DEDUPE_HYDRATE_LIMIT = 16;
const turnPackDedupeCache = new WeakMap<SqlStorage, Map<number, Map<string, number>>>();

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export type PackedEntryItem = {
  readonly id: number;
  readonly commitSeq: number;
  readonly head: number | null;
  readonly record: unknown;
};

export type PackedEntriesBlock = {
  readonly block: Uint8Array;
  readonly rawBytes: number;
  readonly compressedBytes: number;
};

export type CompactionOptions = {
  readonly blockSize?: number;
  readonly keepHotTail?: number;
  readonly minTotalBytes?: number;
  /** Optional Durable Object transaction wrapper; falls back to sequential writes with rollback. */
  readonly transactionSync?: (closure: () => void) => void;
};

export type CompactionResult = {
  readonly blocksCreated: number;
  readonly entriesPacked: number;
  readonly rawBytes: number;
  readonly compressedBytes: number;
  readonly savedBytes: number;
};

export type CompactColdBlocksResult = CompactionResult & {
  readonly conversationsCompacted: number;
};

export type ReadConversationEntriesOptions = {
  /** Exclusive lower bound on entry ID. */
  readonly afterId?: number;
  /** Exclusive upper bound on entry ID. */
  readonly beforeId?: number;
  readonly limit?: number;
};

/**
 * Adds the cold-block table to legacy stores. The probe bills no rows while a migrated store
 * pays one idempotent `CREATE TABLE IF NOT EXISTS`.
 */
export function ensureConversationBlocksSchema(sql: SqlStorage): void {
  if (blocksSchemaReady.has(sql)) return;
  try {
    sql.exec("SELECT dedupe_key FROM pi_entry_blocks LIMIT 0").toArray();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error.message.includes("no such table")) {
      sql.exec(BLOCKS_TABLE);
    } else if (error.message.includes("no such column")) {
      sql.exec("ALTER TABLE pi_entry_blocks ADD COLUMN dedupe_key TEXT");
    } else {
      throw error;
    }
  }
  blocksSchemaReady.add(sql);
}

/**
 * Detects live blocks without creating the table: missing tables bill zero rows and keep
 * callers on their existing read-only SQLite path.
 */
export function probeConversationBlocks(sql: SqlStorage): boolean {
  try {
    return sql.exec("SELECT 1 FROM pi_entry_blocks LIMIT 1").toArray().length > 0;
  } catch (error) {
    if (error instanceof Error && error.message.includes("no such table")) return false;
    throw error;
  }
}

/**
 * Encodes a sorted slice of entries into one deflate-raw frame with a 1-byte version header.
 * Repeated JSON keys, roles, tool schemas, and timestamps compress together across turns.
 */
export function packEntriesBlock(entries: ReadonlyArray<PackedEntryItem>): PackedEntriesBlock {
  const sorted = [...entries].sort((left, right) => left.id - right.id);
  const raw = encoder.encode(JSON.stringify(sorted));
  const compressed = deflateRawSync(raw);
  const block = new Uint8Array(compressed.byteLength + 1);
  block[0] = BLOCK_FORMAT_VERSION;
  block.set(compressed, 1);
  return { block, rawBytes: raw.byteLength, compressedBytes: block.byteLength };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePackedEntry(value: unknown): PackedEntryItem {
  if (!isRecord(value)) throw new Error("conversation block entry is not an object");
  const id = value["id"];
  const commitSeq = value["commitSeq"];
  const head = value["head"];
  if (typeof id !== "number" || !Number.isSafeInteger(id)) {
    throw new Error("conversation block entry has an invalid id");
  }
  if (typeof commitSeq !== "number" || !Number.isSafeInteger(commitSeq)) {
    throw new Error("conversation block entry has an invalid commitSeq");
  }
  if (head !== null && (typeof head !== "number" || !Number.isSafeInteger(head))) {
    throw new Error("conversation block entry has an invalid head");
  }
  if (!Object.prototype.hasOwnProperty.call(value, "record")) {
    throw new Error("conversation block entry is missing its record");
  }
  return { id, commitSeq, head, record: value["record"] };
}

/** Inflates and validates one block's entries in ascending ID order. */
export function unpackEntriesBlock(block: Uint8Array): PackedEntryItem[] {
  if (block.byteLength < 2) throw new Error("conversation block is truncated");
  const version = block[0];
  if (version !== BLOCK_FORMAT_VERSION) {
    throw new Error(`unsupported conversation block version: ${String(version)}`);
  }
  let inflated: Uint8Array;
  try {
    inflated = new Uint8Array(inflateRawSync(block.subarray(1)));
  } catch (error) {
    throw new Error("conversation block inflate failed", { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(inflated)) as unknown;
  } catch (error) {
    throw new Error("conversation block JSON parse failed", { cause: error });
  }
  if (!Array.isArray(parsed)) throw new Error("conversation block payload is not an array");
  const entries = parsed.map(parsePackedEntry);
  for (let index = 1; index < entries.length; index++) {
    if (entries[index]!.id <= entries[index - 1]!.id) {
      throw new Error("conversation block entries are not strictly sorted");
    }
  }
  return entries;
}

/** Point lookup by ID within a packed block, using binary search over its sorted entries. */
export function findEntryInBlock(block: Uint8Array, entryId: number): PackedEntryItem | undefined {
  const entries = unpackEntriesBlock(block);
  let low = 0;
  let high = entries.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const item = entries[middle]!;
    if (item.id === entryId) return item;
    if (item.id < entryId) low = middle + 1;
    else high = middle - 1;
  }
  return undefined;
}

/** Point lookup across cold blocks for one conversation after a hot-row miss. */
export function findConversationBlockEntry(
  sql: SqlStorage,
  conversationId: number,
  entryId: number,
): PackedEntryItem | undefined {
  const row = sql
    .exec<{ block: ArrayBuffer }>(
      "SELECT block FROM pi_entry_blocks WHERE conversation_id = ? AND first_id <= ? AND last_id >= ? LIMIT 1",
      conversationId,
      entryId,
      entryId,
    )
    .toArray()[0];
  return row === undefined ? undefined : findEntryInBlock(toBytes(row.block), entryId);
}

/** Looks up a TurnPack dedupe key in RAM, hydrating the conversation's newest keys once on cold start. */
export function lookupTurnPackDedupe(
  sql: SqlStorage,
  conversationId: number,
  dedupeKey: string,
): number | undefined {
  ensureConversationBlocksSchema(sql);
  let byConversation = turnPackDedupeCache.get(sql);
  if (byConversation === undefined) {
    byConversation = new Map();
    turnPackDedupeCache.set(sql, byConversation);
  }
  let entries = byConversation.get(conversationId);
  if (entries === undefined) {
    entries = new Map();
    byConversation.set(conversationId, entries);
    const rows = sql
      .exec<{ dedupe_key: string; entry_count: number }>(
        "SELECT dedupe_key, entry_count FROM pi_entry_blocks WHERE conversation_id = ? AND dedupe_key IS NOT NULL ORDER BY first_id DESC LIMIT ?",
        conversationId,
        TURN_PACK_DEDUPE_HYDRATE_LIMIT,
      )
      .toArray();
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index]!;
      entries.set(String(row.dedupe_key), Number(row.entry_count));
    }
  }
  return entries.get(dedupeKey);
}

/** Remembers one TurnPack dedupe key in RAM, evicting the oldest key past the bounded cache size. */
export function recordTurnPackDedupe(
  sql: SqlStorage,
  conversationId: number,
  dedupeKey: string,
  entryCount: number,
): void {
  let byConversation = turnPackDedupeCache.get(sql);
  if (byConversation === undefined) {
    byConversation = new Map();
    turnPackDedupeCache.set(sql, byConversation);
  }
  let entries = byConversation.get(conversationId);
  if (entries === undefined) {
    entries = new Map();
    byConversation.set(conversationId, entries);
  }
  entries.delete(dedupeKey);
  entries.set(dedupeKey, entryCount);
  while (entries.size > TURN_PACK_DEDUPE_LIMIT) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

export type TurnPackBlockWriteResult = {
  readonly firstId: number;
  readonly lastId: number;
  readonly entryCount: number;
  readonly rawBytes: number;
  readonly compressedBytes: number;
};

/** Writes one whole multi-hop turn as a single compressed `pi_entry_blocks` row. */
export function writeTurnPackBlock(
  sql: SqlStorage,
  input: {
    readonly conversationId: number;
    readonly items: ReadonlyArray<PackedEntryItem>;
    readonly dedupeKey?: string;
  },
): TurnPackBlockWriteResult {
  const { conversationId, items, dedupeKey } = input;
  if (items.length === 0) {
    return { firstId: 0, lastId: 0, entryCount: 0, rawBytes: 0, compressedBytes: 0 };
  }
  const sorted = [...items].sort((left, right) => left.id - right.id);
  const packed = packEntriesBlock(sorted);
  const firstId = sorted[0]!.id;
  const lastId = sorted[sorted.length - 1]!.id;
  const entryCount = sorted.length;
  sql.exec(
    "INSERT INTO pi_entry_blocks (conversation_id, first_id, last_id, entry_count, raw_bytes, block, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?)",
    conversationId,
    firstId,
    lastId,
    entryCount,
    packed.rawBytes,
    toArrayBuffer(packed.block),
    dedupeKey ?? null,
  );
  if (dedupeKey !== undefined) recordTurnPackDedupe(sql, conversationId, dedupeKey, entryCount);
  return { firstId, lastId, entryCount, rawBytes: packed.rawBytes, compressedBytes: packed.compressedBytes };
}

function emptyCompactionResult(): CompactionResult {
  return { blocksCreated: 0, entriesPacked: 0, rawBytes: 0, compressedBytes: 0, savedBytes: 0 };
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new Error("conversation block BLOB has an unexpected type");
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer;
  }
  return bytes.slice().buffer as ArrayBuffer;
}

function decodeStoredRecord(value: unknown): unknown {
  const bytes = toBytes(value);
  if (bytes.byteLength > 0 && bytes[0] === COMPRESSED_BLOB_MAGIC) {
    return JSON.parse(decoder.decode(inflateRawSync(bytes.subarray(1)))) as unknown;
  }
  return JSON.parse(decoder.decode(bytes)) as unknown;
}

type EntryRow = {
  readonly id: number;
  readonly commit_seq: number;
  readonly head: number | null;
  readonly record: ArrayBuffer;
};

function runInTransaction(
  sql: SqlStorage,
  work: () => void,
  transactionSync?: (closure: () => void) => void,
): boolean {
  if (transactionSync !== undefined) {
    transactionSync(work);
    return true;
  }
  const withTransaction = sql as unknown as {
    readonly transactionSync?: (closure: () => void) => void;
  };
  if (typeof withTransaction.transactionSync === "function") {
    withTransaction.transactionSync(work);
    return true;
  }
  return false;
}

/**
 * Retires cold settled entries older than the newest `keepHotTail` rows into packed blocks.
 * Entries with an active `head` marker are never packed or deleted. Block inserts and range
 * deletes run in one transaction when a Durable Object transaction wrapper is supplied,
 * otherwise they compensate on failure; nothing is written unless at least `blockSize` cold
 * entries totaling `minTotalBytes` qualify.
 */
export function compactConversationEntries(
  sql: SqlStorage,
  conversationId: number,
  options: CompactionOptions = {},
): CompactionResult {
  const blockSize = Math.max(1, Math.floor(options.blockSize ?? DEFAULT_BLOCK_SIZE));
  const keepHotTail = Math.max(0, Math.floor(options.keepHotTail ?? DEFAULT_KEEP_HOT_TAIL));
  const minTotalBytes = Math.max(0, Math.floor(options.minTotalBytes ?? DEFAULT_MIN_TOTAL_BYTES));

  ensureConversationBlocksSchema(sql);

  let cutoff: number | undefined;
  if (keepHotTail > 0) {
    const cutoffRow = sql
      .exec<{ cutoff: number | null }>(
        "SELECT id AS cutoff FROM pi_entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?",
        conversationId,
        keepHotTail - 1,
      )
      .toArray()[0];
    if (cutoffRow === undefined || cutoffRow.cutoff === null) return emptyCompactionResult();
    cutoff = cutoffRow.cutoff;
  }

  const rows =
    cutoff === undefined
      ? sql
          .exec<EntryRow>(
            "SELECT id, commit_seq, head, record FROM pi_entries WHERE conversation_id = ? AND head IS NULL ORDER BY id ASC",
            conversationId,
          )
          .toArray()
      : sql
          .exec<EntryRow>(
            "SELECT id, commit_seq, head, record FROM pi_entries WHERE conversation_id = ? AND head IS NULL AND id < ? ORDER BY id ASC",
            conversationId,
            cutoff,
          )
          .toArray();
  if (rows.length < blockSize) return emptyCompactionResult();

  const candidates: PackedEntryItem[] = rows.map((row) => ({
    id: row.id,
    commitSeq: row.commit_seq,
    head: row.head,
    record: decodeStoredRecord(row.record),
  }));

  const chunks: Array<{
    readonly firstId: number;
    readonly lastId: number;
    readonly entryCount: number;
    readonly packed: PackedEntriesBlock;
    readonly sourceRows: readonly EntryRow[];
  }> = [];
  let rawBytes = 0;
  let compressedBytes = 0;
  let entriesPacked = 0;
  for (let offset = 0; offset < candidates.length; offset += blockSize) {
    const slice = candidates.slice(offset, offset + blockSize);
    const packed = packEntriesBlock(slice);
    rawBytes += packed.rawBytes;
    compressedBytes += packed.compressedBytes;
    entriesPacked += slice.length;
    chunks.push({
      firstId: slice[0]!.id,
      lastId: slice[slice.length - 1]!.id,
      entryCount: slice.length,
      packed,
      sourceRows: rows.slice(offset, offset + slice.length),
    });
  }
  if (chunks.length === 0 || rawBytes < minTotalBytes) return emptyCompactionResult();

  const applyChunk = (chunk: (typeof chunks)[number]): void => {
    sql.exec(
      "INSERT INTO pi_entry_blocks (conversation_id, first_id, last_id, entry_count, raw_bytes, block) VALUES (?, ?, ?, ?, ?, ?)",
      conversationId,
      chunk.firstId,
      chunk.lastId,
      chunk.entryCount,
      chunk.packed.rawBytes,
      toArrayBuffer(chunk.packed.block),
    );
    sql.exec(
      "DELETE FROM pi_entries WHERE conversation_id = ? AND id >= ? AND id <= ? AND head IS NULL",
      conversationId,
      chunk.firstId,
      chunk.lastId,
    );
  };

  if (
    !runInTransaction(
      sql,
      () => {
        for (const chunk of chunks) applyChunk(chunk);
      },
      options.transactionSync,
    )
  ) {
    const attempted: Array<(typeof chunks)[number]> = [];
    try {
      for (const chunk of chunks) {
        sql.exec(
          "INSERT INTO pi_entry_blocks (conversation_id, first_id, last_id, entry_count, raw_bytes, block) VALUES (?, ?, ?, ?, ?, ?)",
          conversationId,
          chunk.firstId,
          chunk.lastId,
          chunk.entryCount,
          chunk.packed.rawBytes,
          toArrayBuffer(chunk.packed.block),
        );
        attempted.push(chunk);
        sql.exec(
          "DELETE FROM pi_entries WHERE conversation_id = ? AND id >= ? AND id <= ? AND head IS NULL",
          conversationId,
          chunk.firstId,
          chunk.lastId,
        );
      }
    } catch (error) {
      for (const chunk of attempted) {
        sql.exec(
          "DELETE FROM pi_entry_blocks WHERE conversation_id = ? AND first_id = ?",
          conversationId,
          chunk.firstId,
        );
      }
      for (const chunk of attempted) {
        for (const row of chunk.sourceRows) {
          sql.exec(
            "INSERT OR IGNORE INTO pi_entries (conversation_id, id, commit_seq, head, record) VALUES (?, ?, ?, ?, ?)",
            conversationId,
            row.id,
            row.commit_seq,
            row.head,
            row.record,
          );
        }
      }
      throw error;
    }
  }

  return {
    blocksCreated: chunks.length,
    entriesPacked,
    rawBytes,
    compressedBytes,
    savedBytes: rawBytes - compressedBytes,
  };
}

/**
 * Reads entries seamlessly across cold blocks and hot `pi_entries` in ascending ID order.
 * `afterId`/`beforeId` are exclusive bounds; `limit` caps the merged result.
 */
export function readConversationEntriesWithBlocks(
  sql: SqlStorage,
  conversationId: number,
  options: ReadConversationEntriesOptions = {},
): PackedEntryItem[] {
  const { afterId, beforeId, limit } = options;
  if (limit !== undefined && limit <= 0) return [];
  ensureConversationBlocksSchema(sql);

  const entries: PackedEntryItem[] = [];
  const blockClauses = ["conversation_id = ?"];
  const blockParams: SqlStorageValue[] = [conversationId];
  if (afterId !== undefined) { blockClauses.push("last_id > ?"); blockParams.push(afterId); }
  if (beforeId !== undefined) { blockClauses.push("first_id < ?"); blockParams.push(beforeId); }
  const blockRows = sql
    .exec<{ block: ArrayBuffer }>(
      `SELECT block FROM pi_entry_blocks WHERE ${blockClauses.join(" AND ")} ORDER BY first_id ASC`,
      ...blockParams,
    )
    .toArray();
  for (const row of blockRows) {
    for (const item of unpackEntriesBlock(toBytes(row.block))) {
      if (afterId !== undefined && item.id <= afterId) continue;
      if (beforeId !== undefined && item.id >= beforeId) continue;
      entries.push(item);
    }
  }

  const entryClauses = ["conversation_id = ?"];
  const entryParams: SqlStorageValue[] = [conversationId];
  if (afterId !== undefined) { entryClauses.push("id > ?"); entryParams.push(afterId); }
  if (beforeId !== undefined) { entryClauses.push("id < ?"); entryParams.push(beforeId); }
  const rows = sql
    .exec<EntryRow>(
      `SELECT id, commit_seq, head, record FROM pi_entries WHERE ${entryClauses.join(" AND ")} ORDER BY id ASC`,
      ...entryParams,
    )
    .toArray();
  for (const row of rows) {
    entries.push({ id: row.id, commitSeq: row.commit_seq, head: row.head, record: decodeStoredRecord(row.record) });
  }

  entries.sort((left, right) => left.id - right.id);
  return limit === undefined ? entries : entries.slice(0, limit);
}

/** Merges cold blocks and hot rows within an inclusive ID range in the requested order. */
export function scanConversationEntriesWithBlocks(
  sql: SqlStorage, conversationId: number, order: "ascending" | "descending",
  limit: number, minId?: number, maxId?: number,
): EntryRecord[] {
  if (limit <= 0) return [];
  const dir = order === "ascending" ? "ASC" : "DESC";
  const entryClauses = ["conversation_id = ?"];
  const entryParams: SqlStorageValue[] = [conversationId];
  if (minId !== undefined) { entryClauses.push("id >= ?"); entryParams.push(minId); }
  if (maxId !== undefined) { entryClauses.push("id <= ?"); entryParams.push(maxId); }
  const hotRows = sql.exec<EntryRow>(
    `SELECT id, commit_seq, head, record FROM pi_entries WHERE ${entryClauses.join(" AND ")} ORDER BY id ${dir} LIMIT ?`,
    ...entryParams, limit,
  ).toArray();
  const hot: PackedEntryItem[] = hotRows.map((row) => ({
    id: row.id, commitSeq: row.commit_seq, head: row.head, record: decodeStoredRecord(row.record),
  }));
  const blockClauses = ["conversation_id = ?"];
  const blockParams: SqlStorageValue[] = [conversationId];
  if (minId !== undefined) { blockClauses.push("last_id >= ?"); blockParams.push(minId); }
  if (maxId !== undefined) { blockClauses.push("first_id <= ?"); blockParams.push(maxId); }
  const blockRows = sql.exec<{ block: ArrayBuffer }>(
    `SELECT block FROM pi_entry_blocks WHERE ${blockClauses.join(" AND ")} ORDER BY first_id ${dir} LIMIT ?`,
    ...blockParams, limit,
  ).toArray();
  const cold: PackedEntryItem[] = [];
  for (const row of blockRows) {
    const unpacked = unpackEntriesBlock(toBytes(row.block));
    for (let offset = 0; offset < unpacked.length; offset++) {
      const item = unpacked[order === "ascending" ? offset : unpacked.length - 1 - offset]!;
      if ((minId !== undefined && item.id < minId) || (maxId !== undefined && item.id > maxId)) continue;
      cold.push(item);
      if (cold.length >= limit) break;
    }
    if (cold.length >= limit) break;
  }
  const merged: PackedEntryItem[] = [];
  let coldIndex = 0, hotIndex = 0;
  while (merged.length < limit && (coldIndex < cold.length || hotIndex < hot.length)) {
    const coldItem = cold[coldIndex], hotItem = hot[hotIndex];
    if (coldItem !== undefined && hotItem !== undefined && coldItem.id === hotItem.id) {
      merged.push(coldItem); coldIndex++; hotIndex++;
      continue;
    }
    const takeCold = hotItem === undefined || (coldItem !== undefined &&
      (order === "ascending" ? coldItem.id < hotItem.id : coldItem.id > hotItem.id));
    if (takeCold) { merged.push(coldItem!); coldIndex++; } else { merged.push(hotItem!); hotIndex++; }
  }
  return merged.map((item) => item.record as EntryRecord);
}
