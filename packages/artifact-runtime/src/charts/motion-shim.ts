import { h, type ComponentChildren } from "preact"
import { useEffect, useState } from "preact/hooks"

/**
 * Minimal Preact-native shim for the tiny subset of `motion/react` used by EvilCharts
 * (`motion.div` loading pill + `useReducedMotion`). Zero React fiber dependency.
 */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (typeof document !== "undefined" && document.documentElement.dataset.reducedMotion === "true") {
      return true
    }
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-reduced-motion: reduce)").matches
    }
    return false
  })

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)")
    const update = () => {
      const attr = document.documentElement.dataset.reducedMotion === "true"
      setReduced(attr || mq.matches)
    }
    update()
    mq.addEventListener?.("change", update)
    return () => mq.removeEventListener?.("change", update)
  }, [])

  return reduced
}

interface MotionDivProps {
  readonly className?: string
  readonly style?: Record<string, unknown>
  readonly children?: ComponentChildren
  readonly initial?: unknown
  readonly animate?: unknown
  readonly exit?: unknown
  readonly transition?: unknown
}

function MotionDiv({ className, style, children }: MotionDivProps) {
  return h("div", { className, style }, children)
}

export const motion = {
  div: MotionDiv,
}
