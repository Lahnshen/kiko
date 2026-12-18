import { getBackendConfig } from "~/lib/backend-config"
import { useMemo } from "react"
import { create } from "zustand"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FiberHandle from "effect/FiberHandle"
import * as Latch from "effect/Latch"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import {
  decodeEach,
  EntryRecord as EntrySchema,
  fileParts,
  MAIN_THREAD_ID,
  splitMentions,
  StepRecord as StepRecordSchema,
  ThreadRow,
  type AppEvent,
  type AssistantMessage,
  type ChatEvent,
  type EntryRecord,
  type LiveState,
  type OAuthNeedsData,
  type PendingAskItem,
  type QueuedSend,
  type SessionStream,
  type StepsById,
  type SubagentRecord,
  type ThinkingLevel,
  type ThreadMeta,
  type ThreadSubagentBadge,
  newChatId,
} from "@kiko/protocol"
import {
  applyLocalEvent,
  olderCursor,
  applyServerEvent,
  initialChatState,
  liveView,
  partingAnswer,
  pendingSends,
  type ChatState,
} from "@kiko/client/state/chat"
import type { Pending as PendingSend } from "@kiko/client/tock/pending"
import { EDGE_TURN_PREFIX } from "@kiko/client/tock/edgeTurn"
import { chatStatus, isWorking as workingNow } from "@kiko/client/tock/status"
import { assistantCitationsToPlainText } from "@kiko/client/shared/assistantCitations"
import { idb } from "~/lib/idb"
import { limits } from "~/lib/limits"
import { markOnce } from "~/lib/rum"
import { threadIdFromPath } from "~/lib/thread-path"
import { callBackend, isBackendConnected, subscribeBackend } from "~/backend/calls"
import { isConnected, RequestError, type ConnectionPhase } from "~/backend/connection-model"
import { createEdgeSendBridge, edgeLiveState, isChatEligibleForEdgeStream, outboxRoute } from "~/backend/edge-send-bridge"
import { runtime } from "~/lib/runtime"
import type { ChatStatus } from "~/lib/status"
import { mergeSessions } from "./sessions"
import { isRequestError, unless } from "~/lib/expected"

export interface Outgoing {
  readonly id: string
  readonly sessionId: string
  readonly text: string
  readonly at: number
  readonly model?: string
  readonly thinkingLevel?: string
}

export interface ThreadModelOverride {
  readonly model?: string
  readonly thinkingLevel?: string
}

export interface Session extends ThreadRow {
  readonly busy: boolean
  readonly status: ChatStatus
  readonly plainTitle?: string
}

/**
 * STRICTLY SEPARATED COMMITTED vs. LIVE THREAD STATE
 * - `ThreadCommitted` ONLY changes when committed entries, steps, queue, pending, or errors change.
 *   Streaming tokens NEVER touch `ThreadCommitted`, so CommittedList & sidebars do 0 re-renders at 60Hz!
 * - `ThreadLive` holds the streaming assistant message, active run, and parting reply.
 *   ONLY `<LiveTurn>` subscribes to `ThreadLive`.
 */
export interface ThreadCommitted {
  readonly entries: readonly EntryRecord[]
  readonly steps: StepsById
  readonly placed: Readonly<Record<string, string>>
  readonly pending: readonly PendingSend[]
  readonly queued: readonly QueuedSend[]
  readonly error: string | null
  readonly loaded: boolean
  readonly readFrom: number | null
  /** The server holds entries older than the loaded window (C4); `loadOlder` fetches the next page. */
  readonly hasOlder: boolean
  /** True while only a sliced localStorage hot suffix is hydrated and IndexedDB's fuller tail is still loading. */
  readonly hotPartial: boolean
}

export interface ThreadLive {
  readonly live: LiveState | null
  readonly streaming: AssistantMessage | null
  readonly streamingRev: number
  readonly streamingOutputs: Readonly<Record<string, string>>
  readonly parting: AssistantMessage | null
  readonly runActive: boolean
}

/**
 * Structurally-stable view of the active run for the unified timeline (`CommittedList`).
 * Mirrors T3 Code's architecture: holds streaming assistant text / reasoning block structure
 * constant while only the trailing block's text grows at 60Hz, so `<LegendList>` projects
 * committed entries + the active run together (preventing mid-turn false `Worked for ...` folds)
 * while triggering 0 timeline re-renders and 0 committed-row DOM mutations during token streaming.
 */
export interface ThreadLiveStructure {
  readonly live: LiveState | null
  readonly parting: AssistantMessage | null
  readonly runActive: boolean
}

export interface OwnerProfile {
  readonly name: string
  readonly email: string
}

export const noMeta: ThreadMeta = {
  title: null,
  titleSource: null,
  icon: null,
  tone: null,
  readAt: 0,
  pinned: false,
  pinnedAt: null,
  folder: null,
  snoozedUntil: null,
  archived: false,
  settledAt: null,
  unread: false,
}

export const EMPTY_COMMITTED: ThreadCommitted = {
  entries: [],
  steps: {},
  placed: {},
  pending: [],
  queued: [],
  error: null,
  loaded: false,
  readFrom: null,
  hasOlder: false,
  hotPartial: false,
}

export const EMPTY_LIVE: ThreadLive = {
  live: null,
  streaming: null,
  streamingRev: 0,
  streamingOutputs: {},
  parting: null,
  runActive: false,
}

const EMPTY_LIVE_STRUCTURE: ThreadLiveStructure = {
  live: null,
  parting: null,
  runActive: false,
}

const STREAMING_PLACEHOLDER = "\u200B"

function structuralizeLiveState(live: LiveState | null): LiveState | null {
  if (!live) return null
  const message = live.generation?.message
  if (!message || message.content.length === 0) return live
  const lastIndex = message.content.length - 1
  const last = message.content[lastIndex]!
  if (last.type === "text" && last.text.trim() !== "") {
    const content = message.content.slice()
    content[lastIndex] = { ...last, text: STREAMING_PLACEHOLDER }
    return {
      ...live,
      generation: {
        ...live.generation!,
        message: { ...message, content },
      },
    }
  }
  if (last.type === "thinking" && last.thinking.trim() !== "") {
    const content = message.content.slice()
    content[lastIndex] = { ...last, thinking: STREAMING_PLACEHOLDER }
    return {
      ...live,
      generation: {
        ...live.generation!,
        message: { ...message, content },
      },
    }
  }
  return live
}

function sameValueDeep(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!sameValueDeep(a[i], b[i])) return false
    }
    return true
  }
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (
      !Object.prototype.hasOwnProperty.call(b, key) ||
      !sameValueDeep((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
    ) {
      return false
    }
  }
  return true
}

function sameLiveStructure(a: ThreadLiveStructure, b: ThreadLiveStructure): boolean {
  if (a.runActive !== b.runActive) return false
  if (a.parting !== b.parting && !sameValueDeep(a.parting, b.parting)) return false
  if (a.live === b.live) return true
  return sameValueDeep(a.live, b.live)
}

function syncThreadPendingOAuth(
  prevMap: Readonly<Record<string, OAuthNeedsData>>,
  id: string,
  nextOAuth: OAuthNeedsData | null | undefined,
): Readonly<Record<string, OAuthNeedsData>> {
  const valid = nextOAuth?.kind === "oauth" ? nextOAuth : undefined
  const existing = prevMap[id]
  if (valid === undefined) {
    if (existing === undefined) return prevMap
    const next = { ...prevMap }
    delete next[id]
    return next
  }
  if (existing === valid || (existing !== undefined && sameValueDeep(existing, valid))) {
    return prevMap
  }
  return { ...prevMap, [id]: valid }
}

function stripItemOccurrenceSuffix(id: string): string {
  return id.replace(/#\d+$/, "")
}

export function extractLiveMessageText(
  live: LiveState | null | undefined,
  messageId: string,
): string | null {
  const message = live?.generation?.message
  if (!message || message.content.length === 0) return null
  const target = stripItemOccurrenceSuffix(messageId)
  const at = message.timestamp
  for (let index = message.content.length - 1; index >= 0; index -= 1) {
    const block = message.content[index]!
    if (block.type !== "text") continue
    const id = at === undefined ? `live:${index}` : `text:${at}:${index}`
    if (id === target) return block.text
  }
  return null
}

export function extractLiveReasoningText(
  live: LiveState | null | undefined,
  entryId: string,
): string | null {
  const message = live?.generation?.message
  if (!message || message.content.length === 0) return null
  const target = stripItemOccurrenceSuffix(entryId)
  const at = message.timestamp
  for (let index = message.content.length - 1; index >= 0; index -= 1) {
    const block = message.content[index]!
    if (block.type !== "thinking") continue
    const id = `${at ?? "live"}:${index}`
    if (id === target) return block.thinking
  }
  return null
}

const EMPTY_SUBAGENTS: readonly SubagentRecord[] = []
const EMPTY_SIDEBAR_SUBAGENTS: readonly ThreadSubagentBadge[] = []

export interface SubagentParentRef {
  readonly id: string
  readonly title: string
}

export interface ChannelInboxNotification {
  readonly id: string
  readonly targetThreadId: string
  readonly sourceThreadId: string | null
  readonly kind: "reply" | "handoff" | "mention" | "failure" | "subscription"
  readonly correlationId: string | null
  readonly payload: {
    readonly fromThreadId?: string
    readonly fromTitle?: string
    readonly text: string
    readonly failed?: boolean
    readonly handoffId?: string
  }
  readonly status: "pending" | "delivered" | "read"
  readonly createdAt: number
  readonly deliveredAt: number | null
}

export interface AnswerAskTarget {
  readonly askId?: string
  readonly askIds?: readonly string[]
  readonly all?: boolean
}

const EMPTY_PENDING_ASKS: readonly PendingAskItem[] = []
const EMPTY_ANSWERED_ASKS: readonly string[] = []
const EMPTY_INBOX: readonly ChannelInboxNotification[] = []

export interface AppStoreState {
  connection: ConnectionPhase
  owner: OwnerProfile | null
  sessions: readonly Session[]
  sessionsLoaded: boolean
  restoringThread: string | null
  /** Metadata for the unlisted MAIN_THREAD_ID (holds its per-thread model/thinking config). */
  mainMeta: ThreadMeta | null
  activeThreadId: string
  committed: Readonly<Record<string, ThreadCommitted>>
  live: Readonly<Record<string, ThreadLive>>
  liveStructure: Readonly<Record<string, ThreadLiveStructure>>
  /** Asks the backend took an answer for, hidden from the dock and timeline until the run records the answer. */
  answeredAsks: Readonly<Record<string, readonly string[]>>
  /** Server-authoritative unanswered asks keyed by thread id. */
  pendingAsksByThread: Readonly<Record<string, readonly PendingAskItem[]>>
  /** Threads with an active in-flight ask.answer RPC (shared across banner & timeline). */
  respondingAsksByThread: Readonly<Record<string, boolean>>
  /** Pending inline OAuth / MCP connect ask metadata keyed by thread id, including unlisted threads like MAIN_THREAD_ID. */
  pendingOAuthByThread: Readonly<Record<string, OAuthNeedsData>>
  /** Cross-chat inbox activity items (callback replies, @yuki mentions, failures, subscriptions). */
  channelInbox: readonly ChannelInboxNotification[]
  unreadInboxCount: number
  threadModelOverrides: Readonly<Record<string, ThreadModelOverride>>
  subagentsByParent: Readonly<Record<string, readonly SubagentRecord[]>>
  subagentByChildThread: Readonly<Record<string, SubagentRecord>>
  subagentParentByChildThread: Readonly<Record<string, SubagentParentRef>>
  sidebarSubagentsByParent: Readonly<Record<string, readonly ThreadSubagentBadge[]>>
  lastToast: {
    readonly id: number
    readonly type: "info" | "success" | "warning" | "error"
    readonly title: string
    readonly description?: string
  } | null
}

export const useAppStore = create<AppStoreState>()(() => ({
  connection: { _tag: "Idle" },
  owner: null,
  sessions: [],
  sessionsLoaded: false,
  restoringThread: null,
  mainMeta: null,
  activeThreadId: MAIN_THREAD_ID,
  committed: {},
  live: {},
  liveStructure: {},
  answeredAsks: {},
  pendingAsksByThread: {},
  respondingAsksByThread: {},
  pendingOAuthByThread: {},
  channelInbox: EMPTY_INBOX,
  unreadInboxCount: 0,
  threadModelOverrides: {},
  subagentsByParent: {},
  subagentByChildThread: {},
  subagentParentByChildThread: {},
  sidebarSubagentsByParent: {},
  lastToast: null,
}))

// Granular selectors — components subscribe ONLY to the exact slice they render.
export const useConnection = () => useAppStore((s) => s.connection)
export const useOwner = () => useAppStore((s) => s.owner)
export const useSessions = () => useAppStore((s) => s.sessions)
export const useActiveThreadId = () => useAppStore((s) => s.activeThreadId)
export const useSessionById = (id: string) =>
  useAppStore((s) => s.sessions.find((session) => session.id === id))
export const useThreadMeta = (id: string): ThreadMeta | null =>
  useAppStore((s) => (id === MAIN_THREAD_ID ? s.mainMeta : (s.sessions.find((session) => session.id === id)?.meta ?? null)))
export const useThreadCommitted = (id: string) =>
  useAppStore((s) => s.committed[id] ?? EMPTY_COMMITTED)
export const useThreadLiveStructure = (id: string) =>
  useAppStore((s) => s.liveStructure[id] ?? EMPTY_LIVE_STRUCTURE)
export const useThreadRunActive = (id: string) =>
  useAppStore((s) => s.liveStructure[id]?.runActive ?? s.live[id]?.runActive ?? false)
export const useThreadPendingOAuth = (id: string): OAuthNeedsData | null =>
  useAppStore(
    (s) =>
      s.pendingOAuthByThread[id] ??
      s.sessions.find((session) => session.id === id)?.needsData ??
      null,
  )
export const useThreadPendingAsks = (id: string): readonly PendingAskItem[] =>
  useAppStore((s) => s.pendingAsksByThread[id] ?? EMPTY_PENDING_ASKS)
export const useThreadAnsweredAsks = (id: string): readonly string[] =>
  useAppStore((s) => s.answeredAsks[id] ?? EMPTY_ANSWERED_ASKS)
export const useThreadIsRespondingAsk = (id: string): boolean =>
  useAppStore((s) => s.respondingAsksByThread[id] === true)
export const useChannelInbox = (): readonly ChannelInboxNotification[] =>
  useAppStore((s) => s.channelInbox)
export const useUnreadInboxCount = (): number => useAppStore((s) => s.unreadInboxCount)
export const useLiveMessageText = (
  sessionId: string,
  messageId: string,
  enabled: boolean,
): string | null =>
  useAppStore((s) =>
    enabled ? extractLiveMessageText(s.live[sessionId]?.live, messageId) : null,
  )
export const useLiveReasoningText = (
  sessionId: string,
  entryId: string | undefined,
  enabled: boolean,
): string | null =>
  useAppStore((s) =>
    enabled && entryId ? extractLiveReasoningText(s.live[sessionId]?.live, entryId) : null,
  )
export const useThreadModelOverride = (id: string): ThreadModelOverride | undefined =>
  useAppStore((s) => s.threadModelOverrides[id])
export const useThreadSubagents = (parentThreadId: string): readonly SubagentRecord[] =>
  useAppStore((s) => s.subagentsByParent[parentThreadId] ?? EMPTY_SUBAGENTS)
export const useSubagentByChildThread = (childThreadId: string): SubagentRecord | undefined =>
  useAppStore((s) => s.subagentByChildThread[childThreadId])
export const useSubagentParent = (
  childThreadId: string,
): { readonly id: string; readonly title: string } | null => {
  const direct = useAppStore((s) => s.subagentParentByChildThread[childThreadId] ?? null)
  const parentId = useAppStore((s) => s.subagentByChildThread[childThreadId]?.parentThreadId ?? null)
  const parentSession = useAppStore((s) =>
    parentId ? s.sessions.find((session) => session.id === parentId) : undefined,
  )
  return useMemo(() => {
    if (direct) return direct
    if (!parentId) return null
    return {
      id: parentId,
      title: parentSession ? titleOf(parentSession) : "Parent chat",
    }
  }, [direct, parentId, parentSession])
}
export const useThreadSidebarSubagents = (threadId: string): readonly ThreadSubagentBadge[] =>
  useAppStore(
    (s) =>
      s.sidebarSubagentsByParent[threadId] ??
      s.sessions.find((session) => session.id === threadId)?.subagents ??
      EMPTY_SIDEBAR_SUBAGENTS,
  )

let toastSeq = 0
export function pushAppToast(input: {
  type: "info" | "success" | "warning" | "error"
  title: string
  description?: string
}): void {
  useAppStore.setState({ lastToast: { id: ++toastSeq, ...input } })
}

export function setThreadModelOverride(sessionId: string, patch: ThreadModelOverride): void {
  useAppStore.setState((prev) => {
    const current = prev.threadModelOverrides[sessionId]
    const next: ThreadModelOverride = {
      ...current,
      ...patch,
    }
    if (current?.model === next.model && current?.thinkingLevel === next.thinkingLevel) {
      return prev
    }
    return {
      threadModelOverrides: {
        ...prev.threadModelOverrides,
        [sessionId]: next,
      },
    }
  })
}

// ============================================================================
// Pure text helpers (plainText / plainTitle / titleOf)
// ============================================================================

const FILE_LINK = /\[((?:\\.|[^\]\\\n])+)\]\((?:kiko|tock)-file:[\w-]+\)/g
const KIKO_ENTITY_LINK = /\[((?:\\.|[^\]\\\n])+)\]\((?:kiko|tock)-(?:thread|skill|plugin):[\w-]+\)/g
const T3_THREAD_LINK = /\[((?:\\.|[^\]\\\n])+)\]\(t3-thread:\/\/[^)\s]+\)/g
const MD_IMAGE = /!\[((?:\\.|[^\]\\\n])*)\]\([^)\n]+\)/g
const MD_LINK = /\[((?:\\.|[^\]\\\n])+)\]\([^)\n]+\)/g
const QUOTE_LEAD = /^> \[(?:\\.|[^\]\\\n])*\]\((?:kiko|tock)-quote:[^)\s]+\)[ \t]*(?:\n+|$)/
const ROUTINE_LEAD = /^\[routine:[^\]]*\]\s*/

function unescapeLinkLabel(label: string): string {
  return label.replace(/\\(.)/g, "$1")
}

function stripLeadingQuote(raw: string): string {
  return raw.replace(QUOTE_LEAD, "").replace(ROUTINE_LEAD, "")
}

export function plainText(text: string): string {
  if (!text) return ""
  const sessions = useAppStore.getState().sessions
  const stripped = stripLeadingQuote(text)
  const cited = assistantCitationsToPlainText(stripped)

  const resolved = splitMentions(cited)
    .map((part) => {
      if (typeof part === "string") return part
      if (part.kind === "channel") {
        const match = sessions.find((s) => s.id === part.value)
        const name =
          match?.id === MAIN_THREAD_ID
            ? "Everything"
            : match?.meta?.title
              ? match.meta.title.replace(ROUTINE_LEAD, "").trim()
              : match?.plainTitle || "chat"
        return `\uE000${name || "chat"}`
      }
      if (part.kind === "file") return fileParts(part.value).name
      if (part.kind === "skill") return "/" + part.value
      return part.value
    })
    .join("")
    .replace(FILE_LINK, "")
    .replace(KIKO_ENTITY_LINK, (_m, label: string) => unescapeLinkLabel(label))
    .replace(T3_THREAD_LINK, (_m, label: string) => unescapeLinkLabel(label))
    .replace(MD_IMAGE, (_m, alt: string) => unescapeLinkLabel(alt))
    .replace(MD_LINK, (_m, label: string) => unescapeLinkLabel(label))
    .replace(/\[(@[^\]\n]*)(\]\([^)\s]*)?…?$/, "$1")
    .replace(/\[[^\]\n]*(\]\((?:kiko|tock)-file:[\w-]*)?…?$/, "")
    .replace(/[*_`~#>]+/g, " ")
    .replace(/\uE000/g, "#")
    .replace(/\s+/g, " ")
    .trim()

  if (resolved) return resolved
  const files = [...stripped.matchAll(FILE_LINK)].map((m) => unescapeLinkLabel(m[1]!))
  if (files.length > 0) return files.join(", ")
  return ""
}

const plainTitle = (title: string | null | undefined) =>
  plainText(title ?? "").replace(ROUTINE_LEAD, "")

export const titleOf = (session: Session | undefined) => {
  if (session?.id === MAIN_THREAD_ID) return "Everything"
  const metaTitle = session?.meta?.title ? plainTitle(session.meta.title) : ""
  return metaTitle || session?.plainTitle || plainTitle(session?.title) || "New chat"
}


// ============================================================================
// Internal projection engine (single-frame rAF batched, 0 streaming cascades)
// ============================================================================

interface CachedThread {
  readonly window: ChatState["window"]
  readonly entries: readonly EntryRecord[]
  readonly steps?: StepsById
  readonly stream: SessionStream | null
}

const decodeStepOption = Schema.decodeUnknownOption(StepRecordSchema)

function decodeSteps(raw: unknown): StepsById {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  let out: Record<string, StepRecordSchema> | null = null
  for (const [id, value] of Object.entries(raw)) {
    const parsed = Option.getOrUndefined(decodeStepOption(value))
    if (parsed) {
      out ??= {}
      out[id] = parsed
    }
  }
  return out ?? {}
}

function mergeSteps(cached: StepsById | undefined, current: StepsById): StepsById {
  if (!cached) return current
  let merged: Record<string, StepRecordSchema> | null = null
  for (const [id, step] of Object.entries(cached)) {
    if (!(id in current)) {
      merged ??= { ...current }
      merged[id] = step
    }
  }
  return merged ?? current
}

const hotPartialSessions = new Set<string>()

function clearHotPartial(sessionId: string): void {
  if (hotPartialSessions.delete(sessionId)) markChatDirty(sessionId)
}

const WARM_CACHE_MAX = 64
/** Initial thread window painted from cache and prefetched on open (5 pages of 60). */
export const HISTORY_ON_OPEN = 300
const warmCache = new Map<string, CachedThread>()
const idbTailChecked = new Set<string>()
const lastCachedKey = new Map<string, string>()
const chats = new Map<string, ChatState>()
const streams = new Map<string, () => void>()
const streamGenerations = new Map<string, number>()
let streamGenerationSeq = 0
const fresh = new Set<string>()
const readFromMap = new Map<string, number | null>()
const recent: string[] = []
const dirty = new Set<string>()
let flushing = false
let sessionsFromServer = false
let booted = false

const chatOf = (sessionId: string): ChatState => {
  let state = chats.get(sessionId)
  if (!state) chats.set(sessionId, (state = initialChatState))
  return state
}

function statusOfChat(
  session: { readonly busy: boolean; readonly needs?: string | null },
  chat: ChatState | undefined,
): ChatStatus {
  const pending = chat ? pendingSends(chat) : []
  const working =
    session.busy ||
    workingNow(chat ? { run: chat.live?.run, pending } : undefined, isConnected(useAppStore.getState().connection))
  return chatStatus({
    needs: session.needs ?? null,
    working,
    error: chat?.error ?? null,
  })
}

export function samePendingList(a: readonly PendingSend[], b: readonly PendingSend[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (x.id !== y.id || x.status !== y.status || x.text !== y.text || x.sideReply !== y.sideReply || x.midRun !== y.midRun || x.sideReplyDone !== y.sideReplyDone) {
      return false
    }
  }
  return true
}

function rememberWarm(sessionId: string, cached: CachedThread): void {
  if (warmCache.has(sessionId)) warmCache.delete(sessionId)
  warmCache.set(sessionId, cached)
  if (warmCache.size > WARM_CACHE_MAX) {
    const oldest = warmCache.keys().next().value
    if (oldest !== undefined) warmCache.delete(oldest)
  }
}

function cacheThread(sessionId: string): void {
  const chat = chats.get(sessionId)
  if (!chat || chat.live?.run !== undefined) return
  const stream = chat.streamId ? { streamId: chat.streamId, seq: chat.seq } : null
  if (!stream) return // A partial boot paint cannot replace the full persisted thread.
  const window = { hasOlder: chat.window.hasOlder, oldestCursor: chat.entries[0]?.id ?? null }
  const stepCount = Object.keys(chat.steps).length
  const key = `${stream.streamId}:${stream.seq}:${chat.entries.length}:${stepCount}:${window.oldestCursor}:${window.hasOlder}`
  if (lastCachedKey.get(sessionId) === key) return
  lastCachedKey.set(sessionId, key)
  const payload: CachedThread = {
    entries: chat.entries,
    ...(stepCount > 0 ? { steps: chat.steps } : {}),
    stream,
    window,
  }
  rememberWarm(sessionId, payload)
  void idb.appendEntries(sessionId, payload.entries, {
    stream,
    window,
    ...(stepCount > 0 ? { steps: chat.steps } : {}),
  })
}

function ordered(list: readonly Session[]): Session[] {
  return [...list].sort((a, b) => {
    if (a.id === MAIN_THREAD_ID) return -1
    if (b.id === MAIN_THREAD_ID) return 1
    if (a.meta?.pinned && !b.meta?.pinned) return -1
    if (!a.meta?.pinned && b.meta?.pinned) return 1
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
}

function flushChats(): void {
  flushing = false
  if (dirty.size === 0) return
  const ids = Array.from(dirty)
  dirty.clear()

  useAppStore.setState((prev) => {
    let nextCommitted: Record<string, ThreadCommitted> | null = null
    let nextLive: Record<string, ThreadLive> | null = null
    let nextLiveStructure: Record<string, ThreadLiveStructure> | null = null
    let nextSessions: Session[] | null = null

    for (const id of ids) {
      const chat = chats.get(id)
      if (!chat) continue

      const prevC = (nextCommitted ?? prev.committed)[id] ?? EMPTY_COMMITTED
      const prevL = (nextLive ?? prev.live)[id] ?? EMPTY_LIVE
      const prevLS = (nextLiveStructure ?? prev.liveStructure)[id] ?? EMPTY_LIVE_STRUCTURE
      const loaded = fresh.has(id) || chat.entries.length > 0
      const rf = readFromMap.get(id) ?? null
      const nextPending = withAcceptedEdgePrompt(pendingSends(chat), edgeTurns.get(id))
      const hotPartial = hotPartialSessions.has(id)

      // Only allocate a new committed snapshot when committed fields actually changed!
      const cChanged =
        prevC.entries !== chat.entries ||
        prevC.steps !== chat.steps ||
        prevC.placed !== chat.placed ||
        !samePendingList(prevC.pending, nextPending) ||
        prevC.queued !== chat.queued ||
        prevC.error !== chat.error ||
        prevC.loaded !== loaded ||
        prevC.readFrom !== rf ||
        prevC.hasOlder !== chat.window.hasOlder ||
        prevC.hotPartial !== hotPartial

      if (cChanged) {
        nextCommitted ??= { ...prev.committed }
        nextCommitted[id] = {
          entries: chat.entries,
          steps: chat.steps,
          placed: chat.placed,
          pending: nextPending,
          queued: chat.queued,
          error: chat.error,
          loaded,
          readFrom: rf,
          hasOlder: chat.window.hasOlder,
          hotPartial,
        }
      }

      // An edge turn streaming here is drawn as the live run it is, until the server's own state takes over.
      const edgeLive = chat.live?.run === undefined ? edgeLiveOf(id, chat) : null
      const resolvedLive = edgeLive ?? liveView(chat)
      const streamingMsg = chat.streaming.message
      const streamingRev = chat.streaming.rev
      const streamingOutputs = chat.streaming.outputs
      const parting = edgeLive ? null : partingAnswer(chat)
      const runActive = chat.live?.run !== undefined || edgeLive !== null

      const lChanged =
        prevL.live !== resolvedLive ||
        prevL.streaming !== streamingMsg ||
        prevL.streamingRev !== streamingRev ||
        prevL.streamingOutputs !== streamingOutputs ||
        prevL.parting !== parting ||
        prevL.runActive !== runActive

      if (lChanged) {
        nextLive ??= { ...prev.live }
        nextLive[id] = {
          live: resolvedLive,
          streaming: streamingMsg,
          streamingRev,
          streamingOutputs,
          parting,
          runActive,
        }

        const candidateLS: ThreadLiveStructure = {
          live: structuralizeLiveState(resolvedLive),
          parting,
          runActive,
        }
        if (!sameLiveStructure(prevLS, candidateLS)) {
          nextLiveStructure ??= { ...prev.liveStructure }
          nextLiveStructure[id] = candidateLS
        }
      }

      const currentSessions = nextSessions ?? prev.sessions
      const idx = currentSessions.findIndex((s) => s.id === id)
      if (idx >= 0) {
        const s = currentSessions[idx]!
        const busy = runActive || (!fresh.has(id) && chat.live === null && s.busy)
        const nextStatus = statusOfChat({ ...s, busy }, chat)
        if (s.busy !== busy || s.status !== nextStatus) {
          nextSessions ??= [...prev.sessions]
          nextSessions[idx] = { ...s, busy, status: nextStatus }
        }
      }

      if (!runActive && chat.entries.length > 0) cacheThread(id)
    }

    if (!nextCommitted && !nextLive && !nextLiveStructure && !nextSessions) return prev
    return {
      ...(nextCommitted ? { committed: nextCommitted } : {}),
      ...(nextLive ? { live: nextLive } : {}),
      ...(nextLiveStructure ? { liveStructure: nextLiveStructure } : {}),
      ...(nextSessions ? { sessions: nextSessions } : {}),
    }
  })
}

function markChatDirty(sessionId: string): void {
  dirty.add(sessionId)
  if (flushing) return
  flushing = true
  if (typeof document !== "undefined" && document.hidden) {
    queueMicrotask(flushChats)
  } else if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(flushChats)
  } else {
    queueMicrotask(flushChats)
  }
}

export function isThreadWorking(sessionId: string): boolean {
  const s = useAppStore.getState()
  const live = s.live[sessionId]
  const comm = s.committed[sessionId]
  return workingNow(
    live || comm ? { run: live?.live?.run, pending: comm?.pending ?? [] } : undefined,
    isConnected(s.connection),
  )
}

/**
 * The one teardown for a thread: every per-thread registry (stream, chat projection, warm
 * cache, read markers, dirty set), every store slice keyed by it, its persisted thread and
 * any queued outbox sends for it, and the active thread if it was the open one. Bumping the
 * stream generation makes callbacks from the torn-down subscription stale, so a late event
 * from it is ignored instead of resurrecting the thread.
 */
function purgeThread(id: string): void {
  streamGenerations.set(id, ++streamGenerationSeq)
  streams.get(id)?.()
  streams.delete(id)
  chats.delete(id)
  warmCache.delete(id)
  idbTailChecked.delete(id)
  pendingWarmHistory.delete(id)
  pendingRead.delete(id)
  lastCachedKey.delete(id)
  fresh.delete(id)
  readFromMap.delete(id)
  dirty.delete(id)
  const recentAt = recent.indexOf(id)
  if (recentAt >= 0) recent.splice(recentAt, 1)

  useAppStore.setState((prev) => {
    const committed = { ...prev.committed }
    const live = { ...prev.live }
    const liveStructure = { ...prev.liveStructure }
    const answeredAsks = { ...prev.answeredAsks }
    const pendingAsksByThread = { ...prev.pendingAsksByThread }
    const respondingAsksByThread = { ...prev.respondingAsksByThread }
    const pendingOAuthByThread = { ...prev.pendingOAuthByThread }
    const threadModelOverrides = { ...prev.threadModelOverrides }
    const subagentsByParent = { ...prev.subagentsByParent }
    const sidebarSubagentsByParent = { ...prev.sidebarSubagentsByParent }
    const subagentByChildThread: Record<string, SubagentRecord> = {}
    for (const [childId, record] of Object.entries(prev.subagentByChildThread)) {
      if (childId !== id && record.childThreadId !== id && record.parentThreadId !== id) {
        subagentByChildThread[childId] = record
      }
    }
    const subagentParentByChildThread: Record<string, SubagentParentRef> = {}
    for (const [childId, parent] of Object.entries(prev.subagentParentByChildThread)) {
      if (childId !== id && parent.id !== id) subagentParentByChildThread[childId] = parent
    }
    delete committed[id]
    delete live[id]
    delete liveStructure[id]
    delete answeredAsks[id]
    delete pendingAsksByThread[id]
    delete respondingAsksByThread[id]
    delete pendingOAuthByThread[id]
    delete threadModelOverrides[id]
    delete subagentsByParent[id]
    delete sidebarSubagentsByParent[id]
    return {
      sessions: prev.sessions.filter((s) => s.id !== id),
      committed,
      live,
      liveStructure,
      answeredAsks,
      pendingAsksByThread,
      respondingAsksByThread,
      pendingOAuthByThread,
      threadModelOverrides,
      subagentsByParent,
      subagentByChildThread,
      subagentParentByChildThread,
      sidebarSubagentsByParent,
      ...(prev.activeThreadId === id ? { activeThreadId: MAIN_THREAD_ID } : {}),
    }
  })

  void idb.del("threads", id)
  void idb.del("sessions", id)
  outbox = outbox.filter((item) => item.sessionId !== id)
  void (async () => {
    try {
      const items = await idb.all<Outgoing>("outbox")
      for (const item of items) {
        if (item.sessionId === id) void idb.del("outbox", item.id)
      }
    } catch (error) {
      if (!(error instanceof DOMException)) throw error
    }
  })()
}

function touch(sessionId: string): void {
  const at = recent.indexOf(sessionId)
  if (at >= 0) recent.splice(at, 1)
  recent.unshift(sessionId)
  const openId = useAppStore.getState().activeThreadId
  if (streams.size > limits["stream-kept"]) {
    for (let i = recent.length - 1; i >= limits["stream-kept"]; i -= 1) {
      const id = recent[i]!
      if (id === openId || !streams.has(id) || isThreadWorking(id)) continue
      // Evict the whole in-memory thread, not just its subscription: cache it warm first so
      // reopening can restore it, then drop the chat projection and its store slices.
      cacheThread(id)
      streams.get(id)?.()
      streams.delete(id)
      chats.delete(id)
      fresh.delete(id)
      readFromMap.delete(id)
      useAppStore.setState((prev) => {
        if (!prev.committed[id] && !prev.live[id] && !prev.liveStructure[id]) return prev
        const committed = { ...prev.committed }
        const live = { ...prev.live }
        const liveStructure = { ...prev.liveStructure }
        delete committed[id]
        delete live[id]
        delete liveStructure[id]
        return { committed, live, liveStructure }
      })
    }
  }
}

function streamChat(sessionId: string, reset = false): void {
  if (reset) {
    streams.get(sessionId)?.()
    streams.delete(sessionId)
  }
  if (streams.has(sessionId)) return
  const generation = ++streamGenerationSeq
  streamGenerations.set(sessionId, generation)
  // A dynamic payload reads the projection at (re)subscribe time, so a reconnect resumes
  // deltas from the current seq instead of replaying the snapshot the first subscribe saw.
  // Keep forcing a snapshot across failed attempts, then resume from the repaired projection.
  let needsSnapshot = reset
  const payload = () => {
    const c = chats.get(sessionId)
    return !needsSnapshot && c?.streamId && c.seq > 0 ? { sessionId, streamId: c.streamId, seq: c.seq } : { sessionId }
  }
  const unsub = subscribeBackend("chat.subscribe", payload, (ev: ChatEvent) => {
    if (streamGenerations.get(sessionId) !== generation) return
    if (ev.type === "snapshot" || (ev.type === "synced" && (ev.pendingOAuth !== undefined || ev.pendingAsks !== undefined))) {
      if (ev.type === "snapshot") markOnce("first-snapshot")
      const snapshotOAuth = ev.pendingOAuth?.kind === "oauth" ? ev.pendingOAuth : null
      const snapshotAsks = ev.type === "snapshot" ? (ev.pendingAsks ?? EMPTY_PENDING_ASKS) : ev.pendingAsks
      useAppStore.setState((prev) => {
        const pendingOAuthByThread =
          ev.type === "snapshot" || ev.pendingOAuth !== undefined
            ? syncThreadPendingOAuth(prev.pendingOAuthByThread, sessionId, snapshotOAuth)
            : prev.pendingOAuthByThread
        let pendingAsksByThread = prev.pendingAsksByThread
        if (snapshotAsks !== undefined) {
          if (snapshotAsks.length === 0) {
            if (prev.pendingAsksByThread[sessionId] !== undefined) {
              const nextAsks = { ...prev.pendingAsksByThread }
              delete nextAsks[sessionId]
              pendingAsksByThread = nextAsks
            }
          } else {
            pendingAsksByThread = { ...prev.pendingAsksByThread, [sessionId]: snapshotAsks }
          }
        }
        const sessions =
          snapshotOAuth === null && prev.sessions.some((item) => item.id === sessionId && item.needsData != null)
            ? prev.sessions.map((item) => (item.id === sessionId ? { ...item, needsData: null } : item))
            : prev.sessions
        return pendingOAuthByThread === prev.pendingOAuthByThread &&
          pendingAsksByThread === prev.pendingAsksByThread &&
          sessions === prev.sessions
          ? prev
          : { pendingOAuthByThread, pendingAsksByThread, sessions }
      })
    }
    fresh.add(sessionId)
    hotPartialSessions.delete(sessionId)
    const prev = chatOf(sessionId)
    const next = applyServerEvent(prev, ev)
    chats.set(sessionId, next)
    if (ev.type === "snapshot" && !next.stale) needsSnapshot = false
    markChatDirty(sessionId)
    if (ev.type === "snapshot" && warmingHistory.delete(sessionId)) void prefetchHistory(sessionId, HISTORY_ON_WARM)
    if (next.stale && !prev.stale) streamChat(sessionId, true)
  })
  streams.set(sessionId, unsub)
  touch(sessionId)
}

function toSidebarBadges(subagents: readonly SubagentRecord[]): readonly ThreadSubagentBadge[] {
  if (subagents.length === 0) return EMPTY_SIDEBAR_SUBAGENTS
  const active = subagents.filter((s) => s.status === "queued" || s.status === "running")
  const source = active.length > 0 ? active : subagents.slice(-5)
  return source.slice(0, 5).map((s) => ({
    taskId: s.taskId,
    childThreadId: s.childThreadId,
    title: s.title,
    launchIndex: s.launchIndex,
    hue: s.hue,
    status: s.status,
  }))
}

function sortSubagents(list: readonly SubagentRecord[]): readonly SubagentRecord[] {
  return [...list].sort((a, b) => a.launchIndex - b.launchIndex || a.startedAt - b.startedAt)
}

function upsertSubagentRecord(record: SubagentRecord): void {
  useAppStore.setState((prev) => {
    const existing = prev.subagentsByParent[record.parentThreadId] ?? EMPTY_SUBAGENTS
    const idx = existing.findIndex((item) => item.taskId === record.taskId)
    const nextList =
      idx >= 0
        ? sortSubagents(existing.map((item, i) => (i === idx ? record : item)))
        : sortSubagents([...existing, record])
    const nextByParent = { ...prev.subagentsByParent, [record.parentThreadId]: nextList }
    const nextByChild = { ...prev.subagentByChildThread, [record.childThreadId]: record }
    const nextSidebar = {
      ...prev.sidebarSubagentsByParent,
      [record.parentThreadId]: toSidebarBadges(nextList),
    }
    const parentSession = prev.sessions.find((s) => s.id === record.parentThreadId)
    const nextParents =
      parentSession && !prev.subagentParentByChildThread[record.childThreadId]
        ? {
            ...prev.subagentParentByChildThread,
            [record.childThreadId]: {
              id: record.parentThreadId,
              title: titleOf(parentSession),
            },
          }
        : prev.subagentParentByChildThread
    return {
      subagentsByParent: nextByParent,
      subagentByChildThread: nextByChild,
      subagentParentByChildThread: nextParents,
      sidebarSubagentsByParent: nextSidebar,
    }
  })
}

function applySubagentBatch(
  subagents: readonly SubagentRecord[],
  parentForThread?: { readonly childThreadId: string; readonly parent: SubagentParentRef | null },
  explicitParentId?: string,
): void {
  useAppStore.setState((prev) => {
    const grouped = new Map<string, SubagentRecord[]>()
    for (const sub of subagents) {
      let bucket = grouped.get(sub.parentThreadId)
      if (!bucket) {
        bucket = []
        grouped.set(sub.parentThreadId, bucket)
      }
      bucket.push(sub)
    }
    if (explicitParentId && !grouped.has(explicitParentId)) {
      grouped.set(explicitParentId, [])
    }

    let changed = false
    const nextByParent = { ...prev.subagentsByParent }
    const nextByChild = { ...prev.subagentByChildThread }
    const nextSidebar = { ...prev.sidebarSubagentsByParent }
    const nextParents = { ...prev.subagentParentByChildThread }

    for (const [parentId, list] of grouped) {
      // Merge per taskId instead of replacing the parent's list: a partial batch (one
      // subagent updated) must not drop its siblings, and a stale record must not
      // overwrite a newer one already held for the same task.
      const prevList = prev.subagentsByParent[parentId]
      const byTask = new Map<string, SubagentRecord>()
      for (const existing of prevList ?? EMPTY_SUBAGENTS) {
        byTask.set(existing.taskId, existing)
      }
      for (const sub of list) {
        const held = byTask.get(sub.taskId)
        if (!held || sub.updatedAt >= held.updatedAt) byTask.set(sub.taskId, sub)
      }
      const sorted = byTask.size === 0 ? EMPTY_SUBAGENTS : sortSubagents([...byTask.values()])
      const unchanged =
        prevList !== undefined &&
        prevList.length === sorted.length &&
        prevList.every((item, i) => {
          const nextItem = sorted[i]!
          return (
            item.taskId === nextItem.taskId &&
            item.status === nextItem.status &&
            item.updatedAt === nextItem.updatedAt &&
            item.label === nextItem.label &&
            item.childThreadId === nextItem.childThreadId
          )
        })
      if (!unchanged) {
        changed = true
        nextByParent[parentId] = sorted
        nextSidebar[parentId] = sorted.length === 0 ? [] : toSidebarBadges(sorted)
      }
      const parentSession = prev.sessions.find((s) => s.id === parentId)
      for (const sub of sorted) {
        const prevChild = nextByChild[sub.childThreadId]
        if (!prevChild || prevChild.updatedAt !== sub.updatedAt || prevChild.status !== sub.status) {
          changed = true
          nextByChild[sub.childThreadId] = sub
        }
        if (parentSession && !nextParents[sub.childThreadId]) {
          changed = true
          nextParents[sub.childThreadId] = {
            id: parentId,
            title: titleOf(parentSession),
          }
        }
      }
    }

    if (parentForThread?.parent) {
      const prevParent = nextParents[parentForThread.childThreadId]
      if (!prevParent || prevParent.id !== parentForThread.parent.id || prevParent.title !== parentForThread.parent.title) {
        changed = true
        nextParents[parentForThread.childThreadId] = parentForThread.parent
      }
    }

    if (!changed) return prev

    return {
      subagentsByParent: nextByParent,
      subagentByChildThread: nextByChild,
      subagentParentByChildThread: nextParents,
      sidebarSubagentsByParent: nextSidebar,
    }
  })
}

async function hydrateThreadSubagents(sessionId: string): Promise<void> {
  if (!isBackendConnected()) return
  try {
    const res = await callBackend("subagent.list", { parentThreadId: sessionId })
    applySubagentBatch(
      res.subagents,
      res.parent ? { childThreadId: sessionId, parent: res.parent } : undefined,
      sessionId,
    )
    if (res.parent) {
      const childRes = await callBackend("subagent.list", { childThreadId: sessionId })
      applySubagentBatch(
        childRes.subagents,
        childRes.parent ? { childThreadId: sessionId, parent: childRes.parent } : undefined,
      )
    }
  } catch (error) {
    if (!Schema.is(RequestError)(error)) throw error
  }
}

function newestEntryTimestamp(entries: readonly EntryRecord[]): number {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const model = entries[i]?.model
    if (!model) continue
    for (let j = model.length - 1; j >= 0; j -= 1) {
      const ts = model[j]?.timestamp
      if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) return ts
    }
  }
  return 0
}

/**
 * Combines a cached thread with what is already in memory. Never lets a strictly older disk cache overwrite
 * or regress a newer in-memory stream/tail; when both are on the same stream and compatible, preserves the
 * older prefix and newer trailing entries and prefers the newest stream cursor so chat.subscribe resumes with
 * deltas instead of a full snapshot.
 */
function mergeCachedThread(sessionId: string, cached: CachedThread): void {
  const cur = chatOf(sessionId)
  const curEntries = cur.entries
  const cachedEntries = cached.entries
  if (cachedEntries.length === 0) return
  if (curEntries.length === 0) {
    adoptCachedThread(sessionId, cached)
    return
  }

  const curStream: SessionStream | null = cur.streamId ? { streamId: cur.streamId, seq: cur.seq } : null
  if (
    curStream !== null &&
    cached.stream !== null &&
    cached.stream.streamId === curStream.streamId &&
    cached.stream.seq < curStream.seq
  ) {
    // Disk is strictly older than memory: reject the stale cache and rewrite disk from memory.
    cacheThread(sessionId)
    return
  }

  const curById = new Map<string, number>()
  for (let i = 0; i < curEntries.length; i += 1) curById.set(curEntries[i]!.id, i)
  let cachedAt = -1
  let curAt = -1
  for (let i = 0; i < cachedEntries.length; i += 1) {
    const at = curById.get(cachedEntries[i]!.id)
    if (at !== undefined) {
      cachedAt = i
      curAt = at
      break
    }
  }

  if (cachedAt < 0) {
    // Disjoint histories: a live, stream-backed, or strictly newer in-memory tail must never be replaced
    // by an older cached snapshot regardless of entry count.
    if (
      curStream !== null ||
      fresh.has(sessionId) ||
      newestEntryTimestamp(curEntries) > newestEntryTimestamp(cachedEntries) ||
      curEntries.length >= cachedEntries.length
    ) {
      return
    }
    replaceCachedThread(sessionId, cached, false)
    return
  }

  let run = 0
  while (
    cachedAt + run < cachedEntries.length &&
    curAt + run < curEntries.length &&
    cachedEntries[cachedAt + run]!.id === curEntries[curAt + run]!.id
  ) {
    run += 1
  }

  const useCachedPrefix = cachedAt > 0 && (curAt === 0 || cachedAt >= curAt)
  const prefix =
    cachedAt > 0 || curAt > 0
      ? useCachedPrefix
        ? cachedEntries.slice(0, cachedAt)
        : curEntries.slice(0, curAt)
      : []
  // The hot suffix is intentionally lossy (images and large tool bodies omitted).
  // Restore full records by ID, without overwriting a live turn that raced the read.
  const useDiskOverlap =
    cachedEntries !== curEntries &&
    !fresh.has(sessionId) &&
    (!curStream || (cached.stream?.streamId === curStream.streamId && cached.stream.seq >= curStream.seq))
  const tailEntries = useDiskOverlap
    ? [...cachedEntries.slice(cachedAt, cachedAt + run), ...curEntries.slice(curAt + run)]
    : curEntries.slice(curAt)
  let entries: readonly EntryRecord[]
  if (!useDiskOverlap && prefix.length === 0 && curAt === 0) {
    entries = curEntries
  } else {
    entries = [...prefix, ...tailEntries]
  }
  // If the in-memory view stopped at the overlap while the cached copy has newer entries after it, keep them.
  if (curAt + run >= curEntries.length && cachedAt + run < cachedEntries.length) {
    entries = [...entries, ...cachedEntries.slice(cachedAt + run)]
  }

  const startWindow =
    entries === curEntries
      ? cur.window
      : useCachedPrefix || (useDiskOverlap && curAt === 0)
        ? cached.window
        : cur.window
  const nextWindow =
    startWindow.oldestCursor === (entries[0]?.id ?? null)
      ? startWindow
      : { hasOlder: startWindow.hasOlder, oldestCursor: entries[0]?.id ?? null }

  let stream = cached.stream
  if (curStream && (!stream || stream.streamId !== curStream.streamId || curStream.seq >= stream.seq)) {
    stream = curStream
  }
  const streamId = stream?.streamId ?? cur.streamId
  const seq = stream?.seq ?? cur.seq
  const steps = mergeSteps(cached.steps, cur.steps)
  const changed =
    entries !== curEntries ||
    steps !== cur.steps ||
    nextWindow !== cur.window ||
    streamId !== cur.streamId ||
    seq !== cur.seq
  rememberWarm(sessionId, { entries, ...(Object.keys(steps).length > 0 ? { steps } : {}), window: nextWindow, stream })
  if (!changed) return
  chats.set(sessionId, {
    ...cur,
    entries,
    steps,
    window: nextWindow,
    streamId,
    seq,
  })
  markChatDirty(sessionId)
}

/** Paints a thread from memory, or from its IndexedDB cache, while the stream catches up. */
function paintCachedThread(sessionId: string): void {
  const warm = warmCache.get(sessionId)
  if (warm) {
    adoptCachedThread(sessionId, warm)
    if (!warm.window.hasOlder || idbTailChecked.has(sessionId)) return
  }
  if (idbTailChecked.has(sessionId)) return
  idbTailChecked.add(sessionId)
  void idb.getThreadTail<unknown>(sessionId).then(({ meta, entries: raw }) => {
    const entries = decodeEach(EntrySchema)(raw).items
    if (entries.length > 0) {
      const complete = entries.length >= (meta?.count ?? entries.length)
      const steps = decodeSteps(meta?.steps)
      const cached: CachedThread = {
        entries,
        ...(Object.keys(steps).length > 0 ? { steps } : {}),
        stream: complete ? (meta?.stream ?? null) : null,
        window: { hasOlder: !complete || meta?.window?.hasOlder === true, oldestCursor: entries[0]?.id ?? null },
      }
      adoptCachedThread(sessionId, cached)
    }
    clearHotPartial(sessionId)
  })
}

function adoptCachedThread(
  sessionId: string,
  cached: CachedThread,
  flushNow = false,
): void {
  if (cached.entries.length === 0) return
  const cur = chatOf(sessionId)
  if (cur.entries.length > 0) {
    mergeCachedThread(sessionId, cached)
    if (flushNow && dirty.has(sessionId)) {
      flushChats()
    }
    return
  }
  replaceCachedThread(sessionId, cached, flushNow)
}

function replaceCachedThread(sessionId: string, cached: CachedThread, flushNow: boolean): void {
  const cur = chatOf(sessionId)
  const curStream: SessionStream | null = cur.streamId ? { streamId: cur.streamId, seq: cur.seq } : null
  let stream = cached.stream
  if (curStream && (!stream || curStream.streamId !== stream.streamId || curStream.seq >= stream.seq)) {
    stream = curStream
  }
  const entries = cached.entries
  const steps = mergeSteps(cached.steps, cur.steps)
  const window = cached.window
  chats.set(sessionId, {
    ...cur,
    entries,
    steps,
    window,
    streamId: stream?.streamId ?? cur.streamId,
    seq: stream?.seq ?? cur.seq,
  })
  rememberWarm(sessionId, { entries, ...(Object.keys(steps).length > 0 ? { steps } : {}), window, stream })
  if (flushNow) {
    dirty.add(sessionId)
    flushChats()
  } else {
    markChatDirty(sessionId)
  }
}

/**
 * Synchronously adopts compact cached entries for the active thread from the synchronous hot snapshot so
 * Frame 0 has something to paint; IndexedDB's fuller tail is merged on top as soon as it loads.
 */
export function getThreadStreamCursor(sessionId: string): SessionStream | null {
  const chat = chats.get(sessionId)
  return chat?.streamId ? { streamId: chat.streamId, seq: chat.seq } : null
}

export function hydrateHotThread(
  sessionId: string,
  rawEntries: readonly unknown[],
  opts?: {
    readonly hasOlder?: boolean
    readonly stream?: SessionStream | null
    readonly steps?: Readonly<Record<string, unknown>>
  },
): void {
  if (!sessionId || !sessionId.trim()) return
  if (chats.get(sessionId)?.entries.length) return
  const entries = decodeEach(EntrySchema)(rawEntries).items
  if (entries.length === 0) return
  const steps = decodeSteps(opts?.steps)
  const stream = opts?.stream ?? null
  if (opts?.hasOlder === true && stream === null) {
    hotPartialSessions.add(sessionId)
  }
  const cached: CachedThread = {
    entries,
    ...(Object.keys(steps).length > 0 ? { steps } : {}),
    stream,
    window: { hasOlder: opts?.hasOlder === true, oldestCursor: entries[0]?.id ?? null },
  }
  rememberWarm(sessionId, cached)
  adoptCachedThread(sessionId, cached, true)
}

export function openThread(sessionId: string): void {
  if (!sessionId || typeof sessionId !== "string" || !sessionId.trim()) return
  useAppStore.setState({ activeThreadId: sessionId })
  paintCachedThread(sessionId)
  streamChat(sessionId)
  markRead(sessionId)
  void hydrateThreadSubagents(sessionId)
}

/** History a hovered or focused chat loads before it is opened: a page past its window, so its first scroll up is local. */
const HISTORY_ON_WARM = 120
const warmingHistory = new Set<string>()
const pendingWarmHistory = new Set<string>()
const pendingRead = new Set<string>()

export function warmThread(sessionId: string): void {
  if (!sessionId || typeof sessionId !== "string" || !sessionId.trim()) return
  paintCachedThread(sessionId)
  const chat = chats.get(sessionId)
  const streamed = streams.has(sessionId)
  if (chat?.streamId) {
    if (isBackendConnected()) void prefetchHistory(sessionId, HISTORY_ON_WARM)
    else pendingWarmHistory.add(sessionId)
  }
  if (streamed) {
    if (!chat?.streamId) warmingHistory.add(sessionId)
    return
  }
  // Hover/peek warm is background work: keep a bounded set of warm subscriptions so sweeping the
  // sidebar cannot fire a fresh chat.subscribe snapshot for every row crossed.
  const active = useAppStore.getState().activeThreadId
  if (sessionId !== active && !isThreadWorking(sessionId) && streams.size >= limits["prefetch-chats"]) return
  if (!chat?.streamId) warmingHistory.add(sessionId)
  streamChat(sessionId)
}

function markRead(sessionId: string): void {
  const session = useAppStore.getState().sessions.find((s) => s.id === sessionId)
  if (!session?.meta?.unread) return
  if (useAppStore.getState().activeThreadId !== sessionId) return
  if (typeof document !== "undefined" && document.hidden) return
  if (!isBackendConnected()) {
    pendingRead.add(sessionId)
    return
  }
  void callBackend("thread.read", { threadId: sessionId, at: Date.now() }).catch(unless(isRequestError))
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    const visible = document.visibilityState ? document.visibilityState === "visible" : !document.hidden
    if (visible && !document.hidden) markRead(useAppStore.getState().activeThreadId)
  })
}

// ============================================================================
// Effect v4 serialized session list refresh + outbox
// ============================================================================

let listHandle: FiberHandle.FiberHandle<void, never> | undefined
const listFiberHandle = (): FiberHandle.FiberHandle<void, never> => {
  listHandle ??= runtime.runSync(
    Effect.flatMap(Scope.make(), (scope) =>
      Effect.provideService(FiberHandle.make<void, never>(), Scope.Scope, scope),
    ),
  )
  return listHandle
}
const LIST_RETRY = Schedule.min([
  Schedule.exponential("1 second"),
  Schedule.spaced("30 seconds"),
]).pipe(Schedule.jittered)

const toRequestError = (cause: unknown): RequestError =>
  Schema.is(RequestError)(cause)
    ? cause
    : new RequestError({ code: "failed", message: cause instanceof Error ? cause.message : String(cause) })

const fetchSessionsOnce: Effect.Effect<void, RequestError> = Effect.gen(function* () {
  const asked = yield* Clock.currentTimeMillis
  const list = yield* Effect.tryPromise({
    try: () => callBackend("session.list", {}),
    catch: toRequestError,
  })
  const fromServer: Session[] = list.threads.map((session) => ({
    ...session,
    busy: Boolean(session.busy),
    status: "idle" as const,
    plainTitle: plainTitle(session.title),
    meta: { ...noMeta, ...session.meta },
  }))
  sessionsFromServer = true

  const drifted: string[] = []
  for (const session of fromServer) {
    if (!session.busy && chats.get(session.id)?.live?.run !== undefined) {
      drifted.push(session.id)
    }
  }

  const prevSessions = useAppStore.getState().sessions
  const merged = ordered(
    mergeSessions(fromServer, prevSessions, asked, (id) => {
      const chat = chats.get(id)
      return chat ? pendingSends(chat).length > 0 : false
    }),
  ).map((session) => ({
    ...session,
    status: statusOfChat(session, chats.get(session.id)),
  }))

  useAppStore.setState((prev) => {
    // Refresh sidebar badges from the server rows and drop entries for parents the
    // server no longer lists, so a finished subagent's badge cannot linger stale.
    const mergedIds = new Set(merged.map((s) => s.id))
    const sidebarSubagentsByParent: Record<string, readonly ThreadSubagentBadge[]> = {}
    for (const [parentId, badges] of Object.entries(prev.sidebarSubagentsByParent)) {
      if (mergedIds.has(parentId)) sidebarSubagentsByParent[parentId] = badges
    }
    for (const session of merged) {
      if (session.subagents !== undefined) {
        if (session.subagents.length > 0) sidebarSubagentsByParent[session.id] = session.subagents
        else delete sidebarSubagentsByParent[session.id]
      }
    }
    let pendingOAuthByThread = prev.pendingOAuthByThread
    for (const session of fromServer) {
      pendingOAuthByThread = syncThreadPendingOAuth(
        pendingOAuthByThread,
        session.id,
        session.needs && session.needsData?.kind === "oauth" ? session.needsData : null,
      )
    }
    return {
      sessions: merged,
      sessionsLoaded: true,
      ...(list.mainMeta !== undefined ? { mainMeta: list.mainMeta ? { ...noMeta, ...list.mainMeta } : null } : {}),
      sidebarSubagentsByParent,
      ...(pendingOAuthByThread !== prev.pendingOAuthByThread ? { pendingOAuthByThread } : {}),
    }
  })
  const persistedMainMeta =
    list.mainMeta !== undefined ? (list.mainMeta ? { ...noMeta, ...list.mainMeta } : null) : undefined
  void idb.putSessions(merged, undefined, persistedMainMeta)
  for (const sessionId of drifted) streamChat(sessionId, true)
})

function refreshSessions(): Promise<void> {
  const withFallback: Effect.Effect<void> = fetchSessionsOnce.pipe(
    Effect.tapError(() =>
      Effect.sync(() => {
        if (useAppStore.getState().sessions.length > 0) {
          useAppStore.setState({ sessionsLoaded: true })
        }
      }),
    ),
    Effect.retry(LIST_RETRY),
    Effect.ignore,
  )
  // Latest wins: FiberHandle interrupts any previous refresh when a newer one starts.
  return runtime.runPromise(
    FiberHandle.run(listFiberHandle(), withFallback).pipe(
      Effect.flatMap((fiber) => Fiber.await(fiber)),
      Effect.asVoid,
    ),
  )
}

function setMeta(threadId: string, patch: Partial<ThreadMeta>): void {
  useAppStore.setState((prev) => {
    if (threadId === MAIN_THREAD_ID) {
      const nextMainMeta = { ...(prev.mainMeta ?? noMeta), ...patch }
      void idb.put("meta", "mainMeta", nextMainMeta)
      return { mainMeta: nextMainMeta }
    }
    const idx = prev.sessions.findIndex((s) => s.id === threadId)
    if (idx < 0) return prev
    const next = [...prev.sessions]
    const current = next[idx]!
    next[idx] = { ...current, meta: { ...current.meta, ...patch } }
    return { sessions: ordered(next) }
  })
}

export function handleAppEvent(ev: AppEvent): void {
  switch (ev.event) {
    case "thread.meta":
      setMeta(ev.payload.threadId, ev.payload.meta)
      markRead(ev.payload.threadId)
      return
    case "thread.created":
      void refreshSessions()
      return
    case "domain.changed": {
      const { domain, action, id } = ev.payload
      if (domain !== "threads") return
      if (action === "delete" && id) {
        purgeThread(id)
        return
      }
      if (!id || action === "refresh" || !useAppStore.getState().sessions.some((s) => s.id === id)) {
        void refreshSessions()
      }
      return
    }
    case "session.needs": {
      const { sessionId, needs, needsKind, needsData, pendingAsks } = ev.payload
      if (
        sessionId !== MAIN_THREAD_ID &&
        !useAppStore.getState().sessions.some((s) => s.id === sessionId)
      ) {
        void refreshSessions()
      }
      const nextOAuth = needs && needsData?.kind === "oauth" ? needsData : null
      const nextPendingAsks = needs ? (pendingAsks ?? []) : []
      useAppStore.setState((prev) => {
        const pendingOAuthByThread = syncThreadPendingOAuth(
          prev.pendingOAuthByThread,
          sessionId,
          nextOAuth,
        )
        let pendingAsksByThread = prev.pendingAsksByThread
        if (nextPendingAsks.length > 0) {
          pendingAsksByThread = { ...prev.pendingAsksByThread, [sessionId]: nextPendingAsks }
        } else if (prev.pendingAsksByThread[sessionId] !== undefined) {
          const copy = { ...prev.pendingAsksByThread }
          delete copy[sessionId]
          pendingAsksByThread = copy
        }
        // Clear stale optimistic answeredAsks once the server confirms no asks remain.
        let answeredAsks = prev.answeredAsks
        if (!needs && prev.answeredAsks[sessionId] !== undefined) {
          const copy = { ...prev.answeredAsks }
          delete copy[sessionId]
          answeredAsks = copy
        }
        const idx = prev.sessions.findIndex((s) => s.id === sessionId)
        if (idx < 0) {
          return pendingOAuthByThread === prev.pendingOAuthByThread &&
            pendingAsksByThread === prev.pendingAsksByThread &&
            answeredAsks === prev.answeredAsks
            ? prev
            : { pendingOAuthByThread, pendingAsksByThread, answeredAsks }
        }
        const next = [...prev.sessions]
        const cur = next[idx]!
        const updated = { ...cur, needs, needsKind, needsData: needsData ?? null }
        next[idx] = { ...updated, status: statusOfChat(updated, chats.get(sessionId)) }
        return {
          sessions: next,
          ...(pendingOAuthByThread !== prev.pendingOAuthByThread ? { pendingOAuthByThread } : {}),
          ...(pendingAsksByThread !== prev.pendingAsksByThread ? { pendingAsksByThread } : {}),
          ...(answeredAsks !== prev.answeredAsks ? { answeredAsks } : {}),
        }
      })
      return
    }
    case "session.status": {
      const { sessionId, busy, failure, failureHint } = ev.payload
      if (!useAppStore.getState().sessions.some((s) => s.id === sessionId)) void refreshSessions()
      const driftedIdle = !busy && chats.get(sessionId)?.live?.run !== undefined
      useAppStore.setState((prev) => {
        const idx = prev.sessions.findIndex((s) => s.id === sessionId)
        if (idx < 0) return prev
        const next = [...prev.sessions]
        const cur = next[idx]!
        const updated = { ...cur, busy }
        next[idx] = { ...updated, status: statusOfChat(updated, chats.get(sessionId)) }
        return { sessions: next }
      })
      if (driftedIdle) {
        streamChat(sessionId, true)
      } else if (busy && useAppStore.getState().activeThreadId === sessionId && !streams.has(sessionId)) {
        streamChat(sessionId)
      }
      if (!busy) {
        markRead(sessionId)
        void refreshSessions()
        if (failure && failure.reason !== "aborted") {
          const named = titleOf(useAppStore.getState().sessions.find((s) => s.id === sessionId))
          pushAppToast({
            type: "error",
            title: `Run failed in ${named}`,
            description: failureHint ?? failure.detail ?? failure.reason,
          })
        }
      }
      return
    }
    case "session.error": {
      const { sessionId, error } = ev.payload
      const named = titleOf(useAppStore.getState().sessions.find((s) => s.id === sessionId))
      pushAppToast({ type: "error", title: named, description: error })
      chats.set(sessionId, { ...chatOf(sessionId), error })
      markChatDirty(sessionId)
      return
    }
    case "thread.deleted": {
      const p = ev.payload as { threadIds?: readonly string[] } | null
      if (Array.isArray(p?.threadIds)) {
        for (const id of p.threadIds) {
          if (typeof id === "string" && id) purgeThread(id)
        }
      }
      return
    }
    case "channel.inbox": {
      const item = ev.payload as ChannelInboxNotification | null
      if (!item || typeof item.id !== "string") return
      useAppStore.setState((prev) => {
        const deduped = [item, ...prev.channelInbox.filter((existing) => existing.id !== item.id)].slice(0, 50)
        return {
          channelInbox: deduped,
          unreadInboxCount: prev.unreadInboxCount + 1,
        }
      })
      const from = item.payload?.fromTitle || "Another chat"
      const prefix =
        item.kind === "failure"
          ? `Error in ${from}`
          : item.kind === "reply"
            ? `Reply from ${from}`
            : item.kind === "mention"
              ? `${from} mentioned Yuki`
              : `Update from ${from}`
      pushAppToast({
        type: item.kind === "failure" ? "warning" : "info",
        title: prefix,
        description: (item.payload?.text ?? "").slice(0, 140),
      })
      return
    }
    case "notification.push": {
      const p = ev.payload as { title?: string; body?: string; urgency?: string } | null
      if (p?.title) {
        pushAppToast({
          type: p.urgency === "urgent" ? "warning" : "info",
          title: p.title,
          ...(p.body ? { description: p.body } : {}),
        })
      }
      return
    }
    case "subagent.updated":
      upsertSubagentRecord(ev.payload)
      return
    // mcp.failure is handled by live-sync.ts (single owner, avoids duplicate toasts).
  }
}

/** The store's reaction to the connection phase, called by the LiveSync service. */
export function onConnectionPhase(connection: ConnectionPhase): void {
  useAppStore.setState({ connection })
  if (!isConnected(connection)) {
    Latch.closeUnsafe(connectionLatch)
    return
  }
  Latch.openUnsafe(connectionLatch)
  if (pendingWarmHistory.size > 0) {
    const ids = [...pendingWarmHistory]
    pendingWarmHistory.clear()
    for (const id of ids) void prefetchHistory(id, HISTORY_ON_WARM)
  }
  if (pendingRead.size > 0) {
    const ids = [...pendingRead]
    pendingRead.clear()
    for (const id of ids) markRead(id)
  }
  if (!useAppStore.getState().owner) {
    void callBackend("owner.get", {})
      .then((owner) => useAppStore.setState({ owner }))
      .catch(unless(isRequestError))
  }
  void drainOutbox()
}

export function onAppEventsLive(): void {
  void refreshSessions()
  void hydrateThreadSubagents(useAppStore.getState().activeThreadId)
}

const loadingOlder = new Map<string, Promise<void>>()
/** How long a history page takes from this backend right now (moving average); the transcript paces prefetch by it. */
let historyPageEwmaMs = 400
export const historyPageMs = (): number => historyPageEwmaMs

/** Prepends the next page of history before the loaded window (C4's chat.history); one page in flight per chat. */
function loadOlder(sessionId: string): Promise<void> {
  const inFlight = loadingOlder.get(sessionId)
  if (inFlight) return inFlight
  const current = chatOf(sessionId)
  const before = olderCursor(current)
  if (before === null) return Promise.resolve()
  const startedAt = performance.now()
  const page = callBackend("chat.history", { sessionId, before, limit: 60 })
    .then((older) => {
      historyPageEwmaMs = historyPageEwmaMs * 0.7 + (performance.now() - startedAt) * 0.3
      const chat = chats.get(sessionId)
      if (!chat || chat.streamId !== current.streamId || olderCursor(chat) !== before) return
      chats.set(sessionId, applyLocalEvent(chat, { type: "older", ...older }))
      markChatDirty(sessionId)
    })
    .finally(() => loadingOlder.delete(sessionId))
  loadingOlder.set(sessionId, page)
  return page
}

/**
 * Loads history ahead of the reader until `loaded` entries are in memory or the chat's start is: scrolling up then
 * never meets the edge of what is loaded. Stops quietly when the backend can't answer; scrolling asks again.
 */
export async function prefetchHistory(sessionId: string, loaded: number): Promise<void> {
  while (isBackendConnected() && olderCursor(chatOf(sessionId)) !== null && chatOf(sessionId).entries.length < loaded) {
    const before = chatOf(sessionId).entries.length
    const ok = await loadOlder(sessionId).then(
      () => true,
      (error: unknown) => {
        if (isRequestError(error)) return false
        throw error
      },
    )
    if (!ok || chatOf(sessionId).entries.length === before) return
  }
}

/** Replaces an entry whose tool bodies the snapshot left out with its full version (C4's chat.toolOutput). */
export async function expandToolOutput(sessionId: string, entryId: string): Promise<void> {
  const { entry } = await callBackend("chat.toolOutput", { sessionId, entryId })
  if (!chats.has(sessionId)) return
  chats.set(sessionId, applyLocalEvent(chatOf(sessionId), { type: "toolOutput", entry }))
  markChatDirty(sessionId)
}

// ============================================================================
// Mutations (Send, Abort, Queue, Ask, Channel CRUD)
// ============================================================================

const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]

function parseThinkingLevel(value: string | undefined): ThinkingLevel | undefined {
  if (!value) return undefined
  return VALID_THINKING_LEVELS.find((level) => level === value)
}

/** Sends not yet received by the backend, oldest first. IndexedDB mirrors it so a reload resends them. */
let outbox: readonly Outgoing[] = []
const detached = new Set<string>()
let draining = false
const RESEND_AFTER_MS = 1_000
const connectionLatch = Latch.makeUnsafe(false)
const edgeSendBridge = createEdgeSendBridge({ baseUrl: "" })

/**
 * Edge turns this tab is streaming, by session: the run id they are drawn under and their finished tool calls. The
 * server logs no run for an edge turn until its slice commits, so the transcript draws one from here meanwhile.
 */
const edgeTurns = new Map<string, EdgeTurn>()

interface EdgeTurn {
  readonly operationId: string
  /** The chat's last entry when the turn began: a different one means the turn's own slice has landed. */
  readonly lastEntryId: string | undefined
  readonly done: Set<string>
  /** The edge loop has answered: the prompt is taken, no longer on its way. */
  accepted: boolean
  cache?: { readonly message: unknown; readonly done: number; readonly landed: boolean; readonly live: LiveState }
}

/** Once the edge loop streams, its prompt is placed: it stops reading "Sending…" while its slice is uncommitted. */
function withAcceptedEdgePrompt(pending: readonly PendingSend[], turn: EdgeTurn | undefined): readonly PendingSend[] {
  if (!turn?.accepted) return pending
  return pending.map((item) => (item.id === turn.operationId && item.status === "sending" ? { ...item, status: "placed" } : item))
}

/** The live run an edge turn is drawn as, the same object while nothing changed (see `edgeLiveState`). */
function edgeLiveOf(sessionId: string, chat: ChatState): LiveState | null {
  const turn = edgeTurns.get(sessionId)
  if (!turn) return null
  const message = chat.streaming.message
  // A committed slice lands the prompt's entry; from then on the run is the one the entries open.
  const landed = chat.entries.at(-1)?.id !== turn.lastEntryId
  if (turn.cache && turn.cache.message === message && turn.cache.done === turn.done.size && turn.cache.landed === landed) return turn.cache.live
  const live = edgeLiveState(landed ? `edge-turn:${turn.operationId}` : `${EDGE_TURN_PREFIX}${turn.operationId}`, message, turn.done)
  turn.cache = { message, done: turn.done.size, landed, live }
  return live
}

const settleOutgoing = (item: Outgoing) => {
  outbox = outbox.filter((queued) => queued.id !== item.id)
  void idb.del("outbox", item.id)
}

async function deliverOutgoing(item: Outgoing): Promise<"settled" | "resend"> {
  try {
    const override = useAppStore.getState().threadModelOverrides[item.sessionId]
    const model = item.model ?? override?.model
    const thinkingLevel = parseThinkingLevel(item.thinkingLevel ?? override?.thinkingLevel)
    const currentChat = chatOf(item.sessionId)
    const pendingCount = useAppStore.getState().pendingAsksByThread[item.sessionId]?.length ?? 0
    if (isChatEligibleForEdgeStream(currentChat, pendingCount) && !edgeSendBridge.isStreaming(item.sessionId)) {
      const edgeTurn: EdgeTurn = { operationId: item.id, lastEntryId: currentChat.entries.at(-1)?.id, done: new Set<string>(), accepted: false }
      edgeTurns.set(item.sessionId, edgeTurn)
      markChatDirty(item.sessionId)
      const edgeOutcome = await edgeSendBridge.send({
        sessionId: item.sessionId,
        text: item.text,
        operationId: item.id,
        ...(model ? { model } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        timestamp: item.at,
        onMessage: (message) => {
          edgeTurn.accepted = true
          const liveChat = chatOf(item.sessionId)
          chats.set(item.sessionId, {
            ...liveChat,
            streaming: {
              ...liveChat.streaming,
              rev: liveChat.streaming.rev + 1,
              message,
            },
          })
          markChatDirty(item.sessionId)
        },
        onToolResult: (toolCallId) => {
          edgeTurn.done.add(toolCallId)
          markChatDirty(item.sessionId)
        },
      }).finally(() => {
        if (edgeTurns.get(item.sessionId) === edgeTurn) edgeTurns.delete(item.sessionId)
        markChatDirty(item.sessionId)
      })
      if (edgeOutcome.kind === "completed" || edgeOutcome.alreadyExecuted) {
        if (chats.has(item.sessionId)) {
          chats.set(item.sessionId, applyLocalEvent(chatOf(item.sessionId), { type: "acked", operationId: item.id }))
          markChatDirty(item.sessionId)
        }
        settleOutgoing(item)
        streamChat(item.sessionId, true)
        void refreshSessions()
        return "settled"
      }
    }
    const res = await callBackend("chat.send", {
      sessionId: item.sessionId,
      text: item.text,
      operationId: item.id,
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
    })
    const entryId =
      res && typeof res === "object" && "entryId" in res && typeof res.entryId === "string"
        ? res.entryId
        : undefined
    if (chats.has(item.sessionId)) {
      chats.set(item.sessionId, applyLocalEvent(chatOf(item.sessionId), { type: "acked", operationId: item.id, entryId }))
      markChatDirty(item.sessionId)
    }
    settleOutgoing(item)
    return "settled"
  } catch (err) {
    if (Schema.is(RequestError)(err) && err.code === "disconnected") return "resend"
    const msg = err instanceof Error ? err.message : String(err)
    if (chats.has(item.sessionId)) {
      chats.set(
        item.sessionId,
        applyLocalEvent(chatOf(item.sessionId), { type: "failed", operationId: item.id, error: msg }),
      )
      markChatDirty(item.sessionId)
    }
    settleOutgoing(item)
    // Nothing can answer until a model is connected: say so, and open the place to connect one.
    const unconnected = Schema.is(RequestError)(err) && err.code === "model_not_connected"
    pushAppToast({ type: "error", title: unconnected ? "Connect a model to chat" : "Failed to send message", description: msg })
    // The workspace store is not part of the boot bundle; a refused send is rare enough to load it then.
    if (unconnected) void import("./workspace-store").then(({ useWorkspaceStore }) => useWorkspaceStore.getState().openSettings("models"))
    return "settled"
  }
}

async function drainOutbox(): Promise<void> {
  if (draining) return
  draining = true
  try {
    while (outbox.length > 0) {
      if (!isBackendConnected()) {
        await runtime.runPromise(Latch.await(connectionLatch))
        continue
      }
      const next = outbox.find((item) => !detached.has(item.id))
      if (!next) break
      const pendingCount = useAppStore.getState().pendingAsksByThread[next.sessionId]?.length ?? 0
      const route = outboxRoute({
        eligible: isChatEligibleForEdgeStream(chatOf(next.sessionId), pendingCount),
        streaming: edgeSendBridge.isStreaming(next.sessionId),
        connected: edgeSendBridge.isConnectedStreaming(next.sessionId),
      })
      if (route === "edge") {
        detached.add(next.id)
        void deliverOutgoing(next).then((result) => {
          detached.delete(next.id)
          if (result === "resend") setTimeout(() => void drainOutbox(), RESEND_AFTER_MS)
          else void drainOutbox()
        })
        continue
      }
      if (route === "wait") {
        await runtime.runPromise(Effect.sleep(250))
        continue
      }
      if ((await deliverOutgoing(next)) === "resend") {
        await runtime.runPromise(Effect.sleep(RESEND_AFTER_MS))
      }
    }
  } finally {
    draining = false
  }
}

const queueOutgoing = (item: Outgoing) => {
  if (outbox.some((queued) => queued.id === item.id)) return
  outbox = [...outbox, item].sort((a, b) => a.at - b.at)
}

export async function sendMessage(sessionId: string, text: string): Promise<void> {
  const trimmed = text.trim()
  if (!trimmed) return
  const operationId = crypto.randomUUID()
  const at = Date.now()
  const override = useAppStore.getState().threadModelOverrides[sessionId]
  const item: Outgoing = {
    id: operationId,
    sessionId,
    text: trimmed,
    at,
    ...(override?.model ? { model: override.model } : {}),
    ...(override?.thinkingLevel ? { thinkingLevel: override.thinkingLevel } : {}),
  }
  chats.set(sessionId, applyLocalEvent(chatOf(sessionId), { type: "send", operationId, text: trimmed, at }))
  markChatDirty(sessionId)
  streamChat(sessionId)
  queueOutgoing(item)
  void idb.putOutbox(item.id, item)
  void drainOutbox()
}

export async function abortThread(sessionId: string): Promise<void> {
  const abortedEdge = edgeSendBridge.abortSession(sessionId)
  const current = chatOf(sessionId)
  if (current.live?.run !== undefined || abortedEdge) {
    chats.set(sessionId, applyLocalEvent(current, { type: "abort" }))
    markChatDirty(sessionId)
  }
  if (abortedEdge) {
    void callBackend("chat.abort", { sessionId }).catch(() => undefined)
    streamChat(sessionId, true)
    void refreshSessions()
    return
  }
  try {
    const res = await callBackend("chat.abort", { sessionId })
    if (!res.aborted) {
      streamChat(sessionId, true)
      void refreshSessions()
    }
  } catch {
    streamChat(sessionId, true)
    void refreshSessions()
  }
}

export async function stopSubagent(taskId: string): Promise<boolean> {
  try {
    const res = await callBackend("subagent.stop", { taskId })
    return res.stopped
  } catch (err) {
    if (Schema.is(RequestError)(err) && err.code === "disconnected") return false
    pushAppToast({
      type: "error",
      title: "Couldn’t stop subagent",
      description: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

export async function stopAllSubagents(parentThreadId: string): Promise<readonly string[]> {
  try {
    const res = await callBackend("subagent.stopAll", { parentThreadId })
    return res.stoppedIds
  } catch (err) {
    if (Schema.is(RequestError)(err) && err.code === "disconnected") return []
    pushAppToast({
      type: "error",
      title: "Couldn’t stop subagents",
      description: err instanceof Error ? err.message : String(err),
    })
    return []
  }
}

export async function steerQueued(sessionId: string, operationId: string): Promise<void> {
  if (edgeSendBridge.isConnectedStreaming(sessionId)) {
    const idx = outbox.findIndex((item) => item.sessionId === sessionId && item.id === operationId)
    if (idx > 0) {
      const target = outbox[idx]!
      outbox = [target, ...outbox.slice(0, idx), ...outbox.slice(idx + 1)]
    }
    edgeSendBridge.abortSession(sessionId)
    void drainOutbox()
    return
  }
  await callBackend("chat.steer", { sessionId, operationId })
}

export async function cancelQueued(sessionId: string, operationId: string): Promise<void> {
  const queued = outbox.find((item) => item.sessionId === sessionId && item.id === operationId)
  if (queued && edgeSendBridge.isConnectedStreaming(sessionId)) {
    settleOutgoing(queued)
    if (chats.has(sessionId)) {
      chats.set(sessionId, applyLocalEvent(chatOf(sessionId), { type: "acked", operationId }))
      markChatDirty(sessionId)
    }
    return
  }
  await callBackend("chat.abort", { sessionId, operationId })
}

export function clearError(sessionId: string): void {
  const current = chatOf(sessionId)
  if (!current.error) return
  chats.set(sessionId, applyLocalEvent(current, { type: "dismiss" }))
  markChatDirty(sessionId)
}

export async function answerAsk(
  sessionId: string,
  answer: string,
  target?: AnswerAskTarget,
): Promise<void> {
  if (useAppStore.getState().respondingAsksByThread[sessionId]) return
  useAppStore.setState((s) => ({
    respondingAsksByThread: { ...s.respondingAsksByThread, [sessionId]: true },
  }))
  try {
    const { answered } = await callBackend("ask.answer", {
      sessionId,
      answer,
      ...(target?.askId ? { askId: target.askId } : {}),
      ...(target?.askIds?.length ? { askIds: [...target.askIds] } : {}),
      ...(target?.all ? { all: true } : {}),
    })
    if (answered) {
      const { pendingAskIds } = await import("./thread-timeline")
      useAppStore.setState((s) => {
        const prevAnswered = s.answeredAsks[sessionId] ?? []
        const currentServerAsks = s.pendingAsksByThread[sessionId]
        const rawIds =
          target?.all || (!target?.askId && !target?.askIds?.length)
            ? pendingAskIds(s, sessionId)
            : [
                ...(target.askId ? [target.askId] : []),
                ...(target.askIds ?? []),
              ]
        // Include BOTH askId and callId for every matched server ask so transcript-derived rows stay hidden too.
        const expanded = new Set<string>(rawIds)
        if (currentServerAsks) {
          for (const item of currentServerAsks) {
            if (expanded.has(item.askId) || (item.callId && expanded.has(item.callId))) {
              expanded.add(item.askId)
              if (item.callId) expanded.add(item.callId)
            }
          }
        }
        const merged = Array.from(new Set([...prevAnswered, ...expanded]))
        let pendingAsksByThread = s.pendingAsksByThread
        if (currentServerAsks && currentServerAsks.length > 0) {
          const remaining = currentServerAsks.filter(
            (item) => !expanded.has(item.askId) && (!item.callId || !expanded.has(item.callId)),
          )
          if (remaining.length === 0) {
            const copy = { ...s.pendingAsksByThread }
            delete copy[sessionId]
            pendingAsksByThread = copy
          } else {
            pendingAsksByThread = { ...s.pendingAsksByThread, [sessionId]: remaining }
          }
        }
        return {
          answeredAsks: { ...s.answeredAsks, [sessionId]: merged },
          pendingAsksByThread,
        }
      })
    }
  } catch (err) {
    if (Schema.is(RequestError)(err) && err.code === "disconnected") return
    if (!chats.has(sessionId)) return
    const message = err instanceof Error ? err.message : String(err)
    chats.set(
      sessionId,
      applyLocalEvent(chatOf(sessionId), { type: "failed", operationId: "", error: message }),
    )
    markChatDirty(sessionId)
    throw err
  } finally {
    useAppStore.setState((s) => {
      if (!s.respondingAsksByThread[sessionId]) return s
      const copy = { ...s.respondingAsksByThread }
      delete copy[sessionId]
      return { respondingAsksByThread: copy }
    })
  }
}

export async function refreshChannelInbox(targetThreadId?: string): Promise<void> {
  try {
    const res = (await callBackend("channel.inbox.list", {
      ...(targetThreadId ? { targetThreadId } : {}),
      limit: 40,
    })) as { items?: readonly ChannelInboxNotification[] } | null
    if (Array.isArray(res?.items) && res.items.length > 0) {
      useAppStore.setState((prev) => {
        const byId = new Map<string, ChannelInboxNotification>()
        for (const item of prev.channelInbox) byId.set(item.id, item)
        for (const item of res.items!) byId.set(item.id, item)
        const merged = Array.from(byId.values())
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, 50)
        return { channelInbox: merged }
      })
    }
  } catch {
    // Best-effort inbox hydration.
  }
}

export function markInboxRead(): void {
  useAppStore.setState({ unreadInboxCount: 0 })
}

export function createChannel(name: string): string {
  const id = newChatId()
  const meta: ThreadMeta = { ...noMeta, title: name, titleSource: "user" }
  const created: Session = {
    id,
    busy: false,
    status: "idle",
    meta,
    plainTitle: name,
    title: name,
    preview: "",
    messageCount: 0,
    updatedAt: Date.now(),
    needs: null,
    needsKind: null,
  }
  useAppStore.setState((prev) => ({ sessions: ordered([created, ...prev.sessions.filter((s) => s.id !== id)]) }))
  void callBackend("session.create", { title: name, threadId: id }).catch((cause) => {
    if (Schema.is(RequestError)(cause) && cause.code === "disconnected") return
    useAppStore.setState((prev) => ({ sessions: prev.sessions.filter((s) => s.id !== id) }))
    pushAppToast({
      type: "error",
      title: `Couldn’t create #${name}`,
      description: cause instanceof Error ? cause.message : String(cause),
    })
  })
  return id
}

export async function updateThread(
  threadId: string,
  patch: Partial<
    Pick<ThreadMeta, "title" | "icon" | "tone" | "pinned" | "archived" | "unread" | "folder" | "snoozedUntil">
  >,
): Promise<void> {
  const prevMeta = useAppStore.getState().sessions.find((s) => s.id === threadId)?.meta
  setMeta(threadId, patch)
  try {
    await callBackend("thread.update", { threadId, ...patch })
  } catch (err) {
    if (prevMeta) {
      useAppStore.setState((prev) => {
        const idx = prev.sessions.findIndex((s) => s.id === threadId)
        if (idx < 0) return prev
        const next = [...prev.sessions]
        next[idx] = { ...next[idx]!, meta: prevMeta }
        return { sessions: ordered(next) }
      })
    }
    throw err
  }
}

export async function deleteThread(threadId: string): Promise<void> {
  const prev = useAppStore.getState().sessions
  const restore = prev.find((s) => s.id === threadId)
  useAppStore.setState({ sessions: prev.filter((s) => s.id !== threadId) })
  try {
    await callBackend("thread.delete", { threadId })
    purgeThread(threadId)
  } catch (err) {
    if (restore) {
      useAppStore.setState((s) => ({
        sessions: s.sessions.some((item) => item.id === threadId) ? s.sessions : ordered([...s.sessions, restore]),
      }))
    }
    throw err
  }
}

export function bootApp(): void {
  if (booted) return
  booted = true
  window.addEventListener("online", () => {
    const open = useAppStore.getState().activeThreadId
    if (streams.has(open)) streamChat(open, true)
  })

  const activeId = typeof location !== "undefined" ? threadIdFromPath(location.pathname) : MAIN_THREAD_ID

  const backend = getBackendConfig()
  const cacheOwner = backend ? `${backend.backendOrigin}|${backend.clerkUserId}` : "none"
  const warmBootChat = chats.get(activeId)
  const hasStreamedWarmTail = Boolean(
    warmBootChat?.streamId && warmBootChat.entries.length > 0 && !hotPartialSessions.has(activeId),
  )
  useAppStore.setState({ restoringThread: activeId })
  // Blocked IDB (e.g. another tab upgrading) must not strand an available hot
  // or server transcript behind the shell. Keep the wait tight when a stream-backed hot tail is already ready.
  const releaseCache = () => {
    if (useAppStore.getState().restoringThread === activeId) useAppStore.setState({ restoringThread: null })
  }
  const deadline = window.setTimeout(releaseCache, hasStreamedWarmTail ? 120 : 1_000)
  idbTailChecked.add(activeId)
  void idb.bootSnapshot<unknown, Outgoing, EntryRecord>(cacheOwner, activeId, HISTORY_ON_OPEN).then((snap) => {
    const cached = decodeEach(ThreadRow)(snap.sessions).items as Session[]
    const cachedMainMeta =
      snap.mainMeta && typeof snap.mainMeta === "object"
        ? { ...noMeta, ...(snap.mainMeta as Partial<ThreadMeta>) }
        : null
    // ThreadRow decoding drops the locally-kept `status`/`plainTitle`; recover them from
    // the raw persisted rows so a cold boot paints the same sidebar the last session left.
    const rawById = new Map<string, Record<string, unknown>>()
    for (const raw of snap.sessions) {
      if (raw && typeof raw === "object" && "id" in raw && typeof raw.id === "string") {
        rawById.set(raw.id, raw as Record<string, unknown>)
      }
    }
    const validStatus = (value: unknown): ChatStatus | undefined =>
      value === "needs" || value === "working" || value === "failed" || value === "idle" ? value : undefined
    if ((cached.length > 0 || cachedMainMeta !== null) && !sessionsFromServer) {
      const hydrated = ordered(
        cached.map((session) => {
          const raw = rawById.get(session.id)
          return {
            ...session,
            busy: Boolean(raw?.busy ?? session.busy),
            status: validStatus(raw?.status) ?? session.status ?? "idle",
            plainTitle:
              typeof raw?.plainTitle === "string" && raw.plainTitle ? raw.plainTitle : session.plainTitle ?? plainTitle(session.title),
            meta: { ...noMeta, ...session.meta },
          }
        }),
      )
      useAppStore.setState((s) =>
        sessionsFromServer
          ? s
          : {
              ...(hydrated.length > 0 ? { sessions: hydrated, sessionsLoaded: true } : {}),
              ...(cachedMainMeta !== null && s.mainMeta === null ? { mainMeta: cachedMainMeta } : {}),
            },
      )
    }
    if (snap.activeThread && snap.activeThread.entries.length > 0) {
      const entries = decodeEach(EntrySchema)(snap.activeThread.entries).items
      if (entries.length > 0) {
        const total = snap.activeThread.meta?.count ?? entries.length
        const isComplete = entries.length >= total
        const steps = decodeSteps(snap.activeThread.meta?.steps)
        const cached: CachedThread = {
          entries,
          ...(Object.keys(steps).length > 0 ? { steps } : {}),
          stream: isComplete ? (snap.activeThread.meta?.stream ?? null) : null,
          window: { hasOlder: !isComplete || snap.activeThread.meta?.window?.hasOlder === true, oldestCursor: entries[0]?.id ?? null },
        }
        // Merge even when the synchronous hot snapshot already warmed this session: the IDB
        // tail carries the older history, step timings, and stream cursor the last session painted from.
        hotPartialSessions.delete(snap.activeThread.sessionId)
        adoptCachedThread(snap.activeThread.sessionId, cached, true)
        if (dirty.has(snap.activeThread.sessionId)) flushChats()
      }
    }
    if (hotPartialSessions.delete(activeId)) {
      dirty.add(activeId)
      flushChats()
    }
    if (snap.outbox.length > 0) {
      for (const item of [...snap.outbox].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) {
        chats.set(
          item.sessionId,
          applyLocalEvent(chatOf(item.sessionId), { type: "send", operationId: item.id, text: item.text, at: item.at }),
        )
        markChatDirty(item.sessionId)
        queueOutgoing(item)
      }
      void drainOutbox()
    }
    warmThread(activeId)
  }).finally(() => {
    window.clearTimeout(deadline)
    releaseCache()
  })

}
