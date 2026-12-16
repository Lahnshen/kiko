import {
  Cancel01Icon,
  Image01Icon,
  RotateClockwiseIcon,
  WifiOff01Icon,
} from "@hugeicons/core-free-icons"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from "react"
import { prepareVideoFirstFrame } from "@kiko/client/lib/videoFirstFrame"
import { isHeicImageFile } from "@kiko/client/timeline/lib/imageCompression"
import { isImage, isVideo, type Attachment } from "~/chat/composer/attachments"
import {
  attachVideoThumbnail,
  buildExpandedImagePreview,
  type ExpandedImagePreview,
} from "~/chat/composer/ExpandedImagePreview"
import { AttachmentImage } from "~/components/chat/AttachmentImage"
import {
  AttachmentPictogram,
  formatCompactAttachmentSize,
  splitMiddleAttachmentName,
} from "~/components/chat/AttachmentPictogram"
import { ComposerImageThumbnail } from "~/components/chat/ComposerImageThumbnail"
import { AppIcon } from "~/components/ui/huge-icon"

export { formatCompactAttachmentSize }

const MB = 1048576
const KB = 1024

/** Progress pair in the total's unit ("2.1 / 6.4 MB" or "92 / 184 KB"). */
export function formatAttachmentByteProgress(doneBytes: number, totalBytes: number): string {
  if (totalBytes <= 0) return "0 KB"
  const clamped = Math.max(0, Math.min(totalBytes, doneBytes))
  if (totalBytes >= MB) {
    return `${(clamped / MB).toFixed(1)} / ${formatCompactAttachmentSize(totalBytes)}`
  }
  return `${Math.round(clamped / KB)} / ${formatCompactAttachmentSize(totalBytes)}`
}

function formatVideoDuration(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return ""
  const total = Math.round(sec)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`
}

type TileKind = "image" | "video" | "file"

function tileKindOf(item: Attachment): TileKind {
  if (item.status === "rejected") return "file"
  if (isImage(item.name, item.mime)) {
    // HEIC before conversion has no browser-renderable thumbnail yet; render as a file chip with "HEIC" + "Converting".
    if (isHeicImageFile({ name: item.name, type: item.mime }) && item.status === "preparing") {
      return "file"
    }
    return item.file || item.preview ? "image" : "file"
  }
  if (isVideo(item.name, item.mime)) {
    return item.file ? "video" : "file"
  }
  return "file"
}

function ComposerImageFallback() {
  return (
    <span role="img" aria-label="Image attachment" className="flex size-full items-center justify-center p-3 text-secondary">
      <AppIcon icon={Image01Icon} aria-hidden="true" className="size-4" />
    </span>
  )
}

function ComposerVideoThumbnail({ file }: { readonly file: File }) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- attaches the local video object URL to the video element and revokes it on change
  useEffect(() => {
    const el = videoRef.current
    if (!el) return
    return attachVideoThumbnail(el, file)
  }, [file])
  return (
    <video
      ref={videoRef}
      muted
      playsInline
      preload="metadata"
      aria-hidden="true"
      onLoadedMetadata={(event) => prepareVideoFirstFrame(event.currentTarget)}
      className="tk-at-th pointer-events-none"
    />
  )
}

type TileStyle = CSSProperties & {
  "--f": string
  "--p": string
  transitionDelay?: string
}

type ScrollbarStyle = CSSProperties & {
  "--sl": string
  "--sw": string
}

interface AttachmentTileProps {
  readonly item: Attachment
  readonly allItems: readonly Attachment[]
  readonly enterDelayMs: number
  readonly leaving: boolean
  readonly onRemove: (key: string) => void
  readonly onRetry: (key: string) => void
  readonly onExpandImage: (preview: ExpandedImagePreview, from: HTMLElement) => void
  readonly onPreviewFile: (key: string, from: HTMLElement) => void
  readonly onNavigateKey: (event: KeyboardEvent<HTMLDivElement>, key: string) => void
}

function AttachmentTile({
  item,
  allItems,
  enterDelayMs,
  leaving,
  onRemove,
  onRetry,
  onExpandImage,
  onPreviewFile,
  onNavigateKey,
}: AttachmentTileProps) {
  const tileRef = useRef<HTMLDivElement | null>(null)
  const [entering, setEntering] = useState(true)
  const [gone, setGone] = useState(false)
  const [justDone, setJustDone] = useState(false)
  const [retryingSpin, setRetryingSpin] = useState(false)
  const [dupPulse, setDupPulse] = useState(false)
  const prevStatusRef = useRef(item.status)
  const prevDupRef = useRef(item.duplicatePulse)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- clears the initial width:0 arrive class on the next animation frames
  useEffect(() => {
    let raf2 = 0
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setEntering(false))
    })
    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
    }
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- advances leave animation to width:0 on the next animation frame
  useEffect(() => {
    if (!leaving) {
      setGone(false)
      return
    }
    const raf = requestAnimationFrame(() => setGone(true))
    return () => cancelAnimationFrame(raf)
  }, [leaving])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- triggers a single 460ms settle pulse when transitioning into ready
  useEffect(() => {
    const prev = prevStatusRef.current
    prevStatusRef.current = item.status
    if (prev !== "ready" && item.status === "ready") {
      setJustDone(true)
      const timer = window.setTimeout(() => setJustDone(false), 480)
      return () => window.clearTimeout(timer)
    }
    return undefined
  }, [item.status])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- scrolls to and pulses the existing tile when the user drops a duplicate image
  useEffect(() => {
    if (item.duplicatePulse === prevDupRef.current) return
    prevDupRef.current = item.duplicatePulse
    tileRef.current?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "smooth" })
    setDupPulse(true)
    const timer = window.setTimeout(() => setDupPulse(false), 500)
    return () => window.clearTimeout(timer)
  }, [item.duplicatePulse])

  const kind = tileKindOf(item)
  const isMediaTile = kind === "image" || kind === "video"

  // Fog: full while preparing, thins as bytes upload, light haze while reading, gone when ready/failed/rejected.
  const fogAmount =
    item.status === "preparing"
      ? 1
      : item.status === "uploading" || item.status === "waiting"
        ? Math.max(0.12, 1 - item.progress * 0.88)
        : item.status === "reading"
          ? 0.35
          : 0

  const sharpenP =
    item.status === "preparing"
      ? 0
      : item.status === "uploading" || item.status === "waiting"
        ? Math.min(1, 0.1 + item.progress * 0.9)
        : 1

  const tileStyle: TileStyle = {
    "--f": fogAmount.toFixed(3),
    "--p": sharpenP.toFixed(3),
    ...(entering && enterDelayMs > 0 ? { transitionDelay: `${enterDelayMs}ms` } : {}),
  }

  const tooltip =
    item.status === "failed" || item.status === "rejected"
      ? `${item.name}\n${item.error ?? item.shortError ?? "Didn’t upload"}`
      : `${item.name}, ${formatCompactAttachmentSize(item.size)}`

  const handleTileClick = (event: MouseEvent<HTMLDivElement>) => {
    if (leaving) return
    if (item.status === "failed") {
      setRetryingSpin(true)
      window.setTimeout(() => setRetryingSpin(false), 620)
      onRetry(item.key)
      return
    }
    if (item.status === "rejected" || item.status === "preparing") return
    if (kind === "image" && item.file) {
      const preview = buildExpandedImagePreview(mediaAttachments(allItems), item.key)
      if (preview) onExpandImage(preview, event.currentTarget)
      return
    }
    if (kind === "video" && item.file) {
      const preview = buildExpandedImagePreview([item], item.key)
      if (preview) onExpandImage(preview, event.currentTarget)
      return
    }
    onPreviewFile(item.key, event.currentTarget)
  }

  const renderStatusLine = () => {
    switch (item.status) {
      case "preparing":
        return <span className="tk-at-sh">{item.prepLabel ?? "Preparing"}</span>
      case "uploading":
        return <span className="tk-at-sh">Uploading</span>
      case "reading":
        return <span className="tk-at-sh">Reading</span>
      case "waiting":
        return (
          <>
            <AppIcon icon={WifiOff01Icon} className="tk-at-hi" aria-hidden="true" />
            <span>Offline</span>
          </>
        )
      case "failed":
        return <span>{item.shortError ?? "Didn’t upload"}</span>
      case "rejected":
        return <span>{item.shortError ?? "Rejected"}</span>
      default:
        return <span>{formatCompactAttachmentSize(item.size)}</span>
    }
  }

  const [nameHead, nameTail] = splitMiddleAttachmentName(item.name)
  const durationLabel = kind === "video" ? formatVideoDuration(item.durationSec) : ""

  return (
    <div
      ref={tileRef}
      role="listitem"
      tabIndex={0}
      title={tooltip}
      aria-label={item.name}
      data-at-tile=""
      data-at-key={item.key}
      data-k={kind}
      data-s={item.status}
      data-in={entering ? "" : undefined}
      data-out={leaving ? "" : undefined}
      data-gone={gone ? "" : undefined}
      data-done={justDone ? "" : undefined}
      data-dup={dupPulse ? "" : undefined}
      data-retrying={retryingSpin ? "" : undefined}
      data-chat-composer-expanded-image={kind === "image" ? "true" : undefined}
      style={tileStyle}
      className="tk-at-tl"
      onClick={handleTileClick}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          event.currentTarget.click()
          return
        }
        onNavigateKey(event, item.key)
      }}
    >
      <div className="tk-at-clip">
        {isMediaTile ? (
          <>
            {kind === "video" && item.file ? (
              <>
                <ComposerVideoThumbnail file={item.file} />
                <span className="tk-at-ply" aria-hidden="true">
                  <svg viewBox="0 0 10 10">
                    <path d="M2 1l7 4-7 4z" />
                  </svg>
                </span>
                {durationLabel ? <span className="tk-at-dur">{durationLabel}</span> : null}
              </>
            ) : item.file ? (
              <ComposerImageThumbnail
                file={item.file}
                alt={item.name}
                className="tk-at-th"
                fallback={
                  item.preview ? (
                    <AttachmentImage
                      name={item.name}
                      mimeType={item.mime}
                      src={item.preview}
                      alt={item.name}
                      className="tk-at-th"
                    />
                  ) : (
                    <ComposerImageFallback />
                  )
                }
              />
            ) : item.preview ? (
              <AttachmentImage
                name={item.name}
                mimeType={item.mime}
                src={item.preview}
                alt={item.name}
                className="tk-at-th"
              />
            ) : (
              <ComposerImageFallback />
            )}
            <span className="tk-at-fog" aria-hidden="true" />
            <span className="tk-at-shim" aria-hidden="true" />
            <span className="tk-at-rt" aria-hidden="true">
              <span>
                <AppIcon icon={RotateClockwiseIcon} className="tk-at-hi" />
              </span>
            </span>
          </>
        ) : (
          <>
            <div className="tk-at-fc">
              <span className="tk-at-pg">
                <AttachmentPictogram name={item.name} />
              </span>
              <span className="tk-at-tx">
                <span className="tk-at-nm">
                  <span className="tk-at-na">{nameHead}</span>
                  {nameTail ? <span className="tk-at-nb">{nameTail}</span> : null}
                </span>
                <span className="tk-at-ln">{renderStatusLine()}</span>
              </span>
            </div>
            <span className="tk-at-fog" aria-hidden="true" />
            <span className="tk-at-shim" aria-hidden="true" />
          </>
        )}
      </div>

      <button
        type="button"
        tabIndex={-1}
        className="tk-at-x"
        aria-label={`Remove ${item.name}`}
        onClick={(event) => {
          event.stopPropagation()
          onRemove(item.key)
        }}
      >
        <AppIcon icon={Cancel01Icon} className="tk-at-hi" aria-hidden="true" />
      </button>
    </div>
  )
}

export interface ComposerAttachmentTrayProps {
  readonly items: readonly Attachment[]
  readonly onRemove: (key: string) => void
  readonly onRetry: (key: string) => void
  readonly onExpandImage: (preview: ExpandedImagePreview, from: HTMLElement) => void
  readonly onPreviewFile: (key: string, from: HTMLElement) => void
}

const LEAVE_ANIM_MS = 380

/**
 * Round-5 horizontal composer attachment tray: 60px-tall single scrollable row where non-media
 * files appear as 228px chips with mono folded-page pictograms and photos/videos appear as 92px
 * thumbnails showing their own picture, draped in progressive fog + shimmer while working.
 */
export function ComposerAttachmentTray({
  items,
  onRemove,
  onRetry,
  onExpandImage,
  onPreviewFile,
}: ComposerAttachmentTrayProps) {
  const trayRef = useRef<HTMLDivElement | null>(null)
  const moveTimerRef = useRef<number | undefined>(undefined)
  const leaveTimersRef = useRef<Map<string, number>>(new Map())
  const prevKeysRef = useRef<Set<string>>(new Set())
  const batchDelayRef = useRef<Map<string, number>>(new Map())

  const [leavingGhosts, setLeavingGhosts] = useState<ReadonlyArray<{ readonly item: Attachment; readonly index: number }>>([])
  const itemsRef = useRef(items)
  itemsRef.current = items
  const [canScroll, setCanScroll] = useState(false)
  const [canLeft, setCanLeft] = useState(false)
  const [canRight, setCanRight] = useState(false)
  const [moving, setMoving] = useState(false)
  const [scrollMetrics, setScrollMetrics] = useState<{ readonly sl: number; readonly sw: number }>({ sl: 0, sw: 1 })

  // Compute stagger delays synchronously for newly added keys in this render.
  let newIndex = 0
  for (const item of items) {
    if (!prevKeysRef.current.has(item.key) && !batchDelayRef.current.has(item.key)) {
      batchDelayRef.current.set(item.key, Math.min(newIndex, 8) * 45)
      newIndex += 1
    }
  }

  const updateEdges = useCallback(() => {
    const el = trayRef.current
    if (!el) return
    const max = el.scrollWidth - el.clientWidth
    setCanScroll(max > 2)
    setCanLeft(el.scrollLeft > 2)
    setCanRight(el.scrollLeft < max - 2)
    setScrollMetrics({
      sw: max > 0 ? el.clientWidth / el.scrollWidth : 1,
      sl: max > 0 ? el.scrollLeft / el.scrollWidth : 0,
    })
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- tracks newly added tiles to reveal them smoothly and refresh edge fades
  useLayoutEffect(() => {
    const prev = prevKeysRef.current
    const addedCount = items.filter((item) => !prev.has(item.key)).length
    prevKeysRef.current = new Set(items.map((item) => item.key))
    for (const key of batchDelayRef.current.keys()) {
      if (!prevKeysRef.current.has(key)) batchDelayRef.current.delete(key)
    }
    updateEdges()
    if (addedCount > 0 && trayRef.current) {
      const reveal = () => {
        const el = trayRef.current
        if (!el) return
        el.scrollTo({ left: el.scrollWidth, behavior: "smooth" })
        updateEdges()
      }
      const t1 = window.setTimeout(reveal, 80)
      const t2 = window.setTimeout(reveal, 320 + Math.min(addedCount, 8) * 45)
      return () => {
        window.clearTimeout(t1)
        window.clearTimeout(t2)
      }
    }
    const t = window.setTimeout(updateEdges, 320)
    return () => window.clearTimeout(t)
  }, [items, updateEdges])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- binds non-passive wheel horizontal scroll and ResizeObserver on the tray DOM node
  useEffect(() => {
    const el = trayRef.current
    if (!el) return
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && el.scrollWidth > el.clientWidth) {
        event.preventDefault()
        el.scrollLeft += event.deltaY
      }
    }
    el.addEventListener("wheel", onWheel, { passive: false })
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(updateEdges) : null
    ro?.observe(el)
    return () => {
      el.removeEventListener("wheel", onWheel)
      ro?.disconnect()
    }
  }, [updateEdges])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- clears pending leave/scroll timers on unmount
  useEffect(() => {
    const timers = leaveTimersRef.current
    return () => {
      window.clearTimeout(moveTimerRef.current)
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const handleScroll = useCallback(() => {
    updateEdges()
    const el = trayRef.current
    if (!el || el.scrollWidth <= el.clientWidth) return
    setMoving(true)
    window.clearTimeout(moveTimerRef.current)
    moveTimerRef.current = window.setTimeout(() => setMoving(false), 800)
  }, [updateEdges])

  const requestRemove = useCallback(
    (key: string) => {
      if (leaveTimersRef.current.has(key)) return
      const index = itemsRef.current.findIndex((entry) => entry.key === key)
      const target = index >= 0 ? itemsRef.current[index] : undefined
      // Remove from the composer store immediately so sending during the exit animation never includes it.
      onRemove(key)
      if (!target) return
      setLeavingGhosts((prev) =>
        prev.some((g) => g.item.key === key) ? prev : [...prev, { item: target, index }],
      )
      const timer = window.setTimeout(() => {
        leaveTimersRef.current.delete(key)
        setLeavingGhosts((prev) => prev.filter((g) => g.item.key !== key))
      }, LEAVE_ANIM_MS)
      leaveTimersRef.current.set(key, timer)
    },
    [onRemove],
  )

  const handleNavigateKey = useCallback(
    (event: KeyboardEvent<HTMLDivElement>, key: string) => {
      if (event.key === "Backspace" || event.key === "Delete") {
        event.preventDefault()
        const current = event.currentTarget
        const neighbor = (current.nextElementSibling ?? current.previousElementSibling) as HTMLElement | null
        requestRemove(key)
        neighbor?.focus({ preventScroll: false })
        return
      }
      if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        event.preventDefault()
        const neighbor = (
          event.key === "ArrowRight" ? event.currentTarget.nextElementSibling : event.currentTarget.previousElementSibling
        ) as HTMLElement | null
        if (neighbor) {
          neighbor.focus()
          neighbor.scrollIntoView({ inline: "nearest", block: "nearest", behavior: "smooth" })
        }
      }
    },
    [requestRemove],
  )

  const liveKeys = new Set(items.map((item) => item.key))
  const displayEntries: Array<{ readonly item: Attachment; readonly leaving: boolean }> = items.map((item) => ({
    item,
    leaving: false,
  }))
  for (const ghost of leavingGhosts) {
    if (liveKeys.has(ghost.item.key)) continue
    const insertAt = Math.min(ghost.index, displayEntries.length)
    displayEntries.splice(insertAt, 0, { item: ghost.item, leaving: true })
  }

  const open = displayEntries.length > 0
  const sbStyle: ScrollbarStyle = {
    "--sl": String(scrollMetrics.sl),
    "--sw": String(scrollMetrics.sw),
  }

  return (
    <div
      className="tk-at-trayw relative z-1 [grid-area:tray]"
      data-open={open ? "" : undefined}
      data-composer-attachments={open ? "" : undefined}
    >
      <div className="min-h-0 overflow-hidden">
        <div
          className="tk-at-trv"
          data-scroll={canScroll ? "" : undefined}
          data-cl={canLeft ? "" : undefined}
          data-cr={canRight ? "" : undefined}
          data-moving={moving ? "" : undefined}
        >
          <div
            ref={trayRef}
            className="tk-at-tray"
            role="list"
            aria-label="Attachments"
            onScroll={handleScroll}
          >
            {displayEntries.map(({ item, leaving }) => (
              <AttachmentTile
                key={item.key}
                item={item}
                allItems={items}
                enterDelayMs={batchDelayRef.current.get(item.key) ?? 0}
                leaving={leaving}
                onRemove={requestRemove}
                onRetry={onRetry}
                onExpandImage={onExpandImage}
                onPreviewFile={onPreviewFile}
                onNavigateKey={handleNavigateKey}
              />
            ))}
          </div>
          <div className="tk-at-tsb" style={sbStyle} aria-hidden="true">
            <i />
          </div>
        </div>
      </div>
    </div>
  )
}

/** Filters image attachments for lightbox gallery navigation. */
export const mediaAttachments = (items: ReadonlyArray<Attachment>) =>
  items.filter((item) => item.status !== "rejected" && isImage(item.name, item.mime))
