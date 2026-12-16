import { deflateRawSync, inflateRawSync } from "node:zlib";
import { sha256Hex } from "../lib/crypto.js";

/** Default size at which byte payloads are offloaded to R2. */
export const CAS_DEFAULT_THRESHOLD_BYTES = 16 * 1024;
/** Default number of leading characters included as a pointer preview. */
export const CAS_DEFAULT_PREVIEW_CHARS = 256;
/** Pointer schema version. */
export const CAS_POINTER_VERSION = "v1";

const CAS_DEFAULT_PREFIX = "cas/";
const CAS_DEFAULT_MAX_CACHE_ENTRIES = 16;
const CAS_DEFAULT_MAX_CACHE_BYTES = 2 * 1024 * 1024;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/** Content-addressed pointer stored in place of an offloaded payload. */
export interface CasPointer {
  readonly $cas: typeof CAS_POINTER_VERSION;
  readonly sha256: string;
  readonly bytes: number;
  readonly key: string;
  readonly preview?: string;
  readonly compressed?: boolean;
}

/** Minimal subset of the R2 bucket API required by the CAS store. */
export interface CasR2Bucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, value: Uint8Array | ArrayBuffer | string, options?: unknown): Promise<unknown>;
  head?(key: string): Promise<{ size: number } | null>;
  delete?(key: string): Promise<void>;
}

export interface CasR2Options {
  readonly prefix?: string;
  readonly thresholdBytes?: number;
  readonly maxCacheEntries?: number;
  readonly maxCacheBytes?: number;
  readonly compress?: boolean;
}

export interface CasOffloadOptions {
  readonly preview?: string;
  readonly previewChars?: number;
  readonly compress?: boolean;
}

export type CasBytesOffloadResult =
  | { readonly offloaded: false; readonly bytes: Uint8Array }
  | { readonly offloaded: true; readonly pointer: CasPointer };

export type CasStringOffloadResult =
  | { readonly offloaded: false; readonly text: string }
  | { readonly offloaded: true; readonly pointer: CasPointer };

export interface CasR2Store {
  readonly offloadBytes: (
    bytes: Uint8Array | ArrayBuffer,
    opts?: CasOffloadOptions,
  ) => Promise<CasBytesOffloadResult>;
  readonly hydrateBytes: (pointer: CasPointer) => Promise<Uint8Array | null>;
  readonly offloadString: (text: string, opts?: CasOffloadOptions) => Promise<CasStringOffloadResult>;
  readonly hydrateString: (value: string | CasPointer) => Promise<string | null>;
  readonly cacheBytes: () => number;
  readonly evictCache: (targetBytes: number) => number;
}

interface CacheEntry {
  readonly bytes: Uint8Array;
  readonly size: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural guard for serialized CAS pointers. */
export function isCasPointer(value: unknown): value is CasPointer {
  if (!isRecord(value)) return false;
  if (value.$cas !== CAS_POINTER_VERSION) return false;
  if (typeof value.sha256 !== "string" || !SHA256_HEX_PATTERN.test(value.sha256)) return false;
  if (typeof value.key !== "string" || value.key.length === 0) return false;
  if (typeof value.bytes !== "number" || !Number.isInteger(value.bytes) || value.bytes < 0) return false;
  if (value.preview !== undefined && typeof value.preview !== "string") return false;
  if (value.compressed !== undefined && typeof value.compressed !== "boolean") return false;
  return true;
}

function normalizeUint8Array(bytes: Uint8Array | ArrayBuffer): Uint8Array {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

function copyBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function previewLength(value: number | undefined): number {
  return nonNegativeInteger(value, CAS_DEFAULT_PREVIEW_CHARS);
}

function deflateIfSmaller(bytes: Uint8Array): Uint8Array | null {
  try {
    const deflated = deflateRawSync(bytes);
    const candidate = copyBytes(deflated);
    return candidate.byteLength < bytes.byteLength ? candidate : null;
  } catch {
    return null;
  }
}

function inflateBytes(bytes: Uint8Array): Uint8Array | null {
  try {
    return copyBytes(inflateRawSync(bytes));
  } catch {
    return null;
  }
}

/**
 * Create an isolated content-addressed R2 blob store.
 *
 * The bounded LRU cache lives on this closure only (never module-global), so each Durable Object / isolate caller
 * owns its memory footprint and can evict it through `cacheBytes` / `evictCache`.
 */
export function createCasR2Store(
  bucket: CasR2Bucket | undefined,
  options: CasR2Options = {},
): CasR2Store {
  const prefix = options.prefix ?? CAS_DEFAULT_PREFIX;
  const thresholdBytes = nonNegativeInteger(options.thresholdBytes, CAS_DEFAULT_THRESHOLD_BYTES);
  const maxCacheEntries = nonNegativeInteger(options.maxCacheEntries, CAS_DEFAULT_MAX_CACHE_ENTRIES);
  const maxCacheBytes = nonNegativeInteger(options.maxCacheBytes, CAS_DEFAULT_MAX_CACHE_BYTES);
  const compressEnabled = options.compress !== false;

  const cache = new Map<string, CacheEntry>();
  let cachedBytes = 0;

  const touch = (digest: string, entry: CacheEntry): Uint8Array => {
    cache.delete(digest);
    cache.set(digest, entry);
    return entry.bytes;
  };

  const getCached = (digest: string): Uint8Array | undefined => {
    const entry = cache.get(digest);
    return entry ? touch(digest, entry) : undefined;
  };

  const cacheSet = (digest: string, bytes: Uint8Array): void => {
    if (maxCacheEntries <= 0 || maxCacheBytes <= 0 || bytes.byteLength > maxCacheBytes) return;
    const existing = cache.get(digest);
    if (existing) {
      touch(digest, existing);
      return;
    }
    const entry: CacheEntry = { bytes: copyBytes(bytes), size: bytes.byteLength };
    cache.set(digest, entry);
    cachedBytes += entry.size;
    while (cache.size > maxCacheEntries || cachedBytes > maxCacheBytes) {
      const oldest = cache.entries().next().value;
      if (!oldest) break;
      cache.delete(oldest[0]);
      cachedBytes -= oldest[1].size;
    }
  };

  const evictCache = (targetBytes: number): number => {
    const target = Number.isFinite(targetBytes) ? Math.max(0, targetBytes) : 0;
    let freed = 0;
    while (cachedBytes > target) {
      const oldest = cache.entries().next().value;
      if (!oldest) break;
      cache.delete(oldest[0]);
      cachedBytes -= oldest[1].size;
      freed += oldest[1].size;
    }
    return freed;
  };

  const offloadBytes = async (
    input: Uint8Array | ArrayBuffer,
    opts: CasOffloadOptions = {},
  ): Promise<CasBytesOffloadResult> => {
    const bytes = normalizeUint8Array(input);
    if (!bucket || bytes.byteLength < thresholdBytes) return { offloaded: false, bytes };

    const sha256 = await sha256Hex(bytes);
    const key = `${prefix}${sha256}`;
    const shouldCompress = opts.compress ?? compressEnabled;
    const previewChars = previewLength(opts.previewChars);

    let payload: Uint8Array = bytes;
    let compressed = false;
    if (shouldCompress) {
      const deflated = deflateIfSmaller(bytes);
      if (deflated) {
        payload = deflated;
        compressed = true;
      }
    }

    let exists = getCached(sha256) !== undefined;
    if (!exists && bucket.head) {
      try {
        exists = (await bucket.head(key)) !== null;
      } catch {
        exists = false;
      }
    }

    if (!exists) {
      try {
        await bucket.put(key, payload);
      } catch {
        return { offloaded: false, bytes };
      }
    }

    cacheSet(sha256, bytes);

    const preview = opts.preview === undefined ? undefined : opts.preview.slice(0, previewChars);
    const pointer: CasPointer = {
      $cas: CAS_POINTER_VERSION,
      sha256,
      bytes: bytes.byteLength,
      key,
      ...(preview !== undefined ? { preview } : {}),
      ...(compressed ? { compressed: true } : {}),
    };
    return { offloaded: true, pointer };
  };

  const hydrateBytes = async (pointer: CasPointer): Promise<Uint8Array | null> => {
    if (!isCasPointer(pointer)) return null;
    const cached = getCached(pointer.sha256);
    if (cached) return cached;
    if (!bucket) return null;

    let stored: Uint8Array;
    try {
      const object = await bucket.get(pointer.key);
      if (!object) return null;
      stored = new Uint8Array(await object.arrayBuffer());
    } catch {
      return null;
    }

    let raw: Uint8Array;
    if (pointer.compressed === true) {
      const inflated = inflateBytes(stored);
      if (!inflated) return null;
      raw = inflated;
    } else {
      raw = stored;
    }

    if (raw.byteLength !== pointer.bytes) return null;
    const digest = await sha256Hex(raw);
    if (digest !== pointer.sha256) return null;

    cacheSet(pointer.sha256, raw);
    return raw;
  };

  const offloadString = async (
    text: string,
    opts: CasOffloadOptions = {},
  ): Promise<CasStringOffloadResult> => {
    const bytes = utf8Encoder.encode(text);
    const preview = text.slice(0, previewLength(opts.previewChars));
    const result = await offloadBytes(bytes, { ...opts, preview });
    if (!result.offloaded) return { offloaded: false, text };
    return { offloaded: true, pointer: result.pointer };
  };

  const hydrateString = async (value: string | CasPointer): Promise<string | null> => {
    if (typeof value === "string") return value;
    const bytes = await hydrateBytes(value);
    if (!bytes) return null;
    try {
      return utf8Decoder.decode(bytes);
    } catch {
      return null;
    }
  };

  return {
    offloadBytes,
    hydrateBytes,
    offloadString,
    hydrateString,
    cacheBytes: () => cachedBytes,
    evictCache,
  };
}
