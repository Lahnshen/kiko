// @vitest-environment happy-dom
import { expect, it, vi } from "vitest"

vi.mock("~/backend/connection-layer", () => import("~/fixtures/connection"))

const THREAD = "chat_01ABCDEFGHJKMNPQRSTVWXYZ00"
const backend = vi.hoisted(() => ({ subscribed: [] as unknown[] }))
vi.mock("~/backend/calls", () => ({
  callBackend: () => new Promise(() => {}),
  isBackendConnected: () => false,
  subscribeBackend: (tag: string, payload: () => unknown) => {
    backend.subscribed.push({ tag, payload: payload() })
    return () => {}
  },
}))
vi.mock("~/lib/idb", async (original) => {
  const real = await original<typeof import("~/lib/idb")>()
  const at = Date.UTC(2026, 11, 12, 9, 0, 0)
  return {
    ...real,
    idb: new Proxy(real.idb, {
      get: (target, key) =>
        key === "bootSnapshot"
          ? async () => ({
              schemaVersion: real.CACHE_SCHEMA_VERSION,
              cacheTrusted: true,
              sessions: [],
              olderSettled: null,
              outbox: [],
              activeThread: {
                sessionId: THREAD,
                entries: [{ id: "u1", kind: "message", model: [{ role: "user", content: "Plan the week", timestamp: at }] }],
                meta: { count: 1, window: { hasOlder: true, oldestCursor: "u1" }, stream: { streamId: "stream-1", seq: 7 } },
              },
            })
          : typeof target[key as keyof typeof target] === "function"
            ? async () => undefined
            : target[key as keyof typeof target],
    }),
  }
})

const { bootApp, useAppStore } = await import("./app-store")

it("subscribes to the thread in the address bar at boot, resuming from its cached stream instead of asking for a full snapshot", async () => {
  window.history.replaceState(null, "", `/c/${THREAD}`)
  bootApp()
  await vi.waitFor(() => expect(backend.subscribed.length).toBeGreaterThan(0))
  await vi.waitFor(() => expect(useAppStore.getState().committed[THREAD]?.hasOlder).toBe(true))
  expect(backend.subscribed[0]).toEqual({ tag: "chat.subscribe", payload: { sessionId: THREAD, streamId: "stream-1", seq: 7 } })
})
