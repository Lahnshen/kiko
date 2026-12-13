import { indicatorBackground, type ResolvedColors } from "./echarts-chart.js"
import type { TooltipComponentOption } from "echarts/components"

export type TooltipVariant = "default" | "frosted-glass"
export type TooltipRoundness = "sm" | "md" | "lg" | "xl"
export type TooltipPosition = "fixed" | "variable"

export const roundnessClass: Record<TooltipRoundness, string> = {
  sm: "yk-chart-r-sm",
  md: "yk-chart-r-md",
  lg: "yk-chart-r-lg",
  xl: "yk-chart-r-xl",
}

export const tooltipVariantClass: Record<TooltipVariant, string> = {
  default: "yk-chart-tooltip-default",
  "frosted-glass": "yk-chart-tooltip-frosted",
}

export function escapeTooltipHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

export function tooltipIndicatorHtml(key: string, colorsCount: number): string {
  const background = escapeTooltipHtml(indicatorBackground(key, colorsCount))
  return `<div class="yk-chart-tooltip-dot" style="background:${background}"></div>`
}

/**
 * One Yuki-styled tooltip row: indicator swatch + label/value pair.
 * Uses Allo with tabular numerals (NEVER monospace).
 */
export function tooltipRow({
  indicatorHtml,
  labelText,
  valueText,
  dimmed,
}: {
  indicatorHtml: string
  labelText: string
  valueText: string
  dimmed: string
}): string {
  const dimClass = dimmed.trim() ? " yk-chart-dim" : ""
  return `<div class="yk-chart-tooltip-row${dimClass}">
          ${indicatorHtml}
          <div class="yk-chart-tooltip-meta">
            <span class="yk-chart-tooltip-label">${escapeTooltipHtml(labelText)}</span>
            <span class="yk-chart-tooltip-val">${escapeTooltipHtml(valueText)}</span>
          </div>
        </div>`
}

export function tooltipShell({
  label,
  body,
  roundness,
  variant,
  dimmed,
}: {
  label?: string
  body: string
  roundness: TooltipRoundness
  variant: TooltipVariant
  dimmed?: boolean
}): string {
  const dimClass = dimmed ? " yk-chart-dim" : ""
  const heading = label !== undefined && label !== "" ? `<div class="yk-chart-tooltip-heading">${escapeTooltipHtml(label)}</div>` : ""
  return `<div class="yk-chart-tooltip ${roundnessClass[roundness]} ${tooltipVariantClass[variant]}${dimClass}">
      ${heading}
      <div class="yk-chart-tooltip-rows">${body}</div>
    </div>`
}

export function resolveTooltipPosition(
  position: TooltipPosition,
): TooltipComponentOption["position"] {
  if (position === "variable") return undefined
  return (point, _params, _dom, _rect, size) => [point[0] - size.contentSize[0] / 2, 8]
}

export function tooltipBaseOption(params: {
  present: boolean
  cursor: boolean
  tokens: ResolvedColors["tokens"]
  position: TooltipPosition
  axisPointerColor: string
  strokeWidth: number
}): TooltipComponentOption {
  const { present, cursor, position, axisPointerColor, strokeWidth } = params

  return {
    show: present,
    trigger: "axis",
    confine: true,
    displayTransition: false,
    backgroundColor: "transparent",
    borderWidth: 0,
    padding: 0,
    extraCssText: "box-shadow:none;",
    axisPointer: cursor
      ? {
          type: "line",
          lineStyle: {
            color: axisPointerColor,
            width: strokeWidth,
            type: [3, 3] as [number, number],
          },
        }
      : { type: "none" },
    position: resolveTooltipPosition(position),
  }
}
