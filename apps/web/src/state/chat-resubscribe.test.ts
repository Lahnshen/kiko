// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest"

vi.mock("~/backend/connection-layer", () => import("~/fixtures/connection"))

const backend = vi.hoisted(() => ({ subscribes: [] as { payload: () => unknown, receive: (event: unknown) => void }[], cancelled: 0 }))
vi.mock("~/backend/calls", () => ({
  callBackend: () => new Promise(() => {}),
  isBackendConnected: () => true,
  subscribeBackend: (_tag: string, payload: () => unknown, receive: (event: unknown) => void) => {
    backend.subscribes.push({ payload, receive })
    return () => void backend.cancelled++
  },
}))

const { bootApp, openThread } = await import("./app-store")

describe("the open chat after the network returns", () => {
  it("asks the backend for a fresh snapshot of the open chat, so live state missed while offline is restored", () => {
    bootApp()
    openThread("chat-open")
    const before = backend.subscribes.length
    window.dispatchEvent(new Event("online"))
    expect(backend.subscribes.slice(before)).toHaveLength(1)
    const repair = backend.subscribes[before]!
    const snapshot = { type: "snapshot", streamId: "new", seq: 9, entries: [], live: null, streaming: null, rev: 0, steps: [], queued: [], placed: [] }
    backend.subscribes[before - 1]!.receive(snapshot)
    expect(repair.payload()).toEqual({ sessionId: "chat-open" })
    expect(repair.payload()).toEqual({ sessionId: "chat-open" })
    repair.receive(snapshot)
    expect(repair.payload()).toEqual({ sessionId: "chat-open", streamId: "new", seq: 9 })
    expect(backend.cancelled).toBe(1)
  })
})
