import {
  defaultToneForShape,
  FLOW_ICONS,
  FLOW_LOOP_SIDES,
  FLOW_NODE_STATUSES,
  FLOW_SHAPES,
  FLOW_TONES,
  inferEdgeTone,
  type FlowDiagnostic,
  type FlowDirection,
  type FlowDocument,
  type FlowEdge,
  type FlowEdgeArrows,
  type FlowEdgeStyle,
  type FlowGroup,
  type FlowIconName,
  type FlowLoopSide,
  type FlowMetaItem,
  type FlowNode,
  type FlowNodeStatus,
  type FlowShape,
  type FlowTone,
} from "./ast"

const SHAPE_SET: ReadonlySet<string> = new Set(FLOW_SHAPES)
const TONE_SET: ReadonlySet<string> = new Set(FLOW_TONES)
const STATUS_SET: ReadonlySet<string> = new Set(FLOW_NODE_STATUSES)
const ICON_SET: ReadonlySet<string> = new Set(FLOW_ICONS)
const LOOP_SET: ReadonlySet<string> = new Set(FLOW_LOOP_SIDES)

const SHAPE_ALIASES: Readonly<Record<string, FlowShape>> = {
  rect: "process",
  rectangle: "process",
  box: "process",
  step: "process",
  action: "process",
  task: "process",
  terminal: "pill",
  stadium: "pill",
  capsule: "pill",
  start: "pill",
  end: "pill",
  trigger: "pill",
  diamond: "decision",
  rhombus: "decision",
  condition: "decision",
  if: "decision",
  branch: "decision",
  gate: "decision",
  parallelogram: "io",
  input: "io",
  output: "io",
  data: "io",
  subroutine: "subproc",
  predefined: "subproc",
  function: "subproc",
  module: "subproc",
  service: "subproc",
  doc: "document",
  report: "document",
  file: "document",
  artifact: "document",
  docs: "documents",
  files: "documents",
  batch: "documents",
  logs: "documents",
  trapezoid: "manual",
  human: "manual",
  review: "manual",
  approval: "manual",
  "input-manual": "manual-input",
  form: "manual-input",
  prompt: "manual-input",
  hexagon: "prep",
  preparation: "prep",
  init: "prep",
  setup: "prep",
  config: "prep",
  wait: "delay",
  sleep: "delay",
  timeout: "delay",
  debounce: "delay",
  screen: "display",
  ui: "display",
  view: "display",
  notify: "display",
  circle: "connector",
  junction: "connector",
  merge: "connector",
  dot: "connector",
  pentagon: "offpage",
  reference: "offpage",
  link: "offpage",
  db: "database",
  cylinder: "database",
  sql: "database",
  store: "database",
  kv: "database",
  pipe: "queue",
  stream: "queue",
  kafka: "queue",
  topic: "queue",
  broker: "queue",
  bus: "queue",
  cache: "storage",
  memory: "storage",
  disk: "storage",
  bucket: "storage",
  external: "cloud",
  internet: "cloud",
  api: "cloud",
  saas: "cloud",
  "third-party": "cloud",
  user: "actor",
  person: "actor",
  client: "actor",
  agent: "actor",
  callout: "note",
  comment: "note",
  annotation: "note",
  rich: "card",
  detail: "card",
  entity: "card",
  panel: "card",
}

const TONE_ALIASES: Readonly<Record<string, FlowTone>> = {
  gray: "neutral",
  grey: "neutral",
  slate: "neutral",
  muted: "neutral",
  default: "neutral",
  purple: "dusk",
  violet: "dusk",
  indigo: "dusk",
  accent: "dusk",
  primary: "dusk",
  brand: "dusk",
  green: "emerald",
  ok: "emerald",
  success: "emerald",
  pass: "emerald",
  good: "emerald",
  done: "emerald",
  blue: "sky",
  info: "sky",
  tech: "sky",
  aqua: "lagoon",
  teal: "lagoon",
  cyan: "lagoon",
  async: "lagoon",
  yellow: "amber",
  gold: "amber",
  warn: "amber",
  warning: "amber",
  caution: "amber",
  orange: "clay",
  terracotta: "clay",
  human: "clay",
  red: "rose",
  pink: "rose",
  magenta: "rose",
  fail: "rose",
  error: "rose",
  danger: "rose",
  critical: "rose",
  alert: "rose",
}

function normalizeShape(raw: string): FlowShape | null {
  const key = raw.trim().toLowerCase()
  if (SHAPE_SET.has(key)) return key as FlowShape
  return SHAPE_ALIASES[key] ?? null
}

function normalizeTone(raw: string): FlowTone | null {
  const key = raw.trim().toLowerCase()
  if (TONE_SET.has(key)) return key as FlowTone
  return TONE_ALIASES[key] ?? null
}

function normalizeDirection(raw: string): FlowDirection | null {
  const upper = raw.trim().toUpperCase()
  if (upper === "TB" || upper === "TD") return "TB"
  if (upper === "LR") return "LR"
  if (upper === "BT") return "BT"
  if (upper === "RL") return "RL"
  return null
}

function normalizeStatus(raw: string): FlowNodeStatus | null {
  const key = raw.trim().toLowerCase()
  return STATUS_SET.has(key) ? (key as FlowNodeStatus) : null
}

function normalizeIcon(raw: string): FlowIconName | null {
  const key = raw.trim().toLowerCase()
  return ICON_SET.has(key) ? (key as FlowIconName) : null
}

function normalizeLoop(raw: string): FlowLoopSide | null {
  const key = raw.trim().toLowerCase()
  return LOOP_SET.has(key) ? (key as FlowLoopSide) : null
}

function unescapeString(raw: string): string {
  return raw.replace(/\\(["'\\n])/g, (_, ch: string) => (ch === "n" ? "\n" : ch))
}

/** Reads a double- or single-quoted string starting at `index`, returning its content and next index. */
function readQuoted(src: string, start: number): { readonly value: string; readonly end: number; readonly closed: boolean } | null {
  const quote = src[start]
  if (quote !== '"' && quote !== "'") return null
  let out = ""
  let i = start + 1
  while (i < src.length) {
    const ch = src[i]!
    if (ch === "\\" && i + 1 < src.length) {
      out += "\\" + src[i + 1]!
      i += 2
      continue
    }
    if (ch === quote) {
      return { value: unescapeString(out), end: i + 1, closed: true }
    }
    out += ch
    i++
  }
  return { value: unescapeString(out), end: src.length, closed: false }
}

/** Extracts `[...]` attribute blocks from a line (respecting quoted strings inside brackets). */
function extractBrackets(line: string): { readonly rest: string; readonly blocks: readonly string[] } {
  const blocks: string[] = []
  let rest = ""
  let i = 0
  let inQuote: string | null = null
  while (i < line.length) {
    const ch = line[i]!
    if (inQuote) {
      rest += ch
      if (ch === "\\" && i + 1 < line.length) {
        rest += line[i + 1]!
        i += 2
        continue
      }
      if (ch === inQuote) inQuote = null
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch
      rest += ch
      i++
      continue
    }
    if (ch === "[") {
      let j = i + 1
      let bQuote: string | null = null
      let depth = 1
      while (j < line.length && depth > 0) {
        const bch = line[j]!
        if (bQuote) {
          if (bch === "\\" && j + 1 < line.length) {
            j += 2
            continue
          }
          if (bch === bQuote) bQuote = null
        } else if (bch === '"' || bch === "'") {
          bQuote = bch
        } else if (bch === "[") {
          depth++
        } else if (bch === "]") {
          depth--
        }
        j++
      }
      if (depth === 0) {
        blocks.push(line.slice(i + 1, j - 1))
        rest += " "
        i = j
        continue
      }
      // Unclosed bracket on a partial streaming line: drop trailing fragment safely.
      break
    }
    rest += ch
    i++
  }
  return { rest, blocks }
}

interface ParsedAttrs {
  readonly shape?: FlowShape
  readonly tone?: FlowTone
  readonly icon?: FlowIconName
  readonly badge?: string
  readonly status?: FlowNodeStatus
  readonly prompt?: string
  readonly file?: string
  readonly label?: string
  readonly animated?: boolean
  readonly loop?: FlowLoopSide
  readonly style?: FlowEdgeStyle
  readonly meta?: readonly FlowMetaItem[]
}

function splitAttrItems(raw: string): string[] {
  const items: string[] = []
  let cur = ""
  let quote: string | null = null
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (quote) {
      cur += ch
      if (ch === "\\" && i + 1 < raw.length) {
        cur += raw[i + 1]!
        i++
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === ",") {
      if (cur.trim()) items.push(cur.trim())
      cur = ""
      continue
    }
    cur += ch
  }
  if (cur.trim()) items.push(cur.trim())
  return items
}

function parseMetaItems(raw: string): readonly FlowMetaItem[] {
  const out: FlowMetaItem[] = []
  for (const seg of raw.split(";")) {
    const idx = seg.indexOf(":")
    if (idx <= 0) continue
    const key = seg.slice(0, idx).trim()
    const value = seg.slice(idx + 1).trim()
    if (key && value) out.push({ key, value })
  }
  return out
}

function parseAttributes(blocks: readonly string[]): ParsedAttrs {
  let shape: FlowShape | undefined
  let tone: FlowTone | undefined
  let icon: FlowIconName | undefined
  let badge: string | undefined
  let status: FlowNodeStatus | undefined
  let prompt: string | undefined
  let file: string | undefined
  let label: string | undefined
  let animated: boolean | undefined
  let loop: FlowLoopSide | undefined
  let style: FlowEdgeStyle | undefined
  let meta: readonly FlowMetaItem[] | undefined

  for (const block of blocks) {
    for (const item of splitAttrItems(block)) {
      const eq = item.indexOf("=")
      if (eq > 0) {
        const key = item.slice(0, eq).trim().toLowerCase()
        let rawVal = item.slice(eq + 1).trim()
        const quoted = readQuoted(rawVal, 0)
        if (quoted) rawVal = quoted.value
        switch (key) {
          case "shape":
          case "type":
            shape = normalizeShape(rawVal) ?? shape
            break
          case "tone":
          case "color":
            tone = normalizeTone(rawVal) ?? tone
            break
          case "icon":
            icon = normalizeIcon(rawVal) ?? icon
            break
          case "badge":
          case "tag":
            if (rawVal) badge = rawVal
            break
          case "status":
          case "state":
            status = normalizeStatus(rawVal) ?? status
            break
          case "prompt":
          case "ask":
            if (rawVal) prompt = rawVal
            break
          case "file":
          case "path":
            if (rawVal) file = rawVal
            break
          case "label":
            if (rawVal) label = rawVal
            break
          case "animated":
          case "pulse":
            animated = rawVal !== "false" && rawVal !== "0"
            break
          case "loop":
          case "side":
            loop = normalizeLoop(rawVal) ?? loop
            break
          case "style":
            if (rawVal === "solid" || rawVal === "dashed" || rawVal === "dotted" || rawVal === "thick") {
              style = rawVal
            }
            break
          case "meta": {
            const parsed = parseMetaItems(rawVal)
            if (parsed.length > 0) meta = parsed
            break
          }
          default:
            break
        }
        continue
      }

      const bare = item.trim().toLowerCase()
      if (bare === "animated" || bare === "pulse") {
        animated = true
        continue
      }
      if (bare === "dashed" || bare === "dotted" || bare === "thick" || bare === "solid") {
        style = bare
        continue
      }
      if (bare === "running" || bare === "idle") {
        status = bare
        continue
      }
      // Prefer shape before tone when bare positional tokens are used (e.g. `[pill, emerald]`),
      // unless shape is already set so `[manual, clay]` resolves shape=manual, tone=clay cleanly.
      if (!shape) {
        const maybeShape = normalizeShape(bare)
        if (maybeShape) {
          shape = maybeShape
          continue
        }
      }
      if (!tone) {
        const maybeTone = normalizeTone(bare)
        if (maybeTone) {
          tone = maybeTone
          continue
        }
      }
      if (!shape) {
        const maybeShape = normalizeShape(bare)
        if (maybeShape) {
          shape = maybeShape
          continue
        }
      }
      if (!icon) {
        const maybeIcon = normalizeIcon(bare)
        if (maybeIcon) {
          icon = maybeIcon
          continue
        }
      }
    }
  }

  return {
    ...(shape ? { shape } : {}),
    ...(tone ? { tone } : {}),
    ...(icon ? { icon } : {}),
    ...(badge ? { badge } : {}),
    ...(status ? { status } : {}),
    ...(prompt ? { prompt } : {}),
    ...(file ? { file } : {}),
    ...(label ? { label } : {}),
    ...(animated !== undefined ? { animated } : {}),
    ...(loop ? { loop } : {}),
    ...(style ? { style } : {}),
    ...(meta ? { meta } : {}),
  }
}

/** Reads `title` and optional `| subtitle` from quoted segments in `rest`. */
function parseTitleAndSubtitle(rest: string): { readonly title: string; readonly subtitle?: string } | null {
  const parts: string[] = []
  let i = 0
  while (i < rest.length) {
    const ch = rest[i]!
    if (ch === '"' || ch === "'") {
      const q = readQuoted(rest, i)
      if (!q || !q.closed) return parts.length > 0 ? { title: parts[0]!, subtitle: parts[1] } : null
      parts.push(q.value.trim())
      i = q.end
      continue
    }
    i++
  }
  if (parts.length > 0) {
    const title = parts[0]!
    if (!title) return null
    return parts[1] ? { title, subtitle: parts[1] } : { title }
  }
  const bare = rest.trim()
  if (!bare) return null
  const pipe = bare.indexOf("|")
  if (pipe >= 0) {
    const title = bare.slice(0, pipe).trim()
    const subtitle = bare.slice(pipe + 1).trim()
    return title ? (subtitle ? { title, subtitle } : { title }) : null
  }
  return { title: bare }
}

const EDGE_OP_RE =
  /^([A-Za-z_][\w.-]*?)\s*(<-->|<->|-\.->|\.\.>|==>|--?>|---)\s*(?:\|([^|]+)\|\s*)?([A-Za-z_][\w.-]*)(.*)$/

function parseEdgeOperator(op: string): { readonly style: FlowEdgeStyle; readonly arrows: FlowEdgeArrows } {
  switch (op) {
    case "<->":
    case "<-->":
      return { style: "solid", arrows: "both" }
    case "-.->":
      return { style: "dashed", arrows: "end" }
    case "..>":
      return { style: "dotted", arrows: "end" }
    case "==>":
      return { style: "thick", arrows: "end" }
    case "---":
      return { style: "solid", arrows: "none" }
    default:
      return { style: "solid", arrows: "end" }
  }
}

const HEADER_RE = /^(?:flow|flowchart|graph)\s+([A-Za-z]{2})(?:\s+(.*))?$/i
const GROUP_OPEN_RE = /^(group|subgraph|lane|swimlane)\s+([A-Za-z_][\w.-]*)(.*)$/i
const NODE_RE = /^node\s+([A-Za-z_][\w.-]*)(?:\s+(.*))?$/i

/** Strips `// ...` or `# ...` comments outside of quoted strings. */
function stripLineComment(line: string): string {
  let quote: string | null = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quote) {
      if (ch === "\\" && i + 1 < line.length) {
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
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i)
    }
    if (ch === "/" && line[i + 1] === "/" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i)
    }
  }
  return line
}

export interface ParseFlowOptions {
  /** When true, incomplete trailing lines are ignored rather than emitting syntax errors. */
  readonly streaming?: boolean
}

export function parseFlowchart(source: string, options: ParseFlowOptions = {}): FlowDocument {
  const streaming = options.streaming ?? false
  let direction: FlowDirection = "TB"
  let title: string | undefined

  const nodeMap = new Map<string, FlowNode>()
  const nodeOrder: string[] = []
  const edges: FlowEdge[] = []
  const edgePairCounts = new Map<string, number>()
  const groups: FlowGroup[] = []
  const groupIds = new Set<string>()
  const groupStack: string[] = []
  const diagnostics: FlowDiagnostic[] = []
  let orderCounter = 0

  const ensureNode = (id: string): FlowNode => {
    const existing = nodeMap.get(id)
    if (existing) return existing
    const stub: FlowNode = {
      id,
      shape: "process",
      tone: "dusk",
      title: id,
      placeholder: true,
      order: orderCounter++,
      ...(groupStack.length > 0 ? { groupId: groupStack[groupStack.length - 1] } : {}),
    }
    nodeMap.set(id, stub)
    nodeOrder.push(id)
    return stub
  }

  const hasTrailingNewline = source.endsWith("\n")
  const rawLines = source.split(/\r?\n/)
  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNo = idx + 1
    const isLast = idx === rawLines.length - 1
    // While streaming, never parse an unterminated trailing line — prevents mid-token phantom nodes
    // (e.g. `edge a -> r` creating a stub node "r" before "repro" finishes) and half-typed attrs.
    if (streaming && isLast && !hasTrailingNewline) continue
    const cleaned = stripLineComment(rawLines[idx] ?? "").trim()
    if (!cleaned) continue

    // Closing brace for group / swimlane
    if (cleaned === "}" || cleaned.toLowerCase() === "end") {
      if (groupStack.length > 0) {
        groupStack.pop()
      }
      continue
    }

    // Header: `flow TB "Title"`
    const headerMatch = HEADER_RE.exec(cleaned)
    if (headerMatch) {
      const dir = normalizeDirection(headerMatch[1]!)
      if (dir) direction = dir
      const tail = headerMatch[2]?.trim()
      if (tail) {
        const parsed = parseTitleAndSubtitle(tail)
        if (parsed?.title) title = parsed.title
      }
      continue
    }

    // Group / Swimlane open: `group auth [sky] "Auth Service" {`
    const groupMatch = GROUP_OPEN_RE.exec(cleaned)
    if (groupMatch) {
      const keyword = groupMatch[1]!.toLowerCase()
      const kind: "group" | "lane" = keyword === "lane" || keyword === "swimlane" ? "lane" : "group"
      const id = groupMatch[2]!
      let tail = (groupMatch[3] ?? "").trim()
      if (tail.endsWith("{")) tail = tail.slice(0, -1).trim()
      const { rest, blocks } = extractBrackets(tail)
      const attrs = parseAttributes(blocks)
      const parsedTitle = parseTitleAndSubtitle(rest)
      const groupTitle = parsedTitle?.title ?? id
      const parentId = groupStack[groupStack.length - 1]
      if (!groupIds.has(id)) {
        groupIds.add(id)
        groups.push({
          id,
          kind,
          title: groupTitle,
          tone: attrs.tone ?? "neutral",
          ...(parentId ? { parentId } : {}),
          order: orderCounter++,
        })
      }
      groupStack.push(id)
      continue
    }

    // Node declaration: `node id [shape, tone, ...] "Title" | "Subtitle"`
    const nodeMatch = NODE_RE.exec(cleaned)
    if (nodeMatch) {
      const id = nodeMatch[1]!
      const tail = (nodeMatch[2] ?? "").trim()
      const { rest, blocks } = extractBrackets(tail)
      const attrs = parseAttributes(blocks)
      const parsedText = parseTitleAndSubtitle(rest)
      if (!parsedText) {
        if (!streaming || !isLast) {
          diagnostics.push({ line: lineNo, severity: "warning", message: `Node "${id}" is missing a title.` })
        }
        continue
      }
      const existing = nodeMap.get(id)
      const shape = attrs.shape ?? (existing && !existing.placeholder ? existing.shape : "process")
      const tone = attrs.tone ?? (existing && !existing.placeholder ? existing.tone : defaultToneForShape(shape))
      const currentGroup = groupStack[groupStack.length - 1] ?? (existing && !existing.placeholder ? existing.groupId : undefined)
      const nextNode: FlowNode = {
        id,
        shape,
        tone,
        title: parsedText.title,
        ...(parsedText.subtitle ? { subtitle: parsedText.subtitle } : {}),
        ...(attrs.icon ? { icon: attrs.icon } : {}),
        ...(attrs.badge ? { badge: attrs.badge } : {}),
        ...(attrs.status ? { status: attrs.status } : {}),
        ...(attrs.prompt ? { prompt: attrs.prompt } : {}),
        ...(attrs.file ? { file: attrs.file } : {}),
        ...(attrs.meta ? { meta: attrs.meta } : {}),
        ...(currentGroup ? { groupId: currentGroup } : {}),
        order: existing ? existing.order : orderCounter++,
      }
      if (!existing) nodeOrder.push(id)
      nodeMap.set(id, nextNode)
      continue
    }

    // Edge declaration: `edge a -> b : "Yes" [tone=emerald]` OR shorthand `a -> b : "Yes"`
    const edgeBody = /^edge\s+/i.test(cleaned) ? cleaned.replace(/^edge\s+/i, "") : cleaned
    const edgeMatch = EDGE_OP_RE.exec(edgeBody)
    if (edgeMatch) {
      const from = edgeMatch[1]!
      const op = edgeMatch[2]!
      const pipeLabel = edgeMatch[3]?.trim()
      const to = edgeMatch[4]!
      const tail = (edgeMatch[5] ?? "").trim()

      const { rest, blocks } = extractBrackets(tail)
      const attrs = parseAttributes(blocks)
      const opSpec = parseEdgeOperator(op)

      let label = pipeLabel || attrs.label
      if (!label) {
        const colon = rest.indexOf(":")
        if (colon >= 0) {
          const afterColon = rest.slice(colon + 1).trim()
          const parsed = parseTitleAndSubtitle(afterColon)
          if (parsed?.title) label = parsed.title
        } else if (rest.trim().startsWith('"') || rest.trim().startsWith("'")) {
          const parsed = parseTitleAndSubtitle(rest.trim())
          if (parsed?.title) label = parsed.title
        }
      }

      ensureNode(from)
      ensureNode(to)

      const pairKey = `${from}->${to}`
      const count = edgePairCounts.get(pairKey) ?? 0
      edgePairCounts.set(pairKey, count + 1)

      const inferredTone = attrs.tone ?? inferEdgeTone(label)
      edges.push({
        id: `${pairKey}#${count}`,
        from,
        to,
        ...(label ? { label } : {}),
        style: attrs.style ?? opSpec.style,
        arrows: opSpec.arrows,
        ...(inferredTone ? { tone: inferredTone } : {}),
        ...(attrs.animated ? { animated: true } : {}),
        ...(attrs.loop ? { loop: attrs.loop } : {}),
        order: orderCounter++,
      })
      continue
    }

    if (!streaming || !isLast) {
      diagnostics.push({ line: lineNo, severity: "warning", message: `Unrecognized flowchart line: "${cleaned.slice(0, 60)}"` })
    }
  }

  return {
    direction,
    ...(title ? { title } : {}),
    nodes: nodeOrder.map((id) => nodeMap.get(id)!),
    edges,
    groups,
    diagnostics,
  }
}

export interface FlowValidationResult {
  readonly ok: boolean
  readonly document: FlowDocument
  readonly problems: readonly string[]
}

export function validateFlowchart(source: string): FlowValidationResult {
  const trimmed = source.trim()
  if (!trimmed) {
    return {
      ok: false,
      document: parseFlowchart(""),
      problems: ["Flowchart source is empty."],
    }
  }
  const document = parseFlowchart(trimmed, { streaming: false })
  const problems: string[] = []
  if (document.nodes.length === 0) {
    problems.push("Flowchart must declare at least one node.")
  }
  const placeholders = document.nodes.filter((n) => n.placeholder)
  if (placeholders.length > 0) {
    problems.push(
      `Edge references undeclared node(s): ${placeholders.map((n) => n.id).join(", ")}. Declare every node with \`node <id> [shape, tone] "Title"\`.`,
    )
  }
  for (const diag of document.diagnostics) {
    if (diag.severity === "error") problems.push(`Line ${diag.line}: ${diag.message}`)
  }
  return { ok: problems.length === 0, document, problems }
}
