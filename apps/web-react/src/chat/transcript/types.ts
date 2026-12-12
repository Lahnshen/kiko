import type { AssistantSegment } from "../markdown/splitOpenUISegments"
import type { ReactNode } from "react"
import type { SurfaceDocument } from "@kiko/protocol"

export interface OpenFileTarget {
  readonly id?: string
  readonly path?: string
  readonly title?: string
  readonly url?: string
  readonly mime?: string
}

export interface MarkdownRenderProps {
  readonly segment?: AssistantSegment
  readonly content: string
  readonly isStreaming?: boolean
  readonly side?: "me" | "agent"
  readonly className?: string
  readonly lineBreaks?: boolean
  readonly sessionId?: string
  readonly onOpenFile?: (file: OpenFileTarget) => void
  readonly onOpenThread?: (threadId: string) => void
  readonly onOpenImage?: (src: string, alt: string) => void
}

export interface SurfaceRenderProps {
  readonly surface: SurfaceDocument
  readonly sessionId: string
}

export interface TranscriptCallbacks {
  readonly renderMarkdown?: (props: MarkdownRenderProps) => ReactNode
  readonly renderComposer?: (sessionId: string) => ReactNode
  readonly renderSurface?: (props: SurfaceRenderProps) => ReactNode
  readonly onOpenFile?: (file: OpenFileTarget) => void
  readonly onOpenThread?: (threadId: string) => void
}

export interface MessageAttachment {
  readonly id: string
  readonly name: string
  readonly mimeType?: string
  readonly url?: string
  readonly path?: string
}

export interface PendingSecretRequest {
  readonly id: string
  readonly label: string
  readonly reason: string
  readonly placeholder?: string
  readonly url?: string
}

export interface DisclosureRevealTarget {
  readonly entryId?: string
  readonly contentKey?: string
}

export type PreserveDisclosureFn = (
  anchorKey: string,
  reveal?: DisclosureRevealTarget,
) => void
