// @vitest-environment happy-dom
import * as Effect from "effect/Effect"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { act, createElement, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { runtime } from "~/lib/runtime"
import { AuthSession } from "./AuthSession"
import ClerkBridge from "./ClerkBridge"

const KEY = `pk_test_${btoa("clerk.example.test$")}`

const clerk = vi.hoisted(() => ({
  status: "ready" as string,
  auth: { isLoaded: false, isSignedIn: false as boolean | undefined, userId: null as string | null },
  user: null as null | {
    firstName?: string | null
    username?: string | null
    fullName?: string | null
    primaryEmailAddress?: { emailAddress: string } | null
  },
  calls: [] as string[],
  providerProps: null as null | Record<string, unknown>,
  uiLoads: [] as string[],
}))

vi.mock("@clerk/react", () => ({
  ClerkProvider: (props: { readonly children: ReactNode } & Record<string, unknown>) => {
    clerk.providerProps = props
    return props.children
  },
  useClerk: () => ({
    status: clerk.status,
    openSignIn: (options?: { initialValues?: { emailAddress?: string } }) => void clerk.calls.push(`openSignIn ${options?.initialValues?.emailAddress ?? "-"}`),
    signOut: async () => void clerk.calls.push("signOut"),
  }),
  useAuth: () => ({ ...clerk.auth, getToken: async () => "clerk-jwt" }),
  useUser: () => ({ user: clerk.user }),
}))

vi.mock("@clerk/ui", () => {
  clerk.uiLoads.push("bundled")
  return { ui: { ClerkUI: "ClerkUI" } }
})

let root: Root | undefined
const render = async () => {
  root ??= createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () => root!.render(createElement(ClerkBridge, { publishableKey: KEY })))
  await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
}
const authState = () => runtime.runPromise(Effect.flatMap(AuthSession, (auth) => SubscriptionRef.get(auth.state)))
const withAuth = <A, E>(f: (auth: AuthSession["Service"]) => Effect.Effect<A, E>) => runtime.runPromise(Effect.flatMap(AuthSession, f))

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
  vi.stubGlobal("WebSocket", class {})
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ connected: false }), { headers: { "content-type": "application/json" } }))
})
beforeEach(() => {
  clerk.status = "ready"
  clerk.auth = { isLoaded: false, isSignedIn: false, userId: null }
  clerk.user = null
  clerk.calls.length = 0
  clerk.uiLoads.length = 0
})
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
})

describe("ClerkBridge", () => {
  it("loads Clerk headless: the UI script waits until something asks for it", async () => {
    clerk.auth = { isLoaded: false, isSignedIn: undefined, userId: null }
    await render()
    expect(clerk.providerProps).toMatchObject({
      publishableKey: KEY,
      prefetchUI: false,
      __internal_clerkJSUrl: `${location.origin}/vendor/clerk/6.50.1/clerk.browser.js`,
    })
    expect(clerk.uiLoads).toEqual([])
    expect(await authState()).toEqual({ _tag: "Loading", slow: false })
  })

  it("sends every finished sign-in, sign-up and sign-out back to this app, never Clerk's default home", async () => {
    await render()
    const home = `${location.origin}/`
    expect(clerk.providerProps).toMatchObject({ signInFallbackRedirectUrl: home, signUpFallbackRedirectUrl: home, afterSignOutUrl: home })
  })

  it("publishes a signed-in user with the best name it has", async () => {
    clerk.auth = { isLoaded: true, isSignedIn: true, userId: "user_1" }
    clerk.user = { firstName: null, username: null, fullName: null, primaryEmailAddress: { emailAddress: "ada@example.test" } }
    await render()
    expect(await authState()).toEqual({ _tag: "SignedIn", user: { id: "user_1", name: "ada", email: "ada@example.test" } })
    clerk.user = { firstName: "Ada", username: "ada", fullName: "Ada Lovelace", primaryEmailAddress: null }
    await render()
    expect(await authState()).toEqual({ _tag: "SignedIn", user: { id: "user_1", name: "Ada", email: null } })
    clerk.user = { firstName: "", username: "lovelace", fullName: "Ada Lovelace" }
    await render()
    expect(await authState()).toMatchObject({ user: { name: "lovelace" } })
    clerk.user = { firstName: "", username: "", fullName: "Ada Lovelace" }
    await render()
    expect(await authState()).toMatchObject({ user: { name: "Ada Lovelace" } })
    clerk.user = null
    await render()
    expect(await authState()).toMatchObject({ user: { name: null, email: null } })
    expect(clerk.uiLoads).toEqual([])
  })

  it("publishes a signed-out visitor and loads the bundled sign-in UI for them into the constructor Clerk was given first", async () => {
    clerk.auth = { isLoaded: false, isSignedIn: undefined, userId: null }
    await render()
    const givenToClerk = clerk.providerProps!.clerkUICtor
    await act(async () => root?.unmount())
    root = undefined
    clerk.auth = { isLoaded: true, isSignedIn: false, userId: null }
    await render()
    expect(await authState()).toEqual({ _tag: "SignedOut" })
    await expect(Promise.race([givenToClerk, new Promise((resolve) => setTimeout(() => resolve("never"), 200))])).resolves.toBe("ClerkUI")
    expect(clerk.uiLoads).toEqual(["bundled"])
  })

  it("publishes Clerk failing to load as unavailable", async () => {
    clerk.status = "error"
    await render()
    expect(await authState()).toEqual({ _tag: "Unavailable" })
  })

  it("lets the app open sign-in, take tokens and sign out through Clerk", async () => {
    clerk.auth = { isLoaded: true, isSignedIn: true, userId: "user_1" }
    await render()
    await withAuth((auth) => auth.openSignIn("ada@example.test"))
    await withAuth((auth) => auth.openSignIn())
    const token = await withAuth((auth) => auth.token)
    await withAuth((auth) => auth.signOut)
    expect(clerk.calls).toEqual(["openSignIn ada@example.test", "openSignIn -", "signOut"])
    expect(token).toBe("clerk-jwt")
    await expect(clerk.providerProps!.clerkUICtor).resolves.toBe("ClerkUI")
  })
})
