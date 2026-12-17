import { reloadPage } from "~/lib/reload"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { clearHotSnapshot } from "~/lib/hot-snapshot"
import { clearInstantScreen } from "~/lib/instant-screen-key"
import { forgetRememberedScreen } from "~/lib/l0"
import { clearFileContentMemoryCache } from "~/components/files/fileContentCache"
import { clearPersistedQueries } from "~/lib/query-cache"
import { AuthSession, type AuthState, type AuthUnavailable } from "./AuthSession"
import { BackendConfig, type StoredBackend } from "./BackendConfig"
import { ControlPlane, type ControlPlaneError } from "./ControlPlane"

declare const __KIKO_WEB_BUILD_ID__: string

const RELEASE_CHECK_EVERY = "15 minutes"
/** Rapid tab switches must not each ask the control plane for a release check. */
const RELEASE_CHECK_COOLDOWN_MS = 5 * 60_000

const sameAuth = (a: AuthState, b: AuthState): boolean =>
  a._tag === b._tag && (a._tag !== "SignedIn" || (b._tag === "SignedIn" && a.user.id === b.user.id))

/**
 * Keeps the stored backend in step with sign-in, stale-while-revalidate: the cached config serves at once, the control
 * plane confirms it in the background, and only a confirmed sign-out or another user's config tears it down.
 */
export class BackendSync extends Context.Service<
  BackendSync,
  {
    /** True while the control plane is asked for the signed-in user's backend. */
    readonly syncing: SubscriptionRef.SubscriptionRef<boolean>
    /** A newer web build than this tab runs, once the control plane reports one. */
    readonly latestWebBuildId: SubscriptionRef.SubscriptionRef<Option.Option<string>>
    readonly refresh: Effect.Effect<Option.Option<StoredBackend>, AuthUnavailable | ControlPlaneError>
  }
>()("@kiko/web/backend/BackendSync") {}

export const layer = Layer.effect(
  BackendSync,
  Effect.gen(function* () {
    const auth = yield* AuthSession
    const config = yield* BackendConfig
    const controlPlane = yield* ControlPlane
    const syncing = yield* SubscriptionRef.make(false)
    const latestWebBuildId = yield* SubscriptionRef.make(Option.none<string>())

    const refresh = Effect.fn("BackendSync.refresh")(function* () {
      const user = yield* auth.settledUser
      if (Option.isNone(user)) return Option.none<StoredBackend>()
      const token = yield* auth.token
      const next = yield* controlPlane.backend(token, user.value.id)
      // A detached gateway refresh can outlive the identity that started it.
      const current = yield* SubscriptionRef.get(auth.state)
      if (current._tag !== "SignedIn" || current.user.id !== user.value.id) return Option.none<StoredBackend>()
      yield* config.set(next)
      return next
    })

    let lastReleaseCheckAt: number | undefined
    const checkRelease = Effect.fn("BackendSync.checkRelease")(function* () {
      if (document.visibilityState === "hidden") return
      const now = yield* Clock.currentTimeMillis
      if (lastReleaseCheckAt !== undefined && now - lastReleaseCheckAt < RELEASE_CHECK_COOLDOWN_MS) return
      lastReleaseCheckAt = now
      const answer = yield* Effect.option(controlPlane.health)
      if (Option.isNone(answer)) return
      const health = answer.value
      const remote = health.webBuildId?.trim()
      if (remote && __KIKO_WEB_BUILD_ID__ !== "dev" && remote !== __KIKO_WEB_BUILD_ID__) {
        yield* SubscriptionRef.set(latestWebBuildId, Option.some(remote))
      }
      const stored = yield* SubscriptionRef.get(config.current)
      if (Option.isSome(stored) && stored.value.latestVersion !== health.latestServerVersion) yield* Effect.ignore(refresh())
    })

    const keepStorage = yield* Effect.cached(Effect.promise(async () => navigator.storage?.persist?.().catch(() => false)))

    const whileSignedIn = (userId: string): Stream.Stream<void> => {
      const confirm = Effect.gen(function* () {
        const stored = yield* SubscriptionRef.get(config.current)
        if (Option.isSome(stored) && stored.value.clerkUserId !== userId) yield* config.set(Option.none())
        yield* SubscriptionRef.set(syncing, true)
        // Fail open: an unreachable control plane keeps the cached backend.
        yield* refresh().pipe(Effect.ignore, Effect.ensuring(SubscriptionRef.set(syncing, false)))
        if (Option.isSome(yield* SubscriptionRef.get(config.current))) yield* keepStorage
      })
      const releaseChecks = Stream.merge(
        Stream.fromSchedule(Schedule.spaced(RELEASE_CHECK_EVERY)),
        Stream.fromEventListener(document, "visibilitychange"),
      ).pipe(Stream.mapEffect(() => checkRelease()))
      return Stream.fromEffect(confirm).pipe(Stream.concat(releaseChecks))
    }

    const signedOut = Effect.gen(function* () {
      yield* Effect.sync(() => {
        clearInstantScreen()
        clearHotSnapshot()
        forgetRememberedScreen()
        clearPersistedQueries()
        clearFileContentMemoryCache()
      })
      yield* config.set(Option.none())
      yield* Effect.ignore(controlPlane.signout)
    })

    // The page holds the previous backend's threads in memory; a different backend starts from a fresh document,
    // whose boot drops that backend's cache (idb owner, hot snapshot owner).
    yield* config.connectionChanges.pipe(
      Stream.map(Option.map((backend) => backend.backendOrigin)),
      Stream.changes,
      Stream.zipWithPrevious,
      Stream.filter(([previous, next]) => Option.isSome(Option.flatten(previous)) && Option.isSome(next)),
      Stream.runForEach(() =>
        Effect.sync(() => {
          clearInstantScreen()
          reloadPage("backend-switched")
        }),
      ),
      Effect.forkScoped,
    )

    yield* SubscriptionRef.changes(auth.state).pipe(
      Stream.changesWith(sameAuth),
      Stream.switchMap((state) =>
        state._tag === "SignedIn" ? whileSignedIn(state.user.id) : state._tag === "SignedOut" ? Stream.fromEffect(signedOut) : Stream.empty,
      ),
      Stream.runDrain,
      Effect.forkScoped,
    )

    return BackendSync.of({ syncing, latestWebBuildId, refresh: refresh() })
  }),
)
