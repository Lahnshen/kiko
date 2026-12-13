import { cn } from "~/lib/utils"
import { observeVisibleAnimation } from "~/lib/visibleAnimation"

export interface VisualPendingProps {
  readonly label?: string
  readonly className?: string
}

/** Pure, unboxed sweeping lining animation shared by OpenUI visuals and HtmlRenderFrame. */
export function VisualPending({ label, className }: VisualPendingProps) {
  return (
    <div
      ref={observeVisibleAnimation}
      role="status"
      aria-label={label || "Building visual"}
      className={cn("viz-pending", className)}
    >
      <span className="viz-pending-beam" />
    </div>
  )
}
