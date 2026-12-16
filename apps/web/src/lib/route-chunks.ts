import { preloadChunk } from "./chunkReloadGuard"
import { markOnce } from "./rum"

/** One loader per lazy route chunk, shared by the router and by prefetching so both hit the same module. */
export const loadExplore = () => import("~/pages/explore")
export const loadRoutines = () => import("~/pages/scheduled")
export const loadRoutineDetail = () => import("~/pages/scheduled/RoutineDetailPage")
export const loadCommandPalette = () => import("~/shell/CommandPalette")
export const loadSettings = () => import("~/shell/SettingsDialog")
export const loadComposer = () => import("~/chat/composer/Composer")
export const loadChatRightPanel = () => import("~/components/right-panel/ChatRightPanel")
export const loadFilePreviewPanel = () => import("~/components/files/FilePreviewPanel")

/** Chunks a user is likely to open next, fetched once the shell is idle (B7). Failures never reload the page. */
export function prefetchWhenIdle(): () => void {
  let idleId: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = () => {
    idleId = undefined
    markOnce("interactive")
    const connection =
      typeof navigator === "undefined"
        ? undefined
        : (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection
    if (connection?.saveData) return
    for (const load of [
      loadChatRightPanel,
      loadFilePreviewPanel,
      loadCommandPalette,
      loadSettings,
      loadRoutines,
      loadExplore,
    ]) {
      preloadChunk(load)
    }
  }
  const schedule = () => {
    timer = undefined
    if (typeof requestIdleCallback === "function") {
      idleId = requestIdleCallback(run, { timeout: 2_000 })
    } else {
      run()
    }
  }
  timer = setTimeout(schedule, 1_800)
  return () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (idleId !== undefined) {
      cancelIdleCallback(idleId)
      idleId = undefined
    }
  }
}
