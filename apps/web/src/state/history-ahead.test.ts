// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest"

vi.mock("~/backend/connection-layer", () => import("~/fixtures/connection"))

/** A backend holding `total` entries per chat, served as the newest 60 and then pages of 60 before a cursor. */
const backend = vi.hoisted(() => {
  const total = 300
  const entry = (i: number) => ({ id: `e${i}`, kind: "message", model: [{ role: "user", content: `message ${i}`, timestamp: 1_000 + i }] })
  const all = Array.from({ length: total }, (_, i) => entry(i))
  const state = {
    all,
    pages: [] as string[],
    refuse: false,
    subscribes: new Map<string, (event: unknown) => void>(),
  }
  return state
})
vi.mock("~/backend/calls", async () => {
  const { RequestError } = await import("~/backend/connection-model")
  return {
    callBackend: async (tag: string, payload: { before: string; limit: number }) => {
      if (tag !== "chat.history") return new Promise(() => {})
      backend.pages.push(payload.before)
      if (backend.refuse) throw new RequestError({ code: "unreachable", message: "backend unreachable" })
      const end = backend.all.findIndex((entry) => entry.id === payload.before)
      const start = Math.max(0, end - payload.limit)
      return { entries: backend.all.slice(start, end), hasOlder: start > 0, oldestCursor: backend.all[start]?.id ?? null }
    },
    isBackendConnected: () => true,
    subscribeBackend: (_tag: string, payload: () => { sessionId: string }, receive: (event: unknown) => void) => {
      backend.subscribes.set(payload().sessionId, receive)
      return () => undefined
    },
  }
})

const { bootApp, openThread, prefetchHistory, warmThread } = await import("./app-store")

const snapshot = (window: { hasOlder: boolean; oldestCursor: string | null }) => ({
  type: "snapshot",
  streamId: "s1",
  seq: 1,
  entries: backend.all.slice(-60),
  live: null,
  streaming: null,
  rev: 0,
  steps: [],
  queued: [],
  placed: [],
  window,
})

const open = (id: string) => {
  openThread(id)
  backend.subscribes.get(id)?.({ ...snapshot({ hasOlder: true, oldestCursor: "e240" }) })
}

describe("history loaded ahead of the reader", () => {
  bootApp()

  it("chains pages back to back, each from the oldest entry loaded, until enough is in memory", async () => {
    backend.pages = []
    open("chat-a")
    await prefetchHistory("chat-a", 200)
    expect(backend.pages).toEqual(["e240", "e180", "e120"])
  })

  it("stops at the start of the chat", async () => {
    backend.pages = []
    open("chat-b")
    await prefetchHistory("chat-b", 10_000)
    expect(backend.pages).toEqual(["e240", "e180", "e120", "e60"])
    await prefetchHistory("chat-b", 10_000)
    expect(backend.pages).toHaveLength(4)
  })

  it("asks for each page once while one is in flight", async () => {
    backend.pages = []
    open("chat-c")
    await Promise.all([prefetchHistory("chat-c", 120), prefetchHistory("chat-c", 120), prefetchHistory("chat-c", 120)])
    expect(backend.pages).toEqual(["e240"])
  })

  it("stops quietly when the backend can't answer, so scrolling can ask again", async () => {
    backend.pages = []
    backend.refuse = true
    open("chat-d")
    await expect(prefetchHistory("chat-d", 200)).resolves.toBeUndefined()
    expect(backend.pages).toEqual(["e240"])
    backend.refuse = false
    await prefetchHistory("chat-d", 200)
    expect(backend.pages).toEqual(["e240", "e240", "e180", "e120"])
  })

  it("starts loading a hovered chat's history as soon as its window arrives", async () => {
    backend.pages = []
    warmThread("chat-e")
    expect(backend.pages).toEqual([])
    backend.subscribes.get("chat-e")?.(snapshot({ hasOlder: true, oldestCursor: "e240" }))
    await vi.waitFor(() => expect(backend.pages).toEqual(["e240"]))
  })
})
