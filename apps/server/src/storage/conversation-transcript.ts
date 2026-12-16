import type { ConversationId, EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { sanitizeFtsQuery as sanitizeSharedFts } from "../lib/sql.js";
import { unpackEntriesBlock } from "./conversation-blocks.js";
import {
  type CachedConvState,
  type ConversationSqliteStorageOptions,
  decodeBlob,
  encodeBlob,
  extractTranscriptRows,
  type PendingTranscriptRow,
  type SerializedConvState,
  type TranscriptHit,
  type TranscriptTurn,
  toId,
} from "./conversation-codec.js";

export const TRANSCRIPT_FLUSH_TURNS = 8;
export const TRANSCRIPT_FLUSH_BYTES = 4096;

const encoder = new TextEncoder();

/**
 * A completed turn waiting for the FTS batch. It rides in `pendingTranscript` under a marker property so
 * `serializeConvState` persists it with the rest of the conversation state without a schema change.
 */
type BufferedTranscriptTurn = PendingTranscriptRow & { readonly pendingFtsTurn: true };

function isBufferedTranscriptTurn(row: PendingTranscriptRow): row is BufferedTranscriptTurn {
  return (row as { readonly pendingFtsTurn?: unknown }).pendingFtsTurn === true;
}

function bufferedTurnToRow(turn: TranscriptTurn): PendingTranscriptRow {
  const row: BufferedTranscriptTurn = {
    entryId: turn.entryId,
    role: "assistant",
    text: turn.text,
    timestamp: turn.timestamp,
    pendingFtsTurn: true,
  };
  return row;
}

function bufferedRowToTurn(
  conversationId: number,
  row: BufferedTranscriptTurn,
): TranscriptTurn {
  return {
    conversationId,
    entryId: row.entryId,
    text: row.text,
    timestamp: row.timestamp,
  };
}

function transcriptTurnFromRows(
  conversationId: number,
  rows: readonly PendingTranscriptRow[],
): TranscriptTurn {
  return {
    conversationId,
    entryId: rows[rows.length - 1]!.entryId,
    text: rows.map((row) => `${row.role}: ${row.text}`).join("\n\n"),
    timestamp: rows.find((row) => row.timestamp !== null)?.timestamp ?? null,
  };
}

/** Adds an entry's transcript rows to the conversation's still-open turn. */
export function appendTranscriptRows(state: CachedConvState, entry: Parameters<typeof extractTranscriptRows>[0]): void {
  for (const row of extractTranscriptRows(entry)) {
    state.pendingTranscript.push({ ...row, entryId: entry.id });
  }
}

/** Moves the still-open turn's raw rows into one completed turn; buffered turns stay untouched. */
export function settleRawTranscriptTurn(state: CachedConvState): TranscriptTurn | undefined {
  const rawRows: PendingTranscriptRow[] = [];
  const kept: PendingTranscriptRow[] = [];
  for (const row of state.pendingTranscript) {
    if (isBufferedTranscriptTurn(row)) kept.push(row);
    else rawRows.push(row);
  }
  if (rawRows.length === 0) return undefined;
  state.pendingTranscript.splice(0, state.pendingTranscript.length, ...kept);
  return transcriptTurnFromRows(state.conversationId, rawRows);
}

/** Buffers a completed turn until the FTS batch reaches its count or byte threshold. */
export function bufferTranscriptTurn(state: CachedConvState, turn: TranscriptTurn): void {
  state.pendingTranscript.push(bufferedTurnToRow(turn));
}

/** Whether this conversation has enough buffered turns or bytes to write to `tock_transcript_fts`. */
export function shouldFlushTranscript(state: CachedConvState): boolean {
  let turns = 0;
  let bytes = 0;
  for (const row of state.pendingTranscript) {
    if (!isBufferedTranscriptTurn(row)) continue;
    turns += 1;
    bytes += encoder.encode(row.text).byteLength;
    if (turns >= TRANSCRIPT_FLUSH_TURNS || bytes >= TRANSCRIPT_FLUSH_BYTES) return true;
  }
  return false;
}

/** Drains buffered completed turns while preserving rows of a still-open turn. */
export function drainBufferedTranscript(state: CachedConvState): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  const kept: PendingTranscriptRow[] = [];
  for (const row of state.pendingTranscript) {
    if (isBufferedTranscriptTurn(row)) {
      turns.push(bufferedRowToTurn(state.conversationId, row));
    } else {
      kept.push(row);
    }
  }
  if (turns.length > 0) {
    state.pendingTranscript.splice(0, state.pendingTranscript.length, ...kept);
  }
  return turns;
}

/** Drains every buffered turn plus any still-open raw rows as a final turn (used by close). */
export function flushAllTranscript(state: CachedConvState): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  const rawRows: PendingTranscriptRow[] = [];
  for (const row of state.pendingTranscript) {
    if (isBufferedTranscriptTurn(row)) {
      turns.push(bufferedRowToTurn(state.conversationId, row));
    } else {
      rawRows.push(row);
    }
  }
  if (rawRows.length > 0) turns.push(transcriptTurnFromRows(state.conversationId, rawRows));
  if (state.pendingTranscript.length > 0) {
    state.pendingTranscript.splice(0, state.pendingTranscript.length);
  }
  return turns;
}

/** Strips buffered turns from a persisted state blob, returning the rewritten blob only when needed. */
export function takeBufferedTurnsFromSerialized(
  conversationId: number,
  blob: ArrayBuffer,
): { readonly turns: TranscriptTurn[]; readonly updatedBlob: ArrayBuffer | null } {
  const parsed = decodeBlob<SerializedConvState>(blob);
  const turns: TranscriptTurn[] = [];
  const kept: PendingTranscriptRow[] = [];
  for (const row of parsed.pendingTranscript) {
    if (isBufferedTranscriptTurn(row)) {
      turns.push(bufferedRowToTurn(conversationId, row));
    } else {
      kept.push(row);
    }
  }
  if (turns.length === 0) return { turns, updatedBlob: null };
  parsed.pendingTranscript = kept;
  return { turns, updatedBlob: encodeBlob(parsed) };
}

export function sanitizeTranscriptFtsQuery(query: string): string {
  return sanitizeSharedFts(query, { joiner: "AND", prefix: false, minLength: 1, maxTokens: 12 });
}

export type TranscriptSqlRead = <T extends Record<string, SqlStorageValue>>(
  sql: string,
  params: SqlStorageValue[],
) => T[];

export type TranscriptSqlWrite = (sql: string, params: SqlStorageValue[]) => void;

export function indexTranscriptTurns(
  write: TranscriptSqlWrite,
  turns: readonly TranscriptTurn[],
): void {
  for (const turn of turns) {
    write(
      "INSERT INTO tock_transcript_fts (conversation_id, entry_id, text, timestamp) VALUES (?, ?, ?, ?)",
      [turn.conversationId, turn.entryId, turn.text, turn.timestamp],
    );
  }
}

export function searchTranscriptFts(
  read: TranscriptSqlRead,
  query: string,
  channelId: string | undefined,
  limit: number,
  options: ConversationSqliteStorageOptions,
): TranscriptHit[] {
  const fts = sanitizeTranscriptFtsQuery(query);
  if (!fts) return [];
  const cappedLimit = Math.max(1, Math.min(100, limit));
  let filterConvId: ConversationId | undefined;
  if (channelId !== undefined && channelId.length > 0) {
    if (options.resolveConversationId !== undefined) {
      filterConvId = options.resolveConversationId(channelId);
    } else {
      const parsed = Number(channelId);
      if (Number.isSafeInteger(parsed) && parsed >= 1) filterConvId = toId(parsed);
    }
    if (filterConvId === undefined) return [];
  }
  const whereClause =
    filterConvId !== undefined
      ? "WHERE tock_transcript_fts MATCH ? AND conversation_id = ?"
      : "WHERE tock_transcript_fts MATCH ?";
  const params: SqlStorageValue[] =
    filterConvId !== undefined ? [fts, filterConvId, cappedLimit] : [fts, cappedLimit];
  const rows = read<{
    conversation_id: number;
    entry_id: number;
    text: string;
    timestamp: number | null;
  }>(
    `SELECT conversation_id, entry_id, text, timestamp
     FROM tock_transcript_fts
     ${whereClause}
     ORDER BY bm25(tock_transcript_fts) ASC, CAST(entry_id AS INTEGER) DESC
     LIMIT ?`,
    params,
  );
  return rows.map((row) => {
    const conversationId = toId<ConversationId>(Number(row.conversation_id));
    const resolvedChannelId =
      options.resolveChannelId !== undefined
        ? options.resolveChannelId(conversationId)
        : String(conversationId);
    return {
      conversationId,
      channelId: resolvedChannelId,
      entryId: toId<EntryId>(Number(row.entry_id)),
      text: row.text,
      ...(row.timestamp !== null ? { timestamp: Number(row.timestamp) } : {}),
    };
  });
}

export type RecordOwnerKind = "task" | "submission" | "document";
export type RecordOwner = { readonly conversationId: number; readonly kind: RecordOwnerKind };

export type ConversationRecordOwnerDeps = {
  readonly read: TranscriptSqlRead;
  readonly write: TranscriptSqlWrite;
  readonly isCached: (conversationId: number) => boolean;
  readonly transactionSync: (fn: () => void) => void;
  readonly getState: (conversationId: number) => CachedConvState;
  readonly getCachedStates: () => Iterable<CachedConvState>;
};

/** Resolves record IDs to their owning conversation through `pi_record_owners`, with a legacy fallback scan. */
export class ConversationRecordOwnerIndex {
  readonly pending = new Map<number, Map<number, RecordOwnerKind>>();
  readonly #deps: ConversationRecordOwnerDeps;

  constructor(deps: ConversationRecordOwnerDeps) {
    this.#deps = deps;
  }

  lookup(id: number): RecordOwner | undefined {
    const row = this.#deps.read<{ conversation_id: number; kind: string }>(
      "SELECT conversation_id, kind FROM pi_record_owners WHERE id = ? LIMIT 1",
      [id],
    )[0];
    if (row === undefined) return undefined;
    if (row.kind !== "task" && row.kind !== "submission" && row.kind !== "document") {
      return undefined;
    }
    return { conversationId: row.conversation_id, kind: row.kind };
  }

  backfill(id: number, conversationId: number, kind: RecordOwnerKind): void {
    this.#deps.write(
      "INSERT INTO pi_record_owners (id, conversation_id, kind) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
      [id, conversationId, kind],
    );
  }

  tableIsEmpty(): boolean {
    return (
      this.#deps.read<{ id: number }>("SELECT id FROM pi_record_owners LIMIT 1", []).length === 0
    );
  }

  /** Legacy stores created before `pi_record_owners` fall back to this once and backfill what they find. */
  findLegacy(id: number): RecordOwner | undefined {
    const backfillAll = this.tableIsEmpty();
    const found = this.scanUnloaded(
      (conversationId, parsed): RecordOwner | undefined => {
        if (parsed.tasks.some((task) => task.id === id)) {
          return { conversationId, kind: "task" };
        }
        if (parsed.submissions.some((sub) => sub.id === id)) {
          return { conversationId, kind: "submission" };
        }
        if (parsed.documents.some((doc) => doc.record.id === id)) {
          return { conversationId, kind: "document" };
        }
        return undefined;
      },
      backfillAll,
    );
    if (found !== undefined) this.backfill(id, found.conversationId, found.kind);
    return found;
  }

  scanUnloaded<T>(
    match: (conversationId: number, state: SerializedConvState) => T | undefined,
    backfillAll = false,
  ): T | undefined {
    const rows = this.#deps.read<{ conversation_id: number; state: ArrayBuffer }>(
      "SELECT conversation_id, state FROM pi_conv_state WHERE conversation_id != 0",
      [],
    );
    const backfill: Array<{
      readonly conversationId: number;
      readonly id: number;
      readonly kind: RecordOwnerKind;
    }> = [];
    let result: T | undefined;
    for (const row of rows) {
      if (this.#deps.isCached(row.conversation_id)) continue;
      const parsed = decodeBlob<SerializedConvState>(row.state);
      if (backfillAll) {
        for (const task of parsed.tasks) {
          backfill.push({ conversationId: row.conversation_id, id: task.id, kind: "task" });
        }
        for (const submission of parsed.submissions) {
          backfill.push({
            conversationId: row.conversation_id,
            id: submission.id,
            kind: "submission",
          });
        }
        for (const doc of parsed.documents) {
          backfill.push({
            conversationId: row.conversation_id,
            id: doc.record.id,
            kind: "document",
          });
        }
      }
      if (result === undefined) result = match(row.conversation_id, parsed);
      if (!backfillAll && result !== undefined) break;
    }
    if (backfill.length > 0) {
      this.#deps.transactionSync(() => {
        for (const owner of backfill) {
          this.backfill(owner.id, owner.conversationId, owner.kind);
        }
      });
    }
    return result;
  }

  markPending(conversationId: number, id: number, kind: RecordOwnerKind): void {
    let owners = this.pending.get(conversationId);
    if (owners === undefined) {
      owners = new Map();
      this.pending.set(conversationId, owners);
    }
    owners.set(id, kind);
  }

  flushPending(conversationId: number): void {
    const owners = this.pending.get(conversationId);
    if (owners === undefined || owners.size === 0) return;
    for (const [id, kind] of owners) this.backfill(id, conversationId, kind);
    this.pending.delete(conversationId);
  }

  pendingConversationIds(): number[] {
    return Array.from(this.pending.keys());
  }

  snapshotPending(): Map<number, Map<number, RecordOwnerKind>> {
    return new Map(
      Array.from(this.pending, ([conversationId, owners]) => [
        conversationId,
        new Map(owners),
      ]),
    );
  }

  restorePending(snapshot: ReadonlyMap<number, Map<number, RecordOwnerKind>>): void {
    this.pending.clear();
    for (const [conversationId, owners] of snapshot) {
      this.pending.set(conversationId, new Map(owners));
    }
  }

  locate<T>(
    id: number,
    kind: RecordOwnerKind,
    hintIndex: Map<number, number> | null,
    fromCached: (state: CachedConvState) => T | undefined,
    fromSerialized: (convId: number, parsed: SerializedConvState) => T | undefined,
  ): T | undefined {
    if (hintIndex !== null) {
      const indexed = hintIndex.get(id);
      if (indexed !== undefined) {
        const hit = fromCached(this.#deps.getState(indexed));
        if (hit !== undefined) return hit;
      }
    }
    for (const state of this.#deps.getCachedStates()) {
      const hit = fromCached(state);
      if (hit !== undefined) {
        hintIndex?.set(id, state.conversationId);
        return hit;
      }
    }
    const owner = this.lookup(id);
    if (owner !== undefined) {
      if (owner.kind !== kind) return undefined;
      const state = this.#deps.getState(owner.conversationId);
      const hit = fromCached(state);
      if (hit !== undefined) hintIndex?.set(id, state.conversationId);
      return hit;
    }
    const backfillAll = this.tableIsEmpty();
    return this.scanUnloaded((convId, parsed) => {
      const hit = fromSerialized(convId, parsed);
      if (hit !== undefined) {
        hintIndex?.set(id, convId);
        this.backfill(id, convId, kind);
      }
      return hit;
    }, backfillAll);
  }
}

export type TranscriptFlushDeps = {
  readonly read: TranscriptSqlRead;
  readonly write: TranscriptSqlWrite;
  readonly cachedStates: () => Iterable<CachedConvState>;
  readonly isCached: (conversationId: number) => boolean;
  readonly persistState: (state: CachedConvState) => void;
  readonly transactionSync: (fn: () => void) => void;
};

/** Folds every persisted state's buffered turns into `turns` and returns the updated state blobs. */
export function collectPersistedBufferedTurns(
  read: TranscriptSqlRead,
  isCached: (conversationId: number) => boolean,
  turns: TranscriptTurn[],
): Array<{ readonly conversationId: number; readonly blob: ArrayBuffer }> {
  const rows = read<{ conversation_id: number; state: ArrayBuffer }>(
    "SELECT conversation_id, state FROM pi_conv_state WHERE conversation_id != 0",
    [],
  );
  const updates: Array<{ readonly conversationId: number; readonly blob: ArrayBuffer }> = [];
  for (const row of rows) {
    if (isCached(row.conversation_id)) continue;
    const extracted = takeBufferedTurnsFromSerialized(row.conversation_id, row.state);
    if (extracted.updatedBlob === null) continue;
    turns.push(...extracted.turns);
    updates.push({ conversationId: row.conversation_id, blob: extracted.updatedBlob });
  }
  return updates;
}

/** Flushes every buffered transcript turn before a transcript search runs. */
export function flushPendingTranscriptForSearch(deps: TranscriptFlushDeps): void {
  const turns: TranscriptTurn[] = [];
  const dirty: CachedConvState[] = [];
  for (const state of deps.cachedStates()) {
    const flushed = drainBufferedTranscript(state);
    if (flushed.length === 0) continue;
    turns.push(...flushed);
    state.dirty = true;
    dirty.push(state);
  }
  const persistedUpdates = collectPersistedBufferedTurns(deps.read, deps.isCached, turns);
  if (turns.length === 0 && persistedUpdates.length === 0) return;
  deps.transactionSync(() => {
    indexTranscriptTurns(deps.write, turns);
    for (const update of persistedUpdates) {
      deps.write("UPDATE pi_conv_state SET state = ? WHERE conversation_id = ?", [
        update.blob,
        update.conversationId,
      ]);
    }
    for (const state of dirty) deps.persistState(state);
  });
}

/**
 * Lazily indexes any `pi_entry_blocks` turns newer than the highest FTS entry ID per conversation.
 * Eliminates search lag after an abrupt DO eviction without adding any writes to hot chat turns.
 */
export function catchUpBlockTranscriptFts(sql: SqlStorage, deps: TranscriptFlushDeps): void {
  const indexedRows = deps.read<{ conversation_id: number; max_id: number | null }>(
    "SELECT CAST(conversation_id AS INTEGER) AS conversation_id, MAX(CAST(entry_id AS INTEGER)) AS max_id FROM tock_transcript_fts GROUP BY conversation_id",
    [],
  );
  const maxByConv = new Map<number, number>();
  for (const row of indexedRows) {
    if (row.max_id !== null) maxByConv.set(Number(row.conversation_id), Number(row.max_id));
  }
  let headers: Array<{ conversation_id: number; first_id: number; last_id: number }>;
  try {
    headers = sql
      .exec<{ conversation_id: number; first_id: number; last_id: number }>(
        "SELECT conversation_id, first_id, last_id FROM pi_entry_blocks ORDER BY conversation_id ASC, first_id ASC",
      )
      .toArray();
  } catch (error) {
    if (error instanceof Error && error.message.includes("no such table")) return;
    throw error;
  }
  const pending = headers.filter((h) => Number(h.last_id) > (maxByConv.get(Number(h.conversation_id)) ?? 0));
  if (pending.length === 0) return;

  const turns: TranscriptTurn[] = [];
  for (const header of pending) {
    const convId = Number(header.conversation_id);
    const maxIndexed = maxByConv.get(convId) ?? 0;
    const row = sql
      .exec<{ block: ArrayBuffer }>(
        "SELECT block FROM pi_entry_blocks WHERE conversation_id = ? AND first_id = ? LIMIT 1",
        convId,
        header.first_id,
      )
      .toArray()[0];
    if (!row) continue;
    const items = unpackEntriesBlock(new Uint8Array(row.block));
    const extracted: PendingTranscriptRow[] = [];
    for (const item of items) {
      if (item.id <= maxIndexed) continue;
      for (const line of extractTranscriptRows(item.record as EntryRecord)) {
        extracted.push({ ...line, entryId: item.id });
      }
    }
    if (extracted.length === 0) continue;
    turns.push(transcriptTurnFromRows(convId, extracted));
    maxByConv.set(convId, Math.max(maxIndexed, extracted[extracted.length - 1]!.entryId));
  }
  if (turns.length === 0) return;
  deps.transactionSync(() => {
    indexTranscriptTurns(deps.write, turns);
  });
}
