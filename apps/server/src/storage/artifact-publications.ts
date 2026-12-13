import {
  projectDatasetValue,
  type ArtifactDatasetProjection,
  type ArtifactDatasetRecord,
  type ArtifactEventKind,
  type ArtifactEventPayload,
  type ArtifactPublicPayload,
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

  const createPublication = Effect.fn("ArtifactLiveStore.createPublication")(function* (input: {
    readonly artifactId: string
    readonly revisionId?: string
    readonly title?: string
    readonly refreshMode?: ArtifactRefreshMode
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
    sql.exec(
      `INSERT INTO tock_artifact_publications (
        id, artifact_id, revision_id, title, refresh_mode, projections_json, frozen_datasets_json,
        secret_hash, allow_remix, allow_download, expires_at, revoked_at, revocation_epoch,
        access_count, last_accessed_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 0, NULL, ?)`,
      pubId,
      artifact.id,
      rev.id,
      input.title?.trim() || artifact.title,
      refreshMode,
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
    return { ok: true as const, publication: mapPublicationRow(row), secret };
  });

  const getPublication = Effect.fn("ArtifactLiveStore.getPublication")((publicationId: string) =>
    Effect.sync((): ArtifactPublicationRecord | undefined => {
      ensureArtifactTablesOnce(sql);
      const row = sql.exec(`SELECT * FROM tock_artifact_publications WHERE id = ?`, publicationId).toArray()[0];
      return row ? mapPublicationRow(row) : undefined;
    }),
  );

  const listPublications = Effect.fn("ArtifactLiveStore.listPublications")((artifactId: string) =>
    Effect.sync((): readonly ArtifactPublicationRecord[] => {
      ensureArtifactTablesOnce(sql);
      return sql
        .exec(`SELECT * FROM tock_artifact_publications WHERE artifact_id = ? ORDER BY created_at DESC`, artifactId)
        .toArray()
        .map(mapPublicationRow);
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

  const resolvePublication = Effect.fn("ArtifactLiveStore.resolvePublication")(function* (
    publicationId: string,
    secret: string,
  ): Effect.fn.Return<ArtifactPublicPayload | null> {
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

    sql.exec(
      `UPDATE tock_artifact_publications SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?`,
      now,
      publicationId,
    );

    return {
      publicationId: pub.id,
      artifactId: pub.artifactId,
      revisionId: rev.id,
      title: pub.title,
      refreshMode: pub.refreshMode,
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
    };
  });

  return {
    createPublication,
    getPublication,
    listPublications,
    revokePublication,
    rotatePublicationSecret,
    resolvePublication,
  };
}
