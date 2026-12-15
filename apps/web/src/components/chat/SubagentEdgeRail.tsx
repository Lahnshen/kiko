import { Brain01Icon, Cancel01Icon, ComputerTerminal01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useMemo, useState, type ReactNode } from "react"
import type { SubagentRecord } from "@kiko/protocol"
import {
  isActiveSubagentDisplayStatus,
  subagentCardDetail,
} from "@kiko/client/state/subagentDisplay"
import {
  SubagentElapsed,
  isSubagentActive,
  subagentStatusLabel,
} from "~/components/chat/SubagentThreadChrome"
import { YukiMonoFace } from "~/components/chat/YukiMonoFace"
import { Button } from "~/components/ui/button"
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "~/components/ui/popover"
import { cn } from "~/lib/utils"

export interface SubagentEdgeRailProps {
  /** Every subagent of the parent thread (active first, then recent). */
  readonly subagents: readonly SubagentRecord[]
  readonly onOpenThread?: (threadId: string) => void
  readonly stopSubagent?: (taskId: string) => void | Promise<unknown>
  /** Called when a peek opens so the host can warm the thread and subscribe to its stream. */
  readonly onPeekOpen?: (childThreadId: string) => void
  /** Optional live activity log for the peek body; falls back to `progress` / `result`. */
  readonly renderPeekActivity?: (subagent: SubagentRecord) => ReactNode
  readonly className?: string
}

function activityEntries(subagent: SubagentRecord): readonly string[] {
  const active = isActiveSubagentDisplayStatus(subagent.status)
  const raw = (active ? subagent.progress : subagent.result)?.trim() || ""
  const fallback = (active ? subagent.result : subagent.progress)?.trim() || ""
  const source = raw || fallback
  if (!source) return []
  return source
    .split(/\r?\n/)
    .map((line) => subagentCardDetail(line))
    .filter((line): line is string => line !== null)
    .slice(-5)
}

function RailPeekBody({ subagent }: { readonly subagent: SubagentRecord }) {
  const active = isSubagentActive(subagent.status)
  const entries = activityEntries(subagent)
  const showThinking = active && entries.length === 0

  return (
    <div className="flex flex-col gap-2">
      {entries.map((entry, index) => (
        <div
          key={`${subagent.taskId}:${index}`}
          className="flex items-start gap-2 text-caption text-secondary"
        >
          <AppIcon icon={ComputerTerminal01Icon} className="mt-0.5 size-3.5 shrink-0 text-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1">{entry}</span>
        </div>
      ))}
      {showThinking ? (
        <div className="flex items-start gap-2 text-caption text-primary">
          <AppIcon icon={Brain01Icon} className="mt-0.5 size-3.5 shrink-0 text-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1 animate-pulse [animation-duration:1.6s] motion-reduce:animate-none">
            Thinking
          </span>
        </div>
      ) : null}
      {!active && entries.length === 0 ? (
        <div
          className={cn(
            "flex items-start gap-2 text-caption",
            subagent.status === "failed" ? "text-danger" : "text-muted",
          )}
        >
          <AppIcon icon={ComputerTerminal01Icon} className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{subagentStatusLabel(subagent.status)}</span>
        </div>
      ) : null}
    </div>
  )
}

function SubagentRailItem({
  subagent,
  onOpenThread,
  stopSubagent,
  onPeekOpen,
  renderPeekActivity,
}: {
  readonly subagent: SubagentRecord
  readonly onOpenThread?: (threadId: string) => void
  readonly stopSubagent?: (taskId: string) => void | Promise<unknown>
  readonly onPeekOpen?: (childThreadId: string) => void
  readonly renderPeekActivity?: (subagent: SubagentRecord) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const active = isSubagentActive(subagent.status)

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (next && subagent.childThreadId?.trim()) onPeekOpen?.(subagent.childThreadId)
  }

  const openThread = () => {
    if (!subagent.childThreadId?.trim()) return
    setOpen(false)
    onOpenThread?.(subagent.childThreadId)
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={subagent.title}
            title={subagent.title}
            className="relative grid size-9 cursor-pointer place-items-center rounded-lg bg-transparent transition-colors [--yk-rail-bg:var(--cds-page-bg)] hover:bg-fill-ghost-hover hover:[--yk-rail-bg:var(--cds-fill-ghost-hover)] data-popup-open:bg-fill-ghost-selected data-popup-open:[--yk-rail-bg:var(--cds-fill-ghost-selected)] focus-visible:shadow-focus"
          />
        }
      >
        <YukiMonoFace
          name={subagent.title}
          hue={subagent.hue}
          status={subagent.status}
          size={28}
          bg="var(--yk-rail-bg)"
          showDot
        />
      </PopoverTrigger>

      <PopoverContent
        side="left"
        align="start"
        sideOffset={12}
        padding="none"
        className="w-[400px] max-w-[calc(100vw-2rem)] rounded-[16px] bg-surface-popover"
        style={{
          boxShadow:
            "0 0 0 1px color-mix(in srgb,var(--cds-text-primary) 7%,transparent),0 24px 60px rgb(0 0 0 / 0.5)",
        }}
      >
        <div className="flex items-center gap-2.5 px-3.5 pt-3 pb-1">
          <YukiMonoFace
            name={subagent.title}
            hue={subagent.hue}
            status={subagent.status}
            size={22}
            bg="var(--cds-surface-popover)"
          />
          <span className="min-w-0 flex-1 truncate text-footnote font-semibold text-primary">
            {subagent.title}
          </span>
          <SubagentElapsed
            startedAt={subagent.startedAt}
            endedAt={subagent.endedAt ?? null}
            active={active}
            className="shrink-0 text-caption text-muted"
          />
          <PopoverClose
            aria-label="Close"
            className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-secondary transition-colors hover:bg-fill-ghost-hover hover:text-primary focus-visible:shadow-focus"
          >
            <AppIcon icon={Cancel01Icon} className="size-3.5" aria-hidden="true" />
          </PopoverClose>
        </div>

        <div className="px-3.5 pt-1.5 pb-0.5">
          <div className="pb-2 text-caption text-muted">
            {subagent.status === "running" ? (
              <>
                Working for{" "}
                <SubagentElapsed
                  startedAt={subagent.startedAt}
                  endedAt={subagent.endedAt ?? null}
                  active
                />
              </>
            ) : subagent.status === "completed" ? (
              <>
                Worked for{" "}
                <SubagentElapsed
                  startedAt={subagent.startedAt}
                  endedAt={subagent.endedAt ?? null}
                  active={false}
                />
              </>
            ) : subagent.status === "queued" ? (
              "Waiting for a slot"
            ) : subagent.status === "failed" ? (
              <span className="text-danger">Failed</span>
            ) : (
              "Stopped"
            )}
          </div>
          {renderPeekActivity ? (
            renderPeekActivity(subagent)
          ) : (
            <RailPeekBody subagent={subagent} />
          )}
        </div>

        <div className="flex items-center gap-2 px-3.5 pt-2.5 pb-3.5">
          <button
            type="button"
            onClick={openThread}
            disabled={!subagent.childThreadId?.trim()}
            className="inline-grid h-7 cursor-pointer place-items-center rounded-[8px] bg-fill-secondary px-3 text-footnote font-medium text-primary transition-colors hover:bg-fill-secondary-hover focus-visible:shadow-focus disabled:cursor-not-allowed disabled:opacity-50"
          >
            Open
          </button>
          {active ? (
            <Button
              type="button"
              variant="ghost-muted"
              size="xs"
              disabled={!stopSubagent}
              onClick={() => {
                void stopSubagent?.(subagent.taskId)
              }}
            >
              Stop
            </Button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}

/**
 * T3 Code / Agents-proto floating right-edge rail: one bare 28px Yuki Mono Face per subagent.
 * Clicking a face opens a 400px peek card with live status, activity and in-place navigation.
 * No circle, tile, ring, spin or pulse on the face itself.
 */
export function SubagentEdgeRail({
  subagents,
  onOpenThread,
  stopSubagent,
  onPeekOpen,
  renderPeekActivity,
  className,
}: SubagentEdgeRailProps) {
  const ordered = useMemo(
    () =>
      (Array.isArray(subagents) ? subagents : [])
        .filter((subagent) => isSubagentActive(subagent.status))
        .sort((a, b) => a.launchIndex - b.launchIndex),
    [subagents],
  )

  if (ordered.length === 0) return null

  return (
    <div
      role="group"
      aria-label="Subagents"
      className={cn(
        "absolute top-[72px] right-4 z-20 hidden flex-col gap-2 min-[900px]:flex",
        className,
      )}
    >
      {ordered.map((subagent) => (
        <SubagentRailItem
          key={subagent.taskId}
          subagent={subagent}
          onOpenThread={onOpenThread}
          stopSubagent={stopSubagent}
          onPeekOpen={onPeekOpen}
          renderPeekActivity={renderPeekActivity}
        />
      ))}
    </div>
  )
}
