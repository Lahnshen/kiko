import { Alert02Icon, Download01Icon, LinkSquare02Icon, PlayIcon, RotateClockwiseIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
// Ported 1:1 from t3code:apps/web/src/components/media/MediaVideoPlayer.tsx (@29426f3f).
import { prepareVideoFirstFrame } from "@kiko/client/lib/videoFirstFrame"
import { useState, type CSSProperties } from "react"
import { Button } from "~/components/ui/button"
import { downloadMedia } from "~/lib/mediaContent"
import { cn } from "~/lib/utils"

type IntersectionCallback = (entry: IntersectionObserverEntry) => void

interface SharedObserver {
  readonly observer: IntersectionObserver
  readonly targets: Map<Element, Set<IntersectionCallback>>
}

const viewportObservers = new Map<string, SharedObserver>()

function observeIntersection(
  element: Element,
  callback: IntersectionCallback,
  rootMargin = "200px",
): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {}
  let shared = viewportObservers.get(rootMargin)
  if (!shared) {
    const targets = new Map<Element, Set<IntersectionCallback>>()
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const callbacks = targets.get(entry.target)
          if (!callbacks) continue
          for (const cb of callbacks) cb(entry)
        }
      },
      { rootMargin },
    )
    shared = { observer, targets }
    viewportObservers.set(rootMargin, shared)
  }
  const owner = shared
  let callbacks = owner.targets.get(element)
  if (!callbacks) {
    callbacks = new Set([callback])
    owner.targets.set(element, callbacks)
    owner.observer.observe(element)
  } else {
    callbacks.add(callback)
  }
  return () => {
    const current = owner.targets.get(element)
    if (!current?.delete(callback)) return
    if (current.size > 0) return
    owner.targets.delete(element)
    if (owner.targets.size > 0) {
      owner.observer.unobserve(element)
      return
    }
    owner.observer.disconnect()
    viewportObservers.delete(rootMargin)
  }
}

function isSafeExternalUrl(url: string | undefined): url is string {
  if (!url) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

export interface MediaVideoPlayerProps {
  readonly src: string | null
  readonly label: string
  readonly sourceFailed?: boolean | undefined
  readonly unavailableDetail?: string | undefined
  readonly originalUrl?: string | undefined
  readonly revision?: string | null | undefined
  readonly preload?: "visible" | "metadata" | undefined
  readonly autoPlay?: boolean | undefined
  readonly onOpen?: (() => void) | undefined
  readonly className?: string | undefined
  readonly videoClassName?: string | undefined
  readonly stateClassName?: string | undefined
  readonly style?: CSSProperties | undefined
  readonly onRetry?: (() => Promise<unknown>) | undefined
}

export function MediaVideoPlayer({
  src: latestSrc,
  label,
  sourceFailed = false,
  unavailableDetail,
  originalUrl,
  revision = null,
  preload = "visible",
  autoPlay = false,
  onOpen,
  className,
  videoClassName,
  stateClassName,
  style,
  onRetry,
}: MediaVideoPlayerProps) {
  const [playbackSource, setPlaybackSource] = useState<{
    readonly src: string
    readonly revision: string | null
  } | null>(null)
  const [playing, setPlaying] = useState(false)
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [preloadedSrc, setPreloadedSrc] = useState<string | null>(null)

  const src = playbackSource?.src ?? latestSrc
  const sourceRevision = playbackSource === null ? revision : playbackSource.revision
  const failed = src !== null ? failedSrc === src : sourceFailed
  const preloaded = preloadedSrc === src || typeof IntersectionObserver === "undefined"

  // Re-signing must not reload a loaded source. Changed files load once playback pauses.
  if (
    playbackSource !== null &&
    playbackSource.revision !== revision &&
    (latestSrc !== null || sourceFailed) &&
    !playing
  ) {
    setPlaybackSource(
      revision !== null && latestSrc !== null ? { src: latestSrc, revision } : null,
    )
  }

  // Retry and failure remount the element, so its listeners live and die with it.
  const attachVideo = (video: HTMLVideoElement) => {
    const pauseWhenHidden = () => {
      // Native fullscreen can hide the inline page while this video is still visible.
      const webkitFullscreen =
        "webkitDisplayingFullscreen" in video && video.webkitDisplayingFullscreen === true
      const fullscreen = Boolean(document.fullscreenElement?.contains(video)) || webkitFullscreen
      if (document.hidden && !fullscreen) video.pause()
    }
    document.addEventListener("visibilitychange", pauseWhenHidden)
    document.addEventListener("fullscreenchange", pauseWhenHidden)
    video.addEventListener("webkitendfullscreen", pauseWhenHidden)
    return () => {
      document.removeEventListener("visibilitychange", pauseWhenHidden)
      document.removeEventListener("fullscreenchange", pauseWhenHidden)
      video.removeEventListener("webkitendfullscreen", pauseWhenHidden)
      video.pause()
      // A detached element's pause event never reaches onPause.
      setPlaying(false)
    }
  }

  // On the wrapper, not the video: re-running the video's ref callback would pause playback.
  const observePreload = (player: HTMLSpanElement) => {
    if (src === null || failed || preload === "metadata" || preloaded) return
    return observeIntersection(
      player,
      (entry) => {
        if (entry.isIntersecting) setPreloadedSrc(src)
      },
      "200px",
    )
  }

  const retry = async () => {
    if (retrying) return
    setRetrying(true)
    try {
      await onRetry?.()
      setPlaybackSource(null)
      setFailedSrc(null)
      setLoadAttempt((current) => current + 1)
    } catch {
      setFailedSrc(src)
    } finally {
      setRetrying(false)
    }
  }

  const downloadSrc = latestSrc ?? src
  const handleDownload = async () => {
    if (!downloadSrc || downloading) return
    setDownloading(true)
    try {
      await downloadMedia(downloadSrc, label || "video")
    } catch {
      // Fallback to direct anchor if fetch is blocked
      const anchor = document.createElement("a")
      anchor.href = downloadSrc
      anchor.download = label || "video"
      anchor.click()
    } finally {
      setDownloading(false)
    }
  }

  const canOpenOriginal = isSafeExternalUrl(originalUrl)

  return (
    <span
      ref={observePreload}
      className={cn("relative inline-block align-middle", className)}
      style={style}
    >
      {failed && !onOpen ? (
        <span
          role="alert"
          className={cn(
            "flex aspect-video max-h-full w-full flex-col items-center justify-center gap-3 rounded-lg border border-line bg-neutral p-4 text-center text-body text-secondary",
            stateClassName,
          )}
        >
          <span className="inline-flex items-center gap-1.5">
            <AppIcon icon={Alert02Icon} aria-hidden="true" className="size-3.5 shrink-0" />
            {[
              "Video unavailable",
              label,
              unavailableDetail,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
          <span className="flex flex-wrap items-center justify-center gap-2">
            {latestSrc !== null || onRetry ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={retrying}
                onClick={() => void retry()}
              >
                <AppIcon icon={RotateClockwiseIcon} className="size-3.5" aria-hidden="true" />
                {retrying ? "Retrying…" : "Retry video"}
              </Button>
            ) : null}
            {canOpenOriginal ? (
              <a
                href={originalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-control items-center justify-center gap-1.5 rounded bg-fill-secondary px-md text-body font-control text-primary transition-colors duration-fast hover:bg-fill-secondary-hover"
              >
                <AppIcon icon={LinkSquare02Icon} className="size-3.5" aria-hidden="true" />
                Open original
              </a>
            ) : downloadSrc ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={downloading}
                onClick={() => void handleDownload()}
              >
                <AppIcon icon={Download01Icon} className="size-3.5" aria-hidden="true" />
                {downloading ? "Downloading…" : "Download video"}
              </Button>
            ) : null}
          </span>
        </span>
      ) : src !== null && !failed ? (
        <video
          key={loadAttempt}
          ref={attachVideo}
          src={src}
          aria-label={label || "Video preview"}
          aria-hidden={onOpen ? true : undefined}
          autoPlay={onOpen ? false : autoPlay}
          controls={!onOpen}
          muted={onOpen ? true : undefined}
          playsInline
          preload={preload === "metadata" || preloaded ? "metadata" : "none"}
          className={cn(
            "aspect-video max-h-full w-full bg-black object-contain",
            onOpen && "pointer-events-none",
            videoClassName,
          )}
          style={style}
          onLoadedMetadata={(event) => {
            prepareVideoFirstFrame(event.currentTarget)
            if (sourceRevision !== null) setPlaybackSource({ src, revision: sourceRevision })
          }}
          onPlay={() => {
            setPlaying(true)
            setPlaybackSource({ src, revision: sourceRevision })
          }}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onError={() => {
            setPlaying(false)
            setPlaybackSource(null)
            if (latestSrc === null || src === latestSrc) setFailedSrc(src)
          }}
        />
      ) : (
        <span
          role="status"
          aria-label={failed ? "Video preview unavailable" : "Loading video"}
          className={cn("block aspect-video w-full rounded-lg bg-neutral", stateClassName)}
          style={style}
        />
      )}
      {onOpen ? (
        <button
          type="button"
          aria-label={label ? `Play ${label}` : "Play video"}
          onClick={onOpen}
          className="absolute inset-0 flex cursor-pointer items-center justify-center rounded-lg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-fill-accent"
        >
          <span className="flex size-8 items-center justify-center rounded-full bg-scrim-control text-on-scrim">
            <AppIcon icon={PlayIcon} aria-hidden="true" className="size-4 fill-current" />
          </span>
        </button>
      ) : null}
    </span>
  )
}
