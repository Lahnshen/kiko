import {
  ARTIFACT_RUNTIME_VERSION,
  PINNED_RUNTIME_IMPORTS,
  UI_SDK_SUBPATH_SET,
  UI_SDK_WEB_SUBPATHS,
  type ArtifactRuntimeCatalog,
} from "@kiko/protocol/artifacts"
import { RUNTIME_EXPORT_MANIFEST, TOCK_ICON_NAMES, TOCK_UI_EXPORTS } from "./runtime-manifest.js"

export { RUNTIME_EXPORT_MANIFEST, TOCK_ICON_NAMES, TOCK_UI_EXPORTS, UI_SDK_SUBPATH_SET, UI_SDK_WEB_SUBPATHS }
export type { RuntimeModuleExportSpec } from "./runtime-manifest.js"

export const UI_SDK_WEB_VERSION = "0.1.0-beta.25"

export const UI_SDK_WEB_ELEMENTS = [
  "ui-accordion",
  "ui-alert-dialog",
  "ui-autocomplete",
  "ui-avatar",
  "ui-button",
  "ui-calendar",
  "ui-carousel",
  "ui-checkbox",
  "ui-checkbox-group",
  "ui-collapsible",
  "ui-color-picker",
  "ui-combobox",
  "ui-command",
  "ui-date-input",
  "ui-date-picker",
  "ui-dialog",
  "ui-drawer",
  "ui-field",
  "ui-file-input",
  "ui-hover-card",
  "ui-image-cropper",
  "ui-input",
  "ui-label",
  "ui-listbox",
  "ui-menu",
  "ui-menubar",
  "ui-meter",
  "ui-navigation-menu",
  "ui-number-input",
  "ui-otp-input",
  "ui-overlay-host",
  "ui-pagination",
  "ui-password-input",
  "ui-popover",
  "ui-progress",
  "ui-radio",
  "ui-radio-group",
  "ui-rating",
  "ui-resizable",
  "ui-scroll-area",
  "ui-segmented-control",
  "ui-select",
  "ui-separator",
  "ui-slider",
  "ui-switch",
  "ui-tabs",
  "ui-textarea",
  "ui-time-input",
  "ui-timeline",
  "ui-toast-region",
  "ui-toggle",
  "ui-toggle-group",
  "ui-token-input",
  "ui-toolbar",
  "ui-tooltip",
  "ui-tree",
  "ui-trigger-menu",
  "ui-waterfall",
] as const

const TAG_TO_SUBPATH_OVERRIDES: Readonly<Record<string, string>> = {
  "ui-checkbox-group": "checkbox",
  "ui-radio-group": "radio",
  "ui-toggle-group": "toggle",
  "ui-toast-region": "toast",
  "ui-overlay-host": "overlays",
  "ui-field-group": "field",
  "ui-field-set": "field",
  "ui-input-group": "input",
  "ui-menu-sub": "menu",
  "ui-gauge": "meter",
}

const TOCK_UI_TO_SUBPATH: Readonly<Record<string, string>> = {
  Accordion: "accordion",
  AlertDialog: "alert-dialog",
  Attachment: "file-input",
  AttachmentDropzone: "file-input",
  Autocomplete: "autocomplete",
  Avatar: "avatar",
  Button: "button",
  Calendar: "calendar",
  Carousel: "carousel",
  Checkbox: "checkbox",
  CheckboxGroup: "checkbox",
  CodeBlock: "button",
  Collapsible: "collapsible",
  ColorPicker: "color-picker",
  Combobox: "combobox",
  Command: "command",
  CommandDialog: "command",
  ContextMenu: "menu",
  DataTable: "checkbox",
  DateInput: "date-input",
  DatePicker: "date-picker",
  Dialog: "dialog",
  Drawer: "drawer",
  DropdownMenu: "menu",
  Field: "field",
  FileInput: "file-input",
  Form: "field",
  FormField: "field",
  HoverCard: "hover-card",
  ImageCropper: "image-cropper",
  Input: "input",
  InputGroup: "input",
  InputGroupButton: "button",
  InputGroupTextarea: "textarea",
  InputOTP: "otp-input",
  Label: "label",
  Listbox: "listbox",
  Menubar: "menubar",
  Meter: "meter",
  NavigationMenu: "navigation-menu",
  NumberInput: "number-input",
  Pagination: "pagination",
  PasswordInput: "password-input",
  Popover: "popover",
  Progress: "progress",
  RadioGroup: "radio",
  Rating: "rating",
  Resizable: "resizable",
  ResizablePanelGroup: "resizable",
  ScrollArea: "scroll-area",
  ScrollBar: "scroll-area",
  SegmentedControl: "segmented-control",
  Select: "select",
  Separator: "separator",
  Sheet: "drawer",
  Slider: "slider",
  Switch: "switch",
  Tabs: "tabs",
  Textarea: "textarea",
  TimeInput: "time-input",
  Timeline: "timeline",
  Toaster: "toast",
  Toggle: "toggle",
  ToggleGroup: "toggle",
  TokenInput: "token-input",
  Toolbar: "toolbar",
  Tooltip: "tooltip",
  Tree: "tree",
  TriggerMenu: "trigger-menu",
  Waterfall: "waterfall",
}

const SORTED_SUBPATHS = [...UI_SDK_WEB_SUBPATHS].sort((a, b) => b.length - a.length)
const SORTED_TOCK_UI_KEYS = Object.keys(TOCK_UI_TO_SUBPATH).sort((a, b) => b.length - a.length)

function addSubpathsForTockUiSymbol(name: string, found: Set<string>): void {
  const direct = TOCK_UI_TO_SUBPATH[name]
  const resolvedKey = direct ? name : SORTED_TOCK_UI_KEYS.find((prefix) => name.startsWith(prefix))
  const mapped = resolvedKey ? TOCK_UI_TO_SUBPATH[resolvedKey] : undefined
  if (!mapped) return
  found.add(mapped)
  if (name === "CommandDialog") found.add("dialog")
  if (resolvedKey === "Menubar") found.add("menu")
  if (name === "DataTable") {
    found.add("input")
    found.add("pagination")
    found.add("button")
  }
}

export function detectUiSdkSubpaths(files: Readonly<Record<string, string>>): readonly string[] {
  const found = new Set<string>()
  const tagRe = /\bui-([a-z][a-z0-9-]*)\b/g
  const tockUiImportRe = /import\s*\{([^}]+)\}\s*from\s*["']@tock\/ui["']/g
  const tockUiNsRe = /import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*["']@tock\/ui["']/g
  for (const content of Object.values(files)) {
    for (const match of content.matchAll(tagRe)) {
      const fullTag = match[0]
      const suffix = match[1]
      if (!suffix) continue
      const override = TAG_TO_SUBPATH_OVERRIDES[fullTag]
      if (override) {
        found.add(override)
        continue
      }
      if (UI_SDK_SUBPATH_SET.has(suffix)) {
        found.add(suffix)
        continue
      }
      for (const candidate of SORTED_SUBPATHS) {
        if (suffix.startsWith(`${candidate}-`)) {
          found.add(candidate)
          break
        }
      }
    }
    for (const match of content.matchAll(tockUiImportRe)) {
      const rawList = match[1] ?? ""
      for (const part of rawList.split(",")) {
        const name = part.trim().split(/\s+as\s+/)[0]?.trim()
        if (name) addSubpathsForTockUiSymbol(name, found)
      }
    }
    for (const match of content.matchAll(tockUiNsRe)) {
      const ns = match[1]
      if (!ns) continue
      const memberRe = new RegExp(`\\b${ns}\\.([A-Z][A-Za-z0-9]*)\\b`, "g")
      for (const member of content.matchAll(memberRe)) {
        if (member[1]) addSubpathsForTockUiSymbol(member[1], found)
      }
    }
  }
  return [...found].sort()
}

export const TOCK_UI_COMPONENT_FAMILIES = [
  "Accordion",
  "Alert",
  "AlertDialog",
  "AspectRatio",
  "Attachment",
  "Autocomplete",
  "Avatar",
  "Badge",
  "Breadcrumb",
  "Button",
  "ButtonGroup",
  "Calendar",
  "Card",
  "Carousel",
  "Checkbox",
  "CodeBlock",
  "Collapsible",
  "ColorPicker",
  "Combobox",
  "Command",
  "ContextMenu",
  "DataTable",
  "DateInput",
  "DatePicker",
  "Dialog",
  "DiffView",
  "DirectionProvider",
  "Drawer",
  "DropdownMenu",
  "Empty",
  "Field",
  "FileInput",
  "Form",
  "Heading",
  "HoverCard",
  "Icon",
  "ImageCropper",
  "Input",
  "InputGroup",
  "InputOTP",
  "Item",
  "Kbd",
  "Label",
  "Listbox",
  "Marker",
  "Menubar",
  "Meter",
  "Metric",
  "MetricGrid",
  "NativeSelect",
  "NavigationMenu",
  "NumberInput",
  "Pagination",
  "PasswordInput",
  "Popover",
  "Progress",
  "RadioGroup",
  "Rating",
  "ResizablePanelGroup",
  "ScrollArea",
  "SegmentedControl",
  "Select",
  "Separator",
  "Sheet",
  "Sidebar",
  "Skeleton",
  "Slider",
  "Spinner",
  "Switch",
  "Table",
  "Tabs",
  "Text",
  "Textarea",
  "TimeInput",
  "Timeline",
  "Toaster",
  "Toggle",
  "ToggleGroup",
  "TokenInput",
  "Toolbar",
  "Tooltip",
  "Tree",
  "TriggerMenu",
  "Waterfall",
] as const

export const TOCK_CHART_COMPONENTS = [
  "AreaChart",
  "LineChart",
  "BarChart",
  "ComposedChart",
  "PieChart",
  "RadialChart",
  "RadarChart",
  "SankeyChart",
  "HeatmapChart",
  "Brush",
  "LegendOverlay",
  "LegendIndicator",
] as const

export const ARTIFACT_RUNTIME_CATALOG: ArtifactRuntimeCatalog = {
  runtimeVersion: ARTIFACT_RUNTIME_VERSION,
  pinnedImports: PINNED_RUNTIME_IMPORTS,
  uiSdkVersion: UI_SDK_WEB_VERSION,
  uiSdkElements: UI_SDK_WEB_ELEMENTS,
  uiComponents: TOCK_UI_COMPONENT_FAMILIES,
  chartComponents: TOCK_CHART_COMPONENTS,
  iconLibrary: {
    importSpecifier: "@tock/icons",
    renderer: 'import { Icon } from "@tock/ui"; // <Icon icon={Search01Icon} size={16} />',
    count: 157,
    sampleIcons: [
      "Add01Icon",
      "Airplane01Icon",
      "AlertCircleIcon",
      "ArrowUpRight01Icon",
      "Calendar01Icon",
      "ChartUpIcon",
      "CheckmarkCircle01Icon",
      "Clock01Icon",
      "CodeIcon",
      "Copy01Icon",
      "Database01Icon",
      "Delete02Icon",
      "DollarCircleIcon",
      "Download01Icon",
      "FilterHorizontalIcon",
      "Folder01Icon",
      "RefreshIcon",
      "Search01Icon",
      "Settings01Icon",
      "SparklesIcon",
    ],
  },
  typographyRules: {
    ui: 'Allo (--yk-font-sans) for all general UI, labels, tables, charts, and kbd',
    headings: 'Faculty Glyphic (--yk-font-title) for all headings and titles (h1-h6, CardTitle, DialogTitle, etc.)',
    mono: 'Paper Mono (--yk-font-mono) ONLY for code blocks, inline code, and diffs (never general UI)',
  },
  motionExports: ["animate", "animateSequence"],
  yukiTokenHints: [
    "--yk-bg-canvas",
    "--yk-bg-subtle",
    "--yk-bg-overlay",
    "--yk-bg-field",
    "--yk-bg-raised",
    "--yk-text-primary",
    "--yk-text-secondary",
    "--yk-text-muted",
    "--yk-line-subtle",
    "--yk-line",
    "--yk-accent",
    "--yk-btn-primary",
    "--yk-success",
    "--yk-warning",
    "--yk-danger",
    "--yk-viz-1 .. --yk-viz-8",
    "--yk-radius-control",
    "--yk-radius-card",
    "--yk-radius-modal",
    "--yk-radius-panel",
    "--yk-dur-fast",
    "--yk-dur-base",
    "--yk-dur-slow",
    "--yk-ease-out",
    "--yk-ease-snap",
  ],
  layoutHelpers: [
    ".yk-shell (full-bleed 100dvh flex column)",
    ".yk-topbar (sticky 48px hairline app header bar)",
    ".yk-content (padded main body column with 20px gap)",
    ".yk-split + .yk-pane + .yk-pane-header + .yk-pane-body (full-bleed hairline-separated panes)",
    ".yk-between / .yk-row / .yk-row-sm / .yk-stack / .yk-stack-sm / .yk-spacer / .yk-wrap / .yk-grid / .yk-prose",
  ],
  uiSubExports: {
    Sidebar: ["SidebarProvider", "Sidebar", "SidebarHeader", "SidebarContent", "SidebarFooter", "SidebarGroup", "SidebarGroupLabel", "SidebarMenu", "SidebarMenuItem", "SidebarMenuButton", "SidebarTrigger", "SidebarInset", "useSidebar"],
    ResizablePanelGroup: ["ResizablePanelGroup", "ResizablePanel", "ResizableHandle"],
    Tabs: ["Tabs", "TabsList", "TabsTrigger", "TabsContent"],
    InputGroup: ["InputGroup", "InputGroupAddon", "InputGroupInput", "InputGroupButton", "InputGroupTextarea"],
    Item: ["ItemGroup", "Item", "ItemMedia", "ItemContent", "ItemTitle", "ItemDescription", "ItemActions", "ItemSeparator"],
    Empty: ["Empty", "EmptyHeader", "EmptyMedia", "EmptyTitle", "EmptyDescription", "EmptyContent"],
    Dialog: ["Dialog", "DialogTrigger", "DialogContent", "DialogHeader", "DialogTitle", "DialogDescription", "DialogFooter", "DialogClose"],
    Sheet: ["Sheet", "SheetTrigger", "SheetContent", "SheetHeader", "SheetTitle", "SheetDescription", "SheetFooter", "SheetClose"],
    Command: ["Command", "CommandDialog", "CommandInput", "CommandList", "CommandEmpty", "CommandGroup", "CommandItem", "CommandShortcut", "CommandSeparator"],
    DropdownMenu: ["DropdownMenu", "DropdownMenuTrigger", "DropdownMenuContent", "DropdownMenuItem", "DropdownMenuSeparator", "DropdownMenuLabel"],
    Card: ["Card", "CardHeader", "CardTitle", "CardDescription", "CardAction", "CardContent", "CardFooter"],
    Feedback: ["Badge", "Alert", "AlertTitle", "AlertDescription", "Progress", "Skeleton", "Spinner", "Toaster", "toast"],
    Controls: ["Button", "ButtonGroup", "Input", "Textarea", "Select", "Switch", "Checkbox", "Slider", "SegmentedControl", "Toolbar", "ScrollArea", "DataTable", "Metric", "MetricGrid", "Kbd", "Separator", "Icon"],
  },
  examples: {
    sidebarAppShell: `import { html, useState } from "@tock/runtime"
import {
  Badge, Button, Empty, EmptyDescription, EmptyMedia, EmptyTitle,
  Icon, InputGroup, InputGroupAddon, InputGroupInput,
  Item, ItemContent, ItemDescription, ItemGroup, ItemTitle,
  Sidebar, SidebarContent, SidebarGroup, SidebarGroupLabel, SidebarHeader,
  SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger,
} from "@tock/ui"
import { Add01Icon, Folder01Icon, Search01Icon } from "@tock/icons"

export default function App() {
  const [section, setSection] = useState("inbox")
  const [query, setQuery] = useState("")
  const items = [{ id: "1", title: "Release checklist", detail: "Updated 2m ago", tag: "Ready" }]
    .filter((i) => !query || i.title.toLowerCase().includes(query.toLowerCase()))

  return html\`
    <${"${SidebarProvider}"}>
      <${"${Sidebar}"} collapsible="icon">
        <${"${SidebarHeader}"}>
          <${"${Icon}"} icon=\${Folder01Icon} size=\${16} />
          <strong>Workspace</strong>
        <//>
        <${"${SidebarContent}"}>
          <${"${SidebarGroup}"}>
            <${"${SidebarGroupLabel}"}>Views<//>
            <${"${SidebarMenu}"}>
              <${"${SidebarMenuItem}"}>
                <${"${SidebarMenuButton}"} isActive=\${section === "inbox"} onClick=\${() => setSection("inbox")}>
                  <${"${Icon}"} icon=\${Folder01Icon} size=\${15} /><span>Inbox</span>
                <//>
              <//>
            <//>
          <//>
        <//>
      <//>
      <${"${SidebarInset}"}>
        <header class="yk-topbar">
          <${"${SidebarTrigger}"} />
          <h3>Inbox</h3>
          <div class="yk-spacer" />
          <${"${InputGroup}"} style=\${{ width: 220 }}>
            <${"${InputGroupAddon}"}><${"${Icon}"} icon=\${Search01Icon} size=\${14} /><//>
            <${"${InputGroupInput}"} placeholder="Filter..." value=\${query} onInput=\${(e) => setQuery(e.target.value)} />
          <//>
          <${"${Button}"} variant="solid"><${"${Icon}"} icon=\${Add01Icon} size=\${14} /> New<//>
        </header>
        <div class="yk-split">
          <div class="yk-pane" style=\${{ maxWidth: 320 }}>
            <div class="yk-pane-body">
              \${items.length ? html\`<${"${ItemGroup}"}>\${items.map((it) => html\`
                <${"${Item}"} key=\${it.id} interactive>
                  <${"${ItemContent}"}><${"${ItemTitle}"}>\${it.title}<//><${"${ItemDescription}"}>\${it.detail}<//><//>
                  <${"${Badge}"}>\${it.tag}<//>
                <//>\`)}<//>\` : html\`<${"${Empty}"}><${"${EmptyMedia}"}><${"${Icon}"} icon=\${Search01Icon} size=\${18} /><//><${"${EmptyTitle}"}>No matches<//><${"${EmptyDescription}"}>Try another query.<//><//>\`}
            </div>
          </div>
          <div class="yk-pane">
            <div class="yk-pane-header"><span>Details</span></div>
            <div class="yk-pane-body yk-prose">Select an item to inspect or edit.</div>
          </div>
        </div>
      <//>
    <//>
  \`
}`,
    dashboardWithEvilCharts: `import { html } from "@tock/runtime"
import { data } from "@tock/artifacts"
import { Card, CardHeader, CardTitle, CardContent, Icon, Metric, MetricGrid } from "@tock/ui"
import { AreaChart } from "@tock/charts"
import { ChartUpIcon } from "@tock/icons"

export default function App() {
  const series = data.peek("metrics")?.snapshot ?? [
    { day: "Mon", value: 42 },
    { day: "Tue", value: 68 },
    { day: "Wed", value: 61 },
  ]
  return html\`
    <div class="yk-shell">
      <header class="yk-topbar">
        <${"${Icon}"} icon=\${ChartUpIcon} size=\${16} />
        <h3>Activity</h3>
      </header>
      <div class="yk-content">
        <${"${MetricGrid}"}>
          <${"${Metric}"} label="Weekly total" value="171" delta="+14%" tone="success" />
        <//>
        <${"${Card}"}>
          <${"${CardHeader}"}><${"${CardTitle}"}>Daily volume<//><//>
          <${"${CardContent}"}>
            <${"${AreaChart}"} data=\${series} config=\${{ value: { label: "Activity" } }} xDataKey="day" style=\${{ height: 240 }}>
              <${"${AreaChart.Area}"} dataKey="value" />
              <${"${AreaChart.XAxis}"} dataKey="day" />
              <${"${AreaChart.Tooltip}"} />
            <//>
          <//>
        <//>
      </div>
    </div>
  \`
}`,
    fullStackServerJs: `// app.js — NEVER use fetch() in browser files (CSP connect-src 'none'); call server.js via actions.invoke or useAction!
import { html, useEffect, useState } from "@tock/runtime"
import { actions } from "@tock/artifacts"
import { Button, Icon, Input, ResizableHandle, ResizablePanel, ResizablePanelGroup, Textarea, Toaster, toast } from "@tock/ui"
import { Add01Icon } from "@tock/icons"

export default function App() {
  const [items, setItems] = useState([])
  const [title, setTitle] = useState("")
  const load = async () => setItems((await actions.invoke("listItems", {})).rows || [])
  useEffect(() => { void load() }, [])
  return html\`
    <div class="yk-shell">
      <${"${Toaster}"} />
      <header class="yk-topbar">
        <h3>Items (\${items.length})</h3>
        <div class="yk-spacer" />
        <${"${Input}"} placeholder="Title..." value=\${title} onInput=\${(e) => setTitle(e.target.value)} style=\${{ width: 220 }} />
        <${"${Button}"} variant="solid" onClick=\${async () => { await actions.invoke("addItem", { title }); setTitle(""); toast.success("Saved"); await load() }}>
          <${"${Icon}"} icon=\${Add01Icon} size=\${14} /> Add
        <//>
      </header>
      <${"${ResizablePanelGroup}"} orientation="horizontal">
        <${"${ResizablePanel}"} defaultSize=\${35} minSize=\${20}><div class="yk-pane-body">\${items.map((r) => html\`<div key=\${r.id}>\${r.title}</div>\`)}</div><//>
        <${"${ResizableHandle}"} withHandle />
        <${"${ResizablePanel}"} defaultSize=\${65}><div class="yk-pane-body"><${"${Textarea}"} placeholder="Notes..." /></div><//>
      <//>
    </div>
  \`
}

// server.js — runs on the owner's Durable Object with kiko.artifact.{sql,migrate,db,cache,blobs,withLock} & kiko.rpc/callMcp/fetch
export async function listItems() {
  await kiko.artifact.migrate(["CREATE TABLE IF NOT EXISTS {{items}} (id TEXT PRIMARY KEY, title TEXT NOT NULL)"])
  return await kiko.artifact.sql("SELECT * FROM {{items}} ORDER BY id DESC")
}
export async function addItem(args) {
  await kiko.artifact.sql("INSERT INTO {{items}} (id, title) VALUES (?, ?)", [String(Date.now()), String(args.title || "Item")])
  return { ok: true }
}`,
  },
}
