// Ported 1:1 from t3code:apps/web/src/components/chat/ZoomableImage.tsx (@29426f3f).
import {
  createContext,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react"
import { flushSync } from "react-dom"
import { AttachmentImage } from "~/components/chat/AttachmentImage"
import { cn } from "~/lib/utils"

const MAX_ZOOM = 8
const SERVER_VIEWER_SIZE = { width: 1024, height: 768 }

function readViewerSize() {
  if (typeof window === "undefined") return SERVER_VIEWER_SIZE
  return { width: window.innerWidth, height: window.innerHeight }
}

let viewerSize: { readonly width: number; readonly height: number } | null = null

// Cached so an unchanged size keeps its identity: a new one resets the zoom.
function getViewerSize() {
  const next = readViewerSize()
  if (next.width !== viewerSize?.width || next.height !== viewerSize.height) viewerSize = next
  return viewerSize
}

function getServerViewerSize() {
  return SERVER_VIEWER_SIZE
}

function subscribeViewerSize(onChange: () => void) {
  window.addEventListener("resize", onChange)
  return () => {
    window.removeEventListener("resize", onChange)
  }
}

/** The shown image's natural size, for an overlay drawn in its pixel space. */
export const ZoomableImageNaturalSize = createContext({ width: 0, height: 0 })

export interface ZoomableImageHandle {
  pan: (key: string) => boolean
  zoomTo: (next: number) => void
  zoomBy: (factor: number) => void
  resetZoom: () => void
}

export interface ZoomableImageProps {
  readonly src: string
  readonly name: string
  readonly mimeType?: string | undefined
  readonly svgMarkup?: string | undefined
  readonly svgClassName?: string | undefined
  readonly svgSize?: { readonly width: number; readonly height: number } | undefined
  readonly onError: () => void
  readonly onNaturalSize?: (size: { readonly width: number; readonly height: number }) => void
  /** Covers the image at its fitted size; zoom and pan are off while it is shown. */
  readonly overlay?: ReactNode
  readonly ref?: Ref<ZoomableImageHandle>
}

export function ZoomableImage({
  src,
  name,
  mimeType,
  svgMarkup,
  svgClassName,
  svgSize,
  onError,
  onNaturalSize,
  overlay,
  ref,
}: ZoomableImageProps) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const [naturalSize, setNaturalSize] = useState(() => svgSize ?? { width: 0, height: 0 })
  const onNaturalSizeEvent = useEffectEvent((size: { readonly width: number; readonly height: number }) => {
    onNaturalSize?.(size)
  })

  // Cached blob/memory images can finish decoding before onLoad fires; sync natural dimensions on mount.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- reads already-decoded naturalWidth/naturalHeight from the mounted <img>
  useEffect(() => {
    if (svgMarkup) return
    const img = imgRef.current
    if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return
    const nextSize = { width: img.naturalWidth, height: img.naturalHeight }
    setNaturalSize((prev) =>
      prev.width === nextSize.width && prev.height === nextSize.height ? prev : nextSize,
    )
    onNaturalSizeEvent(nextSize)
  }, [src, svgMarkup])
  const currentViewerSize = useSyncExternalStore(
    subscribeViewerSize,
    getViewerSize,
    getServerViewerSize,
  )
  const [zoomState, setZoom] = useState(1)
  const zoom = overlay ? 1 : zoomState

  // A resized viewer refits the image.
  const [zoomViewerSize, setZoomViewerSize] = useState(currentViewerSize)
  if (zoomViewerSize !== currentViewerSize) {
    setZoomViewerSize(currentViewerSize)
    setZoom(1)
  }

  const dragRef = useRef<{
    pointerId: number
    x: number
    y: number
    left: number
    top: number
  } | null>(null)
  const suppressClickRef = useRef(false)
  const [dragging, setDragging] = useState(false)

  // In short windows, move the image down to make room for the toolbar without shrinking it as much.
  const toolbarSpace = overlay && currentViewerSize.width < 768 ? 128 : 0
  const availableHeight = currentViewerSize.height - 160 - toolbarSpace
  const toolbarOffset = Math.min(toolbarSpace, Math.max(0, 100 - availableHeight))
  const fittedHeight = Math.min(currentViewerSize.height * 0.86, availableHeight + toolbarOffset)
  const maxHeight = Math.max(1, fittedHeight)

  // Report intrinsic SVG dimensions once mounted so Lightbox caption metadata stays in sync.
  const reportNaturalSize = useEffectEvent(
    (size: { readonly width: number; readonly height: number }) => {
      onNaturalSize?.(size)
    },
  )
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- notifies Lightbox caption with intrinsic SVG viewBox dimensions
  useEffect(() => {
    if (svgMarkup && svgSize && svgSize.width > 0 && svgSize.height > 0) {
      setNaturalSize(svgSize)
      reportNaturalSize(svgSize)
    }
  }, [svgMarkup, svgSize])

  // Mount sanitized inline SVG markup without dangerouslySetInnerHTML so page CSS tokens & @font-face apply.
  const mountInlineSvg = (host: HTMLDivElement | null) => {
    if (!host || !svgMarkup) return
    const parsed = new DOMParser().parseFromString(svgMarkup, "image/svg+xml")
    const svg = parsed.documentElement
    if (svg && svg.nodeName.toLowerCase() === "svg") {
      const imported = document.importNode(svg, true)
      if (imported instanceof SVGSVGElement) {
        imported.style.width = "100%"
        imported.style.height = "100%"
        imported.style.maxWidth = "none"
        imported.style.display = "block"
        host.replaceChildren(imported)
        return
      }
    }
    onError()
  }

  // A vector scales cleanly, capped at 2.2x so compact diagrams stay crisp without blowing up past comfort.
  const fit = Math.min(
    mimeType === "image/svg+xml" || svgMarkup ? 2.2 : 1,
    (currentViewerSize.width * 0.92 - (currentViewerSize.width >= 640 ? 96 : 0)) /
      (naturalSize.width || 1),
    maxHeight / (naturalSize.height || 1),
  )
  const width = naturalSize.width * fit * zoom
  const height = naturalSize.height * fit * zoom

  const changeZoom = (next: number, point?: { x: number; y: number }) => {
    const viewport = viewportRef.current
    const clamped = Math.min(MAX_ZOOM, Math.max(1, next))
    if (!viewport || overlay || zoom === clamped) return
    const bounds = viewport.getBoundingClientRect()
    const x = point ? point.x - bounds.left : viewport.clientWidth / 2
    const y = point ? point.y - bounds.top : viewport.clientHeight / 2
    const anchorX = (viewport.scrollLeft + x) / zoom
    const anchorY = (viewport.scrollTop + y) / zoom
    const clientX = bounds.left + x
    const clientY = bounds.top + y
    // The new size must be laid out before the scroll position can keep the anchor in place.
    flushSync(() => setZoom(clamped))
    const resized = viewport.getBoundingClientRect()
    viewport.scrollLeft = anchorX * clamped - (clientX - resized.left)
    viewport.scrollTop = anchorY * clamped - (clientY - resized.top)
  }

  const handleWheel = useEffectEvent((event: WheelEvent) => {
    const viewport = viewportRef.current
    if (!viewport || !event.ctrlKey || event.deltaY === 0) return
    event.preventDefault()
    const delta =
      event.deltaY *
      (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1)
    changeZoom(zoom * Math.exp(-delta * 0.01), {
      x: event.clientX,
      y: event.clientY,
    })
  })

  // Trackpad pinch arrives as a ctrlKey wheel; plain wheels pan through native overflow scrolling.
  // React's onWheel is passive and cannot stop the browser's own page zoom.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- non-passive wheel listener on the viewport for zoom
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const wheel = (event: WheelEvent) => handleWheel(event)
    viewport.addEventListener("wheel", wheel, { passive: false })
    return () => {
      viewport.removeEventListener("wheel", wheel)
    }
  }, [])

  useImperativeHandle(
    ref,
    () => ({
      pan(key) {
        const viewport = viewportRef.current
        if (!viewport || zoom <= 1) return false
        // At the scroll edge in the requested direction there is nothing to pan:
        // report false so Left/Right (and Up/Down) fall through to gallery navigation.
        // A vertical scrollbar alone must not swallow horizontal navigation either.
        const maxLeft = Math.max(0, viewport.scrollWidth - viewport.clientWidth)
        const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
        switch (key) {
          case "ArrowLeft":
            if (maxLeft <= 0 || viewport.scrollLeft <= 0) return false
            viewport.scrollLeft -= 40
            break
          case "ArrowRight":
            if (maxLeft <= 0 || viewport.scrollLeft >= maxLeft) return false
            viewport.scrollLeft += 40
            break
          case "ArrowUp":
            if (maxTop <= 0 || viewport.scrollTop <= 0) return false
            viewport.scrollTop -= 40
            break
          case "ArrowDown":
            if (maxTop <= 0 || viewport.scrollTop >= maxTop) return false
            viewport.scrollTop += 40
            break
          default:
            return false
        }
        return true
      },
      zoomTo(next) {
        changeZoom(next)
      },
      zoomBy(factor) {
        changeZoom(zoom * factor)
      },
      resetZoom() {
        changeZoom(1)
      },
    }),
  )

  const preLoadStyle = { "--zoom-max-h": `${maxHeight}px` } as CSSProperties

  return (
    <div
      className={cn("min-w-0", overlay && "relative")}
      style={{ marginTop: toolbarOffset, ...preLoadStyle }}
    >
      <div
        ref={viewportRef}
        role="region"
        data-picture=""
        aria-label={`${name}, zoomable image`}
        aria-description="Click to zoom in or return to fit. Pinch or Ctrl+scroll to zoom, scroll or drag to pan. Use Enter to toggle zoom, plus or minus to zoom, and 0 to fit."
        tabIndex={0}
        className="max-w-[var(--media-width)] overflow-auto overscroll-contain rounded-lg bg-surface-0 shadow-lg ring-1 ring-line outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-fill-accent"
        style={{
          width: width || undefined,
          height: height || undefined,
          maxHeight,
          cursor: overlay ? "default" : zoom > 1 ? (dragging ? "grabbing" : "grab") : "zoom-in",
        }}
        onClick={(event) => {
          // Pointer capture emits a click after dragging; preserve zoom.
          if (suppressClickRef.current || event.detail > 1) return
          changeZoom(zoom > 1 ? 1 : 2, { x: event.clientX, y: event.clientY })
        }}
        onKeyDown={(event) => {
          if (event.ctrlKey || event.metaKey || event.altKey) return
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault()
            event.stopPropagation()
            if (!event.repeat) changeZoom(zoom > 1 ? 1 : 2)
          } else if (event.key === "+" || event.key === "=") {
            event.preventDefault()
            event.stopPropagation()
            changeZoom(zoom * 1.5)
          } else if (event.key === "-") {
            event.preventDefault()
            event.stopPropagation()
            changeZoom(zoom / 1.5)
          } else if (event.key === "0") {
            event.preventDefault()
            event.stopPropagation()
            changeZoom(1)
          }
        }}
        onPointerDown={(event) => {
          if (dragRef.current) return
          suppressClickRef.current = false
          if (event.pointerType !== "mouse" || event.button !== 0 || zoom <= 1) return
          const viewport = event.currentTarget
          const bounds = viewport.getBoundingClientRect()
          if (
            event.clientX - bounds.left >= viewport.clientWidth ||
            event.clientY - bounds.top >= viewport.clientHeight
          ) {
            return
          }
          dragRef.current = {
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            left: viewport.scrollLeft,
            top: viewport.scrollTop,
          }
          viewport.setPointerCapture(event.pointerId)
          setDragging(true)
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current
          if (!drag || drag.pointerId !== event.pointerId) return
          if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) {
            suppressClickRef.current = true
          }
          event.currentTarget.scrollLeft = drag.left - (event.clientX - drag.x)
          event.currentTarget.scrollTop = drag.top - (event.clientY - drag.y)
        }}
        onPointerUp={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId)
          }
          dragRef.current = null
          setDragging(false)
        }}
        onLostPointerCapture={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return
          dragRef.current = null
          setDragging(false)
        }}
      >
        <div style={naturalSize.width ? { width, height } : undefined}>
          {svgMarkup ? (
            <div
              ref={mountInlineSvg}
              data-picture=""
              aria-label={name}
              className={cn(
                "block size-full select-none bg-page",
                svgClassName,
              )}
            />
          ) : (
            <AttachmentImage
              imgRef={imgRef}
              name={name}
              mimeType={mimeType}
              src={src}
              alt={name}
              dataPicture
              decoding="sync"
              className={
                naturalSize.width
                  ? "block size-full max-w-none select-none"
                  : "block max-h-[var(--zoom-max-h)] max-w-[var(--media-width)] select-none"
              }
              onLoad={(event) => {
                const nextSize = {
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                }
                setNaturalSize(nextSize)
                if (nextSize.width && nextSize.height) onNaturalSize?.(nextSize)
              }}
              onError={onError}
            />
          )}
        </div>
      </div>
      <span className="sr-only" aria-live="polite">
        {Math.round(zoom * 100)}% zoom
      </span>
      {overlay && naturalSize.width ? (
        <ZoomableImageNaturalSize value={naturalSize}>{overlay}</ZoomableImageNaturalSize>
      ) : null}
    </div>
  )
}
