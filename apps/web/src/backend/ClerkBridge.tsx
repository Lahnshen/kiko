import { ClerkProvider, useAuth, useClerk, useUser } from "@clerk/react"
import * as Effect from "effect/Effect"
import { useEffect, useRef, type ComponentProps } from "react"
import { runtime } from "~/lib/runtime"
import { AuthSession, type AuthState } from "./AuthSession"

/**
 * Clerk's sign-in UI ships from this origin as a lazy chunk (`@clerk/ui`), and clerk-js itself is self-hosted under
 * `/vendor/clerk/<version>/`, never from Clerk's CDN, so a blocked or slow clerk.kiko.works/npm path cannot stop
 * sign-in. clerk-js takes the UI constructor as a promise (`clerkUICtor`) once per page, at `clerk.load()`, and awaits
 * it only when a component opens; the promise is page-scoped for that reason.
 */
const signInUi = (() => {
  let provide: (ctor: unknown) => void = () => undefined
  const ctor = new Promise<unknown>((resolve) => {
    provide = resolve
  })
  let loading: Promise<void> | undefined
  const load = (): Promise<void> =>
    (loading ??= import("@clerk/ui").then(
      (module) => provide(module.ui.ClerkUI),
      (error: unknown) => {
        loading = undefined
        throw error
      },
    ))
  return { ctor, load, preload: () => void load().catch(() => undefined) }
})()

/** Publishes Clerk's state into AuthSession. Clerk lives in this lazy chunk; nothing else in the app touches it. */
function Publish() {
  const clerk = useClerk()
  const { isLoaded, isSignedIn, userId, getToken } = useAuth()
  const { user } = useUser()

  // Clerk is an external system: hand its instance to the service once.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- attaches the loaded Clerk instance to the AuthSession service
  useEffect(() => {
    runtime.runFork(
      Effect.flatMap(AuthSession, (auth) =>
        auth.attachClerk({
          getToken: () => getToken(),
          openSignIn: async (email) => {
            await signInUi.load()
            clerk.openSignIn(email ? { initialValues: { emailAddress: email } } : undefined)
          },
          preloadSignIn: signInUi.preload,
          signOut: () => clerk.signOut(),
        }),
      ),
    )
  }, [clerk, getToken])

  const name = user?.firstName || user?.username || user?.fullName || user?.primaryEmailAddress?.emailAddress?.split("@")[0] || null
  const email = user?.primaryEmailAddress?.emailAddress ?? null
  const failed = clerk.status === "error"
  const signedInRef = useRef(false)
  // Clerk's answer is an external event: mirror it into the service whenever it changes.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- publishes Clerk's auth state to the AuthSession service as it changes
  useEffect(() => {
    // Guard against transient focus-refresh flickers where Clerk still holds an active session.
    if (!failed && isLoaded && !(isSignedIn && userId) && signedInRef.current && clerk.session) {
      return
    }
    const next: AuthState | null = failed
      ? { _tag: "Unavailable" }
      : !isLoaded
        ? null
        : isSignedIn && userId
          ? { _tag: "SignedIn", user: { id: userId, name, email } }
          : { _tag: "SignedOut" }
    if (next?._tag === "SignedIn") signedInRef.current = true
    else if (next?._tag === "SignedOut") signedInRef.current = false
    if (next) runtime.runFork(Effect.flatMap(AuthSession, (auth) => auth.publish(next)))
    if (next?._tag !== "SignedOut") return
    // A signed-out visitor is about to click Sign In: fetch the self-hosted UI chunk immediately so the click is instant.
    signInUi.preload()
  }, [clerk, failed, isLoaded, isSignedIn, userId, name, email])

  return null
}

export default function ClerkBridge({ publishableKey }: { readonly publishableKey: string }) {
  // `clerkUICtor` reaches clerk.load() through the provider's options; @clerk/react's types don't list it.
  // Every way out of sign-in comes back to this app, absolute so a flow Clerk finishes on its own pages (a new user's
  // Google sign-up) never falls back to the instance's home, the bare kiko.works.
  const home = `${location.origin}/`
  const props: ComponentProps<typeof ClerkProvider> & {
    readonly clerkUICtor: Promise<unknown>
    readonly __internal_clerkJSUrl: string
  } = {
    publishableKey,
    prefetchUI: false,
    // Self-hosted clerk-js: same-origin, immutable-cacheable, immune to a blocked/slow Clerk CDN.
    __internal_clerkJSUrl: `${location.origin}/vendor/clerk/6.50.1/clerk.browser.js`,
    signInFallbackRedirectUrl: home,
    signUpFallbackRedirectUrl: home,
    afterSignOutUrl: home,
    clerkUICtor: signInUi.ctor,
    children: <Publish />,
  }
  return <ClerkProvider {...props} />
}
