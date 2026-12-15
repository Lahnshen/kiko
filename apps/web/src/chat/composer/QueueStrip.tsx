import { ArrowMoveDownRightIcon, Cancel01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useState } from "react"
import {
  cancelQueued,
  plainText,
  pushAppToast,
  steerQueued,
  useThreadCommitted,
} from "~/state/app-store"

export function QueueStrip({ sessionId }: { readonly sessionId: string }) {
  const { queued } = useThreadCommitted(sessionId)
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set())

  if (queued.length === 0) return null

  const runAction = async (operationId: string, action: "steer" | "cancel") => {
    setBusyIds((prev) => new Set(prev).add(operationId))
    try {
      if (action === "steer") {
        await steerQueued(sessionId, operationId)
      } else {
        await cancelQueued(sessionId, operationId)
      }
    } catch (err) {
      pushAppToast({
        type: "error",
        title: action === "steer" ? "Couldn’t steer message" : "Couldn’t remove queued message",
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev)
        next.delete(operationId)
        return next
      })
    }
  }

  return (
    <div
      data-queue-strip=""
      className="mb-2 flex flex-col gap-1 rounded-2xl border border-hairline bg-surface-1/80 p-1.5 shadow-sm"
    >
      <div className="flex items-center justify-between px-2 pt-0.5 text-3xs font-medium uppercase tracking-wide text-muted">
        <span>Queued follow-ups ({queued.length})</span>
      </div>
      <div className="flex flex-col gap-1">
        {queued.map((item) => {
          const busy = busyIds.has(item.operationId)
          const preview = plainText(item.text) || item.text.trim()
          return (
            <div
              key={item.operationId}
              className="flex items-center gap-2 rounded-xl bg-fill-card px-2.5 py-1.5 text-footnote text-primary"
            >
              <span className="min-w-0 flex-1 truncate text-secondary" title={preview}>
                {preview}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runAction(item.operationId, "steer")}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-fill-control px-2 text-caption font-medium text-primary transition-colors duration-fast hover:bg-fill-control-hover disabled:pointer-events-none disabled:opacity-50"
                >
                  <AppIcon icon={ArrowMoveDownRightIcon} className="size-3" aria-hidden="true" />
                  <span>Steer now</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runAction(item.operationId, "cancel")}
                  aria-label="Remove queued message"
                  className="inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-muted transition-colors duration-fast hover:bg-fill-button-ghost-hover hover:text-primary disabled:pointer-events-none disabled:opacity-50"
                >
                  <AppIcon icon={Cancel01Icon} className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
