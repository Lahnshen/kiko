import { Suspense, useMemo, type ReactNode } from "react"
import { lazyChunk } from "~/lib/chunkReloadGuard"
import { videoMimeType } from "@kiko/client/shared/video"
import type { MessagesTimelineRow } from "@kiko/client/timeline/MessagesTimeline.logic"
import type { Pending } from "@kiko/client/tock/pending"
import type { TockTimelineCard as KikoTimelineCard, TockTimelineInput as KikoTimelineInput } from "@kiko/client/tock/turnItems"
import { fileParts, splitMentions } from "@kiko/protocol"
import type { TimelineMarkdownProps } from "~/components/chat/Timeline"
import { DraftCard } from "~/chat/cards/DraftCard"
import { ProposedPlanCard } from "~/chat/cards/ProposedPlanCard"
import { RoutineCard } from "~/chat/cards/RoutineCard"
import { SkillInstallCard } from "~/chat/cards/SkillInstallCard"
import { fileUrl, isImage, isVideo, splitFiles } from "~/chat/composer/attachments"
import { cn } from "~/lib/utils"
import { plainText, useLiveMessageText } from "~/state/app-store"
import { useWholeUnits } from "~/chat/markdown/useWholeUnits"
import { VisualPending } from "~/visual/VisualPending"
import { MessageBubble } from "./MessageBubble"

/** html_render visuals are rare in a thread: their sandboxed frame loads with the first one. */
const LazyHtmlRenderFrame = lazyChunk(() => import("~/chat/cards/HtmlRenderFrame").then((m) => ({ default: m.HtmlRenderFrame })))
/** Slate artifact cards load lazily so chat boot closure stays unchanged. */
const LazySlateAppCard = lazyChunk(() => import("~/chat/cards/SlateAppCard").then((m) => ({ default: m.SlateAppCard })))
import type {
  MarkdownRenderProps,
  MessageAttachment,
  OpenFileTarget,
  SurfaceRenderProps,
} from "./types"

type Row<K extends MessagesTimelineRow["kind"]> = Extract<MessagesTimelineRow, { kind: K }>

const IMAGE_NOTES_TAIL_RE = /(?:\r?\n){2}\[Image notes:[^\]]*\]\s*$/

function inferImageMimeType(name: string): string | undefined {
  const lower = name.toLowerCase()
  if (lower.endsWith(".png")) return "image/png"
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg"
  if (lower.endsWith(".gif")) return "image/gif"
  if (lower.endsWith(".webp")) return "image/webp"
  if (lower.endsWith(".avif")) return "image/avif"
  if (lower.endsWith(".svg")) return "image/svg+xml"
  if (lower.endsWith(".bmp")) return "image/bmp"
  if (lower.endsWith(".heic")) return "image/heic"
  if (lower.endsWith(".heif")) return "image/heif"
  if (lower.endsWith(".tif") || lower.endsWith(".tiff")) return "image/tiff"
  if (lower.endsWith(".ico")) return "image/x-icon"
  if (lower.endsWith(".apng")) return "image/apng"
  return undefined
}

export interface RawMessageAttachment {
  readonly id: string
  readonly name: string
  readonly mimeType?: string
  readonly previewUrl?: string
}

export interface ResolvedMessageContent {
  readonly displayText: string
  readonly attachments: readonly MessageAttachment[]
}

export function resolveMessageAttachments(
  rawText: string,
  rawAttachments?: readonly RawMessageAttachment[],
  attachmentUrlById?: ReadonlyMap<string, string>,
): ResolvedMessageContent {
  const strippedText = rawText.replace(IMAGE_NOTES_TAIL_RE, "")
  const { text: displayText, files: tailFiles } = splitFiles(strippedText)

  const inlineFileIds = new Set<string>()
  let hasInlineImageMention = false
  for (const part of splitMentions(displayText)) {
    if (typeof part === "string" || part.kind !== "file") continue
    const { id, name } = fileParts(part.value)
    if (id) inlineFileIds.add(id)
    if (isImage(name)) hasInlineImageMention = true
  }

  let hasTailImages = false
  const tailAttachments: MessageAttachment[] = []
  const seenTailIds = new Set<string>()
  for (const file of tailFiles) {
    // Inline @file chips already render this file in the body, media included:
    // a tail copy would double the picture/video (and file chip) in the bubble.
    if (inlineFileIds.has(file.id)) continue
    if (seenTailIds.has(file.id)) continue
    seenTailIds.add(file.id)
    const image = isImage(file.name)
    const video = !image && isVideo(file.name)
    if (image) hasTailImages = true
    const mimeType = image
      ? (inferImageMimeType(file.name) ?? "image/*")
      : video
        ? (videoMimeType({ name: file.name, mimeType: "" }) ?? undefined)
        : undefined
    tailAttachments.push({
      id: file.id,
      name: file.name,
      url: fileUrl(file.id),
      ...(mimeType ? { mimeType } : {}),
    })
  }

  if (hasTailImages || hasInlineImageMention) {
    return { displayText, attachments: tailAttachments }
  }

  const tailIds = new Set(tailAttachments.map((att) => att.id))
  const seenFallbackIds = new Set<string>()
  const fallbackAttachments: MessageAttachment[] = (rawAttachments ?? []).flatMap((att) => {
    // A fallback chip for a file the tail already carries would render twice.
    if (tailIds.has(att.id) || seenFallbackIds.has(att.id)) return []
    seenFallbackIds.add(att.id)
    return [
      {
        id: att.id,
        name: att.name,
        ...(att.mimeType ? { mimeType: att.mimeType } : {}),
        url:
          ("previewUrl" in att ? att.previewUrl : undefined) ??
          attachmentUrlById?.get(att.id),
      },
    ]
  })

  return {
    displayText,
    attachments: [...fallbackAttachments, ...tailAttachments],
  }
}

function parseIsoTimestamp(iso: string | undefined): number | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : undefined
}

/** Flattens inline thought preview markdown into compact single-line text matching t3code's thoughtPreviewMarkdown while resolving Kiko mentions & citations. */
function flattenThoughtPreview(text: string, fallback: string, maxLength: number): string {
  const noCode = text.replace(/```[\s\S]*?```/g, " ")
  const collapsed = plainText(noCode)
  if (!collapsed) return fallback
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength)}…` : collapsed
}

export interface TimelineRendererCallbacks {
  readonly sessionId: string
  readonly timelineInput: KikoTimelineInput
  readonly pendingById?: ReadonlyMap<string, Pending>
  readonly renderMarkdown?: (props: MarkdownRenderProps) => ReactNode
  readonly renderSurface?: (props: SurfaceRenderProps) => ReactNode
  readonly onOpenFile?: (file: OpenFileTarget) => void
  readonly onOpenThread?: (threadId: string) => void
  readonly onOpenImage?: (src: string, alt: string) => void
}

export function renderTimelineMarkdown(
  props: TimelineMarkdownProps,
  callbacks: Pick<
    TimelineRendererCallbacks,
    "sessionId" | "renderMarkdown" | "onOpenFile" | "onOpenThread" | "onOpenImage"
  >,
): ReactNode {
  if (props.inline) {
    const preview = props.extensions?.preview
    const text = preview
      ? flattenThoughtPreview(props.text, preview.fallback, preview.maxLength)
      : plainText(props.text) || props.text.replace(/\s+/g, " ").trim()
    return <span className={props.className}>{text}</span>
  }
  if (callbacks.renderMarkdown) {
    return callbacks.renderMarkdown({
      content: props.text,
      isStreaming: props.streaming,
      side: "agent",
      className: props.className,
      lineBreaks: props.lineBreaks,
      sessionId: callbacks.sessionId,
      onOpenFile: callbacks.onOpenFile,
      onOpenThread: callbacks.onOpenThread,
      onOpenImage: callbacks.onOpenImage,
    })
  }
  return (
    <div
      className={cn(
        "chat-markdown w-full min-w-0 [overflow-wrap:anywhere] [word-break:break-word] text-body text-primary whitespace-pre-wrap",
        props.className,
      )}
    >
      {props.text}
    </div>
  )
}

function AssistantMessage({
  row,
  timestamp,
  callbacks,
}: {
  readonly row: Row<"message">
  readonly timestamp: number | undefined
  readonly callbacks: TimelineRendererCallbacks
}) {
  const msg = row.message
  // Mirrors T3 Code's TimelineAssistantRows.tsx:44 (`useAssistantMessageText`):
  // holds the unified timeline row stable while only the active streaming message's text grows at 60Hz.
  const liveText = useLiveMessageText(callbacks.sessionId, msg.id, Boolean(msg.streaming))
  // Whole units only: a sentence, an item, a line or a row shows once it ends, the moment it arrives.
  const visible = useWholeUnits(liveText ?? msg.text, Boolean(msg.streaming))
  const { sessionId, renderMarkdown, onOpenFile, onOpenThread, onOpenImage } = callbacks
  const groupedWithPrev = Boolean(row.groupedWithPrevious)
  const groupedWithNext = Boolean(row.groupedWithNext)
  // A network frame that completes no unit renders nothing below this row.
  return useMemo(
    () => (
      <MessageBubble
        role="assistant"
        text={visible}
        messageRef={msg.id}
        timestamp={timestamp}
        isStreaming={msg.streaming}
        sessionId={sessionId}
        groupedWithPrev={groupedWithPrev}
        groupedWithNext={groupedWithNext}
        renderMarkdown={renderMarkdown}
        onOpenFile={onOpenFile}
        onOpenThread={onOpenThread}
        onOpenImage={onOpenImage}
      />
    ),
    [visible, msg.id, timestamp, msg.streaming, sessionId, groupedWithPrev, groupedWithNext, renderMarkdown, onOpenFile, onOpenThread, onOpenImage],
  )
}

export function renderTimelineMessage(
  row: Row<"message">,
  callbacks: TimelineRendererCallbacks,
): ReactNode {
  const msg = row.message
  const timestamp = parseIsoTimestamp(msg.updatedAt ?? msg.createdAt)

  if (msg.role === "user") {
    const { displayText, attachments } = resolveMessageAttachments(
      msg.text,
      msg.attachments,
      callbacks.timelineInput.attachmentUrlById,
    )
    const pending = callbacks.pendingById?.get(msg.id)
    const groupedWithPrev = Boolean(row.groupedWithPrevious)
    const groupedWithNext = Boolean(row.groupedWithNext)
    const tail = !groupedWithNext

    return (
      <MessageBubble
        role="user"
        text={displayText}
        messageRef={msg.id}
        sessionId={callbacks.sessionId}
        timestamp={timestamp}
        attachments={attachments}
        tail={tail}
        groupNext={groupedWithNext}
        groupedWithPrev={groupedWithPrev}
        groupedWithNext={groupedWithNext}
        status={pending?.status}
        isRoutine={msg.createdBy === "system"}
        renderMarkdown={callbacks.renderMarkdown}
        onOpenFile={callbacks.onOpenFile}
        onOpenThread={callbacks.onOpenThread}
        onOpenImage={callbacks.onOpenImage}
      />
    )
  }

  // One component for an assistant message from its first streamed unit to long after it settles: when the stream
  // ends the bubble, its markdown blocks and anything inside them stay mounted, so the reply never re-renders, re-lays
  // out or loses its last units' arrival when it is committed.
  return <AssistantMessage row={row} timestamp={timestamp} callbacks={callbacks} />
}

const TERMINAL_ERROR_STATUSES: Readonly<Record<string, string>> = {
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
}

export function renderTimelineAssistantMeta(
  row: Row<"assistant-meta">,
  _sessionId: string,
): ReactNode {
  if (row.assistantCopyStreaming) return null
  const status = row.projectedItem?.item.status
  const statusLabel = status ? TERMINAL_ERROR_STATUSES[status] : undefined
  if (!statusLabel) return null
  return (
    <div className="min-w-0 max-w-full px-1">
      <div className="mt-0.5 flex items-center gap-1.5 text-caption text-secondary">
        <span
          data-assistant-status={status}
          className="rounded-full bg-fill-control px-1.5 py-0.5 text-3xs font-medium text-secondary"
        >
          {statusLabel}
        </span>
      </div>
    </div>
  )
}

function CardView({
  card,
  sessionId,
  renderSurface,
}: {
  readonly card: KikoTimelineCard
  readonly sessionId: string
  readonly renderSurface?: (props: SurfaceRenderProps) => ReactNode
}) {
  switch (card.type) {
    case "surface": {
      if (renderSurface) {
        return <>{renderSurface({ surface: card.surface, sessionId })}</>
      }
      return (
        <div className="tk-viz-in mb-3 max-w-[min(100%,44rem)] rounded-card border border-line bg-surface-panel p-4 shadow-panel-sm">
          <div className="flex items-center justify-between gap-2">
            <span className="text-body font-medium text-primary">
              {card.surface.title || "Interactive Card"}
            </span>
            <span className="rounded-full bg-fill-control px-2 py-0.5 text-3xs font-medium text-muted">
              {card.surface.status}
            </span>
          </div>
          <p className="mt-1 text-caption text-secondary">
            {card.surface.layout.length} block{card.surface.layout.length === 1 ? "" : "s"}
          </p>
        </div>
      )
    }

    case "draft":
      return (
        <DraftCard
          to={card.to}
          subject={card.subject}
          body={card.body}
          channel={card.channel}
          sessionId={sessionId}
        />
      )

    case "routine":
      return (
        <RoutineCard
          routineId={card.routineId}
          name={card.name}
          scheduleType={card.scheduleType}
          schedule={card.schedule}
          prompt={card.prompt}
          enabled={card.enabled}
        />
      )

    case "skill":
      return (
        <SkillInstallCard
          name={card.name}
          description={card.description}
          channels={card.channels}
        />
      )

    case "slate":
      return (
        <Suspense fallback={null}>
          <LazySlateAppCard
            appId={card.appId}
            slug={card.slug}
            title={card.title}
            description={card.description}
            surface={card.surface}
            visibility={card.visibility}
            versionNumber={card.versionNumber}
          />
        </Suspense>
      )
  }
}

export function renderTimelineSentMessage(
  row: Row<"sent-message">,
  callbacks: Pick<TimelineRendererCallbacks, "sessionId" | "timelineInput" | "renderSurface">,
): ReactNode {
  const cardKey = row.text.startsWith("kiko-card:")
    ? row.text.slice("kiko-card:".length)
    : undefined
  const card =
    callbacks.timelineInput.cardsById.get(row.id) ??
    (cardKey !== undefined ? callbacks.timelineInput.cardsById.get(cardKey) : undefined)
  if (!card) return null
  return (
    <div className="min-w-0 px-1 py-0.5">
      <CardView
        card={card}
        sessionId={callbacks.sessionId}
        renderSurface={callbacks.renderSurface}
      />
    </div>
  )
}

export function renderTimelineProposedPlan(
  row: Row<"proposed-plan">,
  callbacks: Pick<
    TimelineRendererCallbacks,
    "sessionId" | "renderMarkdown" | "onOpenFile" | "onOpenThread"
  >,
): ReactNode {
  const md = row.proposedPlan.planMarkdown
  return (
    <ProposedPlanCard
      markdown={md}
      sessionId={callbacks.sessionId}
      renderMarkdown={
        callbacks.renderMarkdown
          ? (content) =>
              callbacks.renderMarkdown!({
                content,
                isStreaming: false,
                sessionId: callbacks.sessionId,
                onOpenFile: callbacks.onOpenFile,
                onOpenThread: callbacks.onOpenThread,
              })
          : undefined
      }
    />
  )
}

export function renderTimelineHtmlRender(row: Row<"html-render">): ReactNode {
  const ref = row.htmlRender
  const streaming = ref.attachmentId.startsWith("streaming:")
  const match = streaming ? null : /^(.+):v(\d+)$/.exec(ref.attachmentId)
  const id = match ? match[1]! : ref.attachmentId
  const version = streaming ? 0 : match ? Number(match[2]) : 1
  return (
    <div className="min-w-0 px-1">
      <Suspense
        fallback={
          <VisualPending
            framed
            label={ref.title && ref.title !== "Visual" ? `Drawing ${ref.title}…` : "Drawing visual…"}
          />
        }
      >
        <LazyHtmlRenderFrame
          id={id}
          title={ref.title || "Visual"}
          version={version}
          initialHeight={ref.height}
          streaming={streaming}
        />
      </Suspense>
    </div>
  )
}
