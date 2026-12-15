// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest"
import { limits } from "~/lib/limits"

const backend = vi.hoisted(() => ({ subscribed: [] as string[] }))
vi.mock("~/backend/calls", () => ({
  callBackend: () => new Promise(() => {}),
  isBackendConnected: () => false,
  subscribeBackend: (_tag: string, payload: () => { readonly sessionId: string }) => {
    backend.subscribed.push(payload().sessionId)
    return () => undefined
  },
}))

const { warmThread } = await import("./app-store")

describe("background thread warming", () => {
  it("waits at least 350ms of hover intent before warming", () => {
    expect(limits["preload-intent-ms"]).toBeGreaterThanOrEqual(350)
  })

  it("caps background chat subscriptions so sweeps cannot warm every row", () => {
    for (let i = 0; i < 20; i++) warmThread(`sweep-thread-${i}`)
    expect(backend.subscribed).toHaveLength(limits["prefetch-chats"])
    warmThread("sweep-thread-0")
    expect(backend.subscribed).toHaveLength(limits["prefetch-chats"])
  })
})
