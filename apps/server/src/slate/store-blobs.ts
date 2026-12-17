import { deflateRawSync, inflateRawSync } from "node:zlib";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  SLATE_LIMITS,
  SlateServerMetadata,
  normalizeSlatePath,
  type SlateApp,
  type SlateErrorRecord,
  type SlateLifecycle,
  type SlateSurface,
  type SlateVersionDetail,
  type SlateVersionSummary,
  type SlateVisibility,
} from "@kiko/protocol/slate";
import { sha256Hex } from "../lib/crypto.js";

export const SLATE_BLOB_R2_THRESHOLD_BYTES = 8 * 1024;
export const SLATE_BLOB_R2_PREFIX = "slate/blobs/";
export const SLATE_ACTIVITY_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
export const SLATE_MAX_ERRORS_PER_VERSION = 20;
export const SLATE_VERSION_CACHE_MAX_ENTRIES = 24;
export const SLATE_VERSION_CACHE_MAX_BYTES = 8 * 1024 * 1024;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const decodeManifestJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const decodeServerMetaJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(SlateServerMetadata),
);

export interface SlatePublishInput {
  readonly id?: string;
  readonly slug?: string;
  readonly title: string;
  readonly description?: string | null;
  readonly surface: SlateSurface;
  readonly visibility?: SlateVisibility;
  readonly sourceThreadId?: string | null;
  readonly sourceFiles: Readonly<Record<string, string>>;
  readonly compiledFiles: Readonly<Record<string, string>>;
  readonly serverMeta?: SlateServerMetadata | null;
  readonly reason?: string | null;
}

export interface SlateListOptions {
  readonly lifecycle?: SlateLifecycle;
  readonly surface?: SlateSurface;
  readonly query?: string;
  readonly limit?: number;
}

export interface SlateSetVisibilityResult {
  readonly app: SlateApp;
  readonly shareToken?: string;
}

export interface SlateRestoreResult {
  readonly app: SlateApp;
  readonly version: SlateVersionSummary;
}

export interface SlateRecordErrorInput {
  readonly appId: string;
  readonly versionId: string;
  readonly phase: SlateErrorRecord["phase"];
  readonly message: string;
  readonly stack?: string | null;
}

export const slateBlobR2Key = (digest: string): string => `${SLATE_BLOB_R2_PREFIX}${digest}`;

export class SlateInvalidInput extends Schema.TaggedError<
  SlateInvalidInput,
  { readonly brand: unique symbol }
>()("SlateInvalidInput", {
  field: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `slate_invalid_${this.field}:${this.detail}`;
  }
}

export class SlateSlugTaken extends Schema.TaggedError<
  SlateSlugTaken,
  { readonly brand: unique symbol }
>()("SlateSlugTaken", {
  slug: Schema.String,
}) {
  override get message(): string {
    return `slate_slug_taken:${this.slug}`;
  }
}

export class SlateSecretsPublicBlocked extends Schema.TaggedError<
  SlateSecretsPublicBlocked,
  { readonly brand: unique symbol }
>()("SlateSecretsPublicBlocked", { appId: Schema.String }) {
  override get message(): string {
    return `slate_secrets_block_public:${this.appId}`;
  }
}

export class SlateAppNotFound extends Schema.TaggedError<
  SlateAppNotFound,
  { readonly brand: unique symbol }
>()("SlateAppNotFound", { appId: Schema.String }) {
  override get message(): string {
    return `slate_app_not_found:${this.appId}`;
  }
}

export class SlateVersionNotFound extends Schema.TaggedError<
  SlateVersionNotFound,
  { readonly brand: unique symbol }
>()("SlateVersionNotFound", {
  appId: Schema.String,
  versionId: Schema.String,
}) {
  override get message(): string {
    return `slate_version_not_found:${this.appId}:${this.versionId}`;
  }
}

export class SlateStorageError extends Schema.TaggedError<
  SlateStorageError,
  { readonly brand: unique symbol }
>()("SlateStorageError", { detail: Schema.String }) {
  override get message(): string {
    return `slate_storage_error:${this.detail}`;
  }
}

export type SlateStoreError =
  | SlateInvalidInput
  | SlateSlugTaken
  | SlateSecretsPublicBlocked
  | SlateAppNotFound
  | SlateVersionNotFound
  | SlateStorageError;

const isSlateStoreError = (cause: unknown): cause is SlateStoreError =>
  Schema.is(SlateInvalidInput)(cause) ||
  Schema.is(SlateSlugTaken)(cause) ||
  Schema.is(SlateSecretsPublicBlocked)(cause) ||
  Schema.is(SlateAppNotFound)(cause) ||
  Schema.is(SlateVersionNotFound)(cause) ||
  Schema.is(SlateStorageError)(cause);

export const errorDetail = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

export const asSlateStoreError = (cause: unknown): SlateStoreError =>
  isSlateStoreError(cause) ? cause : new SlateStorageError({ detail: errorDetail(cause) });

export interface ValidatedFile {
  readonly path: string;
  readonly text: string;
  readonly bytes: Uint8Array;
}

export function parseManifest(raw: string, label: "source" | "compiled"): Record<string, string> {
  const decoded = decodeManifestJson(raw);
  if (Option.isNone(decoded)) throw new Error(`slate_${label}_manifest_corrupt`);
  return decoded.value;
}

export function parseServerMeta(raw: string | null | undefined): SlateServerMetadata | null {
  if (raw === null || raw === undefined) return null;
  const decoded = decodeServerMetaJson(raw);
  if (Option.isNone(decoded)) throw new Error("slate_server_meta_corrupt");
  return decoded.value;
}

export function serverMetaHasSecrets(serverMeta: SlateServerMetadata | null): boolean {
  const secrets = serverMeta?.config?.secrets;
  if (secrets !== undefined && Object.keys(secrets).length > 0) return true;
  return (serverMeta?.webhooks ?? []).length > 0;
}

export function readExistingBlobDigests(
  sql: SqlStorage,
  digests: readonly string[],
): ReadonlySet<string> {
  if (digests.length === 0) return new Set();
  const placeholders = digests.map(() => "?").join(", ");
  const rows = sql
    .exec<{ digest: string }>(
      `SELECT digest FROM slate_blobs WHERE digest IN (${placeholders})`,
      ...digests,
    )
    .toArray();
  return new Set(rows.map((row) => String(row.digest)));
}

export function validateFiles(
  label: "source" | "compiled",
  files: Readonly<Record<string, string>>,
):
  | { readonly ok: true; readonly entries: readonly ValidatedFile[] }
  | { readonly ok: false; readonly error: SlateInvalidInput } {
  const rawEntries = Object.entries(files);
  if (rawEntries.length > SLATE_LIMITS.maxFiles) {
    return {
      ok: false,
      error: new SlateInvalidInput({
        field: `${label}Files`,
        detail: `too_many_files:${rawEntries.length}>${SLATE_LIMITS.maxFiles}`,
      }),
    };
  }
  const seenPaths = new Set<string>();
  const entries: ValidatedFile[] = [];
  let totalBytes = 0;
  for (const [rawPath, text] of rawEntries) {
    const path = normalizeSlatePath(rawPath);
    if (path === null || path !== rawPath || /[\s?#%]/.test(rawPath) || path === "__proto__" || path === "constructor" || path === "prototype") {
      return {
        ok: false,
        error: new SlateInvalidInput({
          field: `${label}Files`,
          detail: `invalid_path:${rawPath}`,
        }),
      };
    }
    if (seenPaths.has(path)) {
      return {
        ok: false,
        error: new SlateInvalidInput({
          field: `${label}Files`,
          detail: `duplicate_path:${path}`,
        }),
      };
    }
    seenPaths.add(path);
    if (typeof text !== "string") {
      return {
        ok: false,
        error: new SlateInvalidInput({
          field: `${label}Files`,
          detail: `invalid_content:${path}`,
        }),
      };
    }
    const bytes = utf8Encoder.encode(text);
    if (bytes.byteLength > SLATE_LIMITS.maxFileBytes) {
      return {
        ok: false,
        error: new SlateInvalidInput({
          field: `${label}Files`,
          detail: `file_too_large:${path}:${bytes.byteLength}>${SLATE_LIMITS.maxFileBytes}`,
        }),
      };
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > SLATE_LIMITS.maxTotalBytes) {
      return {
        ok: false,
        error: new SlateInvalidInput({
          field: `${label}Files`,
          detail: `total_too_large:${totalBytes}>${SLATE_LIMITS.maxTotalBytes}`,
        }),
      };
    }
    entries.push({ path, text, bytes });
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return { ok: true, entries };
}

export function manifestFromFiles(
  entries: readonly ValidatedFile[],
  digestByText: ReadonlyMap<string, string>,
): Record<string, string> {
  const manifest = Object.create(null) as Record<string, string>;
  for (const entry of entries) {
    const digest = digestByText.get(entry.text);
    if (digest === undefined) throw new Error("slate_blob_digest_missing");
    manifest[entry.path] = digest;
  }
  return manifest;
}

function decodeText(bytes: Uint8Array): string | undefined {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return undefined;
  }
}

function inflateInlineBlob(stored: Uint8Array, expectedBytes: number): string | undefined {
  try {
    const inflated = new Uint8Array(inflateRawSync(stored));
    if (inflated.byteLength !== expectedBytes) return undefined;
    return decodeText(inflated);
  } catch {
    return undefined;
  }
}

function toUint8Array(value: ArrayBuffer | Uint8Array | null | undefined): Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function estimateVersionDetailBytes(detail: SlateVersionDetail): number {
  let bytes = 512;
  for (const [path, text] of Object.entries(detail.sourceFiles)) {
    bytes += (path.length + text.length) * 2;
  }
  for (const [path, text] of Object.entries(detail.compiledFiles)) {
    bytes += (path.length + text.length) * 2;
  }
  if (detail.serverMeta !== null) {
    bytes += JSON.stringify(detail.serverMeta).length * 2;
  }
  return bytes;
}

export function cloneVersionDetail(detail: SlateVersionDetail): SlateVersionDetail {
  return {
    id: detail.id,
    appId: detail.appId,
    versionNumber: detail.versionNumber,
    createdAt: detail.createdAt,
    sourceFiles: { ...detail.sourceFiles },
    compiledFiles: { ...detail.compiledFiles },
    serverMeta: detail.serverMeta,
  };
}

export interface CachedVersion {
  readonly detail: SlateVersionDetail;
  readonly bytes: number;
}

export interface SlateVersionCache {
  readonly get: (key: string) => CachedVersion | undefined;
  readonly set: (key: string, detail: SlateVersionDetail) => void;
  readonly cacheBytes: () => Effect.Effect<number>;
  readonly evictCache: (targetBytes: number) => Effect.Effect<number>;
  readonly deleteForApp: (appId: string) => void;
}

export function createSlateVersionCache(): SlateVersionCache {
  const versionCache = new Map<string, CachedVersion>();
  let cachedVersionBytes = 0;

  const dropCachedVersion = (key: string): number => {
    const entry = versionCache.get(key);
    if (entry === undefined) return 0;
    versionCache.delete(key);
    cachedVersionBytes -= entry.bytes;
    return entry.bytes;
  };

  const get = (key: string): CachedVersion | undefined => {
    const entry = versionCache.get(key);
    if (entry === undefined) return undefined;
    versionCache.delete(key);
    versionCache.set(key, entry);
    return entry;
  };

  const set = (key: string, detail: SlateVersionDetail): void => {
    const bytes = estimateVersionDetailBytes(detail);
    const existing = versionCache.get(key);
    if (existing !== undefined) {
      versionCache.delete(key);
      cachedVersionBytes -= existing.bytes;
    }
    if (bytes > SLATE_VERSION_CACHE_MAX_BYTES) return;
    versionCache.set(key, { detail, bytes });
    cachedVersionBytes += bytes;
    while (
      versionCache.size > SLATE_VERSION_CACHE_MAX_ENTRIES ||
      cachedVersionBytes > SLATE_VERSION_CACHE_MAX_BYTES
    ) {
      const oldest = versionCache.keys().next().value;
      if (oldest === undefined) break;
      dropCachedVersion(oldest);
    }
  };

  const cacheBytes = Effect.fn("SlateStore.cacheBytes")(() => Effect.sync(() => cachedVersionBytes));

  const evictCache = Effect.fn("SlateStore.evictCache")((targetBytes: number) =>
    Effect.sync(() => {
      if (!(targetBytes > 0)) return 0;
      let freed = 0;
      while (freed < targetBytes && versionCache.size > 0) {
        const oldest = versionCache.keys().next().value;
        if (oldest === undefined) break;
        freed += dropCachedVersion(oldest);
      }
      return freed;
    }),
  );

  const deleteForApp = (appId: string): void => {
    for (const key of versionCache.keys()) {
      if (key.startsWith(`${appId}:`)) dropCachedVersion(key);
    }
  };

  return { get, set, cacheBytes, evictCache, deleteForApp };
}

export const sha256 = (bytes: Uint8Array): Effect.Effect<string, SlateStorageError> =>
  Effect.tryPromise({
    try: () => sha256Hex(bytes),
    catch: (cause) => new SlateStorageError({ detail: `sha256_failed:${errorDetail(cause)}` }),
  });

export const hashText = (text: string): Effect.Effect<string, SlateStorageError> =>
  sha256(utf8Encoder.encode(text));

export interface HashedTextEntry {
  readonly text: string;
  readonly digest: string;
  readonly bytes: Uint8Array;
}

export function hashTextEntries(
  uniqueBytesByText: ReadonlyMap<string, Uint8Array>,
): Effect.Effect<readonly HashedTextEntry[], SlateStorageError> {
  return Effect.forEach(
    [...uniqueBytesByText.entries()],
    ([text, bytes]) =>
      sha256(bytes).pipe(Effect.map((digest) => ({ text, digest, bytes }))),
    { concurrency: "unbounded" },
  );
}

type SlateBlobRow = {
  digest: string;
  bytes: number;
  r2_key: string | null;
  inline_blob: ArrayBuffer | null;
};

export function loadBlobText(
  sql: SqlStorage,
  bucket: R2Bucket | undefined,
  digest: string,
): Effect.Effect<string | undefined> {
  return Effect.gen(function* () {
    const row = sql
      .exec<SlateBlobRow>(
        "SELECT digest, bytes, r2_key, inline_blob FROM slate_blobs WHERE digest = ?",
        digest,
      )
      .toArray()[0];
    if (row === undefined) return undefined;
    const expectedBytes = Number(row.bytes);
    if (row.r2_key !== null && row.r2_key !== undefined) {
      if (bucket === undefined) return undefined;
      const key = String(row.r2_key);
      const fetched = yield* Effect.result(
        Effect.tryPromise({
          try: () => bucket.get(key),
          catch: (cause) => new SlateStorageError({ detail: `r2_get_failed:${errorDetail(cause)}` }),
        }),
      );
      if (Result.isFailure(fetched)) return undefined;
      const object = fetched.success;
      if (object === null) return undefined;
      const buffer = yield* Effect.result(
        Effect.tryPromise({
          try: () => object.arrayBuffer(),
          catch: (cause) =>
            new SlateStorageError({ detail: `r2_read_failed:${errorDetail(cause)}` }),
        }),
      );
      if (Result.isFailure(buffer)) return undefined;
      const bytes = new Uint8Array(buffer.success);
      if (bytes.byteLength !== expectedBytes) return undefined;
      return decodeText(bytes);
    }
    const stored = toUint8Array(row.inline_blob);
    if (stored === null) return undefined;
    return inflateInlineBlob(stored, expectedBytes);
  });
}

export interface StagedBlob {
  readonly digest: string;
  readonly bytes: number;
  readonly r2Key: string | null;
  readonly inlineBlob: Uint8Array | null;
}

export function stageMissingBlobs(
  bucket: R2Bucket | undefined,
  missingDigests: readonly string[],
  blobsByDigest: ReadonlyMap<string, Uint8Array>,
): Effect.Effect<readonly StagedBlob[], SlateStorageError> {
  return Effect.forEach(
    missingDigests,
    (digest) =>
      Effect.gen(function* () {
        const bytes = blobsByDigest.get(digest);
        if (bytes === undefined) throw new Error(`slate_blob_missing:${digest}`);
        if (bucket !== undefined && bytes.byteLength >= SLATE_BLOB_R2_THRESHOLD_BYTES) {
          const key = slateBlobR2Key(digest);
          yield* Effect.tryPromise({
            try: () => bucket.put(key, bytes),
            catch: (cause) =>
              new SlateStorageError({ detail: `r2_put_failed:${errorDetail(cause)}` }),
          });
          return { digest, bytes: bytes.byteLength, r2Key: key, inlineBlob: null };
        }
        const inlineBlob = yield* Effect.try({
          try: () => new Uint8Array(deflateRawSync(bytes)),
          catch: (cause) => new SlateStorageError({ detail: `deflate_failed:${errorDetail(cause)}` }),
        });
        return { digest, bytes: bytes.byteLength, r2Key: null, inlineBlob };
      }),
    { concurrency: 8 },
  );
}

export function insertStagedBlobs(
  sql: SqlStorage,
  stagedBlobs: readonly StagedBlob[],
  now: number,
): void {
  for (const blob of stagedBlobs) {
    sql.exec(
      `INSERT INTO slate_blobs (digest, bytes, r2_key, inline_blob, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(digest) DO NOTHING`,
      blob.digest,
      blob.bytes,
      blob.r2Key,
      blob.inlineBlob,
      now,
    );
  }
}
