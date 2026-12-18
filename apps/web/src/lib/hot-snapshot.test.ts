import { describe, expect, it } from "vitest"
import { CACHE_SCHEMA_VERSION } from "./idb"
import {
  HOT_SNAPSHOT_MAX_BYTES,
  readHotSnapshot,
  serializeHotSnapshot,
  type HotSnapshot,
} from "./hot-snapshot"

const KEY = "kiko:l0:v2"

const storageWith = (raw: string | undefined) => {
  const store = new Map<string, string>()
  if (raw !== undefined) store.set(KEY, raw)
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  }
}

const decode = (serialized: string) => {
  const hot = readHotSnapshot(storageWith(serialized))
  expect(hot).not.toBeNull()
  return hot as HotSnapshot
}

const bytes = (text: string) => new TextEncoder().encode(text).byteLength

const legacySnapshot = () => ({
  v: 1,
  schemaVersion: CACHE_SCHEMA_VERSION,
  savedAt: 1_700_000_000_000,
  owner: "https://yuki.example.workers.dev",
  sessions: [{ id: "main", title: "Yuki", updatedAt: 1 }],
})

describe("hot snapshot owner", () => {
  it("keeps the backend it was written for, so another backend's rows are never painted", async () => {
    const { readHotSnapshot } = await import("./hot-snapshot")
    const storage = storageWith(
      JSON.stringify({
        v: 1,
        schemaVersion: (await import("./idb")).CACHE_SCHEMA_VERSION,
        savedAt: Date.now(),
        owner: "https://yuki.example.workers.dev",
        sessions: [{ id: "main", title: "Yuki", updatedAt: 1 }],
      }),
    )
    expect(readHotSnapshot(storage)?.owner).toBe("https://yuki.example.workers.dev")
  })
})

describe("hot snapshot active thread", () => {
  it("round-trips a compact active thread alongside sessions", () => {
    const serialized = serializeHotSnapshot({
      schemaVersion: CACHE_SCHEMA_VERSION,
      savedAt: 123,
      owner: "https://yuki.example.workers.dev",
      sessions: [{ id: "main", title: "Yuki", updatedAt: 1 }],
      activeThread: {
        id: "main",
        hasOlder: true,
        stream: { streamId: "stream-1", seq: 7 },
        entries: [
          { id: "u1", kind: "message", model: [{ role: "user", content: "Hello", timestamp: 1 }] },
          { id: "a1", kind: "message", model: [{ role: "assistant", content: [{ type: "text", text: "Hi!" }] }] },
        ],
      },
    })
    const hot = decode(serialized)
    expect(hot.savedAt).toBe(123)
    expect(hot.activeThread).toEqual({
      id: "main",
      hasOlder: true,
      stream: { streamId: "stream-1", seq: 7 },
      entries: [
        { id: "u1", kind: "message", model: [{ role: "user", content: "Hello", timestamp: 1 }] },
        { id: "a1", kind: "message", model: [{ role: "assistant", content: [{ type: "text", text: "Hi!" }] }] },
      ],
    })
  })

  it("stays backwards-compatible with snapshots that have no activeThread", () => {
    const old = legacySnapshot()
    const hot = decode(JSON.stringify(old))
    expect(hot).toEqual(old)
    expect(hot.activeThread).toBeUndefined()
  })

  it("rejects malformed activeThread records", () => {
    const base = legacySnapshot()
    expect(readHotSnapshot(storageWith(JSON.stringify({ ...base, activeThread: { entries: [] } })))).toBeNull()
    expect(readHotSnapshot(storageWith(JSON.stringify({ ...base, activeThread: { id: "main", entries: "nope" } })))).toBeNull()
    expect(readHotSnapshot(storageWith(JSON.stringify({ ...base, activeThread: "nope" })))).toBeNull()
  })

  it("keeps at most the newest 36 active thread entries while preserving the stream cursor and mainMeta", () => {
    const entries = Array.from({ length: 50 }, (_, i) => ({
      id: `e${i}`,
      kind: "message",
      model: [{ role: "user", content: `entry-${i}` }],
    }))
    const hot = decode(
      serializeHotSnapshot({
        savedAt: 1,
        sessions: [{ id: "main", title: "Yuki", updatedAt: 1 }],
        mainMeta: { config: { model: "iceman-contributor-free", thinkingLevel: "medium" } },
        activeThread: { id: "main", stream: { streamId: "stream-9", seq: 42 }, entries },
      }),
    )
    expect(hot.mainMeta).toEqual({ config: { model: "iceman-contributor-free", thinkingLevel: "medium" } })
    expect(hot.activeThread?.stream).toEqual({ streamId: "stream-9", seq: 42 })
    expect(hot.activeThread?.hasOlder).toBe(true)
    expect(hot.activeThread?.entries.map((entry) => (entry as { id: string }).id)).toEqual(
      entries.slice(-36).map((entry) => entry.id),
    )
  })

  it("stays within the 96 KB budget by shrinking activeThread entries from the front, down to 4", () => {
    const entries = Array.from({ length: 24 }, (_, i) => ({
      id: `e${i}`,
      kind: "message",
      model: [{ role: "user", content: `${i}:${"a".repeat(5000)}` }],
    }))
    const serialized = serializeHotSnapshot({
      savedAt: 1,
      sessions: [{ id: "main", title: "Yuki", updatedAt: 1 }],
      activeThread: { id: "main", stream: { streamId: "stream-9", seq: 42 }, entries },
    })
    expect(bytes(serialized)).toBeLessThanOrEqual(HOT_SNAPSHOT_MAX_BYTES)
    const hot = decode(serialized)
    const kept = hot.activeThread?.entries ?? []
    expect(kept.length).toBeGreaterThanOrEqual(4)
    expect(kept.length).toBeLessThan(24)
    expect(hot.activeThread?.stream).toEqual({ streamId: "stream-9", seq: 42 })
    expect(kept.at(-1)).toMatchObject({ id: "e23" })
    expect(kept.map((entry) => (entry as { id: string }).id)).toEqual(
      entries.slice(-kept.length).map((entry) => entry.id),
    )
  })

  it("drops activeThread entirely when even 4 entries exceed the budget", () => {
    const entries = Array.from({ length: 8 }, (_, i) => ({
      id: `e${i}`,
      kind: "message",
      model: [{ role: "user", content: `${i}:${"b".repeat(30_000)}` }],
    }))
    const serialized = serializeHotSnapshot({
      savedAt: 1,
      sessions: [{ id: "main", title: "Yuki", updatedAt: 1 }],
      activeThread: { id: "main", entries },
    })
    expect(bytes(serialized)).toBeLessThanOrEqual(HOT_SNAPSHOT_MAX_BYTES)
    const hot = decode(serialized)
    expect(hot.activeThread).toBeUndefined()
    expect(hot.sessions).toEqual([{ id: "main", title: "Yuki", updatedAt: 1 }])
  })

  it("drops session previews before trimming tail sessions", () => {
    const sessions = Array.from({ length: 25 }, (_, i) => ({
      id: `s${i}`,
      title: "t",
      updatedAt: 1,
      preview: "p".repeat(160),
      needs: "n".repeat(3_780),
    }))
    const serialized = serializeHotSnapshot({
      savedAt: 1,
      sessions,
      activeThread: { id: "s0", entries: [{ id: "e0", kind: "message", model: [{ role: "user", content: "hi" }] }] },
    })
    expect(bytes(serialized)).toBeLessThanOrEqual(HOT_SNAPSHOT_MAX_BYTES)
    const hot = decode(serialized)
    expect(hot.activeThread).toBeUndefined()
    expect(hot.sessions).toHaveLength(25)
    expect(hot.sessions.every((session) => session.preview === undefined)).toBe(true)
  })

  it("trims tail sessions when previews alone cannot fit the budget", () => {
    const sessions = Array.from({ length: 25 }, (_, i) => ({
      id: `s${i}`,
      title: "t",
      updatedAt: 1,
      preview: "p".repeat(160),
      needs: "n".repeat(5_500),
    }))
    const serialized = serializeHotSnapshot({ savedAt: 1, sessions })
    expect(bytes(serialized)).toBeLessThanOrEqual(HOT_SNAPSHOT_MAX_BYTES)
    const hot = decode(serialized)
    expect(hot.sessions.length).toBeGreaterThan(0)
    expect(hot.sessions.length).toBeLessThan(25)
    expect(hot.sessions[0]?.id).toBe("s0")
    expect(hot.sessions.every((session) => session.preview === undefined)).toBe(true)
  })

  it("drops large data URIs and tool bodies without losing the surrounding conversation", () => {
    const serialized = serializeHotSnapshot({
      savedAt: 1,
      sessions: [{ id: "main", title: "Yuki", updatedAt: 1 }],
      activeThread: {
        id: "main",
        entries: [
          {
            id: "img",
            kind: "message",
            model: [
              {
                role: "user",
                content: [
                  { type: "text", text: "look at this" },
                  { type: "image", data: `data:image/png;base64,${"A".repeat(4_000)}`, mimeType: "image/png" },
                ],
              },
            ],
          },
          {
            id: "tool",
            kind: "message",
            model: [
              {
                role: "toolResult",
                toolCallId: "c1",
                toolName: "fetch",
                content: [{ type: "text", text: "x".repeat(4_000) }],
              },
            ],
          },
          {
            id: "call",
            kind: "message",
            model: [
              {
                role: "assistant",
                content: [{ type: "toolCall", id: "c2", name: "big", arguments: { blob: "y".repeat(4_000) } }],
              },
            ],
          },
          { id: "ok", kind: "message", model: [{ role: "user", content: "done" }] },
        ],
      },
    })
    expect(bytes(serialized)).toBeLessThanOrEqual(HOT_SNAPSHOT_MAX_BYTES)
    expect(serialized).not.toContain("data:image")
    expect(serialized).not.toContain("x".repeat(100))
    expect(serialized).not.toContain("y".repeat(100))
    const hot = decode(serialized)
    const entries = hot.activeThread?.entries as Array<{ id: string; model?: Array<Record<string, unknown>> }>
    const image = entries.find((entry) => entry.id === "img")
    expect(image?.model?.[0]?.content).toEqual([{ type: "text", text: "look at this" }])
    const tool = entries.find((entry) => entry.id === "tool")
    expect(tool?.model?.[0]).toMatchObject({ content: [], body: { omitted: true } })
    const toolBody = tool?.model?.[0]?.body as { bytes?: number } | undefined
    expect(toolBody?.bytes).toBeGreaterThan(2 * 1024)
    const call = entries.find((entry) => entry.id === "call")
    const callContent = call?.model?.[0]?.content as Array<Record<string, unknown>> | undefined
    const block = callContent?.[0]
    expect(block).toMatchObject({ arguments: {}, argumentsOmitted: { omitted: true } })
    const argsOmitted = block?.argumentsOmitted as { bytes?: number } | undefined
    expect(argsOmitted?.bytes).toBeGreaterThan(2 * 1024)
    expect(entries.find((entry) => entry.id === "ok")).toMatchObject({
      model: [{ role: "user", content: "done" }],
    })
  })
})
