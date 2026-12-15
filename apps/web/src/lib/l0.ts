import { withStorage } from "./web-storage"

declare global {
  interface Window {
    /** index.html's L0 paint: the user's last screen as the loading skeleton, until the real screen under it is ready. */
    __kikoL0?: HTMLElement
  }
}

/** Read by index.html's inline L0 painter, which has to stay in step with this shape. */
export const REMEMBERED_SCREEN_KEY = "kiko:skeleton:v1"
/** A part of the screen that is still loading holds the L0 paint up with this attribute. */
export const L0_HOLD_ATTRIBUTE = "data-l0-hold"
const L0_HOLD_CAP_MS = 1_200
/** dur-base: the reveal under reduced motion. */
const L0_FADE_MS = 150
/** One sweep of the reveal across the screen: long enough to read as a sweep, short enough not to hold the app back. */
const L0_SWEEP_MS = 420

let cap: number | undefined

/** Fades the L0 paint out once the screen under it is real: nothing on it still holds it up, or the cap passed. */
export function retireL0Paint(force = false): void {
  const l0 = window.__kikoL0
  if (!l0) return
  if (!force && document.querySelector(`[${L0_HOLD_ATTRIBUTE}]`)) {
    cap ??= window.setTimeout(() => retireL0Paint(true), L0_HOLD_CAP_MS)
    return
  }
  window.clearTimeout(cap)
  cap = undefined
  window.__kikoL0 = undefined
  performance.mark(force ? "l0-retired-capped" : "l0-retired")
  l0.style.pointerEvents = "none"
  sweepAway(l0)
}

/**
 * The paint gives way to the real screen behind one diagonal front at the shimmer's slant, left to right, the way
 * skullet's sweep reveal brings content in; under reduced motion it fades over dur-base instead.
 */
function sweepAway(l0: HTMLElement): void {
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches || typeof l0.animate !== "function"
  if (still) {
    l0.style.opacity = "0"
    window.setTimeout(() => l0.remove(), L0_FADE_MS)
    return
  }
  const mask = "linear-gradient(110deg, transparent 44%, #000 56%)"
  Object.assign(l0.style, { maskImage: mask, webkitMaskImage: mask, maskSize: "250% 100%", webkitMaskSize: "250% 100%", maskRepeat: "no-repeat", webkitMaskRepeat: "no-repeat" })
  const front = [
    { maskPosition: "100% 0", webkitMaskPosition: "100% 0" },
    { maskPosition: "0% 0", webkitMaskPosition: "0% 0" },
  ]
  l0.animate(front, { duration: L0_SWEEP_MS, easing: "cubic-bezier(.165, .84, .44, 1)", fill: "forwards" }).finished.then(
    () => l0.remove(),
    () => l0.remove(),
  )
}

export function forgetRememberedScreen(): void {
  withStorage("local", (store) => store.removeItem(REMEMBERED_SCREEN_KEY))
}

