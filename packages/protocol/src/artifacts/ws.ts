import type { ArtifactActionReceipt, ArtifactRecordItem, ArtifactStateScope } from "./types"

export type ArtifactEventKind = "revision" | "dataset" | "state" | "db" | "publication" | "action_receipt" | "lifecycle" | "reload"

export type ArtifactEventPayload =
  | {
      readonly kind: "revision"
      readonly revisionId: string
      readonly revisionNumber: number
      readonly title: string
      readonly author: string
      readonly reason: string
    }
  | {
      readonly kind: "dataset"
      readonly slot: string
      readonly datasetSequence: number
      readonly snapshot: unknown
      readonly updatedAt: number
    }
  | {
      readonly kind: "state"
      readonly scope: ArtifactStateScope
      readonly principal: string
      readonly version: number
      readonly value: unknown
    }
  | {
      readonly kind: "db"
      readonly collection: string
      readonly op: "put" | "patch" | "delete"
      readonly id: string
      readonly record?: ArtifactRecordItem
    }
  | {
      readonly kind: "publication"
      readonly publicationId: string
      readonly action: "created" | "rotated" | "revoked"
    }
  | {
      readonly kind: "action_receipt"
      readonly receipt: ArtifactActionReceipt
    }
  | {
      readonly kind: "lifecycle"
      readonly lifecycle: "active" | "archived" | "deleted"
    }
  | {
      readonly kind: "reload"
      readonly revisionId: string
      readonly revisionNumber: number
      readonly reason?: string
    }

export interface ArtifactStreamEvent {
  readonly artifactId: string
  readonly seq: number
  readonly causeId: string | null
  readonly createdAt: number
  readonly payload: ArtifactEventPayload
}

export interface ArtifactWsSubscribeFrame {
  readonly type: "artifact.subscribe"
  readonly artifactId: string
  readonly afterSeq?: number
}

export interface ArtifactWsUnsubscribeFrame {
  readonly type: "artifact.unsubscribe"
  readonly artifactId: string
}

export interface ArtifactWsEventFrame {
  readonly type: "artifact.event"
  readonly event: ArtifactStreamEvent
}

export interface ArtifactWsGapFrame {
  readonly type: "artifact.gap"
  readonly artifactId: string
  readonly latestSeq: number
}
