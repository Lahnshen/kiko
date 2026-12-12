import { getKikoProtocolLibrary, KIKO_OPENUI_TOOLS } from "./catalog"

let cachedPrompt: string | null = null

const STATIC_EXAMPLES = [
  `\`\`\`openui
root = Card([header, tabs], "Weekly Rollout", "Live metrics")
$tab = "overview"
header = StatusBanner("running", "Deploying edge worker", "Step 2 of 3", 68)
tabs = Tabs([{id: "overview", label: "Overview"}, {id: "details", label: "Breakdown"}], [overview, details], $tab)
overview = TabPanel("overview", [stats, chart])
stats = StatGrid([{label: "p50 Latency", value: "24 ms", delta: "-12%", deltaTone: "good"}, {label: "Error Rate", value: "0.02%", deltaTone: "good"}], 2)
chart = AreaChart([{t: "10:00", p50: 28, p95: 72}, {t: "10:05", p50: 24, p95: 64}], "t", [{key: "p50", label: "p50"}, {key: "p95", label: "p95"}], "Latency (ms)")
details = TabPanel("details", [steps])
steps = StepPipeline([{label: "Build", status: "completed", duration: "4.1s"}, {label: "Deploy", status: "running"}])
\`\`\``,
  `\`\`\`openui
root = Stack([filterBar, countMetric, table, followups], "vertical", "md")
$status = "all"
rows = [{name: "Daily briefing", status: "active", runs: 14}, {name: "PR triage", status: "paused", runs: 6}]
filtered = $status == "all" ? rows : @Filter(rows, "status", "==", $status)
filterBar = SegmentedControl([{value: "all", label: "All"}, {value: "active", label: "Active"}, {value: "paused", label: "Paused"}], $status)
countMetric = AnimatedMetric("Matching items", @Count(filtered))
table = DataTable([{key: "name", label: "Name"}, {key: "status", label: "Status", format: "badge"}, {key: "runs", label: "Runs", align: "right", format: "number"}], filtered)
followups = FollowUpBlock(["Pause all inactive routines", "Show run history"])
\`\`\``,
]

const TOOL_EXAMPLES = [
  `\`\`\`openui
root = Card([seg, stats, table], "Scheduled Routines", "Live from workspace")
$filter = "all"
routines = Query("list_routines", {}, {rows: []})
active = @Filter(routines.rows, "enabled", "==", true)
shown = $filter == "all" ? routines.rows : active
seg = SegmentedControl([{value: "all", label: "All"}, {value: "active", label: "Active only"}], $filter)
stats = StatGrid([{label: "Total", value: @Count(routines.rows)}, {label: "Active", value: @Count(active)}], 2)
table = DataTable([{key: "name", label: "Routine"}, {key: "schedule", label: "Schedule"}, {key: "lastStatus", label: "Last run", format: "badge"}], shown)
\`\`\``,
]

/**
 * Auto-generated OpenUI Lang system prompt built directly from Kiko's Zod component catalog,
 * custom functions, custom actions, and live workspace Query/Mutation tools.
 */
export function describeVisualCatalog(): string {
  if (cachedPrompt) return cachedPrompt
  cachedPrompt = getKikoProtocolLibrary().prompt({
    preamble: [
      "## In-chat diagrams (Pele renders Mermaid)",
      "For a diagram, flowchart, process, sequence, state machine, ER diagram, timeline, or a Mermaid or Pele request, reply with a fenced ```mermaid block. Unless the owner explicitly requests another format, never draw these with SVG, HTML, OpenUI, or tools.",
      "Start with the correct type (flowchart TD, sequenceDiagram, stateDiagram-v2, erDiagram, timeline). Give each edge its own line, use stable IDs and short quoted labels, label decision branches, and preserve the requested direction. Avoid resource URLs, configuration, HTML and hard-coded styles. Optional flowchart classes :::ok, :::warn, :::info and :::fail use the chat theme.",
      '```mermaid\nflowchart TD\n  A["Request"] --> B{"Approved?"}\n  B -->|Yes| C["Deploy"]:::ok\n  B -->|No| D["Revise"]:::warn\n```',
      "## Interactive In-Chat Visuals (OpenUI Lang)",
      "Use OpenUI Lang for rich interactive dashboards, charts, KPI cards, comparisons, forms, tables, carousels, and live-updating status trackers inside chat.",
      "- For streaming visuals inline in your reply, emit a fenced ```openui code block — it renders progressively line-by-line as tokens stream.",
      "- For live cards that you will update in place across multiple tool steps or routines, call `show_visual({ id?, title?, code })` and update it with `update_visual({ id, patch })` (which merges statements by identifier).",
      "- Full standalone multi-page HTML/web apps still belong in workspace `.html` files or `html_render`.",
    ].join("\n"),
    inlineMode: true,
    editMode: true,
    toolCalls: true,
    bindings: true,
    builtinFunctions: true,
    tools: KIKO_OPENUI_TOOLS,
    examples: STATIC_EXAMPLES,
    toolExamples: TOOL_EXAMPLES,
    additionalRules: [
      "Write root first with named child references, then one complete statement per line in display order so the shell and each child appear as soon as possible.",
      "Prefer inline ```openui fenced blocks for normal in-chat visualizations so the user sees elements stream progressively.",
      "Use $variables with reactive controls (Tabs, SegmentedControl, Select, Slider, Switch, TextInput, RadioGroup, CheckBoxGroup) and built-ins (@Filter, @Sort, @Count, @Sum, @Avg, @Percent) so interactions update instantaneously on the client.",
      "Use Query(toolName, args, defaultValue) for live workspace dashboards, and Mutation + @Run(ref) on Button actions for explicit user-triggered mutations.",
      "Use @ToAssistant(\"message\") on Button or FollowUpBlock for follow-up actions, @OpenFile(path) to open workspace files, and @Copy(text) to copy.",
    ],
  })
  return cachedPrompt
}
