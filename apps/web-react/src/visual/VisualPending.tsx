import { observeVisibleAnimation } from "~/lib/visibleAnimation"

/** A single quiet edge follows the growing visual, including while the renderer is still loading. */
export function VisualPending() {
  return (
    <div ref={observeVisibleAnimation} role="status" aria-label="Building visual" className="viz-pending">
      <span />
    </div>
  )
}
