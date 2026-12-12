import { useLayoutEffect, useRef } from "react"
import { growBubble, openBubble } from "./stream-motion"

/**
 * Opens a streaming reply as it grows (stream-motion.ts): the first unit grows it in, each later one uncovers the lines
 * it added on the column's spring. It measures once per rendered unit (the text it watches only changes per unit).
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
      const bubble = element.querySelector<HTMLElement>("[data-agent-message-bubble], .tk-bubble-agent") ?? element
      const radius = getComputedStyle(bubble).borderTopLeftRadius || "18px"
      if (shown.current === 0) growBubble(element, radius)
      else openBubble(element, shown.current, radius)
    }
    shown.current = height
  }, [streaming, text])
  return ref
}
