import { prefersReducedMotion } from "~/lib/motion"
import { useState } from "react"
import { ParentSize } from "../../../vendor/bklit/charts/chart-parent-size"
import { Gauge as BklitGauge } from "../../../vendor/bklit/charts/gauge"
import { PieCenter } from "../../../vendor/bklit/charts/pie-center"
import { PieChart as BklitPie } from "../../../vendor/bklit/charts/pie-chart"
import { PieSlice } from "../../../vendor/bklit/charts/pie-slice"
import { RadarArea } from "../../../vendor/bklit/charts/radar-area"
import { RadarAxis } from "../../../vendor/bklit/charts/radar-axis"
import { RadarChart as BklitRadar } from "../../../vendor/bklit/charts/radar-chart"
import { RadarGrid } from "../../../vendor/bklit/charts/radar-grid"
import { RadarLabels } from "../../../vendor/bklit/charts/radar-labels"
import { RadialBar } from "../../../vendor/bklit/charts/radial-bar"
import { RadialCenter } from "../../../vendor/bklit/charts/radial-center"
import { RadialChart as BklitRadial } from "../../../vendor/bklit/charts/radial-chart"
import { Ring } from "../../../vendor/bklit/charts/ring"
import { RingCenter } from "../../../vendor/bklit/charts/ring-center"
import { RingChart as BklitRing } from "../../../vendor/bklit/charts/ring-chart"
import { buildArcs } from "../../../vendor/bklit/charts/sunburst"
import { SunburstCenter } from "../../../vendor/bklit/charts/sunburst-center"
import { SunburstChart as BklitSunburst } from "../../../vendor/bklit/charts/sunburst-chart"
import { SunburstLabels } from "../../../vendor/bklit/charts/sunburst-labels"
import { SunburstSegment } from "../../../vendor/bklit/charts/sunburst-segment"
import { ChartEmpty, ChartFrame, formatChartValue, type ChartProps } from "./chart-utils"
import { resolveChartColor, seriesColors } from "./colors"

function usePolarChart() {
  const [hoveredIndex, onHoverChange] = useState<number | null>(null)
  const reduced = prefersReducedMotion()
  return {
    hover: { hoveredIndex, onHoverChange },
    motion: { enterTransition: { duration: reduced ? 0 : 0.5 }, enterStaggerScale: reduced ? 0 : 0.5 },
  }
}

function Center({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col items-center text-center">
      <span className="max-w-full truncate text-heading font-medium text-primary">{value}</span>
      <span className="max-w-full truncate text-footnote text-secondary">{label}</span>
    </div>
  )
}

function Slices({
  title,
  subtitle,
  data,
  height = 210,
  unit,
  showLegend = true,
  centerLabel,
  centerValue,
  donut,
}: ChartProps<"DonutChart"> & { donut?: boolean }) {
  const { hover, motion } = usePolarChart()
  const colors = seriesColors(data)
  const items = data.map((d, i) => ({ ...d, value: Math.max(0, d.value), color: colors[i]! }))
  const total = items.reduce((sum, item) => sum + item.value, 0)
  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      side
      legend={showLegend ? items : undefined}
      unit={unit}
      {...hover}
      summary={items.map((d) => `${d.label} (${total ? Math.round((100 * d.value) / total) : 0}%)`).join(", ")}
    >
      {total ? (
        <div className="mx-auto aspect-square w-full" style={{ maxWidth: height }}>
          <ParentSize>
            {({ width }) =>
              width > 0 && (
                <BklitPie
                  size={width}
                  data={items}
                  innerRadius={donut ? width * 0.31 : 0}
                  padAngle={items.filter((d) => d.value > 0).length > 1 ? 0.024 : 0}
                  cornerRadius={donut ? 5 : 2}
                  {...hover}
                  {...motion}
                >
                  {items.map((_, i) => (
                    <PieSlice key={i} index={i} />
                  ))}
                  {donut && (
                    <PieCenter defaultLabel={centerLabel ?? "Total"}>
                      {({ label, value, isHovered }) => (
                        <Center
                          label={label}
                          value={!isHovered && centerValue != null ? centerValue : formatChartValue(value, unit)}
                        />
                      )}
                    </PieCenter>
                  )}
                </BklitPie>
              )
            }
          </ParentSize>
        </div>
      ) : (
        <ChartEmpty />
      )}
    </ChartFrame>
  )
}

export function PieChart(props: ChartProps<"PieChart">) {
  return <Slices {...props} />
}

export function DonutChart(props: ChartProps<"DonutChart">) {
  return <Slices {...props} donut />
}

export function RadarChart({ axes, series, title, subtitle, max, height = 270 }: ChartProps<"RadarChart">) {
  const { hover, motion } = usePolarChart()
  const ceiling = max ?? (Math.max(0, ...series.flatMap((s) => s.values)) || 100)
  const metrics = axes.map((label, i) => ({ label, key: `axis${i}` }))
  const colors = seriesColors(series)
  const data = series.map(({ label, values }, i) => ({
    label,
    color: colors[i]!,
    values: Object.fromEntries(
      metrics.map(({ key }, j) => [key, Math.max(0, Math.min(100, ((values[j] ?? 0) * 100) / ceiling))]),
    ),
  }))
  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      {...hover}
      legend={data.length > 1 ? data.map((d) => ({ ...d, value: 0 })) : undefined}
      summary={series
        .map((s) => `${s.label} ${axes.map((a, i) => `${a} ${s.values[i] ?? 0}`).join(", ")}`)
        .join(". ")}
    >
      <div className="mx-auto w-full" style={{ maxWidth: height }}>
        <BklitRadar data={data} metrics={metrics} margin={44} {...hover} enterTransition={motion.enterTransition}>
          <RadarGrid showLabels={ceiling === 100} />
          <RadarAxis />
          {data.map((_, i) => (
            <RadarArea key={i} index={i} />
          ))}
          <RadarLabels offset={15} />
        </BklitRadar>
      </div>
    </ChartFrame>
  )
}

export function RadialChart({ data, title, subtitle, height = 230, unit }: ChartProps<"RadialChart">) {
  const { hover } = usePolarChart()
  const reduced = prefersReducedMotion()
  const maximum = Math.max(100, ...data.map((d) => d.value))
  const colors = seriesColors(data)
  const items = data.map((d, i) => ({ ...d, color: colors[i]! }))
  const series = items.map(({ label, color }, i) => ({ dataKey: `s${i}`, label, color }))
  const rows = items.map(({ label, value, max }, i) => ({
    label,
    [`s${i}`]: Math.max(0, Math.min(1, value / (max && max > 0 ? max : maximum))),
  }))
  return (
    <ChartFrame title={title} subtitle={subtitle} side legend={items} unit={unit} {...hover}>
      <BklitRadial
        data={rows}
        xDataKey="label"
        angleType="band"
        series={series}
        maxValue={1}
        maxWidth={height}
        animate={!reduced}
        {...hover}
      >
        <RadialBar cornerRadius={4} />
        <RadialCenter>
          {({ index }) => {
            const item = items[index ?? 0]!
            return <Center label={item.label} value={formatChartValue(item.value, unit)} />
          }}
        </RadialCenter>
      </BklitRadial>
    </ChartFrame>
  )
}

export function RingChart({ rings, title, subtitle, size = 208 }: ChartProps<"RingChart">) {
  const { hover, motion } = usePolarChart()
  const colors = seriesColors(rings)
  const data = rings.map((d, i) => ({ ...d, maxValue: d.max, color: colors[i]! }))
  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      side
      legend={data}
      {...hover}
      summary={data.map((d) => `${d.label} ${d.value} of ${d.maxValue}`).join(", ")}
    >
      <div className="mx-auto w-full" style={{ maxWidth: size }}>
        <BklitRing data={data} strokeWidth={16} {...hover} {...motion}>
          {data.map((_, i) => (
            <Ring key={i} index={i} />
          ))}
          <RingCenter>
            {({ data: ring }) => (
              <Center label={ring.label} value={formatChartValue((ring.value / ring.maxValue) * 100, "%")} />
            )}
          </RingCenter>
        </BklitRing>
      </div>
    </ChartFrame>
  )
}

export function Gauge({ value, title, label, min = 0, max = 100, unit = "%", thresholds = [] }: ChartProps<"Gauge">) {
  const reduced = prefersReducedMotion()
  const percent = (v: number) => (max > min ? Math.max(0, Math.min(100, ((v - min) * 100) / (max - min))) : 0)
  const sorted = thresholds.toSorted((a, b) => a.value - b.value)
  const zones = sorted.map((d, i) => ({
    from: percent(d.value),
    to: percent(sorted[i + 1]?.value ?? max),
    color: resolveChartColor(d.tone, i),
  }))
  const currency = ["$", "€", "£"].includes(unit)
  return (
    <ChartFrame title={title} summary={`${label ?? ""} ${formatChartValue(value, unit)} (${min}–${max})`}>
      <div className="mx-auto max-w-64">
        <BklitGauge
          value={percent(value)}
          centerValue={value}
          defaultLabel={label ?? ""}
          minWidth={0}
          activeFill={resolveChartColor(sorted.findLast((d) => d.value <= value)?.tone, 0)}
          prefix={currency ? unit : undefined}
          suffix={currency ? undefined : unit}
          zones={zones}
          totalNotches={44}
          enterTransition={{ duration: reduced ? 0 : 0.48 }}
          enterStaggerScale={reduced ? 0 : 0.5}
        />
      </div>
    </ChartFrame>
  )
}

export function SunburstChart({ title, subtitle, data, height = 270 }: ChartProps<"SunburstChart">) {
  const reduced = prefersReducedMotion()
  const { arcs } = buildArcs(data)
  return (
    <ChartFrame title={title} subtitle={subtitle} summary={data.name}>
      <BklitSunburst
        data={data}
        size={height}
        className="mx-auto"
        enterTransition={{ duration: reduced ? 0 : 0.54 }}
        enterStaggerScale={reduced ? 0 : 0.5}
      >
        {arcs.map((arc) => (
          <SunburstSegment key={arc.id} index={arc.arcIndex} />
        ))}
        <SunburstCenter />
        <SunburstLabels />
      </BklitSunburst>
    </ChartFrame>
  )
}
