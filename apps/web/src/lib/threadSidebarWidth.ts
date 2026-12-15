/**
 * Sidebar width math, ported from Kiko's pre-Duet SolidJS client
 * (`packages/client/src/threadSidebarWidth.ts`, originally
 * `t3code:apps/web/src/components/threadSidebarWidth.ts` verbatim).
 *
 * The stored width is kept forever and the *rendered* width is clamped, so starting on a narrow
 * viewport never destroys a wide preference. The default is Yuki's 285px sidebar
 * (`--spacing-nav: 17.8125rem`), not t3code's 256px.
 */
export const THREAD_SIDEBAR_WIDTH_STORAGE_KEY = "kiko.sidebar.width"

const THREAD_SIDEBAR_DEFAULT_WIDTH = 285
const THREAD_SIDEBAR_MIN_WIDTH = 13 * 16

/** The chat lane never drops under 40rem, however wide the sidebar wants to be. */
const THREAD_MAIN_CONTENT_MIN_WIDTH = 40 * 16

export function resolveThreadSidebarMaximumWidth(
  viewportWidth: number,
  minimumWidth = THREAD_SIDEBAR_MIN_WIDTH,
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
  return storedWidth === null
    ? THREAD_SIDEBAR_DEFAULT_WIDTH
    : Math.max(THREAD_SIDEBAR_MIN_WIDTH, storedWidth)
}
