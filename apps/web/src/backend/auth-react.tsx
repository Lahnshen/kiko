import { useAtomValue } from "@effect/atom-react"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { Suspense } from "react"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { lazyChunk } from "~/lib/chunkReloadGuard"
import { runtime } from "~/lib/runtime"
import { getAuthToken, openSignIn, preloadSignIn, refreshBackend, signOut } from "./actions"
import { authStateAtom, backendConfigAtom, backendSyncingAtom, clerkRequestedAtom, latestWebBuildIdAtom, sessionHintAtom } from "./atoms"
import { AuthSession, type AuthState } from "./AuthSession"
import type { StoredBackend } from "./BackendConfig"
import { clerkPublishableKey } from "./clerk-key"

const LazyClerkBridge = lazyChunk(() => import("./ClerkBridge"))

const publishUnavailable = () =>
  runtime.runFork(Effect.flatMap(AuthSession, (auth) => auth.publish({ _tag: "Unavailable" })))

/** Mounts the Clerk bridge in its own chunk only when needed (deferred on warm boots with a valid 7-day gateway cookie). */
export function AuthBridgeHost() {
  const publishableKey = clerkPublishableKey()
  const requested = useAtomValue(clerkRequestedAtom)
  if (!publishableKey || !requested) return null
  return (
    <ErrorBoundary variant="silent" label="clerk" onError={publishUnavailable}>
      <Suspense fallback={null}>
        <LazyClerkBridge publishableKey={publishableKey} />
      </Suspense>
    </ErrorBoundary>
  )
}

export interface KikoAuth {
  readonly state: AuthState
  readonly enabled: boolean
  /** Clerk has answered (or sign-in is off). */
  readonly isLoaded: boolean
  readonly isSignedIn: boolean
  readonly userId: string | null
  readonly userName: string | null
  readonly userEmail: string | null
  /** The user this browser was last signed in as, known before Clerk loads. */
  readonly hintUserId: string | null
  readonly backend: StoredBackend | null
  readonly backendSyncing: boolean
  readonly latestWebBuildId: string | null
  readonly webUpdateAvailable: boolean
  readonly getToken: () => Promise<string | null>
  readonly openSignIn: (options?: { readonly email?: string }) => Promise<void>
  readonly preloadSignIn: () => void
  readonly refreshBackend: () => Promise<StoredBackend | null>
  readonly signOut: () => Promise<void>
}

/** Sign-in and the signed-in user's backend, for React. */
export function useKikoAuth(): KikoAuth {
  const state = useAtomValue(authStateAtom)
  const backend = useAtomValue(backendConfigAtom)
  const backendSyncing = useAtomValue(backendSyncingAtom)
  const latestWebBuildId = Option.getOrNull(useAtomValue(latestWebBuildIdAtom))
  const user = state._tag === "SignedIn" ? state.user : null
  const hintUserId = useAtomValue(sessionHintAtom)
  return {
    hintUserId,
    state,
    enabled: state._tag !== "Disabled",
    isLoaded: state._tag !== "Loading",
    isSignedIn: user !== null,
    userId: user?.id ?? null,
    userName: user?.name ?? null,
    userEmail: user?.email ?? null,
    backend: Option.getOrNull(backend),
    backendSyncing,
    latestWebBuildId,
    webUpdateAvailable: latestWebBuildId !== null,
    getToken: getAuthToken,
    openSignIn: (options) => openSignIn(options?.email),
    preloadSignIn,
    refreshBackend,
    signOut,
  }
}

/**
 * Stale-while-revalidate gate: the user the app may show cached data for. Clerk's answer when it has one; before that
 * (or when Clerk is unreachable) the browser's last session, but only when the stored backend belongs to it.
 */
export function cachedOwner(auth: Pick<KikoAuth, "state" | "hintUserId" | "backend">): string | null {
  const { state, hintUserId, backend } = auth
  const owner = state._tag === "SignedIn" ? state.user.id : state._tag === "Loading" || state._tag === "Unavailable" ? hintUserId : null
  return owner !== null && backend?.clerkUserId === owner ? owner : null
}
