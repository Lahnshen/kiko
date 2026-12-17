import { ComputerTerminal01Icon, DashedLineCircleIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useState } from "react"
import type { SubagentRecord } from "@kiko/protocol"
import {
  formatModelShortLabel,
  isActiveSubagentDisplayStatus,
  subagentCardDetail,
  subagentDetailPreview,
} from "@kiko/client/state/subagentDisplay"
import {
  SubagentElapsed,
  isSubagentActive,
  subagentStatusLabel,
  subagentStatusTone,
} from "~/components/chat/SubagentThreadChrome"
import { YukiMonoFace } from "~/components/chat/YukiMonoFace"
import { Button } from "~/components/ui/button"
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog"
import { cn } from "~/lib/utils"

export interface SubagentDetailsDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly subagents: readonly SubagentRecord[]
  readonly onOpenThread?: (threadId: string) => void
  readonly stopSubagent?: (taskId: string) => void | Promise<unknown>
}

function detailStatusLabel(status: SubagentRecord["status"]): string {
  return status === "queued" ? "Waiting" : subagentStatusLabel(status)
}

/**
 * "Details" for the waiting dock: every active subagent with its live status, model, elapsed
 * time, delegated brief, current progress, and per-agent Open / Stop actions.
 */
function SubagentDetailsDialog({
  open,
  onOpenChange,
  subagents,
  onOpenThread,
  stopSubagent,
}: SubagentDetailsDialogProps) {
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set())

  const stopOne = (taskId: string) => {
    if (!stopSubagent || stopping.has(taskId)) return
    setStopping((current) => new Set(current).add(taskId))
    Promise.resolve(stopSubagent(taskId)).finally(() => {
      setStopping((current) => {
        const next = new Set(current)
        next.delete(taskId)
        return next
      })
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Subagents</DialogTitle>
          <DialogDescription>
            {subagents.length === 1
              ? "1 agent is working on this chat."
              : `${subagents.length} agents are working on this chat.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-2">
          {subagents.map((subagent) => {
            const active = isSubagentActive(subagent.status)
            const model = formatModelShortLabel(subagent.model)
            const brief = subagentCardDetail(subagent.prompt)
            const progress = subagentDetailPreview(subagent)
            const isStopping = stopping.has(subagent.taskId)

            return (
              <div
                key={subagent.taskId}
                className="flex gap-3 rounded-xl bg-fill-control p-3 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--cds-text-primary)_7%,transparent)]"
              >
                <YukiMonoFace
                  name={subagent.title}
                  hue={subagent.hue}
                  status={subagent.status}
                  size={22}
                  bg="var(--cds-fill-control)"
                  showDot
                />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-footnote font-medium text-primary">
                      {subagent.title}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 text-caption font-medium",
                        subagentStatusTone(subagent.status),
                      )}
                    >
                      {detailStatusLabel(subagent.status)}
                    </span>
                    <SubagentElapsed
                      startedAt={subagent.startedAt}
                      endedAt={subagent.endedAt ?? null}
                      active={active}
                      className="shrink-0 text-caption text-muted"
                    />
                  </div>

                  {model || subagent.thinkingLevel ? (
                    <div className="text-caption text-primary/75">
                      {model}
                      {model && subagent.thinkingLevel ? " · " : null}
                      {subagent.thinkingLevel}
                    </div>
                  ) : null}

                  {brief ? (
                    <p className="line-clamp-2 text-caption leading-5 text-secondary">{brief}</p>
                  ) : null}

                  {progress ? (
                    <div className="flex items-start gap-1.5 text-caption leading-5 text-muted">
                      <AppIcon icon={ComputerTerminal01Icon} className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                      <span className="line-clamp-2 min-w-0 flex-1">{progress}</span>
                    </div>
                  ) : null}

                  <div className="flex items-center gap-2 pt-1">
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => {
                        onOpenChange(false)
                        onOpenThread?.(subagent.childThreadId)
                      }}
                    >
                      Open subagent
                    </Button>
                    {active ? (
                      <Button
                        type="button"
                        variant="ghost-muted"
                        size="xs"
                        disabled={isStopping || !stopSubagent}
                        onClick={() => stopOne(subagent.taskId)}
                      >
                        {isStopping ? "Stopping..." : "Stop"}
                      </Button>
                    ) : null}
                  </div>
                </div>
              </div>
            )
          })}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  )
}

export interface SubagentWaitingBarProps {
  readonly activeSubagents: readonly SubagentRecord[]
  /** Parent chat id; `sessionId` is accepted as the same value for composer mounts. */
  readonly parentThreadId?: string
  readonly sessionId?: string
  readonly onOpenThread?: (threadId: string) => void
  readonly stopSubagent?: (taskId: string) => void | Promise<unknown>
  readonly stopAllSubagents?: (parentThreadId: string) => void | Promise<unknown>
  readonly className?: string
}

/**
 * The single-line `Waiting on N agents … Details Stop` dock above the composer. Mount it only
 * on a parent thread with active subagents (never on a child subagent thread).
 */
export function SubagentWaitingBar({
  activeSubagents,
  parentThreadId,
  sessionId,
  onOpenThread,
  stopSubagent,
  stopAllSubagents,
  className,
}: SubagentWaitingBarProps) {
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [stoppingAll, setStoppingAll] = useState(false)

  const active = activeSubagents.filter((subagent) =>
    isActiveSubagentDisplayStatus(subagent.status),
  )
  if (active.length === 0) return null

  const only = active.length === 1 ? active[0]! : undefined
  const names = only
    ? `${only.title}${only.progress ? `: ${only.progress}` : ""}`
    : active.map((subagent) => subagent.title).join(", ")

  const handleStopAll = () => {
    if (!stopAllSubagents || stoppingAll) return
    const parent = parentThreadId ?? sessionId ?? active[0]?.parentThreadId ?? ""
    if (!parent) return
    setStoppingAll(true)
    Promise.resolve(stopAllSubagents(parent)).finally(() => setStoppingAll(false))
  }

  return (
    <>
      <div
        className={cn(
          "mx-auto flex w-full min-w-0 max-w-[var(--chat-content-max-width)] items-center gap-1.5 px-1 pb-2 text-caption whitespace-nowrap text-secondary",
          className,
        )}
      >
        <AppIcon icon={DashedLineCircleIcon}
          className="size-[13px] shrink-0 animate-spin text-muted [animation-duration:2.2s] motion-reduce:animate-none"
          aria-hidden="true"
        />
        <span className="min-w-0 shrink truncate font-medium text-secondary">
          {active.length === 1 ? "Waiting on 1 subagent" : `Waiting on ${active.length} subagents`}
        </span>
        <span className="hidden min-w-0 flex-1 truncate text-muted @min-[420px]/chat:inline">{names}</span>
        <span className="ms-1.5 flex shrink-0 items-center gap-2.5">
          {only ? (
            <SubagentElapsed
              startedAt={only.startedAt}
              endedAt={null}
              active
              className="text-muted"
            />
          ) : null}
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen(true)}
            className="cursor-pointer font-medium text-primary hover:underline focus-visible:shadow-focus"
          >
            Details
          </button>
          <button
            type="button"
            onClick={handleStopAll}
            disabled={stoppingAll || !stopAllSubagents}
            className="cursor-pointer font-medium text-primary hover:underline disabled:cursor-default disabled:text-muted disabled:no-underline focus-visible:shadow-focus"
          >
            {stoppingAll ? "Stopping..." : "Stop"}
          </button>
        </span>
      </div>

      <SubagentDetailsDialog
        open={detailsOpen}
        onOpenChange={setDetailsOpen}
        subagents={active}
        onOpenThread={onOpenThread}
        stopSubagent={stopSubagent}
      />
    </>
  )
}
