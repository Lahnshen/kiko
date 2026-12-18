import { useMemo, useRef } from "react"
import { midRunReplyMessageId, type AssistantMessage, type EntryRecord, type LiveState, type OAuthNeedsData, type PendingAskItem, type StepsById, type SubagentRecord } from "@kiko/protocol"
import { MessageId, type RunAttemptId, type RunId } from "@kiko/client/contracts/index"
import type { ThreadPendingApproval } from "@kiko/client/state/threadRequests"
import {
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRowsWithState,
  liveAnswerPreviewForVisibility,
  sameRowsInput,
  type MessagesTimelineRow,
  type MessagesTimelineRowsInput,
  type StableMessagesTimelineRowsState,
} from "@kiko/client/timeline/MessagesTimeline.logic"
import {
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
  type TimelineEntriesProjection,
  type TimelineEntry,
} from "@kiko/client/timeline/session-logic"
import type { ChatMessage } from "@kiko/client/timeline/types"
import type { Pending } from "@kiko/client/tock/pending"
import { edgeTurnPromptId } from "@kiko/client/tock/edgeTurn"
import type { KikoTimelineInput } from "@kiko/client/tock/turnItems"
import { threadTimelineInput, withoutAnswered } from "~/state/thread-timeline"

const NO_OPTIMISTIC_MESSAGES: readonly ChatMessage[] = []

/** Structural equality for derived data: plain records and arrays by content, Effect DateTimes by instant, anything else by identity. */
const sameValue = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if ("epochMilliseconds" in a && "epochMilliseconds" in b) {
    return a.epochMilliseconds === b.epochMilliseconds
  }
  const proto = Object.getPrototypeOf(a)
  if (
    proto !== Object.getPrototypeOf(b) ||
    (proto !== Object.prototype && proto !== Array.prototype && proto !== null)
  ) {
    return false
  }
  const left = Object.keys(a)
  if (left.length !== Object.keys(b).length) return false
  return left.every((key) =>
    sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  )
}

/**
 * Keeps each element of a derived list from the previous pass while it is unchanged, as t3code's projection keeps an
 * unchanged turn item's identity: the incremental row path and the rows themselves then see only what a delta changed.
 */
function keepUnchanged<T>(key: (value: T) => string): (next: readonly T[]) => T[] {
  let previous = new Map<string, T>()
  return (next: readonly T[]): T[] => {
    const before = previous
    previous = new Map()
    return next.map((value) => {
      const old = before.get(key(value))
      const kept = old !== undefined && sameValue(old, value) ? old : value
      previous.set(key(value), kept)
      return kept
    })
  }
}

export function toggleSetItem<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(set)
  if (!next.delete(value)) next.add(value)
  return next
}

export interface TimelineProjectionInput {
  readonly sessionId: string
  readonly entries: readonly EntryRecord[]
  readonly live: LiveState | null
  readonly steps: StepsById
  readonly placed: Readonly<Record<string, string>>
  readonly parting: AssistantMessage | null
  readonly subagentsByCallId?: ReadonlyMap<string, SubagentRecord>
  readonly pendingOAuth?: OAuthNeedsData | null
  readonly pendingAsks?: readonly PendingAskItem[]
  readonly answeredAsks?: readonly string[]
  readonly pending: readonly Pending[]
  readonly online: boolean
  readonly expandedWorkGroupIds: ReadonlySet<string>
  readonly expandedRunIds: ReadonlySet<RunId>
  readonly expandedAttemptIds: ReadonlySet<RunAttemptId>
  readonly fallbackActiveTurnStartedAt?: string | null
  readonly now?: number
}

export interface TimelineProjectionResult {
  readonly input: KikoTimelineInput
  readonly timelineEntries: readonly TimelineEntry[]
  readonly rows: readonly MessagesTimelineRow[]
  readonly hasLiveWork: boolean
  readonly hasLiveStep: boolean
  readonly pendingApprovals: ReadonlyMap<string, ThreadPendingApproval>
  readonly liveAnswerPreview: string | null
}

/**
 * Stateful incremental T3 Code projection pipeline (`kikoTimelineInput` ->
 * `deriveTimelineEntriesFromVisibleTurnItemsWithState` ->
 * `deriveMessagesTimelineRowsWithState` -> `computeStableMessagesTimelineRows`),
 * ported verbatim from `apps/web/src/chat/transcript.tsx`.
 */
export interface TimelineProjector {
  project(source: TimelineProjectionInput): TimelineProjectionResult
  reset(): void
}

export function createTimelineProjector(): TimelineProjector {
  let stableTurnItems = keepUnchanged(
    (item: KikoTimelineInput["visibleTurnItems"][number]) => item.sourceItemId,
  )
  const optimisticTimes = new Map<string, number>()
  let entriesProjection: TimelineEntriesProjection | null = null
  let projection: ReturnType<typeof deriveMessagesTimelineRowsWithState> | null = null
  let stable: StableMessagesTimelineRowsState = { byId: new Map(), result: [] }

  const sentAt = (id: string, now: number) => {
    let at = optimisticTimes.get(id)
    if (at === undefined) optimisticTimes.set(id, (at = now))
    return at
  }

  return {
    reset() {
      stableTurnItems = keepUnchanged(
        (item: KikoTimelineInput["visibleTurnItems"][number]) => item.sourceItemId,
      )
      optimisticTimes.clear()
      entriesProjection = null
      projection = null
      stable = { byId: new Map(), result: [] }
    },
    project(source: TimelineProjectionInput): TimelineProjectionResult {
      const now = source.now ?? Date.now()
      // Prune send-times for pendings that have left (sent, failed, removed):
      // their ids never recur, so keeping them would leak one entry per message.
      const livePendingIds = new Set(source.pending.map((item) => item.id))
      for (const id of optimisticTimes.keys()) {
        if (!livePendingIds.has(id)) optimisticTimes.delete(id)
      }
      const rawInput = threadTimelineInput({
        threadId: source.sessionId,
        entries: source.entries,
        live: source.live,
        steps: source.steps,
        placed: source.placed,
        parting: source.parting,
        subagentsByCallId: source.subagentsByCallId,
        pendingOAuth: source.pendingOAuth ?? null,
        pendingAsks: source.pendingAsks,
        ...(source.now === undefined ? {} : { now: source.now }),
      })
      const activePendingApprovals = withoutAnswered(rawInput.pendingApprovals, source.answeredAsks)
      const input: KikoTimelineInput = {
        ...rawInput,
        pendingApprovals: activePendingApprovals,
        visibleTurnItems: stableTurnItems(rawInput.visibleTurnItems),
      }

      // An edge turn's prompt opens the run drawn from its stream, so it sits by its send time, above that run.
      const edgePromptId = edgeTurnPromptId(source.live?.run?.taskId)
      const edgePrompt = edgePromptId === null ? undefined : source.pending.find((item) => item.id === edgePromptId)
      const anchoredMessages: readonly ChatMessage[] =
        edgePrompt === undefined ? NO_OPTIMISTIC_MESSAGES : [userMessage(edgePrompt, edgePromptAt(sentAt(edgePrompt.id, now), source.live), false)]
      const optimisticMessages: readonly ChatMessage[] =
        source.pending.length === 0
          ? NO_OPTIMISTIC_MESSAGES
          : source.pending.flatMap((item): ChatMessage[] => {
              if (item === edgePrompt) return []
              const at = sentAt(item.id, now)
              const createdAt = new Date(at).toISOString()
              // A send made while the chat works is a message beside the run from the start, never a new turn.
              const user = userMessage(item, at, item.status === "placed" || item.midRun === true)
              if (typeof item.sideReply !== "string" || item.sideReply.length === 0) return [user]
              return [
                user,
                {
                  id: MessageId.make(midRunReplyMessageId(item.id)),
                  role: "assistant",
                  text: item.sideReply,
                  runId: null,
                  sideExchange: true,
                  createdAt,
                  updatedAt: createdAt,
                  streaming: item.sideReplyDone !== true,
                },
              ]
            })

      entriesProjection = deriveTimelineEntriesFromVisibleTurnItemsWithState(
        {
          visibleTurnItems: input.visibleTurnItems,
          attempts: input.attempts,
          optimisticMessages,
          anchoredMessages,
          attachmentUrlById: input.attachmentUrlById,
        },
        entriesProjection,
      )
      const timelineEntries = entriesProjection.entries

      const sending =
        source.online &&
        source.pending.some((item) => item.status === "sending" || item.status === "queued")
      const isWorking = input.isWorking || sending
      // The turn runs from the first message still on its way; a later one sent beside it does not restart the clock.
      const optimisticStartedAt = anchoredMessages[0]?.createdAt ?? optimisticMessages[0]?.createdAt ?? null
      const activeTurnStartedAt =
        input.activeTurnStartedAt ??
        (isWorking ? (optimisticStartedAt ?? source.fallbackActiveTurnStartedAt ?? null) : null)

      const rowsInput: MessagesTimelineRowsInput = {
        timelineEntries,
        latestRun: input.latestRun,
        runningRunId: input.runningRunId,
        isWorking,
        activeTurnStartedAt,
        expandedWorkGroupIds: source.expandedWorkGroupIds,
        expandedRunIds: source.expandedRunIds,
        expandedAttemptIds: source.expandedAttemptIds,
        pendingApprovalRequestIds: new Set(
          input.pendingApprovals.map((approval) => approval.requestId),
        ),
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      }

      if (projection === null || !sameRowsInput(projection.input, rowsInput)) {
        projection = deriveMessagesTimelineRowsWithState(rowsInput, projection)
      }
      stable = computeStableMessagesTimelineRows(projection.rows, stable)
      const rows = stable.result

      const pendingApprovals = new Map<string, ThreadPendingApproval>(
        input.pendingApprovals.map((approval) => [approval.requestId as string, approval]),
      )
      const hasLiveWork = rows.some((row) => row.kind === "work-live" || row.kind === "thinking")
      const hasLiveStep = rows.some((row) => row.kind === "work-live" && row.active)
      const liveAnswerPreview = liveAnswerPreviewForVisibility({
        isWorking,
        entries: timelineEntries,
      })

      return {
        input: {
          ...input,
          isWorking,
          activeTurnStartedAt,
        },
        timelineEntries,
        rows,
        hasLiveWork,
        hasLiveStep,
        pendingApprovals,
        liveAnswerPreview,
      }
    },
  }
}

/** The prompt went out before anything its turn streamed: the bridge stamps the turn with the send's own time. */
function edgePromptAt(seenAt: number, live: LiveState | null): number {
  const streamedAt = live?.generation?.message?.timestamp
  return streamedAt === undefined ? seenAt : Math.min(seenAt, streamedAt - 1)
}

function userMessage(item: Pending, at: number, beside: boolean): ChatMessage {
  const createdAt = new Date(at).toISOString()
  return {
    id: MessageId.make(item.id),
    role: "user",
    text: item.text,
    runId: null,
    createdAt,
    updatedAt: createdAt,
    streaming: false,
    ...(beside ? { inputIntent: "steer" as const, sideExchange: true as const } : {}),
  }
}

const EMPTY_TIMELINE_INPUT: KikoTimelineInput = {
  visibleTurnItems: [],
  attempts: [],
  attachmentUrlById: new Map(),
  cardsById: new Map(),
  latestRun: null,
  runningRunId: null,
  turnWorkId: null,
  isWorking: false,
  activeTurnStartedAt: null,
  pendingApprovals: [],
  pendingQuestions: [],
}

const EMPTY_TIMELINE_PROJECTION: TimelineProjectionResult = {
  input: EMPTY_TIMELINE_INPUT,
  timelineEntries: [],
  rows: [],
  hasLiveWork: false,
  hasLiveStep: false,
  pendingApprovals: new Map(),
  liveAnswerPreview: null,
}

export function useTimelineProjection(source: TimelineProjectionInput): TimelineProjectionResult {
  const projectorRef = useRef<{ sessionId: string; projector: TimelineProjector } | null>(null)
  const lastResultRef = useRef<{ sessionId: string; result: TimelineProjectionResult } | null>(null)
  if (projectorRef.current === null || projectorRef.current.sessionId !== source.sessionId) {
    projectorRef.current = {
      sessionId: source.sessionId,
      projector: createTimelineProjector(),
    }
    lastResultRef.current = null
  }
  const projector = projectorRef.current.projector

  const {
    sessionId,
    entries,
    live,
    steps,
    placed,
    parting,
    subagentsByCallId,
    pendingOAuth,
    pendingAsks,
    answeredAsks,
    pending,
    online,
    expandedWorkGroupIds,
    expandedRunIds,
    expandedAttemptIds,
    fallbackActiveTurnStartedAt,
    now,
  } = source
  return useMemo(() => {
    try {
      const result = projector.project({
        sessionId,
        entries,
        live,
        steps,
        placed,
        parting,
        subagentsByCallId,
        pendingOAuth,
        pendingAsks,
        answeredAsks,
        pending,
        online,
        expandedWorkGroupIds,
        expandedRunIds,
        expandedAttemptIds,
        fallbackActiveTurnStartedAt,
        now,
      })
      lastResultRef.current = { sessionId: sessionId, result }
      return result
    } catch (error) {
      console.error("[useTimelineProjection] projection failed", error)
      const previous = lastResultRef.current
      if (previous && previous.sessionId === sessionId) {
        return previous.result
      }
      return EMPTY_TIMELINE_PROJECTION
    }
  }, [
    projector,
    sessionId,
    entries,
    live,
    steps,
    placed,
    parting,
    subagentsByCallId,
    pendingOAuth,
    pendingAsks,
    answeredAsks,
    pending,
    online,
    expandedWorkGroupIds,
    expandedRunIds,
    expandedAttemptIds,
    fallbackActiveTurnStartedAt,
    now,
  ])
}
