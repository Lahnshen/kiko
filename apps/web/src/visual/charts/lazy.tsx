import { Suspense, type ComponentType } from "react"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { lazyChunk } from "~/lib/chunkReloadGuard"
import type { ChartProps } from "./chart-utils"
import type { SparklineProps } from "./sparkline"

const ChartSkeleton = ({ height = 260 }: { readonly height?: number }) => (
  <div style={{ height }} className="w-full animate-skeleton rounded-panel" aria-busy="true" />
)

function lazyWrap<P extends object>(loader: () => Promise<{ default: ComponentType<P> }>, fallbackHeight = 260) {
  const LazyComp = lazyChunk(loader)
  return function WrappedLazyChart(props: P) {
    return (
      <ErrorBoundary variant="inline" label="chart">
        <Suspense
          fallback={
            <ChartSkeleton
              height={"height" in props && typeof props.height === "number" ? props.height : fallbackHeight}
            />
          }
        >
          <LazyComp {...props} />
        </Suspense>
      </ErrorBoundary>
    )
  }
}

// Cartesian family (code-split chunk)
export const LazyLineChart = lazyWrap<ChartProps<"LineChart">>(() =>
  import("./cartesian").then((m) => ({ default: m.LineChart })),
)
export const LazyAreaChart = lazyWrap<ChartProps<"AreaChart">>(() =>
  import("./cartesian").then((m) => ({ default: m.AreaChart })),
)
export const LazyBarChart = lazyWrap<ChartProps<"BarChart">>(() =>
  import("./cartesian").then((m) => ({ default: m.BarChart })),
)
export const LazyComposedChart = lazyWrap<ChartProps<"ComposedChart">>(() =>
  import("./cartesian").then((m) => ({ default: m.ComposedChart })),
)
export const LazyScatterChart = lazyWrap<ChartProps<"ScatterChart">>(() =>
  import("./cartesian").then((m) => ({ default: m.ScatterChart })),
)
export const LazyCandlestickChart = lazyWrap<ChartProps<"CandlestickChart">>(() =>
  import("./cartesian").then((m) => ({ default: m.CandlestickChart })),
)
export const LazyLiveLineChart = lazyWrap<ChartProps<"LiveLineChart">>(() =>
  import("./cartesian").then((m) => ({ default: m.LiveLineChart })),
)

// Radial & Part-to-Whole family (code-split chunk)
export const LazyPieChart = lazyWrap<ChartProps<"PieChart">>(() =>
  import("./radial").then((m) => ({ default: m.PieChart })),
)
export const LazyDonutChart = lazyWrap<ChartProps<"DonutChart">>(() =>
  import("./radial").then((m) => ({ default: m.DonutChart })),
)
export const LazyRadarChart = lazyWrap<ChartProps<"RadarChart">>(() =>
  import("./radial").then((m) => ({ default: m.RadarChart })),
)
export const LazyRadialChart = lazyWrap<ChartProps<"RadialChart">>(() =>
  import("./radial").then((m) => ({ default: m.RadialChart })),
)
export const LazyRingChart = lazyWrap<ChartProps<"RingChart">>(() =>
  import("./radial").then((m) => ({ default: m.RingChart })),
)
export const LazyGauge = lazyWrap<ChartProps<"Gauge">>(() => import("./radial").then((m) => ({ default: m.Gauge })))
export const LazySunburstChart = lazyWrap<ChartProps<"SunburstChart">>(() =>
  import("./radial").then((m) => ({ default: m.SunburstChart })),
)

// Flow, Hierarchy & Time family (code-split chunk)
export const LazyFunnelChart = lazyWrap<ChartProps<"FunnelChart">>(() =>
  import("./flow").then((m) => ({ default: m.FunnelChart })),
)
export const LazyHeatmapChart = lazyWrap<ChartProps<"HeatmapChart">>(() =>
  import("./flow").then((m) => ({ default: m.HeatmapChart })),
)
export const LazySankeyChart = lazyWrap<ChartProps<"SankeyChart">>(() =>
  import("./flow").then((m) => ({ default: m.SankeyChart })),
)
export const LazyGanttChart = lazyWrap<ChartProps<"GanttChart">>(() =>
  import("./flow").then((m) => ({ default: m.GanttChart })),
)
export const LazySparkline = lazyWrap<SparklineProps>(
  () => import("./sparkline").then((m) => ({ default: m.Sparkline })),
  28,
)
