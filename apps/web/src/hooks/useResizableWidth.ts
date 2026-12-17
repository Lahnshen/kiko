import { type PointerEvent as ReactPointerEvent, useLayoutEffect, useState } from "react"
import { cancelTranscriptMotion } from "~/chat/transcript/stream-motion"
import { hold } from "~/shell/resize"
import { useStableCallback } from "./useStableCallback"

import { useResizeDrag } from "./useResizeDrag"

/** The host must size itself from this custom property. */
export const RESIZABLE_WIDTH_PROPERTY = "--resizable-width"

export interface UseResizableWidthOptions {
  readonly storageKey: string
  readonly defaultWidth: number
  readonly minWidth: number
  readonly maxWidth: number
  readonly edge: "left" | "right"
}

export interface ResizableWidthHandlers {
  readonly ref: (node: HTMLElement | null) => (() => void) | undefined
  readonly onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
  readonly onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void
  readonly onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void
  readonly onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void
  readonly onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => void
}

/** Safe JSON read: a missing, malformed, or non-numeric value reads as no stored width. */
export function readStoredWidth(storageKey: string): number | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (raw === null) return null
    const value = Number(raw)
    return Number.isFinite(value) && value > 0 ? value : null
  } catch (error) {
    console.error("Could not read persisted panel width.", error)
    return null
  }
}

/** Safe JSON write: resizing remains usable for this session when storage is unavailable. */
function writeStoredWidth(storageKey: string, width: number): void {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(width))
  } catch (error) {
    console.error("Could not persist panel width.", error)
  }
}

/** Uses the current default until a width is chosen; persists on drag end, not every frame. */
export function useResizableWidth(options: UseResizableWidthOptions): {
  readonly width: number
  readonly setWidth: (width: number) => void
  readonly handlers: ResizableWidthHandlers
} {
  const { storageKey, defaultWidth, minWidth, maxWidth, edge } = options

  const clamp = (value: number): number => {
    if (!Number.isFinite(value)) return defaultWidth
    return Math.max(minWidth, Math.min(maxWidth, value))
  }

  const [widthState, setWidthState] = useState(() => ({
    storageKey,
    width: readStoredWidth(storageKey),
  }))
  if (widthState.storageKey !== storageKey) {
    setWidthState({ storageKey, width: readStoredWidth(storageKey) })
  }

  const clampedWidth = clamp(widthState.width ?? defaultWidth)
  const restoreWidth = useStableCallback((host: HTMLElement | null) => {
    host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${clampedWidth}px`)
  })

  const commitWidth = (nextStorageKey: string, nextWidth: number) => {
    // Resizing remains usable for this session when browser storage is unavailable.
    setWidthState({ storageKey: nextStorageKey, width: nextWidth })
    writeStoredWidth(nextStorageKey, nextWidth)
  }

  const drag = useResizeDrag<HTMLElement>((event) => {
    const host = event.currentTarget.parentElement
    // Disable drag transitions through transition-property; the host renders transition-duration.
    host?.style.setProperty("transition-property", "none")
    const stopStill = hold("panel-resize")
    const root = document.documentElement
    root.dataset.rightPanelTransition = "1"
    cancelTranscriptMotion()
    // The drag commits to the key and width it started from, even if the panel
    // switches keys before the pointer is released.
    const startStorageKey = storageKey
    const startWidth = clampedWidth
    return {
      width: startWidth,
      edge,
      cancelOnInterrupt: true,
      bounds: { min: minWidth, max: maxWidth },
      resize(nextWidth) {
        host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${nextWidth}px`)
        return nextWidth
      },
      finish(finalWidth, moved) {
        if (moved) commitWidth(startStorageKey, finalWidth)
        else restoreWidth(host)
      },
      cleanup(committed) {
        host?.style.removeProperty("transition-property")
        if (!committed) host?.style.setProperty(RESIZABLE_WIDTH_PROPERTY, `${startWidth}px`)
        requestAnimationFrame(() => {
          stopStill()
          delete root.dataset.rightPanelTransition
          window.dispatchEvent(new CustomEvent("kiko:right-panel-settled"))
        })
      },
    }
  })

  // Bounds can change mid-drag (sidebar opens, window narrows), and the render
  // that carries them rewrites the committed width, so re-apply the live pointer position.
  const { refresh } = drag
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- re-clamps the width in the DOM when the bounds change
  useLayoutEffect(
    () => void refresh({ min: minWidth, max: maxWidth }),
    [refresh, minWidth, maxWidth],
  )

  return {
    width: clampedWidth,
    setWidth: (value) => commitWidth(storageKey, clamp(value)),
    handlers: {
      ref: drag.ref,
      onPointerDown: drag.onPointerDown,
      onPointerMove: drag.onPointerMove,
      onPointerUp: drag.onPointerUp,
      onPointerCancel: drag.onPointerCancel,
      onLostPointerCapture: drag.onLostPointerCapture,
    },
  }
}
