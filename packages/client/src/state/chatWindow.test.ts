import { describe, expect, it } from "@effect/vitest"
import { entryWindow, TOOL_BODY_MAX_BYTES, WINDOW_MAX_BYTES, WINDOW_MAX_ENTRIES, type EntryRecord } from "@kiko/protocol"
import { applyLocalEvent, applyServerEvent, initialChatState, olderCursor, omittedToolBody, type ChatState } from "./chat"

const user = (id: number, text = `message ${id}`): EntryRecord => ({ id: `e${id}`, kind: "pi.user", model: [{ role: "user", content: text, timestamp: id }] })
const toolResult = (id: number, bytes: number): EntryRecord => ({
  id: `e${id}`,
  kind: "pi.toolResult",
  model: [{ role: "toolResult", toolCallId: `c${id}`, toolName: "read", content: [{ type: "text", text: "x".repeat(bytes) }], isError: false }],
})
const chat = (count: number) => Array.from({ length: count }, (_, i) => user(i + 1))
const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength

const snapshotOf = (window: ReturnType<typeof entryWindow>, seq = 1) =>
  ({
    type: "snapshot",
    streamId: "s1",
    seq,
    entries: window.entries,
    live: null,
    streaming: null,
    rev: 0,
    steps: [],
    queued: [],
    placed: [],
    window: { hasOlder: window.hasOlder, oldestCursor: window.oldestCursor },
  }) as const

describe("entryWindow (C4 bounds)", () => {
  it("keeps the newest 60 entries, newest last, and points at the oldest", () => {
    const window = entryWindow(chat(1000))
    expect(window.entries).toHaveLength(WINDOW_MAX_ENTRIES)
    expect(window.entries.at(-1)?.id).toBe("e1000")
    expect(window).toMatchObject({ hasOlder: true, oldestCursor: "e941" })
  })

  it("stays under 256 KB and never ships a tool body over 2 KB", () => {
    const entries = Array.from({ length: 200 }, (_, i) => (i % 2 ? toolResult(i + 1, 50_000) : user(i + 1, "y".repeat(9_000))))
    const window = entryWindow(entries)
    expect(bytesOf(window.entries)).toBeLessThanOrEqual(WINDOW_MAX_BYTES)
    for (const entry of window.entries) {
      for (const message of entry.model ?? []) {
        if (message.role !== "toolResult") continue
        expect(message.content).toEqual([])
        expect(omittedToolBody(message)).toEqual({ omitted: true, bytes: expect.any(Number) })
        expect(omittedToolBody(message)!.bytes).toBeGreaterThan(TOOL_BODY_MAX_BYTES)
      }
    }
  })

  it("keeps small tool bodies inline", () => {
    const [entry] = entryWindow([toolResult(1, 100)]).entries
    expect(entry?.model?.[0]).toMatchObject({ content: [{ type: "text" }] })
    expect(omittedToolBody(entry!.model![0]!)).toBeUndefined()
  })

  it("pages older entries before a cursor with the same bounds", () => {
    const page = entryWindow(chat(150), { before: "e91", limit: 60 })
    expect(page.entries.map((e) => e.id)).toEqual(Array.from({ length: 60 }, (_, i) => `e${i + 31}`))
    expect(page).toMatchObject({ hasOlder: true, oldestCursor: "e31" })
    expect(entryWindow(chat(150), { before: "e31" })).toMatchObject({ hasOlder: false, oldestCursor: "e1" })
  })

  it("extends initial turn-aligned snapshots back to a user turn boundary and includes at least 2 complete turns", () => {
    const entries: EntryRecord[] = [
      user(1, "older turn"),
      toolResult(2, 100),
      user(3, "oh damn"),
      { id: "e4", kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "thinking", thinking: "Responding to user feedback" }, { type: "text", text: "Yeah!" }] }] },
      user(5, "delete all the files"),
      ...Array.from({ length: 58 }, (_, i) => toolResult(6 + i, 100)),
    ]
    // Unaligned 60-entry cut splits right through the "oh damn" turn, dropping e3 and orphaning e4's thinking.
    const raw = entryWindow(entries)
    expect(raw.entries[0]?.id).toBe("e4")

    // Turn-aligned initial snapshot pulls back to include e3 ("oh damn") so both turns arrive intact.
    const aligned = entryWindow(entries, { alignToTurn: true })
    expect(aligned.entries[0]?.id).toBe("e3")
    expect(aligned.hasOlder).toBe(true)
    expect(aligned.oldestCursor).toBe("e3")
  })
})

describe("chat reducer with windows", () => {
  const all = chat(150)
  const opened: ChatState = applyServerEvent(initialChatState, snapshotOf(entryWindow(all)))

  it("opens on the newest window and knows where older entries start", () => {
    expect(opened.entries).toHaveLength(60)
    expect(olderCursor(opened)).toBe("e91")
  })

  it("prepends history pages without duplicates until the start", () => {
    const page1 = entryWindow(all, { before: olderCursor(opened)! })
    const once = applyLocalEvent(opened, { type: "older", ...page1 })
    expect(applyLocalEvent(once, { type: "older", ...page1 }).entries).toHaveLength(120)
    const page2 = entryWindow(all, { before: olderCursor(once)! })
    const loaded = applyLocalEvent(once, { type: "older", ...page2 })
    expect(loaded.entries.map((e) => e.id)).toEqual(all.map((e) => e.id))
    expect(olderCursor(loaded)).toBeNull()
  })

  it("keeps loaded history when a resync snapshot arrives", () => {
    const withHistory = applyLocalEvent(opened, { type: "older", ...entryWindow(all, { before: "e91" }) })
    const resynced = applyServerEvent(withHistory, snapshotOf(entryWindow([...all, user(151)]), 2))
    expect(resynced.entries.at(0)?.id).toBe("e31")
    expect(resynced.entries.at(-1)?.id).toBe("e151")
    expect(olderCursor(resynced)).toBe("e31")
  })

  it("fills omitted tool bodies on demand and keeps them across a resync", () => {
    const call: EntryRecord = {
      id: "e2",
      kind: "pi.assistant",
      model: [{ role: "assistant", content: [{ type: "toolCall", id: "c2", name: "file_write", arguments: { content: "z".repeat(9_000) } }] }],
    }
    const entries = [user(1), call, toolResult(3, 10_000), user(4)]
    const state = applyServerEvent(initialChatState, snapshotOf(entryWindow(entries)))
    expect(state.entries[1]?.model?.[0]).toMatchObject({ content: [{ arguments: {}, argumentsOmitted: { omitted: true } }] })
    const expanded = applyLocalEvent(applyLocalEvent(state, { type: "toolOutput", entry: call }), { type: "toolOutput", entry: entries[2]! })
    expect(expanded.entries[1]).toBe(call)
    expect(expanded.entries[2]).toBe(entries[2])
    expect(omittedToolBody(expanded.entries[2]!.model![0]!)).toBeUndefined()
    const resynced = applyServerEvent(expanded, snapshotOf(entryWindow([...entries, user(5)]), 2))
    expect(resynced.entries[1]).toBe(call)
    expect(resynced.entries[2]).toBe(entries[2])
  })
})
