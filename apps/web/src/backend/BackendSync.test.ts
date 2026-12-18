// @vitest-environment happy-dom
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PERSISTED_QUERY_PREFIX } from "~/lib/query-cache"
import * as AuthSession from "./AuthSession"
import * as BackendConfig from "./BackendConfig"
import * as BackendSync from "./BackendSync"
import type { ControlPlaneHealth } from "@kiko/protocol"
import { ControlPlane, ControlPlaneError } from "./ControlPlane"

const KEY = `pk_test_${btoa("clerk.example.test$")}`
const HOT_SNAPSHOT_KEY = "kiko:l0:v2"

const backendFor = (clerkUserId: string, deployedVersion = "0.3.0"): BackendConfig.StoredBackend => ({
  backendOrigin: "https://kiko.user.workers.dev",
  clerkUserId,
  cfAccountId: "acct",
  cfSubdomain: "user",
  workerName: "yuki",
  r2Enabled: false,
  maxFileBytes: 4_194_304,
  deployedVersion,
  latestVersion: "0.3.0",
  updateAvailable: false,
})

const user = (id: string) => ({ _tag: "SignedIn" as const, user: { id, name: null, email: null } })

const fakeControlPlane = (remote: {
  backend: (userId: string) => Effect.Effect<Option.Option<BackendConfig.StoredBackend>, ControlPlaneError>
  health?: () => ControlPlaneHealth
  failHealth?: () => boolean
}) => {
  const calls: string[] = []
  const service = ControlPlane.of({
    health: Effect.suspend(() => {
      calls.push("health")
      if (remote.failHealth?.()) return Effect.fail(new ControlPlaneError({ operation: "health" }))
      return Effect.succeed(remote.health?.() ?? { webBuildId: null, latestServerVersion: "0.3.0", cfOAuthClientId: "", cfOAuthRedirectUri: "" })
    }),
    backend: (token, clerkUserId, options) =>
      Effect.suspend(() => {
        calls.push(`backend ${token} ${clerkUserId}${options?.fresh ? " fresh" : ""}`)
        return remote.backend(clerkUserId)
      }),
    job: () => Effect.die("unused"),
    chooseAccount: () => Effect.die("unused"),
    retryJob: () => Effect.die("unused"),
    connect: () => Effect.die("unused"),
    probeToken: () => Effect.die("unused"),
    deploy: () => Effect.die("unused"),
    connectSelfHosted: () => Effect.die("unused"),
    createPairing: () => Effect.die("unused"),
    pairingStatus: () => Effect.die("unused"),
    disconnect: () => Effect.die("unused"),
    signout: Effect.sync(() => {
      calls.push("signout")
    }),
  })
  return { calls, layer: Layer.succeed(ControlPlane, service) }
}

const clerk: AuthSession.ClerkHandle = { getToken: async () => "jwt", openSignIn: async () => {}, preloadSignIn: () => {}, signOut: async () => {} }

const run = <A, E>(
  controlPlane: Layer.Layer<ControlPlane>,
  program: Effect.Effect<A, E, BackendSync.BackendSync | AuthSession.AuthSession | BackendConfig.BackendConfig | Scope.Scope>,
) =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(BackendSync.layer.pipe(Layer.provideMerge(Layer.mergeAll(AuthSession.layer, BackendConfig.layer, controlPlane)))),
      Effect.scoped,
    ),
  )

const until = (check: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200 && !check(); i++) yield* Effect.sleep("1 millis")
  })

const stored = () => {
  const raw = localStorage.getItem(BackendConfig.BACKEND_CONFIG_KEY)
  return raw === null ? null : (JSON.parse(raw) as BackendConfig.StoredBackend)
}

const setVisibility = (state: DocumentVisibilityState) => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state)
  document.dispatchEvent(new Event("visibilitychange"))
}

beforeEach(() => {
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
  ;(globalThis as { __KIKO_WEB_BUILD_ID__?: string }).__KIKO_WEB_BUILD_ID__ = "build-1"
})
afterEach(() => {
  Reflect.deleteProperty(navigator, "storage")
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.useRealTimers()
  localStorage.clear()
})

describe("BackendSync while signed in", () => {
  it("serves the cached backend, then stores the control plane's answer", async () => {
    localStorage.setItem(BackendConfig.BACKEND_CONFIG_KEY, JSON.stringify(backendFor("user_1")))
    const control = fakeControlPlane({ backend: (id) => Effect.succeedSome(backendFor(id, "0.2.9")) })
    const seen = await run(
      control.layer,
      Effect.gen(function* () {
        const sync = yield* BackendSync.BackendSync
        const auth = yield* AuthSession.AuthSession
        const config = yield* BackendConfig.BackendConfig
        const cached = yield* SubscriptionRef.get(config.current)
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        yield* until(() => stored()?.deployedVersion === "0.2.9")
        yield* until(() => !SubscriptionRef.getUnsafe(sync.syncing))
        return { cached, syncing: yield* SubscriptionRef.get(sync.syncing), current: yield* SubscriptionRef.get(config.current) }
      }),
    )
    expect(seen.cached).toEqual(Option.some(backendFor("user_1")))
    expect(seen.current).toEqual(Option.some(backendFor("user_1", "0.2.9")))
    expect(seen.syncing).toBe(false)
    expect(control.calls).toEqual(["backend jwt user_1"])
  })

  it("discards a detached refresh that completes after sign-out", async () => {
    let answer!: (backend: Option.Option<BackendConfig.StoredBackend>) => void
    let calls = 0
    const control = fakeControlPlane({
      backend: (id) => ++calls === 1 ? Effect.succeedSome(backendFor(id)) : Effect.promise(() => new Promise((resolve) => (answer = resolve))),
    })
    await run(control.layer, Effect.gen(function* () {
      const auth = yield* AuthSession.AuthSession
      yield* auth.attachClerk(clerk)
      yield* auth.publish(user("user_1"))
      yield* until(() => stored() !== null)
      const pending = yield* Effect.forkScoped((yield* BackendSync.BackendSync).refresh)
      yield* until(() => answer !== undefined)
      yield* auth.publish({ _tag: "SignedOut" })
      yield* until(() => stored() === null)
      answer(Option.some(backendFor("user_1")))
      expect(yield* Fiber.join(pending)).toEqual(Option.none())
      expect(stored()).toBeNull()
    }))
  })

  it("reports syncing while the control plane is asked", async () => {
    let answer!: (backend: Option.Option<BackendConfig.StoredBackend>) => void
    const control = fakeControlPlane({ backend: () => Effect.promise(() => new Promise((resolve) => (answer = resolve))) })
    const phases = await run(
      control.layer,
      Effect.gen(function* () {
        const sync = yield* BackendSync.BackendSync
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        yield* until(() => answer !== undefined)
        const during = yield* SubscriptionRef.get(sync.syncing)
        answer(Option.none())
        yield* until(() => !SubscriptionRef.getUnsafe(sync.syncing))
        return { during, after: yield* SubscriptionRef.get(sync.syncing) }
      }),
    )
    expect(phases).toEqual({ during: true, after: false })
  })

  it("drops another user's cached backend before asking", async () => {
    localStorage.setItem(BackendConfig.BACKEND_CONFIG_KEY, JSON.stringify(backendFor("user_other")))
    let answer!: (backend: Option.Option<BackendConfig.StoredBackend>) => void
    const control = fakeControlPlane({ backend: () => Effect.promise(() => new Promise((resolve) => (answer = resolve))) })
    const during = await run(
      control.layer,
      Effect.gen(function* () {
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        yield* until(() => answer !== undefined)
        const config = yield* BackendConfig.BackendConfig
        return yield* SubscriptionRef.get(config.current)
      }),
    )
    expect(during).toEqual(Option.none())
    expect(stored()).toBeNull()
  })

  it("keeps the cached backend when the control plane cannot be reached", async () => {
    localStorage.setItem(BackendConfig.BACKEND_CONFIG_KEY, JSON.stringify(backendFor("user_1")))
    const control = fakeControlPlane({ backend: () => Effect.fail(new ControlPlaneError({ operation: "backend" })) })
    const after = await run(
      control.layer,
      Effect.gen(function* () {
        const sync = yield* BackendSync.BackendSync
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        yield* until(() => control.calls.length > 0 && !SubscriptionRef.getUnsafe(sync.syncing))
        return { syncing: yield* SubscriptionRef.get(sync.syncing) }
      }),
    )
    expect(after.syncing).toBe(false)
    expect(stored()).toEqual(backendFor("user_1"))
  })

  it("asks again only when the signed-in user changes", async () => {
    const control = fakeControlPlane({ backend: (id) => Effect.succeedSome(backendFor(id)) })
    await run(
      control.layer,
      Effect.gen(function* () {
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        yield* until(() => control.calls.length === 1)
        yield* auth.publish(user("user_1"))
        yield* Effect.sleep("20 millis")
        yield* auth.publish(user("user_2"))
        yield* until(() => control.calls.length === 2)
      }),
    )
    expect(control.calls).toEqual(["backend jwt user_1", "backend jwt user_2"])
    expect(stored()?.clerkUserId).toBe("user_2")
  })
})

describe("BackendSync on sign-out", () => {
  it("forgets the backend, the boot snapshot and persisted queries, and ends the gateway session", async () => {
    localStorage.setItem(BackendConfig.BACKEND_CONFIG_KEY, JSON.stringify(backendFor("user_1")))
    localStorage.setItem(HOT_SNAPSHOT_KEY, "{}")
    localStorage.setItem(`${PERSISTED_QUERY_PREFIX}["models"]`, "[]")
    localStorage.setItem("kiko.theme", "dark")
    const control = fakeControlPlane({ backend: () => Effect.die("not asked") })
    const current = await run(
      control.layer,
      Effect.gen(function* () {
        const auth = yield* AuthSession.AuthSession
        const config = yield* BackendConfig.BackendConfig
        yield* auth.publish({ _tag: "SignedOut" })
        yield* until(() => localStorage.getItem(HOT_SNAPSHOT_KEY) === null)
        return yield* SubscriptionRef.get(config.current)
      }),
    )
    expect(current).toEqual(Option.none())
    expect(stored()).toBeNull()
    expect(localStorage.getItem(HOT_SNAPSHOT_KEY)).toBeNull()
    expect(localStorage.getItem(`${PERSISTED_QUERY_PREFIX}["models"]`)).toBeNull()
    expect(localStorage.getItem("kiko.theme")).toBe("dark")
    expect(control.calls).toEqual(["signout"])
  })

  it("leaves everything alone while Clerk is still loading", async () => {
    localStorage.setItem(BackendConfig.BACKEND_CONFIG_KEY, JSON.stringify(backendFor("user_1")))
    localStorage.setItem(HOT_SNAPSHOT_KEY, "{}")
    const control = fakeControlPlane({ backend: () => Effect.die("not asked") })
    await run(control.layer, Effect.sleep("20 millis"))
    expect(stored()).toEqual(backendFor("user_1"))
    expect(localStorage.getItem(HOT_SNAPSHOT_KEY)).toBe("{}")
    expect(control.calls).toEqual([])
  })
})

describe("BackendSync.refresh", () => {
  it("asks the browser to keep this site's storage once a user with a backend signs in", async () => {
    const persist = vi.fn(async () => true)
    Object.defineProperty(navigator, "storage", { value: { persist }, configurable: true })
    const control = fakeControlPlane({ backend: (id) => Effect.succeedSome(backendFor(id)) })
    await run(
      control.layer,
      Effect.gen(function* () {
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        yield* until(() => persist.mock.calls.length > 0)
        yield* Effect.sleep("20 millis")
      }),
    )
    expect(persist).toHaveBeenCalledTimes(1)
  })

  it("does not ask for durable storage while signed out or without a backend", async () => {
    const persist = vi.fn(async () => true)
    Object.defineProperty(navigator, "storage", { value: { persist }, configurable: true })
    const control = fakeControlPlane({ backend: () => Effect.succeedNone })
    await run(
      control.layer,
      Effect.gen(function* () {
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish({ _tag: "SignedOut" })
        yield* Effect.sleep("20 millis")
        yield* auth.publish(user("user_1"))
        yield* until(() => control.calls.length > 0)
        yield* Effect.sleep("20 millis")
      }),
    )
    expect(persist).not.toHaveBeenCalled()
  })

  it("answers none for a signed-out user without asking the control plane", async () => {
    const control = fakeControlPlane({ backend: () => Effect.die("not asked") })
    const result = await run(
      control.layer,
      Effect.gen(function* () {
        const auth = yield* AuthSession.AuthSession
        yield* auth.publish({ _tag: "SignedOut" })
        return yield* (yield* BackendSync.BackendSync).refresh
      }),
    )
    expect(result).toEqual(Option.none())
    expect(control.calls).toEqual([])
  })

  it("stores and answers the signed-in user's backend", async () => {
    const control = fakeControlPlane({ backend: (id) => Effect.succeedSome(backendFor(id, "0.2.8")) })
    const result = await run(
      control.layer,
      Effect.gen(function* () {
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        return yield* (yield* BackendSync.BackendSync).refresh
      }),
    )
    expect(result).toEqual(Option.some(backendFor("user_1", "0.2.8")))
    expect(stored()?.deployedVersion).toBe("0.2.8")
  })

  it("asks the control plane for a fresh record, unlike the sign-in confirmation", async () => {
    const control = fakeControlPlane({ backend: (id) => Effect.succeedSome(backendFor(id)) })
    await run(
      control.layer,
      Effect.gen(function* () {
        const sync = yield* BackendSync.BackendSync
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        yield* until(() => control.calls.length === 1 && !SubscriptionRef.getUnsafe(sync.syncing))
        yield* sync.refresh
      }),
    )
    expect(control.calls).toEqual(["backend jwt user_1", "backend jwt user_1 fresh"])
  })
})

describe("BackendSync.refresh failures", () => {
  const failureOf = (exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit) ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error : undefined

  it("fails with the control plane's error", async () => {
    const control = fakeControlPlane({ backend: () => Effect.fail(new ControlPlaneError({ operation: "backend", status: 500 })) })
    const exit = await run(
      control.layer,
      Effect.gen(function* () {
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        return yield* Effect.exit((yield* BackendSync.BackendSync).refresh)
      }),
    )
    expect(failureOf(exit)).toMatchObject({ _tag: "ControlPlaneError", operation: "backend", status: 500 })
  })

  it("fails when sign-in is unavailable", async () => {
    const control = fakeControlPlane({ backend: () => Effect.die("not asked") })
    const exit = await run(
      control.layer,
      Effect.gen(function* () {
        const auth = yield* AuthSession.AuthSession
        yield* auth.publish({ _tag: "Unavailable" })
        return yield* Effect.exit((yield* BackendSync.BackendSync).refresh)
      }),
    )
    expect(failureOf(exit)).toMatchObject({ _tag: "AuthUnavailable", reason: "clerk_unavailable" })
  })
})

describe("BackendSync release checks", () => {
  const signedInWith = (health: () => ControlPlaneHealth, backend = backendFor("user_1")) => {
    localStorage.setItem(BackendConfig.BACKEND_CONFIG_KEY, JSON.stringify(backend))
    return fakeControlPlane({ backend: (id) => Effect.succeedSome(backendFor(id)), health })
  }
  const health = (webBuildId: string | null, latestServerVersion = "0.3.0"): ControlPlaneHealth => ({
    webBuildId,
    latestServerVersion,
    cfOAuthClientId: "",
    cfOAuthRedirectUri: "",
  })
  const checkOnReturn = (control: ReturnType<typeof fakeControlPlane>) =>
    run(
      control.layer,
      Effect.gen(function* () {
        const sync = yield* BackendSync.BackendSync
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        yield* until(() => control.calls.length === 1 && !SubscriptionRef.getUnsafe(sync.syncing))
        setVisibility("hidden")
        yield* Effect.sleep("5 millis")
        const whileHidden = [...control.calls]
        setVisibility("visible")
        yield* until(() => control.calls.includes("health"))
        yield* Effect.sleep("5 millis")
        return { whileHidden, latest: yield* SubscriptionRef.get(sync.latestWebBuildId) }
      }),
    )

  it("announces a newer web build when the tab becomes visible, not while hidden", async () => {
    const control = signedInWith(() => health("build-2"))
    const result = await checkOnReturn(control)
    expect(result.whileHidden).toEqual(["backend jwt user_1"])
    expect(result.latest).toEqual(Option.some("build-2"))
  })

  it("stays quiet for the same build, an unknown build or a dev build", async () => {
    expect((await checkOnReturn(signedInWith(() => health("build-1")))).latest).toEqual(Option.none())
    expect((await checkOnReturn(signedInWith(() => health(null)))).latest).toEqual(Option.none())
    expect((await checkOnReturn(signedInWith(() => health("  ")))).latest).toEqual(Option.none())
    ;(globalThis as { __KIKO_WEB_BUILD_ID__?: string }).__KIKO_WEB_BUILD_ID__ = "dev"
    expect((await checkOnReturn(signedInWith(() => health("build-2")))).latest).toEqual(Option.none())
  })

  it("trims the announced build id", async () => {
    expect((await checkOnReturn(signedInWith(() => health(" build-3 ")))).latest).toEqual(Option.some("build-3"))
  })

  it("refreshes the backend when a new server release is out", async () => {
    const control = signedInWith(() => health(null, "0.4.0"))
    await checkOnReturn(control)
    expect(control.calls).toEqual(["backend jwt user_1", "health", "backend jwt user_1"])
    const same = signedInWith(() => health(null, "0.3.0"))
    await checkOnReturn(same)
    expect(same.calls).toEqual(["backend jwt user_1", "health"])
  })

  it("keeps checking after a check fails", async () => {
    let failures = 1
    let now = 1_700_000_000_000
    vi.spyOn(Date, "now").mockImplementation(() => now)
    localStorage.setItem(BackendConfig.BACKEND_CONFIG_KEY, JSON.stringify(backendFor("user_1")))
    const control = fakeControlPlane({
      backend: (id) => Effect.succeedSome(backendFor(id)),
      health: () => health("build-2"),
      failHealth: () => failures-- > 0,
    })
    const healthCalls = () => control.calls.filter((call) => call === "health").length
    const latest = await run(
      control.layer,
      Effect.gen(function* () {
        const sync = yield* BackendSync.BackendSync
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        yield* until(() => control.calls.length === 1 && !SubscriptionRef.getUnsafe(sync.syncing))
        yield* Effect.sleep("5 millis")
        setVisibility("visible")
        yield* until(() => healthCalls() === 1)
        const afterFailure = yield* SubscriptionRef.get(sync.latestWebBuildId)
        now += 5 * 60_000
        setVisibility("visible")
        yield* until(() => healthCalls() === 2)
        yield* Effect.sleep("5 millis")
        return [afterFailure, yield* SubscriptionRef.get(sync.latestWebBuildId)]
      }),
    )
    expect(latest).toEqual([Option.none(), Option.some("build-2")])
  })

  it("checks every fifteen minutes while signed in", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    const control = signedInWith(() => health(null))
    await run(
      control.layer,
      Effect.gen(function* () {
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        for (let i = 0; i < 20; i++) yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0))
        const first = control.calls.filter((call) => call === "health").length
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(15 * 60_000))
        const afterQuarterHour = control.calls.filter((call) => call === "health").length
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(15 * 60_000))
        const afterHalfHour = control.calls.filter((call) => call === "health").length
        expect([first, afterQuarterHour, afterHalfHour]).toEqual([first, first + 1, first + 2])
      }),
    )
  })

  it("allows the first visibility check, then suppresses rapid tab switches", async () => {
    let now = 1_700_000_000_000
    vi.spyOn(Date, "now").mockImplementation(() => now)
    const control = signedInWith(() => health("build-2"))
    const healthCalls = () => control.calls.filter((call) => call === "health").length
    const counts = await run(
      control.layer,
      Effect.gen(function* () {
        const sync = yield* BackendSync.BackendSync
        const auth = yield* AuthSession.AuthSession
        yield* auth.attachClerk(clerk)
        yield* auth.publish(user("user_1"))
        yield* until(() => control.calls.length === 1 && !SubscriptionRef.getUnsafe(sync.syncing))
        setVisibility("visible")
        yield* until(() => healthCalls() === 1)
        setVisibility("hidden")
        setVisibility("visible")
        yield* Effect.sleep("5 millis")
        const duringCooldown = healthCalls()
        now += 5 * 60_000
        setVisibility("visible")
        yield* until(() => healthCalls() === 2)
        return [duringCooldown, healthCalls()]
      }),
    )
    expect(counts).toEqual([1, 2])
  })
})
