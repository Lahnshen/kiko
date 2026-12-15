// @vitest-environment happy-dom
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { runtime } from "~/lib/runtime"
import { FakeBackend, FakeWebSocket, HEALTHY, json, useBackend } from "~/testing/fake-backend"
import { refreshBackend } from "./actions"
import { AuthSession } from "./AuthSession"
import { reconnectNow } from "./calls"
import type { ConnectionPhase } from "./connection-model"
import { ConnectionSupervisor } from "./ConnectionSupervisor"

const KEY = `pk_test_${btoa("clerk.example.test$")}`
const connected = {
  backendOrigin: "https://kiko.user.workers.dev",
  accessKey: "key-1",
  cfAccountId: "acct",
  cfSubdomain: "user",
  workerName: "yuki",
  r2Enabled: false,
  maxFileBytes: 1,
  deployedVersion: "0.4.0",
  latestVersion: "0.4.0",
  updateAvailable: false,
  updatedAt: 1,
}

let connectedElsewhere = false
let backendAnswers = 0
const backend = useBackend(new FakeBackend())
backend.http = (url) => {
  if (url.pathname === "/api/v1/health") return json(HEALTHY)
  if (url.pathname === "/api/control/health") return json({ webBuildId: null, latestServerVersion: "0.4.0", cfOAuthClientId: "", cfOAuthRedirectUri: "" })
  if (url.pathname === "/api/control/backend") {
    backendAnswers++
    return json(connectedElsewhere ? { connected: true, backend: connected } : { connected: false, latestVersion: "0.4.0" })
  }
  return new Response(null, { status: 404 })
}

const phaseWhere = (match: (phase: ConnectionPhase) => boolean, ms = 3_000) =>
  runtime.runPromise(
    Effect.flatMap(ConnectionSupervisor, (connection) =>
      SubscriptionRef.changes(connection.phase).pipe(Stream.filter(match), Stream.runHead, Effect.map(Option.getOrThrow), Effect.timeout(ms)),
    ),
  )

beforeAll(() => {
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
  vi.stubGlobal("WebSocket", FakeWebSocket)
  vi.stubGlobal("fetch", backend.fetch)
})
afterAll(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("no backend connected", () => {
  it("connects to a backend set up elsewhere once the user checks again, without reloading the page", async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        yield* auth.attachClerk({ getToken: async () => "jwt-1", openSignIn: async () => undefined, preloadSignIn: () => undefined, signOut: async () => undefined })
        yield* auth.publish({ _tag: "SignedIn", user: { id: "user_1", name: null, email: null } })
      }),
    )
    expect(await phaseWhere((phase) => phase._tag === "Blocked")).toMatchObject({ error: { reason: "no_backend" } })
    await vi.waitFor(() => expect(backendAnswers).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 50))
    connectedElsewhere = true
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => undefined)

    await refreshBackend().then(reconnectNow)

    expect(await phaseWhere((phase) => phase._tag === "Connected")).toMatchObject({ _tag: "Connected" })
    expect(reload).not.toHaveBeenCalled()
  })
})
