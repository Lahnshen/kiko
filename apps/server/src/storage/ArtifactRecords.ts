import {
  ARTIFACT_LIMITS,
  type ArtifactDbQueryOptions,
  type ArtifactEventPayload,
  type ArtifactRecordItem,
} from "@kiko/protocol/artifacts";
import { bytesToHex } from "../lib/crypto.js";
import { ensureArtifactTablesOnce } from "./artifact-schema.js";

const VALID_COLLECTION_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const utf8 = new TextEncoder();

export interface ArtifactRecordQueryOptions extends ArtifactDbQueryOptions {
  /** When explicitly false, skip collection COUNT(*) lookups and derive `total` from returned items. */
  readonly includeTotal?: boolean;
}

/**
 * Per-SqlStorage exact record counts keyed by `${artifactId}\0${collection}`.
 * Seeded lazily with a single COUNT(*) when a collection is first touched, then maintained
 * in O(1) on every insert/delete so paginated reads never scan the collection again.
 */
const collectionCountsBySql = new WeakMap<SqlStorage, Map<string, number>>();

function collectionCountsFor(sql: SqlStorage): Map<string, number> {
  let counts = collectionCountsBySql.get(sql);
  if (!counts) {
    counts = new Map();
    collectionCountsBySql.set(sql, counts);
  }
  return counts;
}

function collectionCountKey(artifactId: string, collection: string): string {
  return `${artifactId}\0${collection}`;
}

function queryCollectionCount(sql: SqlStorage, artifactId: string, collection: string): number {
  const row = sql
    .exec<{ total: number }>(
      `SELECT COUNT(*) AS total
       FROM tock_artifact_records
       WHERE artifact_id = ? AND collection = ?`,
      artifactId,
      collection,
    )
    .toArray()[0];
  return Number(row?.total ?? 0);
}

function cachedCollectionTotal(sql: SqlStorage, artifactId: string, collection: string): number {
  const counts = collectionCountsFor(sql);
  const key = collectionCountKey(artifactId, collection);
  const cached = counts.get(key);
  if (cached !== undefined) return cached;
  const total = queryCollectionCount(sql, artifactId, collection);
  counts.set(key, total);
  return total;
}

function recordCollectionCountInserted(sql: SqlStorage, artifactId: string, collection: string): void {
  const counts = collectionCountsFor(sql);
  const key = collectionCountKey(artifactId, collection);
  const cached = counts.get(key);
  counts.set(key, cached === undefined ? queryCollectionCount(sql, artifactId, collection) : cached + 1);
}

function recordCollectionCountDeleted(sql: SqlStorage, artifactId: string, collection: string): void {
  const counts = collectionCountsFor(sql);
  const key = collectionCountKey(artifactId, collection);
  const cached = counts.get(key);
  counts.set(key, cached === undefined ? queryCollectionCount(sql, artifactId, collection) : Math.max(0, cached - 1));
}

type RawRecordRow = {
  readonly artifact_id: string;
  readonly collection: string;
  readonly id: string;
  readonly data_json: string;
  readonly sort_key: string | null;
  readonly receipt_id?: string | null;
  readonly version: number;
  readonly created_at: number;
  readonly updated_at: number;
};

export interface ArtifactDbQueryResult {
  readonly items: readonly ArtifactRecordItem[];
  readonly total: number;
  readonly hasMore: boolean;
}

export type ArtifactDbPutResult =
  | { readonly ok: true; readonly record: ArtifactRecordItem; readonly eventSeq: number }
  | { readonly ok: false; readonly error: "invalid_collection" | "invalid_id" | "record_too_large" }
  | {
      readonly ok: false;
      readonly error: "conflict";
      readonly conflict: true;
      readonly currentVersion: number;
      readonly currentRecord: ArtifactRecordItem;
    };

export type ArtifactDbPatchResult =
  | { readonly ok: true; readonly record: ArtifactRecordItem; readonly eventSeq: number }
  | {
      readonly ok: false;
      readonly error: "invalid_collection" | "invalid_id" | "not_found" | "not_an_object" | "record_too_large";
    }
  | {
      readonly ok: false;
      readonly error: "conflict";
      readonly conflict: true;
      readonly currentVersion: number;
      readonly currentRecord: ArtifactRecordItem;
    };

export interface ArtifactDbDeleteResult {
  readonly ok: boolean;
  readonly deleted: boolean;
  readonly eventSeq?: number;
}

export interface ArtifactCollectionSummary {
  readonly collection: string;
  readonly count: number;
  readonly updatedAt: number;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function mapRow(row: RawRecordRow): ArtifactRecordItem {
  return {
    id: String(row.id),
    collection: String(row.collection),
    data: parseJson(String(row.data_json)),
    sortKey: row.sort_key === null || row.sort_key === undefined ? null : String(row.sort_key),
    version: Number(row.version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function randomRecordId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `rec_${bytesToHex(bytes)}`;
}

export function randomReceiptId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `rcpt_${bytesToHex(bytes)}`;
}

/** Strips any private receipt ID fields from a record before returning it in public list responses. */
function stripReceiptFromRecord(record: ArtifactRecordItem): ArtifactRecordItem {
  const { receiptId: _ignored, ...rest } = record;
  return rest;
}

function readPath(value: unknown, path: string): unknown {
  if (!path.includes(".")) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)[path]
      : undefined;
  }
  let cur: unknown = value;
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function matchesFilter(data: unknown, filter: Readonly<Record<string, unknown>>): boolean {
  for (const [key, expected] of Object.entries(filter)) {
    const actual = readPath(data, key);
    if (actual !== expected) return false;
  }
  return true;
}

function isValidCollection(collection: string): boolean {
  return VALID_COLLECTION_RE.test(collection);
}

function isValidId(id: string): boolean {
  return id.length > 0 && id.length <= 128;
}

export function appendArtifactDbEvent(
  sql: SqlStorage,
  artifactId: string,
  payload: ArtifactEventPayload,
  now: number,
): number {
  const row = sql
    .exec<{ max_seq: number | null }>(`SELECT MAX(seq) AS max_seq FROM tock_artifact_events WHERE artifact_id = ?`, artifactId)
    .toArray()[0];
  const nextSeq = Number(row?.max_seq ?? 0) + 1;
  sql.exec(
    `INSERT INTO tock_artifact_events (artifact_id, seq, kind, payload_json, cause_id, created_at)
     VALUES (?, ?, 'db', ?, NULL, ?)`,
    artifactId,
    nextSeq,
    JSON.stringify(payload),
    now,
  );
  const cutoff = nextSeq - ARTIFACT_LIMITS.maxEventWindow;
  if (cutoff > 0) {
    sql.exec(`DELETE FROM tock_artifact_events WHERE artifact_id = ? AND seq <= ?`, artifactId, cutoff);
  }
  return nextSeq;
}

function runRecordQuery(
  sql: SqlStorage,
  artifactId: string,
  collection: string,
  columnsSql: string,
  mapItem: (row: RawRecordRow) => ArtifactRecordItem,
  opts?: ArtifactRecordQueryOptions,
): ArtifactDbQueryResult {
  const direction = opts?.order === "asc" ? "ASC" : "DESC";
  const prefix = opts?.prefix?.trim() ?? "";
  const filter = opts?.filter;
  const hasFilter = filter !== undefined && Object.keys(filter).length > 0;
  const includeTotal = opts?.includeTotal !== false;
  const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
  const limit = Math.max(1, Math.min(ARTIFACT_LIMITS.maxRecordsPerQuery, Math.floor(opts?.limit ?? 100)));
  const prefixClause = prefix
    ? ` AND (substr(COALESCE(sort_key, ''), 1, length(?)) = ? OR substr(id, 1, length(?)) = ?)`
    : "";
  const params: Array<string | number> = [artifactId, collection];
  if (prefix) params.push(prefix, prefix, prefix, prefix);
  const orderBy = `ORDER BY sort_key ${direction}, updated_at ${direction}, id ${direction}`;

  if (!hasFilter) {
    const rows = sql
      .exec<RawRecordRow>(
        `SELECT ${columnsSql}
         FROM tock_artifact_records
         WHERE artifact_id = ? AND collection = ?${prefixClause}
         ${orderBy}
         LIMIT ? OFFSET ?`,
        ...params,
        limit + 1,
        offset,
      )
      .toArray();
    const items = rows.slice(0, limit).map(mapItem);
    const hasMore = rows.length > limit;
    let total: number;
    if (!includeTotal) {
      total = items.length;
    } else if (!prefix) {
      total = cachedCollectionTotal(sql, artifactId, collection);
    } else {
      const countRow = sql
        .exec<{ total: number }>(
          `SELECT COUNT(*) AS total
           FROM tock_artifact_records
           WHERE artifact_id = ? AND collection = ?${prefixClause}`,
          ...params,
        )
        .toArray()[0];
      total = Number(countRow?.total ?? 0);
    }
    return { items, total, hasMore };
  }

  const matched: ArtifactRecordItem[] = [];
  let matchedCount = 0;
  let hasMore = false;
  const cursor = sql.exec<RawRecordRow>(
    `SELECT ${columnsSql}
     FROM tock_artifact_records
     WHERE artifact_id = ? AND collection = ?${prefixClause}
     ${orderBy}`,
    ...params,
  );
  for (const row of cursor) {
    if (!matchesFilter(parseJson(String(row.data_json)), filter)) continue;
    matchedCount += 1;
    if (matchedCount <= offset) continue;
    if (matched.length < limit) {
      matched.push(mapItem(row));
    } else {
      hasMore = true;
      if (!includeTotal) break;
    }
  }
  return { items: matched, total: includeTotal ? matchedCount : matched.length, hasMore };
}

export function queryArtifactRecords(
  sql: SqlStorage,
  artifactId: string,
  collection: string,
  opts?: ArtifactRecordQueryOptions,
): ArtifactDbQueryResult {
  ensureArtifactTablesOnce(sql);
  if (!isValidCollection(collection)) return { items: [], total: 0, hasMore: false };
  return runRecordQuery(
    sql,
    artifactId,
    collection,
    `artifact_id, collection, id, data_json, sort_key, version, created_at, updated_at`,
    mapRow,
    opts,
  );
}

export function getArtifactRecord(
  sql: SqlStorage,
  artifactId: string,
  collection: string,
  id: string,
): ArtifactRecordItem | null {
  ensureArtifactTablesOnce(sql);
  if (!isValidCollection(collection) || !isValidId(id)) return null;
  const row = sql
    .exec<RawRecordRow>(
      `SELECT artifact_id, collection, id, data_json, sort_key, version, created_at, updated_at
       FROM tock_artifact_records
       WHERE artifact_id = ? AND collection = ? AND id = ?`,
      artifactId,
      collection,
      id,
    )
    .toArray()[0];
  return row ? mapRow(row) : null;
}

export function putArtifactRecord(
  sql: SqlStorage,
  artifactId: string,
  collection: string,
  input: {
    readonly id?: string;
    readonly data: unknown;
    readonly sortKey?: string;
    readonly expectedVersion?: number;
  },
  now = Date.now(),
): ArtifactDbPutResult {
  ensureArtifactTablesOnce(sql);
  if (!isValidCollection(collection)) return { ok: false, error: "invalid_collection" };
  const id = input.id?.trim() || randomRecordId();
  if (!isValidId(id)) return { ok: false, error: "invalid_id" };
  const serialized = JSON.stringify(input.data === undefined ? null : input.data);
  if (utf8.encode(serialized).byteLength > ARTIFACT_LIMITS.maxRecordValueBytes) {
    return { ok: false, error: "record_too_large" };
  }
  const existing = getArtifactRecord(sql, artifactId, collection, id);
  if (input.expectedVersion !== undefined) {
    const currentVersion = existing?.version ?? 0;
    if (currentVersion !== input.expectedVersion) {
      return existing
        ? { ok: false, error: "conflict", conflict: true, currentVersion, currentRecord: existing }
        : {
            ok: false,
            error: "conflict",
            conflict: true,
            currentVersion: 0,
            currentRecord: { id, collection, data: null, sortKey: "", version: 0, createdAt: 0, updatedAt: 0 },
          };
    }
  }
  const nextVersion = (existing?.version ?? 0) + 1;
  const sortKey = input.sortKey !== undefined ? input.sortKey : (existing?.sortKey ?? "");
  const createdAt = existing?.createdAt ?? now;
  sql.exec(
    `INSERT INTO tock_artifact_records (artifact_id, collection, id, data_json, sort_key, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(artifact_id, collection, id) DO UPDATE SET
       data_json = excluded.data_json,
       sort_key = excluded.sort_key,
       version = excluded.version,
       updated_at = excluded.updated_at`,
    artifactId,
    collection,
    id,
    serialized,
    sortKey,
    nextVersion,
    createdAt,
    now,
  );
  const record: ArtifactRecordItem = {
    id,
    collection,
    data: parseJson(serialized),
    sortKey,
    version: nextVersion,
    createdAt,
    updatedAt: now,
  };
  if (!existing) recordCollectionCountInserted(sql, artifactId, collection);
  const eventSeq = appendArtifactDbEvent(sql, artifactId, { kind: "db", collection, op: "put", id, record }, now);
  return { ok: true, record, eventSeq };
}

export function patchArtifactRecord(
  sql: SqlStorage,
  artifactId: string,
  collection: string,
  id: string,
  input: {
    readonly patch: Readonly<Record<string, unknown>>;
    readonly sortKey?: string;
    readonly expectedVersion?: number;
  },
  now = Date.now(),
): ArtifactDbPatchResult {
  ensureArtifactTablesOnce(sql);
  if (!isValidCollection(collection)) return { ok: false, error: "invalid_collection" };
  if (!isValidId(id)) return { ok: false, error: "invalid_id" };
  const existing = getArtifactRecord(sql, artifactId, collection, id);
  if (!existing) return { ok: false, error: "not_found" };
  if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
    return { ok: false, error: "conflict", conflict: true, currentVersion: existing.version, currentRecord: existing };
  }
  if (existing.data === null || typeof existing.data !== "object" || Array.isArray(existing.data)) {
    return { ok: false, error: "not_an_object" };
  }
  const merged = { ...(existing.data as Record<string, unknown>), ...input.patch };
  const serialized = JSON.stringify(merged);
  if (utf8.encode(serialized).byteLength > ARTIFACT_LIMITS.maxRecordValueBytes) {
    return { ok: false, error: "record_too_large" };
  }
  const nextVersion = existing.version + 1;
  const sortKey = input.sortKey !== undefined ? input.sortKey : (existing.sortKey ?? "");
  sql.exec(
    `UPDATE tock_artifact_records SET data_json = ?, sort_key = ?, version = ?, updated_at = ?
     WHERE artifact_id = ? AND collection = ? AND id = ?`,
    serialized,
    sortKey,
    nextVersion,
    now,
    artifactId,
    collection,
    id,
  );
  const record: ArtifactRecordItem = {
    id,
    collection,
    data: parseJson(serialized),
    sortKey,
    version: nextVersion,
    createdAt: existing.createdAt,
    updatedAt: now,
  };
  const eventSeq = appendArtifactDbEvent(sql, artifactId, { kind: "db", collection, op: "patch", id, record }, now);
  return { ok: true, record, eventSeq };
}

export function deleteArtifactRecord(
  sql: SqlStorage,
  artifactId: string,
  collection: string,
  id: string,
  now = Date.now(),
): ArtifactDbDeleteResult {
  ensureArtifactTablesOnce(sql);
  if (!isValidCollection(collection) || !isValidId(id)) return { ok: false, deleted: false };
  const existing = getArtifactRecord(sql, artifactId, collection, id);
  if (!existing) return { ok: true, deleted: false };
  sql.exec(
    `DELETE FROM tock_artifact_records WHERE artifact_id = ? AND collection = ? AND id = ?`,
    artifactId,
    collection,
    id,
  );
  recordCollectionCountDeleted(sql, artifactId, collection);
  const eventSeq = appendArtifactDbEvent(sql, artifactId, { kind: "db", collection, op: "delete", id }, now);
  return { ok: true, deleted: true, eventSeq };
}

export function listArtifactCollections(sql: SqlStorage, artifactId: string): readonly ArtifactCollectionSummary[] {
  ensureArtifactTablesOnce(sql);
  return sql
    .exec<{ collection: string; cnt: number; updated_at: number }>(
      `SELECT collection, COUNT(*) AS cnt, MAX(updated_at) AS updated_at
       FROM tock_artifact_records
       WHERE artifact_id = ?
       GROUP BY collection
       ORDER BY collection ASC`,
      artifactId,
    )
    .toArray()
    .map((r) => ({
      collection: String(r.collection),
      count: Number(r.cnt),
      updatedAt: Number(r.updated_at),
    }));
}

export type PublicSubmitRecordResult =
  | { readonly ok: true; readonly record: ArtifactRecordItem; readonly receiptId: string; readonly eventSeq: number }
  | { readonly ok: false; readonly error: "invalid_collection" | "invalid_id" | "record_too_large" | "create_only" };

/** Create-only insert for public `submit` links: mints an unguessable `rcpt_...` receipt ID and refuses overwrites. */
export function publicCreateArtifactRecord(
  sql: SqlStorage,
  artifactId: string,
  collection: string,
  input: {
    readonly id?: string;
    readonly data: unknown;
    readonly sortKey?: string;
  },
  now = Date.now(),
): PublicSubmitRecordResult {
  ensureArtifactTablesOnce(sql);
  if (!isValidCollection(collection)) return { ok: false, error: "invalid_collection" };
  const requestedId = input.id?.trim();
  if (requestedId) {
    if (!isValidId(requestedId)) return { ok: false, error: "invalid_id" };
    const existing = getArtifactRecord(sql, artifactId, collection, requestedId);
    if (existing) return { ok: false, error: "create_only" };
  }
  const id = requestedId || randomRecordId();
  const receiptId = randomReceiptId();
  const serialized = JSON.stringify(input.data === undefined ? null : input.data);
  if (utf8.encode(serialized).byteLength > ARTIFACT_LIMITS.maxRecordValueBytes) {
    return { ok: false, error: "record_too_large" };
  }
  const sortKey = input.sortKey !== undefined ? input.sortKey : "";
  sql.exec(
    `INSERT INTO tock_artifact_records (artifact_id, collection, id, data_json, sort_key, receipt_id, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    artifactId,
    collection,
    id,
    serialized,
    sortKey,
    receiptId,
    now,
    now,
  );
  recordCollectionCountInserted(sql, artifactId, collection);
  const baseRecord: ArtifactRecordItem = {
    id,
    collection,
    data: parseJson(serialized),
    sortKey,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  const eventSeq = appendArtifactDbEvent(sql, artifactId, { kind: "db", collection, op: "put", id, record: baseRecord }, now);
  return { ok: true, receiptId, record: { ...baseRecord, receiptId }, eventSeq };
}

/** Public list for allowed `readCollections`: strips other visitors' receipt IDs. */
export function publicListArtifactRecords(
  sql: SqlStorage,
  artifactId: string,
  collection: string,
  opts?: ArtifactRecordQueryOptions,
  viewerReceiptId?: string | null,
): ArtifactDbQueryResult {
  ensureArtifactTablesOnce(sql);
  if (!isValidCollection(collection)) return { items: [], total: 0, hasMore: false };
  const ownReceipt = viewerReceiptId?.trim() || "";
  return runRecordQuery(
    sql,
    artifactId,
    collection,
    `artifact_id, collection, id, data_json, sort_key, receipt_id, version, created_at, updated_at`,
    (row) => {
      const base = stripReceiptFromRecord(mapRow(row));
      const rowReceipt = row.receipt_id ? String(row.receipt_id) : "";
      return ownReceipt && rowReceipt === ownReceipt ? { ...base, receiptId: rowReceipt } : base;
    },
    opts,
  );
}

/** Looks up a visitor's own submission by its unguessable `rcpt_...` receipt ID. */
export function publicGetArtifactRecordByReceipt(
  sql: SqlStorage,
  artifactId: string,
  collection: string,
  receiptId: string,
): ArtifactRecordItem | null {
  ensureArtifactTablesOnce(sql);
  if (!isValidCollection(collection) || !receiptId.startsWith("rcpt_") || receiptId.length > 128) return null;
  const row = sql
    .exec<RawRecordRow>(
      `SELECT artifact_id, collection, id, data_json, sort_key, receipt_id, version, created_at, updated_at
       FROM tock_artifact_records
       WHERE artifact_id = ? AND collection = ? AND receipt_id = ?`,
      artifactId,
      collection,
      receiptId,
    )
    .toArray()[0];
  return row ? { ...mapRow(row), receiptId: String(row.receipt_id) } : null;
}
