export const INSTANT_SCREEN_KEY = "kiko:screen.v1"

export function clearInstantScreen(): void {
  try {
    // Prevent an in-flight visibilitychange/pagehide capture from rewriting an old owner's screen.
    ;(window as unknown as { __kikoScreenSuspended?: boolean }).__kikoScreenSuspended = true
  } catch {}
  try {
    localStorage.removeItem(INSTANT_SCREEN_KEY)
  } catch {}
}
