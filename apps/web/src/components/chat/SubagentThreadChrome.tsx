import { ArrowTurnBackwardIcon, ArrowUpLeft01Icon, File02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useEffect, useRef, useState } from "react"
import type { SubagentRecord } from "@kiko/protocol"
import { formatModelShortLabel, formatSubagentElapsed } from "@kiko/client/state/subagentDisplay"
import { YukiMonoFace } from "~/components/chat/YukiMonoFace"
import { Button } from "~/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover"
import { cn } from "~/lib/utils"

/**
 * One shared 1-second ticker for every elapsed label on screen. Subscribers mutate their
 * span's `textContent` directly, so N subagents never cause N React re-renders per second.
 */
type ElapsedSubscriber = () => void
const elapsedSubscribers = new Set<ElapsedSubscriber>()
let elapsedTimer: ReturnType<typeof setInterval> | null = null

function subscribeElapsed(subscriber: ElapsedSubscriber): () => void {
  elapsedSubscribers.add(subscriber)
  if (elapsedTimer === null) {
    elapsedTimer = setInterval(() => {
      for (const notify of elapsedSubscribers) notify()
    }, 1_000)
  }
  return () => {
    elapsedSubscribers.delete(subscriber)
    if (elapsedSubscribers.size === 0 && elapsedTimer !== null) {
      clearInterval(elapsedTimer)
      elapsedTimer = null
    }
  }
}

function elapsedText(
  startedAt: number | null,
  endedAt: number | null,
  active: boolean,
  compact: boolean,
): string {
  if (startedAt === null) return ""
  const end = active || endedAt === null ? Date.now() : endedAt
  return formatSubagentElapsed(Math.max(0, end - startedAt), compact)
}

export interface SubagentElapsedProps {
  readonly startedAt: number | null
  readonly endedAt: number | null
  readonly active: boolean
  readonly compact?: boolean
  readonly className?: string
}

/**
 * Mirrors T3 Code's `AgentElapsed`: a single module-level ticker writes the label straight to
 * the DOM. `tabular-nums` keeps the width stable while the seconds change.
 */
export function SubagentElapsed({
  startedAt,
  endedAt,
  active,
  compact = false,
  className,
}: SubagentElapsedProps) {
  const spanRef = useRef<HTMLSpanElement>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- writes the elapsed time into the DOM from the shared one-second clock
  useEffect(() => {
    const node = spanRef.current
    if (node === null) return
    const update = () => {
      node.textContent = elapsedText(startedAt, endedAt, active, compact)
    }
    update()
    if (!active && endedAt !== null) return
    return subscribeElapsed(update)
  }, [active, compact, endedAt, startedAt])

  return (
    <span ref={spanRef} className={cn("tabular-nums", className)}>
      {elapsedText(startedAt, endedAt, active, compact)}
    </span>
  )
}

export function isSubagentActive(status: SubagentRecord["status"]): boolean {
  return status === "queued" || status === "running"
}

export function subagentStatusLabel(status: SubagentRecord["status"]): string {
  switch (status) {
    case "queued":
      return "Waiting"
    case "running":
      return "Running"
    case "completed":
      return "Completed"
    case "failed":
      return "Failed"
    case "cancelled":
      return "Stopped"
  }
}

export function subagentStatusTone(status: SubagentRecord["status"]): string {
  switch (status) {
    case "queued":
    case "running":
      return "text-[#3B82F6]"
    case "completed":
      return "text-[#10B981]"
    case "failed":
      return "text-danger"
    case "cancelled":
      return "text-muted"
  }
}

export interface SubagentParentDividerProps {
  readonly subagentMeta: SubagentRecord
  readonly parentTitle: string
  readonly onOpenThread?: (threadId: string) => void
  readonly className?: string
}

/**
 * T3 Code's `TimelineSystemDivider` for a child subagent thread: a centred "Subagent of · parent"
 * pill between two hairlines. Clicking it navigates back to the parent thread in place.
 */
export function SubagentParentDivider({
  subagentMeta,
  parentTitle,
  onOpenThread,
  className,
}: SubagentParentDividerProps) {
  return (
    <div className={cn("flex items-center gap-2 py-2 text-2xs text-muted", className)}>
      <span
        aria-hidden="true"
        className="h-px flex-1 bg-[color-mix(in_srgb,var(--cds-text-primary)_7%,transparent)]"
      />
      <button
        type="button"
        onClick={() => onOpenThread?.(subagentMeta.parentThreadId)}
        aria-label={`Open parent thread: ${parentTitle}`}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-page px-2.5 py-1 text-muted shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--cds-text-primary)_8%,transparent)] transition-colors hover:bg-fill-control hover:text-primary focus-visible:shadow-focus"
      >
        <YukiMonoFace
          name={subagentMeta.title}
          hue={subagentMeta.hue}
          status={subagentMeta.status}
          size={15}
          bg="var(--cds-page-bg)"
        />
        <AppIcon icon={ArrowTurnBackwardIcon} className="size-3 shrink-0" aria-hidden="true" />
        <span className="font-medium">Subagent of</span>
        <span className="max-w-80 truncate opacity-70">· {parentTitle}</span>
      </button>
      <span
        aria-hidden="true"
        className="h-px flex-1 bg-[color-mix(in_srgb,var(--cds-text-primary)_7%,transparent)]"
      />
    </div>
  )
}

export interface SubagentBriefPillProps {
  readonly parentTitle: string
  readonly prompt: string
  readonly className?: string
}

/**
 * The delegated task brief, centred under the parent divider. The pill truncates in place;
 * clicking opens a small popover with the full brief.
 */
export function SubagentBriefPill({ parentTitle, prompt, className }: SubagentBriefPillProps) {
  const brief = typeof prompt === "string" ? prompt.trim() : ""
  if (!brief) return null

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={`Delegated brief: ${brief}`}
            className={cn(
              "mx-auto my-1.5 flex max-w-[520px] cursor-pointer items-center gap-2 rounded-full bg-fill-control px-3 py-1.5 text-left text-caption text-secondary transition-colors hover:text-primary focus-visible:shadow-focus",
              className,
            )}
          />
        }
      >
        <AppIcon icon={File02Icon} className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
        <span className="shrink-0 whitespace-nowrap text-muted">{parentTitle}</span>
        <span className="min-w-0 truncate text-primary">{brief}</span>
      </PopoverTrigger>
      <PopoverContent side="bottom" align="center" sideOffset={6} width="lg" className="p-0">
        <div className="flex max-h-72 flex-col gap-2 overflow-y-auto p-4">
          <span className="text-2xs font-medium tracking-wide text-muted uppercase">
            Delegated brief
          </span>
          <p className="whitespace-pre-wrap text-footnote leading-5 text-primary select-text">
            {brief}
          </p>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export interface SubagentReadOnlyFooterProps {
  readonly subagentMeta: SubagentRecord
  readonly onOpenThread?: (threadId: string) => void
  readonly stopSubagent?: (taskId: string) => void | Promise<unknown>
  readonly className?: string
}

/**
 * Replaces the editable composer while reading a child subagent thread: the child is task-owned
 * and runs autonomously, so there is no prompt field — only status and parent navigation.
 */
export function SubagentReadOnlyFooter({
  subagentMeta,
  onOpenThread,
  stopSubagent,
  className,
}: SubagentReadOnlyFooterProps) {
  const active = isSubagentActive(subagentMeta.status)
  const model = formatModelShortLabel(subagentMeta.model) || "Subagent"
  const [stopping, setStopping] = useState(false)

  const handleStop = () => {
    if (!stopSubagent || stopping) return
    setStopping(true)
    Promise.resolve(stopSubagent(subagentMeta.taskId)).finally(() => setStopping(false))
  }

  return (
    <div
      className={cn(
        "mx-auto w-full max-w-[var(--chat-content-max-width)] px-3 pb-3",
        className,
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl bg-fill-control px-3 py-2 text-caption text-secondary shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--cds-text-primary)_7%,transparent)]">
        <YukiMonoFace
          name={subagentMeta.title}
          hue={subagentMeta.hue}
          status={subagentMeta.status}
          size={22}
          bg="var(--cds-fill-control)"
          showDot
        />
        <span className="min-w-0 truncate font-medium text-primary">{model}</span>
        {subagentMeta.thinkingLevel ? (
          <span className="text-muted">· {subagentMeta.thinkingLevel}</span>
        ) : null}
        <SubagentElapsed
          startedAt={subagentMeta.startedAt}
          endedAt={subagentMeta.endedAt ?? null}
          active={active}
          className="text-muted"
        />
        <span className={cn("font-medium", subagentStatusTone(subagentMeta.status))}>
          {subagentStatusLabel(subagentMeta.status)}
        </span>

        <span className="ms-auto flex shrink-0 items-center gap-2">
          <span className="hidden text-muted sm:inline">Runs on its own</span>
          {active ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={stopping || !stopSubagent}
              onClick={handleStop}
            >
              {stopping ? "Stopping..." : "Stop"}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onOpenThread?.(subagentMeta.parentThreadId)}
          >
            <AppIcon icon={ArrowUpLeft01Icon} className="size-4" aria-hidden="true" />
            Open parent
          </Button>
        </span>
      </div>
    </div>
  )
}
