// @vitest-environment happy-dom
import { KIKO_PROTOCOL, type AppEvent } from "@kiko/protocol"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as PubSub from "effect/PubSub"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FakeBackend, FakeWebSocket, HEALTHY, json, useBackend } from "~/testing/fake-backend"
import * as AuthSession from "./AuthSession"
import * as BackendConfig from "./BackendConfig"
import { BackendSync } from "./BackendSync"
import { type ConnectionPhase, isConnected, phaseCopy } from "./connection-model"
import { ConnectionSupervisor, layer } from "./ConnectionSupervisor"

// The tunnel manager has its own suite; this one exercises the supervisor over the plain fake socket.
vi.mock("./tunnel/manager", () => ({
  tunnelWebSocket: () => null,
}))

const KEY = `pk_test_${btoa("clerk.example.test$")}`
const ORIGIN = "https://kiko.user.workers.dev"

let backend: FakeBackend

const httpLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request, url) =>
    Effect.gen(function* () {
      const answer = backend.http(url, request.headers.authorization ? { authorization: request.headers.authorization } : {})
      if (answer === "network")
        return yield* new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, description: "offline" }) })
      return HttpClientResponse.fromWeb(request, answer)
    }),
  ),
)

const stored = (clerkUserId = "user_1"): BackendConfig.StoredBackend => ({
  backendOrigin: ORIGIN,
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

/** Backend syncs the supervisor asked for, which reissue the gateway session cookie. */
let syncs = 0
const syncLayer = Layer.effect(
  BackendSync,
  Effect.gen(function* () {
    return BackendSync.of({
      syncing: yield* SubscriptionRef.make(false),
      latestWebBuildId: yield* SubscriptionRef.make(Option.none<string>()),
      refresh: Effect.sync(() => {
        syncs += 1
        return Option.none()
      }),
    })
  }),
)

type Services = ConnectionSupervisor | AuthSession.AuthSession | BackendConfig.BackendConfig | Scope.Scope

const run = <A, E>(program: Effect.Effect<A, E, Services>) =>
  Effect.runPromise(
    program.pipe(
      Effect.provide(layer.pipe(Layer.provideMerge(Layer.mergeAll(AuthSession.layer, BackendConfig.layer, httpLayer, syncLayer)))),
      Effect.scoped,
    ),
  )

const phaseWhere = (match: (phase: ConnectionPhase) => boolean, ms = 3_000) =>
  Effect.flatMap(ConnectionSupervisor, (connection) =>
    SubscriptionRef.changes(connection.phase).pipe(
      Stream.filter(match),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.flatMap(SubscriptionRef.get(connection.phase), (last) => Effect.die(new Error(`phase stayed ${JSON.stringify(last)}`))) }),
    ),
  )
const phaseTag = (tag: ConnectionPhase["_tag"], ms?: number) => phaseWhere((phase) => phase._tag === tag, ms)

const synced = Effect.gen(function* () {
  while (syncs === 0) yield* Effect.sleep("5 millis")
}).pipe(Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.die(new Error("no backend sync was asked for")) }))

const subscribed = Effect.gen(function* () {
  while (!backend.open.some((socket) => socket.streams.size > 0)) yield* Effect.sleep("5 millis")
})

const requestErrorOf = (error: unknown) => {
  const { _tag, code, message } = error as { _tag: string; code: string; message: string }
  return { _tag, code, message }
}

const signedInWithBackend = Effect.gen(function* () {
  const config = yield* BackendConfig.BackendConfig
  const auth = yield* AuthSession.AuthSession
  yield* config.set(Option.some(stored()))
  yield* auth.publish({ _tag: "SignedIn", user: { id: "user_1", name: null, email: null } })
})

beforeEach(() => {
  syncs = 0
  backend = useBackend(new FakeBackend())
  vi.stubGlobal("WebSocket", FakeWebSocket)
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", KEY)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe("ConnectionSupervisor endpoint", () => {
  it("dials app.kiko.works' gateway directly over /ws on this page's own origin without a serial health request", async () => {
    const asked: string[] = []
    backend.http = (url, headers) => {
      asked.push(`${url.origin}${url.pathname} ${headers.authorization ?? "no authorization"}`)
      return json(HEALTHY)
    }
    const phase = await run(Effect.andThen(signedInWithBackend, phaseTag("Connected")))
    expect(phase).toEqual({ _tag: "Connected", generation: 1 })
    expect(asked).toEqual([])
    expect(backend.sockets.map((socket) => [socket.url, socket.protocols])).toEqual([[`ws://${location.host}/ws`, undefined]])
  })

  it("dials its own origin without a key when sign-in is off (self-hosted)", async () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "")
    backend.http = (url) => (url.origin === location.origin && url.pathname === "/api/v1/health" ? json(HEALTHY) : new Response(null, { status: 404 }))
    await run(phaseTag("Connected"))
    expect(backend.sockets.map((socket) => [socket.url, socket.protocols])).toEqual([[`ws://${location.host}/ws`, undefined]])
  })

  it("has a backend sync reissue a refused gateway session before retrying, and blocks on a gateway that knows no backend", async () => {
    const gatewayRefusing = (error: string, status: number) => () =>
      new Response(JSON.stringify({ ok: false, error }), { status, headers: { "x-kiko-gateway": error } })
    const phaseFor = (error: string, status: number, tag: ConnectionPhase["_tag"]) => {
      backend.http = gatewayRefusing(error, status)
      backend.refuseSocket = true
      return run(
        Effect.gen(function* () {
          const config = yield* BackendConfig.BackendConfig
          const auth = yield* AuthSession.AuthSession
          yield* config.set(Option.some(stored()))
          yield* auth.publish({ _tag: "SignedIn", user: { id: "user_1", name: null, email: null } })
          const phase = yield* phaseTag(tag)
          if (error === "no_session") yield* synced
          return phase
        }),
      )
    }
    expect(await phaseFor("no_session", 401, "Backoff")).toMatchObject({ error: { reason: "session_pending", httpStatus: 401 } })
    expect(syncs).toBeGreaterThan(0)
    expect(await phaseFor("backend_unreachable", 502, "Backoff")).toMatchObject({ error: { reason: "network", httpStatus: 502 } })
    expect(await phaseFor("no_backend", 404, "Blocked")).toMatchObject({ error: { reason: "no_backend", httpStatus: 404 } })
  })

  it("blocks without a backend, signed out, or with another user's backend", async () => {
    const blocked = await run(
      Effect.gen(function* () {
        const config = yield* BackendConfig.BackendConfig
        const auth = yield* AuthSession.AuthSession
        const noBackend = yield* phaseTag("Blocked")
        yield* config.set(Option.some(stored()))
        yield* auth.publish({ _tag: "SignedOut" })
        const signedOut = yield* phaseWhere((phase) => phase._tag === "Blocked" && phase.error.reason === "signed_out")
        yield* auth.publish({ _tag: "SignedIn", user: { id: "user_2", name: null, email: null } })
        const foreign = yield* phaseWhere((phase) => phase._tag === "Blocked" && phase.error.reason === "foreign_backend")
        return [noBackend, signedOut, foreign].map((phase) => (phase._tag === "Blocked" ? phase.error.reason : phase._tag))
      }),
    )
    expect(blocked).toEqual(["no_backend", "signed_out", "foreign_backend"])
    expect(backend.sockets).toEqual([])
  })

  it("dials before Clerk answers only for the user whose session cookie owns the backend", async () => {
    const cookie = (sub: string) =>
      `__session=h.${btoa(JSON.stringify({ sub })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}.s`
    localStorage.setItem(BackendConfig.BACKEND_CONFIG_KEY, JSON.stringify(stored()))
    document.cookie = cookie("user_1")
    expect(await run(phaseTag("Connected"))).toEqual({ _tag: "Connected", generation: 1 })
    document.cookie = cookie("user_2")
    const phase = await run(phaseTag("Blocked"))
    expect(phase._tag === "Blocked" && phase.error.reason).toBe("foreign_backend")
    document.cookie = "__session=; expires=Thu, 01 Jan 1970 00:00:00 GMT"
    const unknown = await run(phaseTag("Blocked"))
    expect(unknown._tag === "Blocked" && unknown.error.reason).toBe("signed_out")
  })

  it("retires a live socket on sign-out and reconnects only for the matching owner", async () => {
    await run(Effect.gen(function* () {
      yield* signedInWithBackend
      yield* phaseTag("Connected")
      const auth = yield* AuthSession.AuthSession
      yield* auth.publish({ _tag: "SignedOut" })
      expect(yield* phaseTag("Blocked")).toMatchObject({ error: { reason: "signed_out" } })
      expect(backend.open).toHaveLength(0)
      yield* signedInWithBackend
      expect(yield* phaseTag("Connected")).toMatchObject({ generation: 2 })
      yield* (yield* BackendConfig.BackendConfig).set(Option.none())
      expect(yield* phaseTag("Blocked")).toMatchObject({ error: { reason: "no_backend" } })
    }))
  })

  it("dials once a backend is stored", async () => {
    const phases = await run(
      Effect.gen(function* () {
        const auth = yield* AuthSession.AuthSession
        yield* auth.publish({ _tag: "SignedIn", user: { id: "user_1", name: null, email: null } })
        yield* phaseTag("Blocked")
        yield* (yield* BackendConfig.BackendConfig).set(Option.some(stored()))
        return yield* phaseTag("Connected")
      }),
    )
    expect(phases).toEqual({ _tag: "Connected", generation: 1 })
  })
})

describe("ConnectionSupervisor failed-socket diagnosis", () => {
  const blockedOrBackoff = (phase: ConnectionPhase) => phase._tag === "Blocked" || phase._tag === "Backoff"
  const settleOn = (health: (url: URL) => Response | "network") => {
    backend.http = (url) => health(url)
    backend.refuseSocket = true
    return run(Effect.andThen(signedInWithBackend, phaseWhere(blockedOrBackoff)))
  }
  const errorOf = (phase: ConnectionPhase) => (phase._tag === "Blocked" || phase._tag === "Backoff" ? { ...phase.error } : null)

  it("waits out a starting backend for its Retry-After", async () => {
    const before = Date.now()
    const phase = await settleOn(() => json({}, 503, { "retry-after": "3" }))
    expect(errorOf(phase)).toEqual({ _tag: "ConnectionTransientError", reason: "backend_starting", httpStatus: 503, retryAfterMs: 3_000 })
    expect(phase._tag === "Backoff" && phase.retryAtMs - before).toBeGreaterThanOrEqual(3_000)
    expect(phase._tag === "Backoff" && phase.retryAtMs - before).toBeLessThan(4_000)
    const bad = await settleOn(() => json({}, 503, { "retry-after": "soon" }))
    expect(errorOf(bad)).toMatchObject({ reason: "backend_starting", retryAfterMs: 1_000 })
    const none = await settleOn(() => json({}, 503))
    expect(errorOf(none)).toMatchObject({ reason: "backend_starting", retryAfterMs: 1_000 })
  })

  it("blocks on a refused key or an old protocol", async () => {
    expect(errorOf(await settleOn(() => json({}, 401)))).toEqual({ _tag: "ConnectionBlockedError", reason: "unauthorized", httpStatus: 401 })
    expect(errorOf(await settleOn(() => json({}, 426)))).toEqual({ _tag: "ConnectionBlockedError", reason: "unsupported_version", httpStatus: 426 })
    expect(errorOf(await settleOn(() => json({ ok: true, version: "0.2.9" })))).toEqual({ _tag: "ConnectionBlockedError", reason: "unsupported_version" })
    expect(errorOf(await settleOn(() => json({ ...HEALTHY, protocol: 3 })))).toEqual({
      _tag: "ConnectionBlockedError",
      reason: "unsupported_version",
      backendProtocol: 3,
    })
  })

  it("asks for a newer app, not a backend update, when the backend speaks a newer protocol", async () => {
    const newer = KIKO_PROTOCOL + 1
    expect(errorOf(await settleOn(() => json({ ...HEALTHY, protocol: newer })))).toEqual({ _tag: "ConnectionBlockedError", reason: "app_outdated", backendProtocol: newer })
    expect(errorOf(await settleOn(() => json({ ok: false, error: "protocol_mismatch", protocol: newer }, 426)))).toEqual({
      _tag: "ConnectionBlockedError",
      reason: "app_outdated",
      httpStatus: 426,
      backendProtocol: newer,
    })
    expect(errorOf(await settleOn(() => json({ ok: false, error: "protocol_mismatch", protocol: KIKO_PROTOCOL - 1 }, 426)))).toEqual({
      _tag: "ConnectionBlockedError",
      reason: "unsupported_version",
      httpStatus: 426,
      backendProtocol: KIKO_PROTOCOL - 1,
    })
  })

  it("blocks on an origin that is not a backend", async () => {
    expect(errorOf(await settleOn(() => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } })))).toEqual({
      _tag: "ConnectionBlockedError",
      reason: "not_a_backend",
      httpStatus: 200,
    })
    expect(errorOf(await settleOn(() => json({ hello: "world" })))).toEqual({ _tag: "ConnectionBlockedError", reason: "not_a_backend", httpStatus: 200 })
  })

  it("backs off on a server error", async () => {
    expect(errorOf(await settleOn(() => json({}, 500)))).toEqual({ _tag: "ConnectionTransientError", reason: "network", httpStatus: 500 })
  })

  it("backs off on the network when this page's gateway can't be reached", async () => {
    expect(errorOf(await settleOn(() => "network"))).toEqual({ _tag: "ConnectionTransientError", reason: "network" })
  })
})

describe("ConnectionSupervisor socket", () => {
  it("blocks as unauthorized when a socket never opens and the backend refuses the gateway's key", async () => {
    backend.refuseSocket = true
    backend.http = (url) => (url.pathname === "/api/v1/auth" ? new Response(null, { status: 401 }) : json(HEALTHY))
    const phase = await run(Effect.andThen(signedInWithBackend, phaseTag("Blocked")))
    expect(phase._tag === "Blocked" && { ...phase.error }).toEqual({ _tag: "ConnectionBlockedError", reason: "unauthorized", httpStatus: 401 })
  })

  it("has a backend sync reissue the session when a socket never opens and the gateway refuses it", async () => {
    backend.refuseSocket = true
    backend.http = (url) =>
      url.pathname === "/api/v1/auth"
        ? new Response(JSON.stringify({ ok: false, error: "no_session" }), { status: 401, headers: { "x-kiko-gateway": "no_session" } })
        : json(HEALTHY)
    const phase = await run(Effect.andThen(signedInWithBackend, Effect.tap(phaseTag("Backoff"), () => synced)))
    expect(phase._tag === "Backoff" && phase.error.reason).toBe("session_pending")
    expect(syncs).toBeGreaterThan(0)
  })

  it("backs off as a closed socket when nothing refused it", async () => {
    backend.refuseSocket = true
    backend.http = (url) => (url.pathname === "/api/v1/auth" ? new Response(null, { status: 200 }) : json(HEALTHY))
    const phase = await run(Effect.andThen(signedInWithBackend, phaseTag("Backoff")))
    expect(phase._tag === "Backoff" && phase.error.reason).toBe("socket_closed")
    expect(phase._tag === "Backoff" && phase.attempt).toBe(1)
  })

  it("reconnects after the backend drops the socket, with a new generation", async () => {
    const generations = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        const first = yield* phaseTag("Connected")
        backend.open[0]!.drop()
        const second = yield* phaseWhere((phase) => phase._tag === "Connected" && phase.generation === 2, 5_000)
        return [first, second].map((phase) => (phase._tag === "Connected" ? phase.generation : 0))
      }),
    )
    expect(generations).toEqual([1, 2])
    expect(backend.sockets).toHaveLength(2)
  })

  it("reconnects directly over /ws with no health request", async () => {
    const asked: string[] = []
    backend.http = (url) => {
      asked.push(url.pathname)
      return json(HEALTHY)
    }
    await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* phaseTag("Connected")
        backend.open[0]!.drop()
        yield* phaseWhere((phase) => phase._tag === "Connected" && phase.generation === 2, 5_000)
      }),
    )
    expect(asked.filter((path) => path === "/api/v1/health")).toEqual([])
    expect(backend.sockets).toHaveLength(2)
  })

  it("dials again at once when woken during a backoff", async () => {
    backend.refuseSocket = true
    const sockets = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* phaseTag("Backoff")
        const before = backend.sockets.length
        backend.refuseSocket = false
        yield* (yield* ConnectionSupervisor).wake
        yield* phaseTag("Connected", 1_000)
        return [before, backend.sockets.length]
      }),
    )
    expect(sockets).toEqual([1, 2])
  })
})

describe("ConnectionSupervisor calls and streams", () => {
  it("answers a call on the live session", async () => {
    backend.rpc = (tag) => ({ value: { theme: "dark", tag } })
    const answer = await run(Effect.andThen(signedInWithBackend, Effect.flatMap(ConnectionSupervisor, (c) => c.call("settings.get", {}))))
    expect(answer).toEqual({ theme: "dark", tag: "settings.get" })
  })

  it("waits briefly for a socket before calling", async () => {
    const answer = await run(
      Effect.gen(function* () {
        const pending = yield* Effect.forkScoped(Effect.flatMap(ConnectionSupervisor, (c) => c.call("settings.get", {})))
        yield* signedInWithBackend
        return yield* Fiber.join(pending)
      }),
    )
    expect(answer).toEqual({ tag: "settings.get" })
  })

  it("passes the backend's refusal through as a RequestError", async () => {
    backend.rpc = () => ({ failure: { code: "not_found", message: "No such thread" } })
    const exit = await run(Effect.andThen(signedInWithBackend, Effect.exit(Effect.flatMap(ConnectionSupervisor, (c) => c.call("settings.get", {})))))
    expect(Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail" && requestErrorOf(exit.cause.reasons[0].error)).toEqual({
      _tag: "RequestError",
      code: "not_found",
      message: "No such thread",
    })
  })

  it("fails a call as disconnected when the socket drops under it", async () => {
    backend.rpc = () => "hang"
    const exit = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* phaseTag("Connected")
        const pending = yield* Effect.forkScoped(Effect.flatMap(ConnectionSupervisor, (c) => c.call("settings.get", {})))
        yield* Effect.sleep("30 millis")
        backend.open[0]!.drop()
        return yield* Fiber.await(pending)
      }),
    )
    expect(Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail" && requestErrorOf(exit.cause.reasons[0].error)).toEqual({
      _tag: "RequestError",
      code: "disconnected",
      message: "Connection lost",
    })
  })

  it("publishes app events from the session's subscription and counts each subscription that goes live, across reconnects", async () => {
    const events = await run(
      Effect.gen(function* () {
        const connection = yield* ConnectionSupervisor
        const subscription = yield* PubSub.subscribe(connection.appEvents)
        const liveAt = (generation: number) =>
          SubscriptionRef.changes(connection.appEventsLive).pipe(Stream.filter((live) => live === generation), Stream.runHead, Effect.timeout("3 seconds"))
        const take = Effect.map(PubSub.take(subscription), (event) => `${event.event}:${event.seq}`)
        yield* signedInWithBackend
        yield* phaseTag("Connected")
        yield* liveAt(1)
        backend.emitAppEvent({ seq: 1, event: "thread.created", payload: { id: "t1" } } as AppEvent)
        const first = yield* take
        backend.open[0]!.drop()
        yield* phaseWhere((phase) => phase._tag === "Connected" && phase.generation === 2, 5_000)
        yield* liveAt(2)
        backend.emitAppEvent({ seq: 2, event: "thread.created", payload: { id: "t2" } } as AppEvent)
        return [first, yield* take]
      }),
    )
    expect(events).toEqual(["thread.created:1", "thread.created:2"])
    expect(backend.requests.filter((tag) => tag === "events.subscribe")).toHaveLength(2)
  })
})

describe("ConnectionSupervisor waiting", () => {
  const recordPhases = Effect.gen(function* () {
    const seen: ConnectionPhase[] = []
    const connection = yield* ConnectionSupervisor
    yield* SubscriptionRef.changes(connection.phase).pipe(
      Stream.runForEach((phase) => Effect.sync(() => void seen.push(phase))),
      Effect.forkScoped,
    )
    return seen
  })

  it("stays blocked until something changes, ignoring a repeat of the same sign-in", async () => {
    const attempts = await run(
      Effect.gen(function* () {
        const seen = yield* recordPhases
        const auth = yield* AuthSession.AuthSession
        yield* (yield* BackendConfig.BackendConfig).set(Option.some(stored("user_other")))
        yield* auth.publish({ _tag: "SignedIn", user: { id: "user_1", name: null, email: null } })
        yield* phaseWhere((phase) => phase._tag === "Blocked" && phase.error.reason === "foreign_backend")
        yield* Effect.sleep("60 millis")
        const before = seen.filter((phase) => phase._tag === "Connecting").length
        yield* auth.publish({ _tag: "SignedIn", user: { id: "user_1", name: "Renamed", email: null } })
        yield* Effect.sleep("60 millis")
        return seen.filter((phase) => phase._tag === "Connecting").length - before
      }),
    )
    expect(attempts).toBe(0)
  })
})

describe("ConnectionSupervisor subscriptions", () => {
  it("does not re-ask a subscription the backend refused", async () => {
    backend.subscribe = () => ({ failure: { code: "forbidden", message: "no events for you" } })
    const asked = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* phaseTag("Connected")
        yield* Effect.sleep("1500 millis")
        return backend.requests.filter((tag) => tag === "events.subscribe").length
      }),
    )
    expect(asked).toBe(1)
  })

  it("re-subscribes when the backend ends a subscription on a live session", async () => {
    let answered = 0
    backend.subscribe = () => (answered++ === 0 ? { value: null } : "stream")
    await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* phaseTag("Connected")
        yield* subscribed.pipe(Effect.timeout("4 seconds"))
      }),
    )
    expect(backend.requests.filter((tag) => tag === "events.subscribe")).toHaveLength(2)
    expect(backend.sockets).toHaveLength(1)
  }, 8_000)

  it("fails a call as disconnected when the socket can no longer send", async () => {
    const exit = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        const connection = yield* ConnectionSupervisor
        yield* connection.call("settings.get", {})
        backend.brokenSend = true
        return yield* Effect.exit(connection.call("settings.get", {}))
      }),
    )
    expect(Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail" && requestErrorOf(exit.cause.reasons[0].error)).toEqual({
      _tag: "RequestError",
      code: "disconnected",
      message: "Connection lost",
    })
  })

  it("fails a call as disconnected when the socket errors under it", async () => {
    backend.rpc = () => "hang"
    const exit = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* phaseTag("Connected")
        const pending = yield* Effect.forkScoped(Effect.flatMap(ConnectionSupervisor, (c) => c.call("settings.get", {})))
        yield* Effect.sleep("30 millis")
        backend.open[0]!.fail()
        return yield* Fiber.await(pending)
      }),
    )
    expect(Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail" && requestErrorOf(exit.cause.reasons[0].error)).toEqual({
      _tag: "RequestError",
      code: "disconnected",
      message: "Connection lost",
    })
  })
})

describe("ConnectionSupervisor deadlines", () => {
  const FAKE: Parameters<typeof vi.useFakeTimers>[0] = { toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance", "Date"] }
  const advance = (ms: number) => Effect.promise(() => vi.advanceTimersByTimeAsync(ms))
  const setHidden = (hidden: boolean) => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(hidden)
    document.dispatchEvent(new Event("visibilitychange"))
  }

  it("includes a stalled health body in the eight-second deadline", async () => {
    vi.useFakeTimers(FAKE)
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "")
    backend.refuseSocket = true
    try {
      backend.http = () => new Response(new ReadableStream<Uint8Array>())
      const phase = await run(Effect.gen(function* () {
        yield* advance(50)
        yield* advance(8_100)
        return yield* SubscriptionRef.get((yield* ConnectionSupervisor).phase)
      }))
      expect(phase).toMatchObject({ _tag: "Backoff", error: { reason: "timeout" } })
    } finally {
      vi.useRealTimers()
    }
  })

  it("gives up on a call after fifteen visible seconds and replaces a session that stopped answering", async () => {
    vi.useFakeTimers(FAKE)
    backend.rpc = () => "hang"
    const result = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* advance(50)
        backend.silent = true
        const connection = yield* ConnectionSupervisor
        const pending = yield* Effect.forkScoped(connection.call("settings.get", {}))
        yield* advance(14_000)
        const early = pending.pollUnsafe()
        yield* advance(1_500)
        const exit = yield* Fiber.await(pending)
        const ownerGetProbed = backend.requests.includes("owner.get")
        yield* advance(12_500)
        yield* advance(2_000)
        return { early, exit, ownerGetProbed, phase: yield* SubscriptionRef.get(connection.phase), sockets: backend.sockets.length }
      }),
    )
    vi.useRealTimers()
    expect(result.early).toBeUndefined()
    expect(Exit.isFailure(result.exit) && result.exit.cause.reasons[0]?._tag === "Fail" && requestErrorOf(result.exit.cause.reasons[0].error)).toMatchObject({
      code: "disconnected",
    })
    expect(result.ownerGetProbed).toBe(false)
    expect(result.sockets).toBe(2)
    expect(result.phase).toEqual({ _tag: "Connected", generation: 2 })
  })

  it("backs off longer after each failed dial, and starts over once a session has lasted", async () => {
    vi.useFakeTimers(FAKE)
    backend.refuseSocket = true
    const waits = await run(
      Effect.gen(function* () {
        const connection = yield* ConnectionSupervisor
        const backoffs: number[] = []
        yield* SubscriptionRef.changes(connection.phase).pipe(
          Stream.runForEach((phase) =>
            Effect.map(Clock.currentTimeMillis, (now) => void (phase._tag === "Backoff" && backoffs.push(phase.retryAtMs - now))),
          ),
          Effect.forkScoped,
        )
        yield* signedInWithBackend
        for (let i = 0; i < 70; i++) yield* advance(100)
        backend.refuseSocket = false
        for (let i = 0; i < 120; i++) yield* advance(100)
        const beforeDrop = backoffs.length
        backend.open[0]!.drop()
        for (let i = 0; i < 20; i++) yield* advance(100)
        return { failing: backoffs.slice(0, beforeDrop), afterStableSession: backoffs.slice(beforeDrop) }
      }),
    )
    vi.useRealTimers()
    const within = (ms: number, base: number) => ms >= base * 0.8 && ms <= base * 1.2
    expect(waits.failing.slice(0, 4).map((ms, i) => within(ms, [400, 800, 1_600, 3_200][i]!))).toEqual([true, true, true, true])
    expect(waits.afterStableSession).toHaveLength(1)
    expect(waits.afterStableSession[0]).toBeLessThanOrEqual(480)
  }, 20_000)

  it("keeps a session whose liveness probe answers", async () => {
    vi.useFakeTimers(FAKE)
    backend.rpc = (tag) => (tag === "owner.get" ? { value: { email: "a@b.c", name: "A" } } : "hang")
    const result = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* advance(50)
        const connection = yield* ConnectionSupervisor
        yield* Effect.forkScoped(Effect.exit(connection.call("settings.get", {})))
        yield* advance(25_000)
        return { phase: yield* SubscriptionRef.get(connection.phase), sockets: backend.sockets.length }
      }),
    )
    vi.useRealTimers()
    expect(result).toEqual({ phase: { _tag: "Connected", generation: 1 }, sockets: 1 })
  })

  it("does not count time the tab spends hidden against a call", async () => {
    vi.useFakeTimers(FAKE)
    backend.rpc = (tag) => (tag === "owner.get" ? { value: { email: "a@b.c", name: "A" } } : "hang")
    const result = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* advance(50)
        const connection = yield* ConnectionSupervisor
        const pending = yield* Effect.forkScoped(connection.call("settings.get", {}))
        yield* advance(5_000)
        setHidden(true)
        yield* advance(20_000)
        setHidden(false)
        yield* advance(9_000)
        const stillWaiting = pending.pollUnsafe() === undefined
        yield* advance(2_000)
        return { stillWaiting, done: pending.pollUnsafe() !== undefined }
      }),
    )
    vi.useRealTimers()
    expect(result).toEqual({ stillWaiting: true, done: true })
  })

  it("says the backend is not answering after a missed keep-alive ping, without dropping the socket", async () => {
    vi.useFakeTimers(FAKE)
    const result = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* advance(50)
        const connection = yield* ConnectionSupervisor
        yield* advance(2_000)
        backend.silent = true
        const notices: (string | null)[] = []
        for (let second = 1; second <= 34; second++) {
          yield* advance(1_000)
          notices.push(phaseCopy(yield* SubscriptionRef.get(connection.phase), yield* Clock.currentTimeMillis)?.title ?? null)
        }
        return { quietAtFirst: notices.slice(0, 3), late: notices.slice(-2), sockets: backend.sockets.length }
      }),
    )
    vi.useRealTimers()
    expect(result.quietAtFirst).toEqual([null, null, null])
    expect(result.late).toEqual(["Your backend isn't answering", "Your backend isn't answering"])
    expect(result.sockets).toBe(1)
  })

  it("stays quiet on a slow but alive link (1,500 ms each way)", async () => {
    vi.useFakeTimers(FAKE)
    const notices = await run(
      Effect.gen(function* () {
        backend.latencyMs = 1_500
        yield* signedInWithBackend
        yield* advance(3_100)
        const connection = yield* ConnectionSupervisor
        const seen: (string | null)[] = []
        for (let second = 0; second < 40; second++) {
          yield* advance(1_000)
          seen.push(phaseCopy(yield* SubscriptionRef.get(connection.phase), yield* Clock.currentTimeMillis)?.title ?? null)
        }
        return seen
      }),
    )
    vi.useRealTimers()
    expect(new Set(notices)).toEqual(new Set([null]))
  }, 20_000)

  it("clears the notice once the backend answers again", async () => {
    vi.useFakeTimers(FAKE)
    const result = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* advance(50)
        const connection = yield* ConnectionSupervisor
        backend.silent = true
        yield* advance(33_000)
        const during = phaseCopy(yield* SubscriptionRef.get(connection.phase), yield* Clock.currentTimeMillis)?.title ?? null
        backend.silent = false
        yield* advance(18_000)
        const after = yield* SubscriptionRef.get(connection.phase)
        return { during, after: phaseCopy(after, yield* Clock.currentTimeMillis), connected: isConnected(after) }
      }),
    )
    vi.useRealTimers()
    expect(result).toEqual({ during: "Your backend isn't answering", after: null, connected: true })
  })

  it("checks a session's liveness when the tab returns after a long absence without an owner.get RPC", async () => {
    vi.useFakeTimers(FAKE)
    backend.rpc = () => "hang"
    const result = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* advance(50)
        const connection = yield* ConnectionSupervisor
        setHidden(true)
        yield* advance(16_000)
        setHidden(false)
        yield* advance(9_000)
        const afterShortAbsence = backend.sockets.length
        setHidden(true)
        yield* advance(61_000)
        setHidden(false)
        yield* advance(9_000)
        yield* advance(2_000)
        return {
          ownerGet: backend.requests.includes("owner.get"),
          afterShortAbsence,
          sockets: backend.sockets.length,
          phase: yield* SubscriptionRef.get(connection.phase),
        }
      }),
    )
    vi.useRealTimers()
    expect(result).toEqual({
      ownerGet: false,
      afterShortAbsence: 1,
      sockets: 1,
      phase: { _tag: "Connected", generation: 1 },
    })
  })

  it("replaces a session that no longer answers pings after returning from a long absence", async () => {
    vi.useFakeTimers(FAKE)
    backend.rpc = () => "hang"
    const result = await run(
      Effect.gen(function* () {
        yield* signedInWithBackend
        yield* advance(50)
        const connection = yield* ConnectionSupervisor
        setHidden(true)
        yield* advance(61_000)
        backend.silent = true
        setHidden(false)
        yield* advance(13_000)
        yield* advance(2_000)
        return { ownerGet: backend.requests.includes("owner.get"), sockets: backend.sockets.length, phase: yield* SubscriptionRef.get(connection.phase) }
      }),
    )
    vi.useRealTimers()
    expect(result).toEqual({ ownerGet: false, sockets: 2, phase: { _tag: "Connected", generation: 2 } })
  })
})
