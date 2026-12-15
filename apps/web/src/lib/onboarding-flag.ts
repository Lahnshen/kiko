import { withStorage } from "./web-storage"
const ONBOARDING_DONE_KEY = "kiko.onboarding.done.v1"

/** Per Clerk user when sign-in is on; one flag for a self-hosted backend. */
const keyFor = (clerkUserId: string | null): string => (clerkUserId ? `${ONBOARDING_DONE_KEY}.${clerkUserId}` : ONBOARDING_DONE_KEY)

/** `unknown` when storage holds nothing, as after the browser evicts it: the backend then decides. */
export type OnboardingFlag = "done" | "restart" | "unknown"

export function onboardingFlag(clerkUserId: string | null): OnboardingFlag {
  const value = withStorage("local", (storage) => storage.getItem(keyFor(clerkUserId)))
  return value === "1" ? "done" : value === "0" ? "restart" : "unknown"
}

export function markOnboardingDone(clerkUserId: string | null): void {
  withStorage("local", (storage) => storage.setItem(keyFor(clerkUserId), "1"))
}

export function restartOnboarding(clerkUserId: string | null): void {
  withStorage("local", (storage) => storage.setItem(keyFor(clerkUserId), "0"))
}
