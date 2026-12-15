import {
  describeVisualCatalog,
  KIKO_COMPONENT_SCHEMAS,
  mergeOpenUI,
  parseInlineVisualBlock,
  repairOpenUI,
  validateOpenUI,
} from "@kiko/protocol/visual"
import { Renderer } from "@openuidev/react-lang"
import { describe, expect, it } from "vitest"
import { createElement, Suspense } from "react"
import { renderToString } from "react-dom/server"
import { splitOpenUISegments } from "~/chat/markdown/splitOpenUISegments"
import {
  AreaChart,
  BarChart,
  CandlestickChart,
  ComposedChart,
  LineChart,
  LiveLineChart,
  ScatterChart,
} from "./charts/cartesian"
import { resolveChartColor, seriesColors } from "./charts/colors"
import { Sparkline } from "./charts/sparkline"
import { FunnelChart, GanttChart, HeatmapChart, SankeyChart } from "./charts/flow"
import {
  DonutChart,
  Gauge,
  PieChart,
  RadarChart,
  RadialChart,
  RingChart,
  SunburstChart,
} from "./charts/radial"
import { VisualAnimatedMetric, VisualProgressBar } from "./components/status"
import { VisualDataTable, VisualDiffView, VisualMarkdownText } from "./components/data"
import { VisualSlider } from "./components/controls"
import { VisualPending } from "./VisualPending"
import { kikoOpenUILibrary } from "./registry"
import { createKikoToolProvider } from "./tool-provider"
import { receiveVisualUpdate, useVisualStore } from "./visual-store"

const KIKO_COMPONENT_NAMES = Object.keys(KIKO_COMPONENT_SCHEMAS)

describe("Kiko OpenUI Generative UI System", () => {
  it("registers every protocol component in kikoOpenUILibrary", () => {
    for (const name of KIKO_COMPONENT_NAMES) {
      expect(kikoOpenUILibrary.components[name]).toBeDefined()
    }
    expect(KIKO_COMPONENT_NAMES.length).toBeGreaterThanOrEqual(60)
  })

  it("validates OpenUI Lang programs including reactive state, built-in functions, and new OpenUI components", () => {
    const program = [
      `root = Card([header, metrics, form, followups], "Q3 Revenue", "Interactive dashboard")`,
      `header = CardHeader("Overview", "Live metrics")`,
      `$filter = "all"`,
      `metrics = Grid([m1, m2], 2, "sm")`,
      `m1 = AnimatedMetric("MRR", 124500, "$", "", "+14%", "good")`,
      `m2 = AnimatedMetric("Margin", @Percent(42, 100), "", "", "+2.1%", "good")`,
      `form = Form("feedback", [fc, btn], "Feedback")`,
      `fc = FormControl("Notes", TextArea("notes", "Add context..."))`,
      `btn = Button("Submit", @ToAssistant("Submitted feedback"), "primary", "sm")`,
      `followups = FollowUpBlock(["Drill into Q3 churn", "Compare with Q2"])`,
    ].join("\n")

    const result = validateOpenUI(program)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.parsed.root).not.toBeNull()
    }
  })

  it("rejects empty or invalid OpenUI code cleanly", () => {
    const empty = validateOpenUI("   ")
    expect(empty.ok).toBe(false)

    const unknown = validateOpenUI(`root = DoesNotExist("hello")`)
    expect(unknown.ok).toBe(false)
  })

  it("generates an OpenUI Lang system prompt with catalog components, functions, and live tools", () => {
    const prompt = describeVisualCatalog()
    expect(prompt).toContain("AnimatedMetric")
    expect(prompt).toContain("AreaChart")
    expect(prompt).toContain("FormControl")
    expect(prompt).toContain("Carousel")
    expect(prompt).toContain("FollowUpBlock")
    expect(prompt).toContain("list_routines")
    expect(prompt).toContain("show_visual")
  })

  it("merges partial OpenUI Lang updates by statement name via mergeOpenUI", () => {
    const base = [
      `root = StatusCard("running", "Deploy", "v1 · Building", 30, "Step 1")`,
    ].join("\n")
    const patch = `root = StatusCard("success", "Deploy", "v1 · Live", 100, "Done")`
    const merged = mergeOpenUI(base, patch)
    expect(merged).toContain("success")
    expect(merged).toContain("100")
    expect(validateOpenUI(merged).ok).toBe(true)
  })

  it("updates visual-store granularly by id without touching sibling visuals", () => {
    useVisualStore.getState().resetAll()

    const codeA = `root = Text("Alpha")`
    const codeB = `root = Text("Beta")`

    receiveVisualUpdate({
      id: "vis-a",
      version: 1,
      openui: codeA,
      layout: [],
      data: {},
      status: "open",
      updatedAt: 1,
    })
    receiveVisualUpdate({
      id: "vis-b",
      version: 1,
      openui: codeB,
      layout: [],
      data: {},
      status: "open",
      updatedAt: 1,
    })

    const beforeB = useVisualStore.getState().visuals["vis-b"]
    useVisualStore.getState().patchVisual("vis-a", {
      patch: `root = Text("Alpha v2")`,
      state: { $count: 2 },
    })

    const afterA = useVisualStore.getState().visuals["vis-a"]
    const afterB = useVisualStore.getState().visuals["vis-b"]

    expect(afterB).toBe(beforeB)
    expect(afterA?.version).toBe(2)
    expect(afterA?.openui).toContain("Alpha v2")
    expect(afterA?.data?.$count).toBe(2)

    // Out-of-order stale version is ignored
    receiveVisualUpdate({
      id: "vis-a",
      version: 1,
      openui: codeA,
      layout: [],
      data: {},
      status: "open",
      updatedAt: 2,
    })
    expect(useVisualStore.getState().visuals["vis-a"]?.version).toBe(2)
  })

  it("splits ```openui fences and classifies inline OpenUI vs historical JSON blocks", () => {
    const md = [
      "Here is the live breakdown:",
      "",
      "```openui",
      `root = Metric("Latency", "42ms")`,
      "```",
      "",
      "Let me know if you want to drill in.",
    ].join("\n")

    const segments = splitOpenUISegments(md, false)
    expect(segments.length).toBe(3)
    expect(segments[0]?.kind).toBe("prose")
    expect(segments[1]?.kind).toBe("openui")
    expect(segments[2]?.kind).toBe("prose")

    if (segments[1]?.kind === "openui") {
      const parsed = parseInlineVisualBlock(segments[1].code, "openui")
      expect(parsed.openui).toContain("Latency")
    }

    const legacyJson = parseInlineVisualBlock(
      `{"root":"a","elements":{"a":{"type":"Text","props":{"text":"hi"}}}}`,
      "visual",
    )
    expect(legacyJson.legacySpec?.root).toBe("a")
  })

  it("exposes live Kiko RPC toolProvider functions for OpenUI Query()/Mutation()", () => {
    const provider = createKikoToolProvider()
    expect(typeof provider.list_files).toBe("function")
    expect(typeof provider.list_routines).toBe("function")
    expect(typeof provider.list_mcp_servers).toBe("function")
    expect(typeof provider.list_plugins).toBe("function")
    expect(typeof provider.list_skills).toBe("function")
    expect(typeof provider.toggle_routine).toBe("function")
    expect(typeof provider.run_routine).toBe("function")
    expect(typeof provider.list_workspace_files).toBe("function")
    expect(typeof provider.read_workspace_file).toBe("function")
    expect(typeof provider.search_workspace).toBe("function")
    expect(typeof provider.list_mcp_tools).toBe("function")
  })
})

/**
 * Schema-conformant props for EVERY component in KIKO_COMPONENT_SCHEMAS.
 * These mirror the protocol catalog shapes exactly (e.g. TagList.tags,
 * EntityCard.title, Callout.body, Timeline items[].time/tone,
 * RadarChart.series[].label + max, ScatterChart data[].size,
 * LineChart.curved, DataTable.pageSize, GanttChart tasks[].tone).
 */
const SCHEMA_PROPS: Record<string, Record<string, unknown>> = {
  Card: { title: "T", subtitle: "S", badge: "B", tone: "good", padding: "md", children: ["kid"] },
  CardHeader: { title: "T", subtitle: "S", badge: "B" },
  Stack: { direction: "vertical", gap: "md", align: "start", justify: "start", wrap: true, children: ["kid"] },
  Grid: { columns: 3, gap: "sm", children: ["kid"] },
  Tabs: {
    tabs: [
      { id: "a", label: "Alpha" },
      { id: "b", label: "Beta", badge: "2" },
    ],
    activeTab: "a",
    children: ["kid1", "kid2"],
  },
  TabPanel: { tabId: "a", children: ["kid"] },
  Accordion: { title: "T", subtitle: "S", defaultOpen: true, children: ["kid"] },
  Split: { ratio: "1:2", gap: "md", children: ["kid", "kid"] },
  Carousel: { title: "T", itemWidth: "md", children: ["kid"] },
  SectionHeader: { title: "T", subtitle: "S", badge: "B" },
  Divider: { label: "mid" },
  ListBlock: {
    title: "List",
    compact: true,
    items: [{ title: "Row", subtitle: "sub", meta: "m", badge: "on", tone: "good", url: "https://example.com" }],
  },
  StatusBanner: { status: "queued", title: "Deploy", detail: "building", progress: 40, updatedAt: "2026-01-01" },
  StatusCard: { status: "paused", title: "Deploy", subtitle: "v1", progress: 30, meta: "Step 1 of 3", children: ["kid"] },
  StepPipeline: {
    orientation: "vertical",
    steps: [
      { id: "1", label: "Build", status: "completed", detail: "ok", duration: "1s" },
      { id: "2", label: "Test", status: "running", detail: "running tests" },
    ],
  },
  Timeline: {
    items: [
      { time: "09:00", title: "Start", detail: "d", tone: "good" },
      { time: "09:05", title: "Ship", tone: "bad" },
    ],
  },
  AnimatedMetric: {
    label: "MRR",
    value: 124500,
    prefix: "$",
    delta: "+14%",
    deltaTone: "good",
    hint: "per month",
    sparkline: [1, 2, 3],
  },
  StatGrid: {
    columns: 2,
    items: [
      { label: "A", value: 10, deltaTone: "bad", hint: "h" },
      { label: "B", value: "20" },
    ],
  },
  ProgressBar: { value: 60, label: "Build", detail: "d", tone: "warn", indeterminate: false },
  ProgressRing: { value: 70, label: "Done", size: "lg", tone: "good" },
  Meter: { label: "Quota", value: 50, max: 100, unit: "GB", tone: "accent" },
  DataTable: {
    title: "T",
    columns: [
      { key: "name", label: "Name" },
      { key: "rev", label: "Revenue", format: "currency", align: "right" },
    ],
    rows: [
      { name: "A", rev: 100 },
      { name: "B", rev: -50 },
    ],
    searchable: true,
    sortable: true,
    pageSize: 10,
    compact: true,
  },
  ComparisonCard: {
    title: "Compare",
    columns: ["Plan A", "Plan B", "Plan C"],
    rows: [
      { label: "Price", values: ["$10", "$20", "$30"], highlight: 1 },
      { label: "Seats", values: [1, 5, 10] },
    ],
  },
  KeyValueList: {
    items: [
      { key: "Region", value: "EU", copyable: true, tone: "good" },
      { key: "Replicas", value: 3 },
    ],
    columns: "2",
  },
  Callout: { title: "Note", body: "Body text", tone: "warn" },
  EntityCard: {
    title: "Ada Lovelace",
    subtitle: "Engineer",
    description: "desc",
    badge: "Active",
    tone: "good",
    meta: [{ label: "Team", value: "Core" }],
  },
  LinkCard: { title: "Docs", url: "https://example.com/docs", subtitle: "Read more", domain: "example.com" },
  ImageCard: { src: "https://example.com/x.png", alt: "chart", caption: "cap", aspect: "16:9" },
  AvatarGroup: { items: [{ name: "Ada L", role: "Eng", color: "red" }, { name: "Bo" }], max: 5 },
  TagList: { tags: ["alpha", { label: "beta", tone: "good" }] },
  Badge: { label: "Live", tone: "bad" },
  CodeSnippet: { code: "const x = 1", language: "ts", title: "main.ts" },
  DiffView: { title: "Diff", before: "a\nb", after: "a\nc", beforeLabel: "v1", afterLabel: "v2" },
  Text: { text: "Hello", variant: "lead", tone: "good" },
  MarkdownText: { content: "**bold** and `code`\n\n- one\n- two" },
  Form: { name: "feedback", title: "Feedback", description: "d", submitLabel: "Send", children: ["kid"] },
  FormControl: { label: "Notes", hint: "h", required: true, child: "field" },
  TextInput: { name: "email", label: "Email", value: "a@b.c", placeholder: "you@example.com", type: "email", rules: "required" },
  TextArea: { name: "notes", label: "Notes", value: "hi", placeholder: "...", rows: 3, rules: "required" },
  Select: {
    options: [
      { value: "a", label: "A" },
      { value: "b", label: "B" },
    ],
    name: "choice",
    label: "Choice",
    value: "a",
  },
  DatePicker: { name: "due", label: "Due", value: "2026-01-01", min: "2026-01-01", max: "2026-12-31" },
  RadioGroup: { options: [{ value: "a", label: "A", description: "d" }], name: "r", label: "R", value: "a" },
  CheckBoxGroup: { options: [{ value: "a", label: "A" }], name: "c", label: "C", value: ["a"] },
  SegmentedControl: {
    options: [
      { value: "day", label: "Day" },
      { value: "week", label: "Week" },
    ],
    value: "day",
    label: "Range",
  },
  Slider: { label: "Budget", value: 50, min: 0, max: 100, step: 5, unit: "%" },
  Switch: { label: "Enabled", checked: true, description: "desc" },
  Checklist: { items: [{ id: "1", label: "One", checked: true, note: "n" }], title: "Todo", value: ["1"] },
  Button: { label: "Go", variant: "primary", size: "sm", disabled: false },
  ActionBar: { align: "between", children: ["kid"] },
  FollowUpBlock: { items: ["Drill in", { label: "Compare", prompt: "Compare please" }], title: "Next" },
  LineChart: {
    data: [
      { m: "Jan", rev: 10 },
      { m: "Feb", rev: -5 },
    ],
    xKey: "m",
    series: [{ key: "rev", label: "Revenue", type: "line" }],
    title: "T",
    subtitle: "S",
    height: 200,
    curved: false,
    showGrid: true,
    showLegend: true,
    unit: "$",
  },
  AreaChart: {
    data: [
      { m: "Jan", rev: 10 },
      { m: "Feb", rev: 20 },
    ],
    xKey: "m",
    series: [{ key: "rev", label: "Revenue", type: "area" }],
    title: "T",
    height: 200,
    stacked: true,
    unit: "$",
  },
  BarChart: {
    data: [
      { m: "Jan", rev: 10 },
      { m: "Feb", rev: -4 },
    ],
    xKey: "m",
    series: [{ key: "rev", label: "Revenue", type: "bar" }],
    title: "T",
    height: 200,
    orientation: "horizontal",
    stacked: false,
    unit: "$",
  },
  ComposedChart: {
    data: [
      { m: "Jan", rev: 10, cost: 5 },
      { m: "Feb", rev: 20, cost: 8 },
    ],
    xKey: "m",
    series: [
      { key: "rev", type: "bar" },
      { key: "cost", type: "line" },
    ],
    title: "T",
    height: 210,
    unit: "$",
  },
  ScatterChart: {
    data: [
      { x: 1, y: 2, size: 10, label: "A", group: "G1" },
      { x: 3, y: -1, size: 20, label: "B", group: "G2" },
    ],
    title: "T",
    xLabel: "X",
    yLabel: "Y",
    height: 220,
  },
  CandlestickChart: {
    data: [{ date: "2026-01-01", open: 10, high: 15, low: 8, close: 12, volume: 100 }],
    title: "T",
    height: 220,
    unit: "$",
  },
  LiveLineChart: {
    points: [
      { t: 1, value: 10 },
      { t: 2, value: -3 },
    ],
    title: "Live",
    subtitle: "s",
    height: 180,
    tone: "good",
    unit: "ms",
  },
  PieChart: {
    data: [
      { label: "A", value: 10 },
      { label: "B", value: -5, color: "#ff0000" },
    ],
    title: "Share",
    height: 220,
    showLegend: true,
    unit: "%",
  },
  DonutChart: {
    data: [{ label: "A", value: 10 }],
    centerLabel: "Total",
    centerValue: "10",
    title: "Donut",
    height: 220,
  },
  RadarChart: {
    axes: ["Speed", "Quality", "Cost"],
    series: [{ label: "Alpha", values: [80, 70, 90], color: "#0000ff" }],
    max: 100,
    title: "Radar",
    height: 240,
  },
  RadialChart: {
    data: [{ label: "CPU", value: 70, max: 100, color: "#ff0000" }],
    title: "Radial",
    height: 220,
    unit: "%",
  },
  RingChart: {
    rings: [{ label: "Steps", value: 8000, max: 10000, color: "#00ff00" }],
    title: "Activity",
    size: 200,
  },
  Gauge: {
    value: 72,
    min: 0,
    max: 100,
    label: "Health",
    unit: "%",
    title: "Gauge",
    thresholds: [
      { value: 50, tone: "warn" },
      { value: 80, tone: "good" },
    ],
  },
  SunburstChart: {
    data: { name: "Root", children: [{ name: "A", value: 10 }, { name: "B", children: [{ name: "B1", value: 5 }] }] },
    title: "Sun",
    height: 260,
  },
  FunnelChart: {
    stages: [
      { label: "Visit", value: 1000, note: "start" },
      { label: "Signup", value: 400 },
    ],
    title: "Funnel",
    unit: "",
  },
  HeatmapChart: {
    rows: ["Mon", "Tue"],
    cols: ["AM", "PM"],
    values: [
      { row: 0, col: 0, value: 5 },
      { row: 1, col: 1, value: -2 },
    ],
    title: "Heat",
    unit: "",
  },
  SankeyChart: {
    nodes: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
    links: [{ source: "a", target: "b", value: 10 }],
    title: "Flow",
    height: 240,
  },
  GanttChart: {
    tasks: [
      { id: "1", label: "Design", start: 0, end: 5, progress: 100, tone: "good", group: "G" },
      { label: "Build", start: 5, end: 9, progress: 40, tone: "accent" },
    ],
    title: "Plan",
    unit: "days",
  },
  Sparkline: { values: [1, 5, -2, 8], label: "Trend", value: "8", tone: "good", height: 40 },
}

describe("SSR rendering of every registered OpenUI component", () => {
  it("covers every protocol component with schema-conformant props", () => {
    for (const name of KIKO_COMPONENT_NAMES) {
      expect(SCHEMA_PROPS[name], `missing schema props for ${name}`).toBeDefined()
      expect(kikoOpenUILibrary.components[name], `missing library component ${name}`).toBeDefined()
    }
  })

  it("SSR-renders every registered component with schema-conformant props without throwing", () => {
    for (const name of KIKO_COMPONENT_NAMES) {
      const entry = kikoOpenUILibrary.components[name]
      const Comp = entry?.component as
        | ((props: {
            props: Record<string, unknown>
            renderNode: (value: unknown) => unknown
          }) => unknown)
        | undefined
      expect(Comp, `component ${name} has no renderer`).toBeDefined()
      if (!Comp) continue
      const element = createElement(
        Renderer,
        { response: `root = Text("hi")`, library: kikoOpenUILibrary },
        createElement(
          Suspense,
          { fallback: createElement("div", null, "loading") },
          createElement(Comp as never, {
            props: SCHEMA_PROPS[name],
            renderNode: () => createElement("span", null, "kid"),
          }),
        ),
      )
      let html = ""
      try {
        html = renderToString(element)
      } catch (err) {
        throw new Error(
          `${name} crashed during SSR: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      expect(typeof html, `${name} SSR output`).toBe("string")
    }
  })

  it("renders the underlying chart components directly (lazy chunks resolved) without throwing", () => {
    const chartElements: Array<readonly [string, ReturnType<typeof createElement>]> = [
      ["LineChart", createElement(LineChart, { data: SCHEMA_PROPS.LineChart!.data as never, xKey: "m", series: SCHEMA_PROPS.LineChart!.series as never, curved: false, height: 200 })],
      ["AreaChart", createElement(AreaChart, { data: SCHEMA_PROPS.AreaChart!.data as never, xKey: "m", series: SCHEMA_PROPS.AreaChart!.series as never, stacked: true, height: 200 })],
      ["BarChart", createElement(BarChart, { data: SCHEMA_PROPS.BarChart!.data as never, xKey: "m", series: SCHEMA_PROPS.BarChart!.series as never, orientation: "horizontal", height: 200 })],
      ["ComposedChart", createElement(ComposedChart, { data: SCHEMA_PROPS.ComposedChart!.data as never, xKey: "m", series: SCHEMA_PROPS.ComposedChart!.series as never, height: 210 })],
      ["ScatterChart", createElement(ScatterChart, { data: SCHEMA_PROPS.ScatterChart!.data as never, height: 220 })],
      ["CandlestickChart", createElement(CandlestickChart, { data: SCHEMA_PROPS.CandlestickChart!.data as never, height: 220 })],
      ["LiveLineChart", createElement(LiveLineChart, { points: SCHEMA_PROPS.LiveLineChart!.points as never, height: 180 })],
      ["PieChart", createElement(PieChart, { data: SCHEMA_PROPS.PieChart!.data as never, height: 220 })],
      ["DonutChart", createElement(DonutChart, { data: SCHEMA_PROPS.DonutChart!.data as never, height: 220 })],
      ["RadarChart", createElement(RadarChart, { axes: SCHEMA_PROPS.RadarChart!.axes as never, series: SCHEMA_PROPS.RadarChart!.series as never, max: 100, height: 240 })],
      ["RadialChart", createElement(RadialChart, { data: SCHEMA_PROPS.RadialChart!.data as never, height: 220 })],
      ["RingChart", createElement(RingChart, { rings: SCHEMA_PROPS.RingChart!.rings as never, size: 200 })],
      ["Gauge", createElement(Gauge, { value: 72, thresholds: [{ value: 50, tone: "warn" }] })],
      ["SunburstChart", createElement(SunburstChart, { data: SCHEMA_PROPS.SunburstChart!.data as never, height: 260 })],
      ["FunnelChart", createElement(FunnelChart, { stages: SCHEMA_PROPS.FunnelChart!.stages as never })],
      ["HeatmapChart", createElement(HeatmapChart, { rows: SCHEMA_PROPS.HeatmapChart!.rows as never, cols: SCHEMA_PROPS.HeatmapChart!.cols as never, values: SCHEMA_PROPS.HeatmapChart!.values as never })],
      ["SankeyChart", createElement(SankeyChart, { nodes: SCHEMA_PROPS.SankeyChart!.nodes as never, links: SCHEMA_PROPS.SankeyChart!.links as never, height: 240 })],
      ["GanttChart", createElement(GanttChart, { tasks: SCHEMA_PROPS.GanttChart!.tasks as never })],
      ["Sparkline", createElement(Sparkline, { values: [1, 5, -2, 8], height: 40 })],
    ]
    for (const [name, element] of chartElements) {
      let html = ""
      try {
        html = renderToString(element)
      } catch (err) {
        throw new Error(
          `${name} chart crashed during SSR: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      expect(html.length, `${name} chart SSR output`).toBeGreaterThan(0)
      // Negative pie values must not surface as negative percentages.
      if (name === "PieChart") {
        expect(html).toContain("B (0%)")
        expect(html).not.toContain("B (-")
        expect(html).not.toContain("NaN")
      }
    }
  })
})

describe("OpenUI presentation", () => {
  it("keeps reported precision and formats currency before slider values", () => {
    const metric = renderToString(createElement(VisualAnimatedMetric, {
      label: "Revenue", prefix: "$", value: 2.41, suffix: "M",
    }))
    expect(metric).toContain((2.41).toLocaleString())
    const slider = renderToString(createElement(VisualSlider, { value: 1800, min: 500, max: 4500, unit: "$" }))
    expect(slider).toContain("$" + (1800).toLocaleString())
  })

  it("does not announce completion while progress is unknown", () => {
    const waiting = renderToString(createElement(VisualProgressBar, { value: 100, indeterminate: true }))
    expect(waiting).toContain('role="progressbar"')
    expect(waiting).not.toContain("aria-valuenow")
    expect(waiting).not.toContain("100%")
    const known = renderToString(createElement(VisualProgressBar, { value: 42 }))
    expect(known).toContain('aria-valuenow="42"')
  })

  it("aligns numeric headers with their data and respects the 0–100 percent scale", () => {
    const table = renderToString(createElement(VisualDataTable, {
      columns: [{ key: "share", label: "Share", format: "percent" }],
      rows: [{ share: 12 }],
    }))
    expect(table).toMatch(/<th [^>]*text-right/)
    expect(table).toMatch(/<td [^>]*text-right/)
    expect(table).toContain("12%")
  })

  it("marks only changed words and keeps markdown links within the URL allowlist", () => {
    const diff = renderToString(createElement(VisualDiffView, { before: "Plan costs $12 monthly", after: "Plan costs $10 monthly" }))
    expect(diff).toMatch(/Plan costs <del [^>]+>\$12<\/del> <ins [^>]+>\$10<\/ins> monthly/)
    const links = renderToString(createElement(VisualMarkdownText, {
      content: "[Report](https://example.com) and [Unsafe](javascript:evil)",
    }))
    expect(links).toContain('href="https://example.com"')
    expect(links).not.toContain("javascript:")
    expect(links.match(/<a /g)).toHaveLength(1)
  })
})

describe("Bklit chart adapters", () => {
  it("keeps categorical colors stable across series order and separates collisions", () => {
    const items = ["active", "prev", "mobile", "desktop", "web", "other"].map((label) => ({ label }))
    const colors = seriesColors(items)
    expect(seriesColors(items.toReversed())).toEqual(colors.toReversed())
    expect(new Set(colors).size).toBe(items.length)
    expect(seriesColors([{ label: "ACTIVE" }])).toEqual(seriesColors([{ label: "active" }]))
    expect(new Set(seriesColors([{ label: "a" }, { label: "g" }])).size).toBe(2)
    expect(seriesColors([{ label: "a", color: "blue" }, { label: "b", color: "orange" }]))
      .toEqual(["var(--chart-1)", "var(--chart-2)"])
    expect(seriesColors([{ label: "Error" }])).toEqual(["var(--cds-chart-status-critical)"])
    expect(resolveChartColor("bad", 0)).toBe("var(--cds-chart-status-critical)")
    expect(resolveChartColor("good", 1)).toBe("var(--cds-chart-status-good)")
    expect(resolveChartColor("#ABCDEF", 2)).toBe("#ABCDEF")
  })

  it("retains category labels, values and units before browser measurement", () => {
    const html = renderToString(createElement(LineChart, {
      data: [{ day: "Fri", revenue: 471 }, { day: "Sun", revenue: 713 }],
      xKey: "day", series: [{ key: "revenue", label: "Revenue" }], unit: "$",
    }))
    expect(html).toContain("Fri — Revenue $471. Sun — Revenue $713")
    expect(html).not.toContain("Jan 5")
  })

  it("defers incomplete input and accepts null placeholders from positional OpenUI", () => {
    const Donut = kikoOpenUILibrary.components.DonutChart!.component
    const render = (props: Record<string, unknown>) => renderToString(createElement(Donut as never, { props }))
    expect(render({ data: [{ label: "Desktop" }] })).toBe("")
    expect(render({ data: [{ label: "Desktop", value: 32 }], subtitle: null, height: 180 })).not.toBe("")
  })
})

describe("Deterministic OpenUI repair & resilience", () => {
  it("repairs bare single child passed to children array slots (e.g. ActionBar(Button(...)))", () => {
    const broken = [
      `root = Stack([steps, metrics, warn, actions])`,
      `steps = StepPipeline([{label: "Cart", status: "done"}, {label: "Shipping", status: "active"}], "horizontal")`,
      `metrics = StatGrid([{label: "Subtotal", value: 129, prefix: "$"}, {label: "Total", value: 157.22, prefix: "$"}], 2)`,
      `warn = Callout("Check before paying", "Shipping and tax show up here.", "warning")`,
      `actions = ActionBar(Button("Continue to payment", @ToAssistant("Continue"), "primary"))`,
    ].join("\n")

    const repaired = repairOpenUI(broken)
    expect(repaired).toContain(`ActionBar([Button("Continue to payment"`)

    const validated = validateOpenUI(broken)
    expect(validated.ok).toBe(true)
  })

  it("repairs swapped positional args, aliased component names, excess args, and missing root", () => {
    const messy = [
      "```openui",
      `heading = Heading("Checkout Summary")`,
      `kpi = Metric("Total", 157.22, "$", "", "+4%", "up")`,
      `note = Alert("Taxes estimated at checkout")`,
      `kv = KeyValueList([{key: "Region", value: "US"}], 2)`,
      `row = Row([kpi, kv], "sm")`,
      `card = Card("Order Review", [heading, row, note, missingNode], "Subtitle", "Live", "success", "md", "extra-ignored")`,
      "```",
    ].join("\n")

    const repaired = repairOpenUI(messy)
    expect(repaired).toContain("SectionHeader(")
    expect(repaired).toContain("AnimatedMetric(")
    expect(repaired).toContain("Callout(null,")
    expect(repaired).toContain('Stack([kpi, kv], "horizontal"')
    expect(repaired).not.toContain("missingNode")
    expect(repaired).not.toContain("extra-ignored")
    expect(repaired).toMatch(/^root = /m)

    const validated = validateOpenUI(messy)
    expect(validated.ok).toBe(true)
  })

  it("drops trailing incomplete statements cleanly while streaming", () => {
    const partial = [
      `root = Stack([m1, m2])`,
      `m1 = AnimatedMetric("MRR", 124500, "$")`,
      `m2 = AnimatedMetric("Churn", `,
    ].join("\n")
    const repaired = repairOpenUI(partial, { streaming: true })
    expect(repaired).toContain(`m1 = AnimatedMetric("MRR", 124500, "$")`)
    expect(repaired).not.toContain("Churn")
  })

  it("renders framed VisualPending with the luminous lining animation", () => {
    const html = renderToString(createElement(VisualPending, { framed: true, label: "Drawing chart…" }))
    expect(html).toContain("viz-shell")
    expect(html).toContain("viz-pending-track")
    expect(html).toContain("viz-pending-beam")
    expect(html).toContain("Drawing chart…")
  })

  it("strips line comments with apostrophes and trailing comments without breaking calls", () => {
    const withComments = [
      `root = Stack([`,
      `  title // user's title`,
      `])`,
      `title = Text(`,
      `  "Daily revenue" // trailing comment`,
      `)`,
    ].join("\n")
    const validated = validateOpenUI(withComments)
    expect(validated.ok).toBe(true)
    if (validated.ok) {
      expect(validated.code).toContain('Text("Daily revenue")')
      expect(validated.code).toContain("Stack([title])")
    }
  })

  it("preserves multiline ternary conditionals feeding reactive components", () => {
    const conditional = [
      `rows = [{status: "open", name: "Task A"}]`,
      `$status = "all"`,
      `filtered = $status == "all"`,
      `  ? rows`,
      `  : @Filter(rows, "status", "==", $status)`,
      `table = DataTable([{key: "name", label: "Name"}], filtered)`,
      `root = Stack([table])`,
    ].join("\n")
    const repaired = repairOpenUI(conditional)
    expect(repaired).toContain("? rows")
    expect(repaired).toContain(': @Filter(rows, "status", "==", $status)')
    expect(validateOpenUI(conditional).ok).toBe(true)
  })

  it("includes standalone charts in synthesized root even when the title mentions the chart identifier", () => {
    const missingRoot = [
      `data = [{day: "Mon", value: 10}]`,
      `series = [{key: "value", label: "Sales"}]`,
      `heading = Heading("Revenue")`,
      `chart = BarChart(data, "day", series, "Sales chart")`,
    ].join("\n")
    const repaired = repairOpenUI(missingRoot)
    expect(repaired).toMatch(/^root = Stack\(\[heading, chart\]\)/m)
    expect(validateOpenUI(missingRoot).ok).toBe(true)
  })

  it("rejects untitled layouts whose only children are unresolved references", () => {
    const blank = `root = Stack([missingSummary])`
    const validated = validateOpenUI(blank)
    expect(validated.ok).toBe(false)
  })

  it("auto-repairs 2-arg aggregate calls (@Sum/@Avg/@Min/@Max) to array pluck so funnels compute real values", () => {
    const program = [
      `$region = "all"`,
      `orders = [{region: "US", count: 100}, {region: "EU", count: 50}]`,
      `filtered = $region == "all" ? orders : @Filter(orders, "region", "==", $region)`,
      `totalOrders = @Sum(filtered, "count")`,
      `visitors = @Round(totalOrders * 38, 0)`,
      `views = @Round(visitors * 0.46, 0)`,
      `carts = @Round(views * 0.34, 0)`,
      `checkouts = @Round(carts * 0.62, 0)`,
      `funnelChart = FunnelChart([{label: "Visitors", value: visitors}, {label: "Product views", value: views}, {label: "Add to cart", value: carts}, {label: "Checkout", value: checkouts}], "Conversion funnel", "Illustrative stages", "count")`,
      `root = Stack([funnelChart], "vertical", "md")`,
    ].join("\n")

    const repaired = repairOpenUI(program)
    expect(repaired).toContain("@Sum(filtered.count)")

    const validated = validateOpenUI(program)
    expect(validated.ok).toBe(true)
    if (validated.ok) {
      expect(validated.summary.charts).toBe(1)
    }
  })

  it("rejects zero-base FunnelChart, mismatched BarChart series keys, and all-zero PieChart during runtime verification", () => {
    const zeroFunnel = validateOpenUI(
      `root = FunnelChart([{label: "Visitors", value: 0}, {label: "Checkout", value: 0}], "Funnel")`,
    )
    expect(zeroFunnel.ok).toBe(false)
    if (!zeroFunnel.ok) {
      expect(zeroFunnel.problems[0]?.message).toContain("FunnelChart")
    }

    const badSeriesKey = validateOpenUI(
      `root = BarChart([{m: "Jan", revenue: 100}], "m", [{key: "rev", label: "Revenue"}], "Sales")`,
    )
    expect(badSeriesKey.ok).toBe(false)
    if (!badSeriesKey.ok) {
      expect(badSeriesKey.problems[0]?.message).toContain('series key "rev"')
    }

    const zeroPie = validateOpenUI(
      `root = PieChart([{label: "A", value: 0}, {label: "B", value: 0}], "Share")`,
    )
    expect(zeroPie.ok).toBe(false)
  })

  it("allows Query-backed dashboards whose default rows start empty", () => {
    const liveProgram = [
      `routines = Query("list_routines", {}, {rows: []})`,
      `root = Card([table], "Routines")`,
      `table = DataTable([{key: "name", label: "Name"}], routines.rows)`,
    ].join("\n")
    const validated = validateOpenUI(liveProgram)
    expect(validated.ok).toBe(true)
    if (validated.ok) {
      expect(validated.summary.hasQueries).toBe(true)
    }
  })

  it("renders FunnelChart with zero values as an empty state instead of NaN%", () => {
    const html = renderToString(
      createElement(FunnelChart, {
        title: "Conversion funnel",
        stages: [
          { label: "Visitors", value: 0 },
          { label: "Checkout", value: 0 },
        ],
      }),
    )
    expect(html).toContain("No data")
    expect(html).not.toContain("NaN")
  })

  it("keeps describeVisualCatalog compact (< 8 KB) to avoid system-prompt token bloat", () => {
    const prompt = describeVisualCatalog()
    expect(prompt.length).toBeLessThan(8000)
  })

  it("simulates interactive $state transitions and catches filter option mismatches before publishing", () => {
    const brokenFilter = [
      `$region = "all"`,
      `orders = [{m: "Jan", region: "United States", rev: 100}, {m: "Feb", region: "Europe", rev: 200}]`,
      `shown = $region == "all" ? orders : @Filter(orders, "region", "==", $region)`,
      `seg = SegmentedControl([{value: "all", label: "All"}, {value: "US", label: "US"}], $region)`,
      `chart = BarChart(shown, "m", [{key: "rev", label: "Revenue"}], "Revenue")`,
      `root = Stack([seg, chart], "vertical", "md")`,
    ].join("\n")

    const res = validateOpenUI(brokenFilter)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.problems[0]?.message).toContain('When $region = "US"')
      expect(res.problems[0]?.message).toContain("0 data rows")
    }
  })

  it("catches adversarial semantic errors across charts, tables, tabs, and comparisons", () => {
    // Mismatched xKey
    expect(
      validateOpenUI(
        `root = LineChart([{day: "Mon", v: 10}], "month", [{key: "v", label: "V"}])`,
      ).ok,
    ).toBe(false)

    // Circular Sankey (would crash d3-sankey in browser)
    expect(
      validateOpenUI(
        `root = SankeyChart([{id: "a", label: "A"}, {id: "b", label: "B"}], [{source: "a", target: "b", value: 10}, {source: "b", target: "a", value: 5}])`,
      ).ok,
    ).toBe(false)

    // Heatmap out-of-bounds cell
    expect(
      validateOpenUI(
        `root = HeatmapChart(["Mon"], ["AM"], [{row: 2, col: 0, value: 5}])`,
      ).ok,
    ).toBe(false)

    // RadarChart values/axes mismatch
    expect(
      validateOpenUI(
        `root = RadarChart(["A", "B", "C"], [{label: "S", values: [10, 20]}])`,
      ).ok,
    ).toBe(false)

    // Gauge min >= max
    expect(validateOpenUI(`root = Gauge(50, 100, 100)`).ok).toBe(false)

    // GanttChart end < start
    expect(
      validateOpenUI(`root = GanttChart([{label: "T", start: 10, end: 2}])`).ok,
    ).toBe(false)

    // DataTable columns matching no row keys
    expect(
      validateOpenUI(
        `root = DataTable([{key: "revenue", label: "Revenue"}], [{rev: 100}])`,
      ).ok,
    ).toBe(false)

    // Tabs with orphan TabPanel
    expect(
      validateOpenUI(
        `root = Tabs([{id: "overview", label: "Overview"}], [TabPanel("missing", [Text("Hi")])])`,
      ).ok,
    ).toBe(false)

    // ComparisonCard row length mismatch
    expect(
      validateOpenUI(
        `root = ComparisonCard("Compare", ["A", "B"], [{label: "Price", values: ["$10"]}])`,
      ).ok,
    ).toBe(false)

    // SunburstChart with no positive values
    expect(
      validateOpenUI(
        `root = SunburstChart({name: "Root", children: [{name: "A", value: 0}]})`,
      ).ok,
    ).toBe(false)
  })

  it("auto-repairs invented function aliases (@Length, @Mean) and JS Math.* calls", () => {
    const messy = [
      `rows = [{v: 10}, {v: 20}, {v: 30}]`,
      `cnt = @Length(rows)`,
      `avg = Math.round(@Mean(rows, "v"))`,
      `root = StatGrid([{label: "Count", value: cnt}, {label: "Avg", value: avg}], 2)`,
    ].join("\n")
    const res = validateOpenUI(messy)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.code).toContain("@Count(rows)")
      expect(res.code).toContain("@Round(@Avg(rows.v))")
    }
  })

  it("accepts clickable ListBlock row actions during runtime verification", () => {
    const res = validateOpenUI(
      `root = ListBlock([{title: "Review PR", subtitle: "OpenUI fixes", action: @ToAssistant("Review this PR")}], "Tasks")`,
    )
    expect(res.ok).toBe(true)
  })

  it("allows valid empty filter buckets with a warning when another filter option matches rows", () => {
    const program = [
      `$region = "all"`,
      `orders = [{m: "Jan", region: "US", rev: 100}]`,
      `shown = $region == "all" ? orders : @Filter(orders, "region", "==", $region)`,
      `seg = SegmentedControl([{value: "all", label: "All"}, {value: "US", label: "US"}, {value: "EU", label: "EU"}], $region)`,
      `chart = BarChart(shown, "m", [{key: "rev", label: "Revenue"}], "Revenue")`,
      `root = Stack([seg, chart], "vertical", "md")`,
    ].join("\n")

    const res = validateOpenUI(program)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.warnings.some((w) => w.includes('When $region = "EU"'))).toBe(true)
    }
  })

  it("still enforces static chart semantic checks on dashboards that also include a live Query", () => {
    const mixed = [
      `routines = Query("list_routines", {}, {rows: []})`,
      `table = DataTable([{key: "name", label: "Name"}], routines.rows)`,
      `chart = BarChart([{m: "Jan", revenue: 100}], "m", [{key: "rev", label: "Revenue"}], "Sales")`,
      `root = Card([table, chart], "Mixed")`,
    ].join("\n")

    const res = validateOpenUI(mixed)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.problems[0]?.message).toContain('series key "rev"')
    }
  })
})
