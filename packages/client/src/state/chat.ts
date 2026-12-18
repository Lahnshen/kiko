import { FOLDED_SEND_SEPARATOR, isMidRunHandoffOperationId, midRunEntryData, type AssistantMessage, type ChatEvent, type ChatWindow, type EntryRecord, type LiveState, type QueuedSend, type StepRecord } from "@kiko/protocol"

/** A send this client made that the transcript does not show yet, keyed by the operationId it minted. */
export interface LocalSend {
  readonly operationId: string
  readonly text: string
  readonly at: number
  /** The server took it (it dedupes by operationId, so a resend after a reload is acked again, never doubled). */
  readonly acked: boolean
  /** Sent while the chat was working: drawn as a message beside the running work, never as a new turn. */
  readonly midRun?: boolean
}

/** The answer being generated, outside the log: the message, running tool output, and streamed answers whose entry has not landed. */
export interface Streaming {
  readonly rev: number
  readonly message: AssistantMessage | null
  readonly outputs: Readonly<Record<string, string>>
  readonly unsaved: readonly AssistantMessage[]
}

/**
 * One chat as this client holds it: a projection of the chat's sequenced stream (t3code's thread projection) plus the
 * sends this client made. Everything a view shows (working, pending bubbles, the live answer, status) is derived from it
 * by the functions below; nothing is written beside it.
 */
export interface ChatState {
  readonly streamId: string | null
  readonly seq: number
  readonly phase: "loading" | "ready" | "missing"
  /** A logged event skipped a sequence, so the projection must be read again from a snapshot. */
  readonly stale: boolean
  readonly entries: readonly EntryRecord[]
  readonly live: LiveState | null
  readonly streaming: Streaming
  readonly steps: Readonly<Record<string, StepRecord>>
  readonly queued: readonly QueuedSend[]
  /** Sends the server placed into the transcript: operationId to the entry that carries it. */
  readonly placed: Readonly<Record<string, string>>
  readonly sends: readonly LocalSend[]
  readonly error: string | null
  /** Where the loaded entries start (contract C4): older ones load through `chat.history` from `window.oldestCursor`. */
  readonly window: ChatWindow
  /**
   * Mid-run side replies being written, by the operationId of the send they answer. Fed by `streaming.midrun`; a key
   * leaves once the `kiko.midrun` entry for that operationId is in `entries` (or the server sends null for it).
   */
  readonly sideReplies: Readonly<Record<string, string>>
  /** The side replies in `sideReplies` that are whole (`streaming.midrunDone`): drawn finished, nothing held back. */
  readonly sideRepliesDone: Readonly<Record<string, true>>
}

const noStreaming: Streaming = { rev: 0, message: null, outputs: {}, unsaved: [] }

const noWindow: ChatWindow = { hasOlder: false, oldestCursor: null }

const noSideReplies: Readonly<Record<string, string>> = {}

const noSideRepliesDone: Readonly<Record<string, true>> = {}

export const initialChatState: ChatState = { streamId: null, seq: 0, phase: "loading", stale: false, entries: [], live: null, streaming: noStreaming, steps: {}, queued: [], placed: {}, sends: [], error: null, window: noWindow, sideReplies: noSideReplies, sideRepliesDone: noSideRepliesDone }

/** What this client does to a chat, folded by the same reducer as the server's events. */
export type LocalEvent =
  | { readonly type: "send"; readonly operationId: string; readonly text: string; readonly at: number }
  | { readonly type: "acked"; readonly operationId: string; readonly entryId?: string | undefined }
  | { readonly type: "failed"; readonly operationId: string; readonly error: string }
  | { readonly type: "missing" }
  | { readonly type: "dismiss" }
  | { readonly type: "abort" }
  /** A `chat.history` page of entries older than the loaded ones. */
  | { readonly type: "older"; readonly entries: readonly EntryRecord[]; readonly hasOlder: boolean; readonly oldestCursor: string | null }
  /** A `chat.toolOutput` answer: the entry again with every tool body a window left out. */
  | { readonly type: "toolOutput"; readonly entry: EntryRecord }

/** The run's live state without the answer being generated: that part streams outside the log. */
export const loggedLive = (live: LiveState | null): LiveState | null => {
  if (!live?.generation?.message) return live
  const { message: _message, ...generation } = live.generation
  return { ...live, generation }
}

const failureOf = (live: LiveState | null) => (live?.runFailure && live.runFailure.reason !== "aborted" ? (live.runFailure.detail ?? live.runFailure.reason) : null)

/** Entries only append and keep their identity, so an arriving entry is pushed unless the tail already holds it. */
function appendEntries(entries: readonly EntryRecord[], incoming: readonly EntryRecord[]): readonly EntryRecord[] {
  if (incoming.length === 0) return entries
  const known = new Set<string>()
  for (let at = entries.length - 1, left = 64; at >= 0 && left > 0; at--, left--) known.add(entries[at]!.id)
  const fresh = incoming.filter((entry) => !known.has(entry.id) && (known.add(entry.id), true))
  if (fresh.length === 0) return entries
  if (fresh.length === incoming.length && incoming.length > 64) {
    const all = new Set(entries.map((entry) => entry.id))
    const unseen = fresh.filter((entry) => !all.has(entry.id))
    return unseen.length ? [...entries, ...unseen] : entries
  }
  return [...entries, ...fresh]
}

const RECENT_SCAN_LIMIT = 64
const UNACKED_MATCH_SKEW_MS = 5_000

function assistantFingerprint(message: AssistantMessage): string {
  return message.content
    .map((block) =>
      block.type === "text"
        ? `t:${block.text}`
        : block.type === "thinking"
          ? `k:${block.thinking}`
          : `c:${block.id}:${block.name}`,
    )
    .join("\0")
}

/** Whether the transcript holds a streamed answer: its assistant entry has the same timestamp (or identical content when unstamped). */
export function saved(entries: readonly EntryRecord[], message: AssistantMessage): boolean {
  if (message.timestamp !== undefined) {
    for (let at = entries.length - 1, left = RECENT_SCAN_LIMIT; at >= 0 && left > 0; at--, left--)
      if ((entries[at]!.model ?? []).some((m) => m.role === "assistant" && m.timestamp === message.timestamp)) return true
    return false
  }
  const fp = assistantFingerprint(message)
  if (fp === "") return false
  for (let at = entries.length - 1, left = RECENT_SCAN_LIMIT; at >= 0 && left > 0; at--, left--)
    if ((entries[at]!.model ?? []).some((m) => m.role === "assistant" && assistantFingerprint(m) === fp)) return true
  return false
}

const normalizeSendText = (text: string): string => text.replace(/\r\n?/g, "\n").trim()

function entryUserMessages(entry: EntryRecord): ReadonlyArray<{ readonly text: string; readonly timestamp: number | undefined }> {
  const out: { readonly text: string; readonly timestamp: number | undefined }[] = []
  for (const msg of entry.model ?? []) {
    if (msg.role !== "user") continue
    const raw =
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
          : null
    if (raw !== null) out.push({ text: normalizeSendText(raw), timestamp: msg.timestamp })
  }
  return out
}

/** A send leaves once the entry the server placed it into is in the transcript: from then on the transcript draws it. */
function settleSends(state: ChatState, freshEntries?: readonly EntryRecord[] | undefined): ChatState {
  if (state.sends.length === 0) return state
  const ids = new Set(state.entries.map((entry) => entry.id))
  const recentTexts = new Set<string>()
  for (let at = state.entries.length - 1, left = RECENT_SCAN_LIMIT; at >= 0 && left > 0; at--, left--) {
    for (const user of entryUserMessages(state.entries[at]!)) {
      recentTexts.add(user.text)
      for (const part of user.text.split(FOLDED_SEND_SEPARATOR)) recentTexts.add(normalizeSendText(part))
    }
  }
  let freshTimestampByText: Map<string, number> | undefined
  if (freshEntries && freshEntries.length > 0) {
    freshTimestampByText = new Map<string, number>()
    for (let at = freshEntries.length - 1, left = RECENT_SCAN_LIMIT; at >= 0 && left > 0; at--, left--) {
      for (const user of entryUserMessages(freshEntries[at]!)) {
        if (user.timestamp === undefined) continue
        const prev = freshTimestampByText.get(user.text)
        if (prev === undefined || user.timestamp > prev) freshTimestampByText.set(user.text, user.timestamp)
      }
    }
  }
  const midRunOps = new Set<string>()
  for (let at = state.entries.length - 1, left = RECENT_SCAN_LIMIT; at >= 0 && left > 0; at--, left--) {
    const operationId = midRunEntryData(state.entries[at]!)?.operationId
    if (operationId !== undefined) midRunOps.add(operationId)
  }
  if (freshEntries && freshEntries.length > 0) {
    for (let at = freshEntries.length - 1, left = RECENT_SCAN_LIMIT; at >= 0 && left > 0; at--, left--) {
      const operationId = midRunEntryData(freshEntries[at]!)?.operationId
      if (operationId !== undefined) midRunOps.add(operationId)
    }
  }
  const sends = state.sends.filter((send) => {
    if (midRunOps.has(send.operationId)) return false
    const entry = state.placed[send.operationId]
    if (entry !== undefined && ids.has(entry)) return false
    const normalized = normalizeSendText(send.text)
    // If a DO restart or snapshot dropped in-memory placements, settle an acked send whose exact text is already in recent entries.
    if (send.acked && entry === undefined && recentTexts.has(normalized)) return false
    // If a fresh snapshot or update already carries this user message (e.g. reload before outbox cleared), settle even if unacked.
    if (!send.acked && freshTimestampByText !== undefined) {
      const matchedAt = freshTimestampByText.get(normalized)
      if (matchedAt !== undefined && matchedAt >= send.at - UNACKED_MATCH_SKEW_MS) return false
    }
    return true
  })
  return sends.length === state.sends.length ? state : { ...state, sends }
}

/** Drops side replies whose `kiko.midrun` entry has landed in the recent transcript. */
function settleSideReplies(state: ChatState): ChatState {
  if (Object.keys(state.sideReplies).length === 0) return state
  const landed: string[] = []
  for (let at = state.entries.length - 1, left = RECENT_SCAN_LIMIT; at >= 0 && left > 0; at--, left--) {
    const operationId = midRunEntryData(state.entries[at]!)?.operationId
    if (operationId !== undefined && Object.prototype.hasOwnProperty.call(state.sideReplies, operationId)) landed.push(operationId)
  }
  if (landed.length === 0) return state
  const sideReplies = { ...state.sideReplies }
  const sideRepliesDone = { ...state.sideRepliesDone }
  for (const operationId of landed) {
    delete sideReplies[operationId]
    delete sideRepliesDone[operationId]
  }
  return { ...state, sideReplies, sideRepliesDone }
}

function incomingAssistantInfo(entries: readonly EntryRecord[] | undefined): { readonly hasAssistant: boolean; readonly maxTs: number | undefined } {
  if (!entries || entries.length === 0) return { hasAssistant: false, maxTs: undefined }
  let hasAssistant = false
  let maxTs: number | undefined
  for (const entry of entries) {
    for (const msg of entry.model ?? []) {
      if (msg.role !== "assistant") continue
      hasAssistant = true
      if (msg.timestamp !== undefined && (maxTs === undefined || msg.timestamp > maxTs)) maxTs = msg.timestamp
    }
  }
  return { hasAssistant, maxTs }
}

function appendUnsaved(
  unsaved: readonly AssistantMessage[],
  message: AssistantMessage,
  entries: readonly EntryRecord[],
): readonly AssistantMessage[] {
  if (saved(entries, message)) return unsaved
  if (message.timestamp !== undefined && unsaved.some((answer) => answer.timestamp === message.timestamp)) return unsaved
  return [...unsaved, message]
}

function applyBlockAppends(
  message: AssistantMessage,
  appends: ReadonlyArray<{ readonly index: number; readonly text: string }>,
): AssistantMessage {
  const content = [...message.content]
  for (const { index, text } of appends) {
    const block = content[index]
    if (block?.type === "text") content[index] = { ...block, text: block.text + text }
    else if (block?.type === "thinking") content[index] = { ...block, thinking: block.thinking + text }
  }
  return { ...message, content }
}

/** Streamed answers drop once saved (matched by timestamp); intermediate entries never evict an unsaved answer early. */
function settleStreaming(
  state: ChatState,
  options?: { readonly clearUnsaved?: boolean; readonly incomingEntries?: readonly EntryRecord[] | undefined },
): ChatState {
  const { streaming, entries } = state
  const running = state.live?.run !== undefined
  const incoming = incomingAssistantInfo(options?.incomingEntries)
  const supersededByIncoming = (answer: AssistantMessage) =>
    incoming.hasAssistant &&
    (answer.timestamp === undefined || incoming.maxTs === undefined || answer.timestamp <= incoming.maxTs)
  let message = streaming.message
  let unsaved: readonly AssistantMessage[] = options?.clearUnsaved
    ? []
    : streaming.unsaved.filter((answer) => !saved(entries, answer) && !supersededByIncoming(answer))
  if (message && (saved(entries, message) || supersededByIncoming(message))) message = null
  if (!running && message) {
    unsaved = appendUnsaved(unsaved, message, entries)
    message = null
  }
  const outputs = running ? streaming.outputs : Object.keys(streaming.outputs).length > 0 ? {} : streaming.outputs
  if (message === streaming.message && unsaved.length === streaming.unsaved.length && outputs === streaming.outputs) return state
  return { ...state, streaming: { ...streaming, message, unsaved, outputs } }
}

/** The one place a chat changes in response to the server: a pure fold over its stream (t3code's applyOrchestrationV2ProjectionEvent). */
export function applyServerEvent(state: ChatState, event: ChatEvent): ChatState {
  switch (event.type) {
    case "snapshot": {
      const live = loggedLive(event.live)
      const { entries, window } = mergeWindow(state, event.entries, event.window ?? { hasOlder: false, oldestCursor: event.entries[0]?.id ?? null })
      const next: ChatState = {
        ...state,
        streamId: event.streamId,
        seq: event.seq,
        phase: "ready",
        stale: false,
        entries,
        window,
        live,
        streaming: { ...noStreaming, rev: event.rev, message: event.streaming },
        steps: Object.fromEntries(event.steps.map((step) => [step.id, step])),
        queued: event.queued,
        placed: { ...state.placed, ...Object.fromEntries(event.placed.map((send) => [send.operationId, send.entryId])) },
        error: live?.run !== undefined ? null : failureOf(live),
      }
      return settleSideReplies(settleStreaming(settleSends(next, event.entries)))
    }
    case "update": {
      if (event.seq <= state.seq) return state
      if (event.seq !== state.seq + 1 || state.streamId === null) return state.stale ? state : { ...state, stale: true }
      const live = event.live === undefined ? state.live : loggedLive(event.live)
      const prevTaskId = state.live?.run?.taskId
      const nextTaskId = live?.run?.taskId
      const startedNewRun = nextTaskId !== undefined && nextTaskId !== prevTaskId
      const entries = event.entries ? appendEntries(state.entries, event.entries) : state.entries
      const steps = event.steps?.length ? { ...state.steps, ...Object.fromEntries(event.steps.map((step) => [step.id, step])) } : state.steps
      const placed = event.placed?.length ? { ...state.placed, ...Object.fromEntries(event.placed.map((send) => [send.operationId, send.entryId])) } : state.placed
      const failure = event.live === undefined ? undefined : failureOf(live)
      const error = event.error !== undefined ? event.error : failure ? failure : live?.run !== undefined ? null : state.error
      const next: ChatState = { ...state, seq: event.seq, phase: "ready", entries, live, steps, placed, queued: event.queued ?? state.queued, error }
      return settleSideReplies(settleStreaming(settleSends(next, event.entries), { clearUnsaved: startedNewRun, incomingEntries: event.entries }))
    }
    case "streaming": {
      if (event.midrun !== undefined && !state.stale) {
        let sideReplies: Record<string, string> | undefined
        let sideRepliesDone: Record<string, true> | undefined
        const edited = (): Record<string, string> => (sideReplies ??= { ...state.sideReplies })
        const editedDone = (): Record<string, true> => (sideRepliesDone ??= { ...state.sideRepliesDone })
        const done = new Set(event.midrunDone ?? [])
        for (const [operationId, text] of Object.entries(event.midrun)) {
          if (text === null) {
            if (Object.prototype.hasOwnProperty.call(state.sideReplies, operationId)) delete edited()[operationId]
            if (Object.prototype.hasOwnProperty.call(state.sideRepliesDone, operationId)) delete editedDone()[operationId]
          } else {
            if (state.sideReplies[operationId] !== text) edited()[operationId] = text
            if (done.has(operationId) && state.sideRepliesDone[operationId] !== true) editedDone()[operationId] = true
          }
        }
        const merged: ChatState =
          sideReplies === undefined && sideRepliesDone === undefined
            ? state
            : { ...state, ...(sideReplies ? { sideReplies } : {}), ...(sideRepliesDone ? { sideRepliesDone } : {}) }
        if (event.message === undefined && event.append === undefined && event.outputs === undefined) return merged
        state = merged
      }
      if (state.stale) return state
      const { streaming } = state
      if (event.seq < state.seq) {
        if (state.live?.run === undefined) return state
        if (event.message !== undefined) {
          if (event.message === null || saved(state.entries, event.message)) return state
          if (streaming.message !== null && event.rev <= streaming.rev) return state
          const unsaved =
            streaming.message && event.message.timestamp !== streaming.message.timestamp
              ? appendUnsaved(streaming.unsaved, streaming.message, state.entries)
              : streaming.unsaved
          const outputs = event.outputs ? { ...streaming.outputs, ...event.outputs } : streaming.outputs
          return { ...state, streaming: { rev: event.rev, message: event.message, outputs, unsaved } }
        }
        if (event.append?.length) {
          if (!streaming.message || event.rev !== streaming.rev + 1 || saved(state.entries, streaming.message)) return state
          const outputs = event.outputs ? { ...streaming.outputs, ...event.outputs } : streaming.outputs
          return {
            ...state,
            streaming: { rev: event.rev, message: applyBlockAppends(streaming.message, event.append), outputs, unsaved: streaming.unsaved },
          }
        }
        if (event.outputs && event.rev > streaming.rev) {
          return { ...state, streaming: { ...streaming, rev: event.rev, outputs: { ...streaming.outputs, ...event.outputs } } }
        }
        return state
      }
      if (event.message === undefined && event.rev <= streaming.rev) return state
      let message = streaming.message
      let unsaved = streaming.unsaved
      if (event.message !== undefined) {
        if (message && event.message?.timestamp !== message.timestamp) unsaved = appendUnsaved(unsaved, message, state.entries)
        message = event.message
      } else if (event.append?.length) {
        if (!message || event.rev !== streaming.rev + 1) return state.stale ? state : { ...state, stale: true }
        message = applyBlockAppends(message, event.append)
      }
      const outputs = event.outputs ? { ...streaming.outputs, ...event.outputs } : streaming.outputs
      return { ...state, streaming: { rev: event.rev, message, outputs, unsaved } }
    }
    case "synced":
      if (event.seq !== state.seq) return state.stale ? state : { ...state, stale: true }
      return state.phase === "ready" ? state : { ...state, phase: "ready" }
  }
}

/**
 * A snapshot holds only the newest window. When the entries this client already holds reach back to that window's
 * first entry, keep the older ones (and any tool body already fetched) instead of dropping back to one window.
 */
function mergeWindow(state: ChatState, incoming: readonly EntryRecord[], window: ChatWindow): { readonly entries: readonly EntryRecord[]; readonly window: ChatWindow } {
  const first = incoming[0]?.id
  const at = first === undefined ? -1 : state.entries.findIndex((entry) => entry.id === first)
  if (at < 0) return { entries: incoming, window }
  const held = new Map(state.entries.slice(at).map((entry) => [entry.id, entry]))
  const entries = [...state.entries.slice(0, at), ...incoming.map((entry) => keepFetchedBodies(entry, held.get(entry.id)))]
  return { entries, window: at > 0 ? state.window : window }
}

const hasOmittedBody = (entry: EntryRecord): boolean =>
  (entry.model ?? []).some(
    (message) =>
      (message.role === "toolResult" && message.body !== undefined) ||
      (message.role === "assistant" && message.content.some((block) => block.type === "toolCall" && block.argumentsOmitted !== undefined)),
  )

/** The incoming entry, unless it only differs from the held one by tool bodies the held one already fetched. */
const keepFetchedBodies = (incoming: EntryRecord, held: EntryRecord | undefined): EntryRecord =>
  held !== undefined && hasOmittedBody(incoming) && !hasOmittedBody(held) ? held : incoming

/** The tool result in this message, or `undefined` when it was not left out of a window. */
export const omittedToolBody = (message: NonNullable<EntryRecord["model"]>[number]): { readonly bytes: number } | undefined =>
  message.role === "toolResult" ? message.body : undefined

/** The cursor to ask `chat.history` for the next older page with, or null when the start of the chat is loaded. */
export const olderCursor = (state: ChatState): string | null => (state.window.hasOlder ? state.window.oldestCursor : null)

/** What this client did, folded into the same projection: a send waits for its entry, a refusal leaves with its reason. */
export function applyLocalEvent(state: ChatState, event: LocalEvent): ChatState {
  switch (event.type) {
    case "send": {
      if (state.sends.some((send) => send.operationId === event.operationId) || state.placed[event.operationId] !== undefined) return state
      // A run is live, or an earlier send is still on its way (an edge turn streams before its run is logged).
      const midRun = state.live?.run !== undefined || state.sends.length > 0
      const send: LocalSend = { operationId: event.operationId, text: event.text, at: event.at, acked: false, ...(midRun ? { midRun } : {}) }
      return { ...state, phase: state.phase === "loading" && state.entries.length === 0 ? "ready" : state.phase, error: null, sends: [...state.sends, send] }
    }
    case "acked": {
      const sends = state.sends.map((send) => (send.operationId === event.operationId && !send.acked ? { ...send, acked: true } : send))
      const placed = event.entryId === undefined || state.placed[event.operationId] === event.entryId ? state.placed : { ...state.placed, [event.operationId]: event.entryId }
      return settleSends({ ...state, sends, placed })
    }
    case "failed":
      return { ...state, error: event.error, sends: state.sends.filter((send) => send.operationId !== event.operationId) }
    case "missing":
      return state.phase === "missing" ? state : { ...state, phase: "missing" }
    case "dismiss":
      return state.error === null ? state : { ...state, error: null }
    case "older": {
      if (state.window.oldestCursor === null) return state
      const known = new Set(state.entries.map((entry) => entry.id))
      const older = event.entries.filter((entry) => !known.has(entry.id))
      return { ...state, entries: [...older, ...state.entries], window: { hasOlder: event.hasOlder, oldestCursor: event.oldestCursor ?? state.window.oldestCursor } }
    }
    case "toolOutput": {
      const at = state.entries.findIndex((entry) => entry.id === event.entry.id)
      if (at < 0 || !hasOmittedBody(state.entries[at]!)) return state
      return { ...state, entries: state.entries.map((entry, index) => (index === at ? event.entry : entry)) }
    }
    case "abort": {
      if (state.live?.run === undefined) return state
      const partial = state.streaming.message
      const unsaved = partial && !state.streaming.unsaved.includes(partial) ? [...state.streaming.unsaved, partial] : state.streaming.unsaved
      return { ...state, live: null, streaming: { ...state.streaming, message: null, outputs: {}, unsaved } }
    }
  }
}

/** A run is live, the server holds sends queued, or a send is on its way. A send held while offline isn't work yet. */
export const isWorking = (state: ChatState | undefined, online: boolean): boolean =>
  state !== undefined && (state.live?.run !== undefined || state.queued.length > 0 || state.sends.some((send) => send.acked || online))

export interface PendingSend {
  readonly id: string
  readonly text: string
  /** `placed`: the server is answering it beside the running work (a side reply exists for it). */
  readonly status: "sending" | "queued" | "placed"
  /** The side reply written so far, while the run keeps working. */
  readonly sideReply?: string
  /** Sent while the chat was working (see `LocalSend.midRun`). */
  readonly midRun?: boolean
  /** The side reply is whole: draw it finished. */
  readonly sideReplyDone?: boolean
}

/** The bubbles a chat draws below its transcript: sends the server holds queued, then this client's sends on their way. */
export function pendingSends(state: ChatState): readonly PendingSend[] {
  const queued = new Set(state.queued.map((send) => send.operationId))
  return [
    ...state.queued
      .filter((send) => !isMidRunHandoffOperationId(send.operationId))
      .map((send): PendingSend => ({ id: send.operationId, text: send.text, status: "queued" })),
    ...state.sends
      .filter((send) => !queued.has(send.operationId))
      .map((send): PendingSend => {
        const sideReply = state.sideReplies[send.operationId]
        const midRun = send.midRun === true ? { midRun: true } : {}
        const whole = state.sideRepliesDone[send.operationId] === true ? { sideReplyDone: true } : {}
        return sideReply !== undefined
          ? { id: send.operationId, text: send.text, status: "placed", sideReply, ...midRun, ...whole }
          : { id: send.operationId, text: send.text, status: "sending", ...midRun }
      }),
  ]
}

/** pi's live state as a view draws it: the logged run, the answer being generated, and running tool output. */
export function liveView(state: ChatState): LiveState | null {
  const { live, streaming } = state
  if (!live) return null
  const message = streaming.message && !saved(state.entries, streaming.message) ? streaming.message : undefined
  const outputs = streaming.outputs
  const tools = live.tools && Object.keys(outputs).length ? live.tools.map((slot) => (outputs[slot.callId] === undefined ? slot : { ...slot, output: outputs[slot.callId] })) : live.tools
  if (!message && tools === live.tools) return live
  const generation = message ? { ...(live.generation ?? { attempt: 1 }), message } : live.generation
  return { ...live, ...(tools ? { tools } : {}), ...(generation ? { generation } : {}) }
}

/** A streamed answer that finished before its entry landed: drawn where it was until the transcript holds it. */
export function partingAnswer(state: ChatState): AssistantMessage | null {
  const { streaming, live } = state
  if (streaming.message && !live?.generation && !saved(state.entries, streaming.message)) return streaming.message
  return streaming.unsaved.at(-1) ?? null
}

/** The chat as a snapshot at its current sequence: what a cache stores, and what a server would send for it. */
export const snapshotOf = (state: ChatState): Extract<ChatEvent, { type: "snapshot" }> => ({
  type: "snapshot",
  streamId: state.streamId ?? "",
  seq: state.seq,
  entries: state.entries,
  live: state.live,
  streaming: state.streaming.message,
  rev: state.streaming.rev,
  steps: Object.values(state.steps),
  queued: state.queued,
  placed: Object.entries(state.placed).map(([operationId, entryId]) => ({ operationId, entryId })),
  window: state.window,
})
