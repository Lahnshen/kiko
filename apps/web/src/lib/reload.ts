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
  | "signed-out"

export function reloadPage(reason: ReloadReason): void {
  if (
    (reason === "boot-failed" || reason === "chunk-load-failed" || reason === "app-updated") &&
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator
  ) {
    try {
      navigator.serviceWorker.controller?.postMessage({ type: "clear-shell-cache" })
    } catch {
      // Ignore messaging failures during recovery reloads.
    }
  }
  window.location.reload()
}
