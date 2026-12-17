import { withStorage } from "./web-storage"

declare global {
  interface Window {
    /** index.html's L0 paint: responsive instant app shell skeleton until the real screen under it is ready. */
    __kikoL0?: HTMLElement
  }
}

/** Legacy storage key kept for cleanup on sign-out / forget. */
export const REMEMBERED_SCREEN_KEY = "kiko:skeleton:v1"
/** A part of the screen that is still loading holds the L0 paint up with this attribute. */
export const L0_HOLD_ATTRIBUTE = "data-l0-hold"
/** Safety net while the first screen loads in the background; real readiness releases the paint much earlier. */
const L0_HOLD_CAP_MS = 8_000
/** Fast GPU-composited opacity fade once the real screen underneath is painted. */
const L0_FADE_MS = 120

let cap: number | undefined
let holdsObserver: MutationObserver | undefined

function stopObservingHolds(): void {
  holdsObserver?.disconnect()
  holdsObserver = undefined
}

/** Releases the paint as soon as the last subtree holding it finishes loading. */
function observeHolds(): void {
  if (holdsObserver || typeof MutationObserver === "undefined" || typeof document === "undefined") return
  holdsObserver = new MutationObserver(() => {
    if (document.querySelector(`[${L0_HOLD_ATTRIBUTE}]`)) return
    stopObservingHolds()
    retireL0Paint()
  })
  holdsObserver.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: [L0_HOLD_ATTRIBUTE],
  })
}

/** Fades the L0 paint out once the screen under it is real: nothing on it still holds it up, or the cap passed. */
export function retireL0Paint(force = false): void {
  const l0 = window.__kikoL0
  if (!l0) return
  if (!force && document.querySelector(`[${L0_HOLD_ATTRIBUTE}]`)) {
    observeHolds()
    cap ??= window.setTimeout(() => retireL0Paint(true), L0_HOLD_CAP_MS)
    return
  }
  stopObservingHolds()
  window.clearTimeout(cap)
  cap = undefined
  window.__kikoL0 = undefined
  performance.mark(force ? "l0-retired-capped" : "l0-retired")
  l0.style.pointerEvents = "none"
  fadeAway(l0)
}

/** Removes the snapshot-only stylesheet/font declarations and restores the app beneath the paint layer. */
function finishRemoval(l0: HTMLElement): void {
  l0.remove()
  document.getElementById("kiko-instant-style")?.remove()
  const app = document.getElementById("app")
  app?.removeAttribute("inert")
  app?.removeAttribute("aria-hidden")
}

/** Compositor-only opacity fade (replaces the old 420ms non-composited mask-position sweep). */
function fadeAway(l0: HTMLElement): void {
  const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
  // Never composite two copies of text or leave the live controls inert during the handoff.
  if (reduced || l0.classList.contains("l0-instant")) {
    finishRemoval(l0)
    return
  }
  l0.style.opacity = "0"
  window.setTimeout(() => finishRemoval(l0), L0_FADE_MS)
}

export function forgetRememberedScreen(): void {
  withStorage("local", (store) => store.removeItem(REMEMBERED_SCREEN_KEY))
}
