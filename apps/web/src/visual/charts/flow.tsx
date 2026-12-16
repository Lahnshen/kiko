import { prefersReducedMotion } from "~/lib/motion"
import { FunnelChart as BklitFunnel } from "../../../vendor/bklit/charts/funnel-chart"
import { GanttChart as BklitGantt } from "../../../vendor/bklit/charts/gantt/gantt-chart"
import { GanttBars } from "../../../vendor/bklit/charts/gantt/gantt-bars"
import { GanttGrid } from "../../../vendor/bklit/charts/gantt/gantt-grid"
import { GanttLabels } from "../../../vendor/bklit/charts/gantt/gantt-labels"
import { GanttTooltip } from "../../../vendor/bklit/charts/gantt/gantt-tooltip"
import { HeatmapChart as BklitHeatmap } from "../../../vendor/bklit/charts/heatmap/heatmap-chart"
import { HeatmapCells } from "../../../vendor/bklit/charts/heatmap/heatmap-cells"
import { HeatmapInteractionRoot } from "../../../vendor/bklit/charts/heatmap/heatmap-context"
import { HeatmapTooltip } from "../../../vendor/bklit/charts/heatmap/heatmap-tooltip"
import { HeatmapXAxis } from "../../../vendor/bklit/charts/heatmap/heatmap-x-axis"
import { HeatmapYAxis } from "../../../vendor/bklit/charts/heatmap/heatmap-y-axis"
import { SankeyChart as BklitSankey } from "../../../vendor/bklit/charts/sankey/sankey-chart"
import { SankeyLink } from "../../../vendor/bklit/charts/sankey/sankey-link"
import { SankeyNode } from "../../../vendor/bklit/charts/sankey/sankey-node"
import { SankeyTooltip } from "../../../vendor/bklit/charts/sankey/sankey-tooltip"
import { ChartEmpty, ChartFrame, formatChartValue, type ChartProps } from "./chart-utils"
import { seriesColors } from "./colors"

export function FunnelChart({ stages, title, subtitle, unit }: ChartProps<"FunnelChart">) {
  const reduced = prefersReducedMotion()
  const safeStages = stages.map((s) => ({
    ...s,
    value: Number.isFinite(s.value) ? Math.max(0, s.value) : 0,
  }))
  const hasPositiveBase = (safeStages[0]?.value ?? 0) > 0
  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      summary={safeStages.map((s) => `${s.label} ${formatChartValue(s.value, unit)}`).join(". ")}
    >
      {hasPositiveBase ? (
        <div className="overflow-x-auto">
          <BklitFunnel
            data={safeStages}
            formatValue={(v) => formatChartValue(v, unit)}
            color="var(--chart-3)"
            style={{ minWidth: safeStages.length * 96, height: 205, aspectRatio: "auto" }}
            enterTransition={{ duration: reduced ? 0 : 0.48 }}
            staggerDelay={reduced ? 0 : 0.04}
          />
        </div>
      ) : (
        <ChartEmpty />
      )}
      {safeStages
        .filter((s) => s.note)
        .map((s, i) => (
          <div key={i} className="text-footnote text-secondary">
            {s.label} · {s.note}
          </div>
        ))}
    </ChartFrame>
  )
}

export function HeatmapChart({ rows, cols, values, title, subtitle, unit }: ChartProps<"HeatmapChart">) {
  const reduced = prefersReducedMotion()
  const cells = new Map(values.map((d) => [`${d.row}/${d.col}`, d.value]))
  const data = cols.map((_, col) => ({
    bin: col,
    bins: rows.map((_, row) => ({
      bin: row,
      count: cells.get(`${row}/${col}`) ?? NaN,
      date: new Date(2020, 0, 1 + col * rows.length + row),
    })),
  }))
  const max = Math.max(1, ...values.map((d) => Math.abs(d.value)))
  const left = Math.min(120, Math.max(...rows.map((r) => r.length)) * 8 + 16)
  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      summary={values.map((v) => `${rows[v.row]}, ${cols[v.col]} ${formatChartValue(v.value, unit)}`).join(". ")}
    >
      <div className="overflow-x-auto">
        <div style={{ minWidth: left + cols.length * 48, height: rows.length * 36 + 30 }}>
          <HeatmapInteractionRoot>
            <BklitHeatmap
              data={data}
              layout="fill"
              gap={4}
              margin={{ left, right: 0, top: 26, bottom: 0 }}
              animate={!reduced}
              animationDuration={540}
              colorScale={(v) =>
                v == null || !Number.isFinite(v)
                  ? "var(--yk-bg-field)"
                  : `color-mix(in oklab, var(--chart-${v < 0 ? 2 : 3}) ${12 + (88 * Math.abs(v)) / max}%, var(--yk-bg-field))`
              }
            >
              <HeatmapCells />
              <HeatmapXAxis labels={cols} />
              <HeatmapYAxis labels={rows} tickFilter="all" />
              <HeatmapTooltip
                formatHeader={(col, row) => `${rows[row]} · ${cols[col]}`}
                formatLabel={(v) => formatChartValue(v, unit)}
              />
            </BklitHeatmap>
          </HeatmapInteractionRoot>
        </div>
      </div>
    </ChartFrame>
  )
}

export function SankeyChart({ nodes, links, title, subtitle, height = 222, unit }: ChartProps<"SankeyChart">) {
  const reduced = prefersReducedMotion()
  const indices = new Map(nodes.map((node, i) => [node.id, i]))
  // Drop unknown endpoints, self-loops, and cycle-forming edges so d3-sankey never throws.
  const reachable = new Map<number, Set<number>>()
  const canReach = (from: number, target: number): boolean => {
    const visited = new Set<number>()
    const stack = [from]
    while (stack.length > 0) {
      const cur = stack.pop()!
      if (cur === target) return true
      if (visited.has(cur)) continue
      visited.add(cur)
      for (const next of reachable.get(cur) ?? []) stack.push(next)
    }
    return false
  }
  const safeLinks: { source: number; target: number; value: number }[] = []
  for (const { source, target, value } of links) {
    const a = indices.get(source)
    const b = indices.get(target)
    if (a == null || b == null || a === b || !(value > 0) || !Number.isFinite(value)) continue
    if (canReach(b, a)) continue
    let set = reachable.get(a)
    if (!set) {
      set = new Set<number>()
      reachable.set(a, set)
    }
    set.add(b)
    safeLinks.push({ source: a, target: b, value })
  }
  const data = {
    nodes: nodes.map((node) => ({
      name: node.label,
      category: links.some((l) => l.target === node.id) ? ("landing" as const) : ("source" as const),
    })),
    links: safeLinks,
  }
  if (!data.links.length) return <ChartEmpty />
  const colors = seriesColors(nodes)
  const color = (_: unknown, i: number) => colors[i]!
  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      summary={data.links
        .map((l) => `${nodes[l.source]!.label} → ${nodes[l.target]!.label} ${formatChartValue(l.value, unit)}`)
        .join(". ")}
    >
      <div style={{ height }}>
        <BklitSankey
          data={data}
          aspectRatio="auto"
          className="h-full"
          nodeWidth={12}
          nodePadding={16}
          animationDuration={reduced ? 0 : 580}
          margin={{ top: 20, bottom: 20, left: 76, right: 76 }}
        >
          <SankeyLink getNodeColor={color} useGradient />
          <SankeyNode showValueLabels={!unit} getNodeColor={color} lineCap={4} />
          <SankeyTooltip formatValue={(value) => formatChartValue(value, unit)} />
        </BklitSankey>
      </div>
    </ChartFrame>
  )
}

export function GanttChart({ tasks, title, subtitle, unit }: ChartProps<"GanttChart">) {
  const reduced = prefersReducedMotion()
  // OpenUI schedules have arbitrary numeric units. Fit them to Bklit's
  // two-week viewport, retaining exact offsets in the labels and tooltip.
  const start = Math.min(...tasks.map((t) => t.start))
  const span = Math.max(1, Math.max(...tasks.map((t) => t.end)) - start)
  const origin = new Date(2024, 0, 1)
  const date = (n: number) => new Date(+origin + (14 * 86_400_000 * (n - start)) / span)
  const range = (t: (typeof tasks)[number]) => `${t.start}–${formatChartValue(t.end, unit)}`
  const data = tasks.map((t, i) => ({
    id: `${i}:${t.id ?? t.label}`,
    name: t.label,
    group: t.group,
    range: range(t),
    segments: [
      {
        start: date(t.start),
        end: date(t.end),
        kind: String(i),
        progress: t.progress == null ? undefined : t.progress / 100,
      },
    ],
  }))
  const colors = seriesColors(tasks.map(({ label, tone }) => ({ label, color: tone })))
  const config = Object.fromEntries(colors.map((color, i) => [i, { color }]))
  return (
    <ChartFrame
      title={title}
      subtitle={subtitle}
      summary={tasks.map((t) => `${t.label} ${range(t)} ${t.progress ?? ""}`).join(". ")}
    >
      <BklitGantt
        data={data}
        config={config}
        today={origin}
        scale="week"
        pannable={false}
        animate={!reduced}
        rowHeight={50}
        barHeight={16}
      >
        <GanttLabels<(typeof data)[number]> width={112}>
          {({ datum }) => (
            <div className="min-w-0">
              <div className="truncate text-footnote">{datum.name}</div>
              <div className="text-caption text-secondary">{datum.range}</div>
            </div>
          )}
        </GanttLabels>
        <GanttGrid />
        <GanttBars
          startLabel={false}
          formatOffset={(day) => formatChartValue(start + (day / 14) * span, unit)}
          showProgress
          radius={8}
          track={false}
        />
        <GanttTooltip<(typeof data)[number]>
          showDatePill={false}
          content={({ row }) => (
            <div className="p-3 text-footnote">
              {row.name} · {row.datum.range}{" "}
              {row.segments[0]?.progress != null && ` · ${formatChartValue(row.segments[0].progress * 100, "%")}`}
            </div>
          )}
        />
      </BklitGantt>
    </ChartFrame>
  )
}
