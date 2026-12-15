import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DoStorage } from "../platform/DoStorage.js";

/**
 * Packed multi-row state stored in one SQLite row.
 *
 * Cloudflare Durable Object SQLite caps a single BLOB/TEXT value at 2 MiB
 * (`SQLITE_MAX_LENGTH`). We therefore stripe the framed payload across four
 * BLOB columns of 1_992_294 bytes each (~7.6 MiB of framed data, or ~7.6 MiB
 * raw minus the 16-byte header). The table is `WITHOUT ROWID, STRICT` with no
 * secondary indexes so an upsert is exactly one billed row write.
 */

export const PACKED_MAGIC = 0x544f434b; // "TOCK" (big-endian u32)
export const PACKED_SCHEMA_VERSION = 1;
export const PACKED_FLAG_DEFLATE_RAW = 1 << 0;
export const STRIPE_LIMIT_BYTES = 1_992_294;
export const STRIPE_COUNT = 4;
export const PACKED_HEADER_BYTES = 16;
export const MAX_PACKED_FRAMED_BYTES = STRIPE_LIMIT_BYTES * STRIPE_COUNT;
export const MAX_PACKED_RAW_BYTES = MAX_PACKED_FRAMED_BYTES - PACKED_HEADER_BYTES;
export const PACKED_COMPRESSION_THRESHOLD_BYTES = 2048;
/** Defensive cap on decompressed payloads (covers 25-40 MiB JSON comfortably). */
export const MAX_PACKED_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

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

export type PackedBlobErrorCode =
  | "bad_magic"
  | "unsupported_version"
  | "corrupt"
  | "too_large"
  | "invalid_json"
  | "storage";

const PackedBlobErrorCodeSchema = Schema.Literals([
  "bad_magic",
  "unsupported_version",
  "corrupt",
  "too_large",
  "invalid_json",
  "storage",
]);

export class PackedBlobError extends Schema.TaggedError<
  PackedBlobError,
  { readonly brand: unique symbol }
>()("PackedBlobError", {
  code: PackedBlobErrorCodeSchema,
  message: Schema.String,
}) {}

function badMagicError(found: number): PackedBlobError {
  return new PackedBlobError({
    code: "bad_magic",
    message: `packed_blob_bad_magic:0x${(found >>> 0).toString(16).padStart(8, "0")}`,
  });
}

function unsupportedVersionError(found: number): PackedBlobError {
  return new PackedBlobError({
    code: "unsupported_version",
    message: `packed_blob_unsupported_version:${found}`,
  });
}

function corruptionError(reason: string): PackedBlobError {
  return new PackedBlobError({
    code: "corrupt",
    message: `packed_blob_corrupt:${reason}`,
  });
}

function tooLargeError(found: number, limit: number): PackedBlobError {
  return new PackedBlobError({
    code: "too_large",
    message: `packed_blob_too_large:${found}>${limit}`,
  });
}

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

// ---------------------------------------------------------------------------
// CRC32 (IEEE 802.3, reflected polynomial 0xEDB88320)
// ---------------------------------------------------------------------------

let crcTable: Uint32Array | undefined;

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable;
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  crcTable = table;
  return table;
}

export function crc32(bytes: Uint8Array): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = table[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------
// Binary framing + compression
// ---------------------------------------------------------------------------

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function concatBytes(parts: readonly Uint8Array[], totalLength: number): Uint8Array {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

async function pipeTransform(
  input: Uint8Array,
  transform: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const writer = transform.writable.getWriter();
  const read = new Response(transform.readable).arrayBuffer();
  try {
    await writer.write(toArrayBuffer(input));
    await writer.close();
  } catch (cause) {
    void read.catch(() => undefined);
    throw cause;
  }
  return new Uint8Array(await read);
}

function supportsCompressionStreams(): boolean {
  return typeof CompressionStream !== "undefined" && typeof DecompressionStream !== "undefined";
}

async function deflateRaw(input: Uint8Array): Promise<Uint8Array> {
  return pipeTransform(input, new CompressionStream("deflate-raw"));
}

async function inflateRaw(input: Uint8Array): Promise<Uint8Array> {
  return pipeTransform(input, new DecompressionStream("deflate-raw"));
}

interface PackedFrame {
  readonly schemaVersion: number;
  readonly flags: number;
  readonly uncompressedLength: number;
  readonly crc32: number;
  readonly payload: Uint8Array;
}

function parsePackedFrame(frame: Uint8Array): PackedFrame {
  if (frame.byteLength < PACKED_HEADER_BYTES) {
    throw corruptionError(`truncated_header:${frame.byteLength}`);
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const magic = view.getUint32(0, false);
  if (magic !== PACKED_MAGIC) throw badMagicError(magic);
  const schemaVersion = view.getUint16(4, false);
  if (schemaVersion !== PACKED_SCHEMA_VERSION) {
    throw unsupportedVersionError(schemaVersion);
  }
  const flags = view.getUint16(6, false);
  if ((flags & ~PACKED_FLAG_DEFLATE_RAW) !== 0) {
    throw corruptionError(`unknown_flags:${flags}`);
  }
  const uncompressedLength = view.getUint32(8, false);
  if (uncompressedLength > MAX_PACKED_UNCOMPRESSED_BYTES) {
    throw corruptionError(`uncompressed_too_large:${uncompressedLength}`);
  }
  const checksum = view.getUint32(12, false);
  const payload = frame.subarray(PACKED_HEADER_BYTES);
  return { schemaVersion, flags, uncompressedLength, crc32: checksum, payload };
}

/** Encodes raw bytes into the TOCK framed, optionally deflate-raw compressed representation. */
export async function encodePackedFrame(raw: Uint8Array): Promise<Uint8Array> {
  if (raw.byteLength > MAX_PACKED_RAW_BYTES) {
    throw tooLargeError(raw.byteLength, MAX_PACKED_RAW_BYTES);
  }
  let flags = 0;
  let payload = raw;
  if (
    raw.byteLength >= PACKED_COMPRESSION_THRESHOLD_BYTES &&
    supportsCompressionStreams()
  ) {
    const compressed = await deflateRaw(raw);
    if (compressed.byteLength < raw.byteLength) {
      flags = PACKED_FLAG_DEFLATE_RAW;
      payload = compressed;
    }
  }
  if (PACKED_HEADER_BYTES + payload.byteLength > MAX_PACKED_FRAMED_BYTES) {
    throw tooLargeError(PACKED_HEADER_BYTES + payload.byteLength, MAX_PACKED_FRAMED_BYTES);
  }
  const out = new Uint8Array(PACKED_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, PACKED_MAGIC, false);
  view.setUint16(4, PACKED_SCHEMA_VERSION, false);
  view.setUint16(6, flags, false);
  view.setUint32(8, raw.byteLength, false);
  view.setUint32(12, crc32(raw), false);
  out.set(payload, PACKED_HEADER_BYTES);
  return out;
}

/** Decodes and verifies a TOCK framed payload, failing closed on corruption. */
export async function decodePackedFrame(frame: Uint8Array): Promise<Uint8Array> {
  const parsed = parsePackedFrame(frame);
  let decoded: Uint8Array;
  if ((parsed.flags & PACKED_FLAG_DEFLATE_RAW) !== 0) {
    if (!supportsCompressionStreams()) {
      throw corruptionError("decompression_unavailable");
    }
    try {
      decoded = await inflateRaw(parsed.payload);
    } catch {
      throw corruptionError("inflate_failed");
    }
  } else {
    decoded = parsed.payload.slice();
  }
  if (decoded.byteLength !== parsed.uncompressedLength) {
    throw corruptionError(
      `length_mismatch:${decoded.byteLength}!=${parsed.uncompressedLength}`,
    );
  }
  const actual = crc32(decoded);
  if (actual !== parsed.crc32) {
    throw corruptionError(
      `crc_mismatch:0x${actual.toString(16)}!=0x${parsed.crc32.toString(16)}`,
    );
  }
  return decoded;
}

// ---------------------------------------------------------------------------
// Row helpers
// ---------------------------------------------------------------------------

type PackedBlobRow = {
  ver: number;
  flags: number;
  crc32: number;
  total_len: number;
  updated_at: number;
  b0: ArrayBuffer | null;
  b1: ArrayBuffer | null;
  b2: ArrayBuffer | null;
  b3: ArrayBuffer | null;
};

function blobToBytes(value: unknown): Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw corruptionError("invalid_stripe_type");
}

function normalizeBytes(bytes: Uint8Array | ArrayBuffer): Uint8Array {
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new PackedBlobError({ code: "storage", message: "packed_blob_invalid_bytes" });
}

function splitStripes(frame: Uint8Array): [ArrayBuffer, ArrayBuffer | null, ArrayBuffer | null, ArrayBuffer | null] {
  if (frame.byteLength > MAX_PACKED_FRAMED_BYTES) {
    throw tooLargeError(frame.byteLength, MAX_PACKED_FRAMED_BYTES);
  }
  const stripes: Array<ArrayBuffer | null> = [];
  for (let i = 0; i < STRIPE_COUNT; i += 1) {
    const start = i * STRIPE_LIMIT_BYTES;
    if (start >= frame.byteLength) {
      stripes.push(null);
      continue;
    }
    const end = Math.min(frame.byteLength, start + STRIPE_LIMIT_BYTES);
    stripes.push(toArrayBuffer(frame.subarray(start, end)));
  }
  const [b0, b1, b2, b3] = stripes;
  if (!b0) throw new PackedBlobError({ code: "storage", message: "packed_blob_empty_frame" });
  return [b0, b1 ?? null, b2 ?? null, b3 ?? null];
}

function joinStripes(row: PackedBlobRow): Uint8Array {
  const totalLength = Number(row.total_len);
  if (!Number.isInteger(totalLength) || totalLength < PACKED_HEADER_BYTES || totalLength > MAX_PACKED_FRAMED_BYTES) {
    throw corruptionError(`invalid_total_len:${String(row.total_len)}`);
  }
  const rawStripes = [row.b0, row.b1, row.b2, row.b3];
  const parts: Uint8Array[] = [];
  let seenMissing = false;
  let sum = 0;
  for (let i = 0; i < rawStripes.length; i += 1) {
    const bytes = blobToBytes(rawStripes[i]);
    if (bytes === null) {
      if (i === 0) throw corruptionError("missing_b0");
      seenMissing = true;
      continue;
    }
    if (seenMissing) throw corruptionError("stripe_gap");
    if (bytes.byteLength > STRIPE_LIMIT_BYTES) {
      throw corruptionError(`stripe_overflow:${i}:${bytes.byteLength}`);
    }
    if (bytes.byteLength === 0) throw corruptionError(`empty_stripe:${i}`);
    parts.push(bytes);
    sum += bytes.byteLength;
  }
  if (sum !== totalLength) {
    throw corruptionError(`stripe_length_mismatch:${sum}!=${totalLength}`);
  }
  return concatBytes(parts, totalLength);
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
