import { ArrowRight01Icon, ArrowShrink02Icon, SquareIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  createContext,
  Fragment,
  memo,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react"
import { LegendList, useSyncLayout, type LegendListRef } from "@legendapp/list/react"
import type { SubagentRecord } from "@kiko/protocol"
import { m, msg } from "@kiko/client/i18n"
import type { OrchestrationV2TurnItem, RunId } from "@kiko/client/contracts/index"
import { turnItemOmission } from "@kiko/client/tock/turnItems"
import type { ThreadPendingApproval } from "@kiko/client/state/threadRequests"
import {
  workEntryDisplayIndicatesToolFailure,
  workEntrySignalsSevereFailure,
  workLogEntryIsToolLike,
  type WorkLogEntry,
} from "@kiko/client/timeline/session-logic"
import {
  liveWorkEntryLabel,
  resolveWorkGroupScrollIndex,
  shouldFollowWorkGroupAppend,
  workEntryDisplayLabel,
  workEntryIsVisibleInGroup,
  workEntryReadOutput,
  type MessagesTimelineRow,
  type WorkGroupScrollAnchor,
} from "@kiko/client/timeline/MessagesTimeline.logic"
import { resolveWorkGroupScrollAnchor } from "@kiko/client/timeline/scrollAnchor"
import {
  buildToolCallExpandedBody,
  sliceThoughtPreviewSource,
  thoughtPreviewMarkdown,
  toolGroupSummaryIconName,
  workEntryIconName,
  workEntryRawCommand,
  workToneIcon,
} from "@kiko/client/timeline/TimelineWorkEntryRow.logic"
import type { WorkEntryIconName } from "@kiko/client/timeline/TimelineToolActivityIcon"
import { escapeAsterisksOutsideMath, type MarkdownExtensions } from "@kiko/client/timeline/markdown/wordsHast"
import { liveThoughtLine, toolGroupAction } from "@kiko/client/work-log/presentation"
import {
  isJsonToolText,
  toolCallLines,
  turnItemHasDetail,
  turnItemOutputText,
} from "@kiko/client/work-log/itemDetail"
import { presentToolText } from "@kiko/client/tock/toolText"
import { toolOutputImages } from "@kiko/client/shared/toolOutput"
import { claudeSkillInvocation, isJavaScriptReplTool } from "@kiko/client/shared/toolActivity"
import { formatDuration } from "@kiko/client/shared/orchestrationTimingCopy"
import { getVirtualizedScrollFadeClassName } from "~/components/ui/scroll-area"
import { highlightCode, SUGAR_HIGH } from "~/lib/code-highlight"
import { cn } from "~/lib/utils"
import { observeVisibleAnimation } from "~/lib/visibleAnimation"
import { expandToolOutput } from "~/state/app-store"
import { TimelinePendingApprovalRow } from "~/chat/cards/ApprovalDock"
import { useLiveReasoningText } from "~/state/app-store"
import { SubagentGroupCard, SubagentTimelineRow } from "./SubagentTimeline"
import {
  ActivityShimmerOverlay,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  failedToolIconClassName,
  TimelineRowTimestamp,
  ToolActivityIconView,
  toolIconAcceptsTint,
  WorkLogBlock,
  WorkLogButton,
  WorkLogDetails,
  WorkLogList,
  WorkLogRow,
  XIcon,
  type LineProps,
} from "./TimelineWorkLog"

/**
 * t3code's timeline rows (ported verbatim from apps/web/src/components/chat/timeline.tsx)
 * in React 19, preserving exact DOM structure, class strings, data attributes, and @kiko/client logic.
 */

export type TimelineRow = MessagesTimelineRow
type Row<K extends TimelineRow["kind"]> = Extract<TimelineRow, { kind: K }>

export interface TimelineMarkdownProps {
  readonly text: string
  readonly inline?: boolean
  readonly streaming?: boolean
  readonly streamingId?: string
  readonly lineBreaks?: boolean
  readonly className?: string
  readonly extensions?: MarkdownExtensions
}

/** What a row reads from the timeline around it: t3code's TimelineRowCtx and TimelineRowActivityCtx. */
export interface TimelineRowContextValue {
  readonly sessionId: string
  readonly workspaceRoot: string | undefined
  readonly isWorking: boolean
  readonly hasLiveWork: boolean
  /** A step chip is live: the Thinking chip beside it holds still, so one chip shimmers. */
  readonly hasLiveStep: boolean
  readonly activeTurnStartedAt: string | null
  readonly latestRunId: RunId | null
  readonly liveAnswerPreview: string | null
  readonly pendingApprovals: ReadonlyMap<string, ThreadPendingApproval>
  readonly subagentsById?: ReadonlyMap<string, SubagentRecord>
  readonly onOpenThread?: (threadId: string) => void
  readonly workGroupViewState: WorkGroupViewState
  readonly onToggleWorkGroup: (groupId: string, rowId: string) => void
  readonly onToggleTurnFold: (runId: RunId) => void
  readonly onToggleAttemptFold?: (attemptId: string) => void
  readonly onToggleWorkEntry: (entryId: string, collapsed: boolean) => void
  readonly Markdown: (props: TimelineMarkdownProps) => ReactNode
  readonly renderMessage: (row: Row<"message">) => ReactNode
  readonly renderAssistantMeta: (row: Row<"assistant-meta">) => ReactNode
  readonly renderProposedPlan?: (row: Row<"proposed-plan">) => ReactNode
  readonly renderHtmlRender?: (row: Row<"html-render">) => ReactNode
  readonly renderSentMessage?: (row: Row<"sent-message">) => ReactNode
  readonly renderSecretRequest?: (
    item: Extract<OrchestrationV2TurnItem, { type: "secret_request" }>,
  ) => ReactNode
  readonly renderOAuthRequest?: (
    item: Extract<OrchestrationV2TurnItem, { type: "oauth_request" }>,
  ) => ReactNode
}

export interface WorkGroupViewState {
  readonly scrollPositions: Map<string, WorkGroupScrollAnchor>
  readonly expandedEntries: Set<string>
}

export const newWorkGroupViewState = (): WorkGroupViewState => ({ scrollPositions: new Map(), expandedEntries: new Set() })

export const TimelineRowCtx = createContext<TimelineRowContextValue | null>(null)

function useRowCtx(): TimelineRowContextValue {
  const ctx = useContext(TimelineRowCtx)
  if (!ctx) throw new Error("TimelineRowContent must be rendered inside TimelineRowCtx")
  return ctx
}

// ---- MessagesTimeline.tsx ----

const EVENT_CARDS = new Set(["secret_request", "oauth_request", "run_interrupt_result", "subagent"])

export const TimelineRowContent = memo(function TimelineRowContent({
  row,
}: {
  readonly row: TimelineRow
}) {
  const ctx = useRowCtx()

  const isWorkLogRow =
    row.kind === "work" ||
    row.kind === "work-live" ||
    row.kind === "work-toggle" ||
    row.kind === "thinking"

  const isExpandedToolGroupHeader =
    (row.kind === "work-toggle" || row.kind === "work-live" || row.kind === "thinking") &&
    row.expanded === true

  let padding: string | undefined
  if (!isWorkLogRow) {
    if (row.kind === "turn-fold" || row.kind === "working") {
      padding = "pb-1.5"
    } else if (row.kind === "message" && row.message.role === "assistant") {
      padding = row.groupedWithNext ? "pb-1" : "pb-4"
    } else if (row.kind === "message" && row.groupedWithNext) {
      padding = "pb-0.5"
    } else if (row.kind === "message") {
      padding = "pb-xl"
    } else if (row.kind === "event") {
      padding = EVENT_CARDS.has(row.projectedItem?.item.type ?? "") ? "pb-2" : undefined
    } else if (
      row.kind === "attempt-fold" ||
      row.kind === "viewed-images" ||
      row.kind === "html-render" ||
      row.kind === "sent-message"
    ) {
      padding = "pb-2"
    } else {
      padding = "pb-4"
    }
  }

  return (
    <div
      className={cn(
        "min-w-0 max-w-full",
        padding,
        (row.kind === "message" && row.message.role === "assistant") ||
          row.kind === "assistant-meta"
          ? "group/assistant"
          : null,
      )}
      data-timeline-row-id={row.id}
      data-timeline-row-kind={row.kind}
      data-message-id={
        row.kind === "message" || row.kind === "assistant-meta" ? row.message.id : undefined
      }
      data-message-role={row.kind === "message" ? row.message.role : undefined}
    >
      {isWorkLogRow && (
        <WorkLogBlock
          continues={row.continuesWorkLog}
          layout={
            row.kind === "work" && row.isExpandedToolGroup
              ? "group-content"
              : isExpandedToolGroupHeader
                ? "group-header"
                : "standalone"
          }
        >
          {row.kind === "work" && (
            <WorkGroupSection
              anchorKey={row.id}
              groupedEntries={row.groupedEntries}
              isExpandedToolGroup={row.isExpandedToolGroup}
              displayLabel={row.displayLabel}
            />
          )}
          {row.kind === "work-live" && <LiveWorkEntryTimelineRow row={row} />}
          {row.kind === "work-toggle" && <WorkGroupToggleTimelineRow row={row} />}
          {row.kind === "thinking" && <ThinkingTimelineRow row={row} />}
        </WorkLogBlock>
      )}
      {row.kind === "turn-fold" && <TurnFoldTimelineRow key={row.id} row={row} />}
      {row.kind === "attempt-fold" && <AttemptFoldTimelineRow row={row} />}
      {row.kind === "context-compaction" && <ContextCompactionTimelineRow row={row} />}
      {row.kind === "message" && ctx.renderMessage(row)}
      {row.kind === "working" && <WorkingTimelineRow row={row} />}
      {row.kind === "event" && <V2EventTimelineRow row={row} />}
      {row.kind === "assistant-meta" && ctx.renderAssistantMeta(row)}
      {row.kind === "proposed-plan" && ctx.renderProposedPlan?.(row)}
      {row.kind === "html-render" && ctx.renderHtmlRender?.(row)}
      {row.kind === "sent-message" && ctx.renderSentMessage?.(row)}
    </div>
  )
})

function ContextCompactionTimelineRow({
  row,
}: {
  readonly row: Row<"context-compaction">
}) {
  const label =
    row.title && row.compacted
      ? row.tokenCounts
        ? `${row.title} ${row.tokenCounts.before} → ${row.tokenCounts.after} tokens`
        : row.title
      : row.label
  const content = (
    <span className="flex min-w-0 items-center gap-1.5">
      {row.failed ? (
        <CircleAlertIcon className="size-3 shrink-0" />
      ) : (
        <AppIcon icon={ArrowShrink02Icon} aria-hidden="true" className="size-3 shrink-0" />
      )}
      {row.tokenCounts ? (
        <>
          <span>{row.title ?? m(msg("Context compacted"))}</span>
          <span>{row.tokenCounts.before}</span>
          <AppIcon icon={ArrowRight01Icon} aria-hidden="true" className="size-3 shrink-0" />
          <span>{row.tokenCounts.after} tokens</span>
        </>
      ) : row.failure ? (
        <span className="shrink-0 whitespace-nowrap">{label}</span>
      ) : (
        label
      )}
      {row.failure ? <span className="min-w-0 opacity-80">· {row.failure}</span> : null}
    </span>
  )
  return (
    <div
      role="separator"
      aria-label={row.failure ? `${label}: ${row.failure}` : label}
      className={cn(
        "mx-auto flex w-full max-w-[var(--chat-content-max-width)] items-center gap-3 py-1 text-2xs",
        row.failed ? "text-danger" : "text-secondary",
      )}
    >
      <span className={cn("h-px flex-1", row.failed ? "bg-danger/30" : "bg-hairline")} />
      <span
        ref={row.active ? observeVisibleAnimation : undefined}
        className="relative min-w-0 overflow-hidden"
      >
        {content}
        {row.active ? <ActivityShimmerOverlay>{content}</ActivityShimmerOverlay> : null}
      </span>
      <span className={cn("h-px flex-1", row.failed ? "bg-danger/30" : "bg-hairline")} />
    </div>
  )
}

function TurnFoldTimelineRow({ row }: { readonly row: Row<"turn-fold"> }) {
  const ctx = useRowCtx()

  return (
    <div className="group/timeline-row border-b border-hairline pb-2 pe-0.5 pt-1">
      <div className="relative flex min-w-0 items-center gap-1">
        <button
          type="button"
          aria-expanded={row.expanded}
          data-scroll-anchor-ignore=""
          onClick={() => ctx.onToggleTurnFold(row.runId)}
          className="flex min-w-0 max-w-full cursor-pointer select-none items-center gap-1 rounded-md px-1 text-body leading-relaxed text-secondary tabular-nums transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fill-accent"
        >
          <span className="min-w-0 truncate">{row.label}</span>
          {row.expanded ? (
            <ChevronDownIcon className="size-3.5 shrink-0" />
          ) : (
            <ChevronRightIcon className="size-3.5 shrink-0" />
          )}
        </button>
        <TimelineRowTimestamp createdAt={row.createdAt} className="ms-auto shrink-0" />
      </div>
    </div>
  )
}

function AttemptFoldTimelineRow({ row }: { readonly row: Row<"attempt-fold"> }) {
  const ctx = useRowCtx()
  return (
    <div>
      <button
        type="button"
        aria-expanded={row.expanded}
        data-scroll-anchor-ignore=""
        data-superseded-attempt-id={row.attemptId}
        onClick={() => ctx.onToggleAttemptFold?.(row.attemptId)}
        className="flex w-full cursor-pointer select-none items-center gap-2 rounded-md border border-hairline bg-neutral px-2.5 py-2 text-left transition-colors hover:bg-fill-ghost-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fill-accent"
      >
        {row.expanded ? (
          <ChevronDownIcon className="size-3.5 shrink-0 text-secondary" />
        ) : (
          <ChevronRightIcon className="size-3.5 shrink-0 text-secondary" />
        )}
        <span className="min-w-0 truncate text-caption font-medium text-primary">{row.label}</span>
        <span className="shrink-0 text-2xs text-secondary">Cut off by a steer</span>
      </button>
    </div>
  )
}

// ---- TimelineV2EventRow.tsx / V2LifecycleRow.tsx / TimelineSystemDivider.tsx ----

function V2EventTimelineRow({ row }: { readonly row: Row<"event"> }) {
  const ctx = useRowCtx()
  const item = row.projectedItem?.item
  if (!item) return null
  if (item.type === "secret_request") {
    return <>{ctx.renderSecretRequest?.(item) ?? null}</>
  }
  if (item.type === "oauth_request") {
    return <>{ctx.renderOAuthRequest?.(item) ?? null}</>
  }
  if (item.type === "subagent") {
    if ((row.subagents?.length ?? 1) > 1) {
      return <SubagentGroupCard row={row} />
    }
    return <SubagentTimelineRow item={item} />
  }
  if (item.type === "run_interrupt_result") {
    return (
      <TimelineSystemDivider
        label={m(msg("Run interrupted"))}
        detail={item.message}
        icon={<AppIcon icon={SquareIcon} className="size-3 shrink-0 self-center" aria-hidden="true" />}
        wrapDetail
      />
    )
  }
  return null
}

function TimelineSystemDivider({
  label,
  detail,
  tone,
  icon,
  wrapDetail,
}: {
  readonly label: string
  readonly detail?: string | null
  readonly tone?: "neutral" | "danger"
  readonly icon?: ReactNode
  readonly wrapDetail?: boolean
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-2 py-2 text-2xs text-secondary",
        tone === "danger" && "text-danger",
      )}
    >
      <span aria-hidden="true" className="h-px flex-1 bg-line" />
      <span
        className={cn(
          "min-w-0 rounded-full px-2 py-1",
          wrapDetail ? "text-center" : "flex flex-wrap items-center justify-center gap-1.5",
        )}
      >
        <span
          className={cn(
            "inline-flex items-baseline gap-1.5 align-baseline font-medium",
            wrapDetail && "shrink-0 whitespace-nowrap",
          )}
        >
          {icon}
          {label}
        </span>
        {detail && (
          <span
            title={wrapDetail ? undefined : detail}
            className={cn(
              "min-w-0 opacity-70",
              wrapDetail ? "ml-1.5 wrap-anywhere whitespace-pre-wrap" : "inline-flex max-w-80 items-center truncate",
            )}
          >
            {"·\u00a0"}
            {detail}
          </span>
        )}
      </span>
      <span aria-hidden="true" className="h-px flex-1 bg-line" />
    </div>
  )
}

// ---- TimelineWorkGroupRows.tsx ----

function WorkGroupSection({
  anchorKey,
  groupedEntries,
  isExpandedToolGroup,
  displayLabel,
}: {
  readonly anchorKey: string
  readonly groupedEntries: WorkLogEntry[]
  readonly isExpandedToolGroup: boolean
  readonly displayLabel?: string | undefined
}) {
  const ctx = useRowCtx()
  const nonEmptyEntries = useMemo(
    () =>
      groupedEntries.filter(
        (entry) => entry.itemType !== "reasoning" || workEntryIsVisibleInGroup(entry),
      ),
    [groupedEntries],
  )
  if (nonEmptyEntries.length === 0) return null

  if (isExpandedToolGroup && nonEmptyEntries.every((entry) => entry.itemType === "reasoning")) {
    return <ReasoningTraceContent entries={nonEmptyEntries} />
  }
  if (isExpandedToolGroup) {
    return (
      <ExpandedWorkGroupEntries
        key={`${ctx.sessionId}:${anchorKey}`}
        anchorKey={anchorKey}
        entries={nonEmptyEntries}
      />
    )
  }
  return (
    <section aria-label={m(msg("Activity"))}>
      {nonEmptyEntries.map((workEntry) => (
        <WorkEntryLogRow key={workEntry.id} workEntry={workEntry} displayLabel={displayLabel} />
      ))}
    </section>
  )
}

/** t3code's compactWorkEntryHeight & workGroupOverflowAllowance: one collapsed row + 2-row grace allowance. */
const COMPACT_WORK_ENTRY_HEIGHT = 24
const WORK_GROUP_OVERFLOW_ALLOWANCE = 2 * COMPACT_WORK_ENTRY_HEIGHT
const workEntryKey = (entry: WorkLogEntry) => entry.id

function ExpandedWorkGroupEntries({
  anchorKey,
  entries,
}: {
  readonly anchorKey: string
  readonly entries: WorkLogEntry[]
}) {
  const ctx = useRowCtx()
  const viewState = ctx.workGroupViewState
  const [initialScrollIndex] = useState(() =>
    resolveWorkGroupScrollIndex(entries, viewState.scrollPositions.get(anchorKey)),
  )
  const [restoringPosition, setRestoringPosition] = useState(initialScrollIndex !== undefined)
  const listRef = useRef<LegendListRef>(null)
  const [expandedContentHeight, setExpandedContentHeight] = useState(0)
  const [fitsWithAllowance, setFitsWithAllowance] = useState(true)
  const [fades, setFades] = useState({ top: false, bottom: false, viewportHeight: 0 })
  const [appendState, setAppendState] = useState({ entries, follow: false })

  if (appendState.entries !== entries) {
    setAppendState({
      entries,
      follow:
        fades.viewportHeight > 0 &&
        shouldFollowWorkGroupAppend(appendState.entries, entries, fades.bottom ? Infinity : 0),
    })
  }

  const updateScrollFades = useCallback(() => {
    const element = listRef.current?.getScrollableNode()
    if (!element) return
    const distanceFromEnd = element.scrollHeight - element.clientHeight - element.scrollTop
    const viewportHeight = element.clientHeight
    const top = element.scrollTop > 1
    const bottom = distanceFromEnd > 1
    setFades((previous) =>
      previous.top === top &&
      previous.bottom === bottom &&
      previous.viewportHeight === viewportHeight
        ? previous
        : { top, bottom, viewportHeight },
    )
  }, [])

  const handleScroll = useCallback(() => {
    const state = listRef.current?.getState()
    const position =
      state &&
      resolveWorkGroupScrollAnchor({
        data: state.data as ReadonlyArray<WorkLogEntry>,
        scroll: state.scroll,
        positionAtIndex: state.positionAtIndex,
      })
    if (position) {
      viewState.scrollPositions.set(anchorKey, {
        entryId: position.rowId,
        offset: position.offsetWithinRow,
      })
    }
    updateScrollFades()
  }, [anchorKey, updateScrollFades, viewState.scrollPositions])

  const handleLoad = useCallback(() => {
    const list = listRef.current
    const element = list?.getScrollableNode()
    if (initialScrollIndex && list && element) {
      const offset = Math.max(
        0,
        Math.min(list.getState().scroll, element.scrollHeight - element.clientHeight),
      )
      if (Math.abs(element.scrollTop - offset) > 1) {
        void list.scrollToOffset({ offset, animated: false })
      }
    }
    setRestoringPosition(false)
  }, [initialScrollIndex])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- observes the scroll node layout to track overflow
  useLayoutEffect(() => {
    const element = listRef.current?.getScrollableNode()
    if (!element) return
    const updateLayout = () => {
      const overflow = element.scrollHeight - element.clientHeight
      // Fractional zoom can round scrollHeight 1px above clientHeight on content that fits;
      // without this slack the allowance toggles on every layout pass.
      setFitsWithAllowance(
        (previous) => overflow <= (previous ? 1 : WORK_GROUP_OVERFLOW_ALLOWANCE - 1),
      )
      updateScrollFades()
    }
    updateLayout()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(updateLayout)
    observer.observe(element)
    const content = element.firstElementChild
    if (content) observer.observe(content)
    return () => observer.disconnect()
  }, [updateScrollFades])

  const updateExpandedContentHeight = useCallback(() => {
    const state = listRef.current?.getState()
    let height = 0
    for (const entryId of viewState.expandedEntries) {
      if (state?.indexByKey(entryId) === undefined) continue
      height += Math.max(
        0,
        (state.sizes.get(entryId) ?? COMPACT_WORK_ENTRY_HEIGHT) - COMPACT_WORK_ENTRY_HEIGHT,
      )
    }
    setExpandedContentHeight(height)
  }, [viewState.expandedEntries])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- measures the expanded content height in the DOM after layout
  useLayoutEffect(updateExpandedContentHeight, [entries, updateExpandedContentHeight])

  const renderEntry = useCallback(
    ({ item }: { readonly item: WorkLogEntry }) => <WorkEntryLogRow key={item.id} workEntry={item} />,
    [],
  )

  return (
    <WorkLogList>
      <LegendList
        ref={listRef}
        data={entries}
        keyExtractor={workEntryKey}
        renderItem={renderEntry}
        estimatedItemSize={COMPACT_WORK_ENTRY_HEIGHT}
        drawDistance={240}
        recycleItems
        {...(initialScrollIndex ? { initialScrollIndex } : {})}
        maintainScrollAtEnd={
          appendState.follow ? { animated: false, on: { dataChange: true } } : false
        }
        maintainScrollAtEndThreshold={1 / Math.max(1, fades.viewportHeight)}
        {...(restoringPosition && initialScrollIndex
          ? { alwaysRender: { indices: [initialScrollIndex.index] } }
          : {})}
        maintainVisibleContentPosition
        onLoad={handleLoad}
        onScroll={handleScroll}
        onLayout={updateScrollFades}
        onItemSizeChanged={updateExpandedContentHeight}
        tabIndex={0}
        role="region"
        aria-label={m(msg("Tool calls"))}
        data-tool-group-scroll=""
        data-scrollable=""
        style={{
          maxHeight: `calc(min(18rem, 50dvh) + ${
            expandedContentHeight + (fitsWithAllowance ? WORK_GROUP_OVERFLOW_ALLOWANCE : 0)
          }px)`,
        }}
        className={cn(
          "scrollbar-gutter-stable scroll-py-6 overflow-x-hidden rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fill-accent",
          getVirtualizedScrollFadeClassName(fades),
        )}
      />
    </WorkLogList>
  )
}

/**
 * Shared 1-second DOM-only clock (port of t3code:apps/web/src/lib/tickTextContent.ts).
 * Running timers update through the DOM node's textContent so a ticking label never re-renders
 * the timeline around it.
 */
let tickerTimer: ReturnType<typeof setInterval> | undefined
const tickerListeners = new Set<() => void>()

function subscribeSecondTick(listener: () => void): () => void {
  if (tickerListeners.size === 0) {
    tickerTimer = setInterval(() => {
      for (const l of tickerListeners) l()
    }, 1000)
  }
  tickerListeners.add(listener)
  return () => {
    tickerListeners.delete(listener)
    if (tickerListeners.size === 0 && tickerTimer !== undefined) {
      clearInterval(tickerTimer)
      tickerTimer = undefined
    }
  }
}

function formatWorkingTimerNow(createdAt: string): string {
  const startedAtMs = Date.parse(createdAt)
  if (!Number.isFinite(startedAtMs)) return "0s"
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000))
  return elapsedSeconds < 60
    ? `${elapsedSeconds}s`
    : formatDuration(elapsedSeconds * 1_000, m)
}

function WorkingTimer({ createdAt }: { readonly createdAt: string }) {
  const ref = useCallback(
    (node: HTMLSpanElement | null) => {
      if (!node) return
      const write = () => {
        const text = formatWorkingTimerNow(createdAt)
        if (node.textContent !== text) node.textContent = text
      }
      write()
      return subscribeSecondTick(write)
    },
    [createdAt],
  )
  return <span ref={ref} className="tabular-nums" />
}

function CompactingLabel({ createdAt }: { readonly createdAt: string | null }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <AppIcon icon={ArrowShrink02Icon} aria-hidden="true" className="size-3" />
      {createdAt ? (
        <span>
          Compacting for <WorkingTimer createdAt={createdAt} />
        </span>
      ) : (
        m(msg("Compacting…"))
      )}
    </span>
  )
}

function WorkingTimelineRow({ row }: { readonly row: Row<"working"> }) {
  const compacting = row.compacting === true
  const label = compacting ? (
    <CompactingLabel createdAt={row.createdAt} />
  ) : row.createdAt ? (
    <>
      Working for <WorkingTimer createdAt={row.createdAt} />
    </>
  ) : (
    m(msg("Working..."))
  )
  return (
    <div className="border-b border-hairline pb-2 pt-1">
      <div className="flex h-6 min-w-0 items-baseline gap-2 px-1 text-body leading-relaxed text-secondary tabular-nums">
        <span
          ref={compacting ? observeVisibleAnimation : undefined}
          className="relative shrink-0 overflow-hidden whitespace-nowrap"
        >
          {label}
          {compacting ? <ActivityShimmerOverlay>{label}</ActivityShimmerOverlay> : null}
        </span>
      </div>
    </div>
  )
}

function LiveActivityRow({
  label,
  iconName,
  toolIcon,
  failed = false,
  active = false,
  shimmer = false,
}: {
  readonly label: ReactNode
  readonly iconName?: WorkEntryIconName
  readonly toolIcon?: WorkLogEntry["toolIcon"]
  readonly failed?: boolean
  readonly active?: boolean
  readonly shimmer?: boolean
}) {
  const animated = active && !failed
  const showShimmer = animated && shimmer
  const ref = useCallback(
    (node: HTMLDivElement | null) => {
      if (!animated || !node) return
      return observeVisibleAnimation(node)
    },
    [animated],
  )
  return (
    <div
      ref={ref}
      className="relative min-h-6 w-fit max-w-full min-w-0 overflow-hidden rounded-md text-body leading-relaxed"
    >
      <LiveActivityContent
        label={label}
        iconName={iconName}
        toolIcon={toolIcon}
        failed={failed}
        announceFailure={failed}
        active={animated && !shimmer}
      />
      {showShimmer ? (
        <ActivityShimmerOverlay>
          <LiveActivityContent label={label} iconName={iconName} toolIcon={toolIcon} highlighted />
        </ActivityShimmerOverlay>
      ) : null}
    </div>
  )
}

function LiveActivityContent({
  label,
  iconName,
  toolIcon,
  failed = false,
  announceFailure = false,
  active = false,
  highlighted = false,
}: {
  readonly label: ReactNode
  readonly iconName: WorkEntryIconName | undefined
  readonly toolIcon?: WorkLogEntry["toolIcon"]
  readonly failed?: boolean
  readonly announceFailure?: boolean
  readonly active?: boolean
  readonly highlighted?: boolean
}) {
  const showTrailingFailureMark =
    failed && iconName !== undefined && !toolIconAcceptsTint(toolIcon)

  return (
    <WorkLogRow
      icon={
        iconName ? (
          <span
            className={cn(
              "flex size-4 items-center justify-center",
              failed
                ? failedToolIconClassName
                : highlighted
                  ? "text-primary"
                  : "text-secondary",
            )}
            role={announceFailure ? "img" : undefined}
            aria-label={announceFailure ? m(msg("Tool call failed")) : undefined}
          >
            <ToolActivityIconView
              icon={toolIcon}
              fallbackName={iconName}
              className="block size-4 shrink-0 stroke-2"
              muted={!highlighted}
            />
          </span>
        ) : null
      }
      label={
        <span
          className={cn(
            "block truncate",
            highlighted && "text-primary",
            active && "live-tool-shine",
          )}
        >
          {label}
        </span>
      }
      trailing={
        showTrailingFailureMark ? (
          <XIcon className={cn("size-3 shrink-0", failedToolIconClassName)} />
        ) : null
      }
    />
  )
}

function ThinkingTimelineRow({ row }: { readonly row: Row<"thinking"> }) {
  const ctx = useRowCtx()
  const live = ctx.pendingApprovals.size === 0
  const activity = (
    <LiveActivityRow
      label={row.label ?? ctx.liveAnswerPreview ?? m(msg("Thinking"))}
      iconName="brain"
      active={live}
      shimmer={live}
    />
  )
  const { groupId } = row
  if (groupId === undefined) return activity
  return (
    <button
      type="button"
      className="group/live-work flex min-h-6 w-full max-w-full cursor-pointer items-center rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fill-accent"
      aria-expanded={row.expanded === true}
      onClick={() => ctx.onToggleWorkGroup(groupId, row.id)}
    >
      {activity}
    </button>
  )
}

function LiveWorkEntryTimelineRow({ row }: { readonly row: Row<"work-live"> }) {
  const ctx = useRowCtx()
  const liveItem = row.entry.projectedItem?.item
  const pendingApproval =
    liveItem?.type === "approval_request"
      ? ctx.pendingApprovals.get(liveItem.requestId)
      : undefined
  const liveThoughtText = useLiveReasoningText(
    ctx.sessionId,
    row.thought?.id,
    !pendingApproval &&
      Boolean(row.thought && row.thought.toolLifecycleStatus === "inProgress" && !row.expanded),
  )
  const liveEntryReasoningText = useLiveReasoningText(
    ctx.sessionId,
    row.entry.id,
    !pendingApproval &&
      row.entry.itemType === "reasoning" &&
      row.entry.toolLifecycleStatus === "inProgress",
  )
  if (pendingApproval) {
    return <TimelinePendingApprovalRow approval={pendingApproval} sessionId={ctx.sessionId} />
  }
  const resolvedEntry =
    liveEntryReasoningText !== null && liveEntryReasoningText !== row.entry.detail
      ? { ...row.entry, detail: liveEntryReasoningText }
      : row.entry
  const label = liveWorkEntryLabel(resolvedEntry, ctx.workspaceRoot, row.active, m)
  const failed = workEntryDisplayIndicatesToolFailure(resolvedEntry)
  const thoughtDetail = liveThoughtText ?? row.thought?.detail ?? ""
  const thoughtLine =
    row.thought && !row.expanded
      ? liveThoughtLine(sliceThoughtPreviewSource(thoughtDetail))
      : ""
  const thoughtIsStatus = thoughtLine !== "" && row.entry === row.thought

  return (
    <button
      type="button"
      className={cn(
        "group/live-work flex w-full max-w-full cursor-pointer rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fill-accent",
        thoughtLine ? "flex-col items-start" : "min-h-6 items-center",
      )}
      aria-label={
        failed
          ? m(msg("{label}, tool call failed", {
              label: `${thoughtLine ? `${thoughtLine} ` : ""}${label}`,
            }))
          : undefined
      }
      aria-expanded={row.expanded}
      onClick={() => ctx.onToggleWorkGroup(row.groupId, row.id)}
    >
      {thoughtLine ? (
        <WorkLogRow
          icon={
            <span className="flex size-4 items-center justify-center text-secondary">
              <ToolActivityIconView
                icon={undefined}
                fallbackName="brain"
                className="block size-4 shrink-0 stroke-2"
                muted
              />
            </span>
          }
          label={
            <span className="line-clamp-4">
              {ctx.Markdown({
                inline: true,
                text: escapeAsterisksOutsideMath(thoughtLine),
                extensions: thoughtPreviewMarkdown(m(msg("Thought"))),
              })}
            </span>
          }
          wrapLabel
        />
      ) : null}
      <LiveActivityRow
        label={
          thoughtIsStatus ? (
            row.active ? (
              m(msg("Thinking"))
            ) : (
              m(msg("Thought"))
            )
          ) : resolvedEntry.itemType === "reasoning" ? (
            ctx.Markdown({
              inline: true,
              text: sliceThoughtPreviewSource(resolvedEntry.detail ?? label),
              extensions: thoughtPreviewMarkdown(
                row.active ? m(msg("Thinking")) : m(msg("Thought")),
              ),
            })
          ) : (
            label
          )
        }
        iconName={workEntryIconName(resolvedEntry)}
        toolIcon={resolvedEntry.toolIcon ?? resolvedEntry.toolSource?.icon}
        failed={failed}
        active={row.active}
      />
    </button>
  )
}

function WorkGroupToggleTimelineRow({ row }: { readonly row: Row<"work-toggle"> }) {
  const ctx = useRowCtx()
  return (
    <WorkLogButton
      aria-label={
        row.hasFailure ? m(msg("{label}, tool call failed", { label: row.summary })) : row.summary
      }
      aria-expanded={row.expanded}
      onClick={() => ctx.onToggleWorkGroup(row.groupId, row.id)}
      icon={
        <ToolActivityIconView
          icon={row.toolIcon}
          fallbackName={row.toolSurface ?? toolGroupSummaryIconName(row.summaryKind)}
          className="size-4 shrink-0 stroke-2 text-secondary"
          muted
        />
      }
      label={<span className="block truncate">{row.summary}</span>}
      trailing={<TimelineRowTimestamp createdAt={row.createdAt} />}
    />
  )
}

// ---- TimelineWorkEntryRow.tsx ----

const toolCallExpandedBodyClassName =
  "cursor-text whitespace-pre-wrap break-words font-mono text-secondary text-(length:--font-size-code,var(--text-2xs)) select-text"

function ReasoningEntryMarkdown({
  entry,
  streaming,
}: {
  readonly entry: WorkLogEntry
  readonly streaming: boolean
}) {
  const ctx = useRowCtx()
  const liveText = useLiveReasoningText(ctx.sessionId, entry.id, streaming)
  return (
    <>
      {ctx.Markdown({
        className: "text-primary",
        text: liveText ?? entry.detail ?? "",
        streaming,
        streamingId: entry.id,
        lineBreaks: true,
      })}
    </>
  )
}

function ReasoningTraceContent({ entries }: { readonly entries: ReadonlyArray<WorkLogEntry> }) {
  const ctx = useRowCtx()
  const isStreaming = (entry: WorkLogEntry) =>
    ctx.isWorking && entry.runId === ctx.latestRunId && entry.toolLifecycleStatus === "inProgress"

  return (
    <WorkLogDetails followLive={entries.some(isStreaming)}>
      {entries.map((entry) => (
        <Fragment key={entry.id}>
          <ReasoningEntryMarkdown entry={entry} streaming={isStreaming(entry)} />
        </Fragment>
      ))}
    </WorkLogDetails>
  )
}

function WorkEntryLogRow({
  workEntry,
  displayLabel,
}: {
  readonly workEntry: WorkLogEntry
  readonly displayLabel?: string | undefined
}) {
  const ctx = useRowCtx()
  const [expanded, setExpanded] = useState(() =>
    ctx.workGroupViewState.expandedEntries.has(workEntry.id),
  )
  const syncLayout = useSyncLayout()

  const toggleExpanded = useCallback(() => {
    const next = !expanded
    ctx.onToggleWorkEntry(workEntry.id, !next)
    if (next) ctx.workGroupViewState.expandedEntries.add(workEntry.id)
    else ctx.workGroupViewState.expandedEntries.delete(workEntry.id)
    setExpanded(next)
    syncLayout()
  }, [ctx, expanded, syncLayout, workEntry.id])

  const projectedItem = workEntry.projectedItem?.item
  if (projectedItem?.type === "approval_request") {
    const pendingApproval = ctx.pendingApprovals.get(projectedItem.requestId)
    if (pendingApproval) {
      return <TimelinePendingApprovalRow approval={pendingApproval} sessionId={ctx.sessionId} />
    }
  }
  const failureItem =
    projectedItem?.type === "error" && projectedItem.status === "failed"
      ? projectedItem
      : undefined

  if (failureItem) {
    const warning = failureItem.failure.class === "usage_limit"
    return (
      <WorkLogRow
        entryId={workEntry.id}
        itemType="error"
        visibility={workEntry.projectedItem?.visibility}
        wrapLabel
        icon={<CircleAlertIcon className={cn("size-4", warning ? "text-warning" : "text-danger")} />}
        label={
          <span className={cn("text-body font-medium", warning ? "text-warning" : "text-danger")}>
            {warning ? m(msg("Usage limit reached.")) : workEntry.label}
          </span>
        }
        trailing={<TimelineRowTimestamp createdAt={workEntry.createdAt} alwaysVisible />}
      >
        {!warning && (
          <p className="ms-7 whitespace-pre-wrap break-words py-1 text-body text-primary">
            {failureItem.failure.message}
          </p>
        )}
      </WorkLogRow>
    )
  }

  return (
    <WorkEntryDetailRow
      workEntry={workEntry}
      displayLabel={displayLabel}
      expanded={expanded}
      toggle={toggleExpanded}
    />
  )
}

export function WorkEntryDetailRow({
  workEntry,
  displayLabel,
  expanded,
  toggle,
}: {
  readonly workEntry: WorkLogEntry
  readonly displayLabel?: string | undefined
  readonly expanded: boolean
  readonly toggle: () => void
}) {
  const ctx = useRowCtx()
  const iconConfig = workToneIcon(workEntry.tone)
  const showWarningIndicator = workEntry.sourceActivityKind === "runtime.warning"
  const showFailedIndicator = !showWarningIndicator && workEntryDisplayIndicatesToolFailure(workEntry)
  const showDestructiveRowStyle =
    !showWarningIndicator &&
    showFailedIndicator &&
    (workEntrySignalsSevereFailure(workEntry) || !workLogEntryIsToolLike(workEntry))
  const entryIconName: WorkEntryIconName =
    showWarningIndicator || showDestructiveRowStyle ? "circle-alert" : workEntryIconName(workEntry)
  const entryToolIcon =
    showWarningIndicator || showDestructiveRowStyle
      ? undefined
      : (workEntry.toolIcon ?? workEntry.toolSource?.icon)
  const isReasoning = workEntry.itemType === "reasoning"
  const liveReasoningDetail = useLiveReasoningText(
    ctx.sessionId,
    workEntry.id,
    isReasoning && workEntry.toolLifecycleStatus === "inProgress",
  )
  const effectiveEntry =
    liveReasoningDetail !== null && liveReasoningDetail !== workEntry.detail
      ? { ...workEntry, detail: liveReasoningDetail }
      : workEntry
  const previewText =
    isReasoning && expanded
      ? effectiveEntry.toolLifecycleStatus === "inProgress"
        ? m(msg("Thinking"))
        : m(msg("Thought"))
      : (displayLabel ?? workEntryDisplayLabel(effectiveEntry, ctx.workspaceRoot, m))
  const payload = workEntry.structuredPayload
  const skill =
    payload?.type === "dynamic_tool" ? claudeSkillInvocation(payload.toolName, payload.input) : undefined
  const plainOutput =
    toolGroupAction(workEntry) === "read"
      ? workEntryReadOutput(workEntry, ctx.workspaceRoot)
      : skill
        ? (skill.args ?? null)
        : undefined
  const canExpand =
    previewText.trim().length > 0 ||
    (workEntry.itemType === "dynamic_tool" && workEntry.toolData !== undefined) ||
    Boolean(
      workEntryRawCommand(workEntry) ||
        workEntry.command?.trim() ||
        workEntry.detail?.trim() ||
        workEntry.changedFiles?.length,
    )
  const expandedBody =
    expanded && !isReasoning
      ? plainOutput !== undefined
        ? plainOutput && presentToolText(plainOutput)
        : buildToolCallExpandedBody(workEntry, ctx.workspaceRoot, previewText, null, m)
      : null
  const projected = workEntry.projectedItem
  const canExpandProjectedItem =
    plainOutput !== undefined
      ? Boolean(plainOutput)
      : projected === undefined
        ? canExpand
        : isReasoning
          ? Boolean(workEntry.detail?.trim())
          : turnItemHasDetail(projected.item)
  const iconWrapperClass = cn(
    "flex size-4 items-center justify-center",
    showWarningIndicator
      ? "text-warning"
      : showDestructiveRowStyle
        ? "text-danger"
        : showFailedIndicator
          ? failedToolIconClassName
          : workEntry.tone === "tool"
            ? "text-secondary"
            : iconConfig.className,
  )
  const headingClass = showWarningIndicator
    ? "font-medium text-warning"
    : showDestructiveRowStyle
      ? "font-medium text-danger"
      : workLogEntryIsToolLike(workEntry)
        ? "text-secondary"
        : "text-primary"
  const accessibleDisplayText = showFailedIndicator
    ? m(msg("{label}, tool call failed", { label: previewText }))
    : previewText
  const rowToggleProps: LineProps | undefined = canExpandProjectedItem
    ? {
        role: "button",
        tabIndex: 0,
        "aria-label": accessibleDisplayText,
        "aria-expanded": expanded,
        onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
          if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault()
            toggle()
          }
        },
      }
    : undefined

  return (
    <WorkLogRow
      entryId={workEntry.id}
      itemType={workEntry.projectedItem?.item.type}
      visibility={workEntry.projectedItem?.visibility}
      onClick={canExpandProjectedItem ? toggle : undefined}
      toggle={rowToggleProps}
      wrapLabel={expanded}
      icon={
        <span
          className={iconWrapperClass}
          role={showFailedIndicator ? "img" : undefined}
          aria-label={showFailedIndicator ? m(msg("Tool call failed")) : undefined}
        >
          <ToolActivityIconView
            icon={entryToolIcon}
            fallbackName={entryIconName}
            className="block size-4 shrink-0 stroke-2"
            muted
          />
        </span>
      }
      label={
        <div className="min-w-0 flex-1 overflow-hidden">
          <p className="flex w-full min-w-0 items-baseline gap-1.5 text-body leading-relaxed">
            <span
              className={cn(
                "min-w-0 flex-1",
                expanded ? "whitespace-pre-wrap break-words" : "truncate",
                headingClass,
              )}
            >
              {isReasoning && !expanded
                ? ctx.Markdown({
                    inline: true,
                    text: sliceThoughtPreviewSource(effectiveEntry.detail ?? previewText),
                    extensions:
                      effectiveEntry.toolLifecycleStatus === "inProgress"
                        ? thoughtPreviewMarkdown(m(msg("Thinking")))
                        : thoughtPreviewMarkdown(m(msg("Thought"))),
                  })
                : previewText}
            </span>
          </p>
        </div>
      }
      trailing={
        <>
          <TimelineRowTimestamp createdAt={workEntry.createdAt} />
          {showFailedIndicator && !showDestructiveRowStyle && !toolIconAcceptsTint(entryToolIcon) && (
            <XIcon className={cn("size-3 shrink-0", failedToolIconClassName)} />
          )}
          {canExpandProjectedItem && (
            <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
              <ChevronRightIcon
                className={cn(
                  "size-3 shrink-0 text-secondary opacity-70 transition-transform duration-200",
                  expanded && "rotate-90",
                )}
              />
            </span>
          )}
        </>
      }
    >
      {expanded && isReasoning && <ReasoningTraceContent entries={[workEntry]} />}
      {expanded &&
        !isReasoning &&
        canExpandProjectedItem &&
        Boolean(expandedBody || (workEntry.projectedItem && plainOutput === undefined)) && (
          <WorkLogDetails
            followLive={workEntry.toolLifecycleStatus === "inProgress"}
            kind={workEntry.projectedItem?.item.type === "file_change" ? "compact-panel" : "panel"}
          >
            {workEntry.projectedItem && <OmittedToolBody item={workEntry.projectedItem.item} />}
            {workEntry.projectedItem && plainOutput === undefined ? (
              <V2ItemInspector item={workEntry.projectedItem.item} />
            ) : (
              <pre className={toolCallExpandedBodyClassName}>
                {expandedBody}
              </pre>
            )}
          </WorkLogDetails>
        )}
    </WorkLogRow>
  )
}

// ---- V2ItemInspector.tsx (the item types Kiko records) ----

const monoClassName =
  "font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed whitespace-pre-wrap break-words select-text"

/** t3code's SyntaxTokens: highlights code with sugar-high in t3code's dark/light code theme colours (SUGAR_HIGH). */
export function SyntaxTokens({
  text,
  language,
}: {
  readonly text: string
  readonly language: "json" | "typescript" | "html"
}) {
  const html = useMemo(() => highlightCode(text, language), [text, language])
  return <span className={SUGAR_HIGH} dangerouslySetInnerHTML={{ __html: html }} />
}

function StructuredValue({
  value,
  highlightJson,
  language,
}: {
  readonly value: unknown
  readonly highlightJson?: boolean
  readonly language?: "typescript" | "html" | "json"
}) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  if (!text) return null
  const resolvedLanguage = language ?? (highlightJson && isJsonToolText(text) ? "json" : undefined)
  return (
    <pre className={cn("text-secondary", monoClassName)}>
      {resolvedLanguage ? <SyntaxTokens text={text} language={resolvedLanguage} /> : text}
    </pre>
  )
}

/** Kiko's tool results carry their images inline, so t3code's asset fetch is the data URL itself. */
function ToolOutputImages({ item }: { readonly item: OrchestrationV2TurnItem }) {
  const images =
    item.type === "dynamic_tool"
      ? toolOutputImages(item.output).filter((image) => Boolean(image.data))
      : []
  if (images.length === 0) return null
  return (
    <>
      {images.map((image, idx) => (
        <img
          key={idx}
          src={`data:${image.mimeType};base64,${image.data}`}
          alt="Tool output image"
          loading="lazy"
          decoding="async"
          className="block h-auto min-h-16 max-h-64 max-w-full rounded-md object-contain object-left"
        />
      ))}
    </>
  )
}

/** t3code's ToolOutput: Kiko's items hold their whole output (turnItemNeedsDetailFetch is false). */
function ToolOutput({ item }: { readonly item: OrchestrationV2TurnItem }) {
  const output = turnItemOutputText(item)
  if (!output) return null
  return <StructuredValue value={presentToolText(output)} highlightJson />
}

/** Kiko's codemode runs JavaScript, as t3code's js and node_repl.js tools do. */
const CODEMODE_TOOL = "codemode"

export function ToolCallBody({
  item,
}: {
  readonly item: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>
}) {
  const call = toolCallLines({ args: item.input })
  return (
    <div className={cn("space-y-1.5", monoClassName)}>
      <ToolOutputImages item={item} />
      {call.args && (
        <div className="text-primary">
          {call.args.map((arg, index) => (
            <div key={`${arg[0]}-${index}`}>
              <span className="text-secondary">{arg[0]} </span>
              {arg[0] === "html" ? (
                <StructuredValue value={arg[1]} language="html" />
              ) : arg[0] === "code" &&
                (isJavaScriptReplTool(item.toolName) || item.toolName === CODEMODE_TOOL) ? (
                <StructuredValue value={arg[1]} language="typescript" />
              ) : isJsonToolText(arg[1]) ? (
                <StructuredValue value={arg[1]} language="json" />
              ) : (
                arg[1]
              )}
            </div>
          ))}
        </div>
      )}
      {call.argsText && <StructuredValue value={call.argsText} highlightJson />}
      <ToolOutput item={item} />
    </div>
  )
}

/** t3code's ToolCallBody for a command: the command (Kiko's run tools carry their code under it), its output, and a non-zero exit. */
function CommandCallBody({
  item,
}: {
  readonly item: Extract<OrchestrationV2TurnItem, { type: "command_execution" }>
}) {
  return (
    <div className={cn("space-y-1.5", monoClassName)}>
      <StructuredValue value={item.input} language="typescript" />
      {item.output && <StructuredValue value={presentToolText(item.output)} highlightJson />}
      {item.exitCode !== undefined && item.exitCode !== 0 && (
        <div className="text-danger">exit {item.exitCode}</div>
      )}
    </div>
  )
}

/** C4: a bounded window left this tool's body out; fetch the full entry on demand. */
function OmittedToolBody({ item }: { readonly item: OrchestrationV2TurnItem }) {
  const omitted = turnItemOmission(item)
  const ctx = useContext(TimelineRowCtx)
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle")
  if (!omitted || !ctx) return null
  const kb = Math.max(1, Math.round(omitted.bytes / 1024))
  return (
    <button
      type="button"
      disabled={state === "loading"}
      onClick={() => {
        setState("loading")
        void expandToolOutput(ctx.sessionId, omitted.entryId).then(
          () => setState("idle"),
          () => setState("failed"),
        )
      }}
      className="inline-flex h-7 cursor-pointer items-center rounded-md border-0 bg-control px-2.5 text-caption font-medium text-secondary hover:bg-control-hover hover:text-primary disabled:cursor-default disabled:opacity-60"
    >
      {state === "loading" ? "Loading output…" : state === "failed" ? `Couldn't load the output. Retry (${kb} KB)` : `Show output (${kb} KB)`}
    </button>
  )
}

export function V2ItemInspector({ item }: { readonly item: OrchestrationV2TurnItem }) {
  return (
    <div className="space-y-2 text-caption" data-v2-item-inspector={item.type}>
      {item.type === "dynamic_tool" && <ToolCallBody item={item} />}
      {item.type === "command_execution" && <CommandCallBody item={item} />}
      {item.type === "file_change" && (
        <div className={cn("space-y-1.5", monoClassName)}>
          <div className="text-primary">{item.fileName}</div>
          <StructuredValue value={item.newStr ?? ""} />
        </div>
      )}
      {item.type === "approval_request" && <StructuredValue value={item.prompt} />}
      {item.type === "user_input_request" && (
        <StructuredValue
          value={item.questions
            .map((question) =>
              [question.question, ...question.options.map((option) => `• ${option.label}`)].join("\n"),
            )
            .join("\n\n")}
        />
      )}
      {item.type === "error" && <StructuredValue value={item.failure.message} />}
    </div>
  )
}
