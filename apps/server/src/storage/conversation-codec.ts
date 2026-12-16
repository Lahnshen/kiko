import { applyImmutableBatches, type Op } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import {
  type ConversationId,
  type Cursor,
  type DocumentAddress,
  type DocumentContent,
  type DocumentCreate,
  type DocumentPoint,
  type DocumentRecord,
  type EntryId,
  type EntryRecord,
  type Id,
  type JsonObject,
  type Page,
  type ScanOrder,
  type Seq,
  StorageRequestError,
  type StorageWrite,
  type StoredDocument,
  type SubmissionRecord,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import { extractMessageText } from "../lib/text.js";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export type RecordTable = "conversation" | "entry" | "task" | "submission" | "document";

export type StoredRevision =
  | {
      readonly seq: Seq;
      readonly version: number;
      readonly kind: "base";
      readonly value: JsonObject;
    }
  | {
      readonly seq: Seq;
      readonly version: number;
      readonly kind: "delta";
      readonly ops: readonly Op[];
    };

export type StoredDocumentState = {
  record: DocumentRecord;
  revisions: StoredRevision[];
};

export type AddressIndexEntry = {
  ids: number[];
  currentId?: number;
};

/** One transcript message of a turn that has not been indexed yet. */
export type PendingTranscriptRow = {
  readonly entryId: number;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestamp: number | null;
};

/** A finished turn as one full-text row: every message, role-prefixed, under the turn's last entry. */
export type TranscriptTurn = {
  readonly conversationId: number;
  readonly entryId: number;
  readonly text: string;
  readonly timestamp: number | null;
};

export type SerializedConvState = {
  tasks: TaskRecord<JsonValue, JsonValue, JsonValue>[];
  submissions: SubmissionRecord[];
  documents: StoredDocumentState[];
  pendingTranscript: PendingTranscriptRow[];
};

export type CachedConvState = {
  readonly conversationId: number;
  readonly tasks: Map<number, TaskRecord<JsonValue, JsonValue, JsonValue>>;
  readonly submissions: Map<number, SubmissionRecord>;
  readonly submissionsByRequest: Map<string, number>;
  readonly documents: Map<number, StoredDocumentState>;
  readonly documentAddresses: Map<string, AddressIndexEntry>;
  readonly pendingTranscript: PendingTranscriptRow[];
  dirty: boolean;
  persistedActive: boolean;
};

export type DocumentAction = {
  create?: DocumentCreate;
  content?: DocumentContent;
  retire: boolean;
};

export type PreparedBatch = {
  readonly writes: readonly StorageWrite[];
  readonly documentActions: Map<number, DocumentAction>;
};

export type TranscriptHit = {
  readonly conversationId: ConversationId;
  readonly channelId: string;
  readonly entryId: EntryId;
  readonly text: string;
  readonly timestamp?: number;
};

export type ConversationSqliteStorageOptions = {
  readonly maxCachedConversations?: number;
  readonly resolveChannelId?: (conversationId: ConversationId) => string;
  readonly resolveConversationId?: (channelId: string) => ConversationId | undefined;
};

export function toId<I extends Id<string>>(value: number): I {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new StorageRequestError(`Invalid record ID: ${String(value)}`);
  }
  return value as I;
}

export function toSeq(value: number): Seq {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new StorageRequestError(`Invalid commit sequence: ${String(value)}`);
  }
  return value as Seq;
}

export function clone<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const items: unknown = value.map((item) => clone(item));
    return items as T;
  }
  const source = value as Record<string, unknown>;
  const nullPrototype = Object.getPrototypeOf(value) === null;
  const result = (nullPrototype ? Object.create(null) : {}) as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    const copied = clone(source[key]);
    if (!nullPrototype && key in result) {
      Object.defineProperty(result, key, {
        value: copied,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } else {
      result[key] = copied;
    }
  }
  return result as T;
}

export function freeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) freeze(child);
  return Object.freeze(value);
}

/** Single-pass deep clone + Object.freeze (halves recursive traversals on write batches). */
export function cloneAndFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const items: unknown = Object.freeze(value.map((item) => cloneAndFreeze(item)));
    return items as T;
  }
  const source = value as Record<string, unknown>;
  const nullPrototype = Object.getPrototypeOf(value) === null;
  const result = (nullPrototype ? Object.create(null) : {}) as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    const copied = cloneAndFreeze(source[key]);
    if (!nullPrototype && key in result) {
      Object.defineProperty(result, key, {
        value: copied,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    } else {
      result[key] = copied;
    }
  }
  return Object.freeze(result) as T;
}

const StoredJson = Schema.fromJsonString(Schema.Unknown);
const encodeStoredJson = Schema.encodeSync(StoredJson);
const decodeStoredJson = Schema.decodeUnknownSync(StoredJson);

export const BLOB_COMPRESS_THRESHOLD_BYTES = 512;
export const BLOB_COMPRESSED_MAGIC = 0x01;

type BlobInput = ArrayBuffer | ArrayBufferView | Uint8Array | string;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer;
  }
  return bytes.slice().buffer as ArrayBuffer;
}

function corruptBlobError(): Schema.SchemaError {
  return new Schema.SchemaError(
    new SchemaIssue.InvalidValue({ message: "Invalid compressed conversation state blob" }),
  );
}

export function encodeBlob(value: unknown): ArrayBuffer {
  const raw = encoder.encode(encodeStoredJson(value));
  if (raw.byteLength >= BLOB_COMPRESS_THRESHOLD_BYTES) {
    const compressed = deflateRawSync(raw, { level: 6 });
    if (compressed.byteLength + 1 < raw.byteLength) {
      const framed = new Uint8Array(compressed.byteLength + 1);
      framed[0] = BLOB_COMPRESSED_MAGIC;
      framed.set(compressed, 1);
      return framed.buffer as ArrayBuffer;
    }
  }
  return toArrayBuffer(raw);
}

function blobBytes(blob: Exclude<BlobInput, string>): Uint8Array {
  if (blob instanceof Uint8Array) return blob;
  if (ArrayBuffer.isView(blob)) {
    return new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  }
  return new Uint8Array(blob);
}

/** A record this store wrote with encodeBlob; pi-durable owns its shape, so the type is the caller's. */
export function decodeBlob<T>(blob: BlobInput): T {
  if (typeof blob === "string") {
    const value: unknown = decodeStoredJson(blob);
    return value as T;
  }
  const bytes = blobBytes(blob);
  if (bytes.byteLength > 0 && bytes[0] === BLOB_COMPRESSED_MAGIC) {
    try {
      const inflated = inflateRawSync(bytes.subarray(1));
      const value: unknown = decodeStoredJson(decoder.decode(inflated));
      return value as T;
    } catch {
      throw corruptBlobError();
    }
  }
  const value: unknown = decodeStoredJson(decoder.decode(bytes));
  return value as T;
}

function lowerBound(ids: readonly number[], target: number): number {
  let low = 0;
  let high = ids.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ids[middle]! < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function insertSorted(ids: number[], id: number): void {
  if (ids.length === 0 || ids[ids.length - 1]! < id) ids.push(id);
  else {
    const index = lowerBound(ids, id);
    if (ids[index] !== id) ids.splice(index, 0, id);
  }
}

export function scopeKey(scope: DocumentRecord["scope"]): string {
  switch (scope.kind) {
    case "session":
      return JSON.stringify(["session"]);
    case "conversation":
      return JSON.stringify(["conversation", scope.conversationId]);
    case "task":
      return JSON.stringify(["task", scope.taskId]);
  }
}

export function addressKey(address: DocumentAddress): string {
  return JSON.stringify([
    address.kind,
    scopeKey(address.scope),
    address.key === undefined ? ["singleton"] : ["family", address.key],
  ]);
}

export function recordAddressKey(record: Pick<DocumentRecord, "kind" | "scope" | "key">): string {
  return addressKey({ kind: record.kind, scope: record.scope, key: record.key });
}

export function isAliveAt(record: DocumentRecord, at: DocumentPoint): boolean {
  if (at === "current") return record.retiredAt === undefined;
  return record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
}

export function isCurrentOnly(record: DocumentRecord): boolean {
  return record.scope.kind !== "conversation" || record.history === "latest";
}

export function scanStart(
  requested: ScanOrder | undefined,
  cursor: Cursor | undefined,
  fallback: ScanOrder,
): { readonly order: ScanOrder; readonly after: number | undefined } {
  if (requested !== undefined && requested !== "ascending" && requested !== "descending") {
    throw new StorageRequestError(`Invalid scan order: ${String(requested)}`);
  }
  if (cursor === undefined) return { order: requested ?? fallback, after: undefined };
  const after = cursor.after;
  const stored = cursor.order;
  if (typeof after !== "number" || !Number.isSafeInteger(after)) {
    throw new StorageRequestError("Invalid storage cursor");
  }
  if (stored !== undefined && stored !== "ascending" && stored !== "descending") {
    throw new StorageRequestError("Invalid storage cursor");
  }
  const order = stored ?? fallback;
  if (requested !== undefined && requested !== order) {
    throw new StorageRequestError(
      `The cursor continues a ${order} scan; the query asks for ${requested}`,
    );
  }
  return { order, after };
}

export function cursorAfter(cursor: Cursor | undefined): number | undefined {
  const after = cursor?.after;
  if (after === undefined) return undefined;
  if (typeof after !== "number" || !Number.isSafeInteger(after)) {
    throw new StorageRequestError("Invalid storage cursor");
  }
  return after;
}

export function buildPage<T extends { readonly id: number }>(
  values: readonly T[],
  limit: number,
  order: ScanOrder = "ascending",
): Page<T, Cursor> {
  const items = values.slice(0, limit);
  if (values.length <= limit) return { items: clone(items) };
  const last = items[items.length - 1];
  return {
    items: clone(items),
    ...(last !== undefined ? { next: { after: last.id, order } } : {}),
  };
}

function* documentDeltaBatches(
  id: number,
  version: number,
  revisions: readonly StoredRevision[],
  start: number,
): Generator<readonly Op[]> {
  for (let index = start; index < revisions.length; index++) {
    const revision = revisions[index]!;
    if (revision.kind !== "delta" || revision.version !== version) {
      throw new Error(`Document ${id} crosses a stored version boundary without a base`);
    }
    yield revision.ops;
  }
}

export function materializeStored(
  stored: StoredDocumentState,
  at: DocumentPoint,
): StoredDocument | undefined {
  if (at !== "current" && isCurrentOnly(stored.record)) {
    throw new StorageRequestError(
      `Document ${stored.record.id} does not retain historical content`,
    );
  }
  if (!isAliveAt(stored.record, at)) return undefined;
  const revisions =
    at === "current" ? stored.revisions : stored.revisions.filter((revision) => revision.seq <= at);
  let baseIndex = revisions.length - 1;
  while (baseIndex >= 0 && revisions[baseIndex]!.kind !== "base") baseIndex--;
  const base = revisions[baseIndex];
  if (base?.kind !== "base") {
    throw new Error(`Document ${stored.record.id} is missing a required base`);
  }
  const value = applyImmutableBatches(
    base.value,
    documentDeltaBatches(stored.record.id, base.version, revisions, baseIndex + 1),
  );
  return {
    record: stored.record,
    version: base.version,
    value,
    deltasSinceBase: revisions.length - baseIndex - 1,
  };
}

export function createEmptyConvState(
  conversationId: number,
  persistedActive = false,
): CachedConvState {
  return {
    conversationId,
    tasks: new Map(),
    submissions: new Map(),
    submissionsByRequest: new Map(),
    documents: new Map(),
    documentAddresses: new Map(),
    pendingTranscript: [],
    dirty: false,
    persistedActive,
  };
}

/** Empties `state`'s pending transcript into the one row its turn is indexed as. */
export function takePendingTurn(state: CachedConvState): TranscriptTurn {
  const rows = state.pendingTranscript.splice(0, state.pendingTranscript.length);
  return {
    conversationId: state.conversationId,
    entryId: rows[rows.length - 1]!.entryId,
    text: rows.map((row) => `${row.role}: ${row.text}`).join("\n\n"),
    timestamp: rows.find((row) => row.timestamp !== null)?.timestamp ?? null,
  };
}

export function hydrateConvState(
  conversationId: number,
  blob: ArrayBuffer,
  persistedActive: boolean,
): CachedConvState {
  const parsed = decodeBlob<SerializedConvState>(blob);
  const state = createEmptyConvState(conversationId, persistedActive);
  for (const task of parsed.tasks) {
    state.tasks.set(task.id, task);
  }
  for (const submission of parsed.submissions) {
    state.submissions.set(submission.id, submission);
    if (submission.requestId !== undefined) {
      state.submissionsByRequest.set(submission.requestId, submission.id);
    }
  }
  for (const doc of parsed.documents) {
    state.documents.set(doc.record.id, doc);
    const key = recordAddressKey(doc.record);
    let entry = state.documentAddresses.get(key);
    if (entry === undefined) {
      entry = { ids: [] };
      state.documentAddresses.set(key, entry);
    }
    insertSorted(entry.ids, doc.record.id);
    if (doc.record.retiredAt === undefined) entry.currentId = doc.record.id;
  }
  state.pendingTranscript.push(...parsed.pendingTranscript);
  return state;
}

export function serializeConvState(state: CachedConvState): ArrayBuffer {
  const payload: SerializedConvState = {
    tasks: Array.from(state.tasks.values()),
    submissions: Array.from(state.submissions.values()),
    documents: Array.from(state.documents.values()),
    pendingTranscript: state.pendingTranscript,
  };
  return encodeBlob(payload);
}

export function hasActiveWork(state: CachedConvState, scope: "all" | "parked"): boolean {
  for (const task of state.tasks.values()) {
    const status = task.state.status;
    if (scope === "all" ? status !== "terminal" : status === "waiting" || status === "sleeping") {
      return true;
    }
  }
  for (const submission of state.submissions.values()) {
    if (
      scope === "all"
        ? submission.status === "queued" || submission.status === "placed"
        : submission.status === "queued"
    ) {
      return true;
    }
  }
  return false;
}

export function extractTranscriptRows(entry: EntryRecord): Array<{
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestamp: number | null;
}> {
  const rows: Array<{
    readonly role: "user" | "assistant";
    readonly text: string;
    readonly timestamp: number | null;
  }> = [];
  if (entry.model !== undefined && entry.model.length > 0) {
    for (const message of entry.model) {
      const role = message.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = extractMessageText(message.content).trim();
      if (!text) continue;
      const ts =
        typeof (message as { timestamp?: unknown }).timestamp === "number"
          ? (message as { timestamp: number }).timestamp
          : null;
      rows.push({ role, text, timestamp: ts });
    }
    return rows;
  }
  if (entry.data !== null && typeof entry.data === "object" && !Array.isArray(entry.data)) {
    const data = entry.data as Record<string, unknown>;
    const role = data.role;
    if (role === "user" || role === "assistant") {
      const text = extractMessageText(data.content ?? data.text).trim();
      if (text) {
        const ts = typeof data.timestamp === "number" ? data.timestamp : null;
        rows.push({ role, text, timestamp: ts });
      }
    }
  }
  return rows;
}

/** A conversation state's in-memory contents, copied so a failed commit can put them back. */
export type ConvStateSnapshot = {
  readonly tasks: CachedConvState["tasks"];
  readonly submissions: CachedConvState["submissions"];
  readonly submissionsByRequest: Map<string, number>;
  readonly documents: Map<number, StoredDocumentState>;
  readonly documentAddresses: Map<string, AddressIndexEntry>;
  readonly pendingTranscript: PendingTranscriptRow[];
  readonly dirty: boolean;
  readonly persistedActive: boolean;
};

export function snapshotConvState(state: CachedConvState): ConvStateSnapshot {
  return {
    tasks: new Map(state.tasks),
    submissions: new Map(state.submissions),
    submissionsByRequest: new Map(state.submissionsByRequest),
    documents: new Map(
      Array.from(state.documents, ([id, doc]): [number, StoredDocumentState] => [id, clone(doc)]),
    ),
    documentAddresses: new Map(
      Array.from(state.documentAddresses, ([key, entry]): [string, AddressIndexEntry] => [
        key,
        {
          ids: [...entry.ids],
          ...(entry.currentId !== undefined ? { currentId: entry.currentId } : {}),
        },
      ]),
    ),
    pendingTranscript: [...state.pendingTranscript],
    dirty: state.dirty,
    persistedActive: state.persistedActive,
  };
}

export function restoreConvState(state: CachedConvState, snap: ConvStateSnapshot): void {
  state.tasks.clear();
  for (const [id, task] of snap.tasks) state.tasks.set(id, task);
  state.submissions.clear();
  for (const [id, submission] of snap.submissions) state.submissions.set(id, submission);
  state.submissionsByRequest.clear();
  for (const [key, id] of snap.submissionsByRequest) state.submissionsByRequest.set(key, id);
  state.documents.clear();
  for (const [id, doc] of snap.documents) state.documents.set(id, doc);
  state.documentAddresses.clear();
  for (const [key, entry] of snap.documentAddresses) state.documentAddresses.set(key, entry);
  state.pendingTranscript.splice(0, state.pendingTranscript.length, ...snap.pendingTranscript);
  state.dirty = snap.dirty;
  state.persistedActive = snap.persistedActive;
}
