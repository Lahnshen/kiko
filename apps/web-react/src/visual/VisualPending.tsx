import { cn } from "~/lib/utils"
import { observeVisibleAnimation } from "~/lib/visibleAnimation"

export interface VisualPendingProps {
  /** Optional subtle status label shown above the luminous sweep line (e.g. "Drawing chart…"). */
  readonly label?: string
  /** Wrap inside a subtle Lighter block when rendered standalone (e.g. while an HTML frame streams). */
  readonly framed?: boolean
  readonly className?: string
}

/**
 * Shared luminous lining sweep for both OpenUI visuals and HTML renders while building or streaming.
 */
export function VisualPending({ label, framed = false, className }: VisualPendingProps) {
  return (
    <div
      ref={observeVisibleAnimation}
      role="status"
      aria-label={label || "Building visual"}
      className={cn(
        "viz-pending",
        framed && "viz-shell px-4 py-3.5",
        className,
      )}
    >
      {label ? (
        <span className="live-tool-shine w-fit text-footnote font-medium">{label}</span>
      ) : null}
      <div className="viz-pending-track">
        <span className="viz-pending-beam" />
      </div>
    </div>
  )
}
