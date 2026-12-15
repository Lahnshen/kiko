const PROD_CLERK_PK = "pk_live_Y2xlcmsua2lrby53b3JrcyQ"

/** The Clerk publishable key: `VITE_CLERK_PUBLISHABLE_KEY`, or production's on app.kiko.works. None means self-hosted (no sign-in). */
export function clerkPublishableKey(): string | null {
  const fromEnv = (import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined)?.trim()
  if (fromEnv) return fromEnv
  return globalThis.location?.hostname === "app.kiko.works" ? PROD_CLERK_PK : null
}

/** Clerk's frontend API host, encoded in the publishable key (`pk_live_<base64 "clerk.kiko.works$">`). */
export function clerkFrontendHost(publishableKey: string): string | null {
  try {
    return atob(publishableKey.replace(/^pk_(live|test)_/, "")).replace(/\$$/, "") || null
  } catch {
    return null
  }
}
