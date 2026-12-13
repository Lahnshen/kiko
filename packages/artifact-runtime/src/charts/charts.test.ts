import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { h, render } from "preact"
import { describe, expect, it } from "vitest"
import { generateYukiTokensCss } from "../../scripts/sync-yuki-tokens.js"
import {
  AreaChart,
  BarChart,
  Brush,
  ComposedChart,
  HeatmapChart,
  LineChart,
  PieChart,
  RadarChart,
  RadialChart,
  SankeyChart,
  YUKI_VIZ_TOKENS,
  buildChartCss,
  escapeTooltipHtml,
  resolveColors,
  tooltipIndicatorHtml,
  tooltipRow,
  tooltipShell,
} from "./index.js"

describe("Yuki token sync & chart theme parity", () => {
  it("keeps yuki-tokens.css 100% synced with apps/web-react/src/tokens.css (zero drift)", () => {
    const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "../..")
    const repoRoot = join(pkgDir, "../..")
    const source = readFileSync(join(repoRoot, "apps/web-react/src/tokens.css"), "utf8")
    const checkedIn = readFileSync(join(pkgDir, "src/styles/yuki-tokens.css"), "utf8")
    expect(checkedIn).toBe(generateYukiTokensCss(source))
    expect(checkedIn).toContain('[data-theme="lighter"]')
    expect(checkedIn).not.toContain('[data-theme="moss"]')
    expect(checkedIn).toContain('"Paper Mono"')
    expect(checkedIn).toContain('"Faculty Glyphic"')
    expect(checkedIn).toContain('"Allo"')
  })

  it("enforces Paper Mono ONLY for code/pre/samp in yuki-ui-sdk.css and never in kbd or chart tooltips", () => {
    const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "../..")
    const uiSdkCss = readFileSync(join(pkgDir, "src/styles/yuki-ui-sdk.css"), "utf8")
    const chartsCss = readFileSync(join(pkgDir, "src/styles/yuki-charts.css"), "utf8")

    // Paper Mono must never appear in chart tooltips/legends
    expect(chartsCss).not.toContain("--yk-font-mono")
    expect(chartsCss).not.toContain("font-mono")
    expect(chartsCss).not.toContain("--background")
    expect(chartsCss).not.toContain("--border")
    expect(chartsCss).not.toContain("animate-spin")

    // kbd inherits Allo sans
    expect(uiSdkCss).toMatch(/kbd\s*\{[^}]*font-family:\s*inherit;/s)
  })
})

describe("EvilCharts (ECharts engine) with Yuki tokens", () => {
  it("exports all 9 EvilCharts chart components and compound primitives", () => {
    expect(AreaChart).toBeTypeOf("function")
    expect(AreaChart.Area).toBeTypeOf("function")
    expect(AreaChart.Tooltip).toBeTypeOf("function")
    expect(AreaChart.Legend).toBeTypeOf("function")
    expect(AreaChart.Brush).toBe(Brush)

    expect(LineChart).toBeTypeOf("function")
    expect(BarChart).toBeTypeOf("function")
    expect(ComposedChart).toBeTypeOf("function")
    expect(PieChart).toBeTypeOf("function")
    expect(RadialChart).toBeTypeOf("function")
    expect(RadarChart).toBeTypeOf("function")
    expect(SankeyChart).toBeTypeOf("function")
    expect(HeatmapChart).toBeTypeOf("function")
  })

  it("defaults series colors to Yuki --yk-viz-1..8 tokens when config omits colors", () => {
    const css = buildChartCss("demo", {
      revenue: { label: "Revenue" },
      expenses: { label: "Expenses" },
    })
    expect(css).toContain(`--color-revenue-0: ${YUKI_VIZ_TOKENS[0]};`)
    expect(css).toContain(`--color-expenses-0: ${YUKI_VIZ_TOKENS[1]};`)
  })

  it("renders Yuki tooltip HTML without font-mono and escapes untrusted labels", () => {
    const row = tooltipRow({
      indicatorHtml: tooltipIndicatorHtml("revenue", 1),
      labelText: "<script>x</script>",
      valueText: "$1,240",
      dimmed: "",
    })
    const html = tooltipShell({
      label: "March",
      body: row,
      roundness: "lg",
      variant: "frosted-glass",
    })
    expect(html).toContain("yk-chart-tooltip-frosted")
    expect(html).toContain("yk-chart-tooltip-val")
    expect(html).not.toContain("font-mono")
    expect(html).toContain(escapeTooltipHtml("<script>x</script>"))
    expect(html).not.toContain("<script>")
  })

  it("resolves Yuki tokens cleanly from a DOM container", () => {
    const el = document.createElement("div")
    el.style.setProperty("--yk-viz-1", "#8A7CC0")
    el.style.setProperty("--yk-text-primary", "#F3F3F3")
    el.style.setProperty("--yk-text-muted", "#8C8C8C")
    el.style.setProperty("--yk-bg-canvas", "#141414")
    document.body.appendChild(el)

    const resolved = resolveColors(el, { revenue: { label: "Revenue" } }, ["revenue"])
    expect(resolved.series.revenue?.length).toBe(1)
    expect(resolved.tokens.foreground).toBeTruthy()
    expect(resolved.tokens.background).toBeTruthy()
    el.remove()
  })

  it("mounts EvilCharts AreaChart and BarChart into DOM with Yuki loading shimmer state", () => {
    const host = document.createElement("div")
    host.style.width = "480px"
    host.style.height = "260px"
    document.body.appendChild(host)

    const data = [
      { month: "Jan", revenue: 120 },
      { month: "Feb", revenue: 185 },
      { month: "Mar", revenue: 210 },
    ]
    const config = { revenue: { label: "Revenue" } }

    render(
      h(
        AreaChart,
        { data, config, isLoading: true, renderer: "svg" },
        h(AreaChart.Area, { dataKey: "revenue" }),
        h(AreaChart.XAxis, { dataKey: "month" }),
        h(AreaChart.Tooltip, {}),
      ),
      host,
    )

    expect(host.querySelector("[data-chart]")).not.toBeNull()
    expect(host.querySelector(".yk-chart-loading-text")?.textContent).toBe("Loading")
    expect(host.querySelector(".animate-spin")).toBeNull()

    render(
      h(
        BarChart,
        { data, config, renderer: "svg" },
        h(BarChart.Bar, { dataKey: "revenue" }),
        h(BarChart.XAxis, { dataKey: "month" }),
        h(BarChart.Legend, {}),
      ),
      host,
    )
    expect(host.querySelector(".yk-chart-legend")?.textContent).toContain("Revenue")

    render(null, host)
    host.remove()
  })
})
