import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { memo, useMemo, useState, type ReactNode } from "react"
import { ChatMarkdown } from "~/chat/markdown/ChatMarkdown"
import { Button } from "~/components/ui/button"
import { behavior } from "~/lib/behavior"
import { writeTextToClipboard } from "~/lib/clipboard"
import { cn } from "~/lib/utils"
import { sendMessage } from "~/state/app-store"

function extractLeadingHeading(markdown: string): string | undefined {
  const match = /^\s*#\s+([^\n]+)/.exec(markdown)
  return match?.[1]?.trim() || undefined
}

function stripLeadingHeading(markdown: string): string {
  return markdown.replace(/^\s*#\s+[^\n]+\n+/, "")
}

/** Fence-safe preview slice: never cuts a fenced code block in half. */
function collapsedPlanPreview(markdown: string, maxLines = 14): string {
  const lines = markdown.split("\n")
  if (lines.length <= maxLines) return markdown
  const slice = lines.slice(0, maxLines)
  let inFence = false
  let fence = "```"
  for (const line of slice) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line)
    if (match) {
      if (!inFence) {
        inFence = true
        fence = match[1]!
      } else if (match[1]![0] === fence[0] && match[1]!.length >= fence.length) {
        inFence = false
      }
    }
  }
  return inFence ? `${slice.join("\n")}\n${fence}` : slice.join("\n")
}

export interface ProposedPlanCardProps {
  readonly title?: string
  readonly markdown: string
  readonly sessionId?: string
  readonly onImplement?: () => void
  readonly renderMarkdown?: (content: string) => ReactNode
}

/**
 * Port of T3 Code's `ProposedPlanCard` + `apps/web/src/chat/cards/plan-card.tsx`
 * styled with Kiko's semantic tokens.
 */
export const ProposedPlanCard = memo(function ProposedPlanCard({
  title,
  markdown,
  sessionId,
  onImplement,
  renderMarkdown,
}: ProposedPlanCardProps) {
  const [expanded, setExpanded] = useState(false)
  const [copied, flashCopied] = useFlash(behavior.ackMs)


  const resolvedTitle = useMemo(
    () => title?.trim() || extractLeadingHeading(markdown) || "Proposed plan",
    [markdown, title],
  )
  const body = useMemo(() => stripLeadingHeading(markdown), [markdown])
  const canCollapse = useMemo(() => body.length > 900 || body.split("\n").length > 16, [body])
  const isCollapsed = canCollapse && !expanded
  const displayed = useMemo(
    () => (isCollapsed ? collapsedPlanPreview(body) : body),
    [body, isCollapsed],
  )

  const handleCopy = () => {
    void writeTextToClipboard(markdown, {
      target: "plan",
      unavailable: "Clipboard is unavailable.",
      failure: "Couldn't copy plan.",
    }).then(
      () => {
        flashCopied(true)
      },
      () => undefined,
    )
  }

  const handleImplement = onImplement
    ? onImplement
    : sessionId
      ? () => {
          void sendMessage(sessionId, "Go ahead and implement the plan.")
        }
      : undefined

  return (
    <section className="flex w-full max-w-190 min-w-0 flex-col gap-3 overflow-x-clip rounded-xl bg-surface-panel p-4 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="rounded-md bg-accent px-1.5 py-0.5 text-caption font-medium text-accent">
            Plan
          </span>
          <h3 className="truncate text-body font-medium text-primary">{resolvedTitle}</h3>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button type="button" size="xs" variant="ghost" onClick={handleCopy}>
            {copied ? (
              <AppIcon icon={Tick02Icon} className="size-3.5" aria-hidden="true" />
            ) : (
              <AppIcon icon={Copy01Icon} className="size-3.5" aria-hidden="true" />
            )}
            <span>{copied ? "Copied" : "Copy"}</span>
          </Button>
          {handleImplement ? (
            <Button type="button" size="xs" variant="primary" onClick={handleImplement}>
              Implement
            </Button>
          ) : null}
        </div>
      </div>

      <div
        className={cn(
          "relative text-body text-primary",
          isCollapsed && "max-h-104 overflow-hidden",
        )}
      >
        {renderMarkdown ? (
          renderMarkdown(displayed)
        ) : (
          <ChatMarkdown text={displayed} isStreaming={false} />
        )}
        {isCollapsed ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-[linear-gradient(to_top,var(--cds-surface-panel),transparent)]" />
        ) : null}
      </div>

      {canCollapse ? (
        <div className="flex justify-center">
          <Button
            type="button"
            size="xs"
            variant="secondary"
            data-scroll-anchor-ignore=""
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "Collapse plan" : "Expand plan"}
          </Button>
        </div>
      ) : null}
    </section>
  )
})
