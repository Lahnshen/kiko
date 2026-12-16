import { prefersReducedMotion } from "~/lib/motion"
import { AreaSparkline, LineSparkline } from "../../../vendor/bklit/charts/sparkline"
import type { ChartProps } from "./chart-utils"
import { resolveChartColor } from "./colors"

export type SparklineProps = Omit<ChartProps<"Sparkline">, "values"> & {
  values: readonly number[]
  color?: string
  width?: number
  showArea?: boolean
  showEndDot?: boolean
}

export function Sparkline({
  values,
  label,
  value,
  tone,
  color,
  height = 38,
  width,
  showArea,
  showEndDot = true,
}: SparklineProps) {
  const reduced = prefersReducedMotion()
  const Chart = showArea ? AreaSparkline : LineSparkline
  const sparkline = (
    <Chart
      data={values}
      dataKey={(v) => v}
      width={width}
      height={height}
      color={resolveChartColor(color ?? tone, 0)}
      endDot={showEndDot}
      animate={!reduced}
      animationDuration={420}
      aria-label={values.join(", ")}
    />
  )
  if (!label && !value) return sparkline
  return (
    <div className="flex items-center gap-3">
      {label && <span className="text-secondary">{label}</span>}
      {value && <span className="text-base font-medium text-primary">{value}</span>}
      <div className="min-w-0 flex-1">{sparkline}</div>
    </div>
  )
}
