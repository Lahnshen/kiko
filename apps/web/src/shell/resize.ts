/**
 * Stillness, ported from Kiko's pre-Duet SolidJS client (`apps/web/src/shell/resize.ts`).
 *
 * While a pane edge or the window is being dragged, while a chat switch lands and while a hotkey's
 * change paints, nothing animates. `html[data-still]` is the one switch: CSS transitions and
 * entrance animations stop app-wide (`index.css`), so a layout that follows the pointer 1:1 never
 * restarts a tween every frame, and a chat switch or a key never replays an entrance.
 */
const holders = new Set<symbol>()
let windowHold: (() => void) | undefined
let windowTimer = 0

const sync = () => document.documentElement.toggleAttribute("data-still", holders.size > 0)

/** Hold the app still for as long as the returned stop() is not called. Pane edges call this on pointerdown. */
export function hold(owner: string) {
  const token = Symbol(owner)
  holders.add(token)
  sync()
  return () => {
    holders.delete(token)
    sync()
  }
}

/** Hold still through the frame a change lands in and the one after, so its first paint starts no motion. */
export function holdFrame(owner: string) {
  const stop = hold(owner)
  requestAnimationFrame(() => requestAnimationFrame(stop))
}

/** Window resizes hold still too: held while resize events keep coming, released a beat after the last. */
export function installLiveResize(quiet = 150) {
  addEventListener(
    "resize",
    () => {
      windowHold ??= hold("window")
      clearTimeout(windowTimer)
      windowTimer = window.setTimeout(() => {
        windowHold?.()
        windowHold = undefined
      }, quiet)
    },
    { passive: true },
  )
}
