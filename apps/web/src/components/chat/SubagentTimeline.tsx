import { CancelCircleIcon, ComputerTerminal01Icon, CpuIcon, DashedLineCircleIcon, SquareIcon, Tick02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useContext, useMemo, useState } from "react"
import type { OrchestrationV2TurnItem } from "@kiko/client/contracts/index"
import type { MessagesTimelineRow } from "@kiko/client/timeline/MessagesTimeline.logic"
import {
  formatModelShortLabel,
  formatSubagentDisplayTitle,
  isActiveSubagentDisplayStatus,
  subagentCardDetail,
  subagentDetailPreview,
  subagentGroupSummary,
  subagentGroupTiming,
  summarizeSubagentStatuses,
} from "@kiko/client/state/subagentDisplay"
import type { SubagentRecord } from "@kiko/protocol"
import {
  SubagentElapsed,
  isSubagentActive,
  subagentStatusLabel,
  subagentStatusTone,
} from "~/components/chat/SubagentThreadChrome"
import { TimelineRowCtx } from "~/components/chat/Timeline"
import { ChevronDownIcon, ChevronRightIcon } from "~/components/chat/TimelineWorkLog"
import { YukiMonoFace, type YukiFaceStatus } from "~/components/chat/YukiMonoFace"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible"
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip"
import { agentHue } from "~/lib/yukiusagi/mono"
import { cn } from "~/lib/utils"

type SubagentTurnItem = Extract<OrchestrationV2TurnItem, { type: "subagent" }>
type EventRow = Extract<MessagesTimelineRow, { kind: "event" }>

interface ResolvedSubagent {
  readonly taskId: string
  readonly childThreadId: string | null
  readonly title: string
  readonly hue: string
  readonly status: YukiFaceStatus
  readonly model: string | null
  readonly thinkingLevel: string | null
  readonly progress: string | null
  readonly result: string | null
  readonly startedAt: number | null
  readonly endedAt: number | null
  readonly launchIndex: number
}

function toYukiFaceStatus(status: SubagentTurnItem["status"]): YukiFaceStatus {
  switch (status) {
    case "pending":
    case "waiting":
      return "queued"
    case "running":
      return "running"
    case "completed":
      return "completed"
    case "failed":
      return "failed"
    case "cancelled":
    case "interrupted":
      return "cancelled"
    default:
      return "running"
  }
}

function epochMs(value: SubagentTurnItem["startedAt"]): number | null {
  if (!value) return null
  if (typeof value === "object" && "epochMilliseconds" in value && typeof value.epochMilliseconds === "number") {
    return value.epochMilliseconds
  }
  return null
}

function resolveSubagent(
  item: SubagentTurnItem,
  subagentsById: ReadonlyMap<string, SubagentRecord> | undefined,
  fallbackIndex: number,
): ResolvedSubagent {
  const byTask = subagentsById?.get(String(item.subagentId))
  const byCall = byTask ?? subagentsById?.get(String(item.id))
  const record = byCall ?? (item.childThreadId ? subagentsById?.get(String(item.childThreadId)) : undefined)

  const candidateTitle = record?.title || item.title
  const rawTitle = typeof candidateTitle === "string" && candidateTitle ? candidateTitle : "Subagent"
  const title = formatSubagentDisplayTitle(typeof rawTitle === "string" ? rawTitle : "Subagent") || "Subagent"
  const launchIndex = record?.launchIndex ?? fallbackIndex
  const status: YukiFaceStatus = record?.status ?? toYukiFaceStatus(item.status)

  return {
    taskId: record?.taskId ?? String(item.subagentId),
    childThreadId: record?.childThreadId ?? (item.childThreadId ? String(item.childThreadId) : null),
    title,
    hue: record?.hue ?? agentHue(launchIndex),
    status,
    model: record?.model ?? null,
    thinkingLevel: record?.thinkingLevel ?? null,
    progress: record?.progress ?? item.progress ?? null,
    result: record?.result ?? item.result ?? null,
    startedAt: record?.startedAt ?? epochMs(item.startedAt),
    endedAt: record?.endedAt ?? epochMs(item.completedAt),
    launchIndex,
  }
}

function rowStatusLabel(status: YukiFaceStatus): string {
  switch (status) {
    case "queued":
      return "Queued"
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

function HoverStatusIcon({ status }: { readonly status: YukiFaceStatus }) {
  const tone = subagentStatusTone(status)
  switch (status) {
    case "queued":
    case "running":
      return <AppIcon icon={DashedLineCircleIcon} className={cn("size-3.5 shrink-0", tone)} aria-hidden="true" />
    case "completed":
      return <AppIcon icon={Tick02Icon} className={cn("size-3.5 shrink-0", tone)} aria-hidden="true" />
    case "failed":
      return <AppIcon icon={CancelCircleIcon} className={cn("size-3.5 shrink-0", tone)} aria-hidden="true" />
    case "cancelled":
      return <AppIcon icon={SquareIcon} className={cn("size-3 shrink-0", tone)} aria-hidden="true" />
  }
}

export interface SubagentHoverCardProps {
  readonly subagent: ResolvedSubagent
}

function SubagentHoverCard({ subagent }: SubagentHoverCardProps) {
  const active = isSubagentActive(subagent.status)
  const modelLabel = formatModelShortLabel(subagent.model)
  const preview = subagentDetailPreview({
    status: subagent.status,
    result: subagent.result,
    progress: subagent.progress,
  })

  return (
    <div className="flex min-w-56 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <YukiMonoFace
          name={subagent.title}
          hue={subagent.hue}
          status={subagent.status}
          size={22}
          bg="var(--cds-surface-popover)"
          showDot={false}
        />
        <span className="min-w-0 flex-1 truncate text-caption font-medium text-primary">
          {subagent.title}
        </span>
      </div>

      {modelLabel || subagent.thinkingLevel ? (
        <div className="flex items-center gap-1.5 text-caption text-primary/75">
          <AppIcon icon={CpuIcon} className="size-3 shrink-0 text-muted" aria-hidden="true" />
          <span className="min-w-0 truncate">
            {modelLabel || "Subagent"}
            {subagent.thinkingLevel ? ` · ${subagent.thinkingLevel}` : null}
          </span>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-4 text-caption">
        <span className={cn("inline-flex items-center gap-1.5 font-medium", subagentStatusTone(subagent.status))}>
          <HoverStatusIcon status={subagent.status} />
          <span>{subagentStatusLabel(subagent.status)}</span>
        </span>
        <SubagentElapsed
          startedAt={subagent.startedAt}
          endedAt={subagent.endedAt}
          active={active}
          className="text-muted tabular-nums"
        />
      </div>

      {preview ? (
        <div className="flex items-start gap-1.5 text-caption text-secondary">
          <AppIcon icon={ComputerTerminal01Icon} className="mt-0.5 size-3 shrink-0 text-muted" aria-hidden="true" />
          <span className="line-clamp-2 min-w-0 flex-1">{preview}</span>
        </div>
      ) : null}
    </div>
  )
}

export interface SubagentTimelineRowProps {
  readonly item: SubagentTurnItem
  readonly inGroupPanel?: boolean
  readonly fallbackIndex?: number
}

export function SubagentTimelineRow({
  item,
  inGroupPanel = false,
  fallbackIndex = 0,
}: SubagentTimelineRowProps) {
  const ctx = useContext(TimelineRowCtx)
  const subagent = resolveSubagent(item, ctx?.subagentsById, fallbackIndex)
  const active = isSubagentActive(subagent.status)
  const settled = !active
  const detail = subagentCardDetail(
    settled ? subagent.result || subagent.progress : subagent.progress || subagent.result,
  )
  const statusText = rowStatusLabel(subagent.status)
  const canOpen = Boolean(subagent.childThreadId && ctx?.onOpenThread)

  const handleClick = () => {
    if (!subagent.childThreadId || !ctx?.onOpenThread) return
    ctx.onOpenThread(subagent.childThreadId)
  }

  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        closeOnClick
        render={
          <button
            type="button"
            disabled={!canOpen}
            onClick={handleClick}
            aria-label={canOpen ? `Open subagent: ${subagent.title}` : subagent.title}
            className="group/subagent flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-[6px] px-2 py-1.5 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--cds-text-primary)_4%,transparent)] focus-visible:shadow-focus disabled:cursor-default disabled:hover:bg-transparent"
          />
        }
      >
        <YukiMonoFace
          name={subagent.title}
          hue={subagent.hue}
          status={subagent.status}
          size={22}
          bg={inGroupPanel ? "var(--yk-subagent-panel-bg)" : "var(--cds-page-bg)"}
          showDot
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-caption font-medium text-primary">
            {subagent.title}
          </span>
          <span
            className={cn(
              "truncate text-2xs",
              subagent.status === "failed" ? "text-danger" : "text-muted",
            )}
          >
            {detail ?? statusText}
          </span>
        </span>
        {detail ? (
          <span
            className={cn(
              "shrink-0 text-caption",
              subagent.status === "failed" ? "text-danger" : "text-muted",
            )}
          >
            {statusText}
          </span>
        ) : null}
        <SubagentElapsed
          startedAt={subagent.startedAt}
          endedAt={subagent.endedAt}
          active={active}
          className="shrink-0 text-caption text-muted tabular-nums"
        />
        {canOpen ? (
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted/60 transition-colors group-hover/subagent:text-primary" />
        ) : null}
      </TooltipTrigger>
      <TooltipContent variant="glass" side="top" className="max-w-80 px-3 py-2.5 text-left">
        <SubagentHoverCard subagent={subagent} />
      </TooltipContent>
    </Tooltip>
  )
}

export interface SubagentGroupCardProps {
  readonly row: EventRow
}

export function SubagentGroupCard({ row }: SubagentGroupCardProps) {
  const ctx = useContext(TimelineRowCtx)
  const subagentItems = useMemo(() => {
    const projected = row.subagents ?? (row.projectedItem ? [row.projectedItem] : [])
    const items: SubagentTurnItem[] = []
    for (const entry of projected) {
      if (entry?.item?.type === "subagent") items.push(entry.item)
    }
    return items
  }, [row.projectedItem, row.subagents])

  const members = useMemo(
    () =>
      subagentItems
        .map((item, idx) => ({
          item,
          resolved: resolveSubagent(item, ctx?.subagentsById, idx),
        }))
        .sort((a, b) => a.resolved.launchIndex - b.resolved.launchIndex),
    [ctx?.subagentsById, subagentItems],
  )

  const summary = useMemo(
    () => subagentGroupSummary(members.map((m) => ({ status: m.resolved.status }))),
    [members],
  )
  const statusSummary = useMemo(
    () => summarizeSubagentStatuses(members.map((m) => m.resolved.status)),
    [members],
  )
  const timing = useMemo(
    () =>
      subagentGroupTiming(
        members.map((m) => ({
          status: m.resolved.status,
          startedAt: m.resolved.startedAt,
          endedAt: m.resolved.endedAt,
        })),
      ),
    [members],
  )

  const openKey = `subagent-group:${row.id}:open`
  const closedKey = `subagent-group:${row.id}:closed`
  const [, setVersion] = useState(0)

  const expandedEntries = ctx?.workGroupViewState.expandedEntries
  const expanded = expandedEntries?.has(openKey)
    ? true
    : expandedEntries?.has(closedKey)
      ? false
      : summary.active

  const handleOpenChange = (nextOpen: boolean) => {
    if (expandedEntries) {
      if (nextOpen) {
        expandedEntries.add(openKey)
        expandedEntries.delete(closedKey)
      } else {
        expandedEntries.add(closedKey)
        expandedEntries.delete(openKey)
      }
    }
    setVersion((v) => v + 1)
  }

  if (members.length === 0) return null

  const visibleFaces = members.slice(0, 3)
  const overflowCount = Math.max(0, members.length - visibleFaces.length)

  return (
    <Collapsible open={expanded} onOpenChange={handleOpenChange} data-subagent-group="">
      <CollapsibleTrigger
        className={cn(
          "flex w-full min-w-0 items-center gap-2.5 py-2 pr-[13px] pl-0 text-left text-primary transition-opacity",
          !expanded && !summary.active && "opacity-60 hover:opacity-100",
        )}
      >
        <span className="flex shrink-0 items-center gap-[2px]">
          {visibleFaces.map(({ resolved }) => (
            <YukiMonoFace
              key={resolved.taskId}
              name={resolved.title}
              hue={resolved.hue}
              status={resolved.status}
              size={22}
              bg="var(--cds-page-bg)"
              showDot={false}
            />
          ))}
          {overflowCount > 0 ? (
            <span className="ps-0.5 text-2xs font-medium text-muted tabular-nums">
              +{overflowCount}
            </span>
          ) : null}
        </span>

        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-caption font-semibold text-primary">
            {summary.label}
          </span>
          <span
            className={cn(
              "truncate text-3xs",
              summary.active
                ? "text-[#3B82F6]"
                : summary.failed
                  ? "text-danger"
                  : "text-muted",
            )}
          >
            {statusSummary}
          </span>
        </span>

        <SubagentElapsed
          startedAt={timing.startedAt}
          endedAt={timing.endedAt}
          active={isActiveSubagentDisplayStatus(timing.status)}
          className="shrink-0 text-caption text-muted tabular-nums"
        />
        <ChevronDownIcon
          className={cn(
            "size-3.5 shrink-0 text-muted transition-transform duration-fast",
            expanded && "rotate-180",
          )}
        />
      </CollapsibleTrigger>

      <CollapsiblePanel>
        <div className="my-1 flex flex-col rounded-[8px] p-1 [--yk-subagent-panel-bg:color-mix(in_srgb,var(--cds-text-primary)_2%,var(--cds-page-bg))] bg-[var(--yk-subagent-panel-bg)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--cds-text-primary)_7%,transparent)]">
          {members.map(({ item, resolved }, idx) => (
            <SubagentTimelineRow
              key={resolved.taskId}
              item={item}
              inGroupPanel
              fallbackIndex={idx}
            />
          ))}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  )
}
