/** Port of t3code:apps/web/src/components/chat/timelineMinimapWheel.ts (instant wheel forwarding, zero glide drift). */
export function forwardWheelToTimeline(event: WheelEvent, timeline: HTMLElement): void {
  if (
    event.defaultPrevented ||
    event.ctrlKey ||
    event.deltaY === 0 ||
    event.shiftKey ||
    Math.abs(event.deltaX) > Math.abs(event.deltaY)
  ) {
    return
  }
  event.preventDefault()

  const forwarded = new WheelEvent("wheel", {
    bubbles: true,
    cancelable: true,
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    deltaZ: event.deltaZ,
    deltaMode: event.deltaMode,
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
    altKey: event.altKey,
    metaKey: event.metaKey,
    shiftKey: event.shiftKey,
  })
  if (!timeline.dispatchEvent(forwarded)) return

  const pixelsPerUnit =
    event.deltaMode === WheelEvent.DOM_DELTA_LINE
      ? 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
        ? timeline.clientHeight
        : 1
  const distance = event.deltaY * pixelsPerUnit
  timeline.scrollBy({ top: distance, behavior: "auto" })
}
