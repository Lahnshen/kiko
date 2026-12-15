import { useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { useFlash } from "~/hooks/useFlash"
import { useAirEdge, useStreamMotion } from "./useStreamMotion"
import {
  formatChatTimestampTooltip,
  formatDayAwareTimestamp,
  formatShortTimestamp,
} from "@kiko/client/timeline/timestampFormat"
import { videoMimeType } from "@kiko/client/shared/video"
import { KIKO_API, fileParts, splitMentions } from "@kiko/protocol"
import {
  ArrowTurnBackwardIcon,
  Clock01Icon,
  Copy01Icon,
  PlayIcon,
  SmilePlusIcon,
  Tick01Icon,
} from "@hugeicons/core-free-icons"
import { AppIcon, MoreDotsIcon } from "~/components/ui/huge-icon"
import { isImage, isVideo } from "~/chat/composer/attachments"
import {
  isBreakoutSegment,
  isDiagramSegment,
  serializeBreakoutSegment,
  splitOpenUISegments,
} from "~/chat/markdown/splitOpenUISegments"
import { openLightbox, type LightboxItem } from "~/chat/lightbox-state"
import {
  authorOf,
  parseQuote,
  replyToMessage,
  scrollToQuotedMessage,
  type ParsedQuote,
} from "~/chat/quote"
import {
  BURST_PARTICLES,
  QUICK_REACTIONS,
  toggleMessageReaction,
  useMessageReaction,
  type ReactionEntry,
} from "~/chat/reactions"
import { AttachmentImage } from "~/components/chat/AttachmentImage"
import { ContextChip } from "~/components/chat/ContextChip"
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "~/components/ui/menu"
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover"
import { dirOf } from "~/lib/dir"
import { cn } from "~/lib/utils"
import { plainText, pushAppToast, titleOf, useSessions } from "~/state/app-store"
import { useStoredFilesQuery } from "~/state/queries"
import { AdditiveSlot, ExclusiveSlot } from "~/packages/SlotOutlet"
import type { MarkdownRenderProps, MessageAttachment, OpenFileTarget } from "./types"

export interface UserMessageBubbleProps {
  readonly role: "user"
  readonly text: string
  readonly messageRef?: string
  readonly sessionId?: string
  readonly timestamp?: number
  readonly attachments?: readonly MessageAttachment[]
  readonly tail?: boolean
  readonly groupNext?: boolean
  readonly groupedWithPrev?: boolean
  readonly groupedWithNext?: boolean
  readonly status?: "sending" | "queued" | "placed"
  readonly isRoutine?: boolean
  readonly renderMarkdown?: (props: MarkdownRenderProps) => ReactNode
  readonly onOpenFile?: (file: OpenFileTarget) => void
  readonly onOpenThread?: (threadId: string) => void
  readonly onOpenImage?: (src: string, alt: string) => void
  readonly className?: string
}

export interface AssistantMessageBubbleProps {
  readonly role: "assistant"
  readonly text: string
  readonly messageRef?: string
  readonly timestamp?: number
  readonly isStreaming?: boolean
  readonly sessionId?: string
  readonly tail?: boolean
  readonly groupedWithPrev?: boolean
  readonly groupedWithNext?: boolean
  readonly renderMarkdown?: (props: MarkdownRenderProps) => ReactNode
  readonly onOpenFile?: (file: OpenFileTarget) => void
  readonly onOpenThread?: (threadId: string) => void
  readonly onOpenImage?: (src: string, alt: string) => void
  readonly className?: string
}

export type MessageBubbleProps = UserMessageBubbleProps | AssistantMessageBubbleProps

type BurstParticleStyle = CSSProperties & {
  "--dx": string
  "--dy": string
  "--tk-particle": string
}

const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp|avif|svg|bmp|heic)$/i

function formatBubbleTimestamp(timestamp?: number): {
  readonly label: string
  readonly tooltip: string
  readonly iso: string
} | null {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return null
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return null
  const iso = date.toISOString()
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()

  const label = sameDay
    ? `Today ${formatShortTimestamp(iso)}`
    : formatDayAwareTimestamp(iso, now.getTime())
  const tooltip = formatChatTimestampTooltip(iso)

  return { label, tooltip, iso }
}

function hasNonEmptySelection(): boolean {
  const selection = typeof window !== "undefined" ? window.getSelection() : null
  return Boolean(selection && !selection.isCollapsed && selection.toString().trim().length > 0)
}

function shouldTriggerDoubleClickReply(
  event: MouseEvent<HTMLElement>,
  selectionAtMouseDown?: boolean,
): boolean {
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest("a, button, input, textarea, [data-mention], [data-quote-card]")) {
    return false
  }
  // The dblclick itself selects the clicked word, so the live selection at dblclick
  // time is meaningless; judge by the snapshot taken on the preceding mousedown.
  if (selectionAtMouseDown ?? hasNonEmptySelection()) {
    return false
  }
  return true
}

function handleToolbarKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
  )
  const active = document.activeElement
  const idx = buttons.findIndex((button) => button === active)
  if (idx < 0 || buttons.length < 2) return
  event.preventDefault()
  const delta = event.key === "ArrowRight" ? 1 : -1
  buttons[(idx + delta + buttons.length) % buttons.length]?.focus()
}

function PlainMarkdownFallback({ content }: { readonly content: string }) {
  return (
    <div className="chat-markdown whitespace-pre-wrap break-words" dir={dirOf(content)}>
      {content}
    </div>
  )
}

function ReplyQuoteBlock({
  quote,
  side,
  sessionId,
}: {
  readonly quote: ParsedQuote
  readonly side: "me" | "agent"
  readonly sessionId?: string
}) {
  const author = authorOf(quote.ref)
  const excerptText = useMemo(() => plainText(quote.excerpt) || quote.excerpt, [quote.excerpt])

  return (
    <button
      type="button"
      data-quote-card=""
      data-side={side}
      onClick={(event) => {
        event.stopPropagation()
        scrollToQuotedMessage(quote.ref, sessionId)
      }}
      aria-label={`Jump to quoted message from ${author}`}
      className="tk-quote-card"
    >
      <span className="tk-quote-author truncate">{author}</span>
      <span className="tk-quote-text">{excerptText}</span>
    </button>
  )
}

function ReactionBadge({
  side,
  reaction,
  onClear,
}: {
  readonly side: "me" | "agent"
  readonly reaction: ReactionEntry | undefined
  readonly onClear: () => void
}) {
  const [mountedSeq] = useState(reaction?.seq ?? 0)

  if (!reaction) return null
  const isBursting = reaction.seq > 0 && reaction.seq !== mountedSeq

  return (
    <button
      type="button"
      aria-label={`Remove ${reaction.emoji} reaction`}
      onClick={(event) => {
        event.stopPropagation()
        onClear()
      }}
      className={cn("tk-react-badge", side === "agent" ? "right-2" : "left-2")}
      data-new={isBursting ? "" : undefined}
    >
      <span>{reaction.emoji}</span>
      {isBursting && (
        <span className="tk-react-burst" aria-hidden="true">
          {BURST_PARTICLES.map((particle, index) => {
            const style: BurstParticleStyle = {
              "--dx": particle.dx,
              "--dy": particle.dy,
              "--tk-particle": particle.color,
            }
            return <i key={index} style={style} />
          })}
        </span>
      )}
    </button>
  )
}

const ACTION_ICON_BTN =
  "relative inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-primary/85 transition-colors duration-snap ease-out hover:bg-fill-ghost-hover hover:text-primary focus-visible:outline-none focus-visible:shadow-focus pointer-coarse:size-9"

function MuseActionBar({
  side,
  sessionId,
  messageRef,
  copyText,
  replyText,
  timestamp,
  selectedEmoji,
  onOpenChange,
}: {
  readonly side: "me" | "agent"
  readonly sessionId?: string
  readonly messageRef?: string
  readonly copyText: string
  readonly replyText: string
  readonly timestamp?: number
  readonly selectedEmoji?: string
  readonly onOpenChange?: (open: boolean) => void
}) {
  const [reactOpen, setReactOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [copied, flashCopied] = useFlash(1400)

  const openReact = (next: boolean) => {
    setReactOpen(next)
    onOpenChange?.(next || moreOpen)
  }
  const openMore = (next: boolean) => {
    setMoreOpen(next)
    onOpenChange?.(reactOpen || next)
  }

  const formattedTime = useMemo(() => formatBubbleTimestamp(timestamp), [timestamp])
  const canInteract = Boolean(sessionId && messageRef)

  const handleCopy = () => {
    if (!copyText) return
    if (!navigator.clipboard?.writeText) {
      pushAppToast({
        type: "error",
        title: "Couldn’t copy message",
        description: "Clipboard is unavailable on this page.",
      })
      return
    }
    void navigator.clipboard
      .writeText(copyText)
      .then(() => flashCopied(true))
      .catch((error: unknown) => {
        pushAppToast({
          type: "error",
          title: "Couldn’t copy message",
          description: error instanceof Error ? error.message : String(error),
        })
      })
  }

  const handleReply = () => {
    if (!sessionId || !messageRef) return
    replyToMessage(sessionId, { ref: messageRef, text: replyText })
  }

  const handleToggleReaction = (emoji: string) => {
    if (!sessionId || !messageRef) return
    if (typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches) {
      navigator.vibrate?.(8)
    }
    toggleMessageReaction(sessionId, messageRef, emoji)
    openReact(false)
  }

  const align = side === "me" ? "end" : "start"

  const reactButton = canInteract ? (
    <Popover open={reactOpen} onOpenChange={openReact}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label="React"
            title="React"
            className={cn(ACTION_ICON_BTN, reactOpen && "bg-fill-ghost-selected text-primary")}
          />
        }
      >
        <AppIcon icon={SmilePlusIcon} size={15} />
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align={align}
        sideOffset={6}
        padding="none"
        className="rounded-full border-0! bg-surface-popover! shadow-md backdrop-blur-none!"
      >
        <div
          role="toolbar"
          aria-label="Quick reactions"
          onKeyDown={handleToolbarKeyDown}
          className="flex items-center gap-0.5 p-1"
        >
          {QUICK_REACTIONS.map((emoji) => (
            <button
              key={emoji}
              type="button"
              aria-label={`React with ${emoji}`}
              onClick={() => handleToggleReaction(emoji)}
              className={cn(
                "flex size-8 cursor-pointer items-center justify-center rounded-full text-reaction text-primary transition-[scale,background-color] duration-snap ease-out hover:bg-fill-ghost-hover active:scale-(--kiko-scale-press)",
                selectedEmoji === emoji && "bg-fill-ghost-selected",
              )}
            >
              {emoji}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  ) : null

  const replyButton = canInteract ? (
    <button
      type="button"
      aria-label="Reply"
      title="Reply"
      onClick={handleReply}
      className={ACTION_ICON_BTN}
    >
      <AppIcon icon={ArrowTurnBackwardIcon} size={15} />
    </button>
  ) : null

  const moreButton = (
    <Menu open={moreOpen} onOpenChange={openMore}>
      <MenuTrigger
        render={
          <button
            type="button"
            aria-label="More actions"
            title="More actions"
            className={cn(ACTION_ICON_BTN, moreOpen && "bg-fill-ghost-selected text-primary")}
          />
        }
      >
        <MoreDotsIcon size={15} />
      </MenuTrigger>
      <MenuContent width="content" align={align} sideOffset={6}>
        <MenuItem closeOnClick={false} onClick={handleCopy}>
          {copied ? (
            <AppIcon icon={Tick01Icon} size={14} className="text-success" />
          ) : (
            <AppIcon icon={Copy01Icon} size={14} />
          )}
          <span>{copied ? "Copied" : "Copy message"}</span>
        </MenuItem>
        {formattedTime && (
          <>
            <MenuSeparator />
            <div className="px-2.5 py-1 text-2xs tabular-nums text-muted">
              <time dateTime={formattedTime.iso}>{formattedTime.tooltip || formattedTime.label}</time>
            </div>
          </>
        )}
      </MenuContent>
    </Menu>
  )

  const pill = (
    <div
      role="toolbar"
      aria-label="Message actions"
      onKeyDown={handleToolbarKeyDown}
      className="inline-flex h-7 items-center gap-0.5 rounded-full bg-surface-popover px-1 shadow-md"
    >
      {side === "me" ? (
        <>
          <AdditiveSlot
            name="message.action"
            props={{ side, role: "user", sessionId, messageRef, text: copyText, timestamp }}
          />
          {moreButton}
          {replyButton}
          {reactButton}
        </>
      ) : (
        <>
          {reactButton}
          {replyButton}
          {moreButton}
          <AdditiveSlot
            name="message.action"
            props={{ side, role: "assistant", sessionId, messageRef, text: copyText, timestamp }}
          />
        </>
      )}
    </div>
  )

  const timeEl = formattedTime ? (
    <time
      dateTime={formattedTime.iso}
      title={formattedTime.tooltip}
      className="select-none whitespace-nowrap text-caption tabular-nums text-muted"
    >
      {formattedTime.label}
    </time>
  ) : null

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {side === "me" ? (
        <>
          {timeEl}
          {pill}
        </>
      ) : (
        <>
          {pill}
          {timeEl}
        </>
      )}
    </div>
  )
}

function UserMentionsBody({
  parts,
  onOpenFile,
  onOpenThread,
}: {
  readonly parts: ReturnType<typeof splitMentions>
  readonly onOpenFile?: (file: OpenFileTarget) => void
  readonly onOpenThread?: (threadId: string) => void
}) {
  const sessions = useSessions()
  const { data: storedFiles = [] } = useStoredFilesQuery()

  const storedFileById = useMemo(
    () => new Map(storedFiles.map((file) => [file.id, file])),
    [storedFiles],
  )

  return (
    <div>
      {parts.map((part, idx) => {
        if (typeof part === "string") return <span key={idx}>{part}</span>

        if (part.kind === "file") {
          const { id, name } = fileParts(part.value)
          const stored = storedFileById.get(id)
          const resolvedLabel =
            stored?.name ?? (name !== id ? name : `file-${id.slice(0, 8)}`)
          const fileUrl = KIKO_API.file(id)
          const isImage =
            Boolean(stored?.mime?.startsWith("image/")) || IMAGE_NAME_RE.test(resolvedLabel)

          return (
            <ContextChip
              key={idx}
              kind="file"
              value={part.value}
              label={resolvedLabel}
              sizeBytes={stored?.size}
              thumbSrc={isImage ? fileUrl : undefined}
              className="mx-0.5"
              onClick={() =>
                onOpenFile?.({
                  id,
                  title: resolvedLabel,
                  url: fileUrl,
                  mime: stored?.mime,
                })
              }
            />
          )
        }

        if (part.kind === "channel") {
          const session = sessions.find((s) => s.id === part.value)
          const label = session ? titleOf(session) : part.value
          return (
            <ContextChip
              key={idx}
              kind="channel"
              value={part.value}
              label={label}
              className="mx-0.5"
              onClick={() => onOpenThread?.(part.value)}
            />
          )
        }

        return (
          <ContextChip
            key={idx}
            kind={part.kind}
            value={part.value}
            className="mx-0.5"
          />
        )
      })}
    </div>
  )
}

function UserTextWithMentions({
  text,
  onOpenFile,
  onOpenThread,
}: {
  readonly text: string
  readonly onOpenFile?: (file: OpenFileTarget) => void
  readonly onOpenThread?: (threadId: string) => void
}) {
  const parts = useMemo(() => splitMentions(text), [text])
  if (parts.length === 1 && typeof parts[0] === "string") {
    return <div>{text}</div>
  }
  return (
    <UserMentionsBody
      parts={parts}
      onOpenFile={onOpenFile}
      onOpenThread={onOpenThread}
    />
  )
}

const MEDIA_EDGE_OVERLAY_CLASS =
  "relative after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-line"

function VideoAttachmentTile({
  attachment,
  cornerClass,
  onOpen,
}: {
  readonly attachment: MessageAttachment
  readonly cornerClass?: string
  readonly onOpen: (el: HTMLElement) => void
}) {
  const [duration, setDuration] = useState<number | null>(null)
  const videoSrc = attachment.url ? `${attachment.url}#t=0.1` : undefined

  return (
    <button
      type="button"
      data-kind="video"
      aria-label={`Play ${attachment.name}`}
      onClick={(event) => onOpen(event.currentTarget)}
      className={cn(
        MEDIA_EDGE_OVERLAY_CLASS,
        "block aspect-[4/3] w-full cursor-zoom-in overflow-hidden rounded-2xl bg-scrim ring-1 ring-inset ring-line focus-visible:outline-none focus-visible:shadow-focus [&_video]:block [&_video]:size-full [&_video]:object-cover",
        cornerClass,
      )}
    >
      {videoSrc && (
        <video
          src={videoSrc}
          preload="metadata"
          muted
          playsInline
          onLoadedMetadata={(event) => {
            const seconds = event.currentTarget.duration
            if (Number.isFinite(seconds) && seconds > 0) setDuration(seconds)
          }}
        />
      )}
      <span
        className="pointer-events-none absolute inset-0 grid place-items-center bg-linear-to-t from-(--cds-backdrop) via-(--background-color-scrim-wash) to-(--background-color-scrim-wash) text-on-scrim"
        aria-hidden="true"
      >
        <AppIcon icon={PlayIcon} className="relative z-10 size-5 fill-current" />
      </span>
      {duration !== null && (
        <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-backdrop px-1 text-center text-3xs tabular-nums text-primary">
          {`${Math.floor(duration / 60)}:${String(Math.floor(duration % 60)).padStart(2, "0")}`}
        </span>
      )}
    </button>
  )
}

function AttachmentStrip({
  attachments,
  showUserBubble,
  groupedWithPrev,
  groupedWithNext,
  onOpenFile,
}: {
  readonly attachments: readonly MessageAttachment[]
  readonly showUserBubble: boolean
  readonly groupedWithPrev: boolean
  readonly groupedWithNext: boolean
  readonly onOpenFile?: (file: OpenFileTarget) => void
}) {
  const safeAttachments = (attachments ?? []).filter((att) => att != null)
  if (safeAttachments.length === 0) return null

  const images: MessageAttachment[] = []
  const videos: MessageAttachment[] = []
  const files: MessageAttachment[] = []

  for (const att of safeAttachments) {
    const isImg =
      Boolean(att.url) &&
      (Boolean(att.mimeType?.startsWith("image/")) || isImage(att.name, att.mimeType))
    if (isImg) {
      images.push(att)
      continue
    }
    const isVid =
      Boolean(att.url) &&
      (Boolean(att.mimeType?.startsWith("video/")) || isVideo(att.name, att.mimeType))
    if (isVid) {
      videos.push(att)
      continue
    }
    files.push(att)
  }

  const mediaCornerClass = cn(
    groupedWithPrev && "rounded-tr-md",
    (showUserBubble || groupedWithNext) && "rounded-br-md",
  )

  const imageGalleryItems: LightboxItem[] = images.map((img) => ({
    id: img.id,
    name: img.name,
    src: img.url,
    mime: img.mimeType,
  }))

  const videoGalleryItems: LightboxItem[] = videos.map((vid) => ({
    id: vid.id,
    name: vid.name,
    src: vid.url,
    mime: vid.mimeType ?? videoMimeType({ name: vid.name, mimeType: "" }) ?? "video/mp4",
  }))

  return (
    <div
      className={cn(
        "flex max-w-full flex-col items-end gap-1.5",
        showUserBubble && "mb-1.5",
      )}
    >
      {images.length === 1 && images[0] && (
        <div
          data-layout="single"
          data-count="1"
          className={cn(
            MEDIA_EDGE_OVERLAY_CLASS,
            "max-w-full overflow-hidden rounded-2xl bg-surface-1 ring-1 ring-inset ring-line",
            mediaCornerClass,
          )}
        >
          <button
            type="button"
            data-kind="image"
            aria-label={`Preview ${images[0].name}`}
            onClick={(event) => openLightbox(imageGalleryItems, 0, event.currentTarget)}
            className="block h-full w-full cursor-zoom-in border-0 bg-transparent p-0 outline-none focus-visible:shadow-focus"
          >
            <AttachmentImage
              name={images[0].name}
              mimeType={images[0].mimeType}
              src={images[0].url}
              alt={images[0].name}
              decoding="async"
              className="block h-48 w-auto min-w-24 max-w-full object-contain"
            />
          </button>
        </div>
      )}

      {images.length > 1 && (
        <div
          data-layout="collage"
          data-count={images.length}
          className={cn(
            MEDIA_EDGE_OVERLAY_CLASS,
            "grid w-80 max-w-full gap-px overflow-hidden rounded-2xl bg-line ring-1 ring-inset ring-line",
            mediaCornerClass,
            images.length === 2
              ? "grid-cols-2 auto-rows-[12rem]"
              : images.length === 3
                ? "grid-cols-[3fr_2fr] auto-rows-[calc(6rem-0.5px)]"
                : "grid-cols-2 auto-rows-[6rem]",
          )}
        >
          {images.map((image, index) => (
            <div
              key={image.id}
              className={cn(
                "overflow-hidden bg-page",
                images.length === 3 && index === 0 && "row-span-2",
                images.length > 3 &&
                  images.length % 2 === 1 &&
                  index === images.length - 1 &&
                  "col-span-2",
              )}
            >
              <button
                type="button"
                data-kind="image"
                aria-label={`Preview ${image.name}`}
                onClick={(event) => openLightbox(imageGalleryItems, index, event.currentTarget)}
                className="block h-full w-full cursor-zoom-in border-0 bg-transparent p-0 outline-none focus-visible:shadow-focus"
              >
                <AttachmentImage
                  name={image.name}
                  mimeType={image.mimeType}
                  src={image.url}
                  alt={image.name}
                  decoding="async"
                  className="block size-full object-cover"
                />
              </button>
            </div>
          ))}
        </div>
      )}

      {videos.length > 0 && (
        <div
          className={cn(
            "grid w-80 max-w-full gap-1.5",
            videos.length > 1 && "grid-cols-2",
          )}
        >
          {videos.map((video, index) => (
            <VideoAttachmentTile
              key={video.id}
              attachment={video}
              cornerClass={videos.length === 1 && images.length === 0 ? mediaCornerClass : undefined}
              onOpen={(el) => openLightbox(videoGalleryItems, index, el)}
            />
          ))}
        </div>
      )}

      {files.length > 0 && (
        <div className="flex flex-wrap justify-end gap-1.5">
          {files.map((att) => (
            <ContextChip
              key={att.id}
              kind="file"
              value={att.path || `${att.id}/${att.name}`}
              label={att.name}
              className="max-w-56 rounded-full bg-surface-1 px-2.5 py-1 text-caption transition-colors duration-snap ease-out hover:layers-1-fill-ghost-hover"
              onClick={() =>
                onOpenFile?.({
                  id: att.id,
                  path: att.path,
                  title: att.name,
                  url: att.url,
                  mime: att.mimeType,
                })
              }
            />
          ))}
        </div>
      )}
    </div>
  )
}

const BUBBLE_COLUMN_CLASS =
  "relative flex w-fit min-w-0 max-w-[max(calc(100%-clamp(7.5rem,37.5%-2.25rem,15rem)),12rem)] flex-col max-md:max-w-full"

interface ProseAgentBubbleProps {
  readonly text: string
  readonly isStreaming: boolean
  readonly allowSignOff: boolean
  readonly messageRef?: string
  readonly tail: boolean
  readonly groupedWithPrev: boolean
  readonly groupedWithNext: boolean
  readonly parsedQuote: ParsedQuote | null | undefined
  readonly sessionId?: string
  readonly onMouseDown: () => void
  readonly onDoubleClick: (event: MouseEvent<HTMLDivElement>) => void
  readonly reactionEl: ReactNode
  readonly actionBarEl: ReactNode
  readonly children: ReactNode
}

/**
 * Individual assistant prose bubble that owns its own `useStreamMotion` and `data-air` edge.
 * Keeping motion scoped to each `.tk-bubble-agent` ensures growth in a visual/diagram card or
 * later prose segment never clips, masks, or wipes out already-settled prose above it.
 */
function ProseAgentBubble({
  text,
  isStreaming,
  allowSignOff,
  messageRef,
  tail,
  groupedWithPrev,
  groupedWithNext,
  parsedQuote,
  sessionId,
  onMouseDown,
  onDoubleClick,
  reactionEl,
  actionBarEl,
  children,
}: ProseAgentBubbleProps) {
  const streamMotionRef = useStreamMotion<HTMLDivElement>(isStreaming, text)
  const air = useAirEdge(isStreaming, allowSignOff)

  return (
    <div className="flex w-full items-center justify-start gap-sm max-md:flex-col max-md:items-start max-md:gap-1 @max-[500px]/timeline:flex-col @max-[500px]/timeline:items-start @max-[500px]/timeline:gap-1 pointer-coarse:flex-col pointer-coarse:items-start pointer-coarse:gap-1">
      <div className={cn(BUBBLE_COLUMN_CLASS, "items-start")}>
        <div
          ref={streamMotionRef}
          data-air={air}
          data-agent-message-bubble=""
          data-ref={messageRef}
          data-tail={tail ? "true" : undefined}
          data-group-prev={groupedWithPrev ? "true" : undefined}
          data-group-next={groupedWithNext ? "true" : undefined}
          dir="auto"
          onMouseDown={onMouseDown}
          onDoubleClick={onDoubleClick}
          className="tk-bubble-agent min-w-0 max-w-full text-body"
        >
          {parsedQuote && (
            <ReplyQuoteBlock quote={parsedQuote} side="agent" sessionId={sessionId} />
          )}
          {children}
        </div>
        {reactionEl}
      </div>
      {actionBarEl}
    </div>
  )
}

function DefaultMessageBubble(props: MessageBubbleProps) {
  const [actionsOpen, setActionsOpen] = useState(false)
  const selectionAtMouseDownRef = useRef(false)
  const handleMouseDownSnapshot = () => {
    selectionAtMouseDownRef.current = hasNonEmptySelection()
  }
  const reaction = useMessageReaction(props.sessionId, props.messageRef)
  const safeText = typeof props.text === "string" ? props.text : ""

  const { parsedQuote, displayBody } = useMemo(() => {
    const parsedQuote = parseQuote(safeText)
    return { parsedQuote, displayBody: parsedQuote ? parsedQuote.body : safeText }
  }, [safeText])

  if (props.role === "user") {
    const {
      messageRef,
      sessionId,
      timestamp,
      attachments = [],
      tail,
      groupNext,
      groupedWithPrev = false,
      groupedWithNext,
      status,
      isRoutine,
      renderMarkdown,
      onOpenFile,
      onOpenThread,
      onOpenImage,
      className,
    } = props

    const safeAttachments = (attachments ?? []).filter((att) => att != null)
    const effectiveGroupNext = groupedWithNext ?? groupNext ?? false
    const effectiveTail = tail ?? !effectiveGroupNext
    const isPending = status === "sending" || status === "queued"
    const showUserBubble = displayBody.length > 0 || Boolean(parsedQuote)
    const cleanReplyText =
      plainText(displayBody) ||
      safeAttachments.map((att) => att.name).join(", ") ||
      ""
    const copyText = displayBody

    const handleDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
      if (!sessionId || !messageRef || isPending) return
      if (!shouldTriggerDoubleClickReply(event, selectionAtMouseDownRef.current)) return
      replyToMessage(sessionId, { ref: messageRef, text: cleanReplyText })
    }

    return (
      <div
        data-side="me"
        className={cn("group flex w-full flex-col", reaction && "pb-4", className)}
      >
        <div className="flex w-full items-center justify-end gap-sm max-md:flex-col-reverse max-md:items-end max-md:gap-1 @max-[500px]/timeline:flex-col-reverse @max-[500px]/timeline:items-end @max-[500px]/timeline:gap-1 pointer-coarse:flex-col-reverse pointer-coarse:items-end pointer-coarse:gap-1">
          {!isPending && (
            <div
              // Hover-only actions are not content: skullet leaves them out of every skeleton.
              skullet-ignore=""
              className={cn(
                "flex shrink-0 items-center",
                reaction && "max-md:mt-3 pointer-coarse:mt-3",
                actionsOpen
                  ? "opacity-100"
                  : "opacity-0 transition-opacity duration-0 group-hover:opacity-100 group-hover:duration-snap group-focus-within:opacity-100 group-focus-within:duration-snap pointer-coarse:opacity-100",
              )}
            >
              <MuseActionBar
                side="me"
                sessionId={sessionId}
                messageRef={messageRef}
                copyText={copyText}
                replyText={cleanReplyText}
                timestamp={timestamp}
                selectedEmoji={reaction?.emoji}
                onOpenChange={setActionsOpen}
              />
            </div>
          )}

          <div
            data-ref={showUserBubble ? undefined : messageRef}
            onMouseDown={handleMouseDownSnapshot}
            onDoubleClick={showUserBubble ? undefined : handleDoubleClick}
            className={cn(BUBBLE_COLUMN_CLASS, "items-end", !showUserBubble && "rounded-xl")}
          >
            <AttachmentStrip
              attachments={safeAttachments}
              showUserBubble={showUserBubble}
              groupedWithPrev={groupedWithPrev}
              groupedWithNext={effectiveGroupNext}
              onOpenFile={onOpenFile}
            />

            {showUserBubble && (
              <div
                data-user-message-bubble=""
                data-ref={messageRef}
                onMouseDown={handleMouseDownSnapshot} onDoubleClick={handleDoubleClick}
                className={cn(
                  "tk-bubble-me min-w-0 max-w-full text-body [--context-chip-message-ink:currentColor] transition-opacity duration-fast ease-out",
                  status === "sending" && "opacity-70",
                  status === "queued" && "opacity-85",
                )}
                data-tail={effectiveTail ? "true" : undefined}
                data-group-prev={groupedWithPrev ? "true" : undefined}
                data-group-next={effectiveGroupNext ? "true" : undefined}
                dir={dirOf(displayBody)}
              >
                {parsedQuote && (
                  <ReplyQuoteBlock quote={parsedQuote} side="me" sessionId={sessionId} />
                )}
                {isRoutine && (
                  <span className="mb-1 inline-block rounded-chip bg-fill-control px-1.5 py-0.5 text-3xs font-medium uppercase tracking-wide text-secondary">
                    Routine
                  </span>
                )}
                {displayBody.length > 0 &&
                  (renderMarkdown ? (
                    renderMarkdown({
                      content: displayBody,
                      isStreaming: false,
                      side: "me",
                      lineBreaks: true,
                      sessionId,
                      onOpenFile,
                      onOpenThread,
                      onOpenImage,
                    })
                  ) : (
                    <UserTextWithMentions
                      text={displayBody}
                      onOpenFile={onOpenFile}
                      onOpenThread={onOpenThread}
                    />
                  ))}
              </div>
            )}

            {sessionId && messageRef && (
              <ReactionBadge
                side="me"
                reaction={reaction}
                onClear={() => {
                  if (reaction) toggleMessageReaction(sessionId, messageRef, reaction.emoji)
                }}
              />
            )}

            {isPending && (
              <div className="mt-1 mr-1.5 flex items-center gap-1 text-2xs text-muted">
                <AppIcon icon={Clock01Icon} className="size-3" />
                <span>{status === "queued" ? "Queued" : "Sending…"}</span>
              </div>
            )}
          </div>
        </div>
      </div>
    )
  }

  const {
    messageRef,
    timestamp,
    isStreaming = false,
    sessionId,
    tail,
    groupedWithPrev = false,
    groupedWithNext = false,
    renderMarkdown,
    onOpenFile,
    onOpenThread,
    onOpenImage,
    className,
  } = props

  const effectiveTail = tail ?? !groupedWithNext

  const cleanReplyText = plainText(displayBody)

  const handleDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!sessionId || !messageRef || isStreaming) return
    if (!shouldTriggerDoubleClickReply(event, selectionAtMouseDownRef.current)) return
    replyToMessage(sessionId, { ref: messageRef, text: cleanReplyText })
  }

  const segments = useMemo(
    () => (renderMarkdown ? splitOpenUISegments(displayBody, isStreaming) : null),
    [displayBody, isStreaming, renderMarkdown],
  )
  const hasVisualSegment = Boolean(segments && segments.some(isBreakoutSegment))

  const actionBarEl = !isStreaming ? (
    <div
      skullet-ignore=""
      className={cn(
        "flex shrink-0 items-center",
        reaction && "max-md:mt-3 pointer-coarse:mt-3",
        actionsOpen
          ? "opacity-100"
          : "opacity-0 transition-opacity duration-0 group-hover:opacity-100 group-hover:duration-snap group-hover/assistant:opacity-100 group-hover/assistant:duration-snap group-focus-within:opacity-100 group-focus-within:duration-snap pointer-coarse:opacity-100",
      )}
    >
      <MuseActionBar
        side="agent"
        sessionId={sessionId}
        messageRef={messageRef}
        copyText={displayBody}
        replyText={cleanReplyText}
        timestamp={timestamp}
        selectedEmoji={reaction?.emoji}
        onOpenChange={setActionsOpen}
      />
    </div>
  ) : null

  const reactionEl =
    sessionId && messageRef ? (
      <ReactionBadge
        side="agent"
        reaction={reaction}
        onClear={() => {
          if (reaction) toggleMessageReaction(sessionId, messageRef, reaction.emoji)
        }}
      />
    ) : null

  const visibleSegments = useMemo(() => {
    if (!renderMarkdown || !segments) return null
    const filtered = segments.filter((seg) => seg.kind !== "prose" || seg.text.trim().length > 0)
    return filtered.length > 0 ? filtered : [{ kind: "prose" as const, text: displayBody }]
  }, [displayBody, renderMarkdown, segments])

  if (visibleSegments && renderMarkdown) {
    const firstProseIdx = visibleSegments.findIndex((seg) => seg.kind === "prose")
    const lastIdx = visibleSegments.length - 1

    return (
      <div
        data-side="agent"
        data-ref={hasVisualSegment ? messageRef : undefined}
        className={cn(
          "group group/assistant flex w-full flex-col gap-2",
          reaction && "pb-4",
          className,
        )}
      >
        {firstProseIdx === -1 && parsedQuote && (
          <div className={cn(BUBBLE_COLUMN_CLASS, "items-start")}>
            <ReplyQuoteBlock quote={parsedQuote} side="agent" sessionId={sessionId} />
          </div>
        )}
        {visibleSegments.map((seg, idx) => {
          const isLast = idx === lastIdx
          if (seg.kind === "prose") {
            const showHeaderExtras = idx === firstProseIdx
            const proseContent = seg.text.trim()
            const proseStreaming = isStreaming && isLast
            return (
              <ProseAgentBubble
                key={`prose-${idx}`}
                text={proseContent}
                isStreaming={proseStreaming}
                allowSignOff={isLast && !isStreaming}
                messageRef={!hasVisualSegment ? messageRef : undefined}
                tail={isLast ? effectiveTail : false}
                groupedWithPrev={groupedWithPrev || idx > 0}
                groupedWithNext={groupedWithNext || !isLast}
                parsedQuote={showHeaderExtras ? parsedQuote : null}
                sessionId={sessionId}
                onMouseDown={handleMouseDownSnapshot}
                onDoubleClick={handleDoubleClick}
                reactionEl={isLast ? reactionEl : null}
                actionBarEl={isLast ? actionBarEl : null}
              >
                {renderMarkdown({
                  content: proseContent,
                  isStreaming: proseStreaming,
                  sessionId,
                  onOpenFile,
                  onOpenThread,
                  onOpenImage,
                })}
              </ProseAgentBubble>
            )
          }

          const fenced = serializeBreakoutSegment(seg)
          const diagram = isDiagramSegment(seg)
          return (
            <div
              key={`viz-${seg.kind}-${idx}`}
              data-breakout-visual={seg.kind}
              className="relative flex w-full flex-col items-start gap-1"
            >
              <div className={cn("relative w-full", !diagram && "max-w-[min(100%,44rem)]")}>
                {renderMarkdown({
                  content: fenced,
                  isStreaming: seg.open,
                  sessionId,
                  onOpenFile,
                  onOpenThread,
                  onOpenImage,
                })}
                {isLast && reactionEl}
              </div>
              {isLast && actionBarEl}
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <div
      data-side="agent"
      className={cn(
        "group group/assistant flex w-full flex-col",
        reaction && "pb-4",
        className,
      )}
    >
      <ProseAgentBubble
        text={displayBody}
        isStreaming={isStreaming}
        allowSignOff={!isStreaming}
        messageRef={messageRef}
        tail={effectiveTail}
        groupedWithPrev={groupedWithPrev}
        groupedWithNext={groupedWithNext}
        parsedQuote={parsedQuote}
        sessionId={sessionId}
        onMouseDown={handleMouseDownSnapshot}
        onDoubleClick={handleDoubleClick}
        reactionEl={reactionEl}
        actionBarEl={actionBarEl}
      >
        <PlainMarkdownFallback content={displayBody} />
      </ProseAgentBubble>
    </div>
  )
}

export function MessageBubble(props: MessageBubbleProps) {
  return (
    <ExclusiveSlot
      name="chat.message"
      props={{
        role: props.role,
        text: props.text,
        sessionId: props.sessionId,
        messageRef: props.messageRef,
        timestamp: props.timestamp,
        isStreaming: props.role === "assistant" ? Boolean(props.isStreaming) : false,
      }}
    >
      <DefaultMessageBubble {...props} />
    </ExclusiveSlot>
  )
}
