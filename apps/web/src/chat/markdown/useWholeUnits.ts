import { useEffect, useMemo, useState } from "react"
import { createIncrementalBlockSplitter } from "./splitOpenUISegments"
import { wholeLength } from "./stream-units"

/** A unit still being written for this long lets its words through, so a run-on sentence never holds the reply. */
const STALL_MS = 400

/**
 * The part of a streaming reply that is whole: every closed block, and the open block up to its last whole unit
 * (stream-units.ts). It changes once per unit, not once per network frame, so everything below it renders per unit.
 * Once the stream ends it is the whole text.
 */
export function useWholeUnits(text: string, streaming: boolean): string {
  const [splitter] = useState(createIncrementalBlockSplitter)
  const [stall, setStall] = useState<{ readonly text: string; readonly at: number } | null>(null)
  const stalled = stall !== null && stall.text === text
  const visible = useMemo(() => {
    if (!streaming) return text
    const blocks = splitter.push(text)
    const open = blocks[blocks.length - 1] ?? ""
    const closed = text.length - open.length
    return text.slice(0, closed + wholeLength(open, false, stalled))
  }, [splitter, streaming, stalled, text])
  const held = streaming && visible.length < text.length
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- a unit that has not ended after STALL_MS lets its words through
  useEffect(() => {
    if (!held || stalled) return
    const timer = window.setTimeout(() => setStall({ text, at: performance.now() }), STALL_MS)
    return () => window.clearTimeout(timer)
  }, [held, stalled, text])
  return visible
}
