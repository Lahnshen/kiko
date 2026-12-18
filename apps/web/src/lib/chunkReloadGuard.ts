import { lazy, type ComponentType, type LazyExoticComponent } from "react"
import * as Predicate from "effect/Predicate"
import { reloadPage } from "~/lib/reload"

declare const __KIKO_WEB_BUILD_ID__: string

/**
 * Deploys replace lazy chunks; one reload fetches the fresh index. Keyed by build and kept across boots (t3code), so a
 * chunk that is missing from the current build fails once with a message instead of reloading forever.
 */
const CHUNK_RELOAD_GUARD_KEY = "kiko:chunk-load-reloaded"

export function reloadOnceForChunkLoadError(): boolean {
  try {
    if (sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY) === __KIKO_WEB_BUILD_ID__) return false
    sessionStorage.setItem(CHUNK_RELOAD_GUARD_KEY, __KIKO_WEB_BUILD_ID__)
  } catch {
    return false
  }
  chunkLoadState.reloadScheduled = true
  reloadPage("chunk-load-failed")
  return true
}

/** Browsers cache a failed dynamic import per document, so only a reload can retry it. */
const CHUNK_LOAD_ERROR_PREFIXES = [
  "Failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "Importing a module script failed",
  "Unable to preload CSS",
]

export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : undefined
  return message !== undefined && CHUNK_LOAD_ERROR_PREFIXES.some((prefix) => message.startsWith(prefix))
}

export const chunkLoadState = { reloadScheduled: false }

let pendingSpeculativePreloads = 0
const loadedModules = new WeakMap<() => Promise<unknown>, unknown>()
const speculativePreloadErrors = new WeakSet<object>()
const requiredChunkLoadErrors = new WeakSet<object>()

/** Warms a lazy chunk on idle or hover without reloading the page when the speculative fetch fails. */
export function preloadChunk(load: () => Promise<unknown>): Promise<void> {
  pendingSpeculativePreloads += 1
  return load()
    .then((module) => void loadedModules.set(load, module))
    .catch((error: unknown) => {
      if (Predicate.isObjectOrArray(error)) speculativePreloadErrors.add(error)
    })
    .finally(() => {
      pendingSpeculativePreloads -= 1
    })
}

/**
 * A lazy component whose chunk is required now. A chunk failure schedules the one reload; the error still reaches the
 * nearest error boundary, which says what happened, so nothing waits on a promise that never settles. A chunk that
 * `preloadChunk` already loaded renders in the first commit instead of suspending once.
 */
export function lazyChunk<M, T extends ComponentType<any>>(load: () => Promise<M>, pick: (module: M) => T): LazyExoticComponent<T>
export function lazyChunk<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): LazyExoticComponent<T>
export function lazyChunk<T extends ComponentType<any>>(
  load: () => Promise<unknown>,
  pick: (module: any) => T = (module) => module.default,
): LazyExoticComponent<T> {
  return lazy(() => {
    if (loadedModules.has(load)) {
      const component = { default: pick(loadedModules.get(load)) }
      // oxlint-disable-next-line unicorn/no-thenable -- React.lazy renders without suspending only when the thenable resolves synchronously
      const loaded: PromiseLike<{ default: T }> = { then: (resolve) => resolve?.(component) as never }
      return loaded as Promise<{ default: T }>
    }
    return load().then(
      (module) => ({ default: pick(module) }),
      (error: unknown) => {
        if (Predicate.isObjectOrArray(error)) requiredChunkLoadErrors.add(error)
        if (isChunkLoadError(error)) reloadOnceForChunkLoadError()
        throw error
      },
    )
  })
}

/** Registered before the app renders, so boot-time and route-time chunk failures share one decision. */
export function handleChunkLoadErrors(): void {
  window.addEventListener("vite:preloadError", (event) => {
    const payload = (event as Event & { payload?: unknown }).payload
    if (pendingSpeculativePreloads > 0 && Predicate.isObjectOrArray(payload)) {
      // The rejecting import's catch tags `payload` in a microtask; decide after it.
      setTimeout(() => {
        if (speculativePreloadErrors.has(payload) && !requiredChunkLoadErrors.has(payload)) return
        reloadOnceForChunkLoadError()
      }, 0)
      return
    }
    if (reloadOnceForChunkLoadError()) event.preventDefault()
  })
}
