import { CACHE_SCHEMA_VERSION } from "./idb"
import * as Predicate from "effect/Predicate"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { isStorageRefused, withStorage } from "./web-storage"

const HOT_SNAPSHOT_KEY = "kiko:l0:v2"
const HOT_SNAPSHOT_VERSION = 1
export const HOT_SNAPSHOT_MAX_BYTES = 96 * 1024
const HOT_SNAPSHOT_MAX_SESSIONS = 25
const HOT_SNAPSHOT_MAX_ACTIVE_ENTRIES = 36
const HOT_SNAPSHOT_MIN_ACTIVE_ENTRIES = 4
const MAX_TITLE_CHARS = 120
const MAX_PREVIEW_CHARS = 160
const MAX_TOOL_BODY_BYTES = 2 * 1024
const MAX_DATA_URI_CHARS = 256
const DROP = Symbol("drop")

export interface HotSessionSummary {
  readonly id: string
  readonly title: string
  readonly updatedAt: number
  readonly messageCount?: number
  readonly unread?: boolean
  readonly pinned?: boolean
  readonly archived?: boolean
  readonly folder?: string | null
  readonly busy?: boolean
  readonly icon?: string | null
  readonly tone?: string | null
  readonly preview?: string | null
  readonly needs?: string | null
  readonly needsKind?: string | null
}

export interface HotThreadSnapshot {
  readonly id: string
  readonly entries: readonly unknown[]
  readonly steps?: Readonly<Record<string, unknown>>
  readonly hasOlder?: boolean
  readonly stream?: { readonly streamId: string; readonly seq: number } | null
}

export interface HotSnapshot {
  readonly v: typeof HOT_SNAPSHOT_VERSION
  readonly schemaVersion: number
  readonly savedAt: number
  /** The backend origin these rows came from; a snapshot is painted only while that backend is the configured one. */
  readonly owner?: string
  readonly sessions: readonly HotSessionSummary[]
  /** Unlisted MAIN_THREAD_ID metadata (per-thread model/thinking config) so the composer matches on Frame 0. */
  readonly mainMeta?: Readonly<Record<string, unknown>>
  /** Compact newest entries of the active thread, painted alongside sessions on cold boot. */
  readonly activeThread?: HotThreadSnapshot
}

export interface HotSnapshotInput {
  readonly schemaVersion?: number
  readonly savedAt?: number
  readonly owner?: string
  readonly sessions: readonly HotSessionSummary[]
  readonly mainMeta?: Readonly<Record<string, unknown>> | null
  readonly activeThread?: HotThreadSnapshot
}

const encoder = new TextEncoder()


const clip = (value: string, max: number) => (value.length <= max ? value : value.slice(0, max - 1) + "…")

function isHotSessionSummary(value: unknown): value is HotSessionSummary {
  return Predicate.isObject(value) && typeof value.id === "string" && typeof value.title === "string" && typeof value.updatedAt === "number"
}

function isHotSnapshot(value: unknown): value is HotSnapshot {
  if (!Predicate.isObject(value)) return false
  if (value.v !== HOT_SNAPSHOT_VERSION) return false
  if (value.schemaVersion !== CACHE_SCHEMA_VERSION || typeof value.savedAt !== "number") return false
  if (value.owner !== undefined && typeof value.owner !== "string") return false
  if (!Array.isArray(value.sessions) || !value.sessions.every(isHotSessionSummary)) return false
  if (value.mainMeta !== undefined && !Predicate.isObject(value.mainMeta)) return false
  if (value.activeThread !== undefined) {
    const activeThread = value.activeThread
    if (!Predicate.isObject(activeThread) || typeof activeThread.id !== "string" || !Array.isArray(activeThread.entries)) return false
    if (activeThread.steps !== undefined && !Predicate.isObject(activeThread.steps)) return false
  }
  return true
}

/** Convert a session/thread row into a compact L0 session summary. */
export function toHotSessionSummary(session: unknown): HotSessionSummary | null {
  if (!Predicate.isObject(session) || typeof session.id !== "string") return null
  const meta = Predicate.isObject(session.meta) ? session.meta : null
  const rawTitle = (typeof meta?.title === "string" && meta.title.trim()) || (typeof session.title === "string" ? session.title.trim() : "")
  return {
    id: session.id,
    title: clip(rawTitle || "Untitled", MAX_TITLE_CHARS),
    updatedAt: typeof session.updatedAt === "number" ? session.updatedAt : 0,
    ...(typeof session.messageCount === "number" && Number.isFinite(session.messageCount)
      ? { messageCount: Math.max(0, Math.floor(session.messageCount)) }
      : {}),
    ...(meta?.unread === true ? { unread: true } : {}),
    ...(meta?.pinned === true ? { pinned: true } : {}),
    ...(meta?.archived === true ? { archived: true } : {}),
    ...(typeof meta?.folder === "string" && meta.folder.trim() ? { folder: clip(meta.folder.trim(), MAX_TITLE_CHARS) } : {}),
    ...(session.busy === true ? { busy: true } : {}),
    ...(typeof meta?.icon === "string" ? { icon: meta.icon } : {}),
    ...(typeof meta?.tone === "string" ? { tone: meta.tone } : {}),
    ...(typeof session.preview === "string" && session.preview ? { preview: clip(session.preview, MAX_PREVIEW_CHARS) } : {}),
    ...(typeof session.needs === "string" ? { needs: clip(session.needs, MAX_PREVIEW_CHARS) } : {}),
    ...(typeof session.needsKind === "string" ? { needsKind: session.needsKind } : {}),
  }
}

/**
 * Synchronous ~0.2 ms L0 read from localStorage. Returns null when empty, malformed, or version-mismatched.
 */
export function readHotSnapshot(storage?: Pick<Storage, "getItem">): HotSnapshot | null {
  const raw = storage
    ? refusedAsUndefined(() => storage.getItem(HOT_SNAPSHOT_KEY))
    : withStorage("local", (store) => store.getItem(HOT_SNAPSHOT_KEY))
  if (!raw) return null
  const parsed = Option.getOrUndefined(decodeJson(raw))
  return isHotSnapshot(parsed) ? parsed : null
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** One call on an injected storage; a browser refusal reads as undefined. */
function refusedAsUndefined<A>(use: () => A): A | undefined {
  try {
    return use()
  } catch (error) {
    if (isStorageRefused(error)) return undefined
    throw error
  }
}

function byteLength(text: string): number {
  return encoder.encode(text).byteLength
}

const isLargeDataUri = (value: string): boolean => value.length > MAX_DATA_URI_CHARS && value.startsWith("data:")

const scrubValue = (value: unknown): unknown => {
  if (typeof value === "string") return isLargeDataUri(value) ? DROP : value
  if (Array.isArray(value)) {
    const result: unknown[] = []
    for (const item of value) {
      const next = scrubValue(item)
      if (next !== DROP) result.push(next)
    }
    return result
  }
  if (Predicate.isObject(value)) {
    if (value.type === "image" && typeof value.data === "string" && isLargeDataUri(value.data)) return DROP
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      const next = scrubValue(item)
      if (next !== DROP) result[key] = next
    }
    return result
  }
  return value
}

const compactMessage = (message: unknown): unknown => {
  if (!Predicate.isObject(message)) return message
  if (message.role === "toolResult" && Array.isArray(message.content)) {
    const bytes = byteLength(JSON.stringify(message.content) ?? "")
    if (bytes > MAX_TOOL_BODY_BYTES) return { ...message, content: [], body: { omitted: true, bytes } }
  }
  if (message.role === "assistant" && Array.isArray(message.content)) {
    let changed = false
    const content = message.content.map((block) => {
      if (Predicate.isObject(block) && block.type === "toolCall" && Predicate.isObject(block.arguments)) {
        const bytes = byteLength(JSON.stringify(block.arguments) ?? "")
        if (bytes > MAX_TOOL_BODY_BYTES) {
          changed = true
          return { ...block, arguments: {}, argumentsOmitted: { omitted: true, bytes } }
        }
      }
      return block
    })
    if (changed) return { ...message, content }
  }
  return message
}

const compactEntry = (entry: unknown): unknown => {
  const safe = scrubValue(entry)
  if (safe === DROP) return undefined
  if (!Predicate.isObject(safe) || !Array.isArray(safe.model)) return safe
  return { ...safe, model: safe.model.map(compactMessage) }
}

const compactStream = (stream: HotThreadSnapshot["stream"]): HotThreadSnapshot["stream"] | undefined => {
  if (stream === null) return null
  if (stream && typeof stream.streamId === "string" && typeof stream.seq === "number" && Number.isFinite(stream.seq)) {
    return { streamId: stream.streamId, seq: stream.seq }
  }
  return undefined
}

const isUserTurnEntry = (entry: unknown): boolean => {
  if (!Predicate.isObject(entry) || !Array.isArray(entry.model)) return false
  return entry.model.some((message) => Predicate.isObject(message) && message.role === "user")
}

function alignSliceStart(entries: readonly unknown[], rawStart: number): number {
  if (rawStart <= 0 || rawStart >= entries.length) return Math.max(0, rawStart)
  if (isUserTurnEntry(entries[rawStart])) return rawStart
  // Prefer stepping slightly further back (up to 6 entries) to include the user message starting this turn
  // so Frame 0 never slices mid-turn and exposes raw ungrouped reasoning text.
  const backLimit = Math.max(0, rawStart - 6)
  for (let i = rawStart - 1; i >= backLimit; i--) {
    if (isUserTurnEntry(entries[i])) return i
  }
  const forwardLimit = Math.min(entries.length - HOT_SNAPSHOT_MIN_ACTIVE_ENTRIES, rawStart + 6)
  for (let i = rawStart + 1; i <= forwardLimit; i++) {
    if (isUserTurnEntry(entries[i])) return i
  }
  return rawStart
}

function compactActiveThread(thread: HotThreadSnapshot): HotThreadSnapshot | null {
  if (typeof thread.id !== "string" || !Array.isArray(thread.entries)) return null
  const rawStart = Math.max(0, thread.entries.length - HOT_SNAPSHOT_MAX_ACTIVE_ENTRIES)
  const start = rawStart > 0 ? alignSliceStart(thread.entries, rawStart) : 0
  const sliced = start > 0
  const entries = thread.entries
    .slice(start)
    .map(compactEntry)
    .filter((entry) => entry !== undefined)
  // Always keep the stream cursor: a sliced tail is still exact at `stream.seq` with `hasOlder: true`,
  // allowing chat.subscribe to resume with `synced` instead of flashing a full snapshot replacement.
  const stream = compactStream(thread.stream)
  const hasOlder = sliced ? true : thread.hasOlder
  const steps =
    thread.steps && Predicate.isObject(thread.steps) && Object.keys(thread.steps).length > 0
      ? thread.steps
      : undefined
  return {
    id: thread.id,
    entries,
    ...(steps !== undefined ? { steps } : {}),
    ...(typeof hasOlder === "boolean" ? { hasOlder } : {}),
    ...(stream !== undefined ? { stream } : {}),
  }
}

/** Serialize snapshot within the strict 96 KB UTF-8 budget, trimming least-critical fields first if needed. */
export function serializeHotSnapshot(input: HotSnapshotInput): string {
  let sessions: HotSessionSummary[] = input.sessions.slice(0, HOT_SNAPSHOT_MAX_SESSIONS).map((s) => ({
    ...s,
    title: clip(s.title, MAX_TITLE_CHARS),
    ...(typeof s.preview === "string" ? { preview: clip(s.preview, MAX_PREVIEW_CHARS) } : {}),
  }))
  const mainMeta = input.mainMeta && Predicate.isObject(input.mainMeta) ? input.mainMeta : undefined
  let activeThread = input.activeThread ? compactActiveThread(input.activeThread) : null

  const build = (): HotSnapshot => ({
    v: HOT_SNAPSHOT_VERSION,
    schemaVersion: input.schemaVersion ?? CACHE_SCHEMA_VERSION,
    savedAt: input.savedAt ?? Date.now(),
    ...(input.owner !== undefined ? { owner: input.owner } : {}),
    sessions,
    ...(mainMeta !== undefined ? { mainMeta } : {}),
    ...(activeThread ? { activeThread } : {}),
  })

  let serialized = JSON.stringify(build())
  if (byteLength(serialized) <= HOT_SNAPSHOT_MAX_BYTES) return serialized

  // 0. Drop step timing metadata first if the snapshot exceeds the budget.
  if (activeThread?.steps) {
    const { steps: _droppedSteps, ...rest } = activeThread
    activeThread = rest
    serialized = JSON.stringify(build())
    if (byteLength(serialized) <= HOT_SNAPSHOT_MAX_BYTES) return serialized
  }

  // 1. Shrink the active thread from the front, keeping at least the 4 newest entries and preserving its stream cursor.
  while (activeThread && activeThread.entries.length > HOT_SNAPSHOT_MIN_ACTIVE_ENTRIES) {
    activeThread = { ...activeThread, entries: activeThread.entries.slice(1), hasOlder: true }
    serialized = JSON.stringify(build())
    if (byteLength(serialized) <= HOT_SNAPSHOT_MAX_BYTES) return serialized
  }

  // 2. Drop the active thread entirely.
  if (activeThread) {
    activeThread = null
    serialized = JSON.stringify(build())
    if (byteLength(serialized) <= HOT_SNAPSHOT_MAX_BYTES) return serialized
  }

  // 3. Drop session preview snippets.
  sessions = sessions.map(({ preview: _preview, ...rest }) => rest)
  serialized = JSON.stringify(build())
  if (byteLength(serialized) <= HOT_SNAPSHOT_MAX_BYTES) return serialized

  // 4. Trim tail sessions until strictly <= 48 KB.
  while (byteLength(serialized) > HOT_SNAPSHOT_MAX_BYTES && sessions.length > 0) {
    sessions = sessions.slice(0, sessions.length - 1)
    serialized = JSON.stringify(build())
  }
  return serialized
}

/** Write the L0 hot snapshot synchronously (capped at <=48 KB). Returns false if storage is unavailable or quota fails. */
function writeHotSnapshot(input: HotSnapshotInput, storage?: Pick<Storage, "setItem">): boolean {
  const serialized = serializeHotSnapshot(input)
  const write = (store: Pick<Storage, "setItem">) => {
    store.setItem(HOT_SNAPSHOT_KEY, serialized)
    return true
  }
  return (storage ? refusedAsUndefined(() => write(storage)) : withStorage("local", write)) ?? false
}

export function clearHotSnapshot(storage?: Pick<Storage, "removeItem">): void {
  if (storage) refusedAsUndefined(() => storage.removeItem(HOT_SNAPSHOT_KEY))
  else withStorage("local", (store) => store.removeItem(HOT_SNAPSHOT_KEY))
}

/** Coalesced idle writer: batches rapid updates onto requestIdleCallback so hot interactions stay 0 ms. */
export function createHotSnapshotWriter(producer: () => HotSnapshotInput | null) {
  let idleId: number | undefined
  let timerId: ReturnType<typeof setTimeout> | undefined

  const cancel = () => {
    if (idleId !== undefined && typeof cancelIdleCallback === "function") {
      cancelIdleCallback(idleId)
      idleId = undefined
    }
    if (timerId !== undefined) {
      clearTimeout(timerId)
      timerId = undefined
    }
  }

  const flush = () => {
    cancel()
    const next = producer()
    if (next) writeHotSnapshot(next)
  }

  const schedule = () => {
    if (idleId !== undefined || timerId !== undefined) return
    if (typeof requestIdleCallback === "function") {
      idleId = requestIdleCallback(
        () => {
          idleId = undefined
          flush()
        },
        { timeout: 1500 },
      )
    } else {
      timerId = setTimeout(() => {
        timerId = undefined
        flush()
      }, 250)
    }
  }

  const onPageHide = () => {
    if (idleId !== undefined || timerId !== undefined) flush()
  }
  const onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") onPageHide()
  }

  if (typeof window !== "undefined") window.addEventListener("pagehide", onPageHide)
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange)

  const dispose = () => {
    cancel()
    if (typeof window !== "undefined") window.removeEventListener("pagehide", onPageHide)
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange)
  }

  return { schedule, flush, dispose }
}
