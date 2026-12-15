import {
  ARTIFACT_RUNTIME_VERSION,
  type ArtifactBindingRecord,
  type ArtifactBindingTrigger,
  type ArtifactDatasetProjection,
  type ArtifactDatasetRecord,
  type ArtifactLibraryItem,
  type ArtifactPublicationMode,
  type ArtifactPublicationRecord,
  type ArtifactRecord,
  type ArtifactRefreshMode,
  type ArtifactRevisionDetail,
  type ArtifactRevisionSummary,
  type ArtifactStateEntry,
  type ArtifactValidationIssue,
  type ArtifactProvenance,
} from "@kiko/protocol/artifacts";

export type ArtifactCommitResult =
  | {
      readonly ok: true
      readonly artifact: ArtifactRecord
      readonly revision: ArtifactRevisionDetail
      readonly eventSeq: number
    }
  | {
      readonly ok: false
      readonly error: "validation_failed" | "conflict" | "not_found" | "patch_failed"
      readonly message: string
      readonly issues?: readonly ArtifactValidationIssue[]
      readonly currentRevisionNumber?: number
    };

export interface ArtifactBackupBundle {
  readonly artifacts: readonly ArtifactRecord[]
  readonly revisions: readonly ArtifactRevisionDetail[]
  readonly state: readonly ArtifactStateEntry[]
  readonly library: readonly ArtifactLibraryItem[]
}

export function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function mediaTypeOf(path: string): string {
  if (path.endsWith(".css")) return "text/css;charset=utf-8";
  if (path.endsWith(".json")) return "application/json;charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".md")) return "text/markdown;charset=utf-8";
  return "text/javascript;charset=utf-8";
}

export function mapArtifactRow(row: Record<string, SqlStorageValue>): ArtifactRecord {
  const lifecycle = row.lifecycle === "archived" || row.lifecycle === "deleted" ? row.lifecycle : "active";
  const layout =
    row.layout === "inline" || row.layout === "split" || row.layout === "full" ? row.layout : "auto";
  return {
    id: String(row.id),
    title: String(row.title),
    description: String(row.description ?? ""),
    sourceThreadId: row.source_thread_id ? String(row.source_thread_id) : null,
    provenance: parseJsonSafe<ArtifactProvenance | null>(row.provenance_json, null),
    draftRevisionId: row.draft_revision_id ? String(row.draft_revision_id) : null,
    activeRevisionId: row.active_revision_id ? String(row.active_revision_id) : null,
    revisionNumber: Number(row.revision_number ?? 0),
    lifecycle,
    runtimeVersion: String(row.runtime_version ?? ARTIFACT_RUNTIME_VERSION),
    layout,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapRevisionSummary(row: Record<string, SqlStorageValue>): ArtifactRevisionSummary {
  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    revisionNumber: Number(row.revision_number),
    parentRevisionId: row.parent_revision_id ? String(row.parent_revision_id) : null,
    manifestDigest: String(row.manifest_digest),
    entry: String(row.entry),
    runtimeVersion: String(row.runtime_version),
    author: String(row.author),
    reason: String(row.reason ?? ""),
    fileCount: Number(row.file_count),
    totalBytes: Number(row.total_bytes),
    createdAt: Number(row.created_at),
  };
}

export function mapDatasetRow(row: Record<string, SqlStorageValue>): ArtifactDatasetRecord {
  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    slot: String(row.slot),
    schemaVersion: Number(row.schema_version ?? 1),
    sequence: Number(row.sequence ?? 0),
    snapshot: parseJsonSafe(row.snapshot_json, null),
    cursor: row.cursor ? String(row.cursor) : null,
    lastCheckedAt: row.last_checked_at ? Number(row.last_checked_at) : null,
    lastSuccessAt: row.last_success_at ? Number(row.last_success_at) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    freshnessMs: row.freshness_ms !== null && row.freshness_ms !== undefined ? Number(row.freshness_ms) : null,
    updatedAt: Number(row.updated_at),
  };
}

export function mapBindingRow(row: Record<string, SqlStorageValue>): ArtifactBindingRecord {
  const triggerKind = String(row.trigger_kind);
  const triggerRef = row.trigger_ref ? String(row.trigger_ref) : "";
  const trigger: ArtifactBindingTrigger =
    triggerKind === "routine"
      ? { kind: "routine", routineId: triggerRef }
      : triggerKind === "webhook"
        ? { kind: "webhook", webhookId: triggerRef }
        : { kind: "manual" };

  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    datasetSlot: String(row.dataset_slot),
    trigger,
    selectedFields: parseJsonSafe<readonly string[]>(row.selected_fields_json, []),
    transformScript: row.transform_script ? String(row.transform_script) : null,
    enabled: Boolean(row.enabled),
    pausedReason: row.paused_reason ? String(row.paused_reason) : null,
    failureCount: Number(row.failure_count ?? 0),
    lastRunAt: row.last_run_at ? Number(row.last_run_at) : null,
    lastSuccessAt: row.last_success_at ? Number(row.last_success_at) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapPublicationRow(row: Record<string, SqlStorageValue>): ArtifactPublicationRecord {
  const refreshMode: ArtifactRefreshMode =
    row.refresh_mode === "live" || row.refresh_mode === "follow_releases" ? row.refresh_mode : "frozen";
  const mode: ArtifactPublicationMode = row.mode === "submit" ? "submit" : "view";
  return {
    id: String(row.id),
    artifactId: String(row.artifact_id),
    revisionId: String(row.revision_id),
    title: String(row.title),
    refreshMode,
    mode,
    submitCollections: parseJsonSafe<readonly string[]>(row.submit_collections_json, []),
    readCollections: parseJsonSafe<readonly string[]>(row.read_collections_json, []),
    wakeAgent: Boolean(row.wake_agent),
    projections: parseJsonSafe<readonly ArtifactDatasetProjection[]>(row.projections_json, []),
    allowRemix: Boolean(row.allow_remix),
    allowDownload: Boolean(row.allow_download),
    expiresAt: row.expires_at ? Number(row.expires_at) : null,
    revokedAt: row.revoked_at ? Number(row.revoked_at) : null,
    revocationEpoch: Number(row.revocation_epoch ?? 1),
    accessCount: Number(row.access_count ?? 0),
    lastAccessedAt: row.last_accessed_at ? Number(row.last_accessed_at) : null,
    createdAt: Number(row.created_at),
  };
}
