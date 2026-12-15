// @vitest-environment happy-dom
import { RegistryContext } from "@effect/atom-react"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as AtomRegistry from "effect/reactivity/AtomRegistry"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { runtime } from "~/lib/runtime"
import { AuthBridgeHost, cachedOwner, type KikoAuth, useKikoAuth } from "./auth-react"
import { AuthSession, type AuthState } from "./AuthSession"
import { BackendConfig, type StoredBackend } from "./BackendConfig"
import { BackendSync } from "./BackendSync"

const KEY = `pk_test_${btoa("clerk.example.test$")}`
const bridge = vi.hoisted(() => ({ fail: false, rendered: [] as string[] }))

vi.mock("./ClerkBridge", () => ({
  default: ({ publishableKey }: { readonly publishableKey: string }) => {
    if (bridge.fail) throw new Error("clerk chunk broke")
    bridge.rendered.push(publishableKey)
    return createElement("span", null, `clerk bridge ${publishableKey}`)
  },
}))

const backend = (clerkUserId: string): StoredBackend => ({
  backendOrigin: "https://kiko.user.workers.dev",
  clerkUserId,
  cfAccountId: null,
  cfSubdomain: null,
  workerName: null,
  r2Enabled: false,
  maxFileBytes: 1,
  deployedVersion: null,
  latestVersion: null,
  updateAvailable: false,
})

let root: Root | undefined
const container = () => document.body.querySelector("#root") ?? document.body.appendChild(Object.assign(document.createElement("div"), { id: "root" }))
const render = async (element: ReturnType<typeof createElement>) => {
  root ??= createRoot(container())
  await act(async () => root!.render(createElement(RegistryContext.Provider, { value: AtomRegistry.make() }, element)))
}

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
  vi.stubGlobal("WebSocket", class {})
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ connected: false }), { headers: { "content-type": "application/json" } }))
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  bridge.fail = false
  bridge.rendered.length = 0
})

describe("cachedOwner", () => {
  const owner = (state: AuthState, hintUserId: string | null, stored: StoredBackend | null) => cachedOwner({ state, hintUserId, backend: stored })
  it("is the signed-in user when the stored backend is theirs", () => {
    expect(owner({ _tag: "SignedIn", user: { id: "u1", name: null, email: null } }, null, backend("u1"))).toBe("u1")
    expect(owner({ _tag: "SignedIn", user: { id: "u1", name: null, email: null } }, "u1", backend("u2"))).toBeNull()
  })
  it("is the cookie's user while Clerk loads or is unreachable", () => {
    expect(owner({ _tag: "Loading", slow: false }, "u1", backend("u1"))).toBe("u1")
    expect(owner({ _tag: "Unavailable" }, "u1", backend("u1"))).toBe("u1")
    expect(owner({ _tag: "Loading", slow: true }, "u2", backend("u1"))).toBeNull()
    expect(owner({ _tag: "Loading", slow: false }, null, backend("u1"))).toBeNull()
  })
  it("is nobody when signed out, disabled or without a backend", () => {
    expect(owner({ _tag: "SignedOut" }, "u1", backend("u1"))).toBeNull()
    expect(owner({ _tag: "Disabled" }, "u1", backend("u1"))).toBeNull()
    expect(owner({ _tag: "SignedIn", user: { id: "u1", name: null, email: null } }, "u1", null)).toBeNull()
  })
})

describe("useKikoAuth", () => {
  it("reads sign-in, the stored backend and a newer web build", async () => {
    let auth: KikoAuth | undefined
    const Probe = () => {
      auth = useKikoAuth()
      return null
    }
    await render(createElement(Probe))
    expect(auth).toMatchObject({ state: { _tag: "Loading" }, enabled: true, isLoaded: false, isSignedIn: false, userId: null, backend: null, webUpdateAvailable: false, latestWebBuildId: null, hintUserId: null })
    await act(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          yield* (yield* AuthSession).publish({ _tag: "SignedIn", user: { id: "u1", name: "Ada", email: "ada@example.test" } })
          yield* (yield* BackendConfig).set(Option.some(backend("u1")))
          yield* SubscriptionRef.set((yield* BackendSync).latestWebBuildId, Option.some("build-9"))
          yield* SubscriptionRef.set((yield* BackendSync).syncing, true)
        }),
      ),
    )
    expect(auth).toMatchObject({
      enabled: true,
      isLoaded: true,
      isSignedIn: true,
      userId: "u1",
      userName: "Ada",
      userEmail: "ada@example.test",
      backend: backend("u1"),
      backendSyncing: true,
      latestWebBuildId: "build-9",
      webUpdateAvailable: true,
    })
    const opened: Array<string | undefined> = []
    await act(() =>
      runtime.runPromise(
        Effect.flatMap(AuthSession, (session) =>
          session.attachClerk({ getToken: async () => "jwt", openSignIn: async (email) => void opened.push(email), preloadSignIn: () => {}, signOut: async () => {} }),
        ),
      ),
    )
    auth?.openSignIn({ email: "ada@example.test" })
    auth?.openSignIn()
    await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
    expect(opened).toEqual(["ada@example.test", undefined])
    expect(await auth?.getToken()).toBe("jwt")
  })
})

describe("AuthBridgeHost", () => {
  it("mounts the Clerk bridge with the publishable key", async () => {
    await render(createElement(AuthBridgeHost))
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)))
    expect(bridge.rendered).toContain(KEY)
    expect(container().textContent).toBe(`clerk bridge ${KEY}`)
  })

  it("reports sign-in as unavailable when the bridge cannot render", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    bridge.fail = true
    await render(createElement(AuthBridgeHost))
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)))
    const state = await runtime.runPromise(Effect.flatMap(AuthSession, (auth) => SubscriptionRef.get(auth.state)))
    expect(state).toEqual({ _tag: "Unavailable" })
  })

  it("renders nothing without a publishable key", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "")
    await render(createElement(AuthBridgeHost))
    expect(container().textContent).toBe("")
    expect(bridge.rendered).toEqual([])
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
  })
})
