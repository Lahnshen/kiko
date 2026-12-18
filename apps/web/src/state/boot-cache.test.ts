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

const entry = (id: string) => ({
  id,
  kind: "message",
  model: [{ role: "user", content: `message ${id}`, timestamp: 1 }],
})

const cachedEntries = [entry("e1"), entry("e2"), entry("e3"), entry("e4")]
const cachedSteps = {
  "step-1": { id: "step-1", kind: "thinking", startedAt: 1_000, endedAt: 15_000, status: "done" },
}

vi.mock("~/lib/idb", async (original) => {
  const real = await original<typeof import("~/lib/idb")>()
  return {
    ...real,
    idb: new Proxy(real.idb, {
      get: (target, key) =>
        key === "bootSnapshot"
          ? async () => ({
              schemaVersion: real.CACHE_SCHEMA_VERSION,
              cacheTrusted: true,
              sessions: [],
              mainMeta: { config: { model: "iceman-contributor-free" } },
              olderSettled: null,
              outbox: [],
              activeThread: {
                sessionId: THREAD,
                entries: cachedEntries,
                meta: {
                  count: cachedEntries.length,
                  window: { hasOlder: false, oldestCursor: "e1" },
                  stream: { streamId: "stream-1", seq: 7 },
                  steps: cachedSteps,
                },
              },
            })
          : typeof target[key as keyof typeof target] === "function"
            ? async () => undefined
            : target[key as keyof typeof target],
    }),
  }
})

it.each(["e4", "orphan"])(
  "holds L0 via hotPartial/restoringThread on compact or disjoint hot tail (%s), then restores full IDB rows, steps, and stream cursor",
  async (id) => {
    vi.resetModules()
    backend.subscribed.length = 0
    const { bootApp, hydrateHotThread, useAppStore } = await import("./app-store")
    window.history.replaceState(null, "", `/c/${THREAD}`)
    // Frame 0 paints only the newest hot-snapshot suffix, with no stream cursor because it was sliced.
    hydrateHotThread(THREAD, [{ ...entry("compact"), id }], { hasOlder: true })
    expect(useAppStore.getState().committed[THREAD]?.entries.map((item) => item.id)).toEqual([id])
    expect(useAppStore.getState().committed[THREAD]?.hasOlder).toBe(true)
    expect(useAppStore.getState().committed[THREAD]?.hotPartial).toBe(true)

    bootApp()
    expect(useAppStore.getState().restoringThread).toBe(THREAD)

    await vi.waitFor(() =>
      expect(useAppStore.getState().committed[THREAD]?.entries.map((item) => item.id)).toEqual([
        "e1",
        "e2",
        "e3",
        "e4",
      ]),
    )
    expect(useAppStore.getState().restoringThread).toBeNull()
    expect(useAppStore.getState().committed[THREAD]?.entries[3]).toEqual(cachedEntries[3])
    expect(useAppStore.getState().committed[THREAD]?.hasOlder).toBe(false)
    expect(useAppStore.getState().committed[THREAD]?.hotPartial).toBe(false)
    expect(useAppStore.getState().committed[THREAD]?.steps).toEqual(cachedSteps)
    await vi.waitFor(() => expect(backend.subscribed.length).toBeGreaterThan(0))
    expect(backend.subscribed[0]).toEqual({
      tag: "chat.subscribe",
      payload: { sessionId: THREAD, streamId: "stream-1", seq: 7 },
    })
  },
)

it("never lets an older larger IDB snapshot overwrite a newer stream-backed hot tail, and hydrates mainMeta", async () => {
  vi.resetModules()
  backend.subscribed.length = 0
  const { bootApp, hydrateHotThread, useAppStore } = await import("./app-store")
  window.history.replaceState(null, "", `/c/${THREAD}`)
  // Hot snapshot has a newer stream seq (15 > IDB's 7) with disjoint newer entries.
  hydrateHotThread(
    THREAD,
    [
      { id: "new-1", kind: "message", model: [{ role: "user", content: "delete all the files", timestamp: 200 }] },
      { id: "new-2", kind: "message", model: [{ role: "assistant", content: [{ type: "text", text: "Done." }], timestamp: 201 }] },
    ],
    { hasOlder: true, stream: { streamId: "stream-1", seq: 15 } },
  )
  bootApp()
  await vi.waitFor(() => expect(useAppStore.getState().restoringThread).toBeNull())
  expect(useAppStore.getState().committed[THREAD]?.entries.map((item) => item.id)).toEqual(["new-1", "new-2"])
  expect(useAppStore.getState().mainMeta?.config?.model).toBe("iceman-contributor-free")
  await vi.waitFor(() => expect(backend.subscribed.length).toBeGreaterThan(0))
  expect(backend.subscribed[0]).toEqual({
    tag: "chat.subscribe",
    payload: { sessionId: THREAD, streamId: "stream-1", seq: 15 },
  })
})
