// @vitest-environment happy-dom
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AuthSession, AuthUnavailable, type ClerkHandle, layer, SignInUnavailable } from "./AuthSession"
import { clerkFrontendHost, clerkPublishableKey } from "./clerk-key"

const KEY = `pk_test_${btoa("clerk.example.test$")}`

const run = <A, E>(program: Effect.Effect<A, E, AuthSession | Scope.Scope>) =>
  Effect.runPromise(program.pipe(Effect.provide(layer), Effect.scoped))
const runExit = <A, E>(program: Effect.Effect<A, E, AuthSession | Scope.Scope>) =>
  Effect.runPromiseExit(program.pipe(Effect.provide(layer), Effect.scoped))

const signedIn = { _tag: "SignedIn" as const, user: { id: "user_1", name: "Ada", email: "ada@example.test" } }

const handle = (overrides: Partial<ClerkHandle> = {}): ClerkHandle & { readonly calls: string[] } => {
  const calls: string[] = []
  return {
    calls,
    getToken: async () => "jwt-1",
    openSignIn: async (email) => void calls.push(`open ${email ?? "-"}`),
    preloadSignIn: () => void calls.push("preload"),
    signOut: async () => void calls.push("signOut"),
    ...overrides,
  }
}

const sessionCookie = (claims: unknown) => {
  const payload = btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  return `__session=header.${payload}.signature`
}

const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error : undefined

afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
  for (const cookie of document.cookie.split(";")) {
    const name = cookie.split("=")[0]?.trim()
    if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT`
  }
})

describe("clerk keys", () => {
  it("reads the publishable key from the environment, trimmed", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `  ${KEY}  `)
    expect(clerkPublishableKey()).toBe(KEY)
  })

  it("has no key on a self-hosted origin", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "")
    expect(clerkPublishableKey()).toBeNull()
  })

  it("uses production's key on app.kiko.works", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "")
    const location = vi.spyOn(globalThis, "location", "get").mockReturnValue({ hostname: "app.kiko.works" } as Location)
    expect(clerkPublishableKey()).toMatch(/^pk_live_/)
    expect(clerkFrontendHost(clerkPublishableKey()!)).toBe("clerk.kiko.works")
    location.mockRestore()
  })

  it("decodes the frontend host from a key, or none", () => {
    expect(clerkFrontendHost(KEY)).toBe("clerk.example.test")
    expect(clerkFrontendHost(`pk_live_${btoa("clerk.kiko.works$")}`)).toBe("clerk.kiko.works")
    expect(clerkFrontendHost("pk_test_%%%")).toBeNull()
    expect(clerkFrontendHost("pk_test_")).toBeNull()
  })
})

describe("AuthSession without a publishable key", () => {
  it("is disabled and never settles a user or token", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "")
    const result = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        return {
          enabled: auth.enabled,
          state: yield* SubscriptionRef.get(auth.state),
          hint: auth.hintUserId,
          user: yield* Effect.exit(auth.settledUser),
          token: yield* Effect.exit(auth.token),
        }
      }),
    )
    expect(result.enabled).toBe(false)
    expect(result.state).toEqual({ _tag: "Disabled" })
    expect(result.hint).toEqual(Option.none())
    expect(failureOf(result.user)).toEqual(new AuthUnavailable({ reason: "disabled" }))
    expect(failureOf(result.token)).toEqual(new AuthUnavailable({ reason: "disabled" }))
  })

  it("ignores a session cookie", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "")
    document.cookie = sessionCookie({ sub: "user_1" })
    expect(await run(Effect.map(AuthSession, (auth) => auth.hintUserId))).toEqual(Option.none())
  })
})

describe("AuthSession with Clerk", () => {
  it("starts loading, and says sign-in is slow after four seconds", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    vi.useFakeTimers()
    const states = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        const first = yield* SubscriptionRef.get(auth.state)
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(3_900))
        const before = yield* SubscriptionRef.get(auth.state)
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(200))
        const after = yield* SubscriptionRef.get(auth.state)
        return { enabled: auth.enabled, first, before, after }
      }),
    )
    expect(states).toEqual({
      enabled: true,
      first: { _tag: "Loading", slow: false },
      before: { _tag: "Loading", slow: false },
      after: { _tag: "Loading", slow: true },
    })
  })

  it("does not mark a settled state slow", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    vi.useFakeTimers()
    const state = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        yield* auth.publish({ _tag: "SignedOut" })
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000))
        return yield* SubscriptionRef.get(auth.state)
      }),
    )
    expect(state).toEqual({ _tag: "SignedOut" })
  })

  it("becomes unavailable when Clerk's own script fails to load, and only then", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    const scriptError = (src: string) => {
      const script = document.createElement("script")
      script.type = "application/json" // Dispatch the error ourselves without starting a resource load.
      script.src = src
      document.body.append(script)
      script.dispatchEvent(new Event("error"))
      script.remove()
    }
    const states = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        yield* Effect.yieldNow
        scriptError("https://cdn.other.test/app.js")
        document.body.dispatchEvent(new Event("error"))
        yield* Effect.yieldNow
        const otherFailures = yield* SubscriptionRef.get(auth.state)
        scriptError("https://clerk.example.test/npm/clerk.js")
        yield* Effect.yieldNow
        return { otherFailures, clerkFailure: yield* SubscriptionRef.get(auth.state) }
      }),
    )
    expect(states.otherFailures).toEqual({ _tag: "Loading", slow: false })
    expect(states.clerkFailure).toEqual({ _tag: "Unavailable" })
  })

  it("becomes unavailable when the self-hosted Clerk script fails to load", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    const state = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        yield* Effect.yieldNow
        const script = document.createElement("script")
        script.type = "application/json"
        script.src = `${location.origin}/vendor/clerk/6.50.1/clerk.browser.js`
        document.body.append(script)
        script.dispatchEvent(new Event("error"))
        script.remove()
        yield* Effect.yieldNow
        return yield* SubscriptionRef.get(auth.state)
      }),
    )
    expect(state).toEqual({ _tag: "Unavailable" })
  })

  it("does not overwrite a settled state when the script fails later", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    const state = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        yield* auth.publish(signedIn)
        yield* Effect.yieldNow
        const script = document.createElement("script")
        script.type = "application/json"
        script.src = "https://clerk.example.test/npm/clerk.js"
        document.body.append(script)
        script.dispatchEvent(new Event("error"))
        yield* Effect.yieldNow
        return yield* SubscriptionRef.get(auth.state)
      }),
    )
    expect(state).toEqual(signedIn)
  })

  it("hints the last session's user from Clerk's cookie, unless signed out or malformed", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    const hint = () => run(Effect.map(AuthSession, (auth) => auth.hintUserId))
    expect(await hint()).toEqual(Option.none())
    document.cookie = sessionCookie({ sub: "user_42" })
    expect(await hint()).toEqual(Option.some("user_42"))
    document.cookie = "__client_uat=0"
    expect(await hint()).toEqual(Option.none())
    document.cookie = "__client_uat=1700000000"
    document.cookie = "__session=not-a-jwt"
    expect(await hint()).toEqual(Option.none())
    document.cookie = sessionCookie({ user: "user_42" })
    expect(await hint()).toEqual(Option.none())
    document.cookie = "__session=header.%%%.signature"
    expect(await hint()).toEqual(Option.none())
  })

  it("settles the user once Clerk answers", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    const users = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        const waiting = yield* Effect.forkScoped(auth.settledUser)
        yield* Effect.yieldNow
        const pending = waiting.pollUnsafe()
        yield* auth.publish(signedIn)
        const user = yield* Fiber.join(waiting)
        yield* auth.publish({ _tag: "SignedOut" })
        const afterSignOut = yield* auth.settledUser
        yield* auth.publish({ _tag: "Unavailable" })
        const unavailable = yield* Effect.exit(auth.settledUser)
        return { pending, user, afterSignOut, unavailable }
      }),
    )
    expect(users.pending).toBeUndefined()
    expect(users.user).toEqual(Option.some(signedIn.user))
    expect(users.afterSignOut).toEqual(Option.none())
    expect(failureOf(users.unavailable)).toEqual(new AuthUnavailable({ reason: "clerk_unavailable" }))
  })

  it("hands out Clerk's token for a signed-in user", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    const token = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        yield* auth.publish(signedIn)
        const pending = yield* Effect.forkScoped(auth.token)
        yield* Effect.yieldNow
        yield* auth.attachClerk(handle())
        return yield* Fiber.join(pending)
      }),
    )
    expect(token).toBe("jwt-1")
  })

  it("refuses a token when signed out or when Clerk has none", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    const signedOut = new AuthUnavailable({ reason: "signed_out" })
    const exits = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        yield* auth.publish({ _tag: "SignedOut" })
        const out = yield* Effect.exit(auth.token)
        yield* auth.publish(signedIn)
        return { out }
      }),
    )
    expect(failureOf(exits.out)).toEqual(signedOut)
    for (const getToken of [async () => null, async () => Promise.reject(new Error("clerk down"))]) {
      const exit = await runExit(
        Effect.gen(function* () {
          const auth = yield* AuthSession
          yield* auth.publish(signedIn)
          yield* auth.attachClerk(handle({ getToken }))
          return yield* auth.token
        }),
      )
      expect(failureOf(exit)).toEqual(signedOut)
    }
  })

  it("says sign-in did not open when Clerk never becomes ready within eight seconds", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    vi.useFakeTimers()
    const result = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        const opening = yield* Effect.forkScoped(Effect.exit(auth.openSignIn()))
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(7_900))
        const early = opening.pollUnsafe()
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(200))
        return { early, exit: yield* Fiber.join(opening) }
      }),
    )
    vi.useRealTimers()
    expect(result.early).toBeUndefined()
    expect(failureOf(result.exit)).toBeInstanceOf(SignInUnavailable)
  })

  it("says sign-in did not open when its UI fails to load", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    const exit = await runExit(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        yield* auth.attachClerk(handle({ openSignIn: () => Promise.reject(new Error("chunk failed")) }))
        return yield* auth.openSignIn()
      }),
    )
    expect(failureOf(exit)).toBeInstanceOf(SignInUnavailable)
  })

  it("opens sign-in and signs out through Clerk once it is attached", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    const clerk = handle()
    const before = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        const opening = yield* Effect.forkScoped(auth.openSignIn("ada@example.test"))
        yield* Effect.yieldNow
        const early = [...clerk.calls]
        yield* auth.attachClerk(clerk)
        yield* Fiber.join(opening)
        yield* auth.openSignIn()
        yield* auth.signOut
        return early
      }),
    )
    expect(before).toEqual([])
    expect(clerk.calls).toEqual(["open ada@example.test", "open -", "signOut"])
  })

  it("uses the latest attached Clerk handle when getToken updates", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
    const tokens = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession
        yield* auth.publish({ _tag: "SignedIn", user: { id: "user_1", name: "Ada", email: "ada@example.test" } })
        yield* auth.attachClerk(handle({ getToken: () => Promise.resolve("tok_v1") }))
        const first = yield* auth.token
        yield* auth.attachClerk(handle({ getToken: () => Promise.resolve("tok_v2") }))
        const second = yield* auth.token
        return [first, second]
      }),
    )
    expect(tokens).toEqual(["tok_v1", "tok_v2"])
  })
})
