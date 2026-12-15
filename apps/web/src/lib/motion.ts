/**
 * Motion for script-driven animation, on Duet's durations (--cds-dur-*: fast 60, snap 120, base 200, sheet 300, slow 450)
 * and curves (--cds-ease-*: out, snap, overshoot, fade), read from ../tokens.css so WAAPI animations, the scroll glide and
 * width morphs move like the stylesheet does. An interaction is instant or answers within "snap"; "sheet" is for motion
 * nobody waits on while a reply arrives (scroll glide, width morphs, chart tweens). tokens.css stops every CSS animation
 * and transition under prefers-reduced-motion; script animations check prefersReducedMotion() themselves.
 */
export type Speed = "instant" | "fast" | "snap" | "base" | "sheet" | "slow"
export type Ease = "out" | "snap" | "overshoot" | "fade" | "in-out"

let reducedQuery: MediaQueryList | null = null

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  reducedQuery ??= window.matchMedia("(prefers-reduced-motion: reduce)")
  return reducedQuery.matches
}

