// @vitest-environment happy-dom
import * as Effect from "effect/Effect"
import * as AsyncResult from "effect/reactivity/AsyncResult"
import * as AtomRegistry from "effect/reactivity/AtomRegistry"
import * as Option from "effect/Option"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { runtime } from "~/lib/runtime"
import { FakeBackend, FakeWebSocket, HEALTHY, json, useBackend } from "~/testing/fake-backend"
import { forgetBackend, getAuthToken, openSignIn, refreshBackend, signOut } from "./actions"
import { authStateAtom, backendConfigAtom, backendSyncingAtom, latestWebBuildIdAtom, sessionHintAtom } from "./atoms"
import { AuthSession, type ClerkHandle } from "./AuthSession"
import { BACKEND_CONFIG_KEY, BackendConfig, type StoredBackend } from "./BackendConfig"
import { BackendSync } from "./BackendSync"
import { callBackend, isBackendConnected, reconnectNow, subscribeBackend } from "./calls"
import { ConnectionSupervisor } from "./ConnectionSupervisor"
import { chooseConnectAccount, connectJobAtom, connectJobPollDelayMs, retryConnectJob } from "./connect-job"

const KEY = `pk_test_${btoa("clerk.example.test$")}`
const ORIGIN = "https://kiko.user.workers.dev"

const connected = {
  backendOrigin: ORIGIN,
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

const backend = useBackend(new FakeBackend())
let controlBackend: () => Response = () => json({ connected: true, backend: connected })
let jobStates: string[] = []
let jobPolls = 0
backend.http = (url) => {
  if (url.pathname === "/api/v1/health") return json(HEALTHY)
  if (url.pathname === "/api/control/health") return json({ webBuildId: null, latestServerVersion: "0.4.0", cfOAuthClientId: "", cfOAuthRedirectUri: "" })
  if (url.pathname === "/api/control/backend") return controlBackend()
  if (url.pathname === "/api/control/jobs/job-1" || url.pathname === "/api/control/jobs/job-2") {
    jobPolls++
    const state = jobStates.length > 1 ? jobStates.shift()! : jobStates[0]!
    const id = url.pathname.split("/").pop()!
    return json({ id, state, step: state, startedAt: 1, updatedAt: 2 })
  }
  return new Response(null, { status: 404 })
}

const clerkCalls: string[] = []
const clerk: ClerkHandle = {
  getToken: async () => "jwt-1",
  openSignIn: async (email) => void clerkCalls.push(`open ${email ?? "-"}`),
  preloadSignIn: () => undefined,
  signOut: async () => void clerkCalls.push("signOut"),
}

const withAuth = <A>(f: (auth: AuthSession["Service"]) => Effect.Effect<A>) => runtime.runPromise(Effect.flatMap(AuthSession, f))
const until = async (check: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const registry = AtomRegistry.make()

beforeAll(() => {
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
  vi.stubGlobal("WebSocket", FakeWebSocket)
  vi.stubGlobal("fetch", backend.fetch)
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { sendBeacon: () => true }))
  ;(globalThis as { __KIKO_WEB_BUILD_ID__?: string }).__KIKO_WEB_BUILD_ID__ = "build-1"
})
afterAll(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("sign-in actions", () => {
  it("expose the auth state and the cookie hint as atoms", async () => {
    expect(registry.get(authStateAtom)).toEqual({ _tag: "Loading", slow: false })
    expect(registry.get(sessionHintAtom)).toBeNull()
    await withAuth((auth) => auth.publish({ _tag: "SignedOut" }))
    expect(registry.get(authStateAtom)).toEqual({ _tag: "SignedOut" })
  })

  it("answer no token while signed out", async () => {
    expect(await getAuthToken()).toBeNull()
    expect(await refreshBackend()).toBeNull()
  })

  it("open sign-in once Clerk is attached, and sign out through it", async () => {
    const opening = openSignIn("ada@example.test")
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(clerkCalls).toEqual([])
    await withAuth((auth) => auth.attachClerk(clerk))
    await opening
    await signOut()
    expect(clerkCalls).toEqual(["open ada@example.test", "signOut"])
  })

  it("hand out Clerk's token once signed in", async () => {
    await withAuth((auth) => auth.publish({ _tag: "SignedIn", user: { id: "user_1", name: "Ada", email: null } }))
    expect(await getAuthToken()).toBe("jwt-1")
  })
})

describe("backend actions", () => {
  it("store the control plane's backend and expose it as an atom", async () => {
    await until(() => localStorage.getItem(BACKEND_CONFIG_KEY) !== null)
    const stored = await refreshBackend()
    expect(stored).toEqual({ ...connected, clerkUserId: "user_1" })
    expect(registry.get(backendConfigAtom)).toEqual(Option.some({ ...connected, clerkUserId: "user_1" }))
    expect(registry.get(backendSyncingAtom)).toBe(false)
    expect(registry.get(latestWebBuildIdAtom)).toEqual(Option.none())
  })

  it("answer null when the control plane fails", async () => {
    controlBackend = () => json({}, 500)
    expect(await refreshBackend()).toBeNull()
    controlBackend = () => json({ connected: true, backend: connected })
  })

  it("write through to the service a service atom reads", async () => {
    const syncing = () => runtime.runPromise(Effect.flatMap(BackendSync, (sync) => SubscriptionRef.get(sync.syncing)))
    registry.set(backendSyncingAtom, true)
    expect(await syncing()).toBe(true)
    registry.set(backendSyncingAtom, false)
    expect(await syncing()).toBe(false)
  })
})

describe("backend calls", () => {
  it("reach the backend once a socket is open", async () => {
    await until(() => isBackendConnected())
    backend.rpc = (tag) => ({ value: { tag, theme: "dark" } })
    expect(await callBackend("settings.get", {})).toEqual({ tag: "settings.get", theme: "dark" })
  })

  it("stop a call whose signal aborts, and tell the backend", async () => {
    backend.rpc = () => "hang"
    const controller = new AbortController()
    const asked = backend.requests.length
    const answer = callBackend("settings.get", {}, { signal: controller.signal })
    await until(() => backend.requests.length > asked)
    controller.abort()
    await expect(answer).rejects.toBeDefined()
    await until(() => backend.interrupted.includes("settings.get"))
  })

  it("reject with the backend's refusal", async () => {
    backend.rpc = () => ({ failure: { code: "forbidden", message: "Not yours" } })
    await expect(callBackend("settings.get", {})).rejects.toMatchObject({ _tag: "RequestError", code: "forbidden", message: "Not yours" })
  })

  it("follow a chat subscription until it is cancelled", async () => {
    const events: unknown[] = []
    const cancel = subscribeBackend("chat.subscribe", () => ({ sessionId: "main" }) as never, (event) => void events.push(event))
    await until(() => backend.open.some((socket) => [...socket.streams.values()].includes("chat.subscribe")))
    backend.emit({ type: "synced", seq: 4 }, "chat.subscribe")
    await until(() => events.length === 1)
    cancel()
    await until(() => !backend.open.some((socket) => [...socket.streams.values()].includes("chat.subscribe")))
    expect(events).toHaveLength(1)
  })

  it("redial on request instead of waiting out a long backoff", async () => {
    const http = backend.http
    backend.refuseSocket = true
    backend.http = (url, init) => (url.pathname === "/api/v1/health" ? json({}, 503, { "retry-after": "60" }) : http(url, init))
    backend.open[0]!.drop()
    const phase = () => runtime.runSync(Effect.flatMap(ConnectionSupervisor, (connection) => SubscriptionRef.get(connection.phase)))
    await until(() => {
      const now = phase()
      return now._tag === "Backoff" && now.error.reason === "backend_starting"
    })
    backend.http = http
    backend.refuseSocket = false
    const sockets = backend.sockets.length
    reconnectNow()
    await until(() => isBackendConnected(), 1_000)
    expect(backend.sockets.length).toBe(sockets + 1)
  })
})

describe("connect jobs", () => {
  it("poll a job until it settles", async () => {
    jobStates = ["uploading", "uploading", "done"]
    const atom = connectJobAtom("job-1")
    const states: string[] = []
    const unmount = registry.mount(atom)
    await until(() => {
      const result = registry.get(atom)
      if (AsyncResult.isSuccess(result) && states.at(-1) !== result.value.state) states.push(result.value.state)
      return states.at(-1) === "done"
    }, 8_000)
    const polls = jobPolls
    await new Promise((resolve) => setTimeout(resolve, 1_800))
    unmount()
    expect(states.at(-1)).toBe("done")
    expect(states[0]).toBe("uploading")
    expect(jobPolls).toBe(polls)
  }, 12_000)

  it("backs off connect-job polling and pauses it while the tab is hidden", async () => {
    expect([0, 1, 2, 3, 9].map(connectJobPollDelayMs)).toEqual([1_500, 3_000, 5_000, 8_000, 8_000])
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    jobStates = ["uploading", "done"]
    const before = jobPolls
    const atom = connectJobAtom("job-2")
    const unmount = registry.mount(atom)
    try {
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(jobPolls).toBe(before)
      visibility.mockReturnValue("visible")
      document.dispatchEvent(new Event("visibilitychange"))
      await until(() => jobPolls === before + 1, 1_000)
      await until(() => jobPolls === before + 2, 3_000)
      expect(jobPolls).toBe(before + 2)
    } finally {
      unmount()
      visibility.mockRestore()
    }
  }, 8_000)

  it("post the chosen account and a retry with the user's token", async () => {
    const seen: string[] = []
    const http = backend.http
    backend.http = (url, init) => {
      if (url.pathname.endsWith("/account") || url.pathname.endsWith("/retry")) {
        seen.push(`${url.pathname} ${init.authorization}`)
        return new Response(null, { status: 204 })
      }
      return http(url, init)
    }
    await chooseConnectAccount("job-1", "acct-2")
    await retryConnectJob("job-1")
    backend.http = http
    expect(seen).toEqual(["/api/control/jobs/job-1/account Bearer jwt-1", "/api/control/jobs/job-1/retry Bearer jwt-1"])
  })
})

describe("forgetting the backend", () => {
  it("clears the stored backend", async () => {
    await forgetBackend()
    expect(localStorage.getItem(BACKEND_CONFIG_KEY)).toBeNull()
    expect(registry.get(backendConfigAtom)).toEqual(Option.none())
    expect(await runtime.runPromise(Effect.flatMap(BackendConfig, (config) => SubscriptionRef.get(config.current)))).toEqual(Option.none())
  })
})

export type { StoredBackend }
