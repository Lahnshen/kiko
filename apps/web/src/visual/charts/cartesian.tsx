import { curveLinear, curveMonotoneX } from "d3-shape"
import { prefersReducedMotion } from "~/lib/motion"
import { Area } from "../../../vendor/bklit/charts/area"
import { AreaChart as BklitArea } from "../../../vendor/bklit/charts/area-chart"
import { Bar } from "../../../vendor/bklit/charts/bar"
import { BarChart as BklitBar } from "../../../vendor/bklit/charts/bar-chart"
import { BarXAxis } from "../../../vendor/bklit/charts/bar-x-axis"
import { BarYAxis } from "../../../vendor/bklit/charts/bar-y-axis"
import { Candlestick } from "../../../vendor/bklit/charts/candlestick"
import { CandlestickChart as BklitCandlestick } from "../../../vendor/bklit/charts/candlestick-chart"
import { ComposedChart as BklitComposed } from "../../../vendor/bklit/charts/composed-chart"
import { Grid } from "../../../vendor/bklit/charts/grid"
import { Line } from "../../../vendor/bklit/charts/line"
import { LineChart as BklitLine } from "../../../vendor/bklit/charts/line-chart"
import { LiveLine } from "../../../vendor/bklit/charts/live-line"
import { LiveLineChart as BklitLive } from "../../../vendor/bklit/charts/live-line-chart"
import { LiveXAxis } from "../../../vendor/bklit/charts/live-x-axis"
import { LiveYAxis } from "../../../vendor/bklit/charts/live-y-axis"
import { Scatter } from "../../../vendor/bklit/charts/scatter"
import { ScatterChart as BklitScatter } from "../../../vendor/bklit/charts/scatter-chart"
import { SeriesBar } from "../../../vendor/bklit/charts/series-bar"
import { ChartTooltip } from "../../../vendor/bklit/charts/tooltip/chart-tooltip"
import { XAxis } from "../../../vendor/bklit/charts/x-axis"
import { YAxis } from "../../../vendor/bklit/charts/y-axis"
import { ChartEmpty, ChartFrame, formatChartValue, toFiniteNumber, type ChartProps } from "./chart-utils"
import { resolveChartColor, seriesColors } from "./colors"

const ticks = { base: 3, sm: 5, md: 7 }
const margin = { top: 14, right: 24, bottom: 32, left: 52 }
const plot = { className: "h-full", aspectRatio: "auto", margin }
const day = 86_400_000

type SeriesProps = ChartProps<"LineChart" | "AreaChart" | "BarChart" | "ComposedChart">

function SeriesChart({ kind, ...props }: SeriesProps & { kind: "line" | "area" | "bar" | "composed" }) {
  const reduced = prefersReducedMotion()
  const { xKey, series, title, subtitle, height = 214, unit, showGrid = true, showLegend = series.length > 1 } = props
  if (!props.data.length || !series.length) return <ChartEmpty />
  const labels = props.data.map((row, i) => String(row[xKey] ?? i + 1))
  // Bklit uses time scales for line, area and composed charts. Map categorical
  // rows to equally spaced instants and supply the real labels to both readers.
  const data: Record<string, unknown>[] = props.data.map((row, i) => ({
    ...Object.fromEntries(series.map(({ key }, j) => [`s${j}`, toFiniteNumber(row[key])])),
    date: kind === "bar" ? labels[i] : new Date(i * day),
  }))
  const colors = seriesColors(series.map((s) => ({ label: s.key, color: s.color })))
  const items = series.map(({ key, label }, i) => ({
    label: label ?? key,
    color: colors[i]!,
    value: toFiniteNumber(props.data.at(-1)?.[key]),
  }))
  const format = (v: number) => formatChartValue(v, unit)
  const horizontal = "orientation" in props && props.orientation === "horizontal"
  const stacked = "stacked" in props && props.stacked
  const Root = { line: BklitLine, area: BklitArea, bar: BklitBar, composed: BklitComposed }[kind]
  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      legend={showLegend ? items : undefined}
      summary={data
        .map(
          (row, i) =>
            `${labels[i]} — ${items.map((s, j) => `${s.label} ${format(toFiniteNumber(row[`s${j}`]))}`).join(", ")}`,
        )
        .join(". ")}
    >
      <div style={{ height }}>
        <Root
          {...plot}
          data={data}
          xDataKey="date"
          stacked={stacked}
          animationDuration={reduced ? 0 : 580}
          orientation={horizontal ? "horizontal" : "vertical"}
          margin={horizontal ? { ...margin, left: 76 } : margin}
        >
          {showGrid && <Grid horizontal={!horizontal} vertical={horizontal} />}
          {series.map((s, i) => {
            const key = `s${i}`
            const color = items[i]!.color
            switch (kind === "composed" ? s.type : kind) {
              case "bar":
                return kind === "composed" ? (
                  <SeriesBar key={key} dataKey={key} fill={color} radius={4} />
                ) : (
                  <Bar key={key} dataKey={key} fill={color} lineCap="round" />
                )
              case "area":
                return (
                  <Area
                    key={key}
                    dataKey={key}
                    fill={color}
                    stroke={color}
                    curve={curveMonotoneX}
                    showLine
                    fillOpacity={stacked ? 0.55 : 0.28}
                  />
                )
              default:
                return (
                  <Line
                    key={key}
                    dataKey={key}
                    stroke={color}
                    fadeEdges={false}
                    showMarkers={data.length === 1}
                    curve={"curved" in props && props.curved === false ? curveLinear : curveMonotoneX}
                  />
                )
            }
          })}
          {kind === "bar" ? (
            <BarXAxis maxLabels={ticks} formatValue={format} />
          ) : (
            <XAxis labels={labels} numTicks={ticks} />
          )}
          {horizontal ? <BarYAxis /> : <YAxis numTicks={4} formatValue={format} />}
          <ChartTooltip
            dateLabels={labels}
            rows={(row) =>
              items.map(({ color, label }, i) => ({
                color,
                label,
                value: format(toFiniteNumber(row[`s${i}`])),
              }))
            }
          />
        </Root>
      </div>
    </ChartFrame>
  )
}

export function LineChart(props: ChartProps<"LineChart">) {
  return <SeriesChart {...props} kind="line" />
}

export function AreaChart(props: ChartProps<"AreaChart">) {
  return <SeriesChart {...props} kind="area" />
}

export function BarChart(props: ChartProps<"BarChart">) {
  return <SeriesChart {...props} kind="bar" />
}

export function ComposedChart(props: ChartProps<"ComposedChart">) {
  return <SeriesChart {...props} kind="composed" />
}

export function ScatterChart({ data, title, subtitle, xLabel, yLabel, height = 210 }: ChartProps<"ScatterChart">) {
  const reduced = prefersReducedMotion()
  if (!data.length) return <ChartEmpty />
  const groups = [...new Set(data.map((d) => d.group ?? yLabel ?? "Value"))]
  const colors = seriesColors(groups.map((label) => ({ label })))
  const items = groups.map((label, i) => ({ label, color: colors[i]!, value: 0 }))
  const rows = data
    .toSorted((a, b) => a.x - b.x)
    .map((point) => {
      const i = groups.indexOf(point.group ?? yLabel ?? "Value")
      return {
        ...point,
        date: new Date(point.x * 1000),
        radius: point.size == null ? 5 : Math.max(3, Math.min(18, Math.sqrt(Math.max(0, point.size)) * 1.6)),
        [`s${i}`]: point.y,
        color: items[i]!.color,
      }
    })
  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      legend={groups.length > 1 ? items : undefined}
      summary={rows.map((d) => `${d.label ?? d.group ?? ""} ${d.x}, ${d.y}`).join(". ")}
    >
      <div style={{ height }}>
        <BklitScatter
          {...plot}
          data={rows}
          formatXLabel={(d) => String(+d / 1000)}
          animationDuration={reduced ? 0 : 540}
        >
          <Grid horizontal />
          {items.map(({ color }, i) => (
            <Scatter radiusKey="radius" key={i} dataKey={`s${i}`} fill={color} />
          ))}
          <XAxis numTicks={ticks} labels={rows.map((d) => String(d.x))} />
          <YAxis numTicks={4} />
          <ChartTooltip
            dateLabels={rows.map((d) => String(d.x))}
            rows={(p) => [
              {
                label: String(p.label ?? p.group ?? yLabel ?? "Value"),
                value: String(p.y),
                color: String(p.color),
              },
            ]}
          />
        </BklitScatter>
      </div>
      {(xLabel || yLabel) && (
        <div className="text-center text-footnote text-secondary">{[xLabel, yLabel].filter(Boolean).join(" × ")}</div>
      )}
    </ChartFrame>
  )
}

export function CandlestickChart({ data, title, subtitle, height = 222, unit }: ChartProps<"CandlestickChart">) {
  const reduced = prefersReducedMotion()
  if (!data.length) return <ChartEmpty />
  const labels = data.map((d) => d.date)
  const rows = data.map((d, i) => ({ ...d, date: new Date(i * day) }))
  const volume = data.some((d) => d.volume != null)
    ? data.map((d) => ({
        date: d.date,
        volume: d.volume ?? 0,
        color: resolveChartColor(d.close >= d.open ? "good" : "bad", 0),
      }))
    : null
  const volumeHeight = volume ? Math.round(height * 0.18) + margin.bottom : 0
  const candleWidth = rows.length <= 6 ? 20 : undefined
  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      summary={data.map((d) => `${d.date} open ${d.open}, high ${d.high}, low ${d.low}, close ${d.close}`).join(". ")}
    >
      <div style={{ height: height - volumeHeight }}>
        <BklitCandlestick
          {...plot}
          margin={volume ? { ...margin, bottom: 5 } : margin}
          candleWidth={candleWidth}
          data={rows}
          animationDuration={reduced ? 0 : 550}
        >
          <Grid horizontal />
          <Candlestick />
          {!volume && <XAxis labels={labels} numTicks={ticks} />}
          <YAxis numTicks={4} formatValue={(v) => formatChartValue(v, unit)} />
          <ChartTooltip
            dateLabels={labels}
            rows={(row) =>
              ["Open", "High", "Low", "Close", "Volume"]
                .filter((key) => row[key.toLowerCase()] != null)
                .map((label) => ({
                  label,
                  value: formatChartValue(
                    toFiniteNumber(row[label.toLowerCase()]),
                    label === "Volume" ? undefined : unit,
                  ),
                  color: resolveChartColor(Number(row.close) >= Number(row.open) ? "good" : "bad", 0),
                }))
            }
          />
        </BklitCandlestick>
      </div>
      {volume && (
        <div style={{ height: volumeHeight }}>
          <BklitBar
            {...plot}
            margin={{ ...margin, top: 2 }}
            data={volume}
            xDataKey="date"
            barWidth={candleWidth}
            animationDuration={reduced ? 0 : 480}
          >
            <Bar dataKey="volume" colorKey="color" lineCap="round" />
            <BarXAxis maxLabels={ticks} />
            <ChartTooltip
              rows={(row) => [
                { label: "Volume", color: String(row.color), value: formatChartValue(toFiniteNumber(row.volume)) },
              ]}
            />
          </BklitBar>
        </div>
      )}
    </ChartFrame>
  )
}

export function LiveLineChart({ points, title, subtitle, height = 172, unit, tone }: ChartProps<"LiveLineChart">) {
  const reduced = prefersReducedMotion()
  const last = points.at(-1)
  if (!last) return <ChartEmpty />
  // A transcript is a snapshot. Anchor the supplied samples to the paused
  // Bklit window so historical readings never scroll away or gain fake data.
  const span = Math.max(1, points.length - 1)
  const data = points.map(({ value }, i) => ({ time: i, value }))
  const tick = (ms: number) => String(points[Math.max(0, Math.min(span, Math.round(ms / 1000)))]?.t ?? last.t)
  const format = (value: number) => formatChartValue(value, unit)
  const color = resolveChartColor(tone, 0)
  return (
    <ChartFrame title={title} subtitle={subtitle} summary={points.map((p) => `${p.t} ${format(p.value)}`).join(". ")}>
      <BklitLive
        data={data}
        value={last.value}
        window={span}
        paused
        style={{ height }}
        margin={{ ...margin, left: 56, right: 68 }}
      >
        <LiveLine
          dataKey="value"
          stroke={color}
          momentumColors={{ up: color, down: color, flat: color }}
          pulse={!reduced}
          formatValue={format}
          fill
        />
        <LiveXAxis numTicks={Math.min(5, Math.max(points.length, 2))} formatTime={tick} />
        <LiveYAxis formatValue={format} />
        <ChartTooltip
          dateLabels={[]}
          showDatePill={false}
          rows={(p) => [
            {
              label: p.date instanceof Date ? tick(+p.date) : (title ?? "Value"),
              color,
              value: format(toFiniteNumber(p.value)),
            },
          ]}
        />
      </BklitLive>
    </ChartFrame>
  )
}
