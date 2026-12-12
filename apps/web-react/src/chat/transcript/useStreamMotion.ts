import { useEffect, useLayoutEffect, useRef } from "react"
import { growBubble, openBubble } from "./stream-motion"

const radiusOf = (element: HTMLElement) => {
  const bubble = element.querySelector<HTMLElement>("[data-agent-message-bubble], .tk-bubble-agent") ?? element
  return getComputedStyle(bubble).borderTopLeftRadius || "18px"
}

/**
 * Opens a streaming reply as it grows (stream-motion.ts): the first unit grows it in, each later one uncovers the lines
 * it added on the column's spring. It measures once per rendered unit (the text it watches only changes per unit), and
 * a resize observer catches what grows after it rendered (a chart that measured itself, a diagram laid out), before
 * that frame paints.
 */
export function useStreamMotion<T extends HTMLElement>(streaming: boolean, text: string) {
  const ref = useRef<T | null>(null)
  const shown = useRef(0)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- measures the reply after each unit lands and hands the browser its opening animation
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) {
      shown.current = 0
      return
    }
    const height = element.offsetHeight
    if (streaming && text) {
      if (shown.current === 0) growBubble(element, radiusOf(element))
      else openBubble(element, shown.current, radiusOf(element))
    }
    shown.current = height
  }, [streaming, text])
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- opens growth that lands after a unit rendered while the reply streams
  useEffect(() => {
    const element = ref.current
    if (!element || !streaming || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      const height = element.offsetHeight
      if (shown.current > 0 && height > shown.current) openBubble(element, shown.current, radiusOf(element))
      shown.current = height
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [streaming])
  return ref
}
