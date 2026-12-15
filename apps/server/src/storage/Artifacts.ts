import {
  ARTIFACT_LIMITS,
  ARTIFACT_RUNTIME_VERSION,
  normalizeArtifactPath,
  type ArtifactFileMap,
  type ArtifactLayoutHint,
  type ArtifactLibraryItem,
  type ArtifactLifecycle,
  type ArtifactManifest,
  type ArtifactPatchOp,
  type ArtifactProvenance,
  type ArtifactRecord,
  type ArtifactRevisionDetail,
  type ArtifactRevisionSummary,
  type ArtifactStateEntry,
  type ArtifactStatePatchResult,
  type ArtifactStateScope,
} from "@kiko/protocol/artifacts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { bytesToHex, sha256Hex, toBytes } from "../lib/crypto.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { encodeJson } from "../platform/Json.js";
import { extractServerExportedActions } from "./artifact-esm-scan.js";
import {
  mapArtifactRow,
  mapRevisionSummary,
  mediaTypeOf,
  parseJsonSafe,
  type ArtifactBackupBundle,
  type ArtifactCommitResult,
} from "./artifact-mappers.js";
import { ensureArtifactTablesOnce } from "./artifact-schema.js";
import { makeArtifactStateAndLibraryOps } from "./artifact-state-library.js";
import { applyArtifactPatchOps, validateArtifactDraft } from "./artifact-validator.js";

export type { ArtifactBackupBundle, ArtifactCommitResult };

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

export class Artifacts extends Context.Service<
  Artifacts,
  {
    readonly create: (input: {
      readonly id?: string
      readonly title: string
      readonly description?: string
      readonly sourceThreadId?: string | null
      readonly provenance?: ArtifactProvenance | null
      readonly entry?: string
      readonly layout?: ArtifactLayoutHint
      readonly manifest?: Partial<ArtifactManifest>
      readonly files: ArtifactFileMap
      readonly author?: string
      readonly reason?: string
    }) => Effect.Effect<ArtifactCommitResult>;
    readonly get: (artifactId: string) => Effect.Effect<ArtifactRecord | undefined>;
    readonly list: (opts?: {
      readonly lifecycle?: ArtifactLifecycle | "all"
      readonly threadId?: string | null
      readonly query?: string
      readonly limit?: number
    }) => Effect.Effect<readonly ArtifactRecord[]>;
    readonly getRevision: (
      artifactId: string,
      revisionId?: string,
    ) => Effect.Effect<ArtifactRevisionDetail | undefined>;
    readonly getRevisionLocators: (
      artifactId: string,
      version?: string,
    ) => Effect.Effect<ArtifactRevisionLocators | undefined>;
    readonly listRevisions: (artifactId: string, limit?: number) => Effect.Effect<readonly ArtifactRevisionSummary[]>;
    readonly patch: (input: {
      readonly artifactId: string
      readonly expectedRevisionNumber?: number
      readonly ops: readonly ArtifactPatchOp[]
      readonly manifestPatch?: Partial<ArtifactManifest>
      readonly author?: string
      readonly reason?: string
    }) => Effect.Effect<ArtifactCommitResult>;
    readonly restoreRevision: (input: {
      readonly artifactId: string
      readonly targetRevisionId: string
      readonly author?: string
      readonly reason?: string
    }) => Effect.Effect<ArtifactCommitResult>;
    readonly setLifecycle: (artifactId: string, lifecycle: ArtifactLifecycle) => Effect.Effect<ArtifactRecord | undefined>;
    readonly getState: (
      artifactId: string,
      scope: ArtifactStateScope,
      principal?: string,
    ) => Effect.Effect<ArtifactStateEntry>;
    readonly patchState: (input: {
      readonly artifactId: string
      readonly scope: ArtifactStateScope
      readonly principal?: string
      readonly value: unknown
      readonly expectedVersion?: number
    }) => Effect.Effect<ArtifactStatePatchResult>;
    readonly setPin: (artifactId: string, pinned: boolean, pinOrder?: number | null) => Effect.Effect<ArtifactLibraryItem>;
    readonly markOpened: (artifactId: string, lastView?: string | null) => Effect.Effect<ArtifactLibraryItem>;
    readonly listLibrary: () => Effect.Effect<readonly ArtifactLibraryItem[]>;
    readonly exportBackup: () => Effect.Effect<ArtifactBackupBundle>;
  }
>()("@kiko/server/storage/Artifacts") {}

const make = Effect.gen(function* () {
  const { sql } = yield* DoStorage;
  const env = yield* DoEnv;
  const random = yield* SecureRandom.SecureRandom;

  const ensure = () => ensureArtifactTablesOnce(sql);

  const nextId = (prefix: string) =>
    random.randomBytes(10).pipe(Effect.map((bytes) => `${prefix}_${bytesToHex(bytes)}`));

  const nextEventSeq = (artifactId: string): number => {
    const row = sql
      .exec<{ max_seq: number | null }>(`SELECT MAX(seq) AS max_seq FROM tock_artifact_events WHERE artifact_id = ?`, artifactId)
      .toArray()[0];
    return Number(row?.max_seq ?? 0) + 1;
  };

  const stateAndLib = makeArtifactStateAndLibraryOps(sql, nextEventSeq);

  const stageFileBlobs = (files: ArtifactFileMap, now: number) =>
    Effect.promise(async () => {
      const normalizedMap: Record<string, string> = {};
      const digestMap: Record<string, string> = {};
      for (const [rawPath, content] of Object.entries(files)) {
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
          if (env.FILES && byteLen >= R2_BLOB_THRESHOLD_BYTES) {
            r2Key = `artifacts/blobs/${digest}`;
            await env.FILES.put(r2Key, content, { httpMetadata: { contentType: mediaTypeOf(path) } });
            inlineContent = null;
          }
          sql.exec(
            `INSERT OR IGNORE INTO tock_artifact_blobs (digest, bytes, media_type, r2_key, inline_content, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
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
  const blobCache = new Map<string, { readonly content: string; readonly bytes: number }>();
  let blobCacheBytes = 0;
  const inFlightBlobs = new Map<string, Promise<string>>();

  const cacheGetBlob = (digest: string): string | undefined => {
    const cached = blobCache.get(digest);
    if (!cached) return undefined;
    blobCache.delete(digest);
    blobCache.set(digest, cached);
    return cached.content;
  };

  const cacheSetBlob = (digest: string, content: string) => {
    const bytes = toBytes(content).byteLength;
    if (bytes > BLOB_CACHE_MAX_BYTES) return;
    const existing = blobCache.get(digest);
    if (existing) {
      blobCache.delete(digest);
      blobCacheBytes -= existing.bytes;
    }
    blobCache.set(digest, { content, bytes });
    blobCacheBytes += bytes;
    while (blobCache.size > BLOB_CACHE_MAX_ENTRIES || blobCacheBytes > BLOB_CACHE_MAX_BYTES) {
      const oldest = blobCache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = blobCache.get(oldest);
      blobCache.delete(oldest);
      if (evicted) blobCacheBytes -= evicted.bytes;
    }
    if (blobCacheBytes < 0) blobCacheBytes = 0;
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
        content = String(blobRow.inline_content);
      } else if (blobRow?.r2_key && env.FILES) {
        const obj = await env.FILES.get(String(blobRow.r2_key));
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

  const get = Effect.fn("Artifacts.get")((artifactId: string) =>
    Effect.sync((): ArtifactRecord | undefined => {
      ensure();
      const row = sql.exec(`SELECT * FROM tock_artifacts WHERE id = ?`, artifactId).toArray()[0];
      return row ? mapArtifactRow(row) : undefined;
    }),
  );

  const list = Effect.fn("Artifacts.list")(
    (opts?: {
      readonly lifecycle?: ArtifactLifecycle | "all"
      readonly threadId?: string | null
      readonly query?: string
      readonly limit?: number
    }) =>
      Effect.sync((): readonly ArtifactRecord[] => {
        ensure();
        const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? 50)));
        const where: string[] = [];
        const params: unknown[] = [];
        const lifecycle = opts?.lifecycle ?? "active";
        if (lifecycle !== "all") {
          where.push("lifecycle = ?");
          params.push(lifecycle);
        }
        if (opts?.threadId) {
          where.push("source_thread_id = ?");
          params.push(opts.threadId);
        }
        if (opts?.query?.trim()) {
          where.push("(title LIKE ? OR description LIKE ?)");
          const q = `%${opts.query.trim()}%`;
          params.push(q, q);
        }
        const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
        return sql
          .exec(`SELECT * FROM tock_artifacts ${clause} ORDER BY updated_at DESC LIMIT ?`, ...params, limit)
          .toArray()
          .map(mapArtifactRow);
      }),
  );

  const getRevision = Effect.fn("Artifacts.getRevision")((artifactId: string, revisionId?: string) =>
    Effect.gen(function* () {
      let targetRevId = revisionId;
      if (!targetRevId) {
        const artifact = yield* get(artifactId);
        if (!artifact?.activeRevisionId) return undefined;
        targetRevId = artifact.activeRevisionId;
      }
      const row = sql
        .exec(`SELECT * FROM tock_artifact_revisions WHERE artifact_id = ? AND id = ?`, artifactId, targetRevId)
        .toArray()[0];
      if (!row) return undefined;
      const summary = mapRevisionSummary(row);
      const manifest = parseJsonSafe<ArtifactManifest>(row.manifest_json, {
        entry: summary.entry,
        runtimeVersion: summary.runtimeVersion,
        title: artifactId,
        permissions: { stateScopes: ["personal"], datasets: [], actions: [] },
      });
      const files = yield* hydrateFilesFromDigests(String(row.files_json));
      return { ...summary, manifest, files };
    }),
  );

  const getRevisionLocators = Effect.fn("Artifacts.getRevisionLocators")(
    (artifactId: string, version?: string) =>
      Effect.gen(function* () {
        ensure();
        let targetRevRef = version;
        if (!targetRevRef) {
          const artifact = yield* get(artifactId);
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
        const manifest = parseJsonSafe<ArtifactManifest>(row.manifest_json, {
          entry: summary.entry,
          runtimeVersion: summary.runtimeVersion,
          title: artifactId,
          permissions: { stateScopes: ["personal"], datasets: [], actions: [] },
        });
        const parsed = parseJsonSafe<Record<string, string>>(String(row.files_json), {});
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
                inlineContent: hasInline ? String(blobRow.inline_content) : null,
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
        return { ...summary, manifest, files };
      }),
  );

  const listRevisions = Effect.fn("Artifacts.listRevisions")((artifactId: string, limit = 30) =>
    Effect.sync((): readonly ArtifactRevisionSummary[] => {
      ensure();
      const clamped = Math.max(1, Math.min(100, Math.floor(limit)));
      return sql
        .exec(
          `SELECT id, artifact_id, revision_number, parent_revision_id, manifest_digest, entry, runtime_version, author, reason, file_count, total_bytes, created_at
           FROM tock_artifact_revisions WHERE artifact_id = ? ORDER BY revision_number DESC LIMIT ?`,
          artifactId,
          clamped,
        )
        .toArray()
        .map(mapRevisionSummary);
    }),
  );

  const commitNewRevision = Effect.fn("Artifacts.commitNewRevision")(function* (input: {
    readonly artifact: ArtifactRecord
    readonly isNewArtifact: boolean
    readonly expectedRevisionNumber?: number
    readonly manifest: ArtifactManifest
    readonly files: ArtifactFileMap
    readonly author: string
    readonly reason: string
  }) {
    ensure();
    if (
      !input.isNewArtifact &&
      input.expectedRevisionNumber !== undefined &&
      input.artifact.revisionNumber !== input.expectedRevisionNumber
    ) {
      const conflict: ArtifactCommitResult = {
        ok: false,
        error: "conflict",
        message: `Revision conflict: expected revision ${input.expectedRevisionNumber}, current is ${input.artifact.revisionNumber}.`,
        currentRevisionNumber: input.artifact.revisionNumber,
      };
      return conflict;
    }

    const validation = validateArtifactDraft(input.manifest, input.files);
    if (!validation.ok) {
      const invalid: ArtifactCommitResult = {
        ok: false,
        error: "validation_failed",
        message: `Artifact failed static validation (${validation.issues.length} issue${validation.issues.length === 1 ? "" : "s"}).`,
        issues: validation.issues,
      };
      return invalid;
    }

    const now = yield* Clock.currentTimeMillis;
    const revId = yield* nextId("rev");
    const { normalizedMap, digestMap } = yield* stageFileBlobs(input.files, now);
    const storedRefs: Record<string, string> = {};
    for (const [path, digest] of Object.entries(digestMap)) {
      storedRefs[path] = `sha256:${digest}`;
    }

    const nextRevNumber = input.artifact.revisionNumber + 1;
    const manifestJson = yield* encodeJson(input.manifest);
    const filesJson = yield* encodeJson(storedRefs);
    const provenanceJson = input.artifact.provenance ? yield* encodeJson(input.artifact.provenance) : null;
    const revEventJson = yield* encodeJson({
      kind: "revision",
      revisionId: revId,
      revisionNumber: nextRevNumber,
      title: input.manifest.title,
      author: input.author,
      reason: input.reason,
    });
    const manifestDigest = yield* Effect.promise(() => sha256Hex(`${manifestJson}\n${filesJson}`));
    const seq = nextEventSeq(input.artifact.id);
    const entry = normalizeArtifactPath(input.manifest.entry) ?? input.manifest.entry;

    if (input.isNewArtifact) {
      sql.exec(
        `INSERT INTO tock_artifacts (
          id, title, description, source_thread_id, provenance_json, draft_revision_id, active_revision_id,
          revision_number, lifecycle, runtime_version, layout, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
        input.artifact.id,
        input.manifest.title,
        input.manifest.description ?? "",
        input.artifact.sourceThreadId,
        provenanceJson,
        revId,
        revId,
        nextRevNumber,
        input.manifest.runtimeVersion,
        input.manifest.layout ?? "auto",
        now,
        now,
      );
    } else {
      const latestRow = sql
        .exec<{ revision_number: number }>(
          `SELECT revision_number FROM tock_artifacts WHERE id = ?`,
          input.artifact.id,
        )
        .toArray()[0];
      if (!latestRow || Number(latestRow.revision_number) !== input.artifact.revisionNumber) {
        const conflict: ArtifactCommitResult = {
          ok: false,
          error: "conflict",
          message: `Revision conflict: concurrent update moved revision from ${input.artifact.revisionNumber} to ${latestRow ? Number(latestRow.revision_number) : "unknown"}.`,
          currentRevisionNumber: latestRow ? Number(latestRow.revision_number) : input.artifact.revisionNumber,
        };
        return conflict;
      }
      sql.exec(
        `UPDATE tock_artifacts
         SET title = ?, description = ?, draft_revision_id = ?, active_revision_id = ?,
             revision_number = ?, lifecycle = 'active', runtime_version = ?, layout = ?, updated_at = ?
         WHERE id = ? AND revision_number = ?`,
        input.manifest.title,
        input.manifest.description ?? "",
        revId,
        revId,
        nextRevNumber,
        input.manifest.runtimeVersion,
        input.manifest.layout ?? input.artifact.layout,
        now,
        input.artifact.id,
        input.artifact.revisionNumber,
      );
    }

    sql.exec(
      `INSERT INTO tock_artifact_revisions (
        id, artifact_id, revision_number, parent_revision_id, manifest_digest, manifest_json,
        files_json, entry, runtime_version, author, reason, file_count, total_bytes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      revId,
      input.artifact.id,
      nextRevNumber,
      input.artifact.activeRevisionId,
      manifestDigest,
      manifestJson,
      filesJson,
      entry,
      input.manifest.runtimeVersion,
      input.author,
      input.reason,
      validation.fileCount,
      validation.totalBytes,
      now,
    );

    sql.exec(
      `INSERT INTO tock_artifact_events (artifact_id, seq, kind, payload_json, cause_id, created_at)
       VALUES (?, ?, 'revision', ?, NULL, ?)`,
      input.artifact.id,
      seq,
      revEventJson,
      now,
    );
    if (seq > ARTIFACT_LIMITS.maxEventWindow) {
      sql.exec(
        `DELETE FROM tock_artifact_events WHERE artifact_id = ? AND seq <= ?`,
        input.artifact.id,
        seq - ARTIFACT_LIMITS.maxEventWindow,
      );
    }

    const updatedArtifact: ArtifactRecord = {
      ...input.artifact,
      title: input.manifest.title,
      description: input.manifest.description ?? "",
      draftRevisionId: revId,
      activeRevisionId: revId,
      revisionNumber: nextRevNumber,
      lifecycle: "active",
      runtimeVersion: input.manifest.runtimeVersion,
      layout: input.manifest.layout ?? input.artifact.layout,
      createdAt: input.isNewArtifact ? now : input.artifact.createdAt,
      updatedAt: now,
    };

    const revision: ArtifactRevisionDetail = {
      id: revId,
      artifactId: input.artifact.id,
      revisionNumber: nextRevNumber,
      parentRevisionId: input.artifact.activeRevisionId,
      manifestDigest,
      entry,
      runtimeVersion: input.manifest.runtimeVersion,
      author: input.author,
      reason: input.reason,
      fileCount: validation.fileCount,
      totalBytes: validation.totalBytes,
      createdAt: now,
      manifest: input.manifest,
      files: normalizedMap,
    };

    const okResult: ArtifactCommitResult = { ok: true, artifact: updatedArtifact, revision, eventSeq: seq };
    return okResult;
  });

  const create = Effect.fn("Artifacts.create")(function* (input: {
    readonly id?: string
    readonly title: string
    readonly description?: string
    readonly sourceThreadId?: string | null
    readonly provenance?: ArtifactProvenance | null
    readonly entry?: string
    readonly layout?: ArtifactLayoutHint
    readonly manifest?: Partial<ArtifactManifest>
    readonly files: ArtifactFileMap
    readonly author?: string
    readonly reason?: string
  }) {
    const id = input.id?.trim() || (yield* nextId("art"));
    const existing = yield* get(id);
    const now = yield* Clock.currentTimeMillis;

    const entry = input.entry ?? input.manifest?.entry ?? "app.js";
    const serverEntry = normalizeArtifactPath(input.manifest?.serverEntry ?? "server.js");
    const serverSource = serverEntry ? input.files[serverEntry] ?? input.files[`./${serverEntry}`] : undefined;
    const serverActions = serverSource ? extractServerExportedActions(serverSource).names : [];
    const rawPerms = input.manifest?.permissions;
    const mergedDatasets = Array.from(
      new Set([
        ...(Array.isArray(rawPerms?.datasets) ? rawPerms.datasets : []),
        ...(input.manifest?.datasets?.map((d) => d.slot) ?? []),
      ]),
    );
    const mergedActions = Array.from(
      new Set([
        ...(Array.isArray(rawPerms?.actions) ? rawPerms.actions : []),
        ...(input.manifest?.actions?.map((a) => a.name) ?? []),
        ...serverActions,
      ]),
    );
    const manifest: ArtifactManifest = {
      entry,
      ...(input.manifest?.serverEntry ? { serverEntry: input.manifest.serverEntry } : {}),
      ...(input.manifest?.slug ? { slug: input.manifest.slug } : {}),
      runtimeVersion: input.manifest?.runtimeVersion ?? ARTIFACT_RUNTIME_VERSION,
      title: input.title.trim(),
      description: input.description ?? input.manifest?.description,
      layout: input.layout ?? input.manifest?.layout ?? "auto",
      datasets: input.manifest?.datasets,
      actions: input.manifest?.actions,
      ...(input.manifest?.allowedMcp ? { allowedMcp: input.manifest.allowedMcp } : {}),
      ...(input.manifest?.triggers ? { triggers: input.manifest.triggers } : {}),
      ...(input.manifest?.requirements ? { requirements: input.manifest.requirements } : {}),
      permissions: {
        stateScopes: Array.isArray(rawPerms?.stateScopes) ? rawPerms.stateScopes : ["personal"],
        datasets: mergedDatasets,
        actions: mergedActions,
        ...(rawPerms?.filesPick !== undefined ? { filesPick: rawPerms.filesPick } : {}),
        ...(rawPerms?.export !== undefined ? { export: rawPerms.export } : {}),
        ...(rawPerms?.navigate !== undefined ? { navigate: rawPerms.navigate } : {}),
      },
    };

    const baseArtifact: ArtifactRecord = existing ?? {
      id,
      title: manifest.title,
      description: manifest.description ?? "",
      sourceThreadId: input.sourceThreadId ?? null,
      provenance: input.provenance ?? { kind: "prompt", sourceThreadId: input.sourceThreadId ?? undefined },
      draftRevisionId: null,
      activeRevisionId: null,
      revisionNumber: 0,
      lifecycle: "active",
      runtimeVersion: manifest.runtimeVersion,
      layout: manifest.layout ?? "auto",
      createdAt: now,
      updatedAt: now,
    };

    return yield* commitNewRevision({
      artifact: baseArtifact,
      isNewArtifact: !existing,
      manifest,
      files: input.files,
      author: input.author ?? "agent",
      reason: input.reason ?? (existing ? "update" : "create"),
    });
  });

  const patch = Effect.fn("Artifacts.patch")(function* (input: {
    readonly artifactId: string
    readonly expectedRevisionNumber?: number
    readonly ops: readonly ArtifactPatchOp[]
    readonly manifestPatch?: Partial<ArtifactManifest>
    readonly author?: string
    readonly reason?: string
  }) {
    const artifact = yield* get(input.artifactId);
    if (!artifact) {
      return { ok: false, error: "not_found", message: `Artifact not found: ${input.artifactId}` } satisfies ArtifactCommitResult;
    }
    const currentRev = yield* getRevision(artifact.id);
    if (!currentRev) {
      return { ok: false, error: "not_found", message: `Active revision missing for ${input.artifactId}` } satisfies ArtifactCommitResult;
    }
    const applied = applyArtifactPatchOps(currentRev.files, input.ops);
    if (!applied.ok) {
      return { ok: false, error: "patch_failed", message: applied.error } satisfies ArtifactCommitResult;
    }
    const basePerms = input.manifestPatch?.permissions ?? currentRev.manifest.permissions;
    const patchServerEntry = normalizeArtifactPath(
      input.manifestPatch?.serverEntry ?? currentRev.manifest.serverEntry ?? "server.js",
    );
    const patchServerSource = patchServerEntry ? applied.files[patchServerEntry] : undefined;
    const patchServerActions = patchServerSource ? extractServerExportedActions(patchServerSource).names : [];
    const nextDatasets = input.manifestPatch?.datasets ?? currentRev.manifest.datasets;
    const nextActions = input.manifestPatch?.actions ?? currentRev.manifest.actions;
    const nextManifest: ArtifactManifest = {
      ...currentRev.manifest,
      ...input.manifestPatch,
      permissions: {
        ...basePerms,
        datasets: Array.from(new Set([...(basePerms.datasets ?? []), ...(nextDatasets?.map((d) => d.slot) ?? [])])),
        actions: Array.from(
          new Set([...(basePerms.actions ?? []), ...(nextActions?.map((a) => a.name) ?? []), ...patchServerActions]),
        ),
      },
    };
    return yield* commitNewRevision({
      artifact,
      isNewArtifact: false,
      expectedRevisionNumber: input.expectedRevisionNumber,
      manifest: nextManifest,
      files: applied.files,
      author: input.author ?? "agent",
      reason: input.reason ?? "patch",
    });
  });

  const restoreRevision = Effect.fn("Artifacts.restoreRevision")(function* (input: {
    readonly artifactId: string
    readonly targetRevisionId: string
    readonly author?: string
    readonly reason?: string
  }) {
    const artifact = yield* get(input.artifactId);
    if (!artifact) {
      return { ok: false, error: "not_found", message: `Artifact not found: ${input.artifactId}` } satisfies ArtifactCommitResult;
    }
    const targetRev = yield* getRevision(artifact.id, input.targetRevisionId);
    if (!targetRev) {
      return { ok: false, error: "not_found", message: `Revision not found: ${input.targetRevisionId}` } satisfies ArtifactCommitResult;
    }
    return yield* commitNewRevision({
      artifact,
      isNewArtifact: false,
      manifest: targetRev.manifest,
      files: targetRev.files,
      author: input.author ?? "owner",
      reason: input.reason ?? `restore:${targetRev.revisionNumber}`,
    });
  });

  const setLifecycle = Effect.fn("Artifacts.setLifecycle")(function* (
    artifactId: string,
    lifecycle: ArtifactLifecycle,
  ) {
    const artifact = yield* get(artifactId);
    if (!artifact) return undefined;
    const now = yield* Clock.currentTimeMillis;
    sql.exec(`UPDATE tock_artifacts SET lifecycle = ?, updated_at = ? WHERE id = ?`, lifecycle, now, artifactId);
    if (lifecycle === "deleted") {
      sql.exec(
        `UPDATE tock_artifact_publications SET revoked_at = ?, revocation_epoch = revocation_epoch + 1
         WHERE artifact_id = ? AND revoked_at IS NULL`,
        now,
        artifactId,
      );
      sql.exec(
        `UPDATE tock_artifact_bindings SET enabled = 0, paused_reason = 'artifact_deleted', updated_at = ?
         WHERE artifact_id = ?`,
        now,
        artifactId,
      );
    }
    const seq = nextEventSeq(artifactId);
    const lifeEventJson = yield* encodeJson({ kind: "lifecycle", lifecycle });
    sql.exec(
      `INSERT INTO tock_artifact_events (artifact_id, seq, kind, payload_json, cause_id, created_at)
       VALUES (?, ?, 'lifecycle', ?, NULL, ?)`,
      artifactId,
      seq,
      lifeEventJson,
      now,
    );
    if (seq > ARTIFACT_LIMITS.maxEventWindow) {
      sql.exec(
        `DELETE FROM tock_artifact_events WHERE artifact_id = ? AND seq <= ?`,
        artifactId,
        seq - ARTIFACT_LIMITS.maxEventWindow,
      );
    }
    return { ...artifact, lifecycle, updatedAt: now };
  });

  const exportBackup = Effect.fn("Artifacts.exportBackup")(function* () {
    ensure();
    const artifacts = yield* list({ lifecycle: "all", limit: 200 });
    const revisions: ArtifactRevisionDetail[] = [];
    for (const art of artifacts) {
      const rev = yield* getRevision(art.id);
      if (rev) revisions.push(rev);
    }
    const stateRows = sql.exec(`SELECT * FROM tock_artifact_state`).toArray();
    const state: ArtifactStateEntry[] = stateRows.map((row) => ({
      artifactId: String(row.artifact_id),
      scope: row.scope as ArtifactStateScope,
      principal: String(row.principal),
      version: Number(row.version),
      value: parseJsonSafe(row.value_json, null),
      updatedAt: Number(row.updated_at),
    }));
    const library = yield* stateAndLib.listLibrary();
    return { artifacts, revisions, state, library };
  });

  return {
    create,
    get,
    list,
    getRevision,
    getRevisionLocators,
    listRevisions,
    patch,
    restoreRevision,
    setLifecycle,
    ...stateAndLib,
    exportBackup,
  };
});

export const layer = Layer.effect(Artifacts, make);
