import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import { isConnected } from "~/backend/connection-model"
import {
  LegendList,
  type LegendListRef,
  type MaintainScrollAtEndOptions,
} from "@legendapp/list/react"
import type { LiveState, SubagentRecord } from "@kiko/protocol"
import type { RunAttemptId, RunId } from "@kiko/client/contracts/index"
import {
  isTimelineMinimapTurnVisible,
  resolveTimelineMinimapCurrentIndex,
  resolveTimelineMinimapHasPersistentGutter,
  resolveTimelineMinimapHitStrip,
  resolveTimelineMinimapVisibleRange,
  TIMELINE_MINIMAP_TARGET_OFFSET,
  type MessagesTimelineRow,
} from "@kiko/client/timeline/MessagesTimeline.logic"
import type { Pending } from "@kiko/client/tock/pending"
import {
  TimelineRowContent,
  TimelineRowCtx,
  type TimelineRowContextValue,
  type WorkGroupViewState,
} from "~/components/chat/Timeline"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { TimelineMinimap } from "~/components/chat/TimelineMinimap"
import { deriveTimelineMinimapItems, type TimelineMinimapItem } from "~/components/chat/timelineMinimapItems"
import { forwardWheelToTimeline } from "~/components/chat/timelineMinimapWheel"
import { OAuthConnectCard } from "~/chat/cards/OAuthConnectCard"
import { SecretRequestCard } from "~/chat/cards/SecretRequestCard"
import { registerQuotedMessageScroller } from "~/chat/quote"
import { L0_HOLD_ATTRIBUTE, retireL0Paint } from "~/lib/l0"
import { installColumnSlide, installRowGlide, resetMotionForReflow } from "./stream-motion"
import { cn } from "~/lib/utils"
import {
  useConnection,
  useAppStore,
  historyPageMs,
  prefetchHistory,
  isThreadWorking,
  useThreadAnsweredAsks,
  useThreadCommitted,
  useThreadLiveStructure,
  useThreadPendingAsks,
  useThreadPendingOAuth,
  useThreadSubagents,
} from "~/state/app-store"
import { subagentsByCallIdOf } from "~/state/thread-timeline"
import { useTimelineProjection } from "./projection"
import {
  renderTimelineAssistantMeta,
  renderTimelineHtmlRender,
  renderTimelineMarkdown,
  renderTimelineMessage,
  renderTimelineProposedPlan,
  renderTimelineSentMessage,
} from "./renderers"
import type {
  MarkdownRenderProps,
  OpenFileTarget,
  SurfaceRenderProps,
} from "./types"

export interface SharedDisclosureProps {
  readonly expandedWorkGroupIds: ReadonlySet<string>
  readonly expandedRunIds: ReadonlySet<RunId>
  readonly expandedAttemptIds: ReadonlySet<RunAttemptId>
  readonly workGroupViewState: WorkGroupViewState
  readonly onToggleWorkGroup: (groupId: string, rowId: string) => void
  readonly onToggleTurnFold: (runId: RunId) => void
  readonly onToggleAttemptFold: (attemptId: string) => void
  readonly onToggleWorkEntry: (entryId: string, collapsed: boolean) => void
}

export interface CommittedListProps {
  readonly sessionId: string
  readonly listRef?: RefObject<LegendListRef | null>
  readonly topPadding?: number
  readonly disclosure: SharedDisclosureProps
  readonly followEnd?: boolean
  readonly emptyState?: ReactNode
  readonly isNewEmptySession?: boolean
  readonly listHeaderContent?: ReactNode
  readonly listFooter?: ReactElement | null
  readonly onScrollViewport?: (node?: HTMLElement | null) => void
  readonly onViewportAttach?: (node: HTMLElement | null) => void
  readonly onMinimapNavigate?: () => void
  readonly renderMarkdown?: (props: MarkdownRenderProps) => ReactNode
  readonly renderSurface?: (props: SurfaceRenderProps) => ReactNode
  readonly onOpenFile?: (file: OpenFileTarget) => void
  readonly onOpenThread?: (threadId: string) => void
  readonly onOpenImage?: (src: string, alt: string) => void
  readonly onRowsResize?: () => void
  readonly className?: string
}

/** True only when a `LiveState` snapshot carries an active run, streaming message, or tool slots. */
function hasActiveLiveContent(live: LiveState | null): boolean {
  if (!live) return false
  return Boolean(
    live.run !== undefined ||
      live.generation?.message !== undefined ||
      (live.tools && live.tools.length > 0),
  )
}

/** T3 Code's exact keyExtractor (MessagesTimeline.tsx:1590). */
function keyExtractor(item: MessagesTimelineRow): string {
  return item.id
}

/**
 * T3 Code's exact getItemType (MessagesTimeline.tsx:1596):
 * LegendList estimates unmeasured rows from their type's average. Long messages of equal length
 * can differ in height by orders of magnitude, so each gets its own type to avoid nested-update loops.
 */
const VISUAL_FENCE_HINT_RE = /`{3,}[ \t]*(?:openui(?:-lang)?|visual|json-render|flow(?:chart)?|mermaid|excalidraw)\b/i

function getItemType(item: MessagesTimelineRow): string {
  if (item.kind === "html-render" || item.kind === "sent-message") {
    return `${item.kind}:${item.id}`
  }
  if (item.kind !== "message") return item.kind
  if (item.message.streaming) return `message:streaming:${item.message.id}`
  const text = typeof item.message?.text === "string" ? item.message.text : ""
  if (VISUAL_FENCE_HINT_RE.test(text)) return `message:visual:${item.message.id}`
  const textLength = text.length
  const lengthBucket = Math.max(0, Math.floor(Math.log2(textLength / 1000)))
  return lengthBucket < 2
    ? `message:${item.message.role}:${lengthBucket}`
    : `message:${item.message.id}`
}

function isLiveTimelineRow(item: MessagesTimelineRow): boolean {
  return (
    item.kind === "working" ||
    item.kind === "thinking" ||
    item.kind === "work-live" ||
    (item.kind === "message" && Boolean(item.message.streaming))
  )
}

/**
 * Port of t3code:MessagesTimeline.tsx useSelectedTimelineRowIds:
 * LegendList recycles a row's container once it leaves the draw buffer, which moves a native
 * selection's ends onto other rows. Pin the selected rows while a non-collapsed selection covers them.
 */
function useSelectedTimelineRowIds(viewport: HTMLElement | null): readonly string[] {
  const [rowIds, setRowIds] = useState<readonly string[]>([])
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- selectionchange listener tracks which rows the DOM selection covers
  useEffect(() => {
    if (!viewport || typeof document === "undefined") return
    const update = () => {
      const selection = document.getSelection()
      const range =
        selection && !selection.isCollapsed && selection.rangeCount > 0
          ? selection.getRangeAt(0)
          : null
      const next: string[] = []
      if (range?.intersectsNode(viewport)) {
        for (const row of viewport.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
          const rowId = row.dataset.timelineRowId
          if (rowId && range.intersectsNode(row)) next.push(rowId)
        }
      }
      setRowIds((current) =>
        current.length === next.length && current.every((id, i) => id === next[i]) ? current : next,
      )
    }
    document.addEventListener("selectionchange", update)
    return () => {
      document.removeEventListener("selectionchange", update)
      setRowIds([])
    }
  }, [viewport])
  return rowIds
}

function timelineRowSpanIndices(
  rows: ReadonlyArray<MessagesTimelineRow>,
  rowIds: readonly string[],
): number[] {
  if (rowIds.length === 0) return []
  const selected = new Set(rowIds)
  const first = rows.findIndex((row) => selected.has(row.id))
  const last = rows.findLastIndex((row) => selected.has(row.id))
  if (first < 0) return []
  return Array.from({ length: last - first + 1 }, (_, i) => first + i)
}

/** T3 Code's exact TIMELINE_MAINTAIN_SCROLL_AT_END (MessagesTimeline.tsx:196). */
const TIMELINE_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: {
    dataChange: true,
    footerLayout: false,
    itemLayout: true,
    layout: true,
  },
} as const satisfies MaintainScrollAtEndOptions

const TIMELINE_MAINTAIN_VISIBLE_CONTENT_POSITION = {
  data: true,
  size: true,
} as const

/**
 * Older history is fetched on demand as the reader scrolls upward toward the top of the loaded window, never
 * eagerly prepended onto the live list immediately after first paint (which shifts rows and flashes the viewport).
 * Rows outside DRAW_DISTANCE_PX of the viewport are not rendered, so a long chat costs what is near the screen.
 */
const HISTORY_AHEAD_SCREENS = 2
const HISTORY_AHEAD_ENTRIES = 120
const INITIAL_DRAW_DISTANCE_PX = 200
const DRAW_DISTANCE_PX = 800

/**
 * CRITICAL PERFORMANCE & PARITY INVARIANT (mirrors T3 Code's MessagesTimeline.tsx):
 * `<CommittedList>` subscribes ONLY to `useThreadCommitted(sessionId)` and
 * `useThreadLiveStructure(sessionId)` (NEVER `useThreadLive`).
 * - Committed entries and the active run are projected together in ONE unified `<LegendList>`,
 *   so mid-turn committed tool calls stay inside the active `Working for Xs` turn instead of
 *   prematurely folding into a stopped `Worked for ...` row.
 * - Because `liveStructure` holds the trailing streaming text/reasoning block structure constant
 *   while its text grows, 60Hz token streaming triggers 0 re-renders in `<CommittedList>` and
 *   0 DOM mutations in committed rows; only the single streaming row updates via `useLiveMessageText`
 *   / `useLiveReasoningText`.
 */
export const CommittedList = memo(function CommittedList({
  sessionId,
  listRef: externalListRef,
  topPadding = 56,
  disclosure,
  followEnd = true,
  emptyState = null,
  isNewEmptySession = false,
  listHeaderContent = null,
  listFooter = null,
  onScrollViewport,
  onViewportAttach,
  onMinimapNavigate,
  renderMarkdown,
  renderSurface,
  onOpenFile,
  onOpenThread,
  onOpenImage,
  onRowsResize,
  className,
}: CommittedListProps) {
  const committed = useThreadCommitted(sessionId)
  const restoring = useAppStore((s) => s.restoringThread === sessionId)
  const liveStructure = useThreadLiveStructure(sessionId)
  const subagents = useThreadSubagents(sessionId)
  const pendingOAuth = useThreadPendingOAuth(sessionId)
  const pendingAsks = useThreadPendingAsks(sessionId)
  const answeredAsks = useThreadAnsweredAsks(sessionId)
  const connection = useConnection()
  const online = isConnected(connection)

  const subagentsByCallId = subagentsByCallIdOf(subagents)

  const subagentsById = useMemo(() => {
    const map = new Map<string, SubagentRecord>()
    for (const sub of subagents) {
      map.set(sub.taskId, sub)
      if (sub.callId) map.set(sub.callId, sub)
      if (sub.childThreadId) map.set(sub.childThreadId, sub)
    }
    return map
  }, [subagents])

  const [turnStartedAt, setTurnStartedAt] = useState<string | null>(null)
  const hasSending =
    online &&
    committed.pending.some((item) => item.status === "sending" || item.status === "queued")
  const isTurnActive = liveStructure.runActive || hasSending
  if (isTurnActive && turnStartedAt === null) {
    setTurnStartedAt(new Date().toISOString())
  } else if (!isTurnActive && turnStartedAt !== null) {
    setTurnStartedAt(null)
  }

  const internalListRef = useRef<LegendListRef | null>(null)
  const keepRunwayRef = useRef<() => void>(() => undefined)
  const [viewportElement, setViewportElement] = useState<HTMLElement | null>(null)
  const attachList = useCallback(
    (instance: LegendListRef | null) => {
      internalListRef.current = instance
      if (externalListRef) externalListRef.current = instance
      const scrollable = instance?.getScrollableNode() ?? null
      setViewportElement((current) => (current === scrollable ? current : scrollable))
      onViewportAttach?.(scrollable)
    },
    [externalListRef, onViewportAttach],
  )

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- reads the virtualizer scroll node after layout and hands it to the parent
  useLayoutEffect(() => {
    const scrollable = internalListRef.current?.getScrollableNode() ?? null
    if (scrollable) {
      setViewportElement((current) => (current === scrollable ? current : scrollable))
      onViewportAttach?.(scrollable)
    }
  }, [onViewportAttach, sessionId])

  // A reply that grows while the reader is at the end glides up instead of jumping (stream-motion.ts).
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- turns the list's follow-the-end jumps into compositor slides on its scroll node
  useEffect(
    () => (viewportElement && sessionId ? installColumnSlide(viewportElement, () => isThreadWorking(sessionId)) : undefined),
    [viewportElement, sessionId],
  )
  // Rows that move up when something above them leaves during a turn glide into the space (stream-motion.ts).
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- animates the list's row repositioning on the compositor while a turn runs
  useEffect(
    () => (viewportElement && sessionId ? installRowGlide(viewportElement, () => isThreadWorking(sessionId)) : undefined),
    [viewportElement, sessionId],
  )

  const handleLegendScroll = useCallback(() => {
    const scrollable = internalListRef.current?.getScrollableNode() ?? null
    if (scrollable) onViewportAttach?.(scrollable)
    onScrollViewport?.(scrollable)
  }, [onScrollViewport, onViewportAttach])

  const [listSession, setListSession] = useState(sessionId)
  if (listSession !== sessionId) {
    setListSession(sessionId)
    setTurnStartedAt(null)
  }

  const { expandedWorkGroupIds, expandedRunIds, expandedAttemptIds, workGroupViewState } = disclosure

  const projected = useTimelineProjection({
    sessionId,
    entries: committed.entries,
    live: liveStructure.live,
    steps: committed.steps,
    placed: committed.placed,
    parting: liveStructure.parting,
    subagentsByCallId,
    pendingOAuth,
    pendingAsks,
    answeredAsks,
    pending: committed.pending,
    online,
    expandedWorkGroupIds,
    expandedRunIds,
    expandedAttemptIds,
    fallbackActiveTurnStartedAt: turnStartedAt,
  })

  const pendingById = useMemo(() => {
    const map = new Map<string, Pending>()
    for (const item of committed.pending) map.set(item.id, item)
    return map
  }, [committed.pending])

  const { onToggleWorkGroup, onToggleTurnFold, onToggleAttemptFold, onToggleWorkEntry } = disclosure

  const rowCtx = useMemo<TimelineRowContextValue>(
    () => ({
      sessionId,
      workspaceRoot: undefined,
      isWorking: projected.input.isWorking,
      hasLiveWork: projected.hasLiveWork,
      hasLiveStep: projected.hasLiveStep,
      activeTurnStartedAt: projected.input.activeTurnStartedAt,
      latestRunId: projected.input.latestRun?.runId ?? null,
      liveAnswerPreview: projected.liveAnswerPreview,
      pendingApprovals: projected.pendingApprovals,
      subagentsById,
      onOpenThread,
      workGroupViewState,
      onToggleWorkGroup,
      onToggleTurnFold,
      onToggleAttemptFold,
      onToggleWorkEntry,
      Markdown: (markdownProps) =>
        renderTimelineMarkdown(markdownProps, {
          sessionId,
          renderMarkdown,
          onOpenFile,
          onOpenThread,
          onOpenImage,
        }),
      renderMessage: (row) =>
        renderTimelineMessage(row, {
          sessionId,
          timelineInput: projected.input,
          pendingById,
          renderMarkdown,
          renderSurface,
          onOpenFile,
          onOpenThread,
          onOpenImage,
        }),
      renderAssistantMeta: (row) => renderTimelineAssistantMeta(row, sessionId),
      renderProposedPlan: (row) =>
        renderTimelineProposedPlan(row, {
          sessionId,
          renderMarkdown,
          onOpenFile,
          onOpenThread,
        }),
      renderHtmlRender: (row) => renderTimelineHtmlRender(row),
      renderSecretRequest: (item) => <SecretRequestCard sessionId={sessionId} item={item} />,
      renderOAuthRequest: (item) => <OAuthConnectCard sessionId={sessionId} item={item} />,
      renderSentMessage: (row) =>
        renderTimelineSentMessage(row, {
          sessionId,
          timelineInput: projected.input,
          renderSurface,
        }),
    }),
    [
      onOpenFile,
      onOpenImage,
      onOpenThread,
      onToggleAttemptFold,
      onToggleTurnFold,
      onToggleWorkEntry,
      onToggleWorkGroup,
      pendingById,
      projected.hasLiveStep,
      projected.hasLiveWork,
      projected.input,
      projected.liveAnswerPreview,
      projected.pendingApprovals,
      renderMarkdown,
      renderSurface,
      sessionId,
      subagentsById,
      workGroupViewState,
    ],
  )

  const rows = projected.rows
  const [l0ReleasedSession, setL0ReleasedSession] = useState<string | null>(null)
  const [reading] = useState(() => {
    const cached = typeof window === "undefined" ? undefined : window.__kikoL0?.dataset
    return cached?.row ? { id: cached.row, top: Number(cached.top), sessionId } : null
  })
  const initialPosition = useMemo(() => {
    if (!reading || reading.sessionId !== sessionId || restoring || l0ReleasedSession) return
    const index = rows.findIndex((row) => row.id === reading.id)
    return index >= 0 ? { index, viewOffset: reading.top } : undefined
  }, [reading, restoring, rows, sessionId, l0ReleasedSession])
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- keep the end follower off a restored reading position
  useLayoutEffect(() => {
    if (initialPosition && window.__kikoL0) onMinimapNavigate?.()
  }, [initialPosition, onMinimapNavigate])
  const selectedRowIds = useSelectedTimelineRowIds(viewportElement)
  const alwaysRenderIndices = useMemo(
    () => timelineRowSpanIndices(rows, selectedRowIds),
    [rows, selectedRowIds],
  )
  const alwaysRender = useMemo(
    () => (alwaysRenderIndices.length === 0 ? undefined : { indices: alwaysRenderIndices }),
    [alwaysRenderIndices],
  )

  // Register virtualized jump-to-quoted-message scroller so clicking a Duet reply mini-bubble
  // or ReplyBar works even when the target message is currently off-screen in LegendList.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- registers the quoted-message scroller for this session until unmount
  useEffect(() => {
    return registerQuotedMessageScroller(sessionId, (ref) => {
      const index = rows.findIndex(
        (row) => row.kind === "message" && row.message.id === ref,
      )
      if (index < 0 || !internalListRef.current) return false
      onMinimapNavigate?.()
      void internalListRef.current.scrollToIndex({
        index,
        animated: false,
        viewPosition: 0.5,
      })
      return true
    })
  }, [onMinimapNavigate, rows, sessionId])

  // T3 Code TimelineMinimap state & rAF-coalesced visibility sync (MessagesTimeline.tsx:885-1030).
  const [minimapStripMap] = useState(() => new Map<string, HTMLSpanElement>())
  const [minimapHasPersistentGutter, setMinimapHasPersistentGutter] = useState(false)
  const [minimapHitStrip, setMinimapHitStrip] = useState<{ readonly left: number; readonly width: number }>({
    left: 0,
    width: 0,
  })
  const [minimapCurrentIndex, setMinimapCurrentIndex] = useState<number | null>(null)
  const [minimapAtEnd, setMinimapAtEnd] = useState(false)
  const minimapItems = useMemo(() => deriveTimelineMinimapItems(rows), [rows])
  const minimapRowIndices = useMemo(() => minimapItems.map((item) => item.rowIndex), [minimapItems])
  const minimapRefreshFrameRef = useRef<number | null>(null)

  const measureTimelineGutter = useCallback((viewportElement: HTMLElement) => {
    const viewportRect = viewportElement.getBoundingClientRect()
    const lane = viewportElement.querySelector<HTMLElement>("[data-timeline-root]")
    let sideGutter: number
    if (lane) {
      sideGutter = Math.max(0, lane.getBoundingClientRect().left - viewportRect.left)
    } else {
      const style = getComputedStyle(viewportElement)
      const padLeft = parseFloat(style.paddingLeft) || 0
      const padRight = parseFloat(style.paddingRight) || 0
      const contentWidth = Math.max(0, viewportRect.width - padLeft - padRight)
      const laneMaxWidth = Math.min(contentWidth, 744)
      sideGutter = Math.max(0, padLeft + (contentWidth - laneMaxWidth) / 2)
    }
    const nextPersistent = resolveTimelineMinimapHasPersistentGutter(sideGutter)
    setMinimapHasPersistentGutter((current) => (current === nextPersistent ? current : nextPersistent))
    const nextHitStrip = resolveTimelineMinimapHitStrip(sideGutter)
    setMinimapHitStrip((current) =>
      current.left === nextHitStrip.left && current.width === nextHitStrip.width
        ? current
        : nextHitStrip,
    )
  }, [])

  const hasActiveSlideTransform = (el: HTMLElement | undefined): boolean => {
    if (!el || typeof el.getAnimations !== "function") return false
    const check = (node: Element | null) =>
      Boolean(
        node &&
          typeof node.getAnimations === "function" &&
          node
            .getAnimations()
            .some((anim) => (anim.id === "tk-col-slide" || anim.id === "tk-row-glide") && anim.playState === "running"),
      )
    return check(el) || check(el.parentElement) || check(el.parentElement?.parentElement ?? null)
  }

  const refreshMinimap = useCallback(() => {
    const state = internalListRef.current?.getState?.()
    if (!state || state.data !== rows || minimapItems.length === 0) return

    const firstBufferedIndex = state.startBuffered
    const firstBufferedRow: HTMLElement | undefined =
      firstBufferedIndex == null ? undefined : state.elementAtIndex(firstBufferedIndex)
    const firstBufferedTop =
      firstBufferedIndex == null ? undefined : state.positionAtIndex(firstBufferedIndex)
    const viewport = internalListRef.current?.getScrollableNode() ?? undefined
    const scroll =
      firstBufferedRow && viewport && firstBufferedTop !== undefined && !hasActiveSlideTransform(firstBufferedRow)
        ? firstBufferedTop +
          viewport.getBoundingClientRect().top -
          firstBufferedRow.getBoundingClientRect().top
        : state.scroll

    const visibleRange = resolveTimelineMinimapVisibleRange({ ...state, scroll })
    const stripsInView = new Map<HTMLSpanElement, boolean>()
    for (const [index, item] of minimapItems.entries()) {
      const strip = minimapStripMap.get(item.id)
      if (!strip) continue
      const inView = isTimelineMinimapTurnVisible(
        item.rowIndex,
        minimapItems[index + 1]?.rowIndex,
        visibleRange.start,
        visibleRange.end,
      )
      stripsInView.set(strip, inView || stripsInView.get(strip) === true)
    }
    for (const [strip, inView] of stripsInView) {
      const next = inView ? "true" : "false"
      if (strip.dataset.inView !== next) {
        strip.dataset.inView = next
      }
    }

    const currentInset = topPadding + TIMELINE_MINIMAP_TARGET_OFFSET + 1
    const currentRange = resolveTimelineMinimapVisibleRange({
      ...state,
      scroll: scroll + currentInset,
      scrollLength: Math.max(0, state.scrollLength - currentInset),
    })
    const nextCurrentIndex = resolveTimelineMinimapCurrentIndex({
      visibleStart: currentRange.start,
      visibleEnd: currentRange.end,
      rowIndices: minimapRowIndices,
    })
    setMinimapCurrentIndex((current) =>
      current === nextCurrentIndex ? current : nextCurrentIndex,
    )
    setMinimapAtEnd(
      viewport !== undefined &&
        viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 1,
    )
  }, [minimapItems, minimapRowIndices, minimapStripMap, rows, topPadding])

  const refreshMinimapRef = useRef(refreshMinimap)
  refreshMinimapRef.current = refreshMinimap

  const syncMinimapNow = useCallback(() => {
    refreshMinimapRef.current()
  }, [])

  const scheduleMinimapRefresh = useCallback(() => {
    if (minimapRefreshFrameRef.current !== null) return
    minimapRefreshFrameRef.current = requestAnimationFrame(() => {
      minimapRefreshFrameRef.current = null
      refreshMinimapRef.current()
    })
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- cancels a pending minimap animation frame on unmount
  useEffect(
    () => () => {
      if (minimapRefreshFrameRef.current !== null) {
        cancelAnimationFrame(minimapRefreshFrameRef.current)
        minimapRefreshFrameRef.current = null
      }
    },
    [],
  )

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- resets minimap cursor state when switching threads
  useLayoutEffect(() => {
    setMinimapCurrentIndex(null)
    setMinimapAtEnd(false)
  }, [sessionId])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- measures the gutter and observes virtualizer size and resizes without recreating observers on every row
  useLayoutEffect(() => {
    const viewport = internalListRef.current?.getScrollableNode() ?? null
    if (!viewport) return
    measureTimelineGutter(viewport)
    refreshMinimapRef.current()
    const stopTotalSize = internalListRef.current
      ?.getState?.()
      ?.listen?.("totalSize", () => scheduleMinimapRefresh())
    if (typeof ResizeObserver === "undefined") {
      return () => {
        stopTotalSize?.()
      }
    }
    let previousWidth = viewport.clientWidth
    const observer = new ResizeObserver(() => {
      const width = viewport.clientWidth
      const list = internalListRef.current
      if (list && width > 0 && width !== previousWidth) {
        previousWidth = width
        resetMotionForReflow(viewport)
        // LegendList defers web shrink measurements by a frame. At a split
        // resize we have the final width already. Batch reads before publishing
        // the new heights so the old gaps never reach the screen.
        const sizes = list.getState().sizes
        const changed = []
        for (const row of viewport.querySelectorAll<HTMLElement>("[data-timeline-root] > [data-timeline-row-id]")) {
          const key = row.dataset.timelineRowId
          const rect = row.getBoundingClientRect()
          if (key && rect.height > 0 && rect.height + 1 < (sizes.get(key) ?? 0)) {
            changed.push({ key, height: rect.height, width: rect.width })
          }
        }
        for (const { key, ...size } of changed) list.setItemSize(key, size)
      }
      measureTimelineGutter(viewport)
      scheduleMinimapRefresh()
    })
    observer.observe(viewport)
    return () => {
      stopTotalSize?.()
      observer.disconnect()
    }
  }, [measureTimelineGutter, scheduleMinimapRefresh, sessionId, viewportElement])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- syncs minimap gutter and ticks before paint when rows change
  useLayoutEffect(() => {
    const viewport = internalListRef.current?.getScrollableNode() ?? null
    if (!viewport) return
    measureTimelineGutter(viewport)
    refreshMinimapRef.current()
  }, [measureTimelineGutter, minimapItems, rows.length])

  // Handle PageUp / PageDown forwarded from the Composer editor.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- window listener for the composer page-scroll event drives the list scroll
  useEffect(() => {
    const onPageScroll = (event: Event) => {
      const detail = (event as CustomEvent<{ direction?: "up" | "down"; key?: string }>).detail
      const viewport = internalListRef.current?.getScrollableNode()
      if (!viewport) return
      const direction =
        detail?.direction ??
        (detail?.key === "PageUp" ? "up" : detail?.key === "PageDown" ? "down" : undefined)
      if (!direction) return
      const step = Math.max(120, Math.round(viewport.clientHeight * 0.85))
      viewport.scrollBy({
        top: direction === "up" ? -step : step,
        behavior: "auto",
      })
    }
    window.addEventListener("kiko:composer-page-scroll", onPageScroll)
    return () => window.removeEventListener("kiko:composer-page-scroll", onPageScroll)
  }, [])

  const handleMinimapWheel = useCallback((event: WheelEvent) => {
    const viewport = internalListRef.current?.getScrollableNode()
    if (viewport) forwardWheelToTimeline(event, viewport)
  }, [])

  const handleMinimapSelect = useCallback(
    (item: TimelineMinimapItem) => {
      onMinimapNavigate?.()
      void internalListRef.current?.scrollToIndex({
        index: item.rowIndex,
        animated: false,
        viewOffset: topPadding + TIMELINE_MINIMAP_TARGET_OFFSET,
      })
    },
    [onMinimapNavigate, topPadding],
  )

  const handleLegendScrollWithMinimap = useCallback(() => {
    handleLegendScroll()
    scheduleMinimapRefresh()
    keepRunwayRef.current()
  }, [handleLegendScroll, scheduleMinimapRefresh])

  const handleRowsResizeWithMinimap = useCallback(() => {
    onRowsResize?.()
    scheduleMinimapRefresh()
  }, [onRowsResize, scheduleMinimapRefresh])

  const userScrolledUpRef = useRef(false)
  const [scrollMotion] = useState(() => ({ top: 0, at: 0, speed: 0 }))

  const handleListLoadWithMinimap = useCallback(() => {
    setLaidOutSession(sessionId)
    onRowsResize?.()
    const viewport = internalListRef.current?.getScrollableNode()
    if (viewport) {
      scrollMotion.top = viewport.scrollTop
      scrollMotion.at = performance.now()
      scrollMotion.speed = 0
      measureTimelineGutter(viewport)
    }
    refreshMinimapRef.current()
  }, [measureTimelineGutter, onRowsResize, scrollMotion, sessionId])

  const renderItem = useCallback(
    ({ item }: { readonly item: MessagesTimelineRow }) => {
      const liveRow = isLiveTimelineRow(item)
      return (
        <ErrorBoundary variant="inline" resetKey={item.id} label="message">
          <div
            data-committed-row={liveRow ? undefined : ""}
            data-live-turn={liveRow ? "true" : undefined}
            data-timeline-root="true"
            className="mx-auto w-full max-w-[var(--chat-content-max-width)]"
          >
            <TimelineRowContent row={item} />
          </div>
        </ErrorBoundary>
      )
    },
    [],
  )

  const hasOlder = committed.hasOlder
  const listHeader = useMemo(
    () => (
      <>
        <div aria-hidden="true" style={{ height: topPadding }} />
        {hasOlder ? <div className="h-6" aria-hidden="true" /> : null}
        {listHeaderContent ? (
          <div className="mx-auto w-full max-w-[var(--chat-content-max-width)]">
            {listHeaderContent}
          </div>
        ) : null}
      </>
    ),
    [listHeaderContent, topPadding, hasOlder],
  )

  // Honest empty canvas while a cold thread loads — no fake message bubbles.
  const listEmpty = null

  // History loads strictly on upward scroll intent so opening/reloading at the bottom never mutates index 0.
  const entryCount = committed.entries.length
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- resets upward-scroll gate when switching threads
  useEffect(() => {
    userScrolledUpRef.current = false
    scrollMotion.top = 0
    scrollMotion.at = 0
    scrollMotion.speed = 0
  }, [scrollMotion, sessionId])

  const loadAhead = useCallback(() => {
    if (online && hasOlder && userScrolledUpRef.current) {
      void prefetchHistory(sessionId, entryCount + HISTORY_AHEAD_ENTRIES)
    }
  }, [entryCount, hasOlder, online, sessionId])

  // Upward speed in px/ms, smoothed; with the page round trip it sets how much runway the reader needs.
  const runwayShort = useCallback(
    (viewport: HTMLElement) => {
      const now = performance.now()
      const dt = now - scrollMotion.at
      if (scrollMotion.at > 0 && viewport.scrollTop < scrollMotion.top - 4) {
        userScrolledUpRef.current = true
      }
      if (dt > 0 && dt < 250) {
        const upward = Math.max(0, (scrollMotion.top - viewport.scrollTop) / dt)
        scrollMotion.speed = scrollMotion.speed * 0.6 + upward * 0.4
      } else if (dt >= 250) {
        scrollMotion.speed = 0
      }
      scrollMotion.top = viewport.scrollTop
      scrollMotion.at = now
      if (!userScrolledUpRef.current) return false
      const runway = HISTORY_AHEAD_SCREENS * viewport.clientHeight + scrollMotion.speed * 2 * historyPageMs()
      return viewport.scrollTop < runway
    },
    [scrollMotion],
  )
  const keepRunway = useCallback(() => {
    const viewport = internalListRef.current?.getScrollableNode()
    if (viewport && hasOlder && runwayShort(viewport)) loadAhead()
  }, [hasOlder, loadAhead, runwayShort])
  keepRunwayRef.current = keepRunway
  // Catch upward wheel intent even when the viewport is already pinned at scrollTop === 0 on a short window.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- passive wheel listener enables on-demand older-history paging
  useEffect(() => {
    if (!viewportElement || !hasOlder) return
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY >= 0) return
      userScrolledUpRef.current = true
      const runway = HISTORY_AHEAD_SCREENS * viewportElement.clientHeight
      if (viewportElement.scrollTop < runway) loadAhead()
    }
    viewportElement.addEventListener("wheel", onWheel, { passive: true })
    return () => viewportElement.removeEventListener("wheel", onWheel)
  }, [hasOlder, loadAhead, viewportElement])
  // A page that lands while the reader is actively scrolling up chains straight away.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- re-checks the scroll runway after each history page lands while the reader scrolls up
  useEffect(() => {
    if (userScrolledUpRef.current) keepRunway()
  }, [entryCount, keepRunway])

  const combinedFooter = useMemo(() => listFooter, [listFooter])

  const isBenignDraftError =
    isNewEmptySession &&
    typeof committed.error === "string" &&
    /unknown_thread|unknown_channel/i.test(committed.error)

  const showEmptyState =
    Boolean(emptyState) &&
    (!committed.error || isBenignDraftError) &&
    (committed.loaded || isNewEmptySession) &&
    committed.entries.length === 0 &&
    committed.pending.length === 0 &&
    !liveStructure.runActive &&
    !hasActiveLiveContent(liveStructure.live) &&
    !liveStructure.parting &&
    rows.length === 0

  const viewportHeight = viewportElement?.clientHeight ?? 1

  // If a disjoint server snapshot replaces the entire row set (e.g. stream reset), bump the list key so
  // LegendList mounts cleanly at initialScrollAtEnd instead of rendering blank frames at a stale scrollTop.
  const disjointEpochRef = useRef<{ sessionId: string; epoch: number; keys: ReadonlySet<string> }>({
    sessionId,
    epoch: 0,
    keys: new Set(),
  })
  const prevEpoch = disjointEpochRef.current
  if (prevEpoch.sessionId !== sessionId) {
    disjointEpochRef.current = {
      sessionId,
      epoch: 0,
      keys: new Set(rows.map((row) => row.id)),
    }
  } else if (rows.length > 0) {
    const nextKeys = new Set(rows.map((row) => row.id))
    let overlaps = prevEpoch.keys.size === 0
    if (!overlaps) {
      for (const key of nextKeys) {
        if (prevEpoch.keys.has(key)) {
          overlaps = true
          break
        }
      }
    }
    disjointEpochRef.current = {
      sessionId,
      epoch: overlaps ? prevEpoch.epoch : prevEpoch.epoch + 1,
      keys: nextKeys,
    }
  }
  const listKey = `list:${sessionId}:${disjointEpochRef.current.epoch}`

  // Calm fade-in ONLY when a cold/uncached thread transitions from empty to loaded after L0 is gone.
  const coldSessionRef = useRef<{ sessionId: string; startedCold: boolean }>({
    sessionId,
    startedCold: rows.length === 0 && typeof window !== "undefined" && !window.__kikoL0,
  })
  if (coldSessionRef.current.sessionId !== sessionId) {
    coldSessionRef.current = {
      sessionId,
      startedCold: rows.length === 0 && typeof window !== "undefined" && !window.__kikoL0,
    }
  }
  const calmColdReveal = coldSessionRef.current.startedCold && rows.length > 0

  // index.html's calm structural shell stays up until the initial transcript has laid out, then fades once.
  const [laidOutSession, setLaidOutSession] = useState<string | null>(null)
  const [expandedDrawSession, setExpandedDrawSession] = useState<string | null>(null)
  const canReleaseL0 =
    !restoring &&
    !showEmptyState &&
    !committed.error &&
    !committed.hotPartial &&
    committed.loaded &&
    rows.length > 0 &&
    laidOutSession === sessionId
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- holds the L0 shell until the list has committed its first complete layout
  useEffect(() => {
    if (l0ReleasedSession === sessionId || !canReleaseL0) return
    const frame = requestAnimationFrame(() => setL0ReleasedSession(sessionId))
    return () => cancelAnimationFrame(frame)
  }, [canReleaseL0, l0ReleasedSession, sessionId, rows.length])
  // Keep initial mount fast by rendering only the visible viewport + small margin first, then widen drawDistance on idle.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- widens LegendList overscan buffer on idle after first reveal
  useEffect(() => {
    if (laidOutSession !== sessionId || expandedDrawSession === sessionId) return
    const timer = window.setTimeout(() => setExpandedDrawSession(sessionId), 180)
    return () => window.clearTimeout(timer)
  }, [expandedDrawSession, laidOutSession, sessionId])
  const holdL0 = !committed.error && (restoring || (!showEmptyState && l0ReleasedSession !== sessionId))
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- fades the inline L0 boot shell once this transcript stops holding it
  useLayoutEffect(() => {
    if (!holdL0) retireL0Paint()
  }, [holdL0])

  if (restoring && window.__kikoL0) {
    return <div data-l0-hold="" className="min-h-0 flex-1" />
  }
  if (showEmptyState && !restoring) {
    return <>{emptyState}</>
  }

  return (
    <TimelineRowCtx value={rowCtx}>
      <div
        className={cn(
          "@container/timeline relative min-h-0 flex-1",
          calmColdReveal && "animate-[tk-calm-fade_120ms_cubic-bezier(0.165,0.84,0.44,1)_both]",
        )}
        {...(holdL0 ? { [L0_HOLD_ATTRIBUTE]: "" } : {})}
      >
        <LegendList<MessagesTimelineRow>
          key={listKey}
          ref={attachList}
          data={rows}
          extraData={rowCtx}
          keyExtractor={keyExtractor}
          getItemType={getItemType}
          renderItem={renderItem}
          estimatedItemSize={120}
          initialScrollAtEnd={!initialPosition}
          initialScrollIndex={initialPosition}
          drawDistance={expandedDrawSession === sessionId ? DRAW_DISTANCE_PX : INITIAL_DRAW_DISTANCE_PX}
          onStartReached={loadAhead}
          onStartReachedThreshold={HISTORY_AHEAD_SCREENS}
          maintainScrollAtEnd={followEnd ? TIMELINE_MAINTAIN_SCROLL_AT_END : false}
          maintainVisibleContentPosition={TIMELINE_MAINTAIN_VISIBLE_CONTENT_POSITION}
          maintainScrollAtEndThreshold={1 / Math.max(1, viewportHeight)}
          {...(alwaysRender ? { alwaysRender } : {})}
          onLoad={handleListLoadWithMinimap}
          onScroll={handleLegendScrollWithMinimap}
          onItemSizeChanged={handleRowsResizeWithMinimap}
          onMetricsChange={handleRowsResizeWithMinimap}
          showsHorizontalScrollIndicator={false}
          tabIndex={-1}
          role="log"
          aria-live="off"
          data-timeline-viewport=""
          data-timeline-column=""
          data-committed-list=""
          className={cn(
            "messages-timeline-scroll scrollbar-gutter-both relative h-full min-h-0 overflow-x-hidden overscroll-y-contain px-(--chat-gutter) [overflow-anchor:none]",
            className,
          )}
          ListHeaderComponent={listHeader}
          ListEmptyComponent={listEmpty}
          ListFooterComponent={combinedFooter}
        />
        <TimelineMinimap
          key={`minimap:${sessionId}`}
          items={minimapItems}
          hasPersistentGutter={minimapHasPersistentGutter}
          hitStrip={minimapHitStrip}
          currentIndex={minimapCurrentIndex}
          atEnd={minimapAtEnd}
          stripMap={minimapStripMap}
          onMarksLayoutChange={syncMinimapNow}
          onWheel={handleMinimapWheel}
          onSelect={handleMinimapSelect}
        />
      </div>
    </TimelineRowCtx>
  )
})
