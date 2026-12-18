import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { growBubble, openBubble } from "./stream-motion"

const radiusOf = (element: HTMLElement) => getComputedStyle(element).borderTopLeftRadius || "18px"

/** Minimum height growth (px) that warrants a reveal animation — ignores font-metric / subpixel wrap jitter. */
const MIN_OPEN_DELTA_PX = 6

/**
 * Opens an actively streaming prose bubble as it grows (`stream-motion.ts`): the first unit grows it in,
 * each later unit uncovers added lines on a critically damped spring with an airy bottom edge.
 * Strictly attached to a single `.tk-bubble-agent` prose bubble (never a multi-segment wrapper or visual card)
 * so nothing below it can clip or mask already-settled text or cards. Any in-flight reveal finishes smoothly
 * when streaming ends (never snapped mid-flight), automatically clearing `data-tk-opening` on settle.
 */
export function useStreamMotion<T extends HTMLElement>(streaming: boolean, text: string) {
  const ref = useRef<T | null>(null)
  const shown = useRef(0)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- measures the active prose bubble after each unit lands and runs its compositor reveal
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) {
      shown.current = 0
      return
    }
    const height = element.offsetHeight
    if (!streaming) {
      shown.current = height
      return
    }
    if (text) {
      if (shown.current === 0) growBubble(element, radiusOf(element))
      else if (height - shown.current >= MIN_OPEN_DELTA_PX) openBubble(element, shown.current, radiusOf(element))
    }
    shown.current = height
  }, [streaming, text])
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- catches async prose growth (e.g. KaTeX) while this bubble streams
  useEffect(() => {
    const element = ref.current
    if (!element || !streaming || typeof ResizeObserver === "undefined") return
    let lastWidth = element.offsetWidth
    const observer = new ResizeObserver(() => {
      const width = element.offsetWidth
      const height = element.offsetHeight
      const widthChanged = Math.abs(width - lastWidth) >= 1
      lastWidth = width
      if (!widthChanged && shown.current > 0 && height - shown.current >= MIN_OPEN_DELTA_PX) {
        openBubble(element, shown.current, radiusOf(element))
      }
      shown.current = height
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [streaming])
  return ref
}

/** How long a reply's sign-off lasts once it ends (index.css .tk-bubble-agent[data-air="off"]). */
const AIR_SETTLE_MS = 900

/**
 * A prose bubble's live state: "on" while it streams, "off" for its sign-off sweep right after the
 * full reply ends (when `signOff` is true), then undefined.
 */
export function useAirEdge(streaming: boolean, signOff = true): "on" | "off" | undefined {
  const [settling, setSettling] = useState(false)
  const [wasStreaming, setWasStreaming] = useState(streaming)
  if (wasStreaming !== streaming) {
    setWasStreaming(streaming)
    if (!streaming && signOff) setSettling(true)
    else if (streaming) setSettling(false)
  }
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- ends the edge's settle once its transition has run
  useEffect(() => {
    if (!settling) return
    const timer = window.setTimeout(() => setSettling(false), AIR_SETTLE_MS)
    return () => window.clearTimeout(timer)
  }, [settling])
  if (streaming) return "on"
  return settling ? "off" : undefined
}
