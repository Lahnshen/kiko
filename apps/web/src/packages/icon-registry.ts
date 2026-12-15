import { useSyncExternalStore } from "react"

export interface RegisteredIconOverride {
  readonly viewBox?: string
  readonly svgInnerHtml: string
}

let overrides = new Map<string, RegisteredIconOverride>()
const listeners = new Set<() => void>()

const emit = () => {
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setRegisteredIconOverrides(next: Readonly<Record<string, RegisteredIconOverride>>): void {
  const map = new Map<string, RegisteredIconOverride>()
  for (const [name, entry] of Object.entries(next)) {
    if (name && entry?.svgInnerHtml) map.set(name, entry)
  }
  overrides = map
  emit()
}

export function clearRegisteredIconOverrides(): void {
  if (overrides.size === 0) return
  overrides = new Map()
  emit()
}

export function useRegisteredIconOverride(name: string | undefined): RegisteredIconOverride | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (!name || overrides.size === 0 ? undefined : overrides.get(name)),
    () => undefined,
  )
}
