/**
 * Pure domain types and smart defaults for Kiko's streaming flowchart engine.
 * Shared across protocol validation, server prompt/tools, client layout/renderer, and whiteboard.
 */

export const FLOW_DIRECTIONS = ["TB", "LR", "BT", "RL"] as const
export type FlowDirection = (typeof FLOW_DIRECTIONS)[number]

export const FLOW_SHAPES = [
  "process",
  "pill",
  "decision",
  "io",
  "subproc",
  "document",
  "documents",
  "manual",
  "manual-input",
  "prep",
  "delay",
  "display",
  "connector",
  "offpage",
  "database",
  "queue",
  "storage",
  "cloud",
  "actor",
  "note",
  "card",
] as const
export type FlowShape = (typeof FLOW_SHAPES)[number]

export const FLOW_TONES = [
  "neutral",
  "dusk",
  "emerald",
  "sky",
  "lagoon",
  "amber",
  "clay",
  "rose",
] as const
export type FlowTone = (typeof FLOW_TONES)[number]

export const FLOW_NODE_STATUSES = ["idle", "running", "ok", "warn", "fail"] as const
export type FlowNodeStatus = (typeof FLOW_NODE_STATUSES)[number]

export const FLOW_EDGE_STYLES = ["solid", "dashed", "dotted", "thick"] as const
export type FlowEdgeStyle = (typeof FLOW_EDGE_STYLES)[number]

export const FLOW_EDGE_ARROWS = ["end", "both", "none"] as const
export type FlowEdgeArrows = (typeof FLOW_EDGE_ARROWS)[number]

export const FLOW_LOOP_SIDES = ["auto", "left", "right", "top", "bottom"] as const
export type FlowLoopSide = (typeof FLOW_LOOP_SIDES)[number]

export const FLOW_ICONS = [
  "play",
  "check",
  "x",
  "alert",
  "bug",
  "code",
  "database",
  "cloud",
  "server",
  "queue",
  "user",
  "bot",
  "mail",
  "lock",
  "key",
  "search",
  "file",
  "folder",
  "git",
  "terminal",
  "clock",
  "bolt",
  "globe",
  "sparkles",
] as const
export type FlowIconName = (typeof FLOW_ICONS)[number]

export interface FlowMetaItem {
  readonly key: string
  readonly value: string
}

export interface FlowNode {
  readonly id: string
  readonly shape: FlowShape
  readonly tone: FlowTone
  readonly title: string
  readonly subtitle?: string
  readonly icon?: FlowIconName
  readonly badge?: string
  readonly status?: FlowNodeStatus
  readonly prompt?: string
  readonly file?: string
  readonly meta?: readonly FlowMetaItem[]
  readonly groupId?: string
  readonly placeholder?: boolean
  readonly order: number
}

export interface FlowEdge {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly label?: string
  readonly style: FlowEdgeStyle
  readonly arrows: FlowEdgeArrows
  readonly tone?: FlowTone
  readonly animated?: boolean
  readonly loop?: FlowLoopSide
  readonly order: number
}

export interface FlowGroup {
  readonly id: string
  readonly kind: "group" | "lane"
  readonly title: string
  readonly tone: FlowTone
  readonly parentId?: string
  readonly order: number
}

export interface FlowDiagnostic {
  readonly line: number
  readonly severity: "error" | "warning"
  readonly message: string
}

export interface FlowDocument {
  readonly direction: FlowDirection
  readonly title?: string
  readonly nodes: readonly FlowNode[]
  readonly edges: readonly FlowEdge[]
  readonly groups: readonly FlowGroup[]
  readonly diagnostics: readonly FlowDiagnostic[]
}

const SHAPE_DEFAULT_TONE: Readonly<Record<FlowShape, FlowTone>> = {
  process: "dusk",
  pill: "emerald",
  decision: "amber",
  io: "sky",
  subproc: "sky",
  document: "sky",
  documents: "sky",
  manual: "clay",
  "manual-input": "clay",
  prep: "neutral",
  delay: "lagoon",
  display: "sky",
  connector: "neutral",
  offpage: "neutral",
  database: "sky",
  queue: "lagoon",
  storage: "sky",
  cloud: "lagoon",
  actor: "clay",
  note: "neutral",
  card: "dusk",
}

export function defaultToneForShape(shape: FlowShape): FlowTone {
  return SHAPE_DEFAULT_TONE[shape]
}

const POSITIVE_LABEL_RE = /^(?:yes|y|true|pass(?:ed)?|ok|success|valid|hit|allow(?:ed)?|match(?:ed)?|approved?|done|ship)$/i
const NEGATIVE_LABEL_RE = /^(?:no|n|false|fail(?:ed)?|error|err|invalid|miss|deny|denied|reject(?:ed)?|blocked?|abort|timeout|expired?)$/i
const RETRY_LABEL_RE = /^(?:retry|again|fallback|warn(?:ing)?|skip|partial|pending|wait|escalate|ask|missing)$/i

export function inferEdgeTone(label: string | undefined): FlowTone | undefined {
  if (!label) return undefined
  const clean = label.trim()
  if (!clean) return undefined
  if (POSITIVE_LABEL_RE.test(clean)) return "emerald"
  if (NEGATIVE_LABEL_RE.test(clean)) return "rose"
  if (RETRY_LABEL_RE.test(clean)) return "clay"
  return undefined
}

/**
 * Resolves the follow-up prompt sent when a user clicks a flowchart node:
 * 1) Uses the model-authored `node.prompt` when supplied.
 * 2) Otherwise synthesizes a graph-aware prompt from diagram title, node role, and connected branches.
 */
export function resolveNodePrompt(doc: FlowDocument, node: FlowNode): string {
  if (node.prompt?.trim()) return node.prompt.trim()

  const byId = new Map(doc.nodes.map((n) => [n.id, n]))
  const incoming = doc.edges.filter((e) => e.to === node.id)
  const outgoing = doc.edges.filter((e) => e.from === node.id)
  const chartPrefix = doc.title ? `In the "${doc.title}" flowchart, ` : "In this flowchart, "
  const subtitleClause = node.subtitle ? ` (${node.subtitle})` : ""

  if (node.shape === "decision" && outgoing.length > 0) {
    const branches = outgoing
      .slice(0, 4)
      .map((e) => {
        const targetTitle = byId.get(e.to)?.title ?? e.to
        return e.label ? `"${e.label}" (${targetTitle})` : targetTitle
      })
      .join(" vs ")
    return `${chartPrefix}explain the "${node.title}" decision${subtitleClause} — how is it evaluated and what determines ${branches}?`
  }

  if (node.shape === "database" || node.shape === "queue" || node.shape === "storage" || node.shape === "cloud") {
    const prev = incoming[0] ? byId.get(incoming[0].from)?.title : undefined
    const next = outgoing[0] ? byId.get(outgoing[0].to)?.title : undefined
    if (prev && next) {
      return `${chartPrefix}explain how "${node.title}"${subtitleClause} fits between "${prev}" and "${next}", including edge cases and failure handling.`
    }
    return `${chartPrefix}explain how "${node.title}"${subtitleClause} works here, including its inputs, outputs, and failure modes.`
  }

  if (node.shape === "pill") {
    if (incoming.length === 0) {
      return `${chartPrefix}explain what triggers "${node.title}"${subtitleClause} and what preconditions must hold before starting.`
    }
    if (outgoing.length === 0) {
      return `${chartPrefix}explain what needs to be verified before reaching "${node.title}"${subtitleClause}.`
    }
  }

  if (node.file) {
    return `${chartPrefix}walk me through the "${node.title}" step${subtitleClause} in the context of \`${node.file}\`.`
  }

  return `${chartPrefix}walk me through the "${node.title}" step${subtitleClause} in more detail — what happens here and what should I watch out for?`
}
