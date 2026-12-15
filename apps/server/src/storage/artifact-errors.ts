import type { ArtifactErrorRecord, ArtifactRecord } from "@kiko/protocol/artifacts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { sha256Hex } from "../lib/crypto.js";
import type { Artifacts } from "./Artifacts.js";
import { ensureArtifactTablesOnce } from "./artifact-schema.js";

export const MAX_ARTIFACT_ERRORS_PER_REVISION = 5;

export interface ArtifactErrorReportInput {
  readonly artifactId: string
  readonly revisionId?: string
  readonly revisionNumber?: number
  readonly message: string
  readonly stack?: string | null
  readonly phase?: "load" | "render" | "runtime"
  readonly source?: string
}

export type ArtifactErrorReportResult =
  | {
      readonly ok: true
      readonly accepted: true
      readonly errorRecord: ArtifactErrorRecord
      readonly artifact: ArtifactRecord
    }
  | {
      readonly ok: true
      readonly accepted: false
      readonly duplicate?: true
      readonly ignored?: "stale_revision" | "revision_error_cap_reached"
      readonly currentRevisionNumber?: number
    }
  | {
      readonly ok: false
      readonly error: "artifact_not_found" | "empty_message"
    };

function mapErrorRow(row: Record<string, SqlStorageValue>): ArtifactErrorRecord {
  const phase = row.phase === "load" || row.phase === "render" || row.phase === "runtime" ? row.phase : "runtime";
  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    revisionId: String(row.revision_id),
    revisionNumber: Number(row.revision_number),
    message: String(row.message),
    stack: row.stack ? String(row.stack) : null,
    phase,
    source: String(row.source ?? "runtime"),
    selfHealQueued: Boolean(row.self_heal_queued),
    createdAt: Number(row.created_at),
  };
}

export function makeArtifactErrorOps(deps: {
  readonly sql: SqlStorage
  readonly artifacts: Artifacts["Service"]
  readonly nextId: (prefix: string) => Effect.Effect<string>
}) {
  const { sql, artifacts, nextId } = deps;

  const recordError = Effect.fn("ArtifactErrors.recordError")(function* (
    input: ArtifactErrorReportInput,
  ): Effect.fn.Return<ArtifactErrorReportResult> {
    ensureArtifactTablesOnce(sql);
    const artifact = yield* artifacts.get(input.artifactId);
    if (!artifact || artifact.lifecycle === "deleted") {
      return { ok: false, error: "artifact_not_found" };
    }
    const normalizedMessage = input.message.trim().slice(0, 2000);
    if (!normalizedMessage) {
      return { ok: false, error: "empty_message" };
    }

    let resolvedRevisionId = input.revisionId?.trim() || artifact.activeRevisionId || "";
    let resolvedRevisionNumber = input.revisionNumber;
    if (resolvedRevisionNumber === undefined && input.revisionId?.trim()) {
      const revRow = sql
        .exec<{ revision_number: number }>(
          `SELECT revision_number FROM tock_artifact_revisions WHERE artifact_id = ? AND id = ?`,
          artifact.id,
          input.revisionId.trim(),
        )
        .toArray()[0];
      if (revRow) {
        resolvedRevisionNumber = Number(revRow.revision_number);
      }
    }
    if (resolvedRevisionNumber === undefined) {
      resolvedRevisionNumber = artifact.revisionNumber;
    }

    // Reject stale revision reports (< currentRevisionNumber) so already-patched revisions never re-trigger self-heal.
    if (resolvedRevisionNumber < artifact.revisionNumber) {
      return {
        ok: true,
        accepted: false,
        ignored: "stale_revision",
        currentRevisionNumber: artifact.revisionNumber,
      };
    }

    if (!resolvedRevisionId) {
      resolvedRevisionId = artifact.activeRevisionId ?? `rev_${resolvedRevisionNumber}`;
    }

    const messageHash = yield* Effect.promise(() => sha256Hex(normalizedMessage));
    const existing = sql
      .exec<{ id: string }>(
        `SELECT id FROM tock_artifact_errors WHERE artifact_id = ? AND revision_id = ? AND message_hash = ?`,
        artifact.id,
        resolvedRevisionId,
        messageHash,
      )
      .toArray()[0];
    if (existing) {
      return { ok: true, accepted: false, duplicate: true };
    }

    const countRow = sql
      .exec<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM tock_artifact_errors WHERE artifact_id = ? AND revision_id = ?`,
        artifact.id,
        resolvedRevisionId,
      )
      .toArray()[0];
    if (Number(countRow?.cnt ?? 0) >= MAX_ARTIFACT_ERRORS_PER_REVISION) {
      return { ok: true, accepted: false, ignored: "revision_error_cap_reached" };
    }

    const now = yield* Clock.currentTimeMillis;
    const id = yield* nextId("aerr");
    const phase = input.phase === "load" || input.phase === "render" || input.phase === "runtime" ? input.phase : "runtime";
    const source = (input.source?.trim() || phase).slice(0, 120);
    const stack = typeof input.stack === "string" && input.stack.trim() ? input.stack.slice(0, 4000) : null;

    sql.exec(
      `INSERT INTO tock_artifact_errors (
        id, artifact_id, revision_id, revision_number, message_hash, message, stack, phase, source, self_heal_queued, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      id,
      artifact.id,
      resolvedRevisionId,
      resolvedRevisionNumber,
      messageHash,
      normalizedMessage,
      stack,
      phase,
      source,
      now,
    );

    return {
      ok: true,
      accepted: true,
      artifact,
      errorRecord: {
        id,
        artifactId: artifact.id,
        revisionId: resolvedRevisionId,
        revisionNumber: resolvedRevisionNumber,
        message: normalizedMessage,
        stack,
        phase,
        source,
        selfHealQueued: false,
        createdAt: now,
      },
    };
  });

  const markErrorSelfHealQueued = Effect.fn("ArtifactErrors.markSelfHealQueued")((errorId: string) =>
    Effect.sync(() => {
      ensureArtifactTablesOnce(sql);
      sql.exec(`UPDATE tock_artifact_errors SET self_heal_queued = 1 WHERE id = ?`, errorId);
    }),
  );

  const listErrors = Effect.fn("ArtifactErrors.listErrors")(
    (artifactId: string, opts?: { readonly revisionId?: string; readonly limit?: number }) =>
      Effect.sync((): readonly ArtifactErrorRecord[] => {
        ensureArtifactTablesOnce(sql);
        const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 30)));
        const rows = opts?.revisionId
          ? sql
              .exec(
                `SELECT * FROM tock_artifact_errors WHERE artifact_id = ? AND revision_id = ? ORDER BY created_at DESC LIMIT ?`,
                artifactId,
                opts.revisionId,
                limit,
              )
              .toArray()
          : sql
              .exec(
                `SELECT * FROM tock_artifact_errors WHERE artifact_id = ? ORDER BY created_at DESC LIMIT ?`,
                artifactId,
                limit,
              )
              .toArray();
        return rows.map(mapErrorRow);
      }),
  );

  return {
    recordError,
    markErrorSelfHealQueued,
    listErrors,
  };
}
