import {
  projectDatasetValue,
  type ArtifactDatasetProjection,
  type ArtifactDatasetRecord,
  type ArtifactEventKind,
  type ArtifactEventPayload,
  type ArtifactPublicPayload,
  type ArtifactPublicationMode,
  type ArtifactPublicationRecord,
  type ArtifactRefreshMode,
} from "@kiko/protocol/artifacts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { constantTimeEqual, sha256Hex } from "../lib/crypto.js";
import { encodeJson } from "../platform/Json.js";
import type { Artifacts } from "./Artifacts.js";
import { mapPublicationRow, parseJsonSafe } from "./artifact-mappers.js";
import { ensureArtifactTablesOnce } from "./artifact-schema.js";

export interface PublicSubmitRateLimitConfig {
  readonly windowMs: number
  readonly maxPerIp: number
  readonly maxPerPublication: number
}

export const DEFAULT_PUBLIC_SUBMIT_RATE_LIMITS: PublicSubmitRateLimitConfig = {
  windowMs: 60_000,
  maxPerIp: 10,
  maxPerPublication: 60,
};

export type PublicRateLimitCheckResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly scope: "ip" | "publication"; readonly retryAfterSeconds: number };

const VALID_COLLECTION_RE = /^[a-zA-Z0-9_.-]{1,64}$/;

const ACCESS_FLUSH_INTERVAL_MS = 60_000;
const ACCESS_FLUSH_DELTA = 25;
type AccessBufferEntry = { delta: number; lastFlush: number };
const accessBuffersBySql = new WeakMap<SqlStorage, Map<string, AccessBufferEntry>>();

function accessBuffersFor(sql: SqlStorage): Map<string, AccessBufferEntry> {
  let buffers = accessBuffersBySql.get(sql);
  if (!buffers) {
    buffers = new Map();
    accessBuffersBySql.set(sql, buffers);
  }
  return buffers;
}

export const MAX_RATE_LIMIT_BUCKETS = 512;
export const RATE_LIMIT_PRUNE_INTERVAL_MS = 60_000;
type RateLimitBucketEntry = { timestamps: number[]; lastPrunedAt: number; hydrated: boolean };
const rateLimitBucketsBySql = new WeakMap<SqlStorage, Map<string, RateLimitBucketEntry>>();
const rateLimitPrunedAtBySql = new WeakMap<SqlStorage, Map<string, number>>();

function rateLimitBucketsFor(sql: SqlStorage): Map<string, RateLimitBucketEntry> {
  let buckets = rateLimitBucketsBySql.get(sql);
  if (!buckets) {
    buckets = new Map();
    rateLimitBucketsBySql.set(sql, buckets);
  }
  return buckets;
}

function rateLimitPrunedAtFor(sql: SqlStorage): Map<string, number> {
  let prunedAt = rateLimitPrunedAtBySql.get(sql);
  if (!prunedAt) {
    prunedAt = new Map();
    rateLimitPrunedAtBySql.set(sql, prunedAt);
  }
  return prunedAt;
}

/** Visible for tests: number of live rate-limit bucket entries cached for this SQL handle. */
export function rateLimitBucketCacheSize(sql: SqlStorage): number {
  return rateLimitBucketsBySql.get(sql)?.size ?? 0;
}

function normalizeCollections(raw?: readonly string[]): readonly string[] {
  if (!raw || raw.length === 0) return [];
  const out = new Set<string>();
  for (const name of raw) {
    const trimmed = name.trim();
    if (trimmed && VALID_COLLECTION_RE.test(trimmed)) out.add(trimmed);
  }
  return [...out];
}

export interface PublicationOpsDeps {
  readonly sql: SqlStorage
  readonly artifacts: Artifacts["Service"]
  readonly listDatasets: (artifactId: string) => Effect.Effect<readonly ArtifactDatasetRecord[]>
  readonly nextId: (prefix: string) => Effect.Effect<string>
  readonly nextSecret: () => Effect.Effect<string>
  readonly appendEvent: (
    artifactId: string,
    kind: ArtifactEventKind,
    payload: ArtifactEventPayload,
    causeId: string | null,
    now: number,
  ) => Effect.Effect<number>
}

export function makePublicationOps(deps: PublicationOpsDeps) {
  const { sql, artifacts, listDatasets, nextId, nextSecret, appendEvent } = deps;
  const accessBuffers = accessBuffersFor(sql);

  const bufferedAccessDelta = (publicationId: string): number => accessBuffers.get(publicationId)?.delta ?? 0;

  const mapPublicationWithBufferedAccess = (row: Record<string, SqlStorageValue>): ArtifactPublicationRecord => {
    const pub = mapPublicationRow(row);
    const delta = bufferedAccessDelta(pub.id);
    return delta > 0 ? { ...pub, accessCount: pub.accessCount + delta } : pub;
  };

  const flushAccessBuffer = (publicationId: string, now: number): void => {
    const entry = accessBuffers.get(publicationId);
    if (!entry || entry.delta <= 0) {
      accessBuffers.delete(publicationId);
      return;
    }
    sql.exec(
      `UPDATE tock_artifact_publications SET access_count = access_count + ?, last_accessed_at = ? WHERE id = ?`,
      entry.delta,
      now,
      publicationId,
    );
    accessBuffers.delete(publicationId);
  };

  const bufferAccess = (publicationId: string, now: number): void => {
    const entry = accessBuffers.get(publicationId);
    if (!entry) {
      accessBuffers.set(publicationId, { delta: 1, lastFlush: now });
      return;
    }
    entry.delta += 1;
    if (entry.delta >= ACCESS_FLUSH_DELTA || now - entry.lastFlush >= ACCESS_FLUSH_INTERVAL_MS) {
      flushAccessBuffer(publicationId, now);
    }
  };

  const createPublication = Effect.fn("ArtifactLiveStore.createPublication")(function* (input: {
    readonly artifactId: string
    readonly revisionId?: string
    readonly title?: string
    readonly refreshMode?: ArtifactRefreshMode
    readonly mode?: ArtifactPublicationMode
    readonly submitCollections?: readonly string[]
    readonly readCollections?: readonly string[]
    readonly wakeAgent?: boolean
    readonly projections?: readonly ArtifactDatasetProjection[]
    readonly allowRemix?: boolean
    readonly allowDownload?: boolean
    readonly expiresAt?: number | null
  }) {
    const artifact = yield* artifacts.get(input.artifactId);
    if (!artifact || artifact.lifecycle === "deleted") {
      return { ok: false as const, error: "artifact_not_found" };
    }
    const rev = yield* artifacts.getRevision(artifact.id, input.revisionId);
    if (!rev) {
      return { ok: false as const, error: "revision_not_found" };
    }
    const now = yield* Clock.currentTimeMillis;
    const pubId = yield* nextId("pub");
    const secret = yield* nextSecret();
    const secretHash = yield* Effect.promise(() => sha256Hex(secret));
    const refreshMode = input.refreshMode ?? "frozen";
    const mode: ArtifactPublicationMode = input.mode === "submit" ? "submit" : "view";
    const submitCollections = mode === "submit" ? normalizeCollections(input.submitCollections) : [];
    const readCollections = normalizeCollections(input.readCollections);
    const wakeAgent = mode === "submit" && Boolean(input.wakeAgent);
    const projections = input.projections ?? [];

    const allDatasets = yield* listDatasets(artifact.id);
    const datasetBySlot = new Map(allDatasets.map((d) => [d.slot, d]));
    const frozenDatasets: Record<string, { readonly sequence: number; readonly snapshot: unknown; readonly updatedAt: number }> = {};
    for (const proj of projections) {
      const ds = datasetBySlot.get(proj.slot);
      if (ds) {
        frozenDatasets[proj.slot] = {
          sequence: ds.sequence,
          snapshot: projectDatasetValue(ds.snapshot, proj.allowedFields),
          updatedAt: ds.updatedAt,
        };
      }
    }

    const projectionsJson = yield* encodeJson(projections);
    const frozenDatasetsJson = yield* encodeJson(frozenDatasets);
    const submitCollectionsJson = yield* encodeJson(submitCollections);
    const readCollectionsJson = yield* encodeJson(readCollections);
    sql.exec(
      `INSERT INTO tock_artifact_publications (
        id, artifact_id, revision_id, title, refresh_mode, mode, submit_collections_json, read_collections_json,
        wake_agent, projections_json, frozen_datasets_json, secret_hash, allow_remix, allow_download,
        expires_at, revoked_at, revocation_epoch, access_count, last_accessed_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 0, NULL, ?)`,
      pubId,
      artifact.id,
      rev.id,
      input.title?.trim() || artifact.title,
      refreshMode,
      mode,
      submitCollectionsJson,
      readCollectionsJson,
      wakeAgent ? 1 : 0,
      projectionsJson,
      frozenDatasetsJson,
      secretHash,
      input.allowRemix ? 1 : 0,
      input.allowDownload ? 1 : 0,
      input.expiresAt ?? null,
      now,
    );

    yield* appendEvent(artifact.id, "publication", { kind: "publication", publicationId: pubId, action: "created" }, null, now);
    const row = sql.exec(`SELECT * FROM tock_artifact_publications WHERE id = ?`, pubId).toArray()[0]!;
    return { ok: true as const, publication: mapPublicationWithBufferedAccess(row), secret };
  });

  const getPublication = Effect.fn("ArtifactLiveStore.getPublication")((publicationId: string) =>
    Effect.sync((): ArtifactPublicationRecord | undefined => {
      ensureArtifactTablesOnce(sql);
      const row = sql.exec(`SELECT * FROM tock_artifact_publications WHERE id = ?`, publicationId).toArray()[0];
      return row ? mapPublicationWithBufferedAccess(row) : undefined;
    }),
  );

  const listPublications = Effect.fn("ArtifactLiveStore.listPublications")((artifactId: string) =>
    Effect.sync((): readonly ArtifactPublicationRecord[] => {
      ensureArtifactTablesOnce(sql);
      return sql
        .exec(`SELECT * FROM tock_artifact_publications WHERE artifact_id = ? ORDER BY created_at DESC`, artifactId)
        .toArray()
        .map(mapPublicationWithBufferedAccess);
    }),
  );

  const revokePublication = Effect.fn("ArtifactLiveStore.revokePublication")(function* (publicationId: string) {
    ensureArtifactTablesOnce(sql);
    const row = sql.exec(`SELECT artifact_id, revoked_at FROM tock_artifact_publications WHERE id = ?`, publicationId).toArray()[0];
    if (!row || row.revoked_at !== null) return false;
    const now = yield* Clock.currentTimeMillis;
    sql.exec(
      `UPDATE tock_artifact_publications SET revoked_at = ?, revocation_epoch = revocation_epoch + 1 WHERE id = ?`,
      now,
      publicationId,
    );
    yield* appendEvent(String(row.artifact_id), "publication", { kind: "publication", publicationId, action: "revoked" }, null, now);
    return true;
  });

  const rotatePublicationSecret = Effect.fn("ArtifactLiveStore.rotatePublicationSecret")(function* (publicationId: string) {
    ensureArtifactTablesOnce(sql);
    const row = sql.exec(`SELECT artifact_id, revoked_at FROM tock_artifact_publications WHERE id = ?`, publicationId).toArray()[0];
    if (!row || row.revoked_at !== null) return { ok: false as const, error: "publication_unavailable" };
    const now = yield* Clock.currentTimeMillis;
    const secret = yield* nextSecret();
    const secretHash = yield* Effect.promise(() => sha256Hex(secret));
    sql.exec(
      `UPDATE tock_artifact_publications SET secret_hash = ?, revocation_epoch = revocation_epoch + 1 WHERE id = ?`,
      secretHash,
      publicationId,
    );
    yield* appendEvent(String(row.artifact_id), "publication", { kind: "publication", publicationId, action: "rotated" }, null, now);
    return { ok: true as const, secret };
  });

  const verifyPublicationSecret = Effect.fn("ArtifactLiveStore.verifyPublicationSecret")(function* (
    publicationId: string,
    secret: string,
  ): Effect.fn.Return<ArtifactPublicationRecord | null> {
    if (!secret.trim()) return null;
    ensureArtifactTablesOnce(sql);
    const row = sql.exec(`SELECT * FROM tock_artifact_publications WHERE id = ?`, publicationId).toArray()[0];
    if (!row || row.revoked_at !== null) return null;
    const now = yield* Clock.currentTimeMillis;
    if (row.expires_at !== null && row.expires_at !== undefined && now > Number(row.expires_at)) return null;
    const suppliedHash = yield* Effect.promise(() => sha256Hex(secret));
    if (!constantTimeEqual(suppliedHash, String(row.secret_hash))) return null;
    const pub = mapPublicationWithBufferedAccess(row);
    const artifact = yield* artifacts.get(pub.artifactId);
    if (!artifact || artifact.lifecycle === "deleted") return null;
    return pub;
  });

  const checkPublicSubmitRateLimit = Effect.fn("ArtifactLiveStore.checkPublicSubmitRateLimit")(function* (
    publicationId: string,
    clientIp: string,
    limits?: Partial<PublicSubmitRateLimitConfig>,
  ): Effect.fn.Return<PublicRateLimitCheckResult> {
    ensureArtifactTablesOnce(sql);
    const windowMs = Math.max(1_000, Math.floor(limits?.windowMs ?? DEFAULT_PUBLIC_SUBMIT_RATE_LIMITS.windowMs));
    const maxPerIp = Math.max(1, Math.floor(limits?.maxPerIp ?? DEFAULT_PUBLIC_SUBMIT_RATE_LIMITS.maxPerIp));
    const maxPerPublication = Math.max(
      1,
      Math.floor(limits?.maxPerPublication ?? DEFAULT_PUBLIC_SUBMIT_RATE_LIMITS.maxPerPublication),
    );
    const now = yield* Clock.currentTimeMillis;
    const cutoff = now - windowMs;
    const ipHash = yield* Effect.promise(() => sha256Hex(clientIp.trim() || "unknown"));
    const ipBucket = `ip:${ipHash.slice(0, 32)}`;
    const pubBucket = "pub";
    const cache = rateLimitBucketsFor(sql);

    const getBucketEntry = (bucket: string): RateLimitBucketEntry => {
      const key = `${publicationId}\u0000${bucket}`;
      let entry = cache.get(key);
      if (entry) {
        // Refresh LRU position on every access.
        cache.delete(key);
        cache.set(key, entry);
      } else {
        const rows = sql
          .exec<{ created_at: number }>(
            `SELECT created_at FROM tock_artifact_pub_rate_limits
             WHERE publication_id = ? AND bucket_key = ? AND created_at > ?
             ORDER BY created_at ASC`,
            publicationId,
            bucket,
            cutoff,
          )
          .toArray();
        entry = {
          timestamps: rows.map((row) => Number(row.created_at)),
          lastPrunedAt: rateLimitPrunedAtFor(sql).get(publicationId) ?? 0,
          hydrated: true,
        };
        if (cache.size >= MAX_RATE_LIMIT_BUCKETS) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey !== undefined) cache.delete(oldestKey);
        }
        cache.set(key, entry);
      }
      // Drop timestamps that have fallen out of the current sliding window in memory.
      let expired = 0;
      while (expired < entry.timestamps.length && entry.timestamps[expired]! <= cutoff) expired += 1;
      if (expired > 0) entry.timestamps.splice(0, expired);
      return entry;
    };

    const retryAfterFor = (entry: RateLimitBucketEntry, limit: number): number | null => {
      if (entry.timestamps.length < limit) return null;
      const oldest = entry.timestamps[0]!;
      return Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    };

    const ipEntry = getBucketEntry(ipBucket);
    const ipRetry = retryAfterFor(ipEntry, maxPerIp);
    if (ipRetry !== null) {
      return { allowed: false, scope: "ip", retryAfterSeconds: ipRetry };
    }
    const pubEntry = getBucketEntry(pubBucket);
    const pubRetry = retryAfterFor(pubEntry, maxPerPublication);
    if (pubRetry !== null) {
      return { allowed: false, scope: "publication", retryAfterSeconds: pubRetry };
    }

    // Throttle housekeeping deletes per publication; hydrated buckets already ignore expired rows.
    const prunedAtByPublication = rateLimitPrunedAtFor(sql);
    const lastPrunedAt = prunedAtByPublication.get(publicationId);
    if (lastPrunedAt === undefined || now - lastPrunedAt >= RATE_LIMIT_PRUNE_INTERVAL_MS) {
      sql.exec(
        `DELETE FROM tock_artifact_pub_rate_limits WHERE publication_id = ? AND created_at <= ?`,
        publicationId,
        cutoff,
      );
      prunedAtByPublication.set(publicationId, now);
      ipEntry.lastPrunedAt = now;
      pubEntry.lastPrunedAt = now;
    }

    const appendTimestamp = (entry: RateLimitBucketEntry): void => {
      const last = entry.timestamps[entry.timestamps.length - 1];
      entry.timestamps.push(now);
      if (last !== undefined && last > now) entry.timestamps.sort((a, b) => a - b);
    };
    appendTimestamp(ipEntry);
    appendTimestamp(pubEntry);

    sql.exec(
      `INSERT INTO tock_artifact_pub_rate_limits (publication_id, bucket_key, created_at) VALUES (?, ?, ?), (?, ?, ?)`,
      publicationId,
      ipBucket,
      now,
      publicationId,
      pubBucket,
      now,
    );
    return { allowed: true };
  });

  const resolvePublication = Effect.fn("ArtifactLiveStore.resolvePublication")(function* (
    publicationId: string,
    secret: string,
  ): Effect.fn.Return<(ArtifactPublicPayload & { readonly revocationEpoch: number }) | null> {
    if (!secret.trim()) return null;
    ensureArtifactTablesOnce(sql);
    const row = sql.exec(`SELECT * FROM tock_artifact_publications WHERE id = ?`, publicationId).toArray()[0];
    if (!row || row.revoked_at !== null) return null;
    const now = yield* Clock.currentTimeMillis;
    if (row.expires_at !== null && row.expires_at !== undefined && now > Number(row.expires_at)) return null;

    const suppliedHash = yield* Effect.promise(() => sha256Hex(secret));
    if (!constantTimeEqual(suppliedHash, String(row.secret_hash))) return null;

    const pub = mapPublicationRow(row);
    const artifact = yield* artifacts.get(pub.artifactId);
    if (!artifact || artifact.lifecycle === "deleted") return null;

    const targetRevisionId = pub.refreshMode === "follow_releases" ? undefined : pub.revisionId;
    const rev = yield* artifacts.getRevision(pub.artifactId, targetRevisionId);
    if (!rev) return null;

    let datasets: Record<string, { readonly sequence: number; readonly snapshot: unknown; readonly updatedAt: number }>;
    if (pub.refreshMode === "frozen") {
      datasets = parseJsonSafe(row.frozen_datasets_json, {});
    } else {
      datasets = {};
      const liveDatasets = yield* listDatasets(pub.artifactId);
      const bySlot = new Map(liveDatasets.map((d) => [d.slot, d]));
      for (const proj of pub.projections) {
        const ds = bySlot.get(proj.slot);
        if (ds) {
          datasets[proj.slot] = {
            sequence: ds.sequence,
            snapshot: projectDatasetValue(ds.snapshot, proj.allowedFields),
            updatedAt: ds.updatedAt,
          };
        }
      }
    }

    bufferAccess(publicationId, now);

    return {
      publicationId: pub.id,
      artifactId: pub.artifactId,
      revisionId: rev.id,
      revisionNumber: rev.revisionNumber,
      title: pub.title,
      refreshMode: pub.refreshMode,
      mode: pub.mode,
      submitCollections: pub.submitCollections,
      readCollections: pub.readCollections,
      manifest: {
        ...rev.manifest,
        permissions: {
          stateScopes: [],
          datasets: pub.projections.map((p) => p.slot),
          actions: [],
          export: pub.allowDownload,
        },
      },
      files: rev.files,
      datasets,
      allowRemix: pub.allowRemix,
      allowDownload: pub.allowDownload,
      publishedAt: pub.createdAt,
      revocationEpoch: pub.revocationEpoch,
    };
  });

  return {
    createPublication,
    getPublication,
    listPublications,
    revokePublication,
    rotatePublicationSecret,
    verifyPublicationSecret,
    checkPublicSubmitRateLimit,
    resolvePublication,
  };
}
