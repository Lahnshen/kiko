// @vitest-environment happy-dom
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { runtime } from "~/lib/runtime"
import { useAppStore } from "~/state/app-store"
import { FakeBackend, FakeWebSocket, HEALTHY, json, useBackend } from "~/testing/fake-backend"
import { AuthSession } from "./AuthSession"
import { BackendConfig, type StoredBackend } from "./BackendConfig"
import * as LiveSync from "./LiveSync"

const KEY = `pk_test_${btoa("clerk.example.test$")}`
const ORIGIN = "https://kiko.user.workers.dev"

const stored: StoredBackend = {
  backendOrigin: ORIGIN,
  clerkUserId: "user_1",
  cfAccountId: null,
  cfSubdomain: null,
  workerName: null,
  r2Enabled: false,
  maxFileBytes: 1,
  deployedVersion: null,
  latestVersion: null,
  updateAvailable: false,
}

const thread = (id: string, title: string) => ({
  id,
  title,
  preview: "",
  messageCount: 1,
  updatedAt: 1,
  busy: false,
  mine: true,
  needs: null,
  needsKind: null,
  meta: { icon: null, tone: null, titleSource: "user", readAt: 0, pinned: false, pinnedAt: null, folder: null, snoozedUntil: null, archived: false, settledAt: null, unread: false, title },
  subagents: [],
})

const backend = useBackend(new FakeBackend())
let threads = [thread("chat_lisbon", "Lisbon")]
backend.rpc = (tag) => (tag === "session.list" ? { value: { threads } } : { value: null })
backend.http = (url) => {
  if (url.pathname === "/api/v1/health") return json(HEALTHY)
  if (url.pathname === "/api/control/backend") return json({ connected: true, backend: { ...stored, updatedAt: 1 } })
  return new Response(null, { status: 404 })
}

const until = async (check: () => boolean, what: string, ms = 3_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

beforeAll(() => {
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
  vi.stubGlobal("WebSocket", FakeWebSocket)
  vi.stubGlobal("fetch", backend.fetch)
})
afterAll(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("connecting to the backend", () => {
  it("shows a change made while the app-event subscription was still opening", async () => {
    backend.holdSubscribedAck = true
    runtime.runFork(Layer.launch(LiveSync.layer))
    await runtime.runPromise(
      Effect.gen(function* () {
        yield* (yield* BackendConfig).set(Option.some(stored))
        yield* (yield* AuthSession).publish({ _tag: "SignedIn", user: { id: "user_1", name: null, email: null } })
      }),
    )
    await until(() => backend.open.some((socket) => [...socket.streams.values()].includes("events.subscribe")), "the app-event subscription request")
    await new Promise((resolve) => setTimeout(resolve, 50))
    threads = [...threads, thread("chat_visa", "Visa")]
    backend.releaseSubscribedAcks()
    await until(() => useAppStore.getState().sessions.some((session) => session.id === "chat_visa"), "the thread created in the window")
    expect(useAppStore.getState().sessions.map((session) => session.id).sort()).toEqual(["chat_lisbon", "chat_visa"])
  })
})
