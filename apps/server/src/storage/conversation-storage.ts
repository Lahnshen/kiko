import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  type CommitResult,
  type ConversationId,
  type ConversationQuery,
  type ConversationRecord,
  type Cursor,
  type DocumentAddress,
  type DocumentId,
  type DocumentPoint,
  type DocumentQuery,
  type DocumentRecord,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  type Id,
  type Page,
  type Seq,
  type Storage,
  StorageRequestError,
  type StorageWrite,
  type StoredDocument,
  type SubmissionId,
  type SubmissionQuery,
  type SubmissionRecord,
  type TaskId,
  type TaskQuery,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import { sanitizeFtsQuery as sanitizeSharedFts } from "../lib/sql.js";
import {
  type AddressIndexEntry,
  addressKey,
  buildPage,
  type CachedConvState,
  clone,
  cloneAndFreeze,
  type ConversationSqliteStorageOptions,
  createEmptyConvState,
  cursorAfter,
  decodeBlob,
  type DocumentAction,
  encodeBlob,
  extractTranscriptRows,
  freeze,
  hasActiveWork,
  hydrateConvState,
  insertSorted,
  isAliveAt,
  isCurrentOnly,
  materializeStored,
  type PreparedBatch,
  recordAddressKey,
  type RecordTable,
  scanStart,
  scopeKey,
  type SerializedConvState,
  serializeConvState,
  type StoredDocumentState,
  type StoredRevision,
  toId,
  toSeq,
  restoreConvState,
  snapshotConvState,
  takePendingTurn,
  type ConvStateSnapshot,
  type TranscriptHit,
  type TranscriptTurn,
} from "./conversation-codec.js";
import {
  CONVERSATION_SCHEMA_VERSION,
  createConversationSchema,
  ensureConversationRecordOwnersSchema,
  readConversationMeta,
} from "./conversation-schema.js";

export type { ConversationSqliteStorageOptions, TranscriptHit };

const DEFAULT_MAX_CACHED_CONVERSATIONS = 8;
const MAX_CACHED_CONV_RECORDS = 32;
const META_BLOCK = 256;
const SESSION_STATE_ID = 0;
const EPHEMERAL_DOC_KIND = "pi.live";

type RecordOwnerKind = "task" | "submission" | "document";
type RecordOwner = { readonly conversationId: number; readonly kind: RecordOwnerKind };

type RollbackSnapshot = {
  readonly nextId: number;
  readonly nextSeq: number;
  readonly reservedId: number;
  readonly reservedSeq: number;
  readonly convRecords: Map<number, ConversationRecord>;
  readonly mintedUnused: Set<number>;
  readonly taskConvIndex: Map<number, number>;
  readonly docConvIndex: Map<number, number>;
  readonly pendingRecordOwners: Map<number, Map<number, RecordOwnerKind>>;
  readonly convCache: Map<number, CachedConvState>;
  readonly states: Map<CachedConvState, ConvStateSnapshot>;
};

function sanitizeTranscriptFtsQuery(query: string): string {
  return sanitizeSharedFts(query, { joiner: "AND", prefix: false, minLength: 1, maxTokens: 12 });
}

export class ConversationSqliteStorage implements Storage {
  readonly #store: DurableObjectStorage;
  readonly #maxCachedConversations: number;
  readonly #options: ConversationSqliteStorageOptions;
  readonly #convRecords = new Map<number, ConversationRecord>();
  readonly #convCache = new Map<number, CachedConvState>();
  readonly #mintedUnused = new Set<number>();
  readonly #taskConvIndex = new Map<number, number>();
  readonly #docConvIndex = new Map<number, number>();
  /** Owners not yet flushed to `pi_record_owners`, keyed by conversation then record ID. */
  readonly #pendingRecordOwners = new Map<number, Map<number, RecordOwnerKind>>();
  #sessionState: CachedConvState;
  #nextId = 2;
  #nextSeq = 1;
  #reservedId = 2;
  #reservedSeq = 1;
  #closed = false;

  private constructor(store: DurableObjectStorage, options: ConversationSqliteStorageOptions = {}) {
    this.#store = store;
    this.#options = options;
    this.#maxCachedConversations = Math.max(
      1,
      options.maxCachedConversations ?? DEFAULT_MAX_CACHED_CONVERSATIONS,
    );
    this.#sessionState = createEmptyConvState(SESSION_STATE_ID, false);
    this.#openSchema();
    this.#sessionState = this.#readConvStateRow(SESSION_STATE_ID);
  }

  static open(
    store: DurableObjectStorage,
    options?: ConversationSqliteStorageOptions,
  ): ConversationSqliteStorage {
    return new ConversationSqliteStorage(store, options);
  }

  get cachedConversationCount(): number {
    return this.#convCache.size;
  }

  async commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
    _context: Context,
  ): Promise<CommitResult> {
    this.#assertOpen();
    const seqs: Seq[] = [];
    let refused: { readonly error: unknown } | undefined;
    try {
      for (const writes of batches) {
        let prepared: PreparedBatch;
        try {
          prepared = this.#prepareBatch(writes);
        } catch (error) {
          refused = { error };
          break;
        }
        const seq = toSeq(this.#nextSeq);
        try {
          this.#applyBatch(prepared, seq);
        } catch (error) {
          refused = { error };
          break;
        }
        seqs.push(seq);
      }
    } finally {
      for (const [index, seq] of seqs.entries()) receive(index, seq);
    }
    return refused === undefined
      ? { kind: "stored", stored: seqs.length }
      : { kind: "refused", stored: seqs.length, refused: refused.error };
  }

  async mintId<I extends Id<string>>(): Promise<I> {
    this.#assertOpen();
    if (!Number.isSafeInteger(this.#nextId)) {
      throw new Error("ID space is exhausted");
    }
    const id = this.#nextId++;
    this.#mintedUnused.add(id);
    return toId<I>(id);
  }

  async conversation(
    id: ConversationId,
    _context: Context,
  ): Promise<ConversationRecord | undefined> {
    this.#assertOpen();
    const record = this.#loadConversationRecord(id);
    return record === undefined ? undefined : clone(record);
  }

  async scanConversations(
    query: ConversationQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<ConversationRecord, Cursor>> {
    this.#assertOpen();
    const { order, after } = scanStart(query.order, cursor, "ascending");
    const clauses: string[] = [];
    const params: SqlStorageValue[] = [];
    if (query.ownerTaskId !== undefined) {
      clauses.push("owner_task = ?");
      params.push(query.ownerTaskId);
    }
    if (query.ownerConversationId !== undefined) {
      clauses.push("owner_conversation = ?");
      params.push(query.ownerConversationId);
    }
    if (after !== undefined) {
      clauses.push(order === "ascending" ? "id > ?" : "id < ?");
      params.push(after);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const dir = order === "ascending" ? "ASC" : "DESC";
    const rows = this.#read<{ record: ArrayBuffer }>(
      `SELECT record FROM pi_conversations ${where} ORDER BY id ${dir} LIMIT ?`,
      [...params, limit + 1],
    );
    const values = rows.map((row) => decodeBlob<ConversationRecord>(row.record));
    return buildPage(values, limit, order);
  }

  async entry(
    idOrConversationId: EntryId | ConversationId,
    idOrContext: EntryId | Context,
    context?: Context,
  ): Promise<{ readonly entry: EntryRecord; readonly commitSeq: Seq } | undefined> {
    this.#assertOpen();
    if (context === undefined) {
      const id = idOrConversationId;
      const row = this.#read<{ commit_seq: number; record: ArrayBuffer }>(
        "SELECT commit_seq, record FROM pi_entries WHERE id = ? LIMIT 1",
        [id],
      )[0];
      if (row === undefined) return undefined;
      return { entry: decodeBlob<EntryRecord>(row.record), commitSeq: toSeq(row.commit_seq) };
    }
    if (typeof idOrContext !== "number") {
      throw new StorageRequestError("Storage.entry() requires an entry ID");
    }
    const conversationId = idOrConversationId as ConversationId;
    const entryId = idOrContext;
    const segments = this.#ancestrySegments(conversationId, entryId, entryId);
    for (const segment of segments) {
      const row = this.#read<{ commit_seq: number; record: ArrayBuffer }>(
        "SELECT commit_seq, record FROM pi_entries WHERE conversation_id = ? AND id = ?",
        [segment.conversationId, entryId],
      )[0];
      if (row !== undefined) {
        return { entry: decodeBlob<EntryRecord>(row.record), commitSeq: toSeq(row.commit_seq) };
      }
    }
    return undefined;
  }

  async findLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
    _context: Context,
  ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
    this.#assertOpen();
    const segments = this.#ancestrySegments(conversationId, undefined, atOrBeforeEntryId);
    for (const segment of segments) {
      const row =
        segment.maxId === undefined
          ? this.#read<{ record: ArrayBuffer }>(
              "SELECT record FROM pi_entries WHERE conversation_id = ? AND head IS NOT NULL ORDER BY id DESC LIMIT 1",
              [segment.conversationId],
            )[0]
          : this.#read<{ record: ArrayBuffer }>(
              "SELECT record FROM pi_entries WHERE conversation_id = ? AND id <= ? AND head IS NOT NULL ORDER BY id DESC LIMIT 1",
              [segment.conversationId, segment.maxId],
            )[0];
      if (row !== undefined) {
        const entry = decodeBlob<EntryRecord>(row.record);
        if (entry.head !== undefined) {
          return { ...entry, head: entry.head };
        }
      }
    }
    return undefined;
  }

  async scanEntries(
    query: EntryQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<EntryRecord, Cursor>> {
    this.#assertOpen();
    const { order, after } = scanStart(query.order, cursor, "descending");
    let minEntryId: number | undefined = query.minEntryId;
    let maxEntryId: number | undefined = query.maxEntryId;
    if (after !== undefined && order === "descending") {
      maxEntryId = Math.min(maxEntryId ?? after, after - 1);
    }
    if (after !== undefined && order === "ascending") {
      minEntryId = Math.max(minEntryId ?? after, after + 1);
    }
    const segments = this.#ancestrySegments(query.conversationId, minEntryId, maxEntryId);
    const ordered = order === "descending" ? segments : segments.reverse();
    const values: EntryRecord[] = [];
    for (const segment of ordered) {
      const remaining = limit + 1 - values.length;
      if (remaining <= 0) break;
      const clauses = ["conversation_id = ?"];
      const params: SqlStorageValue[] = [segment.conversationId];
      if (segment.minId !== undefined) {
        clauses.push("id >= ?");
        params.push(segment.minId);
      }
      if (segment.maxId !== undefined) {
        clauses.push("id <= ?");
        params.push(segment.maxId);
      }
      const dir = order === "descending" ? "DESC" : "ASC";
      const rows = this.#read<{ record: ArrayBuffer }>(
        `SELECT record FROM pi_entries WHERE ${clauses.join(" AND ")} ORDER BY id ${dir} LIMIT ?`,
        [...params, remaining],
      );
      for (const row of rows) {
        values.push(decodeBlob<EntryRecord>(row.record));
      }
    }
    return buildPage(values, limit, order);
  }

  async task(
    id: TaskId,
    _context: Context,
  ): Promise<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined> {
    this.#assertOpen();
    const found = this.#findTask(id);
    return found === undefined ? undefined : clone(found);
  }

  async scanTasks(
    query: TaskQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor>> {
    this.#assertOpen();
    const { order, after } = scanStart(query.order, cursor, "ascending");
    const states = this.#statesForTaskQuery(query);
    const matched: TaskRecord<JsonValue, JsonValue, JsonValue>[] = [];
    for (const state of states) {
      for (const task of state.tasks.values()) {
        if (query.conversationId !== undefined && task.conversationId !== query.conversationId)
          continue;
        if (query.kind !== undefined && task.kind !== query.kind) continue;
        if (query.status !== undefined && task.state.status !== query.status) continue;
        if (query.abortRequested !== undefined && task.abortRequested !== query.abortRequested)
          continue;
        if (query.background !== undefined && task.background !== query.background) continue;
        if (after !== undefined && (order === "ascending" ? task.id <= after : task.id >= after))
          continue;
        matched.push(task);
      }
    }
    matched.sort((left, right) =>
      order === "ascending" ? left.id - right.id : right.id - left.id,
    );
    return buildPage(matched, limit, order);
  }

  async submission(id: SubmissionId, _context: Context): Promise<SubmissionRecord | undefined> {
    this.#assertOpen();
    const found = this.#findSubmission(id);
    return found === undefined ? undefined : clone(found);
  }

  async scanSubmissions(
    query: SubmissionQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<SubmissionRecord, Cursor>> {
    this.#assertOpen();
    const { order, after } = scanStart(query.order, cursor, "ascending");
    const states = this.#statesForSubmissionQuery(query);
    const matched: SubmissionRecord[] = [];
    for (const state of states) {
      for (const submission of state.submissions.values()) {
        if (
          query.conversationId !== undefined &&
          submission.conversationId !== query.conversationId
        )
          continue;
        if (query.status !== undefined && submission.status !== query.status) continue;
        if (
          after !== undefined &&
          (order === "ascending" ? submission.id <= after : submission.id >= after)
        ) {
          continue;
        }
        matched.push(submission);
      }
    }
    matched.sort((left, right) =>
      order === "ascending" ? left.id - right.id : right.id - left.id,
    );
    return buildPage(matched, limit, order);
  }

  async submissionByRequest(
    conversationId: ConversationId,
    requestId: string,
    _context: Context,
  ): Promise<SubmissionRecord | undefined> {
    this.#assertOpen();
    const state = this.#getConvState(conversationId);
    const id = state.submissionsByRequest.get(requestId);
    if (id === undefined) return undefined;
    const submission = state.submissions.get(id);
    return submission === undefined ? undefined : clone(submission);
  }

  async findDocument(
    address: DocumentAddress,
    at: DocumentPoint,
    _context: Context,
  ): Promise<DocumentRecord | undefined> {
    this.#assertOpen();
    const key = addressKey(address);
    const state = this.#stateForScope(address.scope);
    if (state === undefined) return undefined;
    return this.#findDocumentInMap(state.documents, state.documentAddresses, key, at);
  }

  async document(
    id: DocumentId,
    at: DocumentPoint,
    _context: Context,
  ): Promise<StoredDocument | undefined> {
    this.#assertOpen();
    const stored = this.#findStoredDocument(id);
    if (stored === undefined) return undefined;
    const materialized = materializeStored(stored, at);
    if (materialized === undefined) return undefined;
    return {
      record: clone(materialized.record),
      version: materialized.version,
      value: clone(materialized.value),
      deltasSinceBase: materialized.deltasSinceBase,
    };
  }

  async scanDocuments(
    query: DocumentQuery,
    limit: number,
    cursor: Cursor | undefined,
    _context: Context,
  ): Promise<Page<DocumentRecord, Cursor>> {
    this.#assertOpen();
    const after = cursorAfter(cursor);
    const targetScopeKey = scopeKey(query.scope);
    const matched: DocumentRecord[] = [];
    const state = this.#stateForScope(query.scope);
    if (state !== undefined) {
      for (const stored of state.documents.values()) {
        const record = stored.record;
        if (scopeKey(record.scope) !== targetScopeKey) continue;
        if (query.kind !== undefined && record.kind !== query.kind) continue;
        if (after !== undefined && record.id <= after) continue;
        if (isAliveAt(record, query.at)) matched.push(record);
      }
    }
    matched.sort((left, right) => left.id - right.id);
    return buildPage(matched, limit, "ascending");
  }

  searchTranscript(query: string, channelId?: string, limit = 10): TranscriptHit[] {
    this.#assertOpen();
    const fts = sanitizeTranscriptFtsQuery(query);
    if (!fts) return [];
    const cappedLimit = Math.max(1, Math.min(100, limit));
    let filterConvId: ConversationId | undefined;
    if (channelId !== undefined && channelId.length > 0) {
      if (this.#options.resolveConversationId !== undefined) {
        filterConvId = this.#options.resolveConversationId(channelId);
      } else {
        const parsed = Number(channelId);
        if (Number.isSafeInteger(parsed) && parsed >= 1)
          filterConvId = toId<ConversationId>(parsed);
      }
      if (filterConvId === undefined) return [];
    }
    const whereClause =
      filterConvId !== undefined
        ? "WHERE tock_transcript_fts MATCH ? AND conversation_id = ?"
        : "WHERE tock_transcript_fts MATCH ?";
    const params: SqlStorageValue[] =
      filterConvId !== undefined ? [fts, filterConvId, cappedLimit] : [fts, cappedLimit];
    const rows = this.#read<{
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
        this.#options.resolveChannelId !== undefined
          ? this.#options.resolveChannelId(conversationId)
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

  async close(_context: Context): Promise<void> {
    if (this.#closed) return;
    this.#flushAllDirty();
    this.#closed = true;
  }

  /** One schema version: an existing store at it loads its ID reservation, a fresh one is created, anything else is refused. */
  #openSchema(): void {
    let row = readConversationMeta(this.#store.sql);
    if (row === undefined) {
      this.#store.transactionSync(() =>
        createConversationSchema(this.#store.sql, this.#nextId, this.#nextSeq),
      );
      row = readConversationMeta(this.#store.sql);
    }
    if (row === undefined || row.schema_version !== CONVERSATION_SCHEMA_VERSION) {
      throw new Error(`conversation_storage_unknown_schema:${row?.schema_version ?? "none"}`);
    }
    ensureConversationRecordOwnersSchema(this.#store.sql);
    this.#nextId = row.next_id;
    this.#nextSeq = row.next_seq;
    this.#reservedId = row.next_id;
    this.#reservedSeq = row.next_seq;
  }

  #prepareBatch(writes: readonly StorageWrite[]): PreparedBatch {
    const hasCopy = writes.some((write) => write.type === "document.copy");
    const resolved = hasCopy
      ? freeze(this.#resolveDocumentCopies(writes.map((write) => clone(write))))
      : writes.map((write) => cloneAndFreeze(write));
    this.#checkGlobalIds(resolved);
    const documentActions = this.#prepareDocumentActions(resolved);
    this.#checkDocumentActions(documentActions);
    return { writes: resolved, documentActions };
  }

  #resolveDocumentCopies(writes: StorageWrite[]): StorageWrite[] {
    if (!writes.some((write) => write.type === "document.copy")) return writes;
    const changedDocumentIds = new Set<number>();
    for (const write of writes) {
      if (write.type === "document.create" || write.type === "document.copy") {
        changedDocumentIds.add(write.record.id);
      } else if (write.type === "document.change" || write.type === "document.retire") {
        changedDocumentIds.add(write.id);
      }
    }
    return writes.map((write) => {
      if (write.type !== "document.copy") return write;
      try {
        if (changedDocumentIds.has(write.source.id)) {
          throw new Error(`Fork source document ${write.source.id} is changed in the copy batch`);
        }
        const storedState = this.#findStoredDocument(write.source.id);
        const stored =
          storedState === undefined ? undefined : materializeStored(storedState, write.source.at);
        if (stored === undefined) {
          throw new Error(`Fork source document ${write.source.id} cannot be read`);
        }
        if (
          stored.record.scope.kind !== "conversation" ||
          write.record.scope.kind !== "conversation" ||
          stored.record.kind !== write.record.kind ||
          stored.record.key !== write.record.key ||
          stored.record.history !== write.record.history ||
          stored.record.fork !== write.record.fork
        ) {
          throw new Error(
            `Fork source document ${write.source.id} does not match the copied record`,
          );
        }
        return {
          type: "document.create",
          record: write.record,
          content: { kind: "base", version: stored.version, value: stored.value },
        };
      } catch (error) {
        throw new Error(`Document copy ${write.record.id} was rejected`, { cause: error });
      }
    });
  }

  #checkGlobalIds(writes: readonly StorageWrite[]): void {
    const claimed = new Map<number, RecordTable>();
    for (const write of writes) {
      if (write.type === "document.change" || write.type === "document.retire") continue;
      const isDoc = write.type === "document.create" || write.type === "document.copy";
      const table: RecordTable = isDoc ? "document" : write.type;
      const id = isDoc ? write.record.id : write.value.id;
      const hintConvId =
        write.type === "entry" || write.type === "task" || write.type === "submission"
          ? write.value.conversationId
          : write.type === "document.create" && write.record.scope.kind === "conversation"
            ? write.record.scope.conversationId
            : undefined;
      const existing = this.#existingTableForId(id, hintConvId);
      const earlier = claimed.get(id);
      if (table === "conversation" || table === "entry" || table === "document") {
        if (existing !== undefined) throw new Error(`ID ${id} already belongs to ${existing}`);
        if (earlier !== undefined) throw new Error(`ID ${id} is written more than once`);
      } else {
        if (existing !== undefined && existing !== table) {
          throw new Error(`ID ${id} already belongs to ${existing}`);
        }
        if (earlier !== undefined && earlier !== table) {
          throw new Error(`ID ${id} is written as two record types`);
        }
      }
      claimed.set(id, table);
    }
  }

  #existingTableForId(id: number, hintConvId?: number): RecordTable | undefined {
    if (this.#mintedUnused.has(id)) return undefined;
    if (this.#convRecords.has(id)) return "conversation";
    if (this.#sessionState.documents.has(id)) return "document";
    if (hintConvId !== undefined) {
      const state = this.#getConvState(hintConvId);
      if (state.tasks.has(id)) return "task";
      if (state.submissions.has(id)) return "submission";
      if (state.documents.has(id)) return "document";
    }
    if (this.#taskConvIndex.has(id)) return "task";
    if (this.#docConvIndex.has(id)) return "document";
    for (const cached of this.#convCache.values()) {
      if (cached.tasks.has(id)) return "task";
      if (cached.submissions.has(id)) return "submission";
      if (cached.documents.has(id)) return "document";
    }
    const owner = this.#lookupRecordOwner(id);
    if (owner !== undefined) return owner.kind;
    const entryRow = this.#read<{ id: number }>("SELECT id FROM pi_entries WHERE id = ? LIMIT 1", [
      id,
    ])[0];
    if (entryRow !== undefined) return "entry";
    const convRow = this.#read<{ id: number }>("SELECT id FROM pi_conversations WHERE id = ?", [
      id,
    ])[0];
    if (convRow !== undefined) return "conversation";
    return this.#findLegacyRecordOwner(id)?.kind;
  }

  #lookupRecordOwner(id: number): RecordOwner | undefined {
    const row = this.#read<{ conversation_id: number; kind: string }>(
      "SELECT conversation_id, kind FROM pi_record_owners WHERE id = ? LIMIT 1",
      [id],
    )[0];
    if (row === undefined) return undefined;
    if (row.kind !== "task" && row.kind !== "submission" && row.kind !== "document") {
      return undefined;
    }
    return { conversationId: row.conversation_id, kind: row.kind };
  }

  #backfillRecordOwner(id: number, conversationId: number, kind: RecordOwnerKind): void {
    this.#write(
      "INSERT INTO pi_record_owners (id, conversation_id, kind) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
      [id, conversationId, kind],
    );
  }

  #recordOwnerTableIsEmpty(): boolean {
    return this.#read<{ id: number }>("SELECT id FROM pi_record_owners LIMIT 1", []).length === 0;
  }

  /** Legacy stores created before `pi_record_owners` fall back to this once and backfill what they find. */
  #findLegacyRecordOwner(id: number): RecordOwner | undefined {
    const backfillAll = this.#recordOwnerTableIsEmpty();
    const found = this.#scanUnloadedConvStates(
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
    if (found !== undefined) {
      this.#backfillRecordOwner(id, found.conversationId, found.kind);
    }
    return found;
  }

  #scanUnloadedConvStates<T>(
    match: (conversationId: number, state: SerializedConvState) => T | undefined,
    backfillAll = false,
  ): T | undefined {
    const rows = this.#read<{ conversation_id: number; state: ArrayBuffer }>(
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
      if (this.#convCache.has(row.conversation_id)) continue;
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
      if (result === undefined) {
        result = match(row.conversation_id, parsed);
      }
      if (!backfillAll && result !== undefined) break;
    }
    if (backfill.length > 0) {
      this.#store.transactionSync(() => {
        for (const owner of backfill) {
          this.#backfillRecordOwner(owner.id, owner.conversationId, owner.kind);
        }
      });
    }
    return result;
  }

  #prepareDocumentActions(writes: readonly StorageWrite[]): Map<number, DocumentAction> {
    const actions = new Map<number, DocumentAction>();
    for (const write of writes) {
      if (
        write.type !== "document.create" &&
        write.type !== "document.change" &&
        write.type !== "document.retire"
      ) {
        continue;
      }
      const id = write.type === "document.create" ? write.record.id : write.id;
      let action = actions.get(id);
      if (action === undefined) {
        action = { retire: false };
        actions.set(id, action);
      }
      switch (write.type) {
        case "document.create":
          if (action.create !== undefined || action.content !== undefined) {
            throw new Error(`Document ${id} has more than one content command`);
          }
          action.create = write.record;
          action.content = write.content;
          break;
        case "document.change":
          if (action.content !== undefined) {
            throw new Error(`Document ${id} has more than one content command`);
          }
          action.content = write.content;
          break;
        case "document.retire":
          if (action.retire) {
            throw new Error(`Document ${id} is retired more than once`);
          }
          action.retire = true;
          break;
      }
    }
    return actions;
  }

  #checkDocumentActions(actions: Map<number, DocumentAction>): void {
    const liveCounts = new Map<string, number>();
    for (const [id, action] of actions) {
      const existing = this.#findStoredDocument(id);
      if (action.create === undefined && existing === undefined) {
        throw new Error(`Unknown document: ${id}`);
      }
      if (action.create !== undefined && existing !== undefined) {
        throw new Error(`Document ${id} already exists`);
      }
      if (existing?.record.retiredAt !== undefined) {
        throw new Error(`Document ${id} is retired`);
      }
      const previous = existing?.revisions[existing.revisions.length - 1];
      if (action.content?.kind === "delta") {
        if (previous === undefined) throw new Error(`Document ${id} delta has no base`);
        if (previous.version !== action.content.version) {
          throw new Error(`Document ${id} version transition requires a base`);
        }
      }
      const targetRecord = action.create ?? existing!.record;
      const key = recordAddressKey(targetRecord);
      const state = this.#stateForScope(targetRecord.scope);
      const currentId = state?.documentAddresses.get(key)?.currentId;
      let live = liveCounts.get(key);
      if (live === undefined) live = currentId === undefined ? 0 : 1;
      if (action.retire && currentId === id) live--;
      if (action.create !== undefined && !action.retire) live++;
      liveCounts.set(key, live);
    }
    for (const live of liveCounts.values()) {
      if (live > 1) throw new Error("Document address already has a current incarnation");
    }
  }

  #applyBatch(prepared: PreparedBatch, seq: Seq): void {
    // Pre-resolve every writable state, then snapshot RAM before mutating it.
    // If the SQLite transaction below fails, the snapshot is restored so RAM
    // never diverges from SQLite (and #nextSeq/#nextId are not advanced).
    const batchTaskConv = new Map<number, number>();
    for (const write of prepared.writes) {
      if (write.type === "task") batchTaskConv.set(write.value.id, write.value.conversationId);
    }
    const docStates = new Map<number, CachedConvState>();
    for (const [id, action] of prepared.documentActions) {
      docStates.set(id, this.#resolveWritableStateForDocument(id, action, batchTaskConv));
    }
    const affectedStates = new Set<CachedConvState>([this.#sessionState, ...docStates.values()]);
    for (const write of prepared.writes) {
      if (write.type === "task" || write.type === "submission" || write.type === "entry") {
        affectedStates.add(this.#getConvState(write.value.conversationId));
      } else if (write.type === "conversation") {
        const cached = this.#convCache.get(write.value.id);
        if (cached !== undefined) affectedStates.add(cached);
      }
    }
    const snapshot = this.#snapshotRollback(affectedStates);
    try {
      const conversationsToWrite: ConversationRecord[] = [];
      const entriesToWrite: EntryRecord[] = [];
      const dirtyStates = new Set<CachedConvState>();
      let flushBoundary = false;

      for (const write of prepared.writes) {
        switch (write.type) {
          case "conversation": {
            this.#mintedUnused.delete(write.value.id);
            this.#convRecords.set(write.value.id, write.value);
            conversationsToWrite.push(write.value);
            this.#advanceNextId(write.value.id);
            break;
          }
          case "entry": {
            this.#mintedUnused.delete(write.value.id);
            entriesToWrite.push(write.value);
            this.#advanceNextId(write.value.id);
            break;
          }
          case "task": {
            this.#mintedUnused.delete(write.value.id);
            const state = this.#getConvState(write.value.conversationId);
            state.tasks.set(write.value.id, write.value);
            this.#markRecordOwner(state.conversationId, write.value.id, "task");
            state.dirty = true;
            dirtyStates.add(state);
            this.#taskConvIndex.set(write.value.id, write.value.conversationId);
            this.#advanceNextId(write.value.id);
            if (
              write.value.state.status === "waiting" ||
              write.value.state.status === "sleeping" ||
              (write.value.state.status === "terminal" &&
                state.persistedActive &&
                !hasActiveWork(state, "all"))
            ) {
              flushBoundary = true;
            }
            break;
          }
          case "submission": {
            this.#mintedUnused.delete(write.value.id);
            const state = this.#getConvState(write.value.conversationId);
            const previous = state.submissions.get(write.value.id);
            if (previous?.requestId !== undefined) {
              if (state.submissionsByRequest.get(previous.requestId) === write.value.id) {
                state.submissionsByRequest.delete(previous.requestId);
              }
            }
            state.submissions.set(write.value.id, write.value);
            if (write.value.requestId !== undefined) {
              state.submissionsByRequest.set(write.value.requestId, write.value.id);
            }
            this.#markRecordOwner(state.conversationId, write.value.id, "submission");
            state.dirty = true;
            dirtyStates.add(state);
            flushBoundary = true;
            this.#advanceNextId(write.value.id);
            break;
          }
          case "document.copy":
            throw new Error("Prepared document copy was not resolved");
          case "document.create":
          case "document.change":
          case "document.retire":
            break;
        }
      }

      for (const [id, action] of prepared.documentActions) {
        const state = docStates.get(id)!;
        const docKind = action.create?.kind ?? state.documents.get(id)?.record.kind;
        const isLive = docKind === EPHEMERAL_DOC_KIND;
        this.#applyDocumentActionToStore(id, action, seq, state.documents, state.documentAddresses);
        this.#markRecordOwner(state.conversationId, id, "document");
        state.dirty = true;
        dirtyStates.add(state);
        // Piggyback pi.live onto `state` on durable flush boundaries (0 extra SQLite writes for streaming deltas)
        // while surviving DO eviction across run/tool boundaries.
        if (!isLive) {
          flushBoundary = true;
        }
        if (action.create !== undefined) {
          this.#mintedUnused.delete(id);
          this.#docConvIndex.set(id, state.conversationId);
          this.#advanceNextId(id);
        }
      }

      this.#nextSeq = seq + 1;

      const turnsToIndex = this.#settleTranscript(entriesToWrite, dirtyStates);
      const statesToFlush = flushBoundary ? Array.from(dirtyStates) : [];
      const needsSqlite =
        conversationsToWrite.length > 0 ||
        entriesToWrite.length > 0 ||
        statesToFlush.length > 0 ||
        turnsToIndex.length > 0;

      if (!needsSqlite) return;

      const needsMeta = this.#nextId > this.#reservedId || this.#nextSeq > this.#reservedSeq;
      this.#store.transactionSync(() => {
        if (needsMeta) this.#persistMetaReservation();
        for (const conv of conversationsToWrite) {
          this.#write(
            "INSERT INTO pi_conversations (id, owner_task, owner_conversation, record) VALUES (?, ?, ?, ?)",
            [
              conv.id,
              conv.owner?.taskId ?? null,
              conv.owner?.conversationId ?? null,
              encodeBlob(conv),
            ],
          );
        }
        for (const entry of entriesToWrite) {
          this.#write(
            "INSERT INTO pi_entries (conversation_id, id, commit_seq, head, record) VALUES (?, ?, ?, ?, ?)",
            [entry.conversationId, entry.id, seq, entry.head ?? null, encodeBlob(entry)],
          );
        }
        for (const turn of turnsToIndex) this.#indexTurn(turn);
        for (const state of statesToFlush) {
          this.#persistConvState(state);
        }
      });
    } catch (error) {
      this.#restoreRollback(snapshot);
      throw error;
    }
  }

  #snapshotRollback(states: Set<CachedConvState>): RollbackSnapshot {
    return {
      nextId: this.#nextId,
      nextSeq: this.#nextSeq,
      reservedId: this.#reservedId,
      reservedSeq: this.#reservedSeq,
      convRecords: new Map(this.#convRecords),
      mintedUnused: new Set(this.#mintedUnused),
      taskConvIndex: new Map(this.#taskConvIndex),
      docConvIndex: new Map(this.#docConvIndex),
      pendingRecordOwners: new Map(
        Array.from(this.#pendingRecordOwners, ([conversationId, owners]) => [
          conversationId,
          new Map(owners),
        ]),
      ),
      convCache: new Map(this.#convCache),
      states: new Map(Array.from(states, (state) => [state, snapshotConvState(state)])),
    };
  }

  #restoreRollback(snapshot: RollbackSnapshot): void {
    this.#nextId = snapshot.nextId;
    this.#nextSeq = snapshot.nextSeq;
    this.#reservedId = snapshot.reservedId;
    this.#reservedSeq = snapshot.reservedSeq;
    this.#convRecords.clear();
    for (const [id, record] of snapshot.convRecords) this.#convRecords.set(id, record);
    this.#mintedUnused.clear();
    for (const id of snapshot.mintedUnused) this.#mintedUnused.add(id);
    this.#taskConvIndex.clear();
    for (const [id, convId] of snapshot.taskConvIndex) this.#taskConvIndex.set(id, convId);
    this.#docConvIndex.clear();
    for (const [id, convId] of snapshot.docConvIndex) this.#docConvIndex.set(id, convId);
    this.#pendingRecordOwners.clear();
    for (const [conversationId, owners] of snapshot.pendingRecordOwners) {
      this.#pendingRecordOwners.set(conversationId, new Map(owners));
    }
    this.#convCache.clear();
    for (const [id, state] of snapshot.convCache) this.#convCache.set(id, state);
    for (const [state, snap] of snapshot.states) restoreConvState(state, snap);
  }

  #applyDocumentActionToStore(
    id: number,
    action: DocumentAction,
    seq: Seq,
    docs: Map<number, StoredDocumentState>,
    addresses: Map<string, AddressIndexEntry>,
  ): void {
    let stored = docs.get(id);
    if (action.create !== undefined) {
      const record: DocumentRecord = {
        ...action.create,
        createdAt: seq,
        ...(action.retire ? { retiredAt: seq } : {}),
      };
      stored = { record, revisions: [{ ...action.content!, seq }] };
      docs.set(id, stored);
      const key = recordAddressKey(record);
      let entry = addresses.get(key);
      if (entry === undefined) {
        entry = { ids: [] };
        addresses.set(key, entry);
      }
      insertSorted(entry.ids, id);
      if (!action.retire) entry.currentId = id;
      return;
    }
    if (stored === undefined) throw new Error(`Unknown document: ${id}`);
    if (action.content !== undefined) {
      const revision: StoredRevision = { ...action.content, seq };
      if (revision.kind === "base" && isCurrentOnly(stored.record)) {
        stored.revisions = [revision];
      } else {
        stored.revisions.push(revision);
      }
    }
    if (action.retire) {
      stored.record = { ...stored.record, retiredAt: seq };
      if (isCurrentOnly(stored.record)) stored.revisions = [];
      const entry = addresses.get(recordAddressKey(stored.record));
      if (entry !== undefined && entry.currentId === id) {
        delete entry.currentId;
      }
    }
  }

  #resolveWritableStateForDocument(
    id: number,
    action: DocumentAction,
    batchTaskConv: ReadonlyMap<number, number>,
  ): CachedConvState {
    if (action.create !== undefined) {
      const scope = action.create.scope;
      if (scope.kind === "session") return this.#sessionState;
      if (scope.kind === "conversation") return this.#getConvState(scope.conversationId);
      const convId = batchTaskConv.get(scope.taskId) ?? this.#conversationIdForTask(scope.taskId);
      return convId !== undefined ? this.#getConvState(convId) : this.#sessionState;
    }
    if (this.#sessionState.documents.has(id)) return this.#sessionState;
    const hinted = this.#docConvIndex.get(id);
    if (hinted !== undefined) {
      return hinted === SESSION_STATE_ID ? this.#sessionState : this.#getConvState(hinted);
    }
    for (const state of this.#convCache.values()) {
      if (state.documents.has(id)) return state;
    }
    const owner = this.#lookupRecordOwner(id);
    if (owner !== undefined) {
      if (owner.kind === "document") return this.#getConvState(owner.conversationId);
      throw new Error(`Unknown document: ${id}`);
    }
    const legacy = this.#findLegacyRecordOwner(id);
    if (legacy?.kind === "document") return this.#getConvState(legacy.conversationId);
    throw new Error(`Unknown document: ${id}`);
  }

  #advanceNextId(id: number): void {
    const candidate = id + 1;
    if (candidate > this.#nextId) this.#nextId = candidate;
  }

  #persistMetaReservation(): void {
    const nextReservedId = Number.isSafeInteger(this.#nextId)
      ? Math.max(this.#reservedId, this.#nextId + META_BLOCK)
      : this.#nextId;
    const nextReservedSeq = Math.max(this.#reservedSeq, this.#nextSeq + META_BLOCK);
    this.#reservedId = nextReservedId;
    this.#reservedSeq = nextReservedSeq;
    this.#write("UPDATE pi_meta SET next_id = ?, next_seq = ? WHERE singleton = 1", [
      this.#reservedId,
      this.#reservedSeq,
    ]);
  }

  #persistConvState(state: CachedConvState): void {
    const active = state.conversationId !== SESSION_STATE_ID && hasActiveWork(state, "all");
    this.#write(
      `INSERT INTO pi_conv_state (conversation_id, active, state) VALUES (?, ?, ?)
       ON CONFLICT (conversation_id) DO UPDATE SET active = excluded.active, state = excluded.state`,
      [state.conversationId, active ? 1 : 0, serializeConvState(state)],
    );
    state.dirty = false;
    state.persistedActive = active;
  }

  #markRecordOwner(conversationId: number, id: number, kind: RecordOwnerKind): void {
    let owners = this.#pendingRecordOwners.get(conversationId);
    if (owners === undefined) {
      owners = new Map();
      this.#pendingRecordOwners.set(conversationId, owners);
    }
    owners.set(id, kind);
  }

  #flushPendingRecordOwners(conversationId: number): void {
    const owners = this.#pendingRecordOwners.get(conversationId);
    if (owners === undefined || owners.size === 0) return;
    for (const [id, kind] of owners) {
      this.#write(
        "INSERT INTO pi_record_owners (id, conversation_id, kind) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
        [id, conversationId, kind],
      );
    }
    this.#pendingRecordOwners.delete(conversationId);
  }

  #flushAllDirty(): void {
    const dirty: CachedConvState[] = [];
    const turns: TranscriptTurn[] = [];
    if (this.#sessionState.dirty) dirty.push(this.#sessionState);
    for (const state of this.#convCache.values()) {
      if (state.pendingTranscript.length > 0) {
        turns.push(takePendingTurn(state));
        state.dirty = true;
      }
      if (state.dirty || hasActiveWork(state, "all") !== state.persistedActive) dirty.push(state);
    }
    const needsMeta = this.#nextId > this.#reservedId || this.#nextSeq > this.#reservedSeq;
    const hasPendingOwners = this.#pendingRecordOwners.size > 0;
    if (dirty.length === 0 && !needsMeta && !hasPendingOwners) return;
    this.#store.transactionSync(() => {
      if (needsMeta) this.#persistMetaReservation();
      for (const turn of turns) this.#indexTurn(turn);
      for (const state of dirty) this.#persistConvState(state);
      for (const conversationId of Array.from(this.#pendingRecordOwners.keys())) {
        this.#flushPendingRecordOwners(conversationId);
      }
    });
  }

  /**
   * Transcript rows of a turn still running wait in its conversation state and are indexed as one FTS row when the
   * conversation goes idle, so a turn bills one index row instead of one per entry.
   */
  #settleTranscript(
    entries: readonly EntryRecord[],
    dirtyStates: Set<CachedConvState>,
  ): TranscriptTurn[] {
    const touched = new Set<CachedConvState>(dirtyStates);
    for (const entry of entries) touched.add(this.#getConvState(entry.conversationId));
    const carried = new Set([...touched].filter((state) => state.pendingTranscript.length > 0));
    for (const entry of entries) {
      const state = this.#getConvState(entry.conversationId);
      for (const row of extractTranscriptRows(entry)) {
        state.pendingTranscript.push({ ...row, entryId: entry.id });
      }
    }
    const turns: TranscriptTurn[] = [];
    for (const state of touched) {
      if (state.pendingTranscript.length === 0) continue;
      const idle = !hasActiveWork(state, "all");
      if (idle) turns.push(takePendingTurn(state));
      if (!idle || carried.has(state)) {
        state.dirty = true;
        dirtyStates.add(state);
      }
    }
    return turns;
  }

  #indexTurn(turn: TranscriptTurn): void {
    this.#write(
      "INSERT INTO tock_transcript_fts (conversation_id, entry_id, text, timestamp) VALUES (?, ?, ?, ?)",
      [turn.conversationId, turn.entryId, turn.text, turn.timestamp],
    );
  }

  #getConvState(conversationId: number): CachedConvState {
    if (conversationId === SESSION_STATE_ID) return this.#sessionState;
    const existing = this.#convCache.get(conversationId);
    if (existing !== undefined) {
      this.#convCache.delete(conversationId);
      this.#convCache.set(conversationId, existing);
      return existing;
    }
    const state = this.#readConvStateRow(conversationId);
    this.#insertConvCache(conversationId, state);
    return state;
  }

  #insertConvCache(conversationId: number, state: CachedConvState): void {
    if (this.#convCache.size >= this.#maxCachedConversations) {
      this.#evictOneConversation();
    }
    this.#convCache.set(conversationId, state);
    for (const taskId of state.tasks.keys()) this.#taskConvIndex.set(taskId, conversationId);
    for (const docId of state.documents.keys()) this.#docConvIndex.set(docId, conversationId);
  }

  #evictOneConversation(): void {
    let victimKey: number | undefined;
    for (const [key, state] of this.#convCache) {
      if (!hasActiveWork(state, "all")) {
        victimKey = key;
        break;
      }
    }
    if (victimKey === undefined) {
      victimKey = this.#convCache.keys().next().value;
    }
    if (victimKey === undefined) return;
    const victim = this.#convCache.get(victimKey)!;
    const needsPersist = victim.dirty || hasActiveWork(victim, "all") !== victim.persistedActive;
    const hasPendingOwners = this.#pendingRecordOwners.has(victimKey);
    if (needsPersist || hasPendingOwners) {
      const needsMeta = this.#nextId > this.#reservedId || this.#nextSeq > this.#reservedSeq;
      this.#store.transactionSync(() => {
        if (needsMeta) this.#persistMetaReservation();
        if (needsPersist) this.#persistConvState(victim);
        this.#flushPendingRecordOwners(victimKey);
      });
    }
    this.#convCache.delete(victimKey);
  }

  #readConvStateRow(conversationId: number): CachedConvState {
    const row = this.#read<{ active: number; state: ArrayBuffer }>(
      "SELECT active, state FROM pi_conv_state WHERE conversation_id = ?",
      [conversationId],
    )[0];
    if (row === undefined) return createEmptyConvState(conversationId, false);
    return hydrateConvState(conversationId, row.state, row.active === 1);
  }

  #loadConversationRecord(id: number): ConversationRecord | undefined {
    const cached = this.#convRecords.get(id);
    if (cached !== undefined) return cached;
    const row = this.#read<{ record: ArrayBuffer }>(
      "SELECT record FROM pi_conversations WHERE id = ?",
      [id],
    )[0];
    if (row === undefined) return undefined;
    const record = decodeBlob<ConversationRecord>(row.record);
    if (this.#convRecords.size >= MAX_CACHED_CONV_RECORDS) {
      const oldest = this.#convRecords.keys().next().value;
      if (oldest !== undefined) this.#convRecords.delete(oldest);
    }
    this.#convRecords.set(id, record);
    return record;
  }

  #ancestrySegments(
    conversationId: ConversationId,
    minEntryId: number | undefined,
    maxEntryId: number | undefined,
  ): Array<{ readonly conversationId: number; readonly minId?: number; readonly maxId?: number }> {
    const root = this.#loadConversationRecord(conversationId);
    if (root === undefined) {
      throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
    }
    const segments: Array<{
      readonly conversationId: number;
      readonly minId?: number;
      readonly maxId?: number;
    }> = [];
    let current: ConversationRecord | undefined = root;
    let upper = maxEntryId;
    while (current !== undefined) {
      if (minEntryId !== undefined && upper !== undefined && upper < minEntryId) break;
      segments.push({
        conversationId: current.id,
        ...(minEntryId !== undefined ? { minId: minEntryId } : {}),
        ...(upper !== undefined ? { maxId: upper } : {}),
      });
      if (current.parent === undefined) break;
      upper = upper === undefined ? current.parent.at : Math.min(upper, current.parent.at);
      current = this.#loadConversationRecord(current.parent.conversationId);
    }
    return segments;
  }

  #activeStatesForScan(): CachedConvState[] {
    const states = new Map<number, CachedConvState>();
    for (const [id, cached] of this.#convCache) {
      if (hasActiveWork(cached, "all")) states.set(id, cached);
    }
    const activeRows = this.#read<{ id: number; state: ArrayBuffer }>(
      "SELECT conversation_id AS id, state FROM pi_conv_state WHERE active = 1",
      [],
    );
    for (const row of activeRows) {
      if (states.has(row.id) || this.#convCache.has(row.id)) continue;
      states.set(row.id, hydrateConvState(row.id, row.state, true));
    }
    return Array.from(states.values());
  }

  #allConvStatesForScan(): CachedConvState[] {
    const states = new Map<number, CachedConvState>();
    for (const [id, cached] of this.#convCache) {
      states.set(id, cached);
    }
    const rows = this.#read<{ conversation_id: number; state: ArrayBuffer }>(
      "SELECT conversation_id, state FROM pi_conv_state WHERE conversation_id != 0",
      [],
    );
    for (const row of rows) {
      if (states.has(row.conversation_id)) continue;
      states.set(row.conversation_id, hydrateConvState(row.conversation_id, row.state, false));
    }
    return Array.from(states.values());
  }

  #statesForTaskQuery(query: TaskQuery): CachedConvState[] {
    if (query.conversationId !== undefined) {
      return [this.#getConvState(query.conversationId)];
    }
    if (query.status !== undefined && query.status !== "terminal") {
      return this.#activeStatesForScan();
    }
    return this.#allConvStatesForScan();
  }

  #statesForSubmissionQuery(query: SubmissionQuery): CachedConvState[] {
    if (query.conversationId !== undefined) {
      return [this.#getConvState(query.conversationId)];
    }
    if (query.status === "queued" || query.status === "placed") {
      return this.#activeStatesForScan();
    }
    return this.#allConvStatesForScan();
  }

  #locateInConvStates<T>(
    id: number,
    kind: RecordOwnerKind,
    hintIndex: Map<number, number> | null,
    fromCached: (state: CachedConvState) => T | undefined,
    fromSerialized: (convId: number, parsed: SerializedConvState) => T | undefined,
  ): T | undefined {
    if (hintIndex !== null) {
      const indexed = hintIndex.get(id);
      if (indexed !== undefined) {
        const hit = fromCached(this.#getConvState(indexed));
        if (hit !== undefined) return hit;
      }
    }
    for (const state of this.#convCache.values()) {
      const hit = fromCached(state);
      if (hit !== undefined) {
        hintIndex?.set(id, state.conversationId);
        return hit;
      }
    }
    const owner = this.#lookupRecordOwner(id);
    if (owner !== undefined) {
      if (owner.kind !== kind) return undefined;
      const state = this.#getConvState(owner.conversationId);
      const hit = fromCached(state);
      if (hit !== undefined) hintIndex?.set(id, state.conversationId);
      return hit;
    }
    const backfillAll = this.#recordOwnerTableIsEmpty();
    return this.#scanUnloadedConvStates((convId, parsed) => {
      const hit = fromSerialized(convId, parsed);
      if (hit !== undefined) {
        hintIndex?.set(id, convId);
        this.#backfillRecordOwner(id, convId, kind);
      }
      return hit;
    }, backfillAll);
  }

  #conversationIdForTask(taskId: number): number | undefined {
    const indexed = this.#taskConvIndex.get(taskId);
    if (indexed !== undefined) return indexed;
    return this.#locateInConvStates(
      taskId,
      "task",
      this.#taskConvIndex,
      (state) => (state.tasks.has(taskId) ? state.conversationId : undefined),
      (convId, parsed) => (parsed.tasks.some((task) => task.id === taskId) ? convId : undefined),
    );
  }

  #findTask(id: number): TaskRecord<JsonValue, JsonValue, JsonValue> | undefined {
    return this.#locateInConvStates(
      id,
      "task",
      this.#taskConvIndex,
      (state) => state.tasks.get(id),
      (_convId, parsed) => parsed.tasks.find((task) => task.id === id),
    );
  }

  #findSubmission(id: number): SubmissionRecord | undefined {
    return this.#locateInConvStates(
      id,
      "submission",
      null,
      (state) => state.submissions.get(id),
      (_convId, parsed) => parsed.submissions.find((sub) => sub.id === id),
    );
  }

  #findStoredDocument(id: number): StoredDocumentState | undefined {
    const sessionDoc = this.#sessionState.documents.get(id);
    if (sessionDoc !== undefined) return sessionDoc;
    return this.#locateInConvStates(
      id,
      "document",
      this.#docConvIndex,
      (state) => state.documents.get(id),
      (_convId, parsed) => parsed.documents.find((doc) => doc.record.id === id),
    );
  }

  #stateForScope(scope: DocumentRecord["scope"]): CachedConvState | undefined {
    if (scope.kind === "session") return this.#sessionState;
    if (scope.kind === "conversation") return this.#getConvState(scope.conversationId);
    const convId = this.#conversationIdForTask(scope.taskId);
    return convId !== undefined ? this.#getConvState(convId) : this.#sessionState;
  }

  #findDocumentInMap(
    docs: Map<number, StoredDocumentState>,
    addresses: Map<string, AddressIndexEntry>,
    key: string,
    at: DocumentPoint,
  ): DocumentRecord | undefined {
    const entry = addresses.get(key);
    if (entry === undefined) return undefined;
    if (at === "current") {
      if (entry.currentId === undefined) return undefined;
      const doc = docs.get(entry.currentId);
      return doc === undefined ? undefined : clone(doc.record);
    }
    for (const id of entry.ids) {
      const doc = docs.get(id);
      if (doc !== undefined && isAliveAt(doc.record, at)) {
        return clone(doc.record);
      }
    }
    return undefined;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("ConversationSqliteStorage is closed");
  }

  #read<T extends Record<string, SqlStorageValue>>(sql: string, params: SqlStorageValue[]): T[] {
    return this.#store.sql.exec<T>(sql, ...params).toArray();
  }

  #write(sql: string, params: SqlStorageValue[]): void {
    this.#store.sql.exec(sql, ...params);
  }
}
