import {
  Alert02Icon,
  AlertCircleIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  InformationCircleIcon,
  Loading03Icon,
} from "@hugeicons/core-free-icons"
import { createToaster, toast, type ToastContent } from "@ui-sdk/web/toast"
import { h } from "preact"
import { useLayoutEffect, useRef } from "preact/hooks"
import { ce, mergeClass, pickDomProps, useSyncElementProp, type BaseProps, type UIElement } from "./_shared.js"
import type { IconSvgObject } from "./icon.js"

export { createToaster, toast, type ToastContent }

export type AlertVariant = "default" | "destructive" | "warning" | "success" | "info"

export interface AlertProps extends BaseProps {
  readonly variant?: AlertVariant
}

const OMIT_ALERT = new Set(["variant"])

export function Alert(props: AlertProps): UIElement {
  const variant = props.variant ?? "default"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_ALERT)
  return h(
    "div",
    {
      role: props.role ?? "alert",
      "data-slot": "alert",
      "data-variant": variant,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function AlertTitle(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "div",
    {
      "data-slot": "alert-title",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function AlertDescription(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "div",
    {
      "data-slot": "alert-description",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function AlertAction(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "div",
    {
      "data-slot": "alert-action",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export type BadgeVariant = "default" | "secondary" | "outline" | "destructive" | "success" | "warning" | "info"

export interface BadgeProps extends BaseProps {
  readonly variant?: BadgeVariant
}

const OMIT_BADGE = new Set(["variant"])

export function Badge(props: BadgeProps): UIElement {
  const variant = props.variant ?? "default"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_BADGE)
  return h(
    "span",
    {
      "data-slot": "badge",
      "data-variant": variant,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export type MarkerTone = "neutral" | "success" | "warning" | "danger" | "info" | "accent"

export interface MarkerProps extends BaseProps {
  readonly tone?: MarkerTone
  readonly label?: string
}

const OMIT_MARKER = new Set(["tone", "label"])

export function Marker(props: MarkerProps): UIElement {
  const tone = props.tone ?? "neutral"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_MARKER)
  return h(
    "span",
    {
      "data-slot": "marker",
      "data-tone": tone,
      ...domProps,
      class: mergeClass(props),
    },
    h("span", { "data-slot": "marker-dot", "aria-hidden": "true" }),
    props.label !== undefined ? h("span", { "data-slot": "marker-label" }, props.label) : null,
    props.children,
  )
}

export function Empty(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "div",
    {
      "data-slot": "empty",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function EmptyHeader(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "div",
    {
      "data-slot": "empty-header",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function EmptyMedia(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "div",
    {
      "data-slot": "empty-media",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function EmptyTitle(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "h3",
    {
      "data-slot": "empty-title",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function EmptyDescription(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "p",
    {
      "data-slot": "empty-description",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function EmptyContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "div",
    {
      "data-slot": "empty-content",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface ProgressProps extends BaseProps {
  readonly value?: number | null
  readonly min?: number
  readonly max?: number
  readonly label?: string
  readonly showValue?: boolean
}

const OMIT_PROGRESS = new Set(["value", "min", "max", "label", "showValue"])

export function Progress(props: ProgressProps): UIElement {
  const { value, min = 0, max = 100, label, showValue } = props
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_PROGRESS)
  const indeterminate = value === null || value === undefined
  const clamped = indeterminate ? undefined : Math.min(max, Math.max(min, value))
  const pct = indeterminate ? undefined : max > min ? ((clamped! - min) / (max - min)) * 100 : 0

  return ce(
    "ui-progress",
    {
      value: indeterminate ? undefined : String(clamped),
      min: String(min),
      max: String(max),
      "data-slot": "progress",
      ...domProps,
      class: mergeClass(props),
    },
    label !== undefined || showValue
      ? h(
          "div",
          { "data-slot": "progress-header" },
          label !== undefined ? ce("ui-progress-label", { "data-slot": "progress-label" }, label) : null,
          showValue ? ce("ui-progress-value", { "data-slot": "progress-value" }) : null,
        )
      : null,
    ce(
      "ui-progress-track",
      { "data-slot": "progress-track" },
      ce("ui-progress-indicator", {
        "data-slot": "progress-indicator",
        "data-indeterminate": indeterminate ? "" : undefined,
        style: pct !== undefined ? { width: `${pct}%` } : undefined,
      }),
    ),
    props.children,
  )
}

export interface SkeletonProps extends BaseProps {
  readonly width?: string | number
  readonly height?: string | number
  readonly circle?: boolean
}

const OMIT_SKELETON = new Set(["width", "height", "circle"])

export function Skeleton(props: SkeletonProps): UIElement {
  const { width, height, circle } = props
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SKELETON)
  const sizeStyleParts: string[] = []
  const sizeStyle: Record<string, string | number> = {}
  if (width !== undefined) {
    const w = typeof width === "number" ? `${width}px` : width
    sizeStyle["width"] = w
    sizeStyleParts.push(`width:${w}`)
  }
  if (height !== undefined) {
    const hVal = typeof height === "number" ? `${height}px` : height
    sizeStyle["height"] = hVal
    sizeStyleParts.push(`height:${hVal}`)
  }
  const mergedStyle =
    typeof props.style === "string"
      ? [sizeStyleParts.join(";"), props.style].filter(Boolean).join(";")
      : Object.keys(sizeStyle).length > 0
        ? { ...sizeStyle, ...props.style }
        : props.style

  return h("div", {
    "data-slot": "skeleton",
    "data-shape": circle ? "circle" : undefined,
    "aria-hidden": props["aria-hidden"] ?? "true",
    ...domProps,
    style: mergedStyle,
    class: mergeClass(props),
  })
}

export interface SpinnerProps extends BaseProps {
  readonly size?: "sm" | "default" | "lg"
  readonly variant?: "bar" | "inline"
  readonly label?: string
}

const OMIT_SPINNER = new Set(["size", "variant", "label"])

export function Spinner(props: SpinnerProps): UIElement {
  const { size = "default", variant = "inline", label = "Loading" } = props
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SPINNER)
  return h(
    "span",
    {
      role: props.role ?? "status",
      "aria-label": props["aria-label"] ?? label,
      "data-slot": "spinner",
      "data-size": size,
      "data-variant": variant,
      ...domProps,
      class: mergeClass(props),
    },
    h("span", { "data-slot": "spinner-bar", "aria-hidden": "true" }),
  )
}

export type ToasterPosition =
  | "top-start"
  | "top-center"
  | "top-end"
  | "top-left"
  | "top-right"
  | "bottom-start"
  | "bottom-center"
  | "bottom-end"
  | "bottom-left"
  | "bottom-right"

export interface ToasterProps extends BaseProps {
  readonly position?: ToasterPosition
  readonly limit?: number
  readonly duration?: number
  readonly toaster?: typeof toast
}

const OMIT_TOASTER = new Set(["position", "limit", "duration", "toaster"])

const SVG_NS = "http://www.w3.org/2000/svg"
const SVG_ATTR_MAP: Readonly<Record<string, string>> = {
  strokeWidth: "stroke-width",
  strokeLinecap: "stroke-linecap",
  strokeLinejoin: "stroke-linejoin",
  fillRule: "fill-rule",
  clipRule: "clip-rule",
  strokeMiterlimit: "stroke-miterlimit",
  strokeDasharray: "stroke-dasharray",
  strokeDashoffset: "stroke-dashoffset",
  strokeOpacity: "stroke-opacity",
  fillOpacity: "fill-opacity",
}

const TOAST_STATUS_ICONS: Readonly<Record<string, IconSvgObject>> = {
  success: CheckmarkCircle02Icon,
  error: AlertCircleIcon,
  warning: Alert02Icon,
  info: InformationCircleIcon,
  loading: Loading03Icon,
}

function buildHugeiconSvg(icon: IconSvgObject, size: number, strokeWidth = 1.75): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg")
  svg.setAttribute("xmlns", SVG_NS)
  svg.setAttribute("width", String(size))
  svg.setAttribute("height", String(size))
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("fill", "none")
  svg.setAttribute("color", "currentColor")
  svg.setAttribute("aria-hidden", "true")
  for (const [tag, attrs] of icon) {
    const child = document.createElementNS(SVG_NS, tag)
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "key" || v === undefined || v === null) continue
      const attrName = SVG_ATTR_MAP[k] ?? k
      child.setAttribute(attrName, attrName === "stroke-width" ? String(strokeWidth) : String(v))
    }
    svg.appendChild(child)
  }
  return svg
}

interface ToastRenderItem {
  readonly type?: string
  readonly dismissible?: boolean
}

function renderTockToast(toastItem: ToastRenderItem, el: HTMLElement): void {
  const type = typeof toastItem.type === "string" ? toastItem.type : undefined
  const iconData = type ? TOAST_STATUS_ICONS[type] : undefined

  // Tag content wrapper for clean flex layout
  const bodyEl = el.querySelector(":scope > div:not([data-slot])") ?? el.querySelector(':scope > [data-slot="toast-body"]')
  if (bodyEl instanceof HTMLElement) {
    bodyEl.setAttribute("data-slot", "toast-body")
  }

  // Leading Hugeicons status icon (1:1 Tock toast.tsx)
  let iconWrap = el.querySelector<HTMLElement>(':scope > [data-slot="toast-icon"]')
  if (iconData) {
    if (!iconWrap) {
      iconWrap = document.createElement("div")
      iconWrap.setAttribute("data-slot", "toast-icon")
      el.prepend(iconWrap)
    }
    if (iconWrap.getAttribute("data-icon-type") !== type) {
      iconWrap.setAttribute("data-icon-type", type!)
      iconWrap.replaceChildren(buildHugeiconSvg(iconData, 16, 1.85))
    }
  } else if (iconWrap) {
    iconWrap.remove()
  }

  // Always show crisp corner dismiss orb unless explicitly non-dismissible
  const closeEl = el.querySelector<HTMLElement>("ui-toast-close")
  if (closeEl) {
    const closeBtn = closeEl.querySelector("button") ?? closeEl
    if (toastItem.dismissible === false) {
      closeEl.hidden = true
    } else {
      closeEl.hidden = false
      if (!closeBtn.getAttribute("aria-label")) {
        closeBtn.setAttribute("aria-label", "Dismiss notification")
      }
      if (!closeBtn.querySelector("svg") && !closeBtn.textContent?.trim()) {
        closeBtn.replaceChildren(buildHugeiconSvg(Cancel01Icon, 12, 2.25))
      }
    }
  }
}

function parseToasterPosition(pos: ToasterPosition): { readonly side: "top" | "bottom"; readonly align: "start" | "center" | "end" } {
  const [rawSide, rawAlign] = pos.split("-")
  const side = rawSide === "top" ? "top" : "bottom"
  const align =
    rawAlign === "start" || rawAlign === "left"
      ? "start"
      : rawAlign === "center"
        ? "center"
        : "end"
  return { side, align }
}

export function Toaster(props: ToasterProps): UIElement {
  const { position = "bottom-end", limit, duration, toaster } = props
  const { side, align } = parseToasterPosition(position)
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "toaster", toaster)
  useLayoutEffect(() => {
    const el = ref.current as (HTMLElement & { renderToast?: (toastItem: ToastRenderItem, node: HTMLElement) => void }) | null
    if (!el) return
    el.renderToast = renderTockToast
  }, [])
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TOASTER)

  return ce(
    "ui-toast-region",
    {
      ref,
      side,
      align,
      "max-visible": limit !== undefined ? String(limit) : undefined,
      duration: duration !== undefined ? String(duration) : undefined,
      "data-slot": "toast-region",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}
