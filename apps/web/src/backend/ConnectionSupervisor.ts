import {
  BackendHealth,
  KIKO_API,
  KIKO_GATEWAY_HEADER,
  KIKO_PROTOCOL,
  RpcProtocol,
  type AppEvent,
  type ChatEvent,
  type PayloadOf,
  type RequestTag,
  type ResponseOf,
} from "@kiko/protocol"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as PubSub from "effect/PubSub"
import * as Random from "effect/Random"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as HttpClient from "effect/http/HttpClient"
import * as RpcClient from "effect/rpc/RpcClient"
import * as RpcClientError from "effect/rpc/RpcClientError"
import * as RpcSerialization from "effect/rpc/RpcSerialization"
import * as Socket from "effect/socket/Socket"
import { AuthSession, type AuthState } from "./AuthSession"
import { BackendConfig, sameConnection } from "./BackendConfig"
import { BackendSync } from "./BackendSync"
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  RequestError,
  type ConnectionPhase,
} from "./connection-model"
import { tunnelWebSocket } from "./tunnel/manager"

/** The methods whose answer is a stream, and what each stream carries. */
interface Streamed {
  readonly "chat.subscribe": ChatEvent
  readonly "events.subscribe": AppEvent
}
export type EventOf<Tag extends RequestTag> = Tag extends keyof Streamed ? Streamed[Tag] : never

type Method = (
  payload: never,
) =>
  | Effect.Effect<unknown, RpcClientError.RpcClientError | RequestError>
  | Stream.Stream<unknown, RpcClientError.RpcClientError | RequestError>

/** One open socket's client, published for as long as the socket lives (t3code's `RpcSession`). */
interface Session {
  readonly generation: number
  readonly client: Record<string, Method>
  /** The underlying transport, when it exposes raw frames for a zero-wake ping. */
  readonly socket: WebSocket | undefined
  readonly close: Effect.Effect<void>
}

/**
 * Where to dial: always this page's own origin. Hosted, that is app.kiko.works' gateway, which forwards to the user's
 * backend with its key; self-hosted, the backend serves the app itself.
 */
interface Endpoint {
  readonly origin: string
  readonly wsUrl: string
}

const RECONNECT_FIRST_MS = 400
const RECONNECT_MAX_MS = 8_000
const STREAM_RETRY = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]).pipe(Schedule.jittered)
const HEALTH_TIMEOUT = "8 seconds"
const CALL_TIMEOUT_MS = 15_000
const WAIT_OPEN = "5 seconds"
/** A reply to the 25 s keep-alive ping arrives well inside this. */
const LIVENESS_TIMEOUT = "12 seconds"
/** Pings run every 25 s, so an open socket with no frame (pong included) for longer than this is not answering. */
const SILENT_AFTER_MS = 32_000
/** A socket that lived this long resets the backoff; a shorter one keeps backing off instead of tight-looping. */
const STABLE_AFTER_MS = 5_000

const connectionLost = () => new RequestError({ code: "disconnected", message: "Connection lost" })

const asRequestError = (cause: unknown): RequestError => {
  if (Schema.is(RequestError)(cause)) return cause
  if (Predicate.hasProperty(cause, "code") && typeof cause.code === "string") {
    const message = Predicate.hasProperty(cause, "message") && typeof cause.message === "string" ? cause.message : String(cause)
    return new RequestError({ code: cause.code, message })
  }
  return new RequestError({ code: "failed", message: cause instanceof Error ? cause.message : String(cause) })
}

const isTransportFailure = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.length > 0 && cause.reasons.every((reason) => reason._tag === "Fail" && Schema.is(RpcClientError.RpcClientError)(reason.error))

/** A server refusal ends a stream for this session: retrying re-asks the same refusal forever. */
const isRpcFailure = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.some(
    (reason) => reason._tag === "Fail" && Predicate.isTagged(reason.error, "RpcFailure"),
  )

const decodeHealth = Schema.decodeUnknownOption(BackendHealth)



export class ConnectionSupervisor extends Context.Service<
  ConnectionSupervisor,
  {
    readonly phase: SubscriptionRef.SubscriptionRef<ConnectionPhase>
    /** Every app announcement, from one shared `events.subscribe` per session. */
    readonly appEvents: PubSub.PubSub<AppEvent>
    /** How many sessions' app-event subscriptions have gone live; state read after it changes misses no announcement. */
    readonly appEventsLive: SubscriptionRef.SubscriptionRef<number>
    /** One unary call on the live session; waits briefly for a socket, then fails `disconnected`. */
    readonly call: <Tag extends RequestTag>(tag: Tag, payload: PayloadOf<Tag>) => Effect.Effect<ResponseOf<Tag>, RequestError>
    /** A subscription that follows the connection: it restarts on every new session and ends only when interrupted. */
    readonly stream: <Tag extends "chat.subscribe">(tag: Tag, payload: () => PayloadOf<Tag>) => Stream.Stream<EventOf<Tag>>
    /** Dial now: the user pressed Retry, or something the supervisor waits on changed. */
    readonly wake: Effect.Effect<void>
  }
>()("@kiko/web/backend/ConnectionSupervisor") {}

export const layer = Layer.effect(
  ConnectionSupervisor,
  Effect.gen(function* () {
    const auth = yield* AuthSession
    const config = yield* BackendConfig
    const sync = yield* BackendSync
    const http = yield* HttpClient.HttpClient
    const phase = yield* SubscriptionRef.make<ConnectionPhase>({ _tag: "Idle" })
    const session = yield* SubscriptionRef.make(Option.none<Session>())
    const appEvents = yield* PubSub.unbounded<AppEvent>()
    const appEventsLive = yield* SubscriptionRef.make(0)
    const wakeups = yield* SubscriptionRef.make(0)
    const wake = SubscriptionRef.update(wakeups, (n) => n + 1)
    const wokenSince = (seen: number) =>
      SubscriptionRef.changes(wakeups).pipe(Stream.filter((count) => count > seen), Stream.runHead, Effect.asVoid)

    // Background tabs throttle timers, so deadlines count visible time only.
    let hiddenTotal = 0
    let hiddenAt: number | undefined = document.hidden ? performance.now() : undefined
    const hiddenSoFar = () => hiddenTotal + (hiddenAt === undefined ? 0 : performance.now() - hiddenAt)
    let lastFrameAt = performance.now()
    let lastFrameHidden = hiddenSoFar()
    const stampFrame = () => {
      lastFrameAt = performance.now()
      lastFrameHidden = hiddenSoFar()
    }
    const frameStampingWebSocket = (onSocket: (socket: WebSocket) => void) =>
      Layer.succeed(Socket.WebSocketConstructor)((url, options) => {
        const protocols = typeof options === "string" || Array.isArray(options) ? options : undefined
        // For a linked server tunnelWebSocket never returns null, so a plain socket is only ever dialed for other backends.
        const socket = tunnelWebSocket(url, protocols) ?? new globalThis.WebSocket(url, protocols)
        onSocket(socket)
        socket.addEventListener("message", stampFrame)
        return socket
      })
    const silentFor = () => performance.now() - lastFrameAt - (hiddenSoFar() - lastFrameHidden)

    const waitVisible = Effect.fnUntraced(function* (ms: number) {
      const start = performance.now()
      const hidden = hiddenSoFar()
      while (true) {
        const left = ms - (performance.now() - start - (hiddenSoFar() - hidden))
        if (left <= 0 && !document.hidden) return
        yield* Effect.sleep(Duration.millis(Math.max(left, ms / 4)))
      }
    })

    // ---- endpoint and checks ----------------------------------------------------------------------------------------

    const prevBootCrashed = (() => {
      try {
        const raw = typeof sessionStorage !== "undefined" ? sessionStorage.getItem("tock_pkg_boot_in_progress") : null
        const t = raw ? Number(raw) : Number.NaN
        const age = Date.now() - t
        return Number.isFinite(t) && age >= 0 && age <= 15_000
      } catch {
        return false
      }
    })()

    const sameOrigin = (): Endpoint => {
      const safe = prevBootCrashed || (typeof location !== "undefined" && new URLSearchParams(location.search).get("safe") === "1")
      return {
        origin: location.origin,
        wsUrl: `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${KIKO_API.ws()}${safe ? "?safe=1" : ""}`,
      }
    }

    const prepare = Effect.fn("Connection.prepare")(function* () {
      if (!auth.enabled) return { endpoint: sameOrigin(), invalidated: Effect.never }
      const stored = yield* SubscriptionRef.get(config.current)
      if (Option.isNone(stored)) return yield* new ConnectionBlockedError({ reason: "no_backend" })
      const state: AuthState = yield* SubscriptionRef.get(auth.state)
      // Before Clerk answers, dial only for the user whose session cookie owns this config (B2): never a foreign key.
      const user =
        state._tag === "SignedIn" ? Option.some(state.user.id) : state._tag === "SignedOut" ? Option.none() : auth.hintUserId
      if (Option.isNone(user)) return yield* new ConnectionBlockedError({ reason: "signed_out" })
      if (user.value !== stored.value.clerkUserId) return yield* new ConnectionBlockedError({ reason: "foreign_backend" })
      // Observe the current values as well as changes, including a sign-out during the handshake.
      const invalidated = Stream.merge(
        SubscriptionRef.changes(config.current).pipe(Stream.filter((next) => !sameConnection(stored, next))),
        SubscriptionRef.changes(auth.state).pipe(
          Stream.filter((next) => next._tag === "SignedOut" || (next._tag === "SignedIn" && next.user.id !== user.value)),
        ),
      ).pipe(Stream.runHead, Effect.asVoid)
      return { endpoint: sameOrigin(), invalidated }
    })

    /**
     * A refusal app.kiko.works' gateway answered itself. A missing, expired or superseded session cookie is reissued by
     * a backend sync, started alongside the backoff (it waits on Clerk, which may itself be slow); the rest name the
     * user's backend.
     */
    const refusedByGateway = (refusal: string, httpStatus: number) =>
      refusal === "no_session"
        ? Effect.as(
            Effect.forkDetach(
              sync.refresh.pipe(
                Effect.tap((refreshed) => (Option.isSome(refreshed) ? wake : Effect.void)),
                Effect.ignore,
              ),
            ),
            new ConnectionTransientError({ reason: "session_pending", httpStatus }),
          )
        : Effect.succeed(
          refusal === "no_backend"
            ? new ConnectionBlockedError({ reason: "no_backend", httpStatus })
            : refusal === "backend_unreachable"
              ? new ConnectionTransientError({ reason: "network", httpStatus })
              : new ConnectionBlockedError({ reason: "unauthorized", httpStatus }),
      )

    const checkHealth = Effect.fn("Connection.checkHealth")(function* (endpoint: Endpoint) {
      const response = yield* http.get(`${endpoint.origin}${KIKO_API.health()}`).pipe(
        Effect.mapError(() => new ConnectionTransientError({ reason: "network" })),
      )
      const gatewayRefusal = response.headers[KIKO_GATEWAY_HEADER]
      if (gatewayRefusal !== undefined) return yield* yield* refusedByGateway(gatewayRefusal, response.status)
      if (response.status === 503) {
        const retryAfter = Number(response.headers["retry-after"] ?? "1")
        return yield* new ConnectionTransientError({
          reason: "backend_starting",
          httpStatus: 503,
          retryAfterMs: Math.max(1, Number.isFinite(retryAfter) ? retryAfter : 1) * 1000,
        })
      }
      if (response.status === 401) return yield* new ConnectionBlockedError({ reason: "unauthorized", httpStatus: 401 })
      if (response.status === 426) {
        const refusal = yield* response.json.pipe(Effect.orElseSucceed(() => null))
        const backendProtocol = Predicate.hasProperty(refusal, "protocol") && typeof refusal.protocol === "number" ? refusal.protocol : undefined
        return yield* new ConnectionBlockedError({
          reason: backendProtocol !== undefined && backendProtocol > KIKO_PROTOCOL ? "app_outdated" : "unsupported_version",
          httpStatus: 426,
          ...(backendProtocol !== undefined ? { backendProtocol } : {}),
        })
      }
      if (response.status !== 200) return yield* new ConnectionTransientError({ reason: "network", httpStatus: response.status })
      // A 0.2.x backend answers JSON without `protocol`; anything that isn't a health answer isn't a backend.
      const body = yield* response.json.pipe(Effect.mapError(() => new ConnectionBlockedError({ reason: "not_a_backend", httpStatus: 200 })))
      const health = decodeHealth(body)
      if (Option.isNone(health)) {
        return yield* new ConnectionBlockedError(
          Predicate.hasProperty(body, "ok") && body.ok === true ? { reason: "unsupported_version" } : { reason: "not_a_backend", httpStatus: 200 },
        )
      }
      if (health.value.protocol < KIKO_PROTOCOL)
        return yield* new ConnectionBlockedError({ reason: "unsupported_version", backendProtocol: health.value.protocol })
      if (health.value.protocol > KIKO_PROTOCOL)
        return yield* new ConnectionBlockedError({ reason: "app_outdated", backendProtocol: health.value.protocol })
    }, Effect.timeoutOrElse({
      duration: HEALTH_TIMEOUT,
      orElse: () => Effect.fail(new ConnectionTransientError({ reason: "timeout" })),
    }))

    /**
     * After a socket that never opened, asks why on an authenticated GET: the gateway's own refusal, or the backend
     * refusing the key the gateway attached (401). None when the GET passes or cannot be made.
     */
    const probeRefusal = Effect.fn("Connection.probeRefusal")(function* (endpoint: Endpoint) {
      const answered = yield* http
        .get(`${endpoint.origin}${KIKO_API.auth()}`)
        .pipe(Effect.timeoutOption("5 seconds"), Effect.option, Effect.map(Option.flatten))
      if (Option.isNone(answered)) return Option.none<ConnectionTransientError | ConnectionBlockedError>()
      const response = answered.value
      const gatewayRefusal = response.headers[KIKO_GATEWAY_HEADER]
      if (gatewayRefusal !== undefined) return Option.some(yield* refusedByGateway(gatewayRefusal, response.status))
      return response.status === 401
        ? Option.some(new ConnectionBlockedError({ reason: "unauthorized", httpStatus: 401 }))
        : Option.none()
    })

    // ---- one session ------------------------------------------------------------------------------------------------

    let generation = 0
    const open = Effect.fn("Connection.open")(function* (endpoint: Endpoint, onOpen: () => void) {
      const ended = yield* Deferred.make<void>()
      const sessionGeneration = ++generation
      const closing = { value: false }
      let connected = false
      let builtClient: Record<string, Method> | null = null
      let rawSocket: WebSocket | undefined
      const teardown = Effect.suspend(() => {
        closing.value = true
        const current = SubscriptionRef.getUnsafe(session)
        return Option.isSome(current) && current.value.generation === sessionGeneration ? SubscriptionRef.set(session, Option.none()) : Effect.void
      })
      const publish = Effect.suspend(() => {
        if (!connected || builtClient === null || closing.value) return Effect.void
        onOpen()
        stampFrame()
        return SubscriptionRef.set(session, Option.some({
          generation: sessionGeneration,
          client: builtClient,
          socket: rawSocket,
          close: Deferred.succeed(ended, undefined).pipe(Effect.asVoid),
        })).pipe(
          Effect.andThen(SubscriptionRef.set(phase, { _tag: "Connected", generation: sessionGeneration })),
        )
      })
      const hooks = RpcClient.ConnectionHooks.of({
        onConnect: Effect.suspend(() => {
          connected = true
          return publish
        }),
        onDisconnect: teardown.pipe(Effect.andThen(Deferred.succeed(ended, undefined)), Effect.asVoid),
      })
      const protocol = Layer.effect(
        RpcClient.Protocol,
        RpcClient.makeProtocolSocket({ pingInterval: "25 seconds", pingTimeout: "27.5 seconds", retryTransientErrors: false, retryPolicy: Schedule.recurs(0) }),
      ).pipe(
        Layer.provide(Socket.layerWebSocket(endpoint.wsUrl, { openTimeout: "10 seconds" })),
        Layer.provide(frameStampingWebSocket((socket) => {
          rawSocket = socket
        })),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(Layer.succeed(RpcClient.ConnectionHooks, hooks)),
      )
      const context = yield* Layer.build(protocol)
      const client = yield* RpcClient.make(RpcProtocol).pipe(Effect.provideContext(context))
      // LIFO: unpublish before RpcClient's finalizer interrupts open streams.
      yield* Effect.addFinalizer(() => teardown)
      // oxlint-disable-next-line kiko/no-as-cast -- RpcClient's typed client indexed by tag; each caller narrows by RequestTag
      builtClient = client as unknown as Record<string, Method>
      yield* publish
      yield* Deferred.await(ended)
    })

    // ---- supervision ------------------------------------------------------------------------------------------------

    const dial = Effect.fn("Connection.dial")(function* (endpoint: Endpoint, attemptNo: number, onOpen: () => void) {
      yield* SubscriptionRef.set(phase, { _tag: "Connecting", attempt: attemptNo, stage: "opening" })
      let opened = false
      yield* open(endpoint, () => {
        opened = true
        onOpen()
      }).pipe(Effect.scoped)
      if (!opened) {
        // The socket never connected: diagnose why on HTTP after the fact instead of paying a serial health RTT on
        // every healthy dial. A blocking or transient health answer propagates as-is; a healthy answer falls through
        // to the authenticated refusal probe.
        yield* checkHealth(endpoint)
        const refusal = yield* probeRefusal(endpoint)
        if (Option.isSome(refusal)) return yield* refusal.value
      }
      return yield* new ConnectionTransientError({ reason: "socket_closed" })
    })

    const attempt = Effect.fn("Connection.attempt")(function* (attemptNo: number, onOpen: () => void) {
      yield* SubscriptionRef.set(phase, { _tag: "Connecting", attempt: attemptNo, stage: "checking" })
      const { endpoint, invalidated } = yield* prepare()
      yield* Effect.raceFirst(dial(endpoint, attemptNo, onOpen), invalidated)
    })

    const reconnectDelayMs = (attemptNo: number) =>
      Effect.map(Random.nextBetween(0.8, 1.2), (jitter) => Math.min(RECONNECT_FIRST_MS * 2 ** (attemptNo - 1), RECONNECT_MAX_MS) * jitter)

    const supervise = Effect.gen(function* () {
      let attemptNo = 0
      while (true) {
        attemptNo++
        let openedAt: number | null = null
        const seen = yield* SubscriptionRef.get(wakeups)
        const result = yield* attempt(attemptNo, () => {
          openedAt = performance.now()
        }).pipe(Effect.result)
        if (result._tag === "Success") {
          attemptNo = 0
          continue
        }
        const error = result.failure
        if (error._tag === "ConnectionBlockedError") {
          yield* SubscriptionRef.set(phase, { _tag: "Blocked", error })
          yield* wokenSince(seen)
          attemptNo = 0
          continue
        }
        if (openedAt !== null && performance.now() - openedAt >= STABLE_AFTER_MS) attemptNo = 1
        const delayMs = error.retryAfterMs ?? (yield* reconnectDelayMs(attemptNo))
        const now = yield* Clock.currentTimeMillis
        yield* SubscriptionRef.set(phase, { _tag: "Backoff", error, retryAtMs: now + delayMs, attempt: attemptNo })
        yield* Effect.raceFirst(Effect.sleep(Duration.millis(delayMs)), wokenSince(seen))
      }
    })

    // What the supervisor waits on: sign-in and backend changes, the network coming back, a restored page.
    const sameAuth = (a: AuthState, b: AuthState) =>
      a._tag === b._tag && (a._tag !== "SignedIn" || (b._tag === "SignedIn" && a.user.id === b.user.id))
    const changesSince = <A>(ref: SubscriptionRef.SubscriptionRef<A>, initial: A, same: (a: A, b: A) => boolean) =>
      Stream.concat(Stream.succeed(initial), SubscriptionRef.changes(ref)).pipe(Stream.changesWith(same), Stream.drop(1))
    const configAtStart = yield* SubscriptionRef.get(config.current)
    const authAtStart = yield* SubscriptionRef.get(auth.state)
    yield* Stream.mergeAll(
      [
        changesSince(config.current, configAtStart, sameConnection),
        changesSince(auth.state, authAtStart, sameAuth),
        Stream.fromEventListener(window, "online"),
        Stream.fromEventListener<PageTransitionEvent>(window, "pageshow").pipe(Stream.filter((event) => event.persisted)),
      ],
      { concurrency: "unbounded" },
    ).pipe(Stream.runForEach(() => wake), Effect.forkScoped)

    // ---- calls and streams ------------------------------------------------------------------------------------------

    const liveSession = SubscriptionRef.changes(session).pipe(
      Stream.filter(Option.isSome),
      Stream.map((current) => current.value),
      Stream.runHead,
      Effect.timeoutOption(WAIT_OPEN),
      Effect.map(Option.flatten),
    )

    const supportsRawPing = (socket: WebSocket | undefined): socket is WebSocket =>
      socket !== undefined &&
      typeof socket.send === "function" &&
      typeof socket.addEventListener === "function" &&
      typeof socket.removeEventListener === "function"

    const rawPing = (socket: WebSocket): Effect.Effect<boolean> => {
      if (socket.readyState !== 1) return Effect.succeed(false)
      return Effect.callback<boolean>((resume) => {
        let settled = false
        const cleanup = () => {
          socket.removeEventListener("message", onMessage)
          socket.removeEventListener("close", onClose)
          socket.removeEventListener("error", onError)
        }
        const settle = (alive: boolean) => {
          if (settled) return
          settled = true
          cleanup()
          resume(Effect.succeed(alive))
        }
        const onMessage = () => settle(true)
        const onClose = () => settle(false)
        const onError = () => settle(false)
        socket.addEventListener("message", onMessage)
        socket.addEventListener("close", onClose)
        socket.addEventListener("error", onError)
        try {
          // TockDO answers this exact frame at the edge with a WebSocket auto-response: no DO wake, no SQLite.
          socket.send('{"_tag":"Ping"}')
        } catch {
          settle(false)
        }
        return Effect.sync(cleanup)
      }).pipe(
        Effect.timeoutOption(LIVENESS_TIMEOUT),
        Effect.map(Option.getOrElse(() => false)),
      )
    }

    const probeLiveness = Effect.fn("Connection.probeLiveness")(function* () {
      const current = SubscriptionRef.getUnsafe(session)
      if (Option.isNone(current)) return
      const live = current.value
      let alive: boolean
      if (supportsRawPing(live.socket)) {
        alive = yield* rawPing(live.socket)
      } else {
        // Fall back for transports without raw frames (for example, mock RPC clients in tests).
        const method = live.client["owner.get"]
        if (!method) return
        const probe = method({} as never) as Effect.Effect<unknown, RpcClientError.RpcClientError | RequestError>
        alive = Option.isSome(yield* probe.pipe(Effect.timeoutOption(LIVENESS_TIMEOUT), Effect.option, Effect.map(Option.flatten)))
      }
      const now = SubscriptionRef.getUnsafe(session)
      // Only a probe against the still-current session may replace it.
      if (!alive && Option.isSome(now) && now.value.generation === live.generation) {
        yield* now.value.close
      }
    })

    const call = <Tag extends RequestTag>(tag: Tag, payload: PayloadOf<Tag>): Effect.Effect<ResponseOf<Tag>, RequestError> =>
      Effect.gen(function* () {
        const current = yield* liveSession
        if (Option.isNone(current)) return yield* connectionLost()
        const method = current.value.client[tag]
        if (!method) return yield* connectionLost()
        const raw = method(payload as never) as Effect.Effect<ResponseOf<Tag>, RpcClientError.RpcClientError | RequestError>
        const exit = yield* Effect.raceFirst(
          raw,
          waitVisible(CALL_TIMEOUT_MS).pipe(Effect.andThen(Effect.forkDetach(probeLiveness())), Effect.andThen(Effect.fail(connectionLost()))),
        ).pipe(Effect.exit)
        if (exit._tag === "Success") return exit.value
        if (Cause.hasInterruptsOnly(exit.cause) || isTransportFailure(exit.cause)) return yield* connectionLost()
        return yield* asRequestError(Cause.squash(exit.cause))
      }).pipe(Effect.withSpan(`Connection.call ${tag}`))

    const sessionStream = (tag: RequestTag, read: () => unknown): Stream.Stream<unknown> => {
      const forSession = (current: Session): Stream.Stream<unknown> => {
        const method = current.client[tag]
        if (!method) return Stream.empty
        const RETRY = { _tag: "RetryStream" } as const
        const run = Stream.suspend(() =>
          (method(read() as never) as Stream.Stream<unknown, RpcClientError.RpcClientError | RequestError>).pipe(
            Stream.concat(Stream.fail(RETRY)),
          ),
        )
        return run.pipe(
          Stream.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Stream.failCause(cause)
            if (isRpcFailure(cause)) return Stream.empty
            return Stream.fail(RETRY)
          }),
          Stream.retry(STREAM_RETRY),
          Stream.catch(() => Stream.empty),
        )
      }
      return SubscriptionRef.changes(session).pipe(Stream.switchMap((current) => (Option.isSome(current) ? forSession(current.value) : Stream.empty)))
    }

    yield* sessionStream("events.subscribe", () => ({})).pipe(
      Stream.runForEach((event) =>
        (event as AppEvent).event === "events.subscribed"
          ? SubscriptionRef.update(appEventsLive, (live) => live + 1)
          : PubSub.publish(appEvents, event as AppEvent),
      ),
      Effect.forkScoped,
    )

    yield* Stream.fromEventListener(document, "visibilitychange").pipe(
      Stream.runForEach(() =>
        Effect.gen(function* () {
          if (document.hidden) {
            hiddenAt ??= performance.now()
            return
          }
          const hiddenFor = hiddenAt === undefined ? 0 : performance.now() - hiddenAt
          if (hiddenAt !== undefined) hiddenTotal += hiddenFor
          hiddenAt = undefined
          const current = yield* SubscriptionRef.get(phase)
          if (current._tag !== "Connected") yield* wake
          else if (hiddenFor >= 60_000) yield* Effect.forkDetach(probeLiveness())
        }),
      ),
      Effect.forkScoped,
    )

    yield* Effect.forkScoped(supervise)

    yield* SubscriptionRef.updateSome(phase, (current): Option.Option<ConnectionPhase> => {
      if (current._tag !== "Connected" || document.hidden) return Option.none()
      const silent = silentFor() > SILENT_AFTER_MS
      if (silent === (current.silent === true)) return Option.none()
      return Option.some(silent ? { ...current, silent: true } : { _tag: "Connected", generation: current.generation })
    }).pipe(Effect.delay("1 second"), Effect.forever, Effect.forkScoped)

    return ConnectionSupervisor.of({
      phase,
      appEvents,
      appEventsLive,
      call,
      // oxlint-disable-next-line kiko/no-as-cast -- the stream carries the tag's event schema type
      stream: (tag, payload) => sessionStream(tag, payload) as Stream.Stream<EventOf<typeof tag>>,
      wake,
    })
  }),
)

export type { Scope }
