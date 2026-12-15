export const PACKAGE_BOOT_MARKER_KEY = "tock_pkg_boot_in_progress"
export const PACKAGE_BOOT_CRASH_WINDOW_MS = 15_000

function getSessionStorage(): Storage | null {
  try {
    if (typeof globalThis.sessionStorage === "undefined") return null
    return globalThis.sessionStorage
  } catch {
    return null
  }
}

export function isSafeModeUrl(search?: string): boolean {
  const query = search ?? (typeof location !== "undefined" ? location.search : "")
  if (!query) return false
  return new URLSearchParams(query).get("safe") === "1"
}

export function beginPackageStage2Boot(now: number = Date.now()): void {
  const storage = getSessionStorage()
  if (!storage) return
  try {
    storage.setItem(PACKAGE_BOOT_MARKER_KEY, String(now))
  } catch {
    // Ignore quota or restricted storage failures.
  }
}

export function settlePackageStage2Boot(): void {
  const storage = getSessionStorage()
  if (!storage) return
  try {
    storage.removeItem(PACKAGE_BOOT_MARKER_KEY)
  } catch {
    // Ignore restricted storage failures.
  }
}

export function didPreviousBootCrash(now: number = Date.now()): boolean {
  const storage = getSessionStorage()
  if (!storage) return false
  try {
    const raw = storage.getItem(PACKAGE_BOOT_MARKER_KEY)
    if (!raw) return false
    const startedAt = Number(raw)
    if (!Number.isFinite(startedAt)) {
      storage.removeItem(PACKAGE_BOOT_MARKER_KEY)
      return false
    }
    const elapsed = now - startedAt
    if (elapsed >= 0 && elapsed <= PACKAGE_BOOT_CRASH_WINDOW_MS) {
      return true
    }
    storage.removeItem(PACKAGE_BOOT_MARKER_KEY)
    return false
  } catch {
    return false
  }
}

export function shouldEnterSafeMode(now: number = Date.now()): boolean {
  return isSafeModeUrl() || didPreviousBootCrash(now)
}
