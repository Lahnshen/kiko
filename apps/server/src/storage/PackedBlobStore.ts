import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DoStorage } from "../platform/DoStorage.js";
import {
  PACKED_FLAG_DEFLATE_RAW,
  PackedBlobError,
  corruptionError,
  decodePackedFrame,
  encodePackedFrame,
  joinStripes,
  normalizeBytes,
  parsePackedFrame,
  splitStripes,
  type PackedBlobRow,
} from "./packed-blob-codec.js";

export {
  MAX_PACKED_FRAMED_BYTES,
  MAX_PACKED_RAW_BYTES,
  MAX_PACKED_UNCOMPRESSED_BYTES,
  PACKED_COMPRESSION_THRESHOLD_BYTES,
  PACKED_FLAG_DEFLATE_RAW,
  PACKED_HEADER_BYTES,
  PACKED_MAGIC,
  PACKED_SCHEMA_VERSION,
  STRIPE_COUNT,
  STRIPE_LIMIT_BYTES,
  PackedBlobError,
  crc32,
  decodePackedFrame,
  encodePackedFrame,
} from "./packed-blob-codec.js";
export type { PackedBlobErrorCode } from "./packed-blob-codec.js";

export const PACKED_BLOBS_TABLE_SQL = `CREATE TABLE IF NOT EXISTS tock_packed_blobs (
  ns TEXT NOT NULL,
  k TEXT NOT NULL,
  ver INTEGER NOT NULL,
  flags INTEGER NOT NULL,
  crc32 INTEGER NOT NULL,
  total_len INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  b0 BLOB NOT NULL,
  b1 BLOB,
  b2 BLOB,
  b3 BLOB,
  PRIMARY KEY (ns, k)
) WITHOUT ROWID, STRICT`;

export interface PackedBlobPutOptions {
  readonly expectedVersion?: number;
  readonly now?: number;
}

export type PackedBlobPutResult =
  | { readonly ok: true; readonly version: number }
  | { readonly ok: false; readonly conflict: true; readonly currentVersion: number };

export interface PackedBlobEntry {
  readonly bytes: Uint8Array;
  readonly version: number;
  readonly flags: number;
  readonly crc32: number;
  readonly updatedAt: number;
  /** Bytes of framed payload stored across stripes (excluding SQLite row overhead). */
  readonly storedBytes: number;
  readonly uncompressedBytes: number;
  readonly compressed: boolean;
}

export interface PackedBlobJsonEntry<T = unknown> {
  readonly value: T;
  readonly version: number;
  readonly updatedAt: number;
}

/** Lazy idempotent table ensure: 0 DDL on a warm handle or an already-migrated cold DB. */
const ensuredPackedBlobStorage = new WeakSet<SqlStorage>();

export function ensurePackedBlobsTable(sql: SqlStorage): void {
  if (ensuredPackedBlobStorage.has(sql)) return;
  try {
    sql.exec("SELECT 1 FROM tock_packed_blobs LIMIT 1");
    ensuredPackedBlobStorage.add(sql);
    return;
  } catch {
    // Table not present yet; fall through to idempotent DDL.
  }
  sql.exec(PACKED_BLOBS_TABLE_SQL);
  ensuredPackedBlobStorage.add(sql);
}


function validateExpectedVersion(expectedVersion: number | undefined): number | undefined {
  if (expectedVersion === undefined) return undefined;
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
    throw new PackedBlobError({ code: "storage", message: `packed_blob_invalid_expected_version:${expectedVersion}` });
  }
  return expectedVersion;
}

function readCurrentVersion(sql: SqlStorage, ns: string, k: string): number {
  const row = sql
    .exec<{ ver: number }>("SELECT ver FROM tock_packed_blobs WHERE ns = ? AND k = ?", ns, k)
    .toArray()[0];
  return row ? Number(row.ver) : 0;
}

// ---------------------------------------------------------------------------
// Pure SqlStorage helpers
// ---------------------------------------------------------------------------

export async function putPackedBlob(
  sql: SqlStorage,
  ns: string,
  k: string,
  value: Uint8Array | ArrayBuffer,
  opts: PackedBlobPutOptions = {},
): Promise<PackedBlobPutResult> {
  ensurePackedBlobsTable(sql);
  const expectedVersion = validateExpectedVersion(opts.expectedVersion);
  const raw = normalizeBytes(value);
  const frame = await encodePackedFrame(raw);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const flags = view.getUint16(6, false);
  const checksum = view.getUint32(12, false);
  const totalLength = frame.byteLength;
  const [b0, b1, b2, b3] = splitStripes(frame);
  const updatedAt = opts.now ?? Date.now();

  if (expectedVersion === undefined) {
    const rows = sql
      .exec<{ ver: number }>(
        `INSERT INTO tock_packed_blobs
           (ns, k, ver, flags, crc32, total_len, updated_at, b0, b1, b2, b3)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ns, k) DO UPDATE SET
           ver = tock_packed_blobs.ver + 1,
           flags = excluded.flags,
           crc32 = excluded.crc32,
           total_len = excluded.total_len,
           updated_at = excluded.updated_at,
           b0 = excluded.b0,
           b1 = excluded.b1,
           b2 = excluded.b2,
           b3 = excluded.b3
         RETURNING ver`,
        ns,
        k,
        flags,
        checksum,
        totalLength,
        updatedAt,
        b0,
        b1,
        b2,
        b3,
      )
      .toArray();
    return { ok: true, version: Number(rows[0]?.ver ?? 1) };
  }

  if (expectedVersion === 0) {
    const rows = sql
      .exec<{ ver: number }>(
        `INSERT INTO tock_packed_blobs
           (ns, k, ver, flags, crc32, total_len, updated_at, b0, b1, b2, b3)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ns, k) DO NOTHING
         RETURNING ver`,
        ns,
        k,
        flags,
        checksum,
        totalLength,
        updatedAt,
        b0,
        b1,
        b2,
        b3,
      )
      .toArray();
    if (rows.length === 1) return { ok: true, version: 1 };
    return { ok: false, conflict: true, currentVersion: readCurrentVersion(sql, ns, k) };
  }

  const rows = sql
    .exec<{ ver: number }>(
      `UPDATE tock_packed_blobs SET
         ver = ver + 1,
         flags = ?,
         crc32 = ?,
         total_len = ?,
         updated_at = ?,
         b0 = ?,
         b1 = ?,
         b2 = ?,
         b3 = ?
       WHERE ns = ? AND k = ? AND ver = ?
       RETURNING ver`,
      flags,
      checksum,
      totalLength,
      updatedAt,
      b0,
      b1,
      b2,
      b3,
      ns,
      k,
      expectedVersion,
    )
    .toArray();
  if (rows.length === 1) return { ok: true, version: Number(rows[0]?.ver ?? expectedVersion + 1) };
  return { ok: false, conflict: true, currentVersion: readCurrentVersion(sql, ns, k) };
}

function encodeJsonValue(value: unknown): Uint8Array {
  let text: string | undefined;
  try {
    text = JSON.stringify(value);
  } catch (cause) {
    throw new PackedBlobError({
      code: "invalid_json",
      message: `packed_blob_json_stringify_failed:${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }
  if (text === undefined) {
    throw new PackedBlobError({ code: "invalid_json", message: "packed_blob_json_undefined" });
  }
  return new TextEncoder().encode(text);
}

function decodeJsonValue(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw corruptionError("invalid_utf8");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw corruptionError("invalid_json");
  }
}

export function putPackedBlobJson(
  sql: SqlStorage,
  ns: string,
  k: string,
  value: unknown,
  opts: PackedBlobPutOptions = {},
): Promise<PackedBlobPutResult> {
  let bytes: Uint8Array;
  try {
    bytes = encodeJsonValue(value);
  } catch (cause) {
    return Promise.reject(cause);
  }
  return putPackedBlob(sql, ns, k, bytes, opts);
}

export async function getPackedBlob(
  sql: SqlStorage,
  ns: string,
  k: string,
): Promise<PackedBlobEntry | undefined> {
  ensurePackedBlobsTable(sql);
  const row = sql
    .exec<PackedBlobRow>(
      `SELECT ver, flags, crc32, total_len, updated_at, b0, b1, b2, b3
       FROM tock_packed_blobs WHERE ns = ? AND k = ?`,
      ns,
      k,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const frame = joinStripes(row);
  const header = parsePackedFrame(frame);
  if (Number(row.flags) !== header.flags) {
    throw corruptionError(`row_flags_mismatch:${String(row.flags)}!=${header.flags}`);
  }
  if (Number(row.crc32) !== header.crc32) {
    throw corruptionError(
      `row_crc_mismatch:${String(row.crc32)}!=${header.crc32}`,
    );
  }
  const bytes = await decodePackedFrame(frame);
  return {
    bytes,
    version: Number(row.ver),
    flags: header.flags,
    crc32: header.crc32,
    updatedAt: Number(row.updated_at),
    storedBytes: Number(row.total_len),
    uncompressedBytes: bytes.byteLength,
    compressed: (header.flags & PACKED_FLAG_DEFLATE_RAW) !== 0,
  };
}

export async function getPackedBlobJson<T = unknown>(
  sql: SqlStorage,
  ns: string,
  k: string,
): Promise<PackedBlobJsonEntry<T> | undefined> {
  const entry = await getPackedBlob(sql, ns, k);
  if (entry === undefined) return undefined;
  return {
    value: decodeJsonValue(entry.bytes) as T,
    version: entry.version,
    updatedAt: entry.updatedAt,
  };
}

export function deletePackedBlob(sql: SqlStorage, ns: string, k: string): boolean {
  ensurePackedBlobsTable(sql);
  return (
    sql.exec("DELETE FROM tock_packed_blobs WHERE ns = ? AND k = ?", ns, k).rowsWritten > 0
  );
}

function prefixUpperBound(prefix: string): string | undefined {
  const codePoints = Array.from(prefix);
  while (codePoints.length > 0) {
    const last = codePoints.pop()!;
    const codePoint = last.codePointAt(0)!;
    if (codePoint < 0x10ffff) {
      return [...codePoints, String.fromCodePoint(codePoint + 1)].join("");
    }
  }
  return undefined;
}

export function listPackedBlobKeys(
  sql: SqlStorage,
  ns: string,
  prefix = "",
): readonly string[] {
  ensurePackedBlobsTable(sql);
  if (prefix.length === 0) {
    return sql
      .exec<{ k: string }>(
        "SELECT k FROM tock_packed_blobs WHERE ns = ? ORDER BY k ASC",
        ns,
      )
      .toArray()
      .map((row) => String(row.k));
  }
  const upper = prefixUpperBound(prefix);
  const rows = upper
    ? sql
        .exec<{ k: string }>(
          `SELECT k FROM tock_packed_blobs
           WHERE ns = ? AND k >= ? AND k < ?
           ORDER BY k ASC`,
          ns,
          prefix,
          upper,
        )
        .toArray()
    : sql
        .exec<{ k: string }>(
          "SELECT k FROM tock_packed_blobs WHERE ns = ? AND k >= ? ORDER BY k ASC",
          ns,
          prefix,
        )
        .toArray();
  return rows.map((row) => String(row.k));
}

// ---------------------------------------------------------------------------
// Effect v4 service wrapper
// ---------------------------------------------------------------------------

export interface PackedBlobStoreService {
  readonly ensure: () => Effect.Effect<void, PackedBlobError>;
  readonly put: (
    ns: string,
    k: string,
    bytes: Uint8Array | ArrayBuffer,
    opts?: PackedBlobPutOptions,
  ) => Effect.Effect<PackedBlobPutResult, PackedBlobError>;
  readonly putJson: (
    ns: string,
    k: string,
    value: unknown,
    opts?: PackedBlobPutOptions,
  ) => Effect.Effect<PackedBlobPutResult, PackedBlobError>;
  readonly get: (
    ns: string,
    k: string,
  ) => Effect.Effect<PackedBlobEntry | undefined, PackedBlobError>;
  readonly getJson: <T = unknown>(
    ns: string,
    k: string,
  ) => Effect.Effect<PackedBlobJsonEntry<T> | undefined, PackedBlobError>;
  readonly del: (ns: string, k: string) => Effect.Effect<boolean, PackedBlobError>;
  readonly listKeys: (
    ns: string,
    prefix?: string,
  ) => Effect.Effect<readonly string[], PackedBlobError>;
}

export class PackedBlobStore extends Context.Service<PackedBlobStore, PackedBlobStoreService>()(
  "@kiko/server/storage/PackedBlobStore",
) {}

const asPackedBlobError = (cause: unknown): PackedBlobError => {
  if (Schema.is(PackedBlobError)(cause)) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  return new PackedBlobError({ code: "storage", message: `packed_blob_storage_error:${message}` });
};

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;

  const ensure = () =>
    Effect.try({
      try: () => ensurePackedBlobsTable(sql),
      catch: asPackedBlobError,
    });

  const put = (
    ns: string,
    k: string,
    bytes: Uint8Array | ArrayBuffer,
    opts?: PackedBlobPutOptions,
  ) =>
    Effect.tryPromise({
      try: () => putPackedBlob(sql, ns, k, bytes, opts),
      catch: asPackedBlobError,
    });

  const putJson = (
    ns: string,
    k: string,
    value: unknown,
    opts?: PackedBlobPutOptions,
  ) =>
    Effect.tryPromise({
      try: () => putPackedBlobJson(sql, ns, k, value, opts),
      catch: asPackedBlobError,
    });

  const get = (ns: string, k: string) =>
    Effect.tryPromise({
      try: () => getPackedBlob(sql, ns, k),
      catch: asPackedBlobError,
    });

  const getJson = <T = unknown>(ns: string, k: string) =>
    Effect.tryPromise({
      try: () => getPackedBlobJson<T>(sql, ns, k),
      catch: asPackedBlobError,
    });

  const del = (ns: string, k: string) =>
    Effect.try({
      try: () => deletePackedBlob(sql, ns, k),
      catch: asPackedBlobError,
    });

  const listKeys = (ns: string, prefix?: string) =>
    Effect.try({
      try: () => listPackedBlobKeys(sql, ns, prefix),
      catch: asPackedBlobError,
    });

  return PackedBlobStore.of({ ensure, put, putJson, get, getJson, del, listKeys });
});

export const layer = Layer.effect(PackedBlobStore, make);
