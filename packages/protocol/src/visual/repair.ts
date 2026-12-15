import { KIKO_COMPONENT_SCHEMAS } from "./catalog"

export interface RepairOpenUIOptions {
  /** True while tokens are still streaming; drops trailing incomplete statements instead of synthesizing root. */
  readonly streaming?: boolean
}

interface ParsedStatement {
  readonly id: string | null
  readonly rhs: string
  readonly raw: string
}

const KNOWN_COMPONENTS = new Set<string>(Object.keys(KIKO_COMPONENT_SCHEMAS))

const PARAM_COUNTS: Readonly<Record<string, number>> = Object.fromEntries(
  Object.entries(KIKO_COMPONENT_SCHEMAS).map(([name, schema]) => [
    name,
    Object.keys(schema.shape).length,
  ]),
)

/** Index of the `children` (array of child nodes) positional parameter for container components. */
const CHILDREN_ARG_INDEX: Readonly<Record<string, number>> = {
  Card: 0,
  Stack: 0,
  Grid: 0,
  Split: 0,
  Carousel: 0,
  ActionBar: 0,
  Tabs: 1,
  TabPanel: 1,
  Accordion: 1,
  Form: 1,
  StatusCard: 5,
}

/** Component names LLMs commonly invent mapped to real catalog components. */
const COMPONENT_ALIASES: Readonly<Record<string, { readonly target: string; readonly transformArgs?: (args: string[]) => string[] }>> = {
  Row: {
    target: "Stack",
    transformArgs: (args) => [args[0] ?? "[]", '"horizontal"', ...(args.slice(1))],
  },
  HStack: {
    target: "Stack",
    transformArgs: (args) => [args[0] ?? "[]", '"horizontal"', ...(args.slice(1))],
  },
  Column: {
    target: "Stack",
    transformArgs: (args) => [args[0] ?? "[]", '"vertical"', ...(args.slice(1))],
  },
  Col: {
    target: "Stack",
    transformArgs: (args) => [args[0] ?? "[]", '"vertical"', ...(args.slice(1))],
  },
  VStack: {
    target: "Stack",
    transformArgs: (args) => [args[0] ?? "[]", '"vertical"', ...(args.slice(1))],
  },
  Box: { target: "Card" },
  Container: { target: "Card" },
  Panel: { target: "Card" },
  Section: { target: "Card" },
  Heading: {
    target: "SectionHeader",
  },
  Title: {
    target: "SectionHeader",
  },
  Alert: {
    target: "Callout",
    transformArgs: (args) => (args.length === 1 ? ["null", args[0]!] : args),
  },
  Notice: {
    target: "Callout",
    transformArgs: (args) => (args.length === 1 ? ["null", args[0]!] : args),
  },
  Banner: {
    target: "Callout",
    transformArgs: (args) => (args.length === 1 ? ["null", args[0]!] : args),
  },
  Metric: { target: "AnimatedMetric" },
  HeroMetric: { target: "AnimatedMetric" },
  KPI: { target: "AnimatedMetric" },
  Kpi: { target: "AnimatedMetric" },
  KpiCard: { target: "AnimatedMetric" },
  Stat: { target: "AnimatedMetric" },
  Stats: { target: "StatGrid" },
  MetricGrid: { target: "StatGrid" },
  Table: { target: "DataTable" },
  List: { target: "ListBlock" },
  Pill: { target: "Badge" },
  Chip: { target: "Badge" },
  Tag: { target: "Badge" },
  Tags: { target: "TagList" },
  Input: { target: "TextInput" },
  Toggle: { target: "Switch" },
  Progress: { target: "ProgressBar" },
  Markdown: { target: "MarkdownText" },
  Code: { target: "CodeSnippet" },
  CodeBlock: { target: "CodeSnippet" },
  Steps: { target: "StepPipeline" },
  Stepper: { target: "StepPipeline" },
  Spacer: { target: "Divider", transformArgs: () => [] },
}

const RESERVED_CALLS = new Set(["Query", "Mutation"])
const AGGREGATE_PLUCK_FNS = new Set(["Sum", "Avg", "Min", "Max"])
const FUNCTION_ALIASES: Readonly<Record<string, string>> = {
  Length: "Count",
  Size: "Count",
  Mean: "Avg",
  Average: "Avg",
  Percentage: "Percent",
  Currency: "FormatCurrency",
  Bytes: "FormatBytes",
}
const MATH_METHOD_ALIASES: Readonly<Record<string, string>> = {
  round: "Round",
  floor: "Floor",
  ceil: "Ceil",
  abs: "Abs",
}
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const STRING_LITERAL_RE = /^"(?:\\.|[^"\\])*"$|^'(?:\\.|[^'\\])*'$/
const COMPONENT_CALL_RE = /^([A-Z][A-Za-z0-9_]*)\s*\(([\s\S]*)\)$/
const FENCE_WRAPPER_RE = /^\s*(?:`{3,}|~{3,})[ \t]*(?:openui(?:-lang)?)?[ \t]*\r?\n([\s\S]*?)(?:\r?\n[ \t]*(?:`{3,}|~{3,})[ \t]*)?$/i

/**
 * Rewrite invented `@` function aliases (`@Length` -> `@Count`, `@Mean` -> `@Avg`, etc.)
 * and JS `Math.round/floor/ceil/abs(...)` -> `@Round/@Floor/@Ceil/@Abs(...)` outside strings.
 */
function rewriteFunctionAliases(source: string): string {
  let out = ""
  let quote: string | null = null
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    if (quote) {
      out += ch
      if (ch === "\\" && i + 1 < source.length) {
        out += source[++i]!
      } else if (ch === quote) {
        quote = null
      }
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      i++
      continue
    }
    if (ch === "@") {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(\s*\()/.exec(source.slice(i + 1))
      if (m && FUNCTION_ALIASES[m[1]!]) {
        out += `@${FUNCTION_ALIASES[m[1]!]!}${m[2]!}`
        i += 1 + m[0].length
        continue
      }
    }
    if (ch === "M" && source.startsWith("Math.", i)) {
      const prev = i > 0 ? source[i - 1]! : ""
      if (!/[A-Za-z0-9_$]/.test(prev)) {
        const m = /^Math\.(round|floor|ceil|abs)(\s*\()/.exec(source.slice(i))
        if (m && MATH_METHOD_ALIASES[m[1]!]) {
          out += `@${MATH_METHOD_ALIASES[m[1]!]!}${m[2]!}`
          i += m[0].length
          continue
        }
      }
    }
    out += ch
    i++
  }
  return out
}

/**
 * Rewrite 2-argument aggregate calls `@Sum(expr, "field")` -> `@Sum(expr.field)`
 * (and same for `@Avg`, `@Min`, `@Max`). `@openuidev/lang-core` aggregates only
 * accept a flat `number[]` and silently ignore a 2nd field-name arg (returning 0).
 */
function rewriteAggregateFieldCalls(source: string): string {
  let out = ""
  let quote: string | null = null
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    if (quote) {
      out += ch
      if (ch === "\\" && i + 1 < source.length) {
        out += source[++i]!
      } else if (ch === quote) {
        quote = null
      }
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      i++
      continue
    }
    if (ch === "@") {
      const rest = source.slice(i + 1)
      const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(rest)
      if (nameMatch && AGGREGATE_PLUCK_FNS.has(nameMatch[1]!)) {
        const fnName = nameMatch[1]!
        const openIdx = i + 1 + nameMatch[0].length - 1
        let depth = 0
        let innerQuote: string | null = null
        let closeIdx = -1
        for (let j = openIdx; j < source.length; j++) {
          const c = source[j]!
          if (innerQuote) {
            if (c === "\\") {
              j++
              continue
            }
            if (c === innerQuote) innerQuote = null
            continue
          }
          if (c === '"' || c === "'") {
            innerQuote = c
            continue
          }
          if (c === "(") depth++
          else if (c === ")") {
            depth--
            if (depth === 0) {
              closeIdx = j
              break
            }
          }
        }
        if (closeIdx > openIdx) {
          const inner = rewriteAggregateFieldCalls(source.slice(openIdx + 1, closeIdx))
          const args = splitTopLevel(inner)
          if (args.length === 2 && isStringLiteral(args[1]!)) {
            const rawField = args[1]!.trim().slice(1, -1)
            if (IDENT_RE.test(rawField)) {
              const target = args[0]!.trim()
              const safeTarget =
                /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(target) ||
                /^(?:@[A-Za-z_][A-Za-z0-9_]*\([\s\S]*\)|\([\s\S]*\))$/.test(target)
                  ? target
                  : `(${target})`
              out += `@${fnName}(${safeTarget}.${rawField})`
              i = closeIdx + 1
              continue
            }
          }
          out += `@${fnName}(${inner})`
          i = closeIdx + 1
          continue
        }
      }
    }
    out += ch
    i++
  }
  return out
}

function isStringLiteral(expr: string): boolean {
  return STRING_LITERAL_RE.test(expr.trim())
}

function isArrayLiteral(expr: string): boolean {
  const t = expr.trim()
  return t.startsWith("[") && t.endsWith("]")
}

function isBalanced(text: string): boolean {
  let depthParen = 0
  let depthBracket = 0
  let depthBrace = 0
  let quote: string | null = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote) {
      if (ch === "\\") {
        i++
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === "(") depthParen++
    else if (ch === ")") depthParen--
    else if (ch === "[") depthBracket++
    else if (ch === "]") depthBracket--
    else if (ch === "{") depthBrace++
    else if (ch === "}") depthBrace--
    if (depthParen < 0 || depthBracket < 0 || depthBrace < 0) return false
  }
  return quote === null && depthParen === 0 && depthBracket === 0 && depthBrace === 0
}

/** Split a comma-separated argument or array body at top-level depth 0. */
function splitTopLevel(source: string): string[] {
  const parts: string[] = []
  let depthParen = 0
  let depthBracket = 0
  let depthBrace = 0
  let quote: string | null = null
  let start = 0

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!
    if (quote) {
      if (ch === "\\") {
        i++
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === "(") depthParen++
    else if (ch === ")") depthParen--
    else if (ch === "[") depthBracket++
    else if (ch === "]") depthBracket--
    else if (ch === "{") depthBrace++
    else if (ch === "}") depthBrace--
    else if (ch === "," && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      parts.push(source.slice(start, i).trim())
      start = i + 1
    }
  }
  const tail = source.slice(start).trim()
  if (tail.length > 0 || parts.length > 0) parts.push(tail)
  return parts.filter((part, idx, arr) => !(idx === arr.length - 1 && part === ""))
}

/** Strip `// ...` line comments outside single/double-quoted strings while preserving line breaks. */
function stripLineComments(source: string): string {
  let out = ""
  let quote: string | null = null
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!
    if (quote) {
      out += ch
      if (ch === "\\" && i + 1 < source.length) {
        out += source[++i]!
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      continue
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i++
      if (i < source.length) out += source[i]!
      continue
    }
    out += ch
  }
  return out
}

/** Strip quoted string literals and object property keys so identifier scans only see value references. */
function stripLiteralsAndKeys(expr: string): string {
  let out = ""
  let quote: string | null = null
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!
    if (quote) {
      if (ch === "\\" && i + 1 < expr.length) {
        i++
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += " "
      continue
    }
    out += ch
  }
  // Remove object literal property keys (`{ key: value }` or `, key: value`), leaving ternary `:` intact.
  return out.replace(/([{,]\s*)[A-Za-z_][A-Za-z0-9_]*(\s*:)/g, "$1 $2")
}

/** Split OpenUI source into logical top-level statements (respecting multiline brackets/strings/conditionals). */
function splitStatements(source: string): string[] {
  const lines = source.split(/\r?\n/)
  const out: string[] = []
  let current: string[] = []
  let depthParen = 0
  let depthBracket = 0
  let depthBrace = 0
  let quote: string | null = null

  const scan = (line: string) => {
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!
      if (quote) {
        if (ch === "\\") {
          i++
          continue
        }
        if (ch === quote) quote = null
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        continue
      }
      if (ch === "(") depthParen++
      else if (ch === ")") depthParen--
      else if (ch === "[") depthBracket++
      else if (ch === "]") depthBracket--
      else if (ch === "{") depthBrace++
      else if (ch === "}") depthBrace--
    }
  }

  const nextNonEmptyTrimmed = (fromIndex: number): string => {
    for (let j = fromIndex + 1; j < lines.length; j++) {
      const t = lines[j]!.trim()
      if (t) return t
    }
    return ""
  }

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]!
    const trimmed = rawLine.trim()
    if (current.length === 0) {
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#")) continue
    }
    current.push(rawLine)
    scan(rawLine)
    if (quote === null && depthParen <= 0 && depthBracket <= 0 && depthBrace <= 0) {
      const next = nextNonEmptyTrimmed(idx)
      // Preserve multiline ternary conditionals (`cond\n  ? a\n  : b`) inside the same statement.
      if (next.startsWith("?") || next.startsWith(":")) continue
      out.push(current.join("\n").trim().replace(/;+$/, ""))
      current = []
      depthParen = 0
      depthBracket = 0
      depthBrace = 0
    }
  }

  if (current.length > 0) {
    out.push(current.join("\n").trim())
  }
  return out
}

function parseStatement(raw: string): ParsedStatement {
  const match = /^(\$?[A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/.exec(raw)
  if (!match) return { id: null, rhs: raw, raw }
  return { id: match[1]!, rhs: match[2]!.trim(), raw }
}

function isLikelyComponentExpr(expr: string, componentIds: ReadonlySet<string>): boolean {
  const trimmed = expr.trim()
  if (COMPONENT_CALL_RE.test(trimmed)) return true
  return IDENT_RE.test(trimmed) && componentIds.has(trimmed)
}

function unwrapSingleElementArray(expr: string): string {
  const trimmed = expr.trim()
  if (!isArrayLiteral(trimmed)) return expr
  const inner = trimmed.slice(1, -1).trim()
  if (!inner) return expr
  const items = splitTopLevel(inner)
  return items.length === 1 ? items[0]! : expr
}

interface RewriteTracker {
  readonly prunedRefs: string[]
  emptiedArrays: number
}

function rewriteExpression(
  expr: string,
  declaredIds: ReadonlySet<string>,
  componentIds: ReadonlySet<string>,
  pruneDanglingRefs: boolean,
  tracker: RewriteTracker,
): string {
  const trimmed = expr.trim()
  if (!trimmed) return trimmed

  if (isArrayLiteral(trimmed)) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return "[]"
    const rawItems = splitTopLevel(inner).map((item) =>
      rewriteExpression(item, declaredIds, componentIds, pruneDanglingRefs, tracker),
    )
    let prunedHere = 0
    const items = rawItems.filter((item) => {
      if (!pruneDanglingRefs) return true
      // Drop dangling plain identifiers (e.g. an undefined child ref) so valid siblings still render.
      if (IDENT_RE.test(item) && item !== "true" && item !== "false" && item !== "null" && !declaredIds.has(item)) {
        tracker.prunedRefs.push(item)
        prunedHere++
        return false
      }
      return true
    })
    if (prunedHere > 0 && items.length === 0) {
      tracker.emptiedArrays++
    }
    return `[${items.join(", ")}]`
  }

  const callMatch = COMPONENT_CALL_RE.exec(trimmed)
  if (!callMatch) return trimmed

  const rawName = callMatch[1]!
  const rawBody = callMatch[2]!
  if (!isBalanced(`(${rawBody})`)) return trimmed

  if (RESERVED_CALLS.has(rawName)) return trimmed

  let name = rawName
  let args = splitTopLevel(rawBody).map((arg) =>
    rewriteExpression(arg, declaredIds, componentIds, pruneDanglingRefs, tracker),
  )

  const alias = COMPONENT_ALIASES[rawName]
  if (alias && !KNOWN_COMPONENTS.has(rawName)) {
    name = alias.target
    if (alias.transformArgs) args = alias.transformArgs(args)
  }

  if (!KNOWN_COMPONENTS.has(name)) {
    return `${name}(${args.join(", ")})`
  }

  // Fix common reversed positional args:
  // 1. Card("Title", [children], ...) -> Card([children], "Title", ...)
  if (
    name === "Card" &&
    args.length >= 2 &&
    isStringLiteral(args[0]!) &&
    (isArrayLiteral(args[1]!) || isLikelyComponentExpr(args[1]!, componentIds))
  ) {
    const [title, children, ...rest] = args
    args = [children!, title!, ...rest]
  }

  // 2. Accordion([children], "Title", ...) -> Accordion("Title", [children], ...)
  if (
    name === "Accordion" &&
    args.length >= 2 &&
    (isArrayLiteral(args[0]!) || isLikelyComponentExpr(args[0]!, componentIds)) &&
    isStringLiteral(args[1]!)
  ) {
    const [children, title, ...rest] = args
    args = [title!, children!, ...rest]
  }

  // 3. TabPanel([children], "tabId") -> TabPanel("tabId", [children])
  if (
    name === "TabPanel" &&
    args.length >= 2 &&
    (isArrayLiteral(args[0]!) || isLikelyComponentExpr(args[0]!, componentIds)) &&
    isStringLiteral(args[1]!)
  ) {
    const [children, tabId, ...rest] = args
    args = [tabId!, children!, ...rest]
  }

  // 4. Wrap bare single child passed to a `children` array slot (e.g. ActionBar(Button(...)) -> ActionBar([Button(...)])).
  const childrenIdx = CHILDREN_ARG_INDEX[name]
  if (childrenIdx !== undefined && args.length > childrenIdx) {
    const childArg = args[childrenIdx]!
    if (
      childArg !== "null" &&
      !isArrayLiteral(childArg) &&
      isLikelyComponentExpr(childArg, componentIds)
    ) {
      args[childrenIdx] = `[${childArg}]`
    }
  }

  // 5. Unwrap 1-element array passed to singular FormControl.child slot.
  if (name === "FormControl" && args.length >= 2 && isArrayLiteral(args[1]!)) {
    args[1] = unwrapSingleElementArray(args[1]!)
  }

  // 6. Drop excess trailing positional arguments beyond the component's schema arity.
  const maxArgs = PARAM_COUNTS[name]
  if (maxArgs !== undefined && args.length > maxArgs) {
    args = args.slice(0, maxArgs)
  }

  return `${name}(${args.join(", ")})`
}

/**
 * Deterministically normalize and repair common LLM OpenUI Lang mistakes before parsing/rendering:
 * - Unwraps accidental markdown fences and stray semicolons/comments
 * - Maps aliased component names (Heading, Alert, Metric, Row, Column, Table, Pill, etc.)
 * - Fixes reversed positional arguments (Card/Accordion/TabPanel)
 * - Wraps bare child components in `[...]` for container `children` slots (e.g. `ActionBar(Button(...))`)
 * - Unwraps single-element arrays passed to singular `FormControl.child`
 * - Drops excess trailing arguments and dangling child references
 * - Synthesizes `root = ...` when omitted (non-streaming)
 * - Drops trailing incomplete statements while streaming
 */
export interface RepairOpenUIReport {
  readonly code: string
  readonly prunedRefs: readonly string[]
  readonly emptiedArrays: number
}

export function repairOpenUIWithReport(raw: string, options: RepairOpenUIOptions = {}): RepairOpenUIReport {
  const empty: RepairOpenUIReport = { code: "", prunedRefs: [], emptiedArrays: 0 }
  if (typeof raw !== "string") return empty
  let source = raw.trim()
  if (!source) return empty

  // Unwrap accidental ```openui ... ``` wrapper if passed into a tool call.
  const fenced = FENCE_WRAPPER_RE.exec(source)
  if (fenced) source = fenced[1]!.trim()

  // Strip line comments outside quoted strings before statement splitting or call rebuilding.
  source = stripLineComments(source)

  // Normalize common invented function aliases (`@Mean`, `@Length`, `Math.round`, etc.).
  source = rewriteFunctionAliases(source)

  // Rewrite 2-arg aggregate calls `@Sum(rows, "field")` -> `@Sum(rows.field)` (same for Avg/Min/Max).
  source = rewriteAggregateFieldCalls(source)

  const rawStatements = splitStatements(source)
  if (rawStatements.length === 0) return empty

  const streaming = Boolean(options.streaming)
  const completeStatements = streaming
    ? rawStatements.filter((stmt, idx) => {
        if (idx < rawStatements.length - 1) return true
        return isBalanced(stmt) && !/^(\$?[A-Za-z_][A-Za-z0-9_]*)\s*=\s*$/.test(stmt)
      })
    : rawStatements

  if (completeStatements.length === 0) return empty

  const parsed = completeStatements.map(parseStatement)
  const declaredIds = new Set<string>()
  const componentIds = new Set<string>()

  for (const stmt of parsed) {
    if (!stmt.id) continue
    declaredIds.add(stmt.id)
    const call = COMPONENT_CALL_RE.exec(stmt.rhs)
    if (call && !RESERVED_CALLS.has(call[1]!)) {
      componentIds.add(stmt.id)
    }
  }

  const pruneDangling = !streaming
  const tracker: RewriteTracker = { prunedRefs: [], emptiedArrays: 0 }
  const rewrittenLines: string[] = []
  let hasRoot = false

  for (const stmt of parsed) {
    if (!stmt.id) {
      // Bare top-level component expression with no assignment (e.g. `Card([...], "Title")`).
      const fixed = rewriteExpression(stmt.rhs, declaredIds, componentIds, pruneDangling, tracker)
      if (!hasRoot && COMPONENT_CALL_RE.test(fixed)) {
        rewrittenLines.push(`root = ${fixed}`)
        hasRoot = true
      }
      continue
    }
    if (stmt.id === "root") hasRoot = true
    const fixedRhs = rewriteExpression(stmt.rhs, declaredIds, componentIds, pruneDangling, tracker)
    rewrittenLines.push(`${stmt.id} = ${fixedRhs}`)
  }

  if (!hasRoot && !streaming && componentIds.size > 0) {
    // Collect component statements not referenced by any other statement as the synthesized root.
    // Ignore quoted strings, object keys, and self-references so e.g. `"Sales chart"` never hides `chart`.
    const referenced = new Set<string>()
    for (const line of rewrittenLines) {
      const stmt = parseStatement(line)
      const cleanedRhs = stripLiteralsAndKeys(stmt.rhs)
      for (const id of componentIds) {
        if (stmt.id === id) continue
        if (new RegExp(`\\b${id}\\b`).test(cleanedRhs)) referenced.add(id)
      }
    }
    const roots = [...componentIds].filter((id) => !referenced.has(id))
    const chosen = roots.length > 0 ? roots : [[...componentIds][0]!]
    if (chosen.length === 1) {
      rewrittenLines.unshift(`root = Stack([${chosen[0]}])`)
    } else {
      rewrittenLines.unshift(`root = Stack([${chosen.join(", ")}])`)
    }
  }

  return {
    code: rewrittenLines.join("\n"),
    prunedRefs: tracker.prunedRefs,
    emptiedArrays: tracker.emptiedArrays,
  }
}

export function repairOpenUI(raw: string, options: RepairOpenUIOptions = {}): string {
  return repairOpenUIWithReport(raw, options).code
}
