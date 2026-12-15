import {
  createParser,
  createStore,
  enrichErrors,
  evaluate,
  evaluateRoot,
  isElementNode,
  isReactiveAssign,
  type ElementNode,
  type OpenUIError,
  type ParseResult,
} from "@openuidev/lang-core"
import {
  getKikoProtocolLibrary,
  KIKO_COMPONENT_SCHEMAS,
  VISUAL_COMPONENT_NAMES,
  type VisualComponentName,
} from "./catalog"
import { isVisualSpec, type VisualSpec } from "./patch"
import { repairOpenUIWithReport } from "./repair"

export interface VisualProblem {
  readonly path: string
  readonly message: string
}

export interface VisualVerificationSummary {
  readonly components: number
  readonly charts: number
  readonly stateKeys: readonly string[]
  readonly testedStates: number
  readonly hasQueries: boolean
}

export interface ValidateOpenUIOptions {
  readonly initialState?: Readonly<Record<string, unknown>>
}

export type OpenUIValidationResult =
  | {
      readonly ok: true
      readonly code: string
      readonly parsed: ParseResult
      readonly warnings: readonly string[]
      readonly summary: VisualVerificationSummary
    }
  | {
      readonly ok: false
      readonly problems: readonly VisualProblem[]
    }

const CHART_COMPONENT_SET = new Set<string>([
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
])

const SERIES_CHART_SET = new Set<string>(["LineChart", "AreaChart", "BarChart", "ComposedChart"])
const MAX_SIMULATED_STATES = 6

let cachedParser: ReturnType<typeof createParser> | null = null

function getParser() {
  if (!cachedParser) {
    cachedParser = createParser(getKikoProtocolLibrary().toJSONSchema())
  }
  return cachedParser
}

function isKnownComponentName(name: string): name is VisualComponentName {
  return Object.prototype.hasOwnProperty.call(KIKO_COMPONENT_SCHEMAS, name)
}

function formatSignatureHint(name: VisualComponentName): string {
  const shape = KIKO_COMPONENT_SCHEMAS[name].shape
  const params = Object.entries(shape).map(([k, schema]) =>
    schema.isOptional() ? `${k}?` : `${k}*`,
  )
  return `${name}(${params.join(", ")})`
}

/** Recursively check plain prop values (skipping nested ElementNodes) for NaN / Infinity. */
function findNonFiniteNumbers(
  value: unknown,
  path: string,
  prefix: string,
  out: VisualProblem[],
): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      out.push({
        path,
        message: `${prefix}Evaluated to ${String(value)} (non-finite number). Check division by zero or missing numeric fields.`,
      })
    }
    return
  }
  if (value === null || value === undefined || typeof value !== "object") return
  if (isElementNode(value)) return
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      findNonFiniteNumbers(value[i], `${path}[${i}]`, prefix, out)
    }
    return
  }
  for (const [k, v] of Object.entries(value)) {
    findNonFiniteNumbers(v, `${path}.${k}`, prefix, out)
  }
}

function sunburstHasPositiveValue(node: unknown, depth = 0): boolean {
  if (!node || typeof node !== "object" || depth > 12) return false
  const rec = node as { readonly value?: unknown; readonly children?: unknown }
  if (typeof rec.value === "number" && Number.isFinite(rec.value) && rec.value > 0) return true
  if (Array.isArray(rec.children)) {
    return rec.children.some((child) => sunburstHasPositiveValue(child, depth + 1))
  }
  return false
}

function hasSankeyCycle(
  links: readonly { readonly source: string; readonly target: string }[],
): boolean {
  const adj = new Map<string, string[]>()
  for (const l of links) {
    const list = adj.get(l.source) ?? []
    list.push(l.target)
    adj.set(l.source, list)
  }
  // 0 = unvisited, 1 = visiting, 2 = done
  const state = new Map<string, number>()
  const dfs = (u: string): boolean => {
    state.set(u, 1)
    for (const v of adj.get(u) ?? []) {
      const s = state.get(v) ?? 0
      if (s === 1) return true
      if (s === 0 && dfs(v)) return true
    }
    state.set(u, 2)
    return false
  }
  for (const node of adj.keys()) {
    if ((state.get(node) ?? 0) === 0 && dfs(node)) return true
  }
  return false
}

interface StateCandidate {
  readonly key: string
  readonly value: unknown
}

function collectControlStateCandidates(
  node: unknown,
  currentState: Readonly<Record<string, unknown>>,
  out: StateCandidate[],
  seen: Set<string>,
): void {
  if (out.length >= MAX_SIMULATED_STATES) return
  if (Array.isArray(node)) {
    for (const item of node) collectControlStateCandidates(item, currentState, out, seen)
    return
  }
  if (!isElementNode(node)) return
  const props = (node.props ?? {}) as Record<string, unknown>

  const addOption = (key: string, value: unknown) => {
    if (out.length >= MAX_SIMULATED_STATES) return
    if (Object.is(currentState[key], value)) return
    const sig = `${key}=${JSON.stringify(value)}`
    if (seen.has(sig)) return
    seen.add(sig)
    out.push({ key, value })
  }

  if (
    (node.typeName === "SegmentedControl" ||
      node.typeName === "Select" ||
      node.typeName === "RadioGroup") &&
    isReactiveAssign(props.value) &&
    Array.isArray(props.options)
  ) {
    for (const opt of props.options) {
      if (opt && typeof opt === "object" && typeof (opt as { value?: unknown }).value === "string") {
        addOption(props.value.target, (opt as { value: string }).value)
      }
    }
  } else if (
    node.typeName === "Tabs" &&
    isReactiveAssign(props.activeTab) &&
    Array.isArray(props.tabs)
  ) {
    for (const tab of props.tabs) {
      if (tab && typeof tab === "object" && typeof (tab as { id?: unknown }).id === "string") {
        addOption(props.activeTab.target, (tab as { id: string }).id)
      }
    }
  } else if (node.typeName === "Switch" && isReactiveAssign(props.checked)) {
    const cur = Boolean(currentState[props.checked.target])
    addOption(props.checked.target, !cur)
  }

  for (const v of Object.values(props)) {
    if (isElementNode(v) || (Array.isArray(v) && v.some((item) => isElementNode(item)))) {
      collectControlStateCandidates(v, currentState, out, seen)
    }
  }
}

function isEvaluatedAction(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { readonly steps?: unknown }).steps)
  )
}

function exprContainsQueryRef(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  if (isElementNode(value)) return false
  if (Array.isArray(value)) return value.some((item) => exprContainsQueryRef(item))
  const rec = value as Record<string, unknown>
  if (rec.k === "RuntimeRef" && rec.refType === "query") return true
  for (const v of Object.values(rec)) {
    if (exprContainsQueryRef(v)) return true
  }
  return false
}

function collectQueryDependentPaths(node: unknown, fallbackPath: string, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) collectQueryDependentPaths(node[i], `${fallbackPath}[${i}]`, out)
    return
  }
  if (!isElementNode(node)) return
  const stmtPath = node.statementId ? `/${node.statementId}` : fallbackPath
  const rawProps = (node.props ?? {}) as Record<string, unknown>
  for (const [k, v] of Object.entries(rawProps)) {
    if (isElementNode(v) || (Array.isArray(v) && v.some((item) => isElementNode(item)))) {
      collectQueryDependentPaths(v, `${stmtPath}.${k}`, out)
      continue
    }
    if (exprContainsQueryRef(v)) {
      out.add(stmtPath)
    }
  }
}

function checkSemanticInvariants(
  typeName: VisualComponentName,
  data: Record<string, unknown>,
  rawProps: Record<string, unknown>,
  stmtPath: string,
  prefix: string,
  problems: VisualProblem[],
  emptyDataProblems: VisualProblem[],
): void {
  if (typeName === "FunnelChart") {
    const stages = data.stages as readonly { readonly label: string; readonly value: number }[]
    const first = stages[0]
    if (!first || !(first.value > 0)) {
      emptyDataProblems.push({
        path: `${stmtPath}.stages[0].value`,
        message: `${prefix}FunnelChart first stage "${first?.label ?? ""}" evaluated to ${String(first?.value ?? 0)} (must be > 0 or percentages become NaN%). If computed with @Sum/@Avg, use array pluck like @Sum(rows.field) instead of @Sum(rows, "field").`,
      })
    }
    return
  }

  if (typeName === "PieChart" || typeName === "DonutChart") {
    const slices = data.data as readonly { readonly value: number }[]
    const total = slices.reduce((sum, s) => sum + Math.max(0, s.value), 0)
    if (total <= 0) {
      emptyDataProblems.push({
        path: `${stmtPath}.data`,
        message: `${prefix}${typeName} total slice value is ${total} (must be > 0 to draw slices).`,
      })
    }
    return
  }

  if (SERIES_CHART_SET.has(typeName)) {
    const rows = data.data as readonly Record<string, unknown>[]
    const xKey = data.xKey as string
    const series = data.series as readonly { readonly key: string }[]
    if (rows.length === 0) {
      emptyDataProblems.push({
        path: `${stmtPath}.data`,
        message: `${prefix}${typeName} received 0 data rows after evaluation; check your data array or @Filter condition.`,
      })
      return
    }
    const rowKeys = new Set<string>()
    for (const row of rows) {
      for (const k of Object.keys(row)) rowKeys.add(k)
    }
    if (!rowKeys.has(xKey)) {
      problems.push({
        path: `${stmtPath}.xKey`,
        message: `${prefix}${typeName} xKey "${xKey}" does not exist in any data row (available keys: ${[...rowKeys].slice(0, 8).join(", ")}).`,
      })
    }
    for (const s of series) {
      if (!rowKeys.has(s.key)) {
        problems.push({
          path: `${stmtPath}.series`,
          message: `${prefix}${typeName} series key "${s.key}" does not exist in any data row (available keys: ${[...rowKeys].slice(0, 8).join(", ")}).`,
        })
      }
    }
    return
  }

  if (typeName === "ScatterChart") {
    const rows = data.data as readonly unknown[]
    if (rows.length === 0) {
      emptyDataProblems.push({
        path: `${stmtPath}.data`,
        message: `${prefix}ScatterChart received 0 data points.`,
      })
    }
    return
  }

  if (typeName === "CandlestickChart") {
    const rows = data.data as readonly { readonly high: number; readonly low: number }[]
    if (rows.length === 0) {
      emptyDataProblems.push({
        path: `${stmtPath}.data`,
        message: `${prefix}CandlestickChart received 0 candles.`,
      })
      return
    }
    for (let i = 0; i < rows.length; i++) {
      if (rows[i]!.high < rows[i]!.low) {
        problems.push({
          path: `${stmtPath}.data[${i}]`,
          message: `${prefix}CandlestickChart candle ${i} has high (${rows[i]!.high}) < low (${rows[i]!.low}).`,
        })
        break
      }
    }
    return
  }

  if (typeName === "LiveLineChart") {
    const points = data.points as readonly unknown[]
    if (points.length === 0) {
      emptyDataProblems.push({
        path: `${stmtPath}.points`,
        message: `${prefix}LiveLineChart received 0 points.`,
      })
    }
    return
  }

  if (typeName === "RadarChart") {
    const axes = data.axes as readonly string[]
    const series = data.series as readonly { readonly label: string; readonly values: readonly number[] }[]
    for (const s of series) {
      if (s.values.length !== axes.length) {
        problems.push({
          path: `${stmtPath}.series`,
          message: `${prefix}RadarChart series "${s.label}" has ${s.values.length} values but there are ${axes.length} axes.`,
        })
        break
      }
    }
    return
  }

  if (typeName === "Gauge") {
    const min = typeof data.min === "number" ? data.min : 0
    const max = typeof data.max === "number" ? data.max : 100
    if (max <= min) {
      problems.push({
        path: `${stmtPath}.max`,
        message: `${prefix}Gauge max (${max}) must be greater than min (${min}).`,
      })
    }
    return
  }

  if (typeName === "SunburstChart") {
    if (!sunburstHasPositiveValue(data.data)) {
      problems.push({
        path: `${stmtPath}.data`,
        message: `${prefix}SunburstChart has no nodes with a positive numeric value.`,
      })
    }
    return
  }

  if (typeName === "HeatmapChart") {
    const rows = data.rows as readonly string[]
    const cols = data.cols as readonly string[]
    const values = data.values as readonly { readonly row: number; readonly col: number }[]
    for (let i = 0; i < values.length; i++) {
      const cell = values[i]!
      if (cell.row < 0 || cell.row >= rows.length || cell.col < 0 || cell.col >= cols.length) {
        problems.push({
          path: `${stmtPath}.values[${i}]`,
          message: `${prefix}HeatmapChart cell (${cell.row}, ${cell.col}) is out of bounds for ${rows.length}x${cols.length} grid.`,
        })
        break
      }
    }
    return
  }

  if (typeName === "SankeyChart") {
    const nodes = data.nodes as readonly { readonly id: string }[]
    const links = data.links as readonly { readonly source: string; readonly target: string }[]
    const nodeIds = new Set(nodes.map((n) => n.id))
    for (let i = 0; i < links.length; i++) {
      const l = links[i]!
      if (!nodeIds.has(l.source) || !nodeIds.has(l.target)) {
        problems.push({
          path: `${stmtPath}.links[${i}]`,
          message: `${prefix}SankeyChart link "${l.source}" -> "${l.target}" references an unknown node id.`,
        })
        return
      }
      if (l.source === l.target) {
        problems.push({
          path: `${stmtPath}.links[${i}]`,
          message: `${prefix}SankeyChart link "${l.source}" -> "${l.target}" cannot self-loop.`,
        })
        return
      }
    }
    if (hasSankeyCycle(links)) {
      problems.push({
        path: `${stmtPath}.links`,
        message: `${prefix}SankeyChart links contain a cycle; Sankey flows must be acyclic (DAG).`,
      })
    }
    return
  }

  if (typeName === "GanttChart") {
    const tasks = data.tasks as readonly { readonly label: string; readonly start: number; readonly end: number }[]
    for (let i = 0; i < tasks.length; i++) {
      const t = tasks[i]!
      if (t.end < t.start) {
        problems.push({
          path: `${stmtPath}.tasks[${i}]`,
          message: `${prefix}GanttChart task "${t.label}" has end (${t.end}) < start (${t.start}).`,
        })
        break
      }
    }
    return
  }

  if (typeName === "DataTable") {
    const columns = data.columns as readonly { readonly key: string }[]
    const rows = data.rows as readonly Record<string, unknown>[]
    if (columns.length === 0) {
      problems.push({
        path: `${stmtPath}.columns`,
        message: `${prefix}DataTable must define at least 1 column.`,
      })
      return
    }
    if (rows.length > 0) {
      const rowKeys = new Set<string>()
      for (const row of rows) {
        for (const k of Object.keys(row)) rowKeys.add(k)
      }
      const anyMatch = columns.some((c) => rowKeys.has(c.key))
      if (!anyMatch) {
        problems.push({
          path: `${stmtPath}.columns`,
          message: `${prefix}DataTable column keys (${columns.map((c) => c.key).join(", ")}) do not match any row keys (${[...rowKeys].slice(0, 8).join(", ")}).`,
        })
      }
    }
    return
  }

  if (typeName === "ComparisonCard") {
    const columns = data.columns as readonly string[]
    const rows = data.rows as readonly { readonly label: string; readonly values: readonly unknown[] }[]
    for (let i = 0; i < rows.length; i++) {
      if (rows[i]!.values.length !== columns.length) {
        problems.push({
          path: `${stmtPath}.rows[${i}].values`,
          message: `${prefix}ComparisonCard row "${rows[i]!.label}" has ${rows[i]!.values.length} values for ${columns.length} columns.`,
        })
        break
      }
    }
    return
  }

  if (typeName === "Tabs") {
    const tabs = data.tabs as readonly { readonly id: string }[]
    const tabIds = new Set(tabs.map((t) => t.id))
    const rawChildren = Array.isArray(rawProps.children)
      ? rawProps.children
      : rawProps.children
        ? [rawProps.children]
        : []
    for (const child of rawChildren) {
      if (isElementNode(child) && child.typeName === "TabPanel") {
        const panelTabId = (child.props as Record<string, unknown> | undefined)?.tabId
        if (typeof panelTabId === "string" && !tabIds.has(panelTabId)) {
          problems.push({
            path: child.statementId ? `/${child.statementId}.tabId` : `${stmtPath}.children`,
            message: `${prefix}TabPanel tabId "${panelTabId}" does not match any Tabs id (${[...tabIds].join(", ")}).`,
          })
        }
      }
    }
  }
}

/**
 * Evaluate the parsed OpenUI tree with the same runtime evaluator used in the browser,
 * verifying every component's evaluated props against KIKO_COMPONENT_SCHEMAS, checking
 * semantic invariants across all 19 charts/tables/tabs, and simulating interactive
 * $state transitions so filter clicks can't break the visual either.
 */
function verifyEvaluatedTree(
  parsed: ParseResult,
  initialState?: Readonly<Record<string, unknown>>,
): {
  readonly problems: readonly VisualProblem[]
  readonly warnings: readonly string[]
  readonly summary: VisualVerificationSummary
} {
  const lib = getKikoProtocolLibrary()
  const schema = lib.toJSONSchema()
  const functions = Object.fromEntries(
    Object.entries(schema.functions ?? {}).flatMap(([name, s]) => {
      const fn = lib.functions?.[name]?.fn
      return fn ? [[name, { ...s, fn }]] : []
    }),
  )
  const stateDecls =
    (parsed as { readonly stateDeclarations?: Record<string, unknown> }).stateDeclarations ?? {}

  const queryStatements =
    (
      parsed as {
        readonly queryStatements?: readonly {
          readonly statementId: string
          readonly defaultsAST?: unknown
        }[]
      }
    ).queryStatements ?? []
  const hasQueries = queryStatements.length > 0
  const queryDependentPaths = new Set<string>()
  if (hasQueries && parsed.root) {
    collectQueryDependentPaths(parsed.root, "/root", queryDependentPaths)
  }

  const evaluatePass = (
    overrideState: Readonly<Record<string, unknown>>,
    prefix: string,
  ): {
    readonly evaluated: ElementNode | null
    readonly problems: VisualProblem[]
    readonly emptyDataProblems: VisualProblem[]
    readonly components: number
    readonly charts: number
    readonly snapshot: Record<string, unknown>
  } => {
    const store = createStore()
    store.initialize(stateDecls, { ...initialState, ...overrideState })
    const queryDefaults = new Map<string, unknown>()
    const baseCtx = {
      getState: (k: string) => store.get(k),
      resolveRef: (name: string) => queryDefaults.get(name),
      functions,
      actions: schema.actions,
    }

    for (const qs of queryStatements) {
      if (qs.defaultsAST) {
        try {
          queryDefaults.set(qs.statementId, evaluate(qs.defaultsAST as never, baseCtx as never))
        } catch {
          queryDefaults.set(qs.statementId, undefined)
        }
      }
    }

    const runtimeErrors: OpenUIError[] = []
    let evaluated: ElementNode | null = null
    try {
      evaluated = evaluateRoot(parsed, {
        ctx: baseCtx as never,
        library: lib,
        store,
        errors: runtimeErrors,
      } as never)
    } catch (err) {
      return {
        evaluated: null,
        problems: [
          {
            path: "/root",
            message: `${prefix}OpenUI runtime evaluation threw: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        emptyDataProblems: [],
        components: 0,
        charts: 0,
        snapshot: { ...stateDecls, ...initialState, ...overrideState },
      }
    }

    const problems: VisualProblem[] = []
    const emptyDataProblems: VisualProblem[] = []
    for (const err of runtimeErrors) {
      if (err.severity === "warning") continue
      problems.push({
        path: err.statementId ? `/${err.statementId}` : "/runtime",
        message: `${prefix}${err.message}`,
      })
    }

    if (!evaluated) {
      problems.push({
        path: "/root",
        message: `${prefix}OpenUI root evaluated to empty/null; ensure \`root\` renders a valid component.`,
      })
      return {
        evaluated: null,
        problems,
        emptyDataProblems,
        components: 0,
        charts: 0,
        snapshot: { ...stateDecls, ...initialState, ...overrideState },
      }
    }

    let components = 0
    let charts = 0

    const visit = (node: unknown, fallbackPath: string): void => {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) visit(node[i], `${fallbackPath}[${i}]`)
        return
      }
      if (!isElementNode(node)) return

      components++
      const typeName = node.typeName
      const stmtPath = node.statementId ? `/${node.statementId}` : fallbackPath
      const rawProps = (node.props ?? {}) as Record<string, unknown>
      const nodeDependsOnQuery = queryDependentPaths.has(stmtPath)

      if (CHART_COMPONENT_SET.has(typeName)) charts++

      findNonFiniteNumbers(rawProps, stmtPath, prefix, problems)

      if (isKnownComponentName(typeName)) {
        const normalized: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(rawProps)) {
          if (v === null || v === undefined) continue
          if (isReactiveAssign(v)) {
            const resolved = store.get(v.target)
            if (resolved !== null && resolved !== undefined) normalized[k] = resolved
            continue
          }
          if (k === "action" && isEvaluatedAction(v)) continue
          if (k === "items" && Array.isArray(v)) {
            normalized[k] = v.map((item) => {
              if (
                item &&
                typeof item === "object" &&
                "action" in item &&
                isEvaluatedAction((item as { readonly action?: unknown }).action)
              ) {
                const { action: _action, ...rest } = item as Record<string, unknown>
                return rest
              }
              return item
            })
            continue
          }
          normalized[k] = v
        }

        const parsedProps = KIKO_COMPONENT_SCHEMAS[typeName].safeParse(normalized)
        if (!parsedProps.success) {
          for (const issue of parsedProps.error.issues) {
            if (nodeDependsOnQuery && issue.code === "too_small") continue
            const fieldPath = issue.path.length ? `.${issue.path.join(".")}` : ""
            problems.push({
              path: `${stmtPath}${fieldPath}`,
              message: `${prefix}${typeName}${fieldPath}: ${issue.message} — expected ${formatSignatureHint(typeName)}`,
            })
          }
        } else if (!nodeDependsOnQuery) {
          checkSemanticInvariants(
            typeName,
            parsedProps.data as Record<string, unknown>,
            rawProps,
            stmtPath,
            prefix,
            problems,
            emptyDataProblems,
          )
        }
      }

      for (const [k, v] of Object.entries(rawProps)) {
        if (isElementNode(v) || (Array.isArray(v) && v.some((item) => isElementNode(item)))) {
          visit(v, `${stmtPath}.${k}`)
        }
      }
    }

    visit(evaluated, "/root")

    return {
      evaluated,
      problems,
      emptyDataProblems,
      components,
      charts,
      snapshot: { ...stateDecls, ...initialState, ...overrideState },
    }
  }

  // Pass 1: Initial state
  const initialPass = evaluatePass({}, "")
  const allProblems = [...initialPass.problems, ...initialPass.emptyDataProblems]
  const evalWarnings: string[] = []
  let testedStates = 1

  // Pass 2: Simulate interactive control state transitions (SegmentedControl, Select, RadioGroup, Tabs, Switch)
  if (allProblems.length === 0 && initialPass.evaluated && !hasQueries) {
    const candidates: StateCandidate[] = []
    collectControlStateCandidates(initialPass.evaluated, initialPass.snapshot, candidates, new Set())
    const grouped = new Map<string, StateCandidate[]>()
    for (const candidate of candidates) {
      const list = grouped.get(candidate.key) ?? []
      list.push(candidate)
      grouped.set(candidate.key, list)
    }

    for (const group of grouped.values()) {
      const groupResults = group.map((candidate) => {
        testedStates++
        return evaluatePass(
          { [candidate.key]: candidate.value },
          `When ${candidate.key} = ${JSON.stringify(candidate.value)}: `,
        )
      })
      for (const pass of groupResults) {
        allProblems.push(...pass.problems)
      }
      const anyNonEmpty = groupResults.some((pass) => pass.emptyDataProblems.length === 0)
      if (anyNonEmpty) {
        for (const pass of groupResults) {
          for (const emptyProb of pass.emptyDataProblems) {
            evalWarnings.push(emptyProb.message)
          }
        }
      } else {
        for (const pass of groupResults) {
          allProblems.push(...pass.emptyDataProblems)
        }
      }
      if (allProblems.length >= 6) break
    }
  }

  return {
    problems: allProblems,
    warnings: evalWarnings,
    summary: {
      components: initialPass.components,
      charts: initialPass.charts,
      stateKeys: Object.keys(stateDecls),
      testedStates,
      hasQueries,
    },
  }
}

/**
 * Validate an OpenUI Lang program against Kiko's component library schema AND
 * evaluate the reactive tree (including interactive state transitions) to catch
 * silent runtime/data bugs before publishing to the user.
 */
export function validateOpenUI(
  raw: unknown,
  options?: ValidateOpenUIOptions,
): OpenUIValidationResult {
  if (typeof raw !== "string" || !raw.trim()) {
    return {
      ok: false,
      problems: [{ path: "/code", message: "OpenUI program must be a non-empty string." }],
    }
  }

  const report = repairOpenUIWithReport(raw)
  const code = report.code
  if (!code) {
    return {
      ok: false,
      problems: [{ path: "/code", message: "OpenUI program must be a non-empty string." }],
    }
  }
  const lib = getKikoProtocolLibrary()
  const parsed = getParser().parse(code)
  const errors = parsed.meta.errors ?? []
  const rawFatal = errors.filter((e) => e.severity !== "warning")
  const fatal =
    rawFatal.length > 0
      ? enrichErrors(rawFatal, lib.toJSONSchema(), VISUAL_COMPONENT_NAMES)
      : []
  const warnings = errors.filter((e) => e.severity === "warning").map((e) => e.message)

  // Reject when dangling-reference pruning removed the only children of a titleless root layout.
  if (report.emptiedArrays > 0 && parsed.root && typeof parsed.root === "object") {
    const rootNode = parsed.root as { readonly props?: Record<string, unknown> }
    const rootChildren = rootNode.props?.children
    const rootTitle = rootNode.props?.title
    if (Array.isArray(rootChildren) && rootChildren.length === 0 && !rootTitle) {
      const uniqueRefs = [...new Set(report.prunedRefs)]
      return {
        ok: false,
        problems: uniqueRefs.map((name) => ({
          path: "/code",
          message: `Unresolved reference "${name}" in OpenUI program; define it before use.`,
        })),
      }
    }
  }

  const incompleteProblems: VisualProblem[] = []
  if (parsed.meta.incomplete) {
    incompleteProblems.push({
      path: "/code",
      message: "OpenUI program is incomplete (truncated); finish the program before rendering.",
    })
  }
  for (const name of parsed.meta.unresolved ?? []) {
    incompleteProblems.push({
      path: "/code",
      message: `Unresolved reference "${name}" in OpenUI program; define it before use.`,
    })
  }
  if (incompleteProblems.length > 0) {
    return {
      ok: false,
      problems: [
        ...fatal.map((e) => ({
          path: e.statementId ? `/${e.statementId}` : "/code",
          message: e.message,
        })),
        ...incompleteProblems,
      ],
    }
  }

  if (!parsed.root && fatal.length === 0) {
    return {
      ok: false,
      problems: [
        {
          path: "/root",
          message:
            'OpenUI program has no root statement. Start with `root = Stack([...])` or `root = Card(...)`.',
        },
      ],
    }
  }

  if (fatal.length > 0) {
    return {
      ok: false,
      problems: fatal.map((e) => ({
        path: e.statementId ? `/${e.statementId}` : "/code",
        message: e.message,
      })),
    }
  }

  // Runtime tree evaluation + schema, semantic, and interactive state verification.
  const verification = verifyEvaluatedTree(parsed, options?.initialState)
  if (verification.problems.length > 0) {
    return {
      ok: false,
      problems: verification.problems,
    }
  }

  return {
    ok: true,
    code,
    parsed,
    warnings: [...warnings, ...verification.warnings],
    summary: verification.summary,
  }
}

export interface InlineVisualParseResult {
  readonly openui?: string
  readonly legacySpec?: VisualSpec
  readonly error?: string
}

/**
 * Inspect an inline fenced code block (```openui, ```openui-lang, or historical ```visual JSON).
 */
export function parseInlineVisualBlock(raw: string, language = "openui"): InlineVisualParseResult {
  const trimmed = raw.trim()
  if (!trimmed) return {}

  const lower = language.toLowerCase()
  if (lower.startsWith("openui") || !trimmed.startsWith("{")) {
    return { openui: trimmed }
  }

  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isVisualSpec(parsed)) return { legacySpec: parsed }
    return { error: "Legacy visual JSON is missing root or elements." }
  } catch {
    return { openui: trimmed }
  }
}

export {
  isOpenUICode,
  isVisualSpec,
  mergeOpenUI,
  type VisualDocument,
  type VisualElement,
  type VisualSpec,
  type VisualSpecPatch,
  type VisualStatePatch,
} from "./patch"
export { repairOpenUI, type RepairOpenUIOptions } from "./repair"
