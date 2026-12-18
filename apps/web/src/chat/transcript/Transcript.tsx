import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type { LegendListRef } from "@legendapp/list/react"
import type { RunAttemptId, RunId } from "@kiko/client/contracts/index"
import { preserveReadingPosition } from "@kiko/client/lib/preserveReadingPosition"
import {
  CHAT_TIMELINE_ANCHOR_OFFSET,
  resolveDisclosureRevealScrollDelta,
} from "@kiko/client/timeline/timelineScrollAnchoring"
import { SubagentEdgeRail } from "~/components/chat/SubagentEdgeRail"
import { YukiIdle } from "~/components/chat/YukiIdle"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import {
  SubagentBriefPill,
  SubagentParentDivider,
  SubagentReadOnlyFooter,
} from "~/components/chat/SubagentThreadChrome"
import { newWorkGroupViewState } from "~/components/chat/Timeline"
import { channelToneName } from "~/lib/glyph"
import { cn } from "~/lib/utils"
import {
  isThreadWorking,
  stopSubagent,
  useSessionById,
  useSubagentByChildThread,
  useSubagentParent,
  useThreadSubagents,
  warmThread,
} from "~/state/app-store"
import { ThreadErrorBanner } from "~/chat/cards/ThreadErrorBanner"
import { openLightbox } from "~/chat/lightbox-state"
import { ChatHeader } from "./ChatHeader"
import { CommittedList } from "./CommittedList"
import { toggleSetItem } from "./projection"
import { ScrollPill } from "./ScrollPill"
import type { DisclosureRevealTarget, OpenFileTarget, TranscriptCallbacks } from "./types"

const BOTTOM_THRESHOLD_PX = 40

function distanceFromBottom(scrollTop: number, scrollHeight: number, clientHeight: number): number {
  return Math.max(0, scrollHeight - clientHeight - scrollTop)
}

export interface TranscriptProps extends TranscriptCallbacks {
  readonly sessionId: string
  readonly className?: string
}

/**
 * Full chat transcript surface built directly on T3 Code's `@legendapp/list/react` `<LegendList>`
 * timeline architecture.
 */
export function Transcript({
  sessionId,
  renderMarkdown,
  renderComposer,
  renderSurface,
  onOpenFile,
  onOpenThread,
  className,
}: TranscriptProps) {
  const session = useSessionById(sessionId)
  const threadSubagents = useThreadSubagents(sessionId)
  const subagentMeta = useSubagentByChildThread(sessionId)
  const subagentParent = useSubagentParent(sessionId)
  const tone = channelToneName(session?.meta?.tone, sessionId)

  const listRef = useRef<LegendListRef | null>(null)
  const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null)
  const scrollRef = useRef<HTMLElement | null>(null)
  const stopPreservingRef = useRef<((() => void) & { readonly settle?: () => void }) | null>(null)

  const [following, setFollowing] = useState(true)
  const [scrolledUp, setScrolledUp] = useState(false)
  const followingRef = useRef(true)
  followingRef.current = following
  const jumpingToBottomRef = useRef(false)
  const jumpTimerRef = useRef<number | undefined>(undefined)
  const showPillTimerRef = useRef<number | undefined>(undefined)

  const [followSession, setFollowSession] = useState(sessionId)
  if (followSession !== sessionId) {
    setFollowSession(sessionId)
    setFollowing(true)
    setScrolledUp(false)
  }

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- clears the jump and pill timers, and the jump in flight, when the session changes or unmounts
  useEffect(() => {
    jumpingToBottomRef.current = false
    if (jumpTimerRef.current !== undefined) window.clearTimeout(jumpTimerRef.current)
    if (showPillTimerRef.current !== undefined) window.clearTimeout(showPillTimerRef.current)
    return () => {
      if (jumpTimerRef.current !== undefined) window.clearTimeout(jumpTimerRef.current)
      if (showPillTimerRef.current !== undefined) window.clearTimeout(showPillTimerRef.current)
    }
  }, [sessionId])

  const handleOpenImage = useCallback((src: string, alt: string) => {
    openLightbox([{ id: src, name: alt || "Image", src }], 0)
  }, [])

  const handleViewportAttach = useCallback((node: HTMLElement | null) => {
    scrollRef.current = node
    setScrollElement(node)
  }, [])

  const lastScrollTopRef = useRef(0)
  const lastInputRef = useRef(Number.NEGATIVE_INFINITY)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- notes when the reader moves the transcript, so only their scroll ends the follow
  useEffect(() => {
    if (!scrollElement) return
    lastScrollTopRef.current = scrollElement.scrollTop
    const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "])
    const touched = (event: Event) => {
      if (event.type !== "keydown") {
        const target = event.target
        if (!(target instanceof Node) || !scrollElement.contains(target)) return
      } else {
        const keyEvent = event as KeyboardEvent
        if (!SCROLL_KEYS.has(keyEvent.key)) return
        const target = keyEvent.target
        if (
          target instanceof HTMLElement &&
          (target.isContentEditable || target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")
        ) {
          return
        }
      }
      lastInputRef.current = performance.now()
    }
    const types = ["wheel", "touchmove", "keydown", "pointerdown"] as const
    const options = { passive: true, capture: true } as const
    for (const type of types) window.addEventListener(type, touched, options)
    return () => {
      for (const type of types) window.removeEventListener(type, touched, options)
    }
  }, [scrollElement])
  // The list keeps the end in view only when it is exactly at the end as a row grows, and a row can grow after it
  // rendered (a diagram laid out, a chart measured) while the column is still sliding up from the last unit. While
  // following, any growth of the column pins it to the end; the column slide then glides it there.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- pins the transcript to its end when its content grows while following
  useEffect(() => {
    if (!scrollElement || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      if (document.documentElement.dataset.rightPanelTransition === "1") return
      if (!followingRef.current || jumpingToBottomRef.current) return
      if (performance.now() - lastInputRef.current < 600) return
      if (distanceFromBottom(scrollElement.scrollTop, scrollElement.scrollHeight, scrollElement.clientHeight) < 1) return
      scrollElement.scrollTop = scrollElement.scrollHeight
    })
    observer.observe(scrollElement)
    const content = scrollElement.firstElementChild
    if (content) observer.observe(content)
    const lane = scrollElement.querySelector("[data-timeline-root]")
    if (lane) observer.observe(lane)
    return () => observer.disconnect()
  }, [scrollElement])
  const handleScrollViewport = useCallback((node?: HTMLElement | null) => {
    const el = node ?? scrollRef.current ?? listRef.current?.getScrollableNode() ?? null
    if (!el) return
    if (scrollRef.current !== el) {
      scrollRef.current = el
      setScrollElement(el)
    }
    const dist = distanceFromBottom(el.scrollTop, el.scrollHeight, el.clientHeight)
    // A reply now lands a whole unit at a time (a paragraph, a diagram), so the end can move further than the
    // threshold before the list catches up. Only the reader scrolling up stops the follow, never the content growing.
    // Content that shrinks also lowers scrollTop; only a scroll the reader made (wheel, touch, keys, scrollbar) counts.
    const scrolledUp = el.scrollTop < lastScrollTopRef.current - 1 && performance.now() - lastInputRef.current < 600
    lastScrollTopRef.current = el.scrollTop
    const atBottom = dist <= BOTTOM_THRESHOLD_PX || (followingRef.current && !scrolledUp)
    if (jumpingToBottomRef.current) {
      if (atBottom) {
        jumpingToBottomRef.current = false
        if (jumpTimerRef.current !== undefined) {
          window.clearTimeout(jumpTimerRef.current)
          jumpTimerRef.current = undefined
        }
      } else {
        return
      }
    }
    followingRef.current = atBottom
    setFollowing((prev) => (prev === atBottom ? prev : atBottom))
    const up = !atBottom && el.scrollHeight > el.clientHeight + 8
    if (!up) {
      if (showPillTimerRef.current !== undefined) {
        window.clearTimeout(showPillTimerRef.current)
        showPillTimerRef.current = undefined
      }
      setScrolledUp(false)
    } else if (showPillTimerRef.current === undefined) {
      showPillTimerRef.current = window.setTimeout(() => {
        showPillTimerRef.current = undefined
        const currentEl = scrollRef.current ?? listRef.current?.getScrollableNode()
        if (!currentEl || jumpingToBottomRef.current) return
        const currentDist = distanceFromBottom(
          currentEl.scrollTop,
          currentEl.scrollHeight,
          currentEl.clientHeight,
        )
        if (!followingRef.current && currentDist > BOTTOM_THRESHOLD_PX && currentEl.scrollHeight > currentEl.clientHeight + 8) {
          setScrolledUp(true)
        }
      }, 150)
    }
  }, [])

  const scrollToEndImmediate = useCallback(() => {
    // Arm the jump guard before scrolling so intermediate scroll events (fired while
    // LegendList still estimates row heights short of the real bottom) cannot abort
    // the follow: the fallback timer clears the guard and re-pins to the end.
    jumpingToBottomRef.current = true
    followingRef.current = true
    setFollowing(true)
    setScrolledUp(false)
    if (jumpTimerRef.current !== undefined) {
      window.clearTimeout(jumpTimerRef.current)
      jumpTimerRef.current = undefined
    }
    jumpTimerRef.current = window.setTimeout(() => {
      jumpTimerRef.current = undefined
      jumpingToBottomRef.current = false
      const el = scrollRef.current ?? listRef.current?.getScrollableNode() ?? null
      if (el) {
        el.scrollTop = el.scrollHeight
      }
      followingRef.current = true
      setFollowing(true)
      setScrolledUp(false)
    }, 600)
    const el = scrollRef.current ?? listRef.current?.getScrollableNode() ?? null
    if (el) {
      el.scrollTop = el.scrollHeight
    }
    if (listRef.current) {
      void listRef.current.scrollToEnd({ animated: false })
    }
  }, [])

  const handleMinimapNavigate = useCallback(() => {
    lastInputRef.current = performance.now()
    jumpingToBottomRef.current = false
    if (jumpTimerRef.current !== undefined) {
      window.clearTimeout(jumpTimerRef.current)
      jumpTimerRef.current = undefined
    }
    followingRef.current = false
    setFollowing(false)
  }, [])

  const handleJumpToBottom = useCallback(() => {
    if (showPillTimerRef.current !== undefined) {
      window.clearTimeout(showPillTimerRef.current)
      showPillTimerRef.current = undefined
    }
    if (jumpTimerRef.current !== undefined) {
      window.clearTimeout(jumpTimerRef.current)
      jumpTimerRef.current = undefined
    }
    scrollToEndImmediate()
    requestAnimationFrame(() => {
      if (!followingRef.current) return
      const el = scrollRef.current ?? listRef.current?.getScrollableNode() ?? null
      if (el) {
        el.scrollTop = el.scrollHeight
      }
    })
  }, [scrollToEndImmediate])

  // Preserve reading line across container width changes when scrolled up (t3code preserveReadingPosition).
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- keeps the reading position on the scroll element while not following
  useEffect(() => {
    if (!scrollElement) return
    const stop = preserveReadingPosition(
      scrollElement,
      () => !followingRef.current && document.documentElement.dataset.rightPanelTransition !== "1",
    )
    stopPreservingRef.current = stop
    const onPanelSettled = () => {
      if (followingRef.current && !jumpingToBottomRef.current) {
        if (performance.now() - lastInputRef.current >= 600) {
          scrollElement.scrollTop = scrollElement.scrollHeight
        }
      } else {
        stop.settle?.()
      }
    }
    window.addEventListener("kiko:right-panel-settled", onPanelSettled)
    return () => {
      window.removeEventListener("kiko:right-panel-settled", onPanelSettled)
      stop()
      if (stopPreservingRef.current === stop) stopPreservingRef.current = null
    }
  }, [scrollElement])

  const handleRowsResize = useCallback(() => {
    queueMicrotask(() => {
      stopPreservingRef.current?.settle?.()
    })
  }, [])

  // t3code's preserveDisclosurePosition (MessagesTimeline.tsx).
  const preserveDisclosure = useCallback(
    (anchorKey: string, reveal?: DisclosureRevealTarget) => {
      const viewport = scrollRef.current ?? listRef.current?.getScrollableNode() ?? null
      if (!viewport) return
      listRef.current?.anchorVisibleContent({ key: anchorKey })
      const dist = distanceFromBottom(viewport.scrollTop, viewport.scrollHeight, viewport.clientHeight)
      if (dist > BOTTOM_THRESHOLD_PX || !isThreadWorking(sessionId)) {
        followingRef.current = false
        setFollowing(false)
      }
      if (followingRef.current) return
      if (!reveal) return
      const escape = (val: string) =>
        typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(val) : val
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const scrollerEl = scrollRef.current
          if (!scrollerEl) return
          const row = scrollerEl.querySelector<HTMLElement>(
            `[data-timeline-row-id="${escape(anchorKey)}"]`,
          )
          if (!row) return
          const entry = reveal.entryId
            ? row.querySelector<HTMLElement>(`[data-work-entry-id="${escape(reveal.entryId)}"]`)
            : null
          const content = reveal.contentKey
            ? scrollerEl.querySelector<HTMLElement>(
                `[data-timeline-row-id="${escape(reveal.contentKey)}"]`,
              )
            : null
          const bounds = (entry ?? row).getBoundingClientRect()
          const viewportRect = scrollerEl.getBoundingClientRect()
          const delta = resolveDisclosureRevealScrollDelta({
            rowTop: bounds.top,
            rowBottom: content?.getBoundingClientRect().bottom ?? bounds.bottom,
            viewportTop: viewportRect.top,
            viewportBottom: viewportRect.bottom,
            composerOverlayHeight: 0,
            anchorOffset: CHAT_TIMELINE_ANCHOR_OFFSET,
          })
          if (delta > 0) scrollerEl.scrollBy({ top: delta, behavior: "auto" })
        }),
      )
    },
    [sessionId],
  )

  // Shared WorkLog / TurnFold disclosure state across CommittedList and LiveTurn so
  // expanding a live step or thought persists seamlessly when the turn commits.
  const [expandedWorkGroupIds, setExpandedWorkGroupIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [expandedRunIds, setExpandedRunIds] = useState<ReadonlySet<RunId>>(() => new Set())
  const [expandedAttemptIds, setExpandedAttemptIds] = useState<ReadonlySet<RunAttemptId>>(
    () => new Set(),
  )
  const [workGroupViewState, setWorkGroupViewState] = useState(newWorkGroupViewState)
  const [disclosureSession, setDisclosureSession] = useState(sessionId)
  if (disclosureSession !== sessionId) {
    setDisclosureSession(sessionId)
    setExpandedWorkGroupIds(new Set())
    setExpandedRunIds(new Set())
    setExpandedAttemptIds(new Set())
    setWorkGroupViewState(newWorkGroupViewState())
  }

  const onToggleWorkGroup = useCallback(
    (groupId: string, rowId: string) => {
      preserveDisclosure(
        rowId,
        expandedWorkGroupIds.has(groupId) ? undefined : { contentKey: `${groupId}:details` },
      )
      setExpandedWorkGroupIds((prev) => toggleSetItem(prev, groupId))
    },
    [expandedWorkGroupIds, preserveDisclosure],
  )

  const onToggleTurnFold = useCallback(
    (runId: RunId) => {
      preserveDisclosure(`turn-fold:${runId}`)
      setExpandedRunIds((prev) => toggleSetItem(prev, runId))
    },
    [preserveDisclosure],
  )

  const onToggleAttemptFold = useCallback(
    (attemptId: string) => {
      preserveDisclosure(`attempt-fold:${attemptId}`)
      setExpandedAttemptIds((prev) => toggleSetItem(prev, attemptId as RunAttemptId))
    },
    [preserveDisclosure],
  )

  const onToggleWorkEntry = useCallback(
    (entryId: string, collapsed: boolean) => {
      if (typeof document === "undefined") return
      const escaped =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(entryId)
          : entryId
      const rowId = scrollRef.current
        ?.querySelector(`[data-work-entry-id="${escaped}"]`)
        ?.closest("[data-timeline-row-id]")
        ?.getAttribute("data-timeline-row-id")
      if (rowId) preserveDisclosure(rowId, collapsed ? undefined : { entryId })
    },
    [preserveDisclosure],
  )

  const sharedDisclosure = useMemo(
    () => ({
      expandedWorkGroupIds,
      expandedRunIds,
      expandedAttemptIds,
      workGroupViewState,
      onToggleWorkGroup,
      onToggleTurnFold,
      onToggleAttemptFold,
      onToggleWorkEntry,
    }),
    [
      expandedAttemptIds,
      expandedRunIds,
      expandedWorkGroupIds,
      onToggleAttemptFold,
      onToggleTurnFold,
      onToggleWorkEntry,
      onToggleWorkGroup,
      workGroupViewState,
    ],
  )

  const handleOpenFile = useCallback(
    (file: OpenFileTarget) => {
      onOpenFile?.(file)
    },
    [onOpenFile],
  )

  const listHeaderContent = useMemo(() => {
    if (!subagentMeta) return null
    const parentTitle = subagentParent?.title || "Parent chat"
    return (
      <div className="pb-2">
        <SubagentParentDivider
          subagentMeta={subagentMeta}
          parentTitle={parentTitle}
          onOpenThread={onOpenThread}
        />
        <SubagentBriefPill parentTitle={parentTitle} prompt={subagentMeta.prompt} />
      </div>
    )
  }, [onOpenThread, subagentMeta, subagentParent?.title])

  const emptyState = useMemo(
    () =>
      subagentMeta ? null : (
        <div
          data-empty-chat=""
          className="flex min-h-0 flex-1 items-center justify-center pb-10"
        >
          <YukiIdle size={112} />
        </div>
      ),
    [subagentMeta],
  )

  const listFooter = useMemo(
    () => (
      <div
        aria-hidden="true"
        className="mx-auto w-full max-w-[var(--chat-content-max-width)] pb-6"
      />
    ),
    [],
  )

  return (
    <section
      data-tone={tone}
      className={cn(
        "@container/chat relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-page",
        className,
      )}
    >
      <ErrorBoundary variant="silent">
        <ChatHeader sessionId={sessionId} onNavigateThread={onOpenThread} />
      </ErrorBoundary>
      <ThreadErrorBanner sessionId={sessionId} />

      <CommittedList
        sessionId={sessionId}
        listRef={listRef}
        topPadding={56}
        disclosure={sharedDisclosure}
        followEnd={following}
        emptyState={emptyState}
        isNewEmptySession={session !== undefined && session.messageCount === 0}
        listHeaderContent={listHeaderContent}
        listFooter={listFooter}
        onScrollViewport={handleScrollViewport}
        onViewportAttach={handleViewportAttach}
        onMinimapNavigate={handleMinimapNavigate}
        renderMarkdown={renderMarkdown}
        renderSurface={renderSurface}
        onOpenFile={handleOpenFile}
        onOpenThread={onOpenThread}
        onOpenImage={handleOpenImage}
        onRowsResize={handleRowsResize}
      />

      {!subagentMeta && threadSubagents.length > 0 ? (
        <ErrorBoundary variant="silent">
          <SubagentEdgeRail
            subagents={threadSubagents}
            onOpenThread={onOpenThread}
            stopSubagent={stopSubagent}
            onPeekOpen={warmThread}
          />
        </ErrorBoundary>
      ) : null}

      <div className="pointer-events-none relative z-30 flex justify-center">
        <div className="pointer-events-auto absolute bottom-4">
          <ScrollPill
            visible={scrolledUp}
            onClick={handleJumpToBottom}
            className="bg-surface-panel! border-hairline shadow-md! backdrop-blur-none! hover:bg-surface-card-hover!"
          />
        </div>
      </div>

      <ErrorBoundary variant="inline">
        {subagentMeta ? (
          <SubagentReadOnlyFooter
            subagentMeta={subagentMeta}
            onOpenThread={onOpenThread}
            stopSubagent={stopSubagent}
          />
        ) : renderComposer ? (
          renderComposer(sessionId)
        ) : null}
      </ErrorBoundary>
    </section>
  )
}
