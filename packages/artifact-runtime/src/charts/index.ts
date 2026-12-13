/**
 * @tock/charts — EvilCharts (ECharts engine) themed 100% with Yuki v3 tokens.
 *
 * Exports all 9 EvilCharts ECharts components (both clean aliases like `AreaChart`
 * and EvilCharts' original `EChartsAreaChart` names) plus shared chart types and
 * helpers (`ChartConfig`, `Brush`, `LegendOverlay`, `LegendIndicator`, `tooltip*`, `dot*`).
 */

export {
  DEFAULT_ECHARTS_RENDERER,
  ECHARTS_RENDERERS,
  YUKI_VIZ_FALLBACKS,
  YUKI_VIZ_TOKENS,
  buildChartCss,
  distributeColors,
  flattenColor,
  getColorsCount,
  indicatorBackground,
  normalizeChartConfig,
  normalizeColor,
  resolveColors,
  seriesPaint,
  withAlpha,
  type AtLeastOneThemeColor,
  type ChartConfig,
  type ChartSeriesShorthand,
  type EChartsRenderer,
  type ResolvedColors,
  type ThemeKey,
} from "./echarts-chart.js"

export {
  escapeTooltipHtml,
  resolveTooltipPosition,
  tooltipBaseOption,
  tooltipIndicatorHtml,
  tooltipRow,
  tooltipShell,
  type TooltipPosition,
  type TooltipRoundness,
  type TooltipVariant,
} from "./echarts-tooltip.js"

export {
  LegendIndicator,
  LegendOverlay,
  legendFillStyle,
  legendOutlineStyle,
  type LegendVariant,
} from "./echarts-legend.js"

export {
  Brush,
  buildBrushDataZoom,
  syncBrushOverlay,
  type BrushGeometry,
  type BrushOverlayElements,
  type BrushProps,
  type BrushRange,
} from "./echarts-brush.js"

export {
  DOT_SIZES,
  dotItemStyle,
  dotStyle,
  sampleGradient,
  type DotItemStyleOption,
  type DotStyle,
  type DotVariant,
} from "./echarts-dot.js"

export { EChartsAreaChart, EChartsAreaChart as AreaChart } from "./echarts-area-chart.js"
export { EChartsLineChart, EChartsLineChart as LineChart } from "./echarts-line-chart.js"
export { EChartsBarChart, EChartsBarChart as BarChart } from "./echarts-bar-chart.js"
export { EChartsComposedChart, EChartsComposedChart as ComposedChart } from "./echarts-composed-chart.js"
export { EChartsPieChart, EChartsPieChart as PieChart } from "./echarts-pie-chart.js"
export { EChartsRadialChart, EChartsRadialChart as RadialChart } from "./echarts-radial-chart.js"
export { EChartsRadarChart, EChartsRadarChart as RadarChart } from "./echarts-radar-chart.js"
export { EChartsSankeyChart, EChartsSankeyChart as SankeyChart } from "./echarts-sankey-chart.js"
export { EChartsHeatmapChart, EChartsHeatmapChart as HeatmapChart } from "./echarts-heatmap-chart.js"
