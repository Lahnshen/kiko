import * as Schema from "effect/Schema";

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

export function corruptionError(reason: string): PackedBlobError {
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

export interface PackedFrame {
  readonly schemaVersion: number;
  readonly flags: number;
  readonly uncompressedLength: number;
  readonly crc32: number;
  readonly payload: Uint8Array;
}

export function parsePackedFrame(frame: Uint8Array): PackedFrame {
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

export type PackedBlobRow = {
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

export function normalizeBytes(bytes: Uint8Array | ArrayBuffer): Uint8Array {
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new PackedBlobError({ code: "storage", message: "packed_blob_invalid_bytes" });
}

export function splitStripes(frame: Uint8Array): [ArrayBuffer, ArrayBuffer | null, ArrayBuffer | null, ArrayBuffer | null] {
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

export function joinStripes(row: PackedBlobRow): Uint8Array {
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
