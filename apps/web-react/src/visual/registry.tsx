import {
  KIKO_COMPONENT_DESCRIPTIONS,
  KIKO_COMPONENT_SCHEMAS,
  KIKO_OPENUI_ACTIONS,
  KIKO_OPENUI_COMPONENT_GROUPS,
  KIKO_OPENUI_FUNCTIONS,
} from "@kiko/protocol/visual"
import {
  createLibrary,
  defineComponent,
  useFormName,
  useSetFieldValue,
  useStateField,
  useTriggerAction,
  type ComponentRenderer,
} from "@openuidev/react-lang"
import { Fragment, type ComponentType, type ReactNode } from "react"
import type { z } from "zod/v4"
import type { $ZodObject } from "zod/v4/core"
import { ChartEmpty, ChartFrame } from "./charts/chart-utils"
import {
  LazyAreaChart,
  LazyBarChart,
  LazyCandlestickChart,
  LazyComposedChart,
  LazyDonutChart,
  LazyFunnelChart,
  LazyGanttChart,
  LazyGauge,
  LazyHeatmapChart,
  LazyLineChart,
  LazyLiveLineChart,
  LazyPieChart,
  LazyRadarChart,
  LazyRadialChart,
  LazyRingChart,
  LazySankeyChart,
  LazyScatterChart,
  LazySparkline,
  LazySunburstChart,
} from "./charts/lazy"
import {
  VisualActionBar,
  VisualButton,
  VisualChecklist,
  VisualSegmentedControl,
  VisualSelect,
  VisualSlider,
  VisualSwitch,
  VisualTextInput,
} from "./components/controls"
import {
  VisualAvatarGroup,
  VisualBadge,
  VisualCallout,
  VisualCodeSnippet,
  VisualComparisonCard,
  VisualDataTable,
  VisualDiffView,
  VisualEntityCard,
  VisualKeyValueList,
  VisualLinkCard,
  VisualMarkdownText,
  VisualTagList,
  VisualText,
} from "./components/data"
import {
  normalizeVisualTone,
  VisualAccordion,
  VisualCard,
  VisualDivider,
  VisualGrid,
  VisualSectionHeader,
  VisualSplit,
  VisualStack,
  VisualTabPanel,
  VisualTabs,
  type VisualTone,
} from "./components/layout"
import {
  VisualCardHeader,
  VisualCarousel,
  VisualCheckBoxGroup,
  VisualDatePicker,
  VisualFollowUpBlock,
  VisualForm,
  VisualFormControl,
  VisualImageCard,
  VisualListBlock,
  VisualRadioGroup,
  VisualTextArea,
} from "./components/openui-extras"
import {
  normalizeLiveStatus,
  VisualAnimatedMetric,
  VisualMeter,
  VisualProgressBar,
  VisualProgressRing,
  VisualStatGrid,
  VisualStatusBanner,
  VisualStatusCard,
  VisualStepPipeline,
  VisualTimeline,
} from "./components/status"

function mapTone(tone: unknown): VisualTone | undefined {
  return normalizeVisualTone(tone)
}

function mapDeltaTone(tone: unknown): "up" | "down" | "neutral" | undefined {
  if (tone === "good" || tone === "up") return "up"
  if (tone === "bad" || tone === "down") return "down"
  if (tone === "neutral") return "neutral"
  return undefined
}

function renderChildren(
  items: unknown,
  renderNode: (value: unknown) => ReactNode,
): ReactNode {
  if (!Array.isArray(items)) return items !== undefined ? renderNode(items) : null
  return items.map((child, idx) => <Fragment key={idx}>{renderNode(child)}</Fragment>)
}

const componentsOf =
  <M extends Readonly<Record<string, $ZodObject>>>(schemas: M, descriptions: Readonly<Record<keyof M, string>>) =>
  <N extends keyof M & string>(name: N, component: ComponentRenderer<z.infer<M[N]>>) =>
    defineComponent<M[N]>({ name, props: schemas[name], description: descriptions[name], component })

const makeComponent = componentsOf(KIKO_COMPONENT_SCHEMAS, KIKO_COMPONENT_DESCRIPTIONS)

// Streaming statements can reach the renderer before all series and rows arrive.
function makeChart<N extends keyof typeof KIKO_COMPONENT_SCHEMAS>(
  name: N,
  Chart: ComponentType<z.infer<(typeof KIKO_COMPONENT_SCHEMAS)[N]>>,
) {
  return makeComponent(name, ({ props }) => {
    // Positional OpenUI calls use null to skip an optional argument.
    const input: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(props)) {
      if (value == null) continue
      if (key === "height" && typeof value === "number" && Number.isFinite(value)) {
        const minH = name === "Sparkline" ? 24 : 120
        const maxH = name === "Sparkline" ? 96 : 520
        input[key] = Math.round(Math.max(minH, Math.min(maxH, value)))
        continue
      }
      if (key === "size" && typeof value === "number" && Number.isFinite(value)) {
        input[key] = Math.round(Math.max(120, Math.min(320, value)))
        continue
      }
      input[key] = value
    }
    const result = KIKO_COMPONENT_SCHEMAS[name].safeParse(input)
    if (!result.success) {
      // If a reactive filter emptied the chart's array, show a clean empty state instead of collapsing the layout.
      const hasEmptySeriesArray =
        (Array.isArray(input.data) && input.data.length === 0) ||
        (Array.isArray(input.stages) && input.stages.length === 0) ||
        (Array.isArray(input.points) && input.points.length === 0) ||
        (Array.isArray(input.rings) && input.rings.length === 0) ||
        (Array.isArray(input.tasks) && input.tasks.length === 0)
      if (hasEmptySeriesArray) {
        return (
          <ChartFrame
            title={typeof input.title === "string" ? input.title : undefined}
            subtitle={typeof input.subtitle === "string" ? input.subtitle : undefined}
          >
            <ChartEmpty />
          </ChartFrame>
        )
      }
      return null
    }
    return <Chart key={name} {...result.data as typeof props} />
  })
}

const components = [
  // ── 1. Layout & Structure ──────────────────────────────────────────────────
  makeComponent("Card", ({ props, renderNode }) => (
    <VisualCard
      title={props.title}
      subtitle={props.subtitle}
      badge={props.badge}
      badgeTone={mapTone(props.tone)}
      padding={props.padding}
    >
      {renderChildren(props.children, renderNode)}
    </VisualCard>
  )),
  makeComponent("CardHeader", ({ props }) => <VisualCardHeader {...props} />),
  makeComponent("Stack", ({ props, renderNode }) => (
    <VisualStack
      direction={props.direction}
      gap={props.gap}
      align={props.align}
      justify={props.justify}
      wrap={props.wrap}
    >
      {renderChildren(props.children, renderNode)}
    </VisualStack>
  )),
  makeComponent("Grid", ({ props, renderNode }) => (
    <VisualGrid columns={props.columns} gap={props.gap}>
      {renderChildren(props.children, renderNode)}
    </VisualGrid>
  )),
  makeComponent("Tabs", ({ props, renderNode }) => {
    const field = useStateField<string>("activeTab", props.activeTab)
    return (
      <VisualTabs
        tabs={Array.isArray(props.tabs) ? props.tabs : []}
        defaultTab={props.defaultTab}
        value={typeof field.value === "string" ? field.value : undefined}
        onValueChange={(next) => field.setValue(next)}
      >
        {renderChildren(props.children, renderNode)}
      </VisualTabs>
    )
  }),
  makeComponent("TabPanel", ({ props, renderNode }) => (
    <VisualTabPanel tabId={props.tabId}>{renderChildren(props.children, renderNode)}</VisualTabPanel>
  )),
  makeComponent("Accordion", ({ props, renderNode }) => (
    <VisualAccordion title={props.title} subtitle={props.subtitle} defaultOpen={props.defaultOpen}>
      {renderChildren(props.children, renderNode)}
    </VisualAccordion>
  )),
  makeComponent("Split", ({ props, renderNode }) => (
    <VisualSplit
      ratio={
        props.ratio === "1:2" || props.ratio === "40/60"
          ? "40/60"
          : props.ratio === "2:1" || props.ratio === "60/40"
            ? "60/40"
            : props.ratio === "1:3" || props.ratio === "30/70"
              ? "30/70"
              : props.ratio === "3:1" || props.ratio === "70/30"
                ? "70/30"
                : props.ratio === "1:1" || props.ratio === "50/50"
                  ? "50/50"
                  : undefined
      }
      gap={props.gap}
    >
      {renderChildren(props.children, renderNode)}
    </VisualSplit>
  )),
  makeComponent("Carousel", ({ props, renderNode }) => (
    <VisualCarousel title={props.title} itemWidth={props.itemWidth}>
      {renderChildren(props.children, renderNode)}
    </VisualCarousel>
  )),
  makeComponent("SectionHeader", ({ props }) => (
    <VisualSectionHeader
      title={props.title}
      subtitle={props.subtitle}
      badge={props.badge}
    />
  )),
  makeComponent("Divider", ({ props }) => <VisualDivider {...props} />),
  makeComponent("ListBlock", ({ props }) => <VisualListBlock {...props} />),

  // ── 2. Live Status & Motion ────────────────────────────────────────────────
  makeComponent("StatusBanner", ({ props }) => (
    <VisualStatusBanner
      status={normalizeLiveStatus(props.status)}
      title={props.title}
      detail={props.detail}
      progress={props.progress}
      updatedAt={props.updatedAt}
    />
  )),
  makeComponent("StatusCard", ({ props, renderNode }) => (
    <VisualStatusCard
      status={normalizeLiveStatus(props.status)}
      title={props.title}
      subtitle={props.subtitle}
      progress={props.progress}
      meta={
        typeof props.meta === "string"
          ? props.meta
          : Array.isArray(props.meta)
            ? (props.meta as readonly { label: string; value: string }[])
            : props.meta
      }
    >
      {renderChildren(props.children, renderNode)}
    </VisualStatusCard>
  )),
  makeComponent("StepPipeline", ({ props }) => <VisualStepPipeline {...props} />),
  makeComponent("Timeline", ({ props }) => (
    <VisualTimeline
      items={(Array.isArray(props.items) ? props.items : []).map((item) => ({
        title: item.title,
        detail: item.detail,
        timestamp: item.time,
        time: item.time,
        tone: item.tone,
      }))}
    />
  )),
  makeComponent("AnimatedMetric", ({ props }) => (
    <VisualAnimatedMetric
      label={props.label}
      value={props.value}
      prefix={props.prefix}
      suffix={props.suffix}
      delta={props.delta}
      deltaTone={mapDeltaTone(props.deltaTone)}
      caption={props.hint}
      hint={props.hint}
      sparkline={props.sparkline}
    />
  )),
  makeComponent("StatGrid", ({ props }) => (
    <VisualStatGrid
      columns={props.columns}
      items={(Array.isArray(props.items) ? props.items : []).map((item) => ({
        ...item,
        deltaTone: mapDeltaTone(item.deltaTone),
        caption: item.hint,
        hint: item.hint,
      }))}
    />
  )),
  makeComponent("ProgressBar", ({ props }) => (
    <VisualProgressBar
      value={props.value}
      label={props.label}
      detail={props.detail}
      tone={mapTone(props.tone)}
      indeterminate={props.indeterminate}
    />
  )),
  makeComponent("ProgressRing", ({ props }) => (
    <VisualProgressRing
      value={props.value}
      label={props.label}
      size={props.size}
      tone={mapTone(props.tone)}
    />
  )),
  makeComponent("Meter", ({ props }) => <VisualMeter {...props} />),

  // ── 3. Data & Content ──────────────────────────────────────────────────────
  makeComponent("DataTable", ({ props }) => (
    <VisualDataTable
      title={props.title}
      columns={Array.isArray(props.columns) ? props.columns : []}
      rows={Array.isArray(props.rows) ? props.rows : []}
      searchable={props.searchable}
      sortable={props.sortable}
      pageSize={props.pageSize}
      maxRows={props.pageSize}
      compact={props.compact}
    />
  )),
  makeComponent("ComparisonCard", ({ props }) => (
    <VisualComparisonCard
      title={props.title}
      columns={Array.isArray(props.columns) ? props.columns : []}
      rows={(Array.isArray(props.rows) ? props.rows : []).map((row) => ({
        label: row.label,
        values: row.values,
        highlight: row.highlight,
      }))}
    />
  )),
  makeComponent("KeyValueList", ({ props }) => (
    <VisualKeyValueList
      columns={props.columns !== undefined ? (String(props.columns) === "2" ? "2" : "1") : undefined}
      layout={String(props.columns) === "2" ? "grid" : "inline"}
      items={(Array.isArray(props.items) ? props.items : []).map((item) => ({
        label: item.key,
        key: item.key,
        value: item.value,
        copyable: item.copyable,
        tone: mapTone(item.tone),
      }))}
    />
  )),
  makeComponent("Callout", ({ props }) => (
    <VisualCallout title={props.title} text={props.body} body={props.body} tone={mapTone(props.tone) ?? props.tone} />
  )),
  makeComponent("EntityCard", ({ props }) => (
    <VisualEntityCard
      name={props.title}
      title={props.title}
      subtitle={props.subtitle}
      description={props.description}
      badge={props.badge}
      status={props.badge}
      tone={props.tone}
      statusTone={mapTone(props.tone)}
      meta={props.meta}
    />
  )),
  makeComponent("LinkCard", ({ props }) => (
    <VisualLinkCard
      title={props.title}
      url={props.url}
      description={props.subtitle}
      subtitle={props.subtitle}
      domain={props.domain}
    />
  )),
  makeComponent("ImageCard", ({ props }) => <VisualImageCard {...props} />),
  makeComponent("AvatarGroup", ({ props }) => (
    <VisualAvatarGroup
      max={props.max}
      items={(Array.isArray(props.items) ? props.items : []).map((item) => ({
        name: item.name,
        color: item.color,
      }))}
    />
  )),
  makeComponent("TagList", ({ props }) => (
    <VisualTagList
      items={(Array.isArray(props.tags) ? props.tags : []).map((tag) =>
        typeof tag === "string"
          ? tag
          : { label: tag.label, tone: mapTone(tag.tone) },
      )}
    />
  )),
  makeComponent("Badge", ({ props }) => (
    <VisualBadge label={props.label} tone={mapTone(props.tone)} />
  )),
  makeComponent("CodeSnippet", ({ props }) => <VisualCodeSnippet {...props} />),
  makeComponent("DiffView", ({ props }) => (
    <VisualDiffView
      before={props.before}
      after={props.after}
      title={props.title}
      beforeLabel={props.beforeLabel}
      afterLabel={props.afterLabel}
    />
  )),
  makeComponent("Text", ({ props }) => (
    <VisualText text={props.text} variant={props.variant as never} tone={mapTone(props.tone) as never} />
  )),
  makeComponent("MarkdownText", ({ props }) => <VisualMarkdownText {...props} />),

  // ── 4. Forms, Interactive Controls & Chat Flow ─────────────────────────────
  makeComponent("Form", ({ props, renderNode }) => (
    <VisualForm
      name={props.name}
      title={props.title}
      description={props.description}
      submitLabel={props.submitLabel}
      action={props.action}
    >
      {renderChildren(props.children, renderNode)}
    </VisualForm>
  )),
  makeComponent("FormControl", ({ props, renderNode }) => (
    <VisualFormControl label={props.label} hint={props.hint} required={props.required}>
      {Array.isArray(props.child) ? renderChildren(props.child, renderNode) : renderNode(props.child)}
    </VisualFormControl>
  )),
  makeComponent("TextInput", ({ props }) => {
    const field = useStateField<string>(props.name || props.label || "value", props.value)
    const formName = useFormName()
    const setFieldValue = useSetFieldValue()
    return (
      <VisualTextInput
        label={props.label}
        name={props.name}
        rules={props.rules}
        placeholder={props.placeholder}
        inputType={props.type}
        value={typeof field.value === "string" ? field.value : undefined}
        onValueChange={(next) => {
          field.setValue(next)
          if (formName && (props.name || props.label)) {
            setFieldValue(formName, "TextInput", props.name || props.label || "input", next, false)
          }
        }}
      />
    )
  }),
  makeComponent("TextArea", ({ props }) => {
    const field = useStateField<string>(props.name || props.label || "value", props.value)
    return (
      <VisualTextArea
        name={props.name}
        label={props.label}
        placeholder={props.placeholder}
        rules={props.rules}
        rows={props.rows}
        value={typeof field.value === "string" ? field.value : undefined}
        onValueChange={(next) => field.setValue(next)}
      />
    )
  }),
  makeComponent("Select", ({ props }) => {
    const field = useStateField<string>(props.name || props.label || "value", props.value)
    const formName = useFormName()
    const setFieldValue = useSetFieldValue()
    return (
      <VisualSelect
        label={props.label}
        name={props.name}
        placeholder={props.placeholder}
        options={Array.isArray(props.options) ? props.options : []}
        value={typeof field.value === "string" ? field.value : undefined}
        onValueChange={(next) => {
          field.setValue(next)
          if (formName && (props.name || props.label)) {
            setFieldValue(formName, "Select", props.name || props.label || "select", next, false)
          }
        }}
      />
    )
  }),
  makeComponent("DatePicker", ({ props }) => {
    const field = useStateField<string>(props.name || props.label || "value", props.value)
    return (
      <VisualDatePicker
        name={props.name}
        label={props.label}
        min={props.min}
        max={props.max}
        value={typeof field.value === "string" ? field.value : undefined}
        onValueChange={(next) => field.setValue(next)}
      />
    )
  }),
  makeComponent("RadioGroup", ({ props }) => {
    const field = useStateField<string>(props.name || props.label || "value", props.value)
    return (
      <VisualRadioGroup
        name={props.name}
        label={props.label}
        options={Array.isArray(props.options) ? props.options : []}
        value={typeof field.value === "string" ? field.value : undefined}
        onValueChange={(next) => field.setValue(next)}
      />
    )
  }),
  makeComponent("CheckBoxGroup", ({ props }) => {
    const field = useStateField<string[]>(props.name || props.label || "value", props.value)
    return (
      <VisualCheckBoxGroup
        name={props.name}
        label={props.label}
        options={Array.isArray(props.options) ? props.options : []}
        value={Array.isArray(field.value) ? field.value : undefined}
        onValueChange={(next) => field.setValue(next)}
      />
    )
  }),
  makeComponent("SegmentedControl", ({ props }) => {
    const field = useStateField<string>(props.label || "value", props.value)
    return (
      <VisualSegmentedControl
        label={props.label}
        options={Array.isArray(props.options) ? props.options : []}
        value={typeof field.value === "string" ? field.value : undefined}
        onValueChange={(next) => field.setValue(next)}
      />
    )
  }),
  makeComponent("Slider", ({ props }) => {
    const field = useStateField<number>(props.label || "value", props.value)
    return (
      <VisualSlider
        label={props.label}
        min={props.min ?? 0}
        max={props.max ?? 100}
        step={props.step}
        unit={props.unit}
        value={typeof field.value === "number" ? field.value : undefined}
        onValueChange={(next) => field.setValue(next)}
      />
    )
  }),
  makeComponent("Switch", ({ props }) => {
    const field = useStateField<boolean>(props.label || "checked", props.checked)
    return (
      <VisualSwitch
        label={props.label}
        description={props.description}
        checked={typeof field.value === "boolean" ? field.value : undefined}
        onValueChange={(next) => field.setValue(next)}
      />
    )
  }),
  makeComponent("Checklist", ({ props }) => {
    const field = useStateField<string[]>(props.title || "value", props.value)
    return (
      <VisualChecklist
        title={props.title}
        items={Array.isArray(props.items) ? props.items : []}
        selectedIds={Array.isArray(field.value) ? field.value : undefined}
        onValueChange={(next) => field.setValue(next)}
      />
    )
  }),
  makeComponent("Button", ({ props }) => {
    const triggerAction = useTriggerAction()
    const formName = useFormName()
    return (
      <VisualButton
        label={props.label}
        variant={props.variant}
        size={props.size}
        disabled={props.disabled}
        onPress={() => void triggerAction(props.label, formName, props.action)}
      />
    )
  }),
  makeComponent("ActionBar", ({ props, renderNode }) => (
    <VisualActionBar align={props.align}>{renderChildren(props.children, renderNode)}</VisualActionBar>
  )),
  makeComponent("FollowUpBlock", ({ props }) => <VisualFollowUpBlock {...props} />),

  // Charts use the same schema for the OpenUI boundary and Bklit adapters.
  makeChart("LineChart", LazyLineChart),
  makeChart("AreaChart", LazyAreaChart),
  makeChart("BarChart", LazyBarChart),
  makeChart("ComposedChart", LazyComposedChart),
  makeChart("ScatterChart", LazyScatterChart),
  makeChart("CandlestickChart", LazyCandlestickChart),
  makeChart("LiveLineChart", LazyLiveLineChart),
  makeChart("PieChart", LazyPieChart),
  makeChart("DonutChart", LazyDonutChart),
  makeChart("RadarChart", LazyRadarChart),
  makeChart("RadialChart", LazyRadialChart),
  makeChart("RingChart", LazyRingChart),
  makeChart("Gauge", LazyGauge),
  makeChart("SunburstChart", LazySunburstChart),
  makeChart("FunnelChart", LazyFunnelChart),
  makeChart("HeatmapChart", LazyHeatmapChart),
  makeChart("SankeyChart", LazySankeyChart),
  makeChart("GanttChart", LazyGanttChart),
  makeChart("Sparkline", LazySparkline),
]

export const kikoOpenUILibrary = createLibrary({
  id: "kiko-openui",
  root: "Stack",
  components,
  componentGroups: KIKO_OPENUI_COMPONENT_GROUPS,
  actions: [...KIKO_OPENUI_ACTIONS],
  functions: [...KIKO_OPENUI_FUNCTIONS],
})
