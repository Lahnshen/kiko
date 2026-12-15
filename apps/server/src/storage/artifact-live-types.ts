import type {
  ArtifactActionReceipt,
  ArtifactBindingRecord,
  ArtifactBindingTrigger,
  ArtifactDatasetProjection,
  ArtifactDatasetRecord,
  ArtifactDbQueryOptions,
  ArtifactErrorRecord,
  ArtifactEventKind,
  ArtifactEventPayload,
  ArtifactMcpGrantRecord,
  ArtifactPublicPayload,
  ArtifactPublicationMode,
  ArtifactPublicationRecord,
  ArtifactRecordItem,
  ArtifactRefreshMode,
  ArtifactStreamEvent,
} from "@kiko/protocol/artifacts";
import type * as Effect from "effect/Effect";
import type { ArtifactErrorReportInput, ArtifactErrorReportResult } from "./artifact-errors.js";
import type { PublicRateLimitCheckResult, PublicSubmitRateLimitConfig } from "./artifact-publications.js";
import type {
  ArtifactCollectionSummary,
  ArtifactDbDeleteResult,
  ArtifactDbPatchResult,
  ArtifactDbPutResult,
  ArtifactDbQueryResult,
  PublicSubmitRecordResult,
} from "./ArtifactRecords.js";

export interface ArtifactDatasetSnapshotInput {
  readonly artifactId: string
  readonly slot: string
  readonly snapshot: unknown
  readonly cursor?: string | null
  readonly sourceEventId?: string | null
  readonly sourceTimestamp?: number | null
  readonly freshnessMs?: number | null
  readonly causeId?: string | null
}

export interface ArtifactBindingInput {
  readonly id?: string
  readonly artifactId: string
  readonly datasetSlot: string
  readonly trigger: ArtifactBindingTrigger
  readonly selectedFields?: readonly string[]
  readonly transformScript?: string | null
  readonly enabled?: boolean
}

export type ArtifactBindingResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

export interface ArtifactActionReceiptInput {
  readonly artifactId: string
  readonly actionName: string
  readonly requestId: string
  readonly status: ArtifactActionReceipt["status"]
  readonly result?: unknown
  readonly error?: string | null
  readonly durationMs?: number
  readonly logs?: readonly string[]
}

export interface ArtifactDbPutInput {
  readonly id?: string
  readonly data: unknown
  readonly sortKey?: string
  readonly expectedVersion?: number
}

export interface ArtifactDbPatchInput {
  readonly patch: Readonly<Record<string, unknown>>
  readonly sortKey?: string
  readonly expectedVersion?: number
}

export interface PublicArtifactDbCreateInput {
  readonly id?: string
  readonly data: unknown
  readonly sortKey?: string
}

export interface ArtifactBroadcastReloadInput {
  readonly revisionId: string
  readonly revisionNumber: number
  readonly reason?: string
}

export interface ArtifactLiveStoreService {
  readonly getDataset: (artifactId: string, slot: string) => Effect.Effect<ArtifactDatasetRecord | undefined>;
  readonly listDatasets: (artifactId: string) => Effect.Effect<readonly ArtifactDatasetRecord[]>;
  readonly upsertDatasetSnapshot: (input: ArtifactDatasetSnapshotInput) => Effect.Effect<
    | { readonly ok: true; readonly applied: boolean; readonly dataset: ArtifactDatasetRecord; readonly eventSeq?: number }
    | { readonly ok: false; readonly error: string }
  >;
  readonly recordDatasetFailure: (artifactId: string, slot: string, error: string) => Effect.Effect<void>;
  readonly upsertBinding: (input: ArtifactBindingInput) => Effect.Effect<ArtifactBindingRecord>;
  readonly listBindings: (artifactId: string) => Effect.Effect<readonly ArtifactBindingRecord[]>;
  readonly listBindingsForTrigger: (
    triggerKind: "routine" | "webhook",
    triggerRef: string,
  ) => Effect.Effect<readonly ArtifactBindingRecord[]>;
  readonly getBinding: (bindingId: string) => Effect.Effect<ArtifactBindingRecord | undefined>;
  readonly setBindingEnabled: (
    bindingId: string,
    enabled: boolean,
    pausedReason?: string | null,
  ) => Effect.Effect<ArtifactBindingRecord | undefined>;
  readonly deleteBinding: (bindingId: string) => Effect.Effect<boolean>;
  readonly recordBindingResult: (
    bindingId: string,
    outcome: ArtifactBindingResult,
  ) => Effect.Effect<void>;
  readonly getPublication: (publicationId: string) => Effect.Effect<ArtifactPublicationRecord | undefined>;
  readonly createPublication: (input: {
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
  }) => Effect.Effect<
    | { readonly ok: true; readonly publication: ArtifactPublicationRecord; readonly secret: string }
    | { readonly ok: false; readonly error: string }
  >;
  readonly listPublications: (artifactId: string) => Effect.Effect<readonly ArtifactPublicationRecord[]>;
  readonly revokePublication: (publicationId: string) => Effect.Effect<boolean>;
  readonly rotatePublicationSecret: (
    publicationId: string,
  ) => Effect.Effect<{ readonly ok: true; readonly secret: string } | { readonly ok: false; readonly error: string }>;
  readonly verifyPublicationSecret: (
    publicationId: string,
    secret: string,
  ) => Effect.Effect<ArtifactPublicationRecord | null>;
  readonly checkPublicSubmitRateLimit: (
    publicationId: string,
    clientIp: string,
    limits?: Partial<PublicSubmitRateLimitConfig>,
  ) => Effect.Effect<PublicRateLimitCheckResult>;
  readonly resolvePublication: (
    publicationId: string,
    secret: string,
  ) => Effect.Effect<ArtifactPublicPayload | null>;
  readonly recordActionReceipt: (input: ArtifactActionReceiptInput) => Effect.Effect<ArtifactActionReceipt>;
  readonly getActionReceipt: (artifactId: string, requestId: string) => Effect.Effect<ArtifactActionReceipt | undefined>;
  readonly listActionReceipts: (artifactId: string, limit?: number) => Effect.Effect<readonly ArtifactActionReceipt[]>;
  readonly dbQuery: (artifactId: string, collection: string, opts?: ArtifactDbQueryOptions) => Effect.Effect<ArtifactDbQueryResult>;
  readonly dbGet: (artifactId: string, collection: string, id: string) => Effect.Effect<ArtifactRecordItem | null>;
  readonly dbPut: (artifactId: string, collection: string, input: ArtifactDbPutInput) => Effect.Effect<ArtifactDbPutResult>;
  readonly dbPatch: (artifactId: string, collection: string, id: string, input: ArtifactDbPatchInput) => Effect.Effect<ArtifactDbPatchResult>;
  readonly dbDelete: (artifactId: string, collection: string, id: string) => Effect.Effect<ArtifactDbDeleteResult>;
  readonly dbListCollections: (artifactId: string) => Effect.Effect<readonly ArtifactCollectionSummary[]>;
  readonly publicDbCreate: (artifactId: string, collection: string, input: PublicArtifactDbCreateInput) => Effect.Effect<PublicSubmitRecordResult>;
  readonly publicDbList: (artifactId: string, collection: string, opts?: ArtifactDbQueryOptions, viewerReceiptId?: string | null) => Effect.Effect<ArtifactDbQueryResult>;
  readonly publicDbGetByReceipt: (artifactId: string, collection: string, receiptId: string) => Effect.Effect<ArtifactRecordItem | null>;
  readonly recordError: (input: ArtifactErrorReportInput) => Effect.Effect<ArtifactErrorReportResult>;
  readonly markErrorSelfHealQueued: (errorId: string) => Effect.Effect<void>;
  readonly listErrors: (artifactId: string, opts?: { readonly revisionId?: string; readonly limit?: number }) => Effect.Effect<readonly ArtifactErrorRecord[]>;
  readonly approveMcpGrant: (input: {
    readonly artifactId: string
    readonly server: string
    readonly tools?: readonly string[] | null
    readonly grantedBy?: string
  }) => Effect.Effect<{ readonly ok: true; readonly grant: ArtifactMcpGrantRecord } | { readonly ok: false; readonly error: string }>;
  readonly revokeMcpGrant: (input: {
    readonly artifactId: string
    readonly server: string
    readonly tool?: string
  }) => Effect.Effect<{ readonly ok: true; readonly revoked: boolean; readonly remainingTools?: readonly string[] }>;
  readonly listMcpGrants: (artifactId: string, includeRevoked?: boolean) => Effect.Effect<readonly ArtifactMcpGrantRecord[]>;
  readonly broadcastReload: (
    artifactId: string,
    input: ArtifactBroadcastReloadInput,
  ) => Effect.Effect<ArtifactStreamEvent>;
  readonly appendEvent: (
    artifactId: string,
    kind: ArtifactEventKind,
    payload: ArtifactEventPayload,
    causeId: string | null,
    now: number,
  ) => Effect.Effect<number>;
  readonly listEventsAfter: (
    artifactId: string,
    afterSeq: number,
  ) => Effect.Effect<{ readonly events: readonly ArtifactStreamEvent[]; readonly latestSeq: number; readonly gap: boolean }>;
}
