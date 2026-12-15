/** Why the page reloads. Each is a state only a fresh document leaves; anything a reconnect or a refetch fixes is not one. */
export type ReloadReason =
  | "boot-failed"
  | "chunk-load-failed"
  | "crashed"
  | "app-updated"
  | "backend-update-finished"
  | "browser-cache-cleared"
  | "onboarding-restarted"
  | "sign-in-unavailable"
  | "backend-switched"

export function reloadPage(_reason: ReloadReason): void {
  window.location.reload()
}
