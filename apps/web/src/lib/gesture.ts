import { limits } from "./limits"

/** The axis a drag commits to once it passes the swipe intent: x when it runs swipe-ratio times wider than tall. */
export const lockAxis = (dx: number, dy: number): "x" | "y" | undefined =>
  Math.hypot(dx, dy) < limits["swipe-intent"]
    ? undefined
    : Math.abs(dx) > Math.abs(dy) * limits["swipe-ratio"]
      ? "x"
      : "y"

/** iOS-style rubber-band resistance past a boundary. */
export function rubberBand(offset: number, dimension: number, constant = 0.55): number {
  if (dimension <= 0 || offset <= 0) return 0
  return (offset * dimension * constant) / (dimension + constant * offset)
}

export interface VelocityTracker {
  readonly reset: () => void
  readonly add: (timestampMs: number, position: number) => void
  readonly velocity: (nowMs: number) => number
}

