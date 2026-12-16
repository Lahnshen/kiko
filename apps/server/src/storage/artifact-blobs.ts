import { deflateRawSync, inflateRawSync } from "node:zlib";
import * as Effect from "effect/Effect";
import {
  normalizeArtifactPath,
  type ArtifactFileMap,
  type ArtifactManifest,
  type ArtifactRecord,
  type ArtifactRevisionSummary,
} from "@kiko/protocol/artifacts";
import { base64ToBytes, bytesToBase64, sha256Hex, toBytes } from "../lib/crypto.js";
import { mapRevisionSummary, mediaTypeOf, parseJsonSafe } from "./artifact-mappers.js";

/** Metadata locator for one file in an artifact revision: either inline content or an immutable R2 blob key. */
export interface ArtifactFileLocator {
  readonly path: string;
  readonly digest: string | null;
  readonly r2Key: string | null;
  readonly inlineContent: string | null;
  readonly bytes: number;
  readonly mediaType: string;
}

/** Revision metadata without hydrating R2 blobs through the DO, for edge-side hydration in Phase 2. */
export interface ArtifactRevisionLocators extends ArtifactRevisionSummary {
  readonly manifest: ArtifactManifest;
  readonly files: Readonly<Record<string, ArtifactFileLocator>>;
}

const R2_BLOB_THRESHOLD_BYTES = 8 * 1024;
const R2_HYDRATE_CONCURRENCY = 4;
const BLOB_CACHE_MAX_ENTRIES = 32;
const BLOB_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const INLINE_DEFLATE_PREFIX = "__deflate1__:";
const INLINE_DEFLATE_MIN_BYTES = 1024;
const utf8Decoder = new TextDecoder();

/** Compact inline blobs so one SQLite row bills fewer 4 KiB pages when R2 is unbound or below threshold. */
function encodeInlineBlob(content: string, rawBytes: number): string {
  if (rawBytes <= INLINE_DEFLATE_MIN_BYTES) return content;
  try {
    const compressed = toBytes(deflateRawSync(toBytes(content)));
    const encoded = `${INLINE_DEFLATE_PREFIX}${bytesToBase64(compressed)}`;
    return toBytes(encoded).byteLength < rawBytes ? encoded : content;
  } catch {
    return content;
  }
}

/** Legacy plain strings pass through; compressed inline blobs are transparently restored to UTF-8 text. */
function decodeInlineBlob(stored: string): string {
  if (!stored.startsWith(INLINE_DEFLATE_PREFIX)) return stored;
  try {
    const compressed = base64ToBytes(stored.slice(INLINE_DEFLATE_PREFIX.length));
    return utf8Decoder.decode(toBytes(inflateRawSync(compressed)));
  } catch {
    return stored;
  }
}

export interface ArtifactBlobCacheStats {
  readonly entries: number;
  readonly bytes: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
}

function resolveFileLocators(sql: SqlStorage, filesJson: string): Record<string, ArtifactFileLocator> {
  const parsed = parseJsonSafe<Record<string, string>>(filesJson, {});
  const files: Record<string, ArtifactFileLocator> = {};
  for (const [path, ref] of Object.entries(parsed)) {
    if (typeof ref === "string" && ref.startsWith("sha256:")) {
      const digest = ref.slice("sha256:".length);
      const blobRow = sql
        .exec(
          `SELECT bytes, media_type, r2_key, inline_content FROM tock_artifact_blobs WHERE digest = ?`,
          digest,
        )
        .toArray()[0];
      if (blobRow) {
        const hasInline = blobRow.inline_content !== null && blobRow.inline_content !== undefined;
        files[path] = {
          path,
          digest,
          r2Key: hasInline || !blobRow.r2_key ? null : String(blobRow.r2_key),
          inlineContent: hasInline ? decodeInlineBlob(String(blobRow.inline_content)) : null,
          bytes: Number(blobRow.bytes ?? 0),
          mediaType: String(blobRow.media_type ?? mediaTypeOf(path)),
        };
      } else {
        files[path] = {
          path,
          digest,
          r2Key: null,
          inlineContent: "",
          bytes: 0,
          mediaType: mediaTypeOf(path),
        };
      }
    } else {
      const content = typeof ref === "string" ? ref : "";
      files[path] = {
        path,
        digest: null,
        r2Key: null,
        inlineContent: content,
        bytes: toBytes(content).byteLength,
        mediaType: mediaTypeOf(path),
      };
    }
  }
  return files;
}

export function parseRevisionManifest(
  artifactId: string,
  row: Record<string, unknown>,
  summary: ArtifactRevisionSummary,
): ArtifactManifest {
  return parseJsonSafe<ArtifactManifest>(row.manifest_json, {
    entry: summary.entry,
    runtimeVersion: summary.runtimeVersion,
    title: artifactId,
    permissions: { stateScopes: ["personal"], datasets: [], actions: [] },
  });
}

export function makeArtifactRevisionLocatorResolver(
  sql: SqlStorage,
  getArtifact: (artifactId: string) => Effect.Effect<ArtifactRecord | undefined>,
  ensure: () => void,
) {
  return Effect.fn("Artifacts.getRevisionLocators")(
    (artifactId: string, version?: string) =>
      Effect.gen(function* () {
        ensure();
        let targetRevRef = version;
        if (!targetRevRef) {
          const artifact = yield* getArtifact(artifactId);
          if (!artifact?.activeRevisionId) return undefined;
          targetRevRef = artifact.activeRevisionId;
        }
        let row = sql
          .exec(
            `SELECT * FROM tock_artifact_revisions WHERE artifact_id = ? AND id = ?`,
            artifactId,
            targetRevRef,
          )
          .toArray()[0];
        if (!row && /^\d+$/.test(targetRevRef)) {
          row = sql
            .exec(
              `SELECT * FROM tock_artifact_revisions WHERE artifact_id = ? AND revision_number = ?`,
              artifactId,
              Number(targetRevRef),
            )
            .toArray()[0];
        }
        if (!row) return undefined;
        const summary = mapRevisionSummary(row);
        const manifest = parseRevisionManifest(artifactId, row, summary);
        const files = resolveFileLocators(sql, String(row.files_json));
        return { ...summary, manifest, files };
      }),
  );
}

export function createArtifactBlobOps(
  sql: SqlStorage,
  bucket: R2Bucket | undefined,
) {
  const stageFileBlobs = (fileMap: ArtifactFileMap, now: number) =>
    Effect.promise(async () => {
      const normalizedMap: Record<string, string> = {};
      const digestMap: Record<string, string> = {};
      for (const [rawPath, content] of Object.entries(fileMap)) {
        const path = normalizeArtifactPath(rawPath);
        if (!path) continue;
        normalizedMap[path] = content;
        const digest = await sha256Hex(content);
        digestMap[path] = digest;
        const existing = sql.exec(`SELECT digest FROM tock_artifact_blobs WHERE digest = ?`, digest).toArray()[0];
        if (!existing) {
          const byteLen = toBytes(content).byteLength;
          let r2Key: string | null = null;
          let inlineContent: string | null = content;
          if (bucket && byteLen >= R2_BLOB_THRESHOLD_BYTES) {
            r2Key = `artifacts/blobs/${digest}`;
            await bucket.put(r2Key, content, { httpMetadata: { contentType: mediaTypeOf(path) } });
            inlineContent = null;
          } else {
            inlineContent = encodeInlineBlob(content, byteLen);
          }
          sql.exec(
            `INSERT INTO tock_artifact_blobs (digest, bytes, media_type, r2_key, inline_content, created_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(digest) DO NOTHING`,
            digest,
            byteLen,
            mediaTypeOf(path),
            r2Key,
            inlineContent,
            now,
          );
        }
      }
      return { normalizedMap, digestMap };
    });

  // Content-addressed SHA-256 blobs are immutable, so hydrated file contents can be cached per DO wake.
  // Repeated getRevision calls for the same revision then perform zero SQLite blob reads and zero R2 gets.
  const blobCacheEntries = new Map<string, { readonly content: string; readonly bytes: number }>();
  let blobCacheEntriesBytes = 0;
  const inFlightBlobs = new Map<string, Promise<string>>();

  const cacheGetBlob = (digest: string): string | undefined => {
    const cached = blobCacheEntries.get(digest);
    if (!cached) return undefined;
    blobCacheEntries.delete(digest);
    blobCacheEntries.set(digest, cached);
    return cached.content;
  };

  const cacheSetBlob = (digest: string, content: string) => {
    const bytes = toBytes(content).byteLength;
    if (bytes > BLOB_CACHE_MAX_BYTES) return;
    const existing = blobCacheEntries.get(digest);
    if (existing) {
      blobCacheEntries.delete(digest);
      blobCacheEntriesBytes -= existing.bytes;
    }
    blobCacheEntries.set(digest, { content, bytes });
    blobCacheEntriesBytes += bytes;
    while (blobCacheEntries.size > BLOB_CACHE_MAX_ENTRIES || blobCacheEntriesBytes > BLOB_CACHE_MAX_BYTES) {
      const oldest = blobCacheEntries.keys().next().value;
      if (oldest === undefined) break;
      const evicted = blobCacheEntries.get(oldest);
      blobCacheEntries.delete(oldest);
      if (evicted) blobCacheEntriesBytes -= evicted.bytes;
    }
    if (blobCacheEntriesBytes < 0) blobCacheEntriesBytes = 0;
  };

  const getBlobCacheStats = (): ArtifactBlobCacheStats => ({
    entries: blobCacheEntries.size,
    bytes: blobCacheEntriesBytes,
    maxEntries: BLOB_CACHE_MAX_ENTRIES,
    maxBytes: BLOB_CACHE_MAX_BYTES,
  });

  /** Evict least-recently-used hydrated blobs until the cache fits within targetBytes, returning freed bytes. */
  const evictBlobCache = (targetBytes: number): number => {
    const target = Number.isFinite(targetBytes) ? Math.max(0, Math.floor(targetBytes)) : 0;
    const before = blobCacheEntriesBytes;
    while (blobCacheEntriesBytes > target && blobCacheEntries.size > 0) {
      const oldest = blobCacheEntries.keys().next().value;
      if (oldest === undefined) break;
      const evicted = blobCacheEntries.get(oldest);
      blobCacheEntries.delete(oldest);
      if (evicted) blobCacheEntriesBytes -= evicted.bytes;
    }
    if (blobCacheEntriesBytes < 0) blobCacheEntriesBytes = 0;
    return Math.max(0, before - blobCacheEntriesBytes);
  };

  const readBlobContent = (digest: string): Promise<string> => {
    const cached = cacheGetBlob(digest);
    if (cached !== undefined) return Promise.resolve(cached);
    const pending = inFlightBlobs.get(digest);
    if (pending) return pending;
    const load = (async (): Promise<string> => {
      const blobRow = sql
        .exec(`SELECT r2_key, inline_content FROM tock_artifact_blobs WHERE digest = ?`, digest)
        .toArray()[0];
      let content: string;
      if (blobRow?.inline_content !== null && blobRow?.inline_content !== undefined) {
        content = decodeInlineBlob(String(blobRow.inline_content));
      } else if (blobRow?.r2_key && bucket) {
        const obj = await bucket.get(String(blobRow.r2_key));
        content = obj ? await obj.text() : "";
      } else {
        content = "";
      }
      cacheSetBlob(digest, content);
      return content;
    })().finally(() => {
      inFlightBlobs.delete(digest);
    });
    inFlightBlobs.set(digest, load);
    return load;
  };

  const mapWithConcurrency = async <T, R>(
    items: readonly T[],
    limit: number,
    fn: (item: T) => Promise<R>,
  ): Promise<R[]> => {
    const results: R[] = [];
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const index = nextIndex++;
        if (index >= items.length) return;
        const item = items[index];
        if (item === undefined) return;
        results[index] = await fn(item);
      }
    };
    const workers = Math.min(Math.max(1, limit), items.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    return results;
  };

  const hydrateFilesFromDigests = (filesJson: string) =>
    Effect.promise(async (): Promise<ArtifactFileMap> => {
      const parsed = parseJsonSafe<Record<string, string>>(filesJson, {});
      const entries = Object.entries(parsed);
      const digests = Array.from(
        new Set(
          entries
            .filter(([, ref]) => typeof ref === "string" && ref.startsWith("sha256:"))
            .map(([, ref]) => ref.slice("sha256:".length)),
        ),
      );
      const contentsByDigest = new Map<string, string>();
      if (digests.length > 0) {
        const contents = await mapWithConcurrency(digests, R2_HYDRATE_CONCURRENCY, readBlobContent);
        for (let i = 0; i < digests.length; i++) {
          const digest = digests[i];
          if (digest !== undefined) contentsByDigest.set(digest, contents[i] ?? "");
        }
      }
      const out: Record<string, string> = {};
      for (const [path, ref] of entries) {
        if (typeof ref === "string" && ref.startsWith("sha256:")) {
          out[path] = contentsByDigest.get(ref.slice("sha256:".length)) ?? "";
        } else {
          out[path] = ref;
        }
      }
      return out;
    });
  const blobCache = { stats: getBlobCacheStats, evict: evictBlobCache };
  return {
    stageFileBlobs,
    hydrateFilesFromDigests,
    blobCache,
    blobCacheStats: getBlobCacheStats,
    evictBlobCache,
  };
}
