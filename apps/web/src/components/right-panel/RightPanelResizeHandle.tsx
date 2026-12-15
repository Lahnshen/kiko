import type { ComponentProps } from "react"
import type { ResizableWidthHandlers } from "~/hooks/useResizableWidth"
import { cn } from "~/lib/utils"

interface Props extends Pick<
  ComponentProps<"div">,
  "tabIndex" | "onKeyDown" | "aria-valuenow" | "aria-valuemin" | "aria-valuemax"
> {
  handlers: ResizableWidthHandlers
  className?: string
  label?: string
}

/**
 * Ported from t3code:apps/web/src/components/preview/RightPanelResizeHandle.tsx.
 * Token swap only: `bg-border` → `bg-hairline`, `bg-primary/60` → `bg-ink/60`.
 */
export function RightPanelResizeHandle({ handlers, className, label, ...separatorProps }: Props) {
  return (
    <div
      role="separator"
      aria-label={label}
      aria-orientation="vertical"
      {...separatorProps}
      className={cn(
        "group absolute inset-y-0 left-0 z-40 w-1 cursor-col-resize touch-none select-none any-pointer-coarse:w-2",
        className,
      )}
      {...handlers}
    >
      <span
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-0 w-px -translate-x-1/2 bg-transparent transition-colors duration-150 group-hover:bg-hairline group-focus-visible:bg-ink/60 group-active:bg-ink/60"
      />
    </div>
  )
}
