import type { EntryRecord, Message } from "./schema"

/** A chat snapshot or history page holds at most this many entries (contract C4). */
export const WINDOW_MAX_ENTRIES = 60
/** Extra headroom allowed on initial turn-aligned snapshots so tool-heavy turns aren't sliced mid-turn. */
export const WINDOW_TURN_OVERFLOW_ENTRIES = 60
/** ...and at most this many bytes of entries. */
export const WINDOW_MAX_BYTES = 256 * 1024
/** Tool result bodies larger than this are left out of snapshots and history pages. */
export const TOOL_BODY_MAX_BYTES = 2 * 1024

const isUserTurnStart = (entry: EntryRecord): boolean =>
  Array.isArray(entry.model) && entry.model.some((message) => message.role === "user")

/** Where a window of entries starts: whether older entries exist, and the id to ask `chat.history` for them with. */
export interface ChatWindow {
  readonly hasOlder: boolean
  readonly oldestCursor: string | null
}

export interface EntryWindow extends ChatWindow {
  readonly entries: readonly EntryRecord[]
}

const encoder = new TextEncoder()
const byteLength = (value: unknown): number => encoder.encode(JSON.stringify(value) ?? "").byteLength

const omitBodies = (message: Message): Message => {
  if (message.role === "toolResult") {
    if (message.content.length === 0) return message
    const bytes = byteLength(message.content)
    return bytes > TOOL_BODY_MAX_BYTES ? { ...message, content: [], body: { omitted: true, bytes } } : message
  }
  if (message.role !== "assistant") return message
  let changed = false
  const content = message.content.map((block) => {
    if (block.type !== "toolCall") return block
    const bytes = byteLength(block.arguments)
    if (bytes <= TOOL_BODY_MAX_BYTES) return block
    changed = true
    return { ...block, arguments: {}, argumentsOmitted: { omitted: true as const, bytes } }
  })
  return changed ? { ...message, content } : message
}

const hasToolBody = (message: Message) =>
  message.role === "toolResult" || (message.role === "assistant" && message.content.some((block) => block.type === "toolCall"))

/**
 * The entry with every tool body over 2 KB left out: a tool result's content becomes `body: { omitted: true, bytes }`
 * and a tool call's arguments become `argumentsOmitted: { omitted: true, bytes }`.
 */
export function omitToolBodies(entry: EntryRecord): EntryRecord {
  if (!entry.model?.some(hasToolBody)) return entry
  return { ...entry, model: entry.model.map(omitBodies) }
}

/**
 * The newest entries of `entries` (oldest first), or those before the entry `before`, bounded to `limit` entries and
 * WINDOW_MAX_BYTES with tool bodies omitted. The newest entry is always included, so a window is never empty while the
 * chat is not.
 */
export function entryWindow(
  entries: readonly EntryRecord[],
  options: {
    readonly before?: string | undefined
    readonly limit?: number | undefined
    readonly alignToTurn?: boolean | undefined
  } = {},
): EntryWindow {
  const end = options.before === undefined ? entries.length : entries.findIndex((entry) => entry.id === options.before)
  const limit = Math.min(Math.max(1, options.limit ?? WINDOW_MAX_ENTRIES), WINDOW_MAX_ENTRIES)
  const maxEntries = options.alignToTurn ? limit + WINDOW_TURN_OVERFLOW_ENTRIES : limit
  const picked: EntryRecord[] = []
  let bytes = 0
  let userTurns = 0
  let at = (end < 0 ? 0 : end) - 1
  for (; at >= 0 && picked.length < limit; at--) {
    const entry = omitToolBodies(entries[at]!)
    const size = byteLength(entry)
    if (picked.length > 0 && bytes + size > WINDOW_MAX_BYTES) break
    picked.push(entry)
    bytes += size
    if (isUserTurnStart(entry)) userTurns += 1
  }
  if (options.alignToTurn && picked.length > 0) {
    // Extend backward up to WINDOW_TURN_OVERFLOW_ENTRIES (bounded by WINDOW_MAX_BYTES) so initial snapshots
    // land cleanly on a user-turn boundary and include at least 2 complete turns even after tool-heavy runs.
    while (at >= 0 && picked.length < maxEntries) {
      const oldest = picked[picked.length - 1]!
      if (isUserTurnStart(oldest) && userTurns >= 2) break
      const entry = omitToolBodies(entries[at]!)
      const size = byteLength(entry)
      if (bytes + size > WINDOW_MAX_BYTES) break
      picked.push(entry)
      bytes += size
      if (isUserTurnStart(entry)) userTurns += 1
      at -= 1
    }
  }
  picked.reverse()
  const first = (end < 0 ? 0 : end) - picked.length
  return { entries: picked, hasOlder: first > 0, oldestCursor: picked[0]?.id ?? null }
}
