import { h } from "preact"
import { mergeClass, pickDomProps, type BaseProps, type UIElement } from "./_shared.js"

export type IconSvgElement = readonly [string, Readonly<Record<string, string | number>>]
export type IconSvgObject = readonly IconSvgElement[]

const SVG_ATTR_MAP: Readonly<Record<string, string>> = {
  strokeWidth: "stroke-width",
  strokeLinecap: "stroke-linecap",
  strokeLinejoin: "stroke-linejoin",
  strokeMiterlimit: "stroke-miterlimit",
  strokeDasharray: "stroke-dasharray",
  strokeDashoffset: "stroke-dashoffset",
  strokeOpacity: "stroke-opacity",
  fillRule: "fill-rule",
  fillOpacity: "fill-opacity",
  clipRule: "clip-rule",
  clipPath: "clip-path",
  stopColor: "stop-color",
  stopOpacity: "stop-opacity",
}

const OMIT_ICON_PROPS = new Set(["icon", "size", "strokeWidth", "color"])

export interface IconProps extends BaseProps {
  readonly icon: IconSvgObject
  readonly size?: number | string
  readonly strokeWidth?: number | string
  readonly color?: string
}

function normalizeSvgAttrs(
  attrs: Readonly<Record<string, string | number>> | undefined,
  strokeWidth?: number | string,
  color?: string,
): Record<string, string | number> {
  const normalized: Record<string, string | number> = {}
  if (attrs && typeof attrs === "object") {
    for (const [rawKey, value] of Object.entries(attrs)) {
      const key = SVG_ATTR_MAP[rawKey] ?? rawKey
      normalized[key] = value
    }
  }
  if (strokeWidth !== undefined && ("stroke-width" in normalized || "stroke" in normalized)) {
    normalized["stroke-width"] = strokeWidth
  }
  if (color !== undefined && normalized["stroke"] === "currentColor") {
    normalized["stroke"] = color
  }
  return normalized
}

export function Icon(props: IconProps): UIElement | null {
  const { icon, size = 16, strokeWidth, color } = props
  if (!Array.isArray(icon)) return null
  const hasLabel = Boolean(props["aria-label"] ?? props["aria-labelledby"])
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_ICON_PROPS)

  return h(
    "svg",
    {
      xmlns: "http://www.w3.org/2000/svg",
      viewBox: "0 0 24 24",
      width: size,
      height: size,
      fill: "none",
      stroke: color ?? "currentColor",
      "data-slot": "icon",
      role: hasLabel ? "img" : undefined,
      "aria-hidden": props["aria-hidden"] ?? (hasLabel ? undefined : "true"),
      focusable: "false",
      ...domProps,
      class: mergeClass(props),
    },
    icon.map(([tag, attrs], index) => {
      const { key: rawKey, ...rest } = attrs ?? {}
      const normalized = normalizeSvgAttrs(rest, strokeWidth, color)
      return h(tag, { key: rawKey ?? index, ...normalized })
    }),
  )
}
