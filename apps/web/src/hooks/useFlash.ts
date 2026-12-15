import { useEffect, useRef, useState } from "react"

/**
 * A value that shows for `ms` after `flash(value)` and then clears to null, as a
 * "Copied" acknowledgement does. A newer flash restarts the clock.
 */
export function useFlash<T = true>(ms: number): readonly [T | null, (value: T) => void] {
  const [value, setValue] = useState<T | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- cancels the pending clear timer when the component unmounts
  useEffect(() => () => clearTimeout(timer.current), [])
  const flash = (next: T) => {
    clearTimeout(timer.current)
    setValue(next)
    timer.current = setTimeout(() => setValue(null), ms)
  }
  return [value, flash]
}
