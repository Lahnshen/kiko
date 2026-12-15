import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from "react"
import { RightPanelResizeHandle } from "~/components/right-panel/RightPanelResizeHandle"
import { RESIZABLE_WIDTH_PROPERTY, useResizableWidth } from "~/hooks/useResizableWidth"
import { cn } from "~/lib/utils"

const MIN_WIDTH = 160
const MAX_WIDTH = 560
const FILE_CONTENT_MIN_WIDTH = 256

export interface FileExplorerPaneProps {
  readonly resizable: boolean
  readonly children: ReactNode
  readonly storageKey?: string
  readonly defaultWidth?: number
  readonly defaultWidthFraction?: number
  readonly minWidth?: number
  readonly resizeLabel?: string
}

/**
 * Persisted, resizable file-tree column; fills the row when resizing is disabled.
 */
export function FileExplorerPane({
  resizable,
  children,
  storageKey = "kiko.fileExplorerWidth",
  defaultWidth = 256,
  defaultWidthFraction,
  minWidth = MIN_WIDTH,
  resizeLabel = "Resize file explorer",
}: FileExplorerPaneProps) {
  const [maxWidth, setMaxWidth] = useState(MAX_WIDTH)
  const [responsiveDefaultWidth, setResponsiveDefaultWidth] = useState(defaultWidth)
  const asideRef = useRef<HTMLElement | null>(null)
  const { width, setWidth, handlers } = useResizableWidth({
    storageKey,
    defaultWidth: responsiveDefaultWidth,
    minWidth,
    maxWidth,
    edge: "left",
  })

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- a ResizeObserver measures the pane row to seed its resizable width
  useEffect(() => {
    const host = asideRef.current
    const row = host?.parentElement
    if (!row || !resizable || typeof ResizeObserver === "undefined") return
    const measure = () => {
      const initialWidth = Math.max(
        minWidth,
        Math.min(defaultWidth, row.clientWidth * (defaultWidthFraction ?? 1)),
      )
      const availableWidth = Math.max(
        row.clientWidth - FILE_CONTENT_MIN_WIDTH,
        defaultWidthFraction === undefined ? minWidth : initialWidth,
      )
      setMaxWidth(Math.max(minWidth, Math.min(MAX_WIDTH, availableWidth)))
      setResponsiveDefaultWidth(initialWidth)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    return () => observer.disconnect()
  }, [defaultWidth, defaultWidthFraction, minWidth, resizable])

  return (
    <aside
      ref={asideRef}
      aria-label="File explorer"
      className={cn(
        "relative flex min-h-0 min-w-0 shrink-0 bg-page",
        resizable ? "border-l border-hairline" : "flex-1",
      )}
      style={
        resizable
          ? ({
              [RESIZABLE_WIDTH_PROPERTY]: `${width}px`,
              width: `var(${RESIZABLE_WIDTH_PROPERTY})`,
            } as CSSProperties)
          : undefined
      }
    >
      {resizable ? (
        <RightPanelResizeHandle
          handlers={handlers}
          label={resizeLabel}
          tabIndex={0}
          aria-valuenow={width}
          aria-valuemin={minWidth}
          aria-valuemax={maxWidth}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey) return
            let nextWidth: number
            switch (event.key) {
              case "ArrowLeft":
                nextWidth = width + 16
                break
              case "ArrowRight":
                nextWidth = width - 16
                break
              case "Home":
                nextWidth = minWidth
                break
              case "End":
                nextWidth = maxWidth
                break
              default:
                return
            }
            event.preventDefault()
            event.stopPropagation()
            setWidth(nextWidth)
          }}
        />
      ) : null}
      {children}
    </aside>
  )
}
