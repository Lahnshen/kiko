import { useCallback, useEffect, useState } from "react"

import { useWorkspaceStore } from "~/state/workspace-store"
import { type ResizableWidthHandlers, useResizableWidth } from "./useResizableWidth"

export interface PreviewPanelInlineSize {
  readonly width: number
  readonly handlers: ResizableWidthHandlers
  /** Ref-callback body for the panel host: measures the row the panel shares. */
  readonly observeRow: (host: HTMLElement) => () => void
}

const PREVIEW_PANEL_WIDTH_STORAGE_KEY = "kiko:right-panel-width"
const PREVIEW_PANEL_MIN_WIDTH = 360
const PREVIEW_PANEL_MAX_WIDTH_FRACTION = 0.7
/** Below this, the sibling chat column's composer overflows. */
const SIBLING_COLUMN_MIN_WIDTH = 360
const PREVIEW_PANEL_DEFAULT_WIDTH = 540

export function usePreviewPanelInlineSize(
  options: {
    readonly enabled?: boolean | undefined
    readonly widthStorageKey?: string | undefined
    readonly defaultWidth?: number | undefined
    readonly container?: HTMLElement | null | undefined
  } = {},
): PreviewPanelInlineSize {
  const enabled = options.enabled ?? true
  const container = options.container
  // The container spans the whole workspace row, left sidebar included: the
  // space actually available to chat + preview is what is left of it.
  const sidebarOpen = useWorkspaceStore((s) => s.sidebarOpen)
  const sidebarWidth = useWorkspaceStore((s) => s.sidebarWidth)
  const effectiveSidebarWidth = sidebarOpen ? sidebarWidth : 0
  const [maxWidth, setMaxWidth] = useState(() =>
    getPreviewPanelMaxWidth(typeof window === "undefined" ? 1280 : window.innerWidth),
  )
  const { width, handlers } = useResizableWidth({
    storageKey: options.widthStorageKey ?? PREVIEW_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: options.defaultWidth ?? PREVIEW_PANEL_DEFAULT_WIDTH,
    minWidth: PREVIEW_PANEL_MIN_WIDTH,
    maxWidth,
    edge: "left",
  })
  const observeRow = useCallback(
    (host: HTMLElement) => {
      const row = container ?? (enabled ? host.parentElement : null) ?? null
      // Ref callbacks run before paint, so the width is clamped without an over-wide
      // flash on mount. Only the derived cap is stored: the row resizes every frame
      // of a sidebar drag, but an unchanged cap skips re-rendering the owner.
      const measure = () => {
        setMaxWidth(getPreviewPanelMaxWidth(window.innerWidth, row?.clientWidth, effectiveSidebarWidth))
      }
      measure()
      let frame = 0
      const onResize = () => {
        if (frame !== 0) return
        frame = window.requestAnimationFrame(() => {
          frame = 0
          measure()
        })
      }
      window.addEventListener("resize", onResize)
      const stopObserving = row ? observeResize(row, onResize) : undefined
      return () => {
        window.removeEventListener("resize", onResize)
        if (frame !== 0) window.cancelAnimationFrame(frame)
        stopObserving?.()
      }
    },
    [container, enabled, effectiveSidebarWidth],
  )
  // A sidebar toggle/resize changes the cap even when the row itself does not resize.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- measures the window and container to bound the panel width
  useEffect(() => {
    setMaxWidth((prev) => {
      const next = getPreviewPanelMaxWidth(
        typeof window === "undefined" ? 1280 : window.innerWidth,
        container?.clientWidth,
        effectiveSidebarWidth,
      )
      return prev === next ? prev : next
    })
  }, [container, effectiveSidebarWidth])
  return { width, handlers, observeRow }
}

/** One observer per row; the caller throttles with a frame, so callbacks stay cheap. */
function observeResize(element: Element, callback: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {}
  const observer = new ResizeObserver(() => callback())
  observer.observe(element)
  return () => observer.disconnect()
}

function getPreviewPanelMaxWidth(
  viewportWidth: number,
  containerWidth?: number,
  sidebarWidth = 0,
): number {
  const fractionCap = Math.floor(viewportWidth * PREVIEW_PANEL_MAX_WIDTH_FRACTION)
  const containerCap =
    containerWidth === undefined
      ? Infinity
      : Math.floor(containerWidth) - sidebarWidth - SIBLING_COLUMN_MIN_WIDTH
  // Keep max >= min; an inverted clamp would overwrite the saved width on drag end.
  return Math.max(PREVIEW_PANEL_MIN_WIDTH, Math.min(fractionCap, containerCap))
}
