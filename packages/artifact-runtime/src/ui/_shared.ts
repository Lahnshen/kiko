import { h, isValidElement, toChildArray, type ComponentChildren, type JSX, type Ref } from "preact"
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks"

export type { ComponentChildren, JSX, Ref }
export type UIElement = JSX.Element
export type StyleValue = string | Readonly<Record<string, string | number | undefined>>

export type ClassValue = string | false | null | undefined

export interface BaseProps {
  readonly key?: string | number
  readonly id?: string
  readonly class?: string
  readonly className?: string
  readonly style?: StyleValue
  readonly children?: ComponentChildren
  readonly role?: string
  readonly title?: string
  readonly tabIndex?: number
  readonly hidden?: boolean
  readonly dir?: "ltr" | "rtl" | "auto"
  readonly "aria-label"?: string
  readonly "aria-labelledby"?: string
  readonly "aria-describedby"?: string
  readonly "aria-invalid"?: boolean | "true" | "false"
  readonly "aria-hidden"?: boolean | "true" | "false"
  readonly "aria-current"?: string | boolean
  readonly "aria-expanded"?: boolean | "true" | "false"
  readonly "aria-controls"?: string
  readonly "aria-live"?: "off" | "polite" | "assertive"
  readonly "aria-busy"?: boolean | "true" | "false"
  readonly "aria-disabled"?: boolean | "true" | "false"
  readonly "aria-selected"?: boolean | "true" | "false"
  readonly "aria-checked"?: boolean | "true" | "false" | "mixed"
  readonly "aria-pressed"?: boolean | "true" | "false" | "mixed"
  readonly "aria-modal"?: boolean | "true" | "false"
  readonly "aria-orientation"?: "horizontal" | "vertical"
  readonly "data-testid"?: string
  readonly "data-state"?: string
  readonly "data-side"?: string
  readonly "data-align"?: string
  readonly [key: `data-${string}`]: string | number | boolean | undefined
}

export function cx(...values: readonly ClassValue[]): string | undefined {
  const joined = values.filter((v): v is string => typeof v === "string" && v.length > 0).join(" ")
  return joined.length > 0 ? joined : undefined
}

export function dataAttr(condition: boolean | undefined): "" | undefined {
  return condition ? "" : undefined
}

export function boolAttr(condition: boolean | undefined): boolean | undefined {
  return condition ? true : undefined
}

export function mergeClass(props: Pick<BaseProps, "class" | "className">, ...extra: readonly ClassValue[]): string | undefined {
  return cx(props.class, props.className, ...extra)
}

export function mergeRefs<T>(...refs: readonly (Ref<T> | undefined)[]): (value: T | null) => void {
  return (value: T | null) => {
    for (const ref of refs) {
      if (!ref) continue
      if (typeof ref === "function") {
        ref(value)
      } else {
        ref.current = value
      }
    }
  }
}

/**
 * Renders a custom element tag name cleanly with Preact `h()` without needing JSX custom element augmentation.
 */
export function ce(
  tag: string,
  props: Record<string, unknown> | null,
  ...children: ComponentChildren[]
): UIElement {
  return h(tag, props, ...children)
}

/**
 * Prevents invalid nested `<button><button>` markup when callers pass `<Button>` or a
 * native `<button>`/`<a>` inside a `*Trigger` or `*Close` wrapper (or pass `asChild`).
 */
export function renderTriggerChild(
  children: ComponentChildren,
  fallbackAttrs: Record<string, unknown>,
  asChild?: boolean,
): ComponentChildren {
  const items = toChildArray(children).filter((c) => c !== "")
  if (items.length === 1) {
    const only = items[0]
    if (isValidElement(only)) {
      const t = only.type
      const isInteractive =
        t === "button" ||
        t === "a" ||
        t === "ui-button" ||
        (typeof t === "function" &&
          ((t as { name?: string }).name === "Button" || (t as { displayName?: string }).displayName === "Button"))
      if (asChild || isInteractive) {
        return only
      }
    }
  }
  return h("button", fallbackAttrs, children)
}

export function toStringList(value: string | readonly string[] | undefined): readonly string[] | undefined {
  if (value === undefined) return undefined
  return typeof value === "string" ? [value] : value
}

export function toNumberList(value: number | readonly number[] | undefined): readonly number[] | undefined {
  if (value === undefined) return undefined
  return typeof value === "number" ? [value] : value
}

export interface CustomEventMap {
  readonly [eventName: string]: ((event: CustomEvent<unknown>) => void) | undefined
}

/**
 * Subscribes to native / CustomEvent listeners on a ref-attached DOM element.
 * Keeps listeners fresh via a ref so handlers never miss state updates.
 */
export function useElementEvents(
  ref: { current: HTMLElement | null },
  handlers: CustomEventMap,
  capture = false,
): void {
  const handlersRef = useRef<CustomEventMap>(handlers)
  handlersRef.current = handlers

  const eventKeys = Object.keys(handlers)
    .filter((k) => handlers[k] !== undefined)
    .sort()
    .join("|")

  useLayoutEffect(() => {
    const el = ref.current
    if (!el || !eventKeys) return

    const names = eventKeys.split("|")
    const listeners: Array<readonly [string, EventListener]> = names.map((name) => {
      const fn: EventListener = (event) => {
        const current = handlersRef.current[name]
        if (current) {
          current(event as CustomEvent<unknown>)
        }
      }
      el.addEventListener(name, fn, capture)
      return [name, fn] as const
    })

    return () => {
      for (const [name, fn] of listeners) {
        el.removeEventListener(name, fn, capture)
      }
    }
  }, [ref, eventKeys, capture])
}

/**
 * Synchronizes a controlled JS property onto an upgraded @ui-sdk/web custom element.
 */
export function useSyncElementProp<T>(
  ref: { current: HTMLElement | null },
  prop: string,
  value: T | undefined,
): void {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || value === undefined) return
    const record = el as unknown as Record<string, unknown>
    if (record[prop] !== value) {
      record[prop] = value
    }
  }, [ref, prop, value])
}

/**
 * Standard controlled / uncontrolled state hook.
 */
export function useControllableState<T>(options: {
  readonly value: T | undefined
  readonly defaultValue: T
  readonly onChange?: (next: T) => void
}): readonly [T, (next: T) => void] {
  const { value, defaultValue, onChange } = options
  const [internal, setInternal] = useState<T>(defaultValue)
  const isControlled = value !== undefined
  const current = isControlled ? value : internal

  const setValue = useCallback(
    (next: T) => {
      if (!isControlled) {
        setInternal(next)
      }
      onChange?.(next)
    },
    [isControlled, onChange],
  )

  return [current, setValue] as const
}

/**
 * Extracts clean pass-through attributes (aria-*, data-*, id, role, title, style, etc.) from component props.
 */
export function pickDomProps(
  props: Record<string, unknown>,
  omit: ReadonlySet<string>,
): Record<string, unknown> {
  if (!props || typeof props !== "object") return {}
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(props)) {
    if (val === undefined || omit.has(key) || key === "children" || key === "className" || key === "class") {
      continue
    }
    out[key] = val
  }
  return out
}

/**
 * Reads a typed detail field safely from a @ui-sdk/web CustomEvent.
 */
export function readEventDetail(event: CustomEvent<unknown>): Record<string, unknown> {
  if (typeof event.detail === "object" && event.detail !== null) {
    return event.detail as Record<string, unknown>
  }
  return {}
}

/**
 * Reads the primary payload value from a @ui-sdk/web CustomEvent.
 * @ui-sdk/web dispatches `{ value, reason, ... }` across valuechange, openchange, checkedchange, pressedchange, etc.
 */
export function readEventBool(event: CustomEvent<unknown>, fallbackKey?: string): boolean {
  const detail = readEventDetail(event)
  if (typeof detail["value"] === "boolean") return detail["value"]
  if (fallbackKey && typeof detail[fallbackKey] === "boolean") return detail[fallbackKey]
  return Boolean(detail["value"] ?? (fallbackKey ? detail[fallbackKey] : false))
}
