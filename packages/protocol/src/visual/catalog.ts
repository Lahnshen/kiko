import {
  action,
  createLibrary,
  defineAction,
  defineComponent,
  defineFunction,
  markReactive,
  type ComponentGroup,
  type ToolSpec,
} from "@openuidev/lang-core"
import { z } from "zod/v4"

/** Marks a Zod schema as reactive so OpenUI Lang preserves $variable bindings at runtime. */
function reactiveProp<T extends z.ZodType>(schema: T): T {
  markReactive(schema)
  return schema
}

const ToneSchema = z.enum([
  "neutral",
  "accent",
  "good",
  "warn",
  "bad",
  "info",
  "success",
  "warning",
  "danger",
  "error",
])
const DeltaToneSchema = z.enum(["good", "bad", "neutral", "up", "down"])
const StatusSchema = z.enum([
  "idle",
  "running",
  "syncing",
  "waiting",
  "success",
  "warning",
  "error",
  "queued",
  "paused",
  "done",
  "ok",
  "active",
  "failed",
])
const StepStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "failed",
  "skipped",
  "done",
  "active",
  "error",
])
const GapSchema = z.enum(["xs", "sm", "md", "lg"])
const PaddingSchema = z.enum(["none", "sm", "md", "lg"])
const ChildNodeSchema = z.any()
const ChildrenSchema = z.union([z.array(ChildNodeSchema), ChildNodeSchema])
const ActionPropSchema = action()

const DataRowSchema = z.record(z.string(), z.unknown())
const ChartSeriesSchema = z.object({
  key: z.string(),
  label: z.string().optional(),
  color: z.string().optional(),
  type: z.enum(["line", "area", "bar"]).optional(),
})
const ChartDataPointSchema = z.object({
  label: z.string(),
  value: z.number(),
  color: z.string().optional(),
})
const OptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
})

/**
 * Shared Zod prop schemas for every Kiko OpenUI component.
 * Used by both @kiko/protocol (validation + prompt generation) and @kiko/web-react (React Renderer).
 */
export const KIKO_COMPONENT_SCHEMAS = {
  // ── 1. Layout & Structure ────────────────────────────────────────────────────
  Card: z.object({
    children: ChildrenSchema.optional(),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    badge: z.string().optional(),
    tone: ToneSchema.optional(),
    padding: PaddingSchema.optional(),
  }),
  CardHeader: z.object({
    title: z.string(),
    subtitle: z.string().optional(),
    badge: z.string().optional(),
  }),
  Stack: z.object({
    children: ChildrenSchema.optional(),
    direction: z.enum(["vertical", "horizontal"]).optional(),
    gap: GapSchema.optional(),
    align: z.enum(["start", "center", "end", "stretch"]).optional(),
    justify: z.enum(["start", "center", "end", "between"]).optional(),
    wrap: z.boolean().optional(),
  }),
  Grid: z.object({
    children: ChildrenSchema.optional(),
    columns: z.union([z.number().int().min(1).max(6), z.enum(["auto"])]).optional(),
    gap: GapSchema.optional(),
  }),
  Tabs: z.object({
    tabs: z.array(z.object({ id: z.string(), label: z.string(), badge: z.string().optional() })),
    children: ChildrenSchema.optional(),
    activeTab: reactiveProp(z.string().optional()),
    defaultTab: z.string().optional(),
  }),
  TabPanel: z.object({
    tabId: z.string(),
    children: ChildrenSchema.optional(),
  }),
  Accordion: z.object({
    title: z.string(),
    children: ChildrenSchema.optional(),
    subtitle: z.string().optional(),
    defaultOpen: z.boolean().optional(),
  }),
  Split: z.object({
    children: ChildrenSchema.optional(),
    ratio: z.enum(["1:1", "1:2", "2:1", "1:3", "3:1", "50/50", "40/60", "60/40", "30/70", "70/30"]).optional(),
    gap: GapSchema.optional(),
  }),
  Carousel: z.object({
    children: ChildrenSchema,
    title: z.string().optional(),
    itemWidth: z.enum(["sm", "md", "lg"]).optional(),
  }),
  SectionHeader: z.object({
    title: z.string(),
    subtitle: z.string().optional(),
    badge: z.string().optional(),
  }),
  Divider: z.object({
    label: z.string().optional(),
  }),
  ListBlock: z.object({
    items: z.array(
      z.object({
        title: z.string(),
        subtitle: z.string().optional(),
        meta: z.string().optional(),
        badge: z.string().optional(),
        tone: ToneSchema.optional(),
        url: z.string().optional(),
        action: ActionPropSchema.optional(),
      }),
    ),
    title: z.string().optional(),
    compact: z.boolean().optional(),
  }),

  // ── 2. Live Status & Motion ──────────────────────────────────────────────────
  StatusBanner: z.object({
    status: StatusSchema,
    title: z.string(),
    detail: z.string().optional(),
    progress: z.number().min(0).max(100).optional(),
    updatedAt: z.string().optional(),
  }),
  StatusCard: z.object({
    status: StatusSchema,
    title: z.string(),
    subtitle: z.string().optional(),
    progress: z.number().min(0).max(100).optional(),
    meta: z.string().optional(),
    children: ChildrenSchema.optional(),
  }),
  StepPipeline: z.object({
    steps: z.array(
      z.object({
        id: z.string().optional(),
        label: z.string(),
        detail: z.string().optional(),
        status: StepStatusSchema,
        duration: z.string().optional(),
      }),
    ),
    orientation: z.enum(["vertical", "horizontal"]).optional(),
  }),
  Timeline: z.object({
    items: z.array(
      z.object({
        time: z.string(),
        title: z.string(),
        detail: z.string().optional(),
        tone: ToneSchema.optional(),
      }),
    ),
  }),
  AnimatedMetric: z.object({
    label: z.string(),
    value: z.union([z.number(), z.string()]),
    prefix: z.string().optional(),
    suffix: z.string().optional(),
    delta: z.string().optional(),
    deltaTone: DeltaToneSchema.optional(),
    hint: z.string().optional(),
    sparkline: z.array(z.number()).optional(),
  }),
  StatGrid: z.object({
    items: z.array(
      z.object({
        label: z.string(),
        value: z.union([z.number(), z.string()]),
        prefix: z.string().optional(),
        suffix: z.string().optional(),
        delta: z.string().optional(),
        deltaTone: DeltaToneSchema.optional(),
        hint: z.string().optional(),
      }),
    ),
    columns: z.number().int().min(1).max(4).optional(),
  }),
  ProgressBar: z.object({
    value: z.number().min(0).max(100),
    label: z.string().optional(),
    detail: z.string().optional(),
    tone: ToneSchema.optional(),
    indeterminate: z.boolean().optional(),
  }),
  ProgressRing: z.object({
    value: z.number().min(0).max(100),
    label: z.string().optional(),
    size: z.enum(["sm", "md", "lg"]).optional(),
    tone: ToneSchema.optional(),
  }),
  Meter: z.object({
    label: z.string(),
    value: z.number(),
    max: z.number().positive(),
    unit: z.string().optional(),
    tone: ToneSchema.optional(),
  }),

  // ── 3. Data & Content ────────────────────────────────────────────────────────
  DataTable: z.object({
    columns: z.array(
      z.object({
        key: z.string(),
        label: z.string(),
        align: z.enum(["left", "right", "center"]).optional(),
        format: z.enum(["text", "number", "currency", "percent", "badge"]).optional(),
      }),
    ),
    rows: z.array(DataRowSchema),
    title: z.string().optional(),
    searchable: z.boolean().optional(),
    sortable: z.boolean().optional(),
    pageSize: z.number().int().min(3).max(50).optional(),
    compact: z.boolean().optional(),
  }),
  ComparisonCard: z.object({
    title: z.string().optional(),
    columns: z.array(z.string()).min(2).max(5),
    rows: z.array(
      z.object({
        label: z.string(),
        values: z.array(z.union([z.string(), z.number(), z.boolean()])),
        highlight: z.number().int().optional(),
      }),
    ),
  }),
  KeyValueList: z.object({
    items: z.array(
      z.object({
        key: z.string(),
        value: z.union([z.string(), z.number(), z.boolean()]),
        copyable: z.boolean().optional(),
        tone: ToneSchema.optional(),
      }),
    ),
    columns: z.union([z.enum(["1", "2"]), z.number().int().min(1).max(2)]).optional(),
  }),
  Callout: z.object({
    title: z.string().optional(),
    body: z.string(),
    tone: ToneSchema.optional(),
  }),
  EntityCard: z.object({
    title: z.string(),
    subtitle: z.string().optional(),
    description: z.string().optional(),
    badge: z.string().optional(),
    tone: ToneSchema.optional(),
    meta: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  }),
  LinkCard: z.object({
    title: z.string(),
    url: z.string(),
    subtitle: z.string().optional(),
    domain: z.string().optional(),
  }),
  ImageCard: z.object({
    src: z.string(),
    alt: z.string(),
    caption: z.string().optional(),
    aspect: z.enum(["auto", "16:9", "4:3", "1:1"]).optional(),
  }),
  AvatarGroup: z.object({
    items: z.array(z.object({ name: z.string(), role: z.string().optional(), color: z.string().optional() })),
    max: z.number().int().min(1).max(12).optional(),
  }),
  TagList: z.object({
    tags: z.array(z.union([z.string(), z.object({ label: z.string(), tone: ToneSchema.optional() })])),
  }),
  Badge: z.object({
    label: z.string(),
    tone: ToneSchema.optional(),
  }),
  CodeSnippet: z.object({
    code: z.string(),
    language: z.string().optional(),
    title: z.string().optional(),
  }),
  DiffView: z.object({
    before: z.string(),
    after: z.string(),
    title: z.string().optional(),
    beforeLabel: z.string().optional(),
    afterLabel: z.string().optional(),
  }),
  Text: z.object({
    text: z.string(),
    variant: z.enum(["body", "muted", "caption", "lead", "heading", "mono"]).optional(),
    tone: ToneSchema.optional(),
  }),
  MarkdownText: z.object({
    content: z.string(),
  }),

  // ── 4. Forms, Interactive Controls & Chat Flow ───────────────────────────────
  Form: z.object({
    name: z.string(),
    children: ChildrenSchema,
    title: z.string().optional(),
    description: z.string().optional(),
    submitLabel: z.string().optional(),
    action: ActionPropSchema.optional(),
  }),
  FormControl: z.object({
    label: z.string(),
    child: ChildNodeSchema,
    hint: z.string().optional(),
    required: z.boolean().optional(),
  }),
  TextInput: z.object({
    name: z.string().optional(),
    label: z.string().optional(),
    value: reactiveProp(z.string().optional()),
    placeholder: z.string().optional(),
    type: z.enum(["text", "email", "number", "url", "search"]).optional(),
    rules: z.string().optional(),
  }),
  TextArea: z.object({
    name: z.string().optional(),
    label: z.string().optional(),
    value: reactiveProp(z.string().optional()),
    placeholder: z.string().optional(),
    rows: z.number().int().min(2).max(12).optional(),
    rules: z.string().optional(),
  }),
  Select: z.object({
    options: z.array(OptionSchema),
    name: z.string().optional(),
    label: z.string().optional(),
    value: reactiveProp(z.string().optional()),
    placeholder: z.string().optional(),
  }),
  DatePicker: z.object({
    name: z.string().optional(),
    label: z.string().optional(),
    value: reactiveProp(z.string().optional()),
    min: z.string().optional(),
    max: z.string().optional(),
  }),
  RadioGroup: z.object({
    options: z.array(OptionSchema),
    name: z.string().optional(),
    label: z.string().optional(),
    value: reactiveProp(z.string().optional()),
  }),
  CheckBoxGroup: z.object({
    options: z.array(OptionSchema),
    name: z.string().optional(),
    label: z.string().optional(),
    value: reactiveProp(z.array(z.string()).optional()),
  }),
  SegmentedControl: z.object({
    options: z.array(z.object({ value: z.string(), label: z.string() })),
    value: reactiveProp(z.string().optional()),
    label: z.string().optional(),
  }),
  Slider: z.object({
    label: z.string().optional(),
    value: reactiveProp(z.number().optional()),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().optional(),
    unit: z.string().optional(),
  }),
  Switch: z.object({
    label: z.string(),
    checked: reactiveProp(z.boolean().optional()),
    description: z.string().optional(),
  }),
  Checklist: z.object({
    items: z.array(z.object({ id: z.string(), label: z.string(), checked: z.boolean().optional(), note: z.string().optional() })),
    title: z.string().optional(),
    value: reactiveProp(z.array(z.string()).optional()),
  }),
  Button: z.object({
    label: z.string(),
    action: ActionPropSchema.optional(),
    variant: z.enum(["primary", "secondary", "ghost", "danger"]).optional(),
    size: z.enum(["sm", "md"]).optional(),
    disabled: z.boolean().optional(),
  }),
  ActionBar: z.object({
    children: ChildrenSchema,
    align: z.enum(["start", "end", "between"]).optional(),
  }),
  FollowUpBlock: z.object({
    items: z.array(z.union([z.string(), z.object({ label: z.string(), prompt: z.string().optional() })])),
    title: z.string().optional(),
  }),

  // ── 5. Charts (Bklit) ──────────────────────────────────────────────────
  LineChart: z.object({
    data: z.array(DataRowSchema),
    xKey: z.string(),
    series: z.array(ChartSeriesSchema).min(1),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    height: z.number().int().min(120).max(520).optional(),
    curved: z.boolean().optional(),
    showGrid: z.boolean().optional(),
    showLegend: z.boolean().optional(),
    unit: z.string().optional(),
  }),
  AreaChart: z.object({
    data: z.array(DataRowSchema),
    xKey: z.string(),
    series: z.array(ChartSeriesSchema).min(1),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    height: z.number().int().min(120).max(520).optional(),
    stacked: z.boolean().optional(),
    showGrid: z.boolean().optional(),
    showLegend: z.boolean().optional(),
    unit: z.string().optional(),
  }),
  BarChart: z.object({
    data: z.array(DataRowSchema),
    xKey: z.string(),
    series: z.array(ChartSeriesSchema).min(1),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    height: z.number().int().min(120).max(520).optional(),
    orientation: z.enum(["vertical", "horizontal"]).optional(),
    stacked: z.boolean().optional(),
    showGrid: z.boolean().optional(),
    showLegend: z.boolean().optional(),
    unit: z.string().optional(),
  }),
  ComposedChart: z.object({
    data: z.array(DataRowSchema),
    xKey: z.string(),
    series: z.array(ChartSeriesSchema).min(1),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    height: z.number().int().min(140).max(520).optional(),
    showGrid: z.boolean().optional(),
    showLegend: z.boolean().optional(),
    unit: z.string().optional(),
  }),
  ScatterChart: z.object({
    data: z.array(
      z.object({
        x: z.number(),
        y: z.number(),
        size: z.number().optional(),
        label: z.string().optional(),
        group: z.string().optional(),
      }),
    ),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    xLabel: z.string().optional(),
    yLabel: z.string().optional(),
    height: z.number().int().min(140).max(520).optional(),
  }),
  CandlestickChart: z.object({
    data: z.array(
      z.object({
        date: z.string(),
        open: z.number(),
        high: z.number(),
        low: z.number(),
        close: z.number(),
        volume: z.number().optional(),
      }),
    ),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    height: z.number().int().min(160).max(520).optional(),
    unit: z.string().optional(),
  }),
  LiveLineChart: z.object({
    points: z.array(z.object({ t: z.union([z.number(), z.string()]), value: z.number() })),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    unit: z.string().optional(),
    height: z.number().int().min(120).max(400).optional(),
    tone: ToneSchema.optional(),
  }),
  PieChart: z.object({
    data: z.array(ChartDataPointSchema).min(1),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    height: z.number().int().min(140).max(420).optional(),
    unit: z.string().optional(),
    showLegend: z.boolean().optional(),
  }),
  DonutChart: z.object({
    data: z.array(ChartDataPointSchema).min(1),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    centerLabel: z.string().optional(),
    centerValue: z.string().optional(),
    height: z.number().int().min(140).max(420).optional(),
    unit: z.string().optional(),
    showLegend: z.boolean().optional(),
  }),
  RadarChart: z.object({
    axes: z.array(z.string()).min(3),
    series: z.array(z.object({ label: z.string(), values: z.array(z.number()), color: z.string().optional() })).min(1),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    max: z.number().positive().optional(),
    height: z.number().int().min(180).max(420).optional(),
  }),
  RadialChart: z.object({
    data: z.array(z.object({ label: z.string(), value: z.number(), max: z.number().optional(), color: z.string().optional() })).min(1),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    height: z.number().int().min(160).max(420).optional(),
    unit: z.string().optional(),
  }),
  RingChart: z.object({
    rings: z.array(z.object({ label: z.string(), value: z.number(), max: z.number().positive(), color: z.string().optional() })).min(1).max(5),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    size: z.number().int().min(120).max(320).optional(),
  }),
  Gauge: z.object({
    value: z.number(),
    min: z.number().optional(),
    max: z.number().optional(),
    label: z.string().optional(),
    unit: z.string().optional(),
    title: z.string().optional(),
    thresholds: z.array(z.object({ value: z.number(), tone: ToneSchema })).optional(),
  }),
  SunburstChart: z.object({
    data: z.object({
      name: z.string(),
      value: z.number().optional(),
      children: z.array(z.any()).optional(),
    }),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    height: z.number().int().min(200).max(440).optional(),
  }),
  FunnelChart: z.object({
    stages: z.array(z.object({ label: z.string(), value: z.number(), note: z.string().optional() })).min(2),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    unit: z.string().optional(),
  }),
  HeatmapChart: z.object({
    rows: z.array(z.string()).min(1),
    cols: z.array(z.string()).min(1),
    values: z.array(z.object({ row: z.number().int(), col: z.number().int(), value: z.number() })),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    unit: z.string().optional(),
  }),
  SankeyChart: z.object({
    nodes: z.array(z.object({ id: z.string(), label: z.string() })).min(2),
    links: z.array(z.object({ source: z.string(), target: z.string(), value: z.number().positive() })).min(1),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    height: z.number().int().min(180).max(460).optional(),
    unit: z.string().optional(),
  }),
  GanttChart: z.object({
    tasks: z.array(
      z.object({
        id: z.string().optional(),
        label: z.string(),
        start: z.number(),
        end: z.number(),
        progress: z.number().min(0).max(100).optional(),
        tone: ToneSchema.optional(),
        group: z.string().optional(),
      }),
    ).min(1),
    title: z.string().optional(),
    subtitle: z.string().optional(),
    unit: z.string().optional(),
  }),
  Sparkline: z.object({
    values: z.array(z.number()).min(2),
    label: z.string().optional(),
    value: z.string().optional(),
    tone: ToneSchema.optional(),
    height: z.number().int().min(24).max(96).optional(),
  }),
} as const

export type VisualComponentName = keyof typeof KIKO_COMPONENT_SCHEMAS
export const VISUAL_COMPONENT_NAMES = Object.keys(KIKO_COMPONENT_SCHEMAS) as VisualComponentName[]

export const KIKO_COMPONENT_DESCRIPTIONS: Record<VisualComponentName, string> = {
  Card: "Elevated Lighter surface container with optional title, subtitle, badge, and child components.",
  CardHeader: "Clean title + subtitle + optional badge header row inside a card or stack.",
  Stack: "Flex layout container (vertical or horizontal) with configurable gap, alignment, and wrapping.",
  Grid: "Responsive multi-column CSS grid (1–6 columns or auto-fit).",
  Tabs: "Interactive tabbed view; bind activeTab to a $variable to switch TabPanels client-side.",
  TabPanel: "Content panel rendered when its tabId matches the parent Tabs activeTab.",
  Accordion: "Collapsible disclosure section for secondary details or nested breakdowns.",
  Split: "Two-column split layout with ratio (1:1, 1:2, 2:1, 1:3, 3:1).",
  Carousel: "Horizontally scrollable card deck with prev/next arrows for comparing multiple items or cards.",
  SectionHeader: "Section heading with optional subtitle and badge.",
  Divider: "Subtle hairline horizontal rule with optional centered label.",
  ListBlock: "Structured list of rows with title, subtitle, meta, badge, and optional link or click action.",
  StatusBanner: "Compact live status strip with animated pulse/progress indicator.",
  StatusCard: "Rich status container with live state badge, progress bar, and nested children.",
  StepPipeline: "Multi-step vertical or horizontal pipeline tracker showing completed/running/failed steps.",
  Timeline: "Chronological event feed with timestamps, titles, and tone markers.",
  AnimatedMetric: "KPI metric tile with animated value, prefix/suffix, delta pill, and optional sparkline.",
  StatGrid: "Responsive grid of KPI stat tiles.",
  ProgressBar: "Horizontal progress bar (0–100) with label, detail, and tone.",
  ProgressRing: "Circular progress ring indicator (0–100).",
  Meter: "Capacity/quota bar showing value out of max with unit.",
  DataTable: "Interactive sortable, searchable, paginated table with number/currency/percent/badge formatting.",
  ComparisonCard: "Side-by-side feature/option comparison matrix with optional highlighted column.",
  KeyValueList: "1- or 2-column key-value spec list with optional click-to-copy values.",
  Callout: "Tinted notice/callout block for highlights, tips, warnings, or errors.",
  EntityCard: "Compact profile/object card with title, subtitle, description, badge, and metadata pills.",
  LinkCard: "Clickable external link preview card with title, subtitle, and domain.",
  ImageCard: "Responsive image card with caption and aspect ratio.",
  AvatarGroup: "Overlapping initials/avatar stack with optional overflow count.",
  TagList: "Wrapping list of tinted tags/chips.",
  Badge: "Inline status/category pill badge.",
  CodeSnippet: "Monospace code block with language label and copy button.",
  DiffView: "Side-by-side or stacked before/after text diff viewer.",
  Text: "Styled typography text block (body, muted, caption, lead, heading, mono).",
  MarkdownText: "Inline markdown text block supporting bold, italics, links, lists, and code.",
  Form: "Scoped interactive form container with validation and submit action; sends collected formState.",
  FormControl: "Labeled form field wrapper with optional hint and required indicator.",
  TextInput: "Single-line text/email/number/search input; bind value to a $variable for live filtering.",
  TextArea: "Multi-line text input with optional validation rules.",
  Select: "Dropdown select control; bind value to a $variable.",
  DatePicker: "Native date picker input; bind value to a $variable.",
  RadioGroup: "Mutually exclusive radio options; bind value to a $variable.",
  CheckBoxGroup: "Multi-select checkbox group; bind value to a $variable array.",
  SegmentedControl: "Compact segmented pill toggle; bind value to a $variable to switch views/filters.",
  Slider: "Range slider with live value display; bind value to a $variable for what-if modeling.",
  Switch: "Boolean toggle switch; bind checked to a $variable.",
  Checklist: "Interactive checklist with toggleable items.",
  Button: "Action button triggering @ToAssistant, @Set, @Reset, @Run, @OpenUrl, @OpenFile, or @Copy.",
  ActionBar: "Horizontal action row for buttons.",
  FollowUpBlock: "Row of clickable follow-up prompt chips that send the chosen prompt back to Yuki.",
  LineChart: "Multi-series line chart with interactive crosshair tooltip.",
  AreaChart: "Multi-series area chart (regular or stacked) with gradient fill.",
  BarChart: "Vertical or horizontal bar chart (grouped or stacked).",
  ComposedChart: "Combined bar + line + area chart sharing one x-axis.",
  ScatterChart: "Scatter or bubble plot with optional size and group coloring.",
  CandlestickChart: "Financial OHLC candlestick chart with optional volume bars.",
  LiveLineChart: "Streaming time-series spark/line chart for live telemetry.",
  PieChart: "Pie chart with a legend and linked slice highlighting.",
  DonutChart: "Donut chart with center KPI label/value and legend.",
  RadarChart: "Multi-axis radar/spider chart for comparing profiles.",
  RadialChart: "Radial bar chart with optional per-category maximums.",
  RingChart: "Activity-style concentric progress rings (1–5 rings).",
  Gauge: "Semi-circular gauge dial with threshold coloring.",
  SunburstChart: "Hierarchical sunburst partition chart.",
  FunnelChart: "Conversion funnel visualization with stage drop-off percentages.",
  HeatmapChart: "2D matrix heatmap with intensity coloring.",
  SankeyChart: "Flow diagram showing weighted links between nodes.",
  GanttChart: "Horizontal schedule/roadmap bar chart with progress fills.",
  Sparkline: "Compact inline trend sparkline with optional label and latest value.",
}

export const KIKO_OPENUI_ACTIONS = [
  defineAction({
    name: "OpenFile",
    description: "Open a workspace file in Kiko's right-hand file viewer.",
    params: z.object({
      path: z.string(),
      title: z.string().optional(),
      fileId: z.string().optional(),
    }),
  }),
  defineAction({
    name: "Copy",
    description: "Copy text to the user's clipboard and show a confirmation toast.",
    params: z.object({
      text: z.string(),
      label: z.string().optional(),
    }),
  }),
] as const

export const KIKO_OPENUI_FUNCTIONS = [
  defineFunction({
    name: "Percent",
    description: "Compute percentage (0–100) rounded to 1 decimal place from part and total.",
    params: z.object({ part: z.number(), total: z.number() }),
    fn: ({ part, total }) => (total === 0 ? 0 : Math.round((part / total) * 1000) / 10),
  }),
  defineFunction({
    name: "FormatBytes",
    description: "Format a byte count into human-readable B / KB / MB / GB.",
    params: z.object({ bytes: z.number() }),
    fn: ({ bytes }) => {
      if (!Number.isFinite(bytes) || bytes < 0) return "0 B"
      const units = ["B", "KB", "MB", "GB", "TB"]
      let n = bytes
      let i = 0
      while (n >= 1024 && i < units.length - 1) {
        n /= 1024
        i++
      }
      return `${i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`
    },
  }),
  defineFunction({
    name: "FormatCurrency",
    description: "Format a number as currency (default USD).",
    params: z.object({ amount: z.number(), currency: z.string().optional() }),
    fn: ({ amount, currency }) => {
      try {
        return new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: currency || "USD",
          maximumFractionDigits: Math.abs(amount) >= 100 ? 0 : 2,
        }).format(amount)
      } catch {
        return `$${amount.toFixed(2)}`
      }
    },
  }),
] as const

export const VISUAL_ACTION_NAMES = [
  "ToAssistant",
  "OpenUrl",
  "Set",
  "Reset",
  "Run",
  "OpenFile",
  "Copy",
] as const
export type VisualActionName = (typeof VISUAL_ACTION_NAMES)[number]

export const KIKO_OPENUI_COMPONENT_GROUPS: ComponentGroup[] = [
  {
    name: "Layout & Structure",
    components: [
      "Card",
      "CardHeader",
      "Stack",
      "Grid",
      "Tabs",
      "TabPanel",
      "Accordion",
      "Split",
      "Carousel",
      "SectionHeader",
      "Divider",
      "ListBlock",
    ],
    notes: ["Use Stack or Card as root; use Carousel for horizontal card decks; bind Tabs.activeTab to a $variable."],
  },
  {
    name: "Live Status & Motion",
    components: [
      "StatusBanner",
      "StatusCard",
      "StepPipeline",
      "Timeline",
      "AnimatedMetric",
      "StatGrid",
      "ProgressBar",
      "ProgressRing",
      "Meter",
    ],
  },
  {
    name: "Data & Content",
    components: [
      "DataTable",
      "ComparisonCard",
      "KeyValueList",
      "Callout",
      "EntityCard",
      "LinkCard",
      "ImageCard",
      "AvatarGroup",
      "TagList",
      "Badge",
      "CodeSnippet",
      "DiffView",
      "Text",
      "MarkdownText",
    ],
  },
  {
    name: "Forms, Interactive Controls & Chat Flow",
    components: [
      "Form",
      "FormControl",
      "TextInput",
      "TextArea",
      "Select",
      "DatePicker",
      "RadioGroup",
      "CheckBoxGroup",
      "SegmentedControl",
      "Slider",
      "Switch",
      "Checklist",
      "Button",
      "ActionBar",
      "FollowUpBlock",
    ],
    notes: [
      "Bind interactive controls to $variables (e.g. $filter = \"all\") so charts, metrics, and tables react client-side without an LLM round-trip.",
      "Use FollowUpBlock at the bottom for clickable next-step prompts.",
    ],
  },
  {
    name: "Charts (Bklit)",
    notes: ["Leave series colors unset to use the Tock palette. Use consistent keys for the same series across charts."],
    components: [
      "LineChart",
      "AreaChart",
      "BarChart",
      "ComposedChart",
      "ScatterChart",
      "CandlestickChart",
      "LiveLineChart",
      "PieChart",
      "DonutChart",
      "RadarChart",
      "RadialChart",
      "RingChart",
      "Gauge",
      "SunburstChart",
      "FunnelChart",
      "HeatmapChart",
      "SankeyChart",
      "GanttChart",
      "Sparkline",
    ],
  },
]

/**
 * Live Kiko workspace tools exposed to OpenUI Lang Query() and Mutation() calls.
 */
export const KIKO_OPENUI_TOOLS: ToolSpec[] = [
  {
    name: "list_files",
    description: "List files in the user's Kiko workspace.",
    inputSchema: { type: "object", properties: { prefix: { type: "string" } } },
    outputSchema: {
      type: "object",
      properties: {
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              mimeType: { type: "string" },
              size: { type: "number" },
              createdAt: { type: "number" },
            },
          },
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_routines",
    description: "List scheduled routines in Kiko with enabled status and schedule.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: {
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              schedule: { type: "string" },
              enabled: { type: "boolean" },
              lastRunStatus: { type: "string" },
              nextRunAt: { type: "number" },
            },
          },
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_mcp_servers",
    description: "List configured MCP connectors and their connection state.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: {
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              enabled: { type: "boolean" },
              connectionState: { type: "string" },
              toolCount: { type: "number" },
            },
          },
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_plugins",
    description: "List installed plugins and enabled status.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: {
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              slug: { type: "string" },
              name: { type: "string" },
              enabled: { type: "boolean" },
              version: { type: "string" },
            },
          },
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_skills",
    description: "List available skills in Kiko.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: {
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              description: { type: "string" },
              enabled: { type: "boolean" },
            },
          },
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "toggle_routine",
    description: "Enable or pause a routine by id (use inside Mutation + @Run on button click).",
    inputSchema: {
      type: "object",
      required: ["id", "enabled"],
      properties: { id: { type: "string" }, enabled: { type: "boolean" } },
    },
    outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
  },
  {
    name: "run_routine",
    description: "Trigger an immediate run of a routine by id (use inside Mutation + @Run on button click).",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: { id: { type: "string" } },
    },
    outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
  },
  {
    name: "list_workspace_files",
    description: "List live workspace files under an optional path prefix.",
    inputSchema: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Optional directory prefix (e.g. '/workspace/reports')." },
        limit: { type: "number", description: "Maximum files to return (default 50)." },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        rows: { type: "array", items: { type: "object" } },
        count: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "read_workspace_file",
    description:
      "Read a live workspace file by path. JSON files are returned parsed in `json` (and raw text in `content`), enabling live dashboards directly from workspace datasets.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Absolute workspace path (e.g. '/workspace/data.json')." },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        json: {},
        updatedAt: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "search_workspace",
    description: "Search across workspace file contents for a query string.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string" },
        limit: { type: "number" },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        rows: { type: "array", items: { type: "object" } },
        count: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_mcp_tools",
    description: "List available tools for a connected MCP server by serverName.",
    inputSchema: {
      type: "object",
      required: ["serverName"],
      properties: {
        serverName: { type: "string" },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        rows: { type: "array", items: { type: "object" } },
        count: { type: "number" },
      },
    },
    annotations: { readOnlyHint: true },
  },
]

function buildKikoProtocolLibrary() {
  const protocolComponents = VISUAL_COMPONENT_NAMES.map((name) =>
    defineComponent({
      name,
      props: KIKO_COMPONENT_SCHEMAS[name],
      description: KIKO_COMPONENT_DESCRIPTIONS[name],
      component: null,
    }),
  )
  return createLibrary({
    id: "kiko-openui",
    root: "Stack",
    components: protocolComponents,
    componentGroups: KIKO_OPENUI_COMPONENT_GROUPS,
    actions: [...KIKO_OPENUI_ACTIONS],
    functions: [...KIKO_OPENUI_FUNCTIONS],
  })
}

export type VisualCatalog = ReturnType<typeof buildKikoProtocolLibrary>

let cachedProtocolLibrary: VisualCatalog | null = null

/**
 * Lazily constructed framework-agnostic OpenUI library used by @kiko/protocol and @kiko/server
 * for validation & prompt generation. Lazy init avoids Cloudflare Workers global-scope RNG errors.
 */
export function getKikoProtocolLibrary(): VisualCatalog {
  if (!cachedProtocolLibrary) {
    cachedProtocolLibrary = buildKikoProtocolLibrary()
  }
  return cachedProtocolLibrary
}
