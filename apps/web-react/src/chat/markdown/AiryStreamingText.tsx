import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { prefersReducedMotion } from "~/lib/motion"
import { fogSlices, playoutAt, playoutDone, stepPlayout, type PlayoutState } from "./splitOpenUISegments"

const FRESH_PLAYOUT_LIMIT = 160
const MAX_FRAME_DT_MS = 64

interface PlayoutView {
  readonly front: number
  readonly tail: number
  readonly live: boolean
}

function initialPlayoutState(total: number, isStreaming: boolean): PlayoutState {
  if (!isStreaming) return playoutAt(total)
  return playoutAt(total <= FRESH_PLAYOUT_LIMIT ? Math.min(total, 1) : total)
}

function syncFogVar(host: HTMLElement | null, state: PlayoutState): void {
  if (!host) return
  const strength = state.resolving ? Math.max(0, state.fog) : 1
  if (strength < 1) {
    host.style.setProperty("--tk-fog", strength.toFixed(3))
  } else {
    host.style.removeProperty("--tk-fog")
  }
}

function useStreamPlayout<T extends HTMLElement>(total: number, isStreaming: boolean) {
  const [view, setView] = useState<PlayoutView>(() => {
    const initial = initialPlayoutState(total, isStreaming)
    return {
      front: Math.floor(initial.front),
      tail: Math.floor(initial.tail),
      live: isStreaming,
    }
  })

  const hostRef = useRef<T | null>(null)
  const engagedRef = useRef(isStreaming)
  const stateRef = useRef<PlayoutState | null>(null)
  const frameRef = useRef(0)
  const lastTimeRef = useRef(0)
  const latestRef = useRef({ total, isStreaming })

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- cancels the reveal animation frame on unmount
  useEffect(() => {
    return () => {
      if (frameRef.current !== 0) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = 0
      }
    }
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- drives the requestAnimationFrame reveal loop from the streamed total
  useEffect(() => {
    latestRef.current = { total, isStreaming }

    if (stateRef.current === null) {
      stateRef.current = initialPlayoutState(total, isStreaming)
    }

    const publish = (next: PlayoutState, live: boolean) => {
      syncFogVar(hostRef.current, next)
      const nextFront = Math.floor(next.front)
      const nextTail = Math.floor(next.tail)
      setView((prev) =>
        prev.front === nextFront && prev.tail === nextTail && prev.live === live
          ? prev
          : { front: nextFront, tail: nextTail, live },
      )
    }

    if (!engagedRef.current) {
      if (!isStreaming) return
      engagedRef.current = true
      stateRef.current = playoutAt(total)
      publish(stateRef.current, true)
    }

    if (total < stateRef.current.front) {
      stateRef.current = playoutAt(total)
      publish(stateRef.current, isStreaming)
    }

    if (playoutDone(stateRef.current, total)) {
      if (!isStreaming) {
        if (frameRef.current !== 0) {
          cancelAnimationFrame(frameRef.current)
          frameRef.current = 0
        }
        hostRef.current?.style.removeProperty("--tk-fog")
        setView((prev) => (prev.live ? { front: total, tail: total, live: false } : prev))
      }
      return
    }

    if (frameRef.current === 0) {
      lastTimeRef.current = performance.now()
      const tick = (now: number) => {
        frameRef.current = 0
        const current = latestRef.current
        const dtMs = Math.min(MAX_FRAME_DT_MS, Math.max(0, now - lastTimeRef.current))
        lastTimeRef.current = now
        const prev = stateRef.current ?? playoutAt(current.total)
        const next = stepPlayout(
          prev,
          { total: current.total, ended: !current.isStreaming, reduced: prefersReducedMotion() },
          dtMs,
        )
        stateRef.current = next

        const done = playoutDone(next, current.total)
        if (!done) {
          publish(next, true)
          frameRef.current = requestAnimationFrame(tick)
        } else if (!current.isStreaming) {
          hostRef.current?.style.removeProperty("--tk-fog")
          setView({
            front: Math.floor(next.front),
            tail: Math.floor(next.tail),
            live: false,
          })
        } else {
          publish(next, true)
        }
      }
      frameRef.current = requestAnimationFrame(tick)
    }
  }, [total, isStreaming])

  return { hostRef, front: view.front, tail: view.tail, live: view.live }
}

function FogSlicesView({
  value,
  start,
  front,
  tail,
}: {
  readonly value: string
  readonly start: number
  readonly front: number
  readonly tail: number
}) {
  if (value.trim() === "" || tail >= start + value.length) {
    return <>{value}</>
  }
  if (front <= start) {
    return null
  }
  const { prefix, slots } = fogSlices(value, start, front, tail)
  return (
    <>
      {prefix}
      {slots[0] ? <span className="tk-fog-slot-0">{slots[0]}</span> : null}
      {slots[1] ? <span className="tk-fog-slot-1">{slots[1]}</span> : null}
      {slots[2] ? <span className="tk-fog-slot-2">{slots[2]}</span> : null}
      {slots[3] ? <span className="tk-fog-slot-3">{slots[3]}</span> : null}
    </>
  )
}

export interface AiryStreamingTextProps {
  readonly text: string
  readonly isStreaming: boolean
  readonly className?: string
}

export function AiryStreamingText({ text, isStreaming, className }: AiryStreamingTextProps) {
  const { hostRef, front, tail, live } = useStreamPlayout<HTMLSpanElement>(text.length, isStreaming)

  if (!live) {
    return className ? <span className={className}>{text}</span> : <>{text}</>
  }

  return (
    <span ref={hostRef} className={className}>
      <FogSlicesView value={text} start={0} front={front} tail={tail} />
    </span>
  )
}

interface StreamPlayoutContextValue {
  readonly active: boolean
  readonly front: number
  readonly tail: number
  readonly reportTotal: (nextTotal: number) => void
}

const StreamPlayoutContext = createContext<StreamPlayoutContextValue | null>(null)

export interface StreamPlayoutScopeProps {
  readonly isStreaming: boolean
  readonly initialEstimate: number
  readonly className?: string
  readonly children: (live: boolean) => ReactNode
}

export function StreamPlayoutScope({
  isStreaming,
  initialEstimate,
  className,
  children,
}: StreamPlayoutScopeProps) {
  const [total, setTotal] = useState(initialEstimate)
  const { hostRef, front, tail, live } = useStreamPlayout<HTMLDivElement>(total, isStreaming)

  const reportTotal = useCallback((nextTotal: number) => {
    setTotal((prev) => (prev === nextTotal ? prev : nextTotal))
  }, [])

  return (
    <StreamPlayoutContext value={live ? { active: true, front, tail, reportTotal } : null}>
      <div ref={hostRef} className={className ?? "contents"}>
        {children(live)}
      </div>
    </StreamPlayoutContext>
  )
}

export function FogTotalReporter({ total }: { readonly total: number }) {
  const ctx = useContext(StreamPlayoutContext)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- reports this segment's character total to the streaming reveal clock
  useLayoutEffect(() => {
    ctx?.reportTotal(total)
  }, [ctx, total])
  return null
}

export function FogTextLeaf({ start, value }: { readonly start: number; readonly value: string }) {
  const ctx = useContext(StreamPlayoutContext)
  if (!ctx || !ctx.active) return <>{value}</>
  return <FogSlicesView value={value} start={start} front={ctx.front} tail={ctx.tail} />
}
