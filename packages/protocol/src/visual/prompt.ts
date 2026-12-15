import { KIKO_COMPONENT_SCHEMAS, KIKO_OPENUI_TOOLS, type VisualComponentName } from "./catalog"

let cachedPrompt: string | null = null

const CORE_SIGNATURES = [
  "// Layout & Structure",
  'Card(children*, title?, subtitle?, badge?, tone?, padding?)',
  'Stack(children*, direction?="vertical"|"horizontal", gap?="xs"|"sm"|"md"|"lg", align?, justify?, wrap?)',
  'Grid(children*, columns?=1..6|"auto", gap?)',
  'Split(children*, ratio?="1:1"|"1:2"|"2:1"|"1:3"|"3:1", gap?)',
  'Tabs(tabs*=[{id,label,badge?}], children*, activeTab?=$var, defaultTab?)',
  'TabPanel(tabId*, children*)',
  'Accordion(title*, children*, subtitle?, defaultOpen?)',
  'SectionHeader(title*, subtitle?, badge?) | Divider(label?)',
  'ListBlock(items*=[{title,subtitle?,meta?,badge?,tone?,url?,action?}], title?, compact?)',
  "// KPIs, Status & Data",
  'StatGrid(items*=[{label,value,prefix?,suffix?,delta?,deltaTone?="good"|"bad"|"neutral",hint?}], columns?=1..4)',
  'AnimatedMetric(label*, value*, prefix?, suffix?, delta?, deltaTone?, hint?, sparkline?)',
  'StatusBanner(status*, title*, detail?, progress?=0..100, updatedAt?)',
  'StatusCard(status*, title*, subtitle?, progress?, meta?, children?)',
  'StepPipeline(steps*=[{label,status*="pending"|"running"|"completed"|"failed"|"skipped",detail?,duration?}], orientation?)',
  'ProgressBar(value*=0..100, label?, detail?, tone?, indeterminate?) | Meter(label*, value*, max*, unit?, tone?)',
  'DataTable(columns*=[{key,label,align?,format?="text"|"number"|"currency"|"percent"|"badge"}], rows*, title?, searchable?, sortable?, pageSize?, compact?)',
  'KeyValueList(items*=[{key,value,copyable?,tone?}], columns?=1|2)',
  'Callout(title?, body*, tone?="neutral"|"accent"|"good"|"warn"|"bad"|"info")',
  'Text(text*, variant?="body"|"muted"|"caption"|"lead"|"heading"|"mono", tone?) | MarkdownText(content*) | Badge(label*, tone?)',
  "// Interactive Controls & Forms (bind to $var for instant client updates)",
  'SegmentedControl(options*=[{value,label}], value?=$var, label?)',
  'Select(options*=[{value,label,description?}], name?, label?, value?=$var, placeholder?)',
  'Slider(label?, value?=$var, min?, max?, step?, unit?) | Switch(label*, checked?=$var, description?)',
  'TextInput(name?, label?, value?=$var, placeholder?, type?) | TextArea(name?, label?, value?=$var, placeholder?, rows?)',
  'Form(name*, children*, title?, description?, submitLabel?, action?) | FormControl(label*, child*, hint?, required?)',
  'Button(label*, action?, variant?="primary"|"secondary"|"ghost"|"danger", size?) | ActionBar(children*, align?)',
  'FollowUpBlock(items*=[string|{label,prompt?}], title?)',
  "// Charts (use null to skip optional positional args; omit series colors for theme palette)",
  'LineChart(data*, xKey*, series*=[{key,label?,color?}], title?, subtitle?, height?, curved?, showGrid?, showLegend?, unit?)',
  'AreaChart(data*, xKey*, series*=[{key,label?,color?}], title?, subtitle?, height?, stacked?, showGrid?, showLegend?, unit?)',
  'BarChart(data*, xKey*, series*=[{key,label?,color?}], title?, subtitle?, height?, orientation?="vertical"|"horizontal", stacked?, showGrid?, showLegend?, unit?)',
  'ComposedChart(data*, xKey*, series*=[{key,label?,color?,type?="line"|"area"|"bar"}], title?, subtitle?, height?, showGrid?, showLegend?, unit?)',
  'PieChart(data*=[{label,value,color?}], title?, subtitle?, height?, unit?, showLegend?)',
  'DonutChart(data*=[{label,value,color?}], title?, subtitle?, centerLabel?, centerValue?, height?, unit?, showLegend?)',
  'FunnelChart(stages*=[{label,value,note?}], title?, subtitle?, unit?)',
  'Gauge(value*, min?, max?, label?, unit?, title?, thresholds?=[{value,tone}]) | Sparkline(values*, label?, value?, tone?, height?)',
].join("\n")

const EXTRA_COMPONENTS = [
  "CardHeader",
  "Carousel",
  "Timeline",
  "ProgressRing",
  "ComparisonCard",
  "EntityCard",
  "LinkCard",
  "ImageCard",
  "AvatarGroup",
  "TagList",
  "CodeSnippet",
  "DiffView",
  "DatePicker",
  "RadioGroup",
  "CheckBoxGroup",
  "Checklist",
  "ScatterChart",
  "CandlestickChart",
  "LiveLineChart",
  "RadarChart",
  "RadialChart",
  "RingChart",
  "SunburstChart",
  "HeatmapChart",
  "SankeyChart",
  "GanttChart",
].join(", ")

const COMPACT_EXAMPLE = `\`\`\`
$region = "all"
rows = [{m: "Jan", region: "US", rev: 420, orders: 18}, {m: "Feb", region: "EU", rev: 510, orders: 24}]
shown = $region == "all" ? rows : @Filter(rows, "region", "==", $region)
totalOrders = @Sum(shown.orders)
root = Card([seg, stats, chart], "Revenue", "Interactive breakdown")
seg = SegmentedControl([{value: "all", label: "All"}, {value: "US", label: "US"}, {value: "EU", label: "EU"}], $region)
stats = StatGrid([{label: "Revenue", value: @Sum(shown.rev), prefix: "$"}, {label: "Orders", value: totalOrders}], 2)
chart = BarChart(shown, "m", [{key: "rev", label: "Revenue"}], "Monthly Revenue", null, 200, "vertical", false, true, false, "$")
\`\`\``

/**
 * Compact OpenUI Lang system prompt (~1.1k tokens instead of ~9.6k).
 * Routes all visuals through `show_visual` / `update_visual` so the server
 * validates syntax, evaluates reactive expressions, and verifies chart data
 * before anything is shown to the user.
 */
export function describeVisualCatalog(): string {
  if (cachedPrompt) return cachedPrompt
  const toolNames = KIKO_OPENUI_TOOLS.map((t) => t.name).join(", ")
  cachedPrompt = [
    "## Interactive In-Chat Visuals (OpenUI Lang)",
    "Use `show_visual({ id?, title?, code, state?, dryRun? })` for dashboards, charts, KPI cards, tables, forms, and interactive breakdowns, and `update_visual({ id, patch?, code?, state? })` to update an existing card in place.",
    "- **Always use `show_visual` (never emit raw ```openui blocks in prose):** `show_visual` parses, evaluates `$state` + expressions, and verifies every chart/metric before publishing to the user. If anything fails, it returns exact errors + component signatures so you can fix and retry before the user sees anything.",
    "- Full standalone multi-page apps still belong in `artifact` (or `html_render` for bespoke custom HTML cards).",
    "",
    "### OpenUI Lang Rules (strict)",
    "- Every program defines `root = ...` (typically `Card` or `Stack`). Positional arguments only — use `null` to skip optional params.",
    "- Always wrap `children` in `[...]` (e.g. `Card([a, b], \"Title\")`, `ActionBar([btn])`). Only `FormControl(label, child)` takes a single child.",
    "- Reactive state: `$var = \"all\"` bound to controls (`SegmentedControl`, `Select`, `Tabs`, `Slider`, `Switch`, `TextInput`).",
    "- **Built-in functions (`@`-prefixed):** `@Filter(arr, \"field\", \"==\"|\"!=\"|\">\"|\"<\"|\">=\"|\"<=\"|\"contains\", val)`, `@Sort(arr, \"field\", \"asc\"|\"desc\")`, `@Count(arr)`, `@First(arr)`, `@Last(arr)`, `@Round(n, decimals?)`, `@Abs(n)`, `@Floor(n)`, `@Ceil(n)`, `@Percent(part, total)`, `@FormatBytes(b)`, `@FormatCurrency(n, cur?)`, `@Each(arr, \"x\", Expr)` (inline template only).",
    "- **CRITICAL array pluck rule:** `@Sum`, `@Avg`, `@Min`, `@Max` take a **numeric array** — use dot pluck `@Sum(rows.revenue)`, `@Avg(rows.score)`, NEVER `@Sum(rows, \"revenue\")`.",
    "- **Actions on Button:** `@ToAssistant(\"msg\")`, `@Set($var, val)`, `@Reset($var)`, `@Run(queryOrMutationRef)`, `@OpenUrl(url)`, `@OpenFile(path)`, `@Copy(text)`.",
    `- **Live workspace data:** \`ref = Query(toolName, argsObj, defaultObj, refreshSec?)\` and \`mut = Mutation(toolName, argsObj)\`. Tools: ${toolNames}.`,
    "",
    "### Core Component Signatures",
    CORE_SIGNATURES,
    "",
    `Additional components (call \`show_visual\` to auto-verify or get exact signatures on mismatch): ${EXTRA_COMPONENTS}.`,
    "",
    "### Example",
    COMPACT_EXAMPLE,
  ].join("\n")
  return cachedPrompt
}

/** Return exact positional signatures for requested component names (useful for on-demand discovery / error hints). */
export function describeVisualComponents(names: readonly VisualComponentName[]): string {
  return names
    .map((name) => {
      const shape = KIKO_COMPONENT_SCHEMAS[name].shape
      const params = Object.entries(shape).map(([k, s]) => (s.isOptional() ? `${k}?` : `${k}*`))
      return `${name}(${params.join(", ")})`
    })
    .join("\n")
}
