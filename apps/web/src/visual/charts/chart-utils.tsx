import { intFmt } from "../../../vendor/bklit/charts/chart-formatters"
import type { KIKO_COMPONENT_SCHEMAS } from "@kiko/protocol/visual"
import type { z } from "zod/v4"
import { useState, type ReactNode } from "react"
import { ChartLegendHoverProvider } from "../../../vendor/bklit/charts/chart-legend-hover"
import { Legend } from "../../../vendor/bklit/charts/legend/legend"
import { LegendItem } from "../../../vendor/bklit/charts/legend/legend-item"
import { LegendLabel } from "../../../vendor/bklit/charts/legend/legend-label"
import { LegendMarker } from "../../../vendor/bklit/charts/legend/legend-marker"
import { LegendValue } from "../../../vendor/bklit/charts/legend/legend-value"
import { type LegendItemData } from "../../../vendor/bklit/charts/legend/legend-context"

export type ChartProps<N extends keyof typeof KIKO_COMPONENT_SCHEMAS> = z.infer<(typeof KIKO_COMPONENT_SCHEMAS)[N]>

const compactFmt = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format

export function formatChartValue(value: number, unit?: string): string {
  if (!Number.isFinite(value)) return "—"
  const formatted = Math.abs(value) >= 100_000 ? compactFmt(value) : intFmt(value)
  if (!unit) return formatted
  if (unit === "$" || unit === "€" || unit === "£") return `${unit}${formatted}`
  if (unit === "%") return `${formatted}%`
  return `${formatted} ${unit}`
}

export function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

interface FrameProps {
  title?: string
  subtitle?: string
  children: ReactNode
  legend?: LegendItemData[]
  unit?: string
  side?: boolean
  hoveredIndex?: number | null
  onHoverChange?: (index: number | null) => void
  summary?: string
}

export function ChartFrame({
  title,
  subtitle,
  children,
  legend,
  side,
  unit,
  hoveredIndex,
  onHoverChange,
  summary,
}: FrameProps) {
  const [active, setActive] = useState<number | null>(null)
  const beside = side && legend?.length
  return (
    <figure
      data-visual-chart=""
      className="viz-block @container/chart flex min-w-0 flex-col gap-3 p-3.5 sm:p-4"
    >
      {title || subtitle || summary ? (
        <figcaption>
          {title ? (
            <div className="text-heading font-medium text-primary">{title}</div>
          ) : null}
          {subtitle ? <div className="mt-0.5 text-footnote text-secondary">{subtitle}</div> : null}
          {summary ? <span className="sr-only">{summary}</span> : null}
        </figcaption>
      ) : null}
      <div
        className={
          beside ? "grid min-w-0 items-center gap-3 @md/chart:grid-cols-2" : "flex min-w-0 flex-col gap-2.5"
        }
      >
        {legend?.length ? (
          <Legend
            items={legend}
            hoveredIndex={hoveredIndex === undefined ? active : hoveredIndex}
            onHoverChange={onHoverChange ?? setActive}
            className={
              side
                ? "order-last flex-row flex-wrap justify-center gap-x-3 gap-y-1.5 @md/chart:flex-col"
                : "flex-row flex-wrap gap-x-3 gap-y-1"
            }
          >
            <LegendItem className="flex min-w-0 cursor-default items-center gap-2 rounded-md px-1.5 py-0.5">
              <LegendMarker className="size-2 shrink-0" />
              <LegendLabel className="text-caption" />
              {side && (
                <LegendValue
                  className="ml-auto text-caption tabular-nums"
                  formatValue={(value) => formatChartValue(value, unit)}
                />
              )}
            </LegendItem>
          </Legend>
        ) : null}
        <div className="min-w-0">
          {legend && !onHoverChange ? (
            <ChartLegendHoverProvider hoveredIndex={active} onHoverChange={setActive}>
              {children}
            </ChartLegendHoverProvider>
          ) : (
            children
          )}
        </div>
      </div>
    </figure>
  )
}

export function ChartEmpty() {
  return <div className="py-6 text-center text-caption text-muted">No data</div>
}
