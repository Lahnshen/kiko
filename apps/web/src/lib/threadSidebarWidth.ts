/**
 * Sidebar width math, ported from Kiko's pre-Duet SolidJS client
 * (`packages/client/src/threadSidebarWidth.ts`, originally
 * `t3code:apps/web/src/components/threadSidebarWidth.ts` verbatim).
 *
 * The stored width is kept forever and the *rendered* width is clamped, so starting on a narrow
 * viewport never destroys a wide preference.
 */
export const THREAD_SIDEBAR_WIDTH_STORAGE_KEY = "kiko.sidebar.width"
export const DEFAULT_SIDEBAR_WIDTH = 272
export const MIN_SIDEBAR_WIDTH = 220
export const MAX_SIDEBAR_WIDTH = 360

/** The chat lane never drops under 40rem, however wide the sidebar wants to be. */
const THREAD_MAIN_CONTENT_MIN_WIDTH = 40 * 16

export function resolveThreadSidebarMaximumWidth(
  viewportWidth: number,
  minimumWidth = MIN_SIDEBAR_WIDTH,
): number {
  return Math.max(minimumWidth, Math.floor(viewportWidth) - THREAD_MAIN_CONTENT_MIN_WIDTH)
}

export function clampThreadSidebarWidth(
  width: number,
  minimumWidth: number,
  maximumWidth: number,
): number {
  return Math.min(maximumWidth, Math.max(minimumWidth, width))
}

export function resolveInitialThreadSidebarWidth(storedWidth: number | null): number {
  return clampThreadSidebarWidth(storedWidth ?? DEFAULT_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH)
}
