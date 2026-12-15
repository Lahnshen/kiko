import { preloadChunk } from "./chunkReloadGuard"
import { markOnce } from "./rum"

/** One loader per lazy route chunk, shared by the router and by prefetching so both hit the same module. */
export const loadExplore = () => import("~/pages/explore")
export const loadRoutines = () => import("~/pages/scheduled")
export const loadRoutineDetail = () => import("~/pages/scheduled/RoutineDetailPage")
export const loadCommandPalette = () => import("~/shell/CommandPalette")
export const loadSettings = () => import("~/shell/SettingsDialog")
export const loadComposer = () => import("~/chat/composer/Composer")

/** Chunks a user is likely to open next, fetched once the shell is idle (B7). Failures never reload the page. */
export function prefetchWhenIdle(): () => void {
  const run = () => {
    markOnce("interactive")
    for (const load of [loadCommandPalette, loadSettings, loadRoutines, loadExplore]) preloadChunk(load)
  }
  if (typeof requestIdleCallback === "function") {
    const id = requestIdleCallback(run, { timeout: 4_000 })
    return () => cancelIdleCallback(id)
  }
  const timer = setTimeout(run, 1_500)
  return () => clearTimeout(timer)
}
