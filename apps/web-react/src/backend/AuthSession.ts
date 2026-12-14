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

/** Sign-in did not open: Clerk never became ready, or its UI failed to load, within the deadline. */
export class SignInUnavailable extends Schema.TaggedError<SignInUnavailable>()("SignInUnavailable", {}) {}

const SessionClaims = Schema.Struct({ sub: Schema.String })
const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(SessionClaims))

/**
 * The user of the browser's last Clerk session, read from the `__session` cookie Clerk keeps on this origin, so a
 * returning user's cached data can be shown before Clerk loads. A hint for what to paint, never a credential.
 */
function sessionHintUserId(cookie: string): Option.Option<string> {
  const signedOut = /(?:^|;\s*)__client_uat=0(?:;|$)/.test(cookie)
  const token = /(?:^|;\s*)__session=([^;]+)/.exec(cookie)?.[1]
  if (signedOut || !token) return Option.none()
  const payload = token.split(".")[1]
  if (!payload) return Option.none()
  const json = Base64Url.decodeString(payload)
  return Result.isSuccess(json) ? Option.map(decodeClaims(json.success), (claims) => claims.sub) : Option.none()
}

export class AuthSession extends Context.Service<
  AuthSession,
  {
    readonly enabled: boolean
    readonly state: SubscriptionRef.SubscriptionRef<AuthState>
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
>()("@kiko/web-react/backend/AuthSession") {}

export const layer = Layer.effect(
  AuthSession,
  Effect.gen(function* () {
    const publishableKey = clerkPublishableKey()
    const enabled = publishableKey !== null
    const state = yield* SubscriptionRef.make<AuthState>(enabled ? { _tag: "Loading", slow: false } : { _tag: "Disabled" })
    const clerk = yield* Deferred.make<ClerkHandle>()
    let latestClerk: ClerkHandle | null = null
    const awaitClerk = Effect.map(Deferred.await(clerk), (initial) => latestClerk ?? initial)
    const hintUserId = enabled ? sessionHintUserId(globalThis.document?.cookie ?? "") : Option.none()

    if (publishableKey !== null) {
      // Clerk retries a blocked script for 15 s before it reports an error; a failed load of its script says it now.
      const host = clerkFrontendHost(publishableKey)
      yield* Stream.fromEventListener<Event>(document, "error", { capture: true }).pipe(
        Stream.filter((event) => event.target instanceof HTMLScriptElement && host !== null && event.target.src.includes(host)),
        Stream.runForEach(() =>
          SubscriptionRef.update(state, (current): AuthState => (current._tag === "Loading" ? { _tag: "Unavailable" } : current)),
        ),
        Effect.forkScoped,
      )
      yield* Effect.sleep(SLOW_AFTER).pipe(
        Effect.andThen(SubscriptionRef.update(state, (current): AuthState => (current._tag === "Loading" ? { _tag: "Loading", slow: true } : current))),
        Effect.forkScoped,
      )
    }

    const settled = SubscriptionRef.changes(state).pipe(
      Stream.filter((current): current is Exclude<AuthState, { readonly _tag: "Loading" }> => current._tag !== "Loading"),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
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
      const handle = yield* awaitClerk
      yield* Effect.tryPromise({ try: () => handle.openSignIn(email), catch: () => new SignInUnavailable() })
    }, Effect.timeoutOrElse({ duration: SIGN_IN_DEADLINE, orElse: () => Effect.fail(new SignInUnavailable()) }))

    const preloadSignIn = Effect.flatMap(Deferred.poll(clerk), (attached) =>
      Option.match(attached, {
        onNone: () => Effect.void,
        onSome: (handle) => Effect.flatMap(handle, (ready) => Effect.sync(() => (latestClerk ?? ready).preloadSignIn())),
      }),
    )

    const signOut = Effect.fn("AuthSession.signOut")(function* () {
      const handle = yield* awaitClerk
      yield* Effect.promise(() => handle.signOut())
    })

    return AuthSession.of({
      enabled,
      state,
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
