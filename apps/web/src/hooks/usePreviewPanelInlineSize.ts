import { useCallback, useState } from "react"

import { useWorkspaceStore } from "~/state/workspace-store"
import { type ResizableWidthHandlers, useResizableWidth } from "./useResizableWidth"

export interface PreviewPanelInlineSize {
  readonly width: number
  readonly maxWidth: number
  readonly setWidth: (width: number) => void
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
  const [rowWidth, setRowWidth] = useState(() =>
    container?.clientWidth || (typeof window === "undefined" ? 1280 : window.innerWidth),
  )
  const maxWidth = getPreviewPanelMaxWidth(rowWidth, effectiveSidebarWidth)
  const { width, handlers, setWidth } = useResizableWidth({
    storageKey: options.widthStorageKey ?? PREVIEW_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: options.defaultWidth ?? PREVIEW_PANEL_DEFAULT_WIDTH,
    minWidth: PREVIEW_PANEL_MIN_WIDTH,
    maxWidth,
    edge: "left",
  })
  const observeRow = useCallback(
    (host: HTMLElement) => {
      const row = container ?? (enabled ? host.parentElement : null) ?? null
      const onResize = () => setRowWidth(row?.clientWidth || window.innerWidth)
      onResize()
      window.addEventListener("resize", onResize)
      const stopObserving = row ? observeResize(row, onResize) : undefined
      return () => {
        window.removeEventListener("resize", onResize)
        stopObserving?.()
      }
    },
    [container, enabled],
  )
  return { width, maxWidth, setWidth, handlers, observeRow }
}

/** Observe the row as well as the window for embedded layouts. */
function observeResize(element: Element, callback: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {}
  const observer = new ResizeObserver(() => callback())
  observer.observe(element)
  return () => observer.disconnect()
}

export function getPreviewPanelMaxWidth(viewportWidth: number, sidebarWidth: number): number {
  const fractionCap = Math.floor(viewportWidth * PREVIEW_PANEL_MAX_WIDTH_FRACTION)
  const containerCap = Math.floor(viewportWidth) - sidebarWidth - SIBLING_COLUMN_MIN_WIDTH
  // Keep max >= min; an inverted clamp would overwrite the saved width on drag end.
  return Math.max(PREVIEW_PANEL_MIN_WIDTH, Math.min(fractionCap, containerCap))
}
