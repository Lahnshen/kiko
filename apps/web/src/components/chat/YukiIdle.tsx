import { useEffect, useId, useMemo, useRef, useState } from "react"
import { prefersReducedMotion } from "~/lib/motion"
import { cn } from "~/lib/utils"
import { observeVisibleAnimation } from "~/lib/visibleAnimation"
import { ExclusiveSlot } from "~/packages/SlotOutlet"
import { YUKI_GREY_SVG } from "./yuki-grey"
import "./yuki-idle.css"

const HEART =
  '<svg viewBox="0 0 24 24" fill="none"><path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>'

/** Where the eyes sit inside the box, as fractions of its width and height, and how far they may move in SVG units. */
const EYES = { x: 0.62, y: 0.66, maxX: 4.5, maxY: 3.5, reach: 200 }

export interface YukiIdleProps {
  readonly size?: number
  readonly className?: string
}

/**
 * Grey Yuki for the empty new chat. Breathes, blinks, twitches a leaf and lets hearts rise (all CSS), and her eyes
 * follow the pointer anywhere on the page (one rAF-throttled listener). Under reduced motion she sits still and looks ahead.
 */
function DefaultYukiIdle({ size = 112, className }: YukiIdleProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  // the SVG carries a clipPath and a mask; give each instance its own sanitized ids so url(#...) works across browsers
  const rawId = useId()
  const svg = useMemo(() => {
    const uid = rawId.replace(/[^a-zA-Z0-9_-]/g, "")
    return YUKI_GREY_SVG.replace(/id="([^"]+)"/g, `id="$1-${uid}"`).replace(
      /url\(#([^)]+)\)/g,
      `url(#$1-${uid})`,
    )
  }, [rawId])

  const [reducedMotion, setReducedMotion] = useState(() => prefersReducedMotion())

  // Track the OS setting live: toggling it mid-session starts/stops eye-tracking
  // (and the CSS animations follow their media query) without a reload.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- matchMedia listener tracks prefers-reduced-motion
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const query = window.matchMedia("(prefers-reduced-motion: reduce)")
    const onChange = (event: MediaQueryListEvent) => setReducedMotion(event.matches)
    query.addEventListener("change", onChange)
    return () => query.removeEventListener("change", onChange)
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- requestAnimationFrame pointer-follow loop on the mascot DOM node
  useEffect(() => {
    if (reducedMotion) return
    const root = rootRef.current
    if (!root) return
    let frame = 0
    let px = 0
    let py = 0
    const aim = () => {
      frame = 0
      const r = root.getBoundingClientRect()
      const dx = px - (r.left + r.width * EYES.x)
      const dy = py - (r.top + r.height * EYES.y)
      const d = Math.hypot(dx, dy) || 1
      const k = Math.min(1, d / EYES.reach) // close to her, the eyes move less
      root.style.setProperty("--yk-ex", ((dx / d) * EYES.maxX * k).toFixed(2))
      root.style.setProperty("--yk-ey", ((dy / d) * EYES.maxY * k).toFixed(2))
    }
    const move = (e: PointerEvent) => {
      px = e.clientX
      py = e.clientY
      if (!frame) frame = requestAnimationFrame(aim)
    }
    window.addEventListener("pointermove", move, { passive: true })
    return () => {
      window.removeEventListener("pointermove", move)
      cancelAnimationFrame(frame)
    }
  }, [reducedMotion])

  // The idle loop runs only while Yuki is on screen, the tab is visible and motion is allowed.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- an IntersectionObserver pauses the idle animation while it is off screen
  useEffect(() => observeVisibleAnimation(rootRef.current), [])

  return (
    <div
      ref={rootRef}
      className={cn("yk-idle", className)}
      style={{ width: `${size}px` }}
      aria-hidden="true"
    >
      <span className="yk-heart" dangerouslySetInnerHTML={{ __html: HEART }} />
      <span className="yk-heart" dangerouslySetInnerHTML={{ __html: HEART }} />
      <span className="yk-heart" dangerouslySetInnerHTML={{ __html: HEART }} />
      <div dangerouslySetInnerHTML={{ __html: svg }} />
    </div>
  )
}

export function YukiIdle(props: YukiIdleProps) {
  return (
    <ExclusiveSlot
      name="chat.emptyState"
      props={{ size: props.size ?? 112, className: props.className }}
    >
      <DefaultYukiIdle {...props} />
    </ExclusiveSlot>
  )
}
