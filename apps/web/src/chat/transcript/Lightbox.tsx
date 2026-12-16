import { ArrowLeft01Icon, ArrowRight01Icon, Cancel01Icon, Copy01Icon, Download01Icon, File01Icon, Image01Icon, LinkSquare02Icon, MessageAdd01Icon, PencilEdit01Icon, Tick02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react"
import { flushSync } from "react-dom"
import { Dialog as BaseDialog } from "@base-ui/react/dialog"
import { formatAttachmentSize } from "@kiko/client/chat/attachmentFormat"
import { fileUrl, isImage } from "~/chat/composer/attachments"
import { previewDelimiter, previewKind, renderedMode } from "~/chat/composer/preview-kind"
import {
  closeLightbox,
  useLightboxOpening,
  type EditedImage,
  type LightboxItem,
} from "~/chat/lightbox-state"
import {
  ImageAnnotationOverlay,
  type ImageAnnotationStatus,
} from "~/components/chat/ImageAnnotationOverlay"
import { AttachmentImage } from "~/components/chat/AttachmentImage"
import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon"
import { ZoomableImage, type ZoomableImageHandle } from "~/components/chat/ZoomableImage"
import { AttachmentFilePreview } from "~/components/files/AttachmentFilePreview"
import { LoadingBand } from "~/components/files/LoadingBand"
import { MediaVideoPlayer } from "~/components/media/MediaVideoPlayer"
import { buttonClass } from "~/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip"
import { behavior } from "~/lib/behavior"
import { writeBlobToClipboard, writeTextToClipboard } from "~/lib/clipboard"
import { downloadMedia, fetchMediaBlob, probeMedia, readMediaBlob, readMediaPng } from "~/lib/mediaContent"
import { cn } from "~/lib/utils"
import { isDomException, reportAndNull, unless } from "~/lib/expected"

/** Work that waits for the viewer to be on screen (neighbour preloads), two frames on. */
const whenIdleOpen = (fn: () => void) =>
  requestAnimationFrame(() => requestAnimationFrame(fn))

/** An acknowledgement's check lands with a small scale and fade; the label beside it keeps its widest width. */
const ACK_ICON =
  "size-3.5 transition-[scale,opacity] duration-snap ease-out starting:scale-50 starting:opacity-0"
const LABELS = "inline-grid justify-items-start text-left *:col-start-1 *:row-start-1"
const COPY_LABELS = [
  { state: undefined, text: "Copy" },
  { state: "yes", text: "Copied" },
  { state: "no", text: "Failed" },
] as const

const NAV_BTN_CLASS =
  "fixed top-1/2 z-20 inline-flex size-10 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border-0 bg-scrim-control text-on-scrim shadow-sm outline-none transition-[opacity,background-color] duration-snap hover:bg-scrim-control-hover focus-visible:ring-2 focus-visible:ring-on-scrim disabled:pointer-events-none disabled:opacity-30 max-sm:top-auto max-sm:bottom-4 max-sm:translate-y-0"

const EXPANDED_MEDIA_STATE_CLASS =
  "flex aspect-auto h-48 min-h-0 w-[min(var(--media-width),32rem)] flex-col items-center justify-center gap-3 rounded-lg border border-line bg-black p-6 text-center text-body text-on-scrim shadow-lg"

/** What to say when an item will not show, in the words of its kind. */
export function lightboxFailureMessage(name: string, found?: boolean): string {
  if (/\.(mp4|mov|webm|m4v)$/i.test(name) && found === false) {
    return "Video unavailable. The file may have been moved or deleted."
  }
  if (/\.(mp4|mov|webm|m4v)$/i.test(name)) {
    return "This video can’t be played here. Download it to watch it."
  }
  if (/\.(mp3|wav|m4a|ogg|aac|flac)$/i.test(name)) {
    return "This audio can’t be played here. Download it to listen."
  }
  if (/\.pdf$/i.test(name)) {
    return "PDF unavailable. The file may have been moved, deleted or damaged."
  }
  if (isImage(name)) {
    return found
      ? "This file isn’t a valid image. Download it to open it elsewhere."
      : "Image unavailable. The file may have been moved or deleted."
  }
  return "Document unavailable. The file may have been moved or deleted."
}

const sourceOf = (item: LightboxItem): string => item.src ?? fileUrl(item.id)

const isItemImage = (item: LightboxItem): boolean =>
  previewKind(item.name, item.mime) === "image" || isImage(item.name, item.mime)

const isItemVideo = (item: LightboxItem): boolean =>
  previewKind(item.name, item.mime) === "video"

function isSafeExternalUrl(url: string | undefined): url is string {
  if (!url) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

/**
 * Filmstrip thumbnail with its own error state: a HEIC/TIFF (or broken) thumb must never
 * poison the main viewer via the shared `failed` map, so its decode error stays local.
 */
function FilmstripThumbnail({
  entry,
  thumbSrc,
}: {
  readonly entry: LightboxItem
  readonly thumbSrc: string
}) {
  const [thumbFailed, setThumbFailed] = useState(false)
  const [seenSrc, setSeenSrc] = useState(thumbSrc)
  if (seenSrc !== thumbSrc) {
    setSeenSrc(thumbSrc)
    setThumbFailed(false)
  }
  if (thumbFailed) {
    return (
      <span className="grid size-full place-items-center bg-fill-card">
        <PierreEntryIcon pathValue={entry.name} kind="file" className="m-auto size-3.5" />
      </span>
    )
  }
  return (
    <AttachmentImage
      name={entry.name}
      mimeType={entry.mime}
      src={thumbSrc}
      alt=""
      decoding="async"
      className="block size-full object-cover"
      onError={() => setThumbFailed(true)}
    />
  )
}

/** Warms the browser cache so the next arrow press lands on a decoded picture. */
function preload(item: LightboxItem | undefined): void {
  if (!item || !isItemImage(item)) return
  const img = new Image()
  img.src = sourceOf(item)
  void img.decode().catch(unless(isDomException))
}

function useAck(hold = behavior.ackMs) {
  const [state, setState] = useState<"yes" | "no" | undefined>(undefined)
  const timerRef = useRef<number | undefined>(undefined)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- cancels the pending timer on unmount
  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    }
  }, [])

  const fire = useCallback(
    (result: "yes" | "no") => {
      setState(result)
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => setState(undefined), hold)
    },
    [hold],
  )

  return [state, fire] as const
}

interface LoadedDoc {
  readonly blob: Blob
  readonly url: string
  readonly kind: ReturnType<typeof previewKind>
  readonly mode: ReturnType<typeof renderedMode>
  readonly ownsUrl: boolean
}

function DocumentSlide({
  item,
  attempt,
  onClose,
  onFail,
  onSize,
  onText,
  onPages,
}: {
  readonly item: LightboxItem
  readonly attempt: number
  readonly onClose: () => void
  readonly onFail: (message?: string) => void
  readonly onSize: (bytes: number) => void
  readonly onText: (text: string, truncated: boolean) => void
  readonly onPages: (count: number) => void
}) {
  const [loaded, setLoaded] = useState<LoadedDoc | null>(null)
  const named = previewKind(item.name, item.mime)
  const reportSize = useEffectEvent((bytes: number) => onSize(bytes))
  const reportFail = useEffectEvent(() => onFail())

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- fetches the image into an object URL and revokes it on change
  useEffect(() => {
    let cancelled = false
    let ownedUrl: string | undefined
    setLoaded(null)

    const resolveBlob = async (): Promise<Blob> => {
      if (item.blob && attempt === 0) return item.blob
      return fetchMediaBlob(sourceOf(item), { reload: attempt > 0, timeoutMs: 15_000 })
    }

    void resolveBlob().then(
      (blob) => {
        if (cancelled) return
        reportSize(blob.size)
        const kind = previewKind(item.name, item.mime ?? blob.type)
        const delimiter = previewDelimiter(item.name, item.mime ?? blob.type)
        const mode = renderedMode(kind, delimiter)
        const url = kind === "pdf" ? sourceOf(item) : (ownedUrl = URL.createObjectURL(blob))
        setLoaded({ blob, url, kind, mode, ownsUrl: Boolean(ownedUrl) })
      },
      () => {
        if (!cancelled) reportFail()
      },
    )

    return () => {
      cancelled = true
      if (ownedUrl) URL.revokeObjectURL(ownedUrl)
    }
  }, [item, attempt])

  const activeKind = loaded?.kind ?? named
  const activeMode = loaded?.mode ?? undefined

  return (
    <div
      data-previewable=""
      data-kind={activeKind}
      data-mode={activeMode}
      className="relative flex h-[min(700px,calc(100dvh-192px))] w-[min(760px,calc(100vw-152px))] min-h-0 min-w-0 flex-col overflow-hidden rounded-2xl bg-page text-primary shadow-lg data-[kind=archive]:w-[min(1080px,calc(100vw-152px))] data-[kind=audio]:h-auto data-[kind=font]:w-[min(1080px,calc(100vw-152px))] data-[kind=html]:w-[min(1080px,calc(100vw-152px))] data-[kind=mermaid]:w-[min(1080px,calc(100vw-152px))] data-[kind=pdf]:w-[min(1080px,calc(100vw-152px))] data-[mode=table]:w-[min(1080px,calc(100vw-152px))] max-sm:w-[calc(100vw-32px)]"
    >
      {loaded ? (
        <AttachmentFilePreview
          name={item.name}
          mimeType={item.mime ?? loaded.blob.type}
          sizeBytes={loaded.blob.size}
          blob={loaded.blob}
          url={loaded.url}
          onClose={onClose}
          onText={onText}
          onPages={onPages}
        />
      ) : (
        <LoadingBand />
      )}
    </div>
  )
}

interface LightboxViewerProps {
  readonly items: readonly LightboxItem[]
  readonly initialIndex: number
  readonly from: HTMLElement | null
  readonly onClose: () => void
}

function LightboxViewer({ items, initialIndex, from, onClose }: LightboxViewerProps) {
  const [internalIndex, setInternalIndex] = useState(initialIndex)
  const rawIndex = internalIndex
  const count = items.length
  const safeIndex = count > 0 ? (((rawIndex % count) + count) % count) : 0

  const [ready, setReady] = useState(false)
  const [editing, setEditing] = useState(false)
  const [editStatus, setEditStatus] = useState<ImageAnnotationStatus>({
    dirty: false,
    saving: false,
  })
  // Saved edits replace the image bytes in place without closing or reopening the lightbox.
  const [editedImages, setEditedImages] = useState<Readonly<Record<number, EditedImage>>>({})
  const editedImagesRef = useRef<Readonly<Record<number, EditedImage>>>({})
  editedImagesRef.current = editedImages

  const [failed, setFailed] = useState<Readonly<Record<string, string>>>({})
  const [sizes, setSizes] = useState<Readonly<Record<string, number>>>(() => {
    const initial: Record<string, number> = {}
    for (const entry of items) {
      const bytes = entry.size ?? entry.blob?.size
      if (bytes && bytes > 0) initial[entry.id] = bytes
    }
    return initial
  })
  const [found, setFound] = useState<Readonly<Record<string, boolean>>>({})
  const [pages, setPages] = useState<Readonly<Record<string, number>>>({})
  const [texts, setTexts] = useState<
    Readonly<Record<string, { readonly text: string; readonly truncated: boolean }>>
  >({})
  const [dims, setDims] = useState<Readonly<Record<string, string>>>({})
  const [retrySeq, setRetrySeq] = useState<Readonly<Record<string, number>>>({})

  const [downloaded, ackDownload] = useAck()
  const [copied, ackCopy] = useAck()

  const zoomableImageRef = useRef<ZoomableImageHandle>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const editButtonRef = useRef<HTMLButtonElement>(null)
  // Only a press that starts and ends on the empty scrim closes; a drag across it does not.
  const emptyAreaPressRef = useRef(false)
  const closingRef = useRef(false)

  const [returnFocus] = useState(() => {
    const target =
      from ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    let focusVisible = false
    try {
      focusVisible = target?.matches(":focus-visible") ?? false
    } catch {
      focusVisible = false
    }
    return { target, focusVisible }
  })

  // Revoke any owned blob URLs created for in-place edited previews on unmount.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- revokes the edited images' object URLs on unmount
  useEffect(() => {
    return () => {
      for (const edited of Object.values(editedImagesRef.current)) {
        if (edited.ownsSrc && edited.src.startsWith("blob:")) {
          URL.revokeObjectURL(edited.src)
        }
      }
    }
  }, [])

  const baseItem = items[safeIndex]
  const editedImage = editedImages[safeIndex]
  const currentItem = useMemo<LightboxItem | undefined>(
    () =>
      baseItem && editedImage
        ? {
            ...baseItem,
            src: editedImage.src,
            name: editedImage.file.name,
            mime: editedImage.file.type || baseItem.mime,
            size: editedImage.file.size,
            blob: editedImage.file,
            ...(baseItem.edit
              ? {
                  edit: {
                    ...baseItem.edit,
                    file: editedImage.file,
                    name: editedImage.file.name,
                    mimeType: editedImage.file.type || baseItem.edit.mimeType,
                  },
                }
              : {}),
          }
        : baseItem,
    [baseItem, editedImage],
  )

  const handleClose = useCallback(() => {
    if (closingRef.current) return
    closingRef.current = true
    flushSync(onClose)
    const { target, focusVisible } = returnFocus
    if (target?.isConnected) {
      target.focus({ preventScroll: true, focusVisible } as FocusOptions)
    }
  }, [onClose, returnFocus])

  const exitEdit = useCallback(() => {
    // Commit saving: false before focusing so the Draw button is enabled in the DOM.
    flushSync(() => {
      setEditing(false)
      setEditStatus({ dirty: false, saving: false })
    })
    editButtonRef.current?.focus({ preventScroll: true })
  }, [])

  const cancelEdit = useCallback(() => {
    if (!editStatus.saving) exitEdit()
  }, [editStatus.saving, exitEdit])

  const navigateTo = useCallback(
    (targetIndex: number, direction: -1 | 1) => {
      if (closingRef.current || count <= 1) return
      if (editing) {
        if (editStatus.dirty) return
        exitEdit()
      }
      const next = ((targetIndex % count) + count) % count
      if (next === safeIndex) return
      setInternalIndex(next)
      const lookahead = ((next + direction) % count + count) % count
      preload(items[lookahead])
    },
    [count, editing, editStatus.dirty, exitEdit, items, safeIndex],
  )

  const navigateImage = useCallback(
    (direction: -1 | 1) => {
      navigateTo(safeIndex + direction, direction)
    },
    [navigateTo, safeIndex],
  )

  // Reveal on next frame + preload modular neighbours two frames after open.
  const preloadNeighbours = useEffectEvent(() => {
    if (count > 1) {
      preload(items[(safeIndex + 1) % count])
      preload(items[(safeIndex - 1 + count) % count])
    }
  })

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- starts the open transition on the next frame and preloads neighbours when idle
  useEffect(() => {
    const raf = requestAnimationFrame(() => setReady(true))
    whenIdleOpen(preloadNeighbours)
    return () => cancelAnimationFrame(raf)
  }, [])

  // Populate file size when not already known on item.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- reads the image byte size from a HEAD request when the item lacks one
  useEffect(() => {
    if (!currentItem) return
    const id = currentItem.id
    if (sizes[id] !== undefined) return
    const known = currentItem.size ?? currentItem.blob?.size
    if (known && known > 0) {
      setSizes((prev) => ({ ...prev, [id]: known }))
      return
    }
    const src = sourceOf(currentItem)
    if (src.startsWith("blob:") || src.startsWith("data:")) {
      void readMediaBlob(src)
        .then((blob) => {
          if (blob.size > 0) setSizes((prev) => ({ ...prev, [id]: blob.size }))
        })
        .catch(reportAndNull)
      return
    }
    if (URL.canParse(src, window.location.href)) {
      const fullUrl = new URL(src, window.location.href).href
      const timing = performance
        .getEntriesByName(fullUrl)
        .at(-1) as PerformanceResourceTiming | undefined
      if (timing?.decodedBodySize) {
        setSizes((prev) => ({ ...prev, [id]: timing.decodedBodySize }))
        return
      }
    }
    void probeMedia(src).then(({ ok, bytes }) => {
      setFound((prev) => ({ ...prev, [id]: ok }))
      if (bytes !== undefined) setSizes((prev) => ({ ...prev, [id]: bytes }))
    }, reportAndNull)
  }, [currentItem, sizes])

  const failItem = useCallback(
    (entry: LightboxItem, message?: string) => {
      setFailed((all) => ({
        ...all,
        [entry.id]: message ?? lightboxFailureMessage(entry.name, found[entry.id]),
      }))
    },
    [found],
  )

  const handleImageError = useCallback(() => {
    if (!currentItem) return
    const src = sourceOf(currentItem)
    if (src.startsWith("blob:") || src.startsWith("data:")) {
      failItem(currentItem)
      return
    }
    void probeMedia(src).then(
      ({ ok }) => {
        setFound((all) => ({ ...all, [currentItem.id]: ok }))
        setFailed((all) => ({
          ...all,
          [currentItem.id]: lightboxFailureMessage(currentItem.name, ok),
        }))
      },
      () => failItem(currentItem),
    )
  }, [currentItem, failItem])

  const handleNaturalSize = useCallback(
    (size: { readonly width: number; readonly height: number }) => {
      if (!currentItem) return
      setDims((all) => ({
        ...all,
        [currentItem.id]: `${size.width.toLocaleString()} × ${size.height.toLocaleString()}`,
      }))
    },
    [currentItem],
  )

  const retry = () => {
    if (!currentItem) return
    setFailed((all) => {
      const next = { ...all }
      delete next[currentItem.id]
      return next
    })
    setRetrySeq((all) => ({ ...all, [currentItem.id]: (all[currentItem.id] ?? 0) + 1 }))
  }

  const handleDownload = async () => {
    if (!currentItem) return
    try {
      await downloadMedia(sourceOf(currentItem), currentItem.name, currentItem.blob)
      ackDownload("yes")
    } catch {
      const link = document.createElement("a")
      link.href = sourceOf(currentItem)
      link.download = currentItem.name
      link.click()
      ackDownload("yes")
    }
  }

  const handleCopy = async () => {
    if (!currentItem) return
    const read = texts[currentItem.id]
    const target = {
      target: currentItem.name,
      unavailable: "Copying needs a secure page (https) or a newer browser.",
      failure: `Couldn’t copy ${currentItem.name}`,
    }
    try {
      if (read) {
        await writeTextToClipboard(read.text, target)
      } else if (isItemImage(currentItem)) {
        const png = await readMediaPng(sourceOf(currentItem), currentItem.blob)
        await writeBlobToClipboard(png, target)
      } else {
        try {
          const blob = currentItem.blob ?? (await readMediaBlob(sourceOf(currentItem)))
          await writeBlobToClipboard(blob, target)
        } catch {
          await writeTextToClipboard(
            new URL(sourceOf(currentItem), window.location.href).href,
            target,
          )
        }
      }
      ackCopy("yes")
    } catch {
      ackCopy("no")
    }
  }

  const onPopupKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      event.target instanceof HTMLVideoElement ||
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement
    ) {
      return
    }
    if (!editing) {
      if (zoomableImageRef.current?.pan(event.key)) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.key === "+" || event.key === "=") {
          event.preventDefault()
          event.stopPropagation()
          zoomableImageRef.current?.zoomBy(1.5)
          return
        }
        if (event.key === "-") {
          event.preventDefault()
          event.stopPropagation()
          zoomableImageRef.current?.zoomBy(1 / 1.5)
          return
        }
        if (event.key === "0") {
          event.preventDefault()
          event.stopPropagation()
          zoomableImageRef.current?.resetZoom()
          return
        }
      }
    }
    if (count <= 1) return
    if (event.key === "ArrowLeft") {
      event.preventDefault()
      event.stopPropagation()
      navigateImage(-1)
      return
    }
    if (event.key === "ArrowRight") {
      event.preventDefault()
      event.stopPropagation()
      navigateImage(1)
    }
  }

  if (!currentItem) return null

  const itemIsImage = isItemImage(currentItem)
  const itemIsVideo = isItemVideo(currentItem)
  const isDocument = !itemIsImage && !itemIsVideo
  const currentFailure = failed[currentItem.id]
  const currentSize = currentItem.size ?? sizes[currentItem.id]
  const currentPages = pages[currentItem.id]
  const currentDims = dims[currentItem.id]
  const currentAttempt = retrySeq[currentItem.id] ?? 0
  const editTarget = editing && itemIsImage ? currentItem.edit : undefined
  const canOpenOriginal = isSafeExternalUrl(currentItem.originalUrl)
  const currentSrc = sourceOf(currentItem)

  return (
    <BaseDialog.Root
      open
      onOpenChange={(open, eventDetails) => {
        if (open) return
        // While drawing, Escape exits edit mode and nothing else closes the preview.
        if (editing) {
          eventDetails.cancel()
          if (eventDetails.reason === "escape-key") cancelEdit()
          return
        }
        handleClose()
      }}
    >
      <BaseDialog.Portal>
        <BaseDialog.Backdrop
          data-slot="lightbox-backdrop"
          className="fixed inset-0 z-50 bg-black/85 transition-opacity duration-snap ease-out data-starting-style:opacity-0 data-ending-style:opacity-0"
        />
        <BaseDialog.Popup
          data-slot="lightbox"
          data-material="solid"
          aria-label={currentItem.name}
          data-ready={ready ? "" : undefined}
          data-failed={currentFailure ? "" : undefined}
          initialFocus={closeButtonRef}
          finalFocus={() => returnFocus.target}
          onKeyDown={onPopupKeyDown}
          onPointerDown={(event) => {
            emptyAreaPressRef.current = event.target === event.currentTarget
          }}
          // A press released on the media still clicks the popup, their common ancestor.
          onPointerUp={(event) => {
            if (event.target !== event.currentTarget) emptyAreaPressRef.current = false
          }}
          onClick={(event) => {
            if (emptyAreaPressRef.current && event.target === event.currentTarget && !editing) {
              handleClose()
            }
            emptyAreaPressRef.current = false
          }}
          className="group/lightbox fixed inset-0 z-50 flex flex-col items-center justify-center bg-transparent outline-none [--media-width:92vw] [--media-height:min(86dvh,calc(100dvh-160px))] sm:[--media-width:calc(92vw-96px)]"
        >
          <BaseDialog.Title className="sr-only">
            {itemIsVideo
              ? "Expanded video preview"
              : itemIsImage
                ? "Expanded image preview"
                : "Expanded document preview"}
          </BaseDialog.Title>

          {/* Top-right action controls: stays clear of the floating annotation toolbar above the image */}
          {!isDocument ? (
            <div
              data-lightbox-header=""
              className="fixed top-4 right-5 z-20 flex items-center gap-1.5 opacity-0 transition-opacity duration-snap group-data-ready/lightbox:opacity-100 max-sm:right-4"
            >
              {!editing ? (
                <>
                  <button
                    type="button"
                    data-action="copy"
                    data-ack={copied}
                    aria-label={copied === "yes" ? "Copied" : "Copy"}
                    title={
                      texts[currentItem.id]?.truncated
                        ? "Copy preview"
                        : texts[currentItem.id]
                          ? "Copy contents"
                          : itemIsImage
                            ? "Copy image"
                            : "Copy file"
                    }
                    className={buttonClass(
                      "media-close",
                      "sm",
                      "flex-none rounded-full ring-1 ring-white/12 max-sm:size-8 max-sm:px-0 max-sm:*:[span]:hidden",
                    )}
                    onClick={() => void handleCopy()}
                  >
                    {copied === "yes" ? (
                      <AppIcon icon={Tick02Icon} size={24} className={ACK_ICON} aria-hidden="true" />
                    ) : (
                      <AppIcon icon={Copy01Icon} className="size-3.5" aria-hidden="true" />
                    )}
                    <span className={LABELS}>
                      {COPY_LABELS.map((entry) => (
                        <span
                          key={entry.text}
                          className={entry.state === copied ? undefined : "invisible"}
                          aria-hidden={entry.state === copied ? undefined : "true"}
                        >
                          {entry.text}
                        </span>
                      ))}
                    </span>
                  </button>

                  <button
                    type="button"
                    data-action="download"
                    data-ack={downloaded}
                    aria-label={downloaded ? "Saved" : "Download"}
                    className={buttonClass(
                      "media-close",
                      "sm",
                      "flex-none rounded-full ring-1 ring-white/12 max-sm:size-8 max-sm:px-0 max-sm:*:[span]:hidden",
                    )}
                    onClick={() => void handleDownload()}
                  >
                    {downloaded ? (
                      <AppIcon icon={Tick02Icon} size={24} className={ACK_ICON} aria-hidden="true" />
                    ) : (
                      <AppIcon icon={Download01Icon} className="size-3.5" aria-hidden="true" />
                    )}
                    <span className={LABELS}>
                      <span className={downloaded ? "invisible" : undefined}>Download</span>
                      <span
                        className={downloaded ? undefined : "invisible"}
                        aria-hidden={downloaded ? undefined : "true"}
                      >
                        Saved
                      </span>
                    </span>
                  </button>
                </>
              ) : null}

              <button
                ref={closeButtonRef}
                type="button"
                data-action="close"
                aria-label={
                  editing
                    ? "Cancel drawing"
                    : itemIsVideo
                      ? "Close video preview"
                      : "Close image preview"
                }
                className={buttonClass(
                  "media-close",
                  "icon-sm",
                  "flex-none rounded-full ring-1 ring-white/12",
                )}
                onClick={editing ? cancelEdit : handleClose}
              >
                <AppIcon icon={Cancel01Icon} className="size-4" aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {count > 1 ? (
            <button
              type="button"
              data-dir="prev"
              aria-label="Previous media"
              disabled={editing && editStatus.dirty}
              className={cn(
                NAV_BTN_CLASS,
                "left-5 opacity-0 group-data-ready/lightbox:opacity-100 max-sm:left-4",
              )}
              onClick={() => navigateImage(-1)}
            >
              <AppIcon icon={ArrowLeft01Icon} className="size-5" aria-hidden="true" />
            </button>
          ) : null}

          <div
            data-stage=""
            className="relative isolate z-10 flex max-h-full max-w-[var(--media-width)] flex-col items-center"
          >
            {itemIsVideo ? (
              <MediaVideoPlayer
                key={`${safeIndex}:${currentSrc}:${currentAttempt}`}
                src={currentSrc}
                label={currentItem.name}
                originalUrl={currentItem.originalUrl}
                preload="metadata"
                autoPlay
                className="block max-h-[var(--media-height)] max-w-[var(--media-width)] text-center"
                videoClassName="aspect-auto max-h-[var(--media-height)] w-auto max-w-[var(--media-width)] rounded-lg border border-line shadow-lg"
                stateClassName={EXPANDED_MEDIA_STATE_CLASS}
              />
            ) : itemIsImage ? (
              currentFailure ? (
                <div role="alert" className={EXPANDED_MEDIA_STATE_CLASS}>
                  <span className="grid size-10 place-items-center rounded-lg bg-on-scrim-wash text-on-scrim-muted">
                    <AppIcon icon={Image01Icon} className="size-4" aria-hidden="true" />
                  </span>
                  <p className="m-0">{currentFailure}</p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      data-action="retry"
                      className={buttonClass("media-close", "sm", "rounded-full text-on-scrim")}
                      onClick={retry}
                    >
                      Try again
                    </button>
                    {canOpenOriginal ? (
                      <a
                        href={currentItem.originalUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={buttonClass("media-close", "sm", "rounded-full text-on-scrim")}
                      >
                        <AppIcon icon={LinkSquare02Icon} className="size-3.5" aria-hidden="true" />
                        Open original
                      </a>
                    ) : null}
                  </div>
                </div>
              ) : (
                <ZoomableImage
                  ref={zoomableImageRef}
                  key={`${safeIndex}:${currentSrc}:${currentAttempt}`}
                  src={currentSrc}
                  name={currentItem.name}
                  mimeType={currentItem.mime}
                  svgMarkup={currentItem.svgMarkup}
                  svgClassName={currentItem.svgClassName}
                  svgSize={currentItem.svgSize}
                  onError={handleImageError}
                  onNaturalSize={handleNaturalSize}
                  overlay={
                    editTarget ? (
                      <ImageAnnotationOverlay
                        target={editTarget}
                        onStatusChange={setEditStatus}
                        onSaved={(edited) => {
                          setEditedImages((current) => {
                            const previous = current[safeIndex]
                            if (
                              previous?.ownsSrc &&
                              previous.src !== edited.src &&
                              previous.src.startsWith("blob:")
                            ) {
                              URL.revokeObjectURL(previous.src)
                            }
                            return { ...current, [safeIndex]: edited }
                          })
                          exitEdit()
                        }}
                        onExit={exitEdit}
                      />
                    ) : undefined
                  }
                />
              )
            ) : currentFailure ? (
              <div role="alert" className={EXPANDED_MEDIA_STATE_CLASS}>
                <span className="grid size-10 place-items-center rounded-lg bg-on-scrim-wash text-on-scrim-muted">
                  <AppIcon icon={File01Icon} className="size-4" aria-hidden="true" />
                </span>
                <p className="m-0">{currentFailure}</p>
                <button
                  type="button"
                  data-action="retry"
                  className={buttonClass("media-close", "sm", "rounded-full text-on-scrim")}
                  onClick={retry}
                >
                  Try again
                </button>
              </div>
            ) : (
              <DocumentSlide
                key={`${currentItem.id}:${currentAttempt}`}
                item={currentItem}
                attempt={currentAttempt}
                onClose={handleClose}
                onFail={(msg) => failItem(currentItem, msg)}
                onSize={(bytes) =>
                  setSizes((all) => (all[currentItem.id] === bytes ? all : { ...all, [currentItem.id]: bytes }))
                }
                onText={(text, truncated) =>
                  setTexts((all) =>
                    all[currentItem.id]?.text === text && all[currentItem.id]?.truncated === truncated
                      ? all
                      : { ...all, [currentItem.id]: { text, truncated } },
                  )
                }
                onPages={(countVal) =>
                  setPages((all) =>
                    all[currentItem.id] === countVal ? all : { ...all, [currentItem.id]: countVal },
                  )
                }
              />
            )}

            {/* Bottom caption bar directly below the media: filename, count, Draw toggle, Add to chat */}
            {!isDocument ? (
              <div className="mt-2 flex max-w-[var(--media-width)] items-center justify-center gap-1.5 text-caption text-on-scrim-muted max-sm:px-10">
                <span className="truncate" aria-live="polite" aria-atomic="true">
                  {currentItem.name}
                  {count > 1 ? ` (${safeIndex + 1}/${count})` : ""}
                </span>
                {currentSize && currentSize > 0 ? (
                  <span data-size="" className="shrink-0 tabular-nums max-sm:hidden">
                    · {formatAttachmentSize(currentSize)}
                  </span>
                ) : null}
                {currentPages ? (
                  <span className="shrink-0 tabular-nums max-sm:hidden">
                    · {currentPages === 1 ? "1 page" : `${currentPages} pages`}
                  </span>
                ) : null}
                {currentDims && itemIsImage ? (
                  <span data-dims="" className="shrink-0 tabular-nums max-sm:hidden">
                    · {currentDims}
                  </span>
                ) : null}

                {currentItem.edit && itemIsImage ? (
                  <Tooltip>
                    <TooltipTrigger
                      closeOnClick={false}
                      render={
                        <button
                          ref={editButtonRef}
                          type="button"
                          aria-label="Draw on image"
                          aria-pressed={editing}
                          disabled={Boolean(currentFailure) || editStatus.saving}
                          onClick={() => (editing ? cancelEdit() : setEditing(true))}
                          className={buttonClass(
                            editing ? "primary" : "overlay",
                            "icon-xs",
                            "size-6 rounded-md",
                          )}
                        >
                          <AppIcon icon={PencilEdit01Icon} className="size-3" aria-hidden="true" />
                        </button>
                      }
                    />
                    <TooltipContent side="top">Draw on image</TooltipContent>
                  </Tooltip>
                ) : null}

                {currentItem.onAttachToChat ? (
                  <Tooltip>
                    <TooltipTrigger
                      closeOnClick={false}
                      render={
                        <button
                          type="button"
                          aria-label="Add to chat"
                          disabled={Boolean(currentFailure) || editing}
                          onClick={() => currentItem.onAttachToChat?.()}
                          className={buttonClass("overlay", "icon-xs", "size-6 rounded-md")}
                        >
                          <AppIcon icon={MessageAdd01Icon} className="size-3" aria-hidden="true" />
                        </button>
                      }
                    />
                    <TooltipContent side="top">Add to chat</TooltipContent>
                  </Tooltip>
                ) : null}
              </div>
            ) : null}

            {/* Bottom thumbnail filmstrip for multi-item galleries */}
            {count > 1 ? (
              <div
                data-edge-fade="x"
                className="mt-3 flex max-w-[calc(100vw-2rem)] gap-1.5 overflow-x-auto overscroll-x-contain rounded-xl bg-scrim-control p-1.5 opacity-0 transition-opacity duration-snap group-data-ready/lightbox:opacity-100 *:[button]:relative *:[button]:size-11 *:[button]:flex-none *:[button]:cursor-pointer *:[button]:overflow-hidden *:[button]:rounded-lg *:[button]:border-0 *:[button]:p-0 *:[button]:opacity-50 *:[button]:transition-opacity *:[button]:disabled:pointer-events-none *:[button]:disabled:opacity-25 *:[button]:data-on:opacity-100 *:[button]:data-on:ring-2 *:[button]:data-on:ring-on-scrim [&_img]:block [&_img]:size-full [&_img]:object-cover"
              >
                {items.map((entry, idx) => {
                  const thumbSrc = editedImages[idx]?.src ?? sourceOf(entry)
                  return (
                    <button
                      key={`${entry.id}:${idx}`}
                      type="button"
                      data-on={idx === safeIndex ? "" : undefined}
                      aria-label={entry.name}
                      aria-current={idx === safeIndex ? "true" : undefined}
                      disabled={editing && editStatus.dirty}
                      onClick={() => navigateTo(idx, idx > safeIndex ? 1 : -1)}
                    >
                      {isItemImage(entry) ? (
                        <FilmstripThumbnail entry={entry} thumbSrc={thumbSrc} />
                      ) : (
                        <span className="grid size-full place-items-center bg-fill-card">
                          <PierreEntryIcon
                            pathValue={entry.name}
                            kind="file"
                            className="m-auto size-3.5"
                          />
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>

          {count > 1 ? (
            <button
              type="button"
              data-dir="next"
              aria-label="Next media"
              disabled={editing && editStatus.dirty}
              className={cn(
                NAV_BTN_CLASS,
                "right-5 opacity-0 group-data-ready/lightbox:opacity-100 max-sm:right-4",
              )}
              onClick={() => navigateImage(1)}
            >
              <AppIcon icon={ArrowRight01Icon} className="size-5" aria-hidden="true" />
            </button>
          ) : null}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  )
}

/** Global host mounted once in AppRootLayout so openLightbox(...) works from anywhere in the app. */
export function LightboxHost() {
  const opening = useLightboxOpening()
  if (!opening || opening.items.length === 0) return null
  return (
    <LightboxViewer
      items={opening.items}
      initialIndex={opening.index}
      from={opening.from}
      onClose={closeLightbox}
    />
  )
}
