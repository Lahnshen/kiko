import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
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
  Download04Icon,
  SmilePlusIcon,
  Tick01Icon,
} from "@hugeicons/core-free-icons"
import { AppIcon, MoreDotsIcon } from "~/components/ui/huge-icon"
import { isImage, isVideo } from "~/chat/composer/attachments"
import { downloadBackendFile } from "~/lib/backend-config"
import { knownFileSize } from "~/lib/uploaded-file-cache"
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
  QUICK_REACTIONS,
  REACTION_DRIFT_BITS,
  REACTION_FX_DURATION_MS,
  reactionBitOf,
  reactionHueOf,
  reactionTwemojiSrc,
  toggleMessageReaction,
  useMessageReaction,
  type ReactionEntry,
} from "~/chat/reactions"
import { AttachmentImage } from "~/components/chat/AttachmentImage"
import {
  AttachmentPictogram,
  attachmentExtOf,
  formatCompactAttachmentSize,
} from "~/components/chat/AttachmentPictogram"
import { ContextChip } from "~/components/chat/ContextChip"
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "~/components/ui/menu"
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover"
import { dirOf } from "~/lib/dir"
import { downloadMedia } from "~/lib/mediaContent"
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

type ReactionBitStyle = CSSProperties & {
  "--dx": string
  "--dy": string
  "--sway": string
  "--delay": string
  "--ox": string
  "--sz": string
}

type ReactionAuraStyle = CSSProperties & {
  "--tk-react-hue": string
}

function ReactionEmoji({ emoji, decorative }: { readonly emoji: string; readonly decorative?: boolean }) {
  const src = reactionTwemojiSrc(emoji)
  return (
    <span className="tk-react-emo" aria-hidden={decorative || undefined}>
      {src ? <img src={src} alt={decorative ? "" : emoji} draggable={false} /> : emoji}
    </span>
  )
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

const REACTION_EXIT_MS = 150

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
  const [exiting, setExiting] = useState<ReactionEntry | null>(null)
  const [fxDoneSeq, setFxDoneSeq] = useState<number>(mountedSeq)
  const prevReactionRef = useRef<ReactionEntry | undefined>(reaction)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- manages the 150ms scale-out exit timer and 2.35s drift-FX cleanup timer
  useEffect(() => {
    const prev = prevReactionRef.current
    prevReactionRef.current = reaction

    if (!reaction && prev) {
      setExiting(prev)
      const exitTimer = window.setTimeout(() => setExiting(null), REACTION_EXIT_MS)
      return () => window.clearTimeout(exitTimer)
    }

    if (reaction) {
      setExiting(null)
      if (reaction.seq > 0 && reaction.seq !== mountedSeq) {
        const doneSeq = reaction.seq
        const fxTimer = window.setTimeout(() => setFxDoneSeq(doneSeq), REACTION_FX_DURATION_MS)
        return () => window.clearTimeout(fxTimer)
      }
    }
    return undefined
  }, [reaction, mountedSeq])

  const shown = reaction ?? exiting
  if (!shown) return null

  const isLeaving = !reaction
  const isFresh = !isLeaving && shown.seq > 0 && shown.seq !== mountedSeq
  const showFx = isFresh && fxDoneSeq !== shown.seq
  const hue = reactionHueOf(shown.emoji)
  const bitEmoji = reactionBitOf(shown.emoji)
  const auraStyle: ReactionAuraStyle = { "--tk-react-hue": hue }

  return (
    <span className={cn("tk-react-anchor", side === "agent" ? "right-2" : "left-2")}>
      {showFx ? (
        <span key={`aura-${shown.seq}`} className="tk-react-aura" style={auraStyle} aria-hidden="true" />
      ) : null}
      <button
        key={isLeaving ? `leave-${shown.seq}` : `pill-${shown.seq}`}
        type="button"
        aria-label={`Remove ${shown.emoji} reaction`}
        disabled={isLeaving}
        onClick={(event) => {
          event.stopPropagation()
          onClear()
        }}
        className="tk-react-badge"
        data-new={isFresh ? "" : undefined}
        data-leaving={isLeaving ? "" : undefined}
      >
        <ReactionEmoji emoji={shown.emoji} />
      </button>
      {showFx ? (
        <span key={`bits-${shown.seq}`} className="tk-react-bits" aria-hidden="true">
          {bitEmoji ? (
            REACTION_DRIFT_BITS.map((bit, index) => {
              const style: ReactionBitStyle = {
                "--dx": `${bit.dx}px`,
                "--dy": `${bit.dy}px`,
                "--sway": `${bit.sway}px`,
                "--delay": `${bit.delayMs}ms`,
                "--ox": `${bit.dx * 0.2}px`,
                "--sz": `${bit.size}px`,
              }
              return (
                <span key={index} className="tk-react-bit" style={style}>
                  <ReactionEmoji emoji={bitEmoji} decorative />
                </span>
              )
            })
          ) : (
            <span className="tk-react-ring" style={auraStyle} />
          )}
        </span>
      ) : null}
    </span>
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
                "tk-react-pick-btn flex size-8 cursor-pointer items-center justify-center rounded-full text-reaction text-primary transition-colors duration-fast ease-out hover:bg-fill-ghost-hover",
                selectedEmoji === emoji && "bg-fill-ghost-selected",
              )}
            >
              <ReactionEmoji emoji={emoji} />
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

// Matches t3code's TimelineUserMessageRow: past 4 files, show 3 and fold the rest behind a toggle.
const USER_FILE_CARDS_FOLD_AT = 4

type SentRevealStyle = CSSProperties & {
  "--tk-sent-delay"?: string
}

function SentAttachmentImage({
  name,
  mimeType,
  src,
  className,
}: {
  readonly name: string
  readonly mimeType?: string
  readonly src?: string
  readonly className?: string
}) {
  const imgRef = useRef<HTMLImageElement | null>(null)
  const [loaded, setLoaded] = useState(false)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- clears blur-up immediately if the image is already cached in memory
  useEffect(() => {
    const el = imgRef.current
    if (el && el.complete && el.naturalWidth > 0) {
      setLoaded(true)
    }
  }, [src])

  return (
    <AttachmentImage
      imgRef={imgRef}
      name={name}
      mimeType={mimeType}
      src={src}
      alt={name}
      decoding="async"
      onLoad={() => setLoaded(true)}
      onError={() => setLoaded(true)}
      className={cn("tk-sent-img", loaded && "tk-sent-img-loaded", className)}
    />
  )
}

function VideoAttachmentTile({
  attachment,
  cornerClass,
  isPending,
  revealDelayMs,
  onOpen,
}: {
  readonly attachment: MessageAttachment
  readonly cornerClass?: string
  readonly isPending: boolean
  readonly revealDelayMs: number
  readonly onOpen: (el: HTMLElement) => void
}) {
  const [duration, setDuration] = useState<number | null>(null)
  const videoSrc = attachment.url ? `${attachment.url}#t=0.1` : undefined
  const style: SentRevealStyle = { "--tk-sent-delay": `${revealDelayMs}ms` }

  return (
    <button
      type="button"
      data-kind="video"
      data-pending={isPending ? "" : undefined}
      aria-label={`Play ${attachment.name}`}
      style={style}
      onClick={(event) => onOpen(event.currentTarget)}
      className={cn(
        MEDIA_EDGE_OVERLAY_CLASS,
        "tk-sent-att tk-sent-media block aspect-[4/3] w-full cursor-zoom-in overflow-hidden rounded-2xl bg-scrim ring-1 ring-inset ring-line focus-visible:outline-none focus-visible:shadow-focus [&_video]:block [&_video]:size-full [&_video]:object-cover",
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
      <span className="tk-sent-ply" aria-hidden="true">
        <svg viewBox="0 0 10 10">
          <path d="M2 1l7 4-7 4z" />
        </svg>
      </span>
      {duration !== null && (
        <span className="tk-sent-dur" aria-hidden="true">
          {`${Math.floor(duration / 60)}:${String(Math.floor(duration % 60)).padStart(2, "0")}`}
        </span>
      )}
      <span className="tk-sent-veil" aria-hidden="true" />
    </button>
  )
}

function SentUserFileCard({
  attachment,
  sizeBytes,
  isPending,
  cornerClass,
  revealDelayMs,
  onOpenFile,
}: {
  readonly attachment: MessageAttachment
  readonly sizeBytes?: number
  readonly isPending: boolean
  readonly cornerClass?: string
  readonly revealDelayMs: number
  readonly onOpenFile?: (file: OpenFileTarget) => void
}) {
  const ext = (attachmentExtOf(attachment.name) || "FILE").toUpperCase().slice(0, 6)
  const resolvedUrl = attachment.url || KIKO_API.file(attachment.id)
  const sizeLabel = sizeBytes !== undefined && sizeBytes > 0 ? formatCompactAttachmentSize(sizeBytes) : null
  const subtitle = isPending ? "Sending…" : sizeLabel ? `${ext} · ${sizeLabel}` : ext
  const style: SentRevealStyle = { "--tk-sent-delay": `${revealDelayMs}ms` }

  const handleOpen = (from: HTMLElement) => {
    if (isPending) return
    if (onOpenFile) {
      onOpenFile({
        id: attachment.id,
        path: attachment.path,
        title: attachment.name,
        url: resolvedUrl,
        mime: attachment.mimeType,
      })
      return
    }
    openLightbox(
      [
        {
          id: attachment.id,
          name: attachment.name,
          src: resolvedUrl,
          mime: attachment.mimeType,
          size: sizeBytes,
        },
      ],
      0,
      from,
    )
  }

  const handleDownload = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (isPending) return
    if (resolvedUrl.startsWith("/")) {
      downloadBackendFile(resolvedUrl, attachment.name)
      return
    }
    void downloadMedia(resolvedUrl, attachment.name).catch((error: unknown) => {
      pushAppToast({
        type: "error",
        title: `Couldn’t download ${attachment.name}`,
        description: error instanceof Error ? error.message : String(error),
      })
    })
  }

  return (
    <div
      data-sent-file-card=""
      data-pending={isPending ? "" : undefined}
      style={style}
      className={cn(
        "tk-sent-att tk-sent-file flex w-64 max-w-full items-center gap-1 rounded-2xl bg-field py-2 ps-2.5 pe-1.5 text-primary shadow-edge",
        cornerClass,
      )}
    >
      <button
        type="button"
        disabled={isPending}
        aria-label={`Preview ${attachment.name}`}
        onClick={(event) => handleOpen(event.currentTarget)}
        className="group/file flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-xl text-left outline-none disabled:cursor-default"
      >
        <span className="tk-sent-pg" aria-hidden="true">
          <AttachmentPictogram name={attachment.name} />
        </span>
        <span className="min-w-0 flex-1">
          <span
            title={attachment.name}
            className="block truncate text-footnote font-medium text-primary group-hover/file:underline"
            dir={dirOf(attachment.name)}
          >
            {attachment.name}
          </span>
          <span className="block truncate text-caption tabular-nums text-muted">
            {isPending ? <span className="tk-at-sh">{subtitle}</span> : subtitle}
          </span>
        </span>
      </button>
      <button
        type="button"
        disabled={isPending}
        aria-label={isPending ? `Sending ${attachment.name}` : `Download ${attachment.name}`}
        title={isPending ? "Sending…" : `Download ${attachment.name}`}
        onClick={handleDownload}
        className="relative z-1 inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-secondary transition-colors duration-fast ease-out hover:bg-hover hover:text-primary disabled:pointer-events-none disabled:opacity-40"
      >
        <AppIcon icon={Download04Icon} size={14} aria-hidden="true" />
      </button>
      <span className="tk-sent-veil" aria-hidden="true" />
    </div>
  )
}

function SentUserFileCards({
  files,
  isPending,
  hasMediaAbove,
  showUserBubble,
  groupedWithPrev,
  groupedWithNext,
  baseDelayMs,
  onOpenFile,
}: {
  readonly files: readonly MessageAttachment[]
  readonly isPending: boolean
  readonly hasMediaAbove: boolean
  readonly showUserBubble: boolean
  readonly groupedWithPrev: boolean
  readonly groupedWithNext: boolean
  readonly baseDelayMs: number
  readonly onOpenFile?: (file: OpenFileTarget) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const { data: storedFiles = [] } = useStoredFilesQuery()
  const storedSizeById = useMemo(
    () => new Map(storedFiles.map((file) => [file.id, file.size])),
    [storedFiles],
  )

  const foldable = files.length > USER_FILE_CARDS_FOLD_AT
  const shown = foldable && !expanded ? files.slice(0, USER_FILE_CARDS_FOLD_AT - 1) : files
  const hiddenCount = files.length - shown.length

  return (
    <div data-sent-file-cards="" className="flex max-w-full flex-col items-end gap-1">
      {shown.map((att, index) => {
        const isFirst = index === 0
        const isLast = index === shown.length - 1
        const cornerClass = cn(
          (hasMediaAbove || groupedWithPrev || !isFirst) && "rounded-tr-md",
          ((!isLast || !foldable) && (showUserBubble || groupedWithNext || !isLast)) && "rounded-br-md",
        )
        const resolvedSize = att.size ?? knownFileSize(att.id) ?? storedSizeById.get(att.id)
        return (
          <SentUserFileCard
            key={att.id}
            attachment={att}
            sizeBytes={resolvedSize}
            isPending={isPending}
            cornerClass={cornerClass}
            revealDelayMs={baseDelayMs + Math.min(index, 6) * 38}
            onOpenFile={onOpenFile}
          />
        )
      })}
      {foldable && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="cursor-pointer rounded-pill px-2 py-0.5 text-caption font-medium text-secondary transition-colors duration-fast ease-out hover:bg-hover hover:text-primary"
        >
          {expanded ? "Show less" : `Show ${hiddenCount} more`}
        </button>
      )}
    </div>
  )
}

function AttachmentStrip({
  attachments,
  showUserBubble,
  groupedWithPrev,
  groupedWithNext,
  isPending,
  onOpenFile,
}: {
  readonly attachments: readonly MessageAttachment[]
  readonly showUserBubble: boolean
  readonly groupedWithPrev: boolean
  readonly groupedWithNext: boolean
  readonly isPending: boolean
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

  const hasMedia = images.length > 0 || videos.length > 0
  const mediaCornerClass = cn(
    groupedWithPrev && "rounded-tr-md",
    (files.length > 0 || showUserBubble || groupedWithNext) && "rounded-br-md",
  )

  const imageGalleryItems: LightboxItem[] = images.map((img) => ({
    id: img.id,
    name: img.name,
    src: img.url,
    mime: img.mimeType,
    size: img.size ?? knownFileSize(img.id),
  }))

  const videoGalleryItems: LightboxItem[] = videos.map((vid) => ({
    id: vid.id,
    name: vid.name,
    src: vid.url,
    mime: vid.mimeType ?? videoMimeType({ name: vid.name, mimeType: "" }) ?? "video/mp4",
    size: vid.size ?? knownFileSize(vid.id),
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
          data-pending={isPending ? "" : undefined}
          className={cn(
            MEDIA_EDGE_OVERLAY_CLASS,
            "tk-sent-att tk-sent-media max-w-full overflow-hidden rounded-2xl bg-surface-1 ring-1 ring-inset ring-line",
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
            <SentAttachmentImage
              name={images[0].name}
              mimeType={images[0].mimeType}
              src={images[0].url}
              className="block h-48 w-auto min-w-24 max-w-full object-contain"
            />
          </button>
          <span className="tk-sent-veil" aria-hidden="true" />
        </div>
      )}

      {images.length > 1 && (
        <div
          data-layout="collage"
          data-count={images.length}
          data-pending={isPending ? "" : undefined}
          className={cn(
            MEDIA_EDGE_OVERLAY_CLASS,
            "tk-sent-att tk-sent-media grid w-80 max-w-full gap-px overflow-hidden rounded-2xl bg-line ring-1 ring-inset ring-line",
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
                <SentAttachmentImage
                  name={image.name}
                  mimeType={image.mimeType}
                  src={image.url}
                  className="block size-full object-cover"
                />
              </button>
            </div>
          ))}
          <span className="tk-sent-veil" aria-hidden="true" />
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
              isPending={isPending}
              revealDelayMs={(images.length > 0 ? 45 : 0) + Math.min(index, 4) * 38}
              cornerClass={videos.length === 1 && images.length === 0 ? mediaCornerClass : undefined}
              onOpen={(el) => openLightbox(videoGalleryItems, index, el)}
            />
          ))}
        </div>
      )}

      {files.length > 0 && (
        <SentUserFileCards
          files={files}
          isPending={isPending}
          hasMediaAbove={hasMedia}
          showUserBubble={showUserBubble}
          groupedWithPrev={groupedWithPrev}
          groupedWithNext={groupedWithNext}
          baseDelayMs={hasMedia ? 55 : 0}
          onOpenFile={onOpenFile}
        />
      )}
    </div>
  )
}

const BUBBLE_COLUMN_CLASS =
  "relative flex w-fit min-w-0 max-w-[max(calc(100%-clamp(7.5rem,37.5%-2.25rem,15rem)),12rem)] flex-col @max-[500px]/timeline:max-w-[92%] max-md:max-w-full"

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
    <div className="relative flex w-full items-center justify-start gap-sm max-md:flex-col max-md:items-start max-md:gap-1 pointer-coarse:flex-col pointer-coarse:items-start pointer-coarse:gap-1">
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

    const actionBarEl = !isPending ? (
      <div
        className={cn(
          "flex shrink-0 items-center @max-[500px]/timeline:absolute @max-[500px]/timeline:start-1 @max-[500px]/timeline:bottom-1 @max-[500px]/timeline:z-10 @max-[500px]/timeline:rounded-full @max-[500px]/timeline:bg-surface-panel/95 @max-[500px]/timeline:px-1 @max-[500px]/timeline:py-0.5 @max-[500px]/timeline:shadow-sm max-md:static max-md:bg-transparent max-md:p-0 max-md:shadow-none pointer-coarse:static pointer-coarse:bg-transparent pointer-coarse:p-0 pointer-coarse:shadow-none",
          !showUserBubble && "pb-1",
          reaction && "max-md:mt-3 pointer-coarse:mt-3",
          actionsOpen
            ? "pointer-events-auto opacity-100"
            : "pointer-events-none opacity-0 transition-opacity duration-0 group-hover:pointer-events-auto group-hover:opacity-100 group-hover:duration-snap group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-focus-within:duration-snap pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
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
    ) : null

    const attachmentStripEl =
      safeAttachments.length > 0 ? (
        <AttachmentStrip
          attachments={safeAttachments}
          showUserBubble={showUserBubble}
          groupedWithPrev={groupedWithPrev}
          groupedWithNext={effectiveGroupNext}
          isPending={isPending}
          onOpenFile={onOpenFile}
        />
      ) : null

    const reactionEl =
      sessionId && messageRef ? (
        <ReactionBadge
          side="me"
          reaction={reaction}
          onClear={() => {
            if (reaction) toggleMessageReaction(sessionId, messageRef, reaction.emoji)
          }}
        />
      ) : null

    const pendingEl = isPending ? (
      <div className="mt-1 mr-1.5 flex items-center gap-1 text-2xs text-muted">
        <AppIcon icon={Clock01Icon} className="size-3" />
        <span>{status === "queued" ? "Queued" : "Sending…"}</span>
      </div>
    ) : null

    return (
      <div
        data-side="me"
        className={cn("group flex w-full flex-col items-end", reaction && "pb-4", className)}
      >
        {showUserBubble && attachmentStripEl && (
          <div className={cn(BUBBLE_COLUMN_CLASS, "items-end")}>{attachmentStripEl}</div>
        )}

        <div
          className={cn(
            "relative flex w-full justify-end gap-sm max-md:flex-col-reverse max-md:items-end max-md:gap-1 pointer-coarse:flex-col-reverse pointer-coarse:items-end pointer-coarse:gap-1",
            showUserBubble ? "items-center" : "items-end",
          )}
        >
          {actionBarEl}

          <div
            data-ref={showUserBubble ? undefined : messageRef}
            onMouseDown={handleMouseDownSnapshot}
            onDoubleClick={showUserBubble ? undefined : handleDoubleClick}
            className={cn(BUBBLE_COLUMN_CLASS, "items-end", !showUserBubble && "rounded-xl")}
          >
            {!showUserBubble && attachmentStripEl}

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
                data-group-prev={groupedWithPrev || safeAttachments.length > 0 ? "true" : undefined}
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

            {reactionEl}
            {pendingEl}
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
      className={cn(
        "flex shrink-0 items-center @max-[500px]/timeline:absolute @max-[500px]/timeline:end-1 @max-[500px]/timeline:bottom-1 @max-[500px]/timeline:z-10 @max-[500px]/timeline:rounded-full @max-[500px]/timeline:bg-surface-panel/95 @max-[500px]/timeline:px-1 @max-[500px]/timeline:py-0.5 @max-[500px]/timeline:shadow-sm max-md:static max-md:bg-transparent max-md:p-0 max-md:shadow-none pointer-coarse:static pointer-coarse:bg-transparent pointer-coarse:p-0 pointer-coarse:shadow-none",
        reaction && "max-md:mt-3 pointer-coarse:mt-3",
        actionsOpen
          ? "pointer-events-auto opacity-100"
          : "pointer-events-none opacity-0 transition-opacity duration-0 group-hover:pointer-events-auto group-hover:opacity-100 group-hover:duration-snap group-hover/assistant:pointer-events-auto group-hover/assistant:opacity-100 group-hover/assistant:duration-snap group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-focus-within:duration-snap pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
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
