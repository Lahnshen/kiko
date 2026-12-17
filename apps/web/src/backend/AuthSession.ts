import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Result from "effect/Result"
import { readStoredBackend } from "./BackendConfig"
import { clerkFrontendHost, clerkPublishableKey } from "./clerk-key"

export interface AuthUser {
  readonly id: string
  readonly name: string | null
  readonly email: string | null
}

/** What the app knows about sign-in. `Loading` lasts until Clerk answers; `Unavailable` means its script never arrived. */
export type AuthState =
  | { readonly _tag: "Disabled" }
  | { readonly _tag: "Loading"; readonly slow: boolean }
  | { readonly _tag: "Unavailable" }
  | { readonly _tag: "SignedOut" }
  | { readonly _tag: "SignedIn"; readonly user: AuthUser }

/** The Clerk instance, as the lazy Clerk bridge hands it over. */
export interface ClerkHandle {
  readonly getToken: () => Promise<string | null>
  /** Resolves once the sign-in modal is opening; rejects when its UI cannot load. */
  readonly openSignIn: (email: string | undefined) => Promise<void>
  /** Starts loading the sign-in UI without opening it. */
  readonly preloadSignIn: () => void
  readonly signOut: () => Promise<void>
}

export class AuthUnavailable extends Schema.TaggedError<AuthUnavailable>()("AuthUnavailable", {
  reason: Schema.Literals(["disabled", "signed_out", "clerk_unavailable"]),
}) {}

/** How long Clerk may take before the UI says sign-in is slow. */
const SLOW_AFTER = "4 seconds"
/** How long a click may wait for the sign-in modal before the UI says it did not open. */
const SIGN_IN_DEADLINE = "8 seconds"
/** Defer loading Clerk on warm boots while the 7-day gateway cookie has at least 24 hours left. */
const GATEWAY_REFRESH_WINDOW_MS = 24 * 60 * 60 * 1000

/** Sign-in did not open: Clerk never became ready, or its UI failed to load, within the deadline. */
export class SignInUnavailable extends Schema.TaggedError<SignInUnavailable>()("SignInUnavailable", {}) {}

const SessionClaims = Schema.Struct({ sub: Schema.String })
const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(SessionClaims))

function gatewayExpMs(cookie: string): number | null {
  const raw = /(?:^|;\s*)kiko_gw_exp=(\d+)(?:;|$)/.exec(cookie)?.[1]
  if (!raw) return null
  const exp = Number(raw)
  return Number.isFinite(exp) ? exp : null
}

/**
 * The user of the browser's last session, read from Clerk's `__session` cookie or, after that short-lived JWT expires,
 * from the stored backend config when the control plane's 7-day `kiko_gw_exp` companion cookie is still valid.
 * A hint for what to paint and dial, never a credential.
 */
function sessionHintUserId(cookie: string, nowMs: number): Option.Option<string> {
  const signedOut = /(?:^|;\s*)__client_uat=0(?:;|$)/.test(cookie)
  if (signedOut) return Option.none()
  const token = /(?:^|;\s*)__session=([^;]+)/.exec(cookie)?.[1]
  if (token) {
    const payload = token.split(".")[1]
    if (!payload) return Option.none()
    const json = Base64Url.decodeString(payload)
    return Result.isSuccess(json) ? Option.map(decodeClaims(json.success), (claims) => claims.sub) : Option.none()
  }
  const exp = gatewayExpMs(cookie)
  if (exp !== null && exp > nowMs) {
    return Option.map(readStoredBackend(), (stored) => stored.clerkUserId)
  }
  return Option.none()
}

function shouldDeferClerkBoot(cookie: string, hintUserId: Option.Option<string>, nowMs: number): boolean {
  if (Option.isNone(hintUserId)) return false
  if (/(?:^|;\s*)__client_uat=0(?:;|$)/.test(cookie)) return false
  if (globalThis.location?.pathname === "/connect/callback") return false
  const exp = gatewayExpMs(cookie)
  if (exp === null || exp - nowMs <= GATEWAY_REFRESH_WINDOW_MS) return false
  const stored = readStoredBackend()
  return Option.isSome(stored) && stored.value.clerkUserId === hintUserId.value
}

export class AuthSession extends Context.Service<
  AuthSession,
  {
    readonly enabled: boolean
    readonly state: SubscriptionRef.SubscriptionRef<AuthState>
    /** True once the Clerk bridge should mount; false on warm returning boots with a valid 7-day gateway cookie. */
    readonly clerkRequested: SubscriptionRef.SubscriptionRef<boolean>
    readonly requestClerk: Effect.Effect<void>
    readonly hintUserId: Option.Option<string>
    /** Settles once Clerk has answered: the user, or none when signed out. Fails when sign-in is unavailable. */
    readonly settledUser: Effect.Effect<Option.Option<AuthUser>, AuthUnavailable>
    /** A Clerk session token for the control plane. */
    readonly token: Effect.Effect<string, AuthUnavailable>
    /** Opens Clerk's sign-in as soon as Clerk is ready. */
    readonly openSignIn: (email?: string) => Effect.Effect<void, SignInUnavailable>
    readonly preloadSignIn: Effect.Effect<void>
    readonly signOut: Effect.Effect<void>
    readonly attachClerk: (handle: ClerkHandle) => Effect.Effect<void>
    readonly publish: (state: AuthState) => Effect.Effect<void>
  }
>()("@kiko/web/backend/AuthSession") {}

export const layer = Layer.effect(
  AuthSession,
  Effect.gen(function* () {
    const publishableKey = clerkPublishableKey()
    const enabled = publishableKey !== null
    const state = yield* SubscriptionRef.make<AuthState>(enabled ? { _tag: "Loading", slow: false } : { _tag: "Disabled" })
    const clerk = yield* Deferred.make<ClerkHandle>()
    let latestClerk: ClerkHandle | null = null
    const awaitClerk = Effect.map(Deferred.await(clerk), (initial) => latestClerk ?? initial)
    const cookie = globalThis.document?.cookie ?? ""
    const nowMs = yield* Clock.currentTimeMillis
    const hintUserId = enabled ? sessionHintUserId(cookie, nowMs) : Option.none()
    const deferClerk = enabled && shouldDeferClerkBoot(cookie, hintUserId, nowMs)
    const clerkRequested = yield* SubscriptionRef.make<boolean>(enabled && !deferClerk)
    const requestClerk = enabled ? SubscriptionRef.set(clerkRequested, true) : Effect.void

    if (publishableKey !== null) {
      // Clerk retries a blocked script for 15 s before it reports an error; a failed load of our self-hosted script (or
      // a Clerk-hosted one) says it now.
      const host = clerkFrontendHost(publishableKey)
      yield* Stream.fromEventListener<Event>(document, "error", { capture: true }).pipe(
        Stream.filter(
          (event) =>
            event.target instanceof HTMLScriptElement &&
            (event.target.src.includes("/vendor/clerk/") || (host !== null && event.target.src.includes(host))),
        ),
        Stream.runForEach(() =>
          SubscriptionRef.update(state, (current): AuthState => (current._tag === "Loading" ? { _tag: "Unavailable" } : current)),
        ),
        Effect.forkScoped,
      )
      // Only start the slow-loading timer once Clerk has actually been requested to mount.
      yield* SubscriptionRef.changes(clerkRequested).pipe(
        Stream.filter((requested) => requested),
        Stream.runHead,
        Effect.andThen(Effect.sleep(SLOW_AFTER)),
        Effect.andThen(SubscriptionRef.update(state, (current): AuthState => (current._tag === "Loading" ? { _tag: "Loading", slow: true } : current))),
        Effect.forkScoped,
      )
    }

    const settled = requestClerk.pipe(
      Effect.andThen(
        SubscriptionRef.changes(state).pipe(
          Stream.filter((current): current is Exclude<AuthState, { readonly _tag: "Loading" }> => current._tag !== "Loading"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        ),
      ),
    )

    const settledUser = Effect.fn("AuthSession.settledUser")(function* () {
      const current = yield* settled
      switch (current._tag) {
        case "Disabled":
          return yield* new AuthUnavailable({ reason: "disabled" })
        case "Unavailable":
          return yield* new AuthUnavailable({ reason: "clerk_unavailable" })
        case "SignedOut":
          return Option.none<AuthUser>()
        case "SignedIn":
          return Option.some(current.user)
      }
    })

    const token = Effect.fn("AuthSession.token")(function* () {
      yield* requestClerk
      const user = yield* settledUser()
      if (Option.isNone(user)) return yield* new AuthUnavailable({ reason: "signed_out" })
      const handle = yield* awaitClerk
      const jwt = yield* Effect.tryPromise({
        try: () => handle.getToken(),
        catch: () => new AuthUnavailable({ reason: "signed_out" }),
      })
      if (!jwt) return yield* new AuthUnavailable({ reason: "signed_out" })
      return jwt
    })

    const openSignIn = Effect.fn("AuthSession.openSignIn")(function* (email?: string) {
      yield* requestClerk
      const handle = yield* awaitClerk
      yield* Effect.tryPromise({ try: () => handle.openSignIn(email), catch: () => new SignInUnavailable() })
    }, Effect.timeoutOrElse({ duration: SIGN_IN_DEADLINE, orElse: () => Effect.fail(new SignInUnavailable()) }))

    const preloadSignIn = requestClerk.pipe(
      Effect.andThen(Deferred.poll(clerk)),
      Effect.flatMap((attached) =>
        Option.match(attached, {
          onNone: () => Effect.void,
          onSome: (handle) => Effect.flatMap(handle, (ready) => Effect.sync(() => (latestClerk ?? ready).preloadSignIn())),
        }),
      ),
    )

    const signOut = Effect.fn("AuthSession.signOut")(function* () {
      yield* requestClerk
      const handle = yield* awaitClerk
      yield* Effect.promise(() => handle.signOut())
    })

    return AuthSession.of({
      enabled,
      state,
      clerkRequested,
      requestClerk,
      hintUserId,
      settledUser: settledUser(),
      token: token(),
      openSignIn,
      preloadSignIn,
      signOut: signOut(),
      attachClerk: Effect.fn("AuthSession.attachClerk")(function* (handle: ClerkHandle) {
        latestClerk = handle
        yield* Deferred.succeed(clerk, handle)
      }),
      publish: Effect.fn("AuthSession.publish")(function* (next: AuthState) {
        yield* SubscriptionRef.set(state, next)
      }),
    })
  }),
)
