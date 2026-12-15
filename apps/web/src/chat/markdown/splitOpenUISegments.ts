export type OpenUISegment =
  | { readonly kind: "prose"; readonly text: string }
  | { readonly kind: "openui"; readonly code: string; readonly open: boolean }
  | { readonly kind: "visual"; readonly code: string; readonly open: boolean; readonly lang: string }
  | { readonly kind: "flowchart"; readonly code: string; readonly open: boolean; readonly meta?: string }
  | { readonly kind: "mermaid"; readonly code: string; readonly open: boolean; readonly meta?: string }
  | { readonly kind: "excalidraw"; readonly code: string; readonly open: boolean; readonly meta?: string }

export type BreakoutSegment = Exclude<OpenUISegment, { readonly kind: "prose" }>

export type AssistantSegment = OpenUISegment

export function isBreakoutSegment(segment: OpenUISegment): segment is BreakoutSegment {
  return segment.kind !== "prose"
}

export function isDiagramSegment(segment: OpenUISegment): boolean {
  return segment.kind === "flowchart" || segment.kind === "mermaid" || segment.kind === "excalidraw"
}

export function serializeBreakoutSegment(segment: BreakoutSegment): string {
  let maxTicks = 2
  for (const match of segment.code.matchAll(/`+/g)) {
    if (match[0].length > maxTicks) maxTicks = match[0].length
  }
  const fence = "`".repeat(Math.max(3, maxTicks + 1))
  const lang =
    segment.kind === "visual"
      ? segment.lang
      : segment.kind === "flowchart"
        ? segment.meta
          ? `flow ${segment.meta}`
          : "flow"
        : segment.kind === "mermaid"
          ? segment.meta
            ? `mermaid ${segment.meta}`
            : "mermaid"
          : segment.kind === "excalidraw"
            ? segment.meta
              ? `excalidraw ${segment.meta}`
              : "excalidraw"
            : "openui"
  return segment.open ? `${fence}${lang}\n${segment.code}` : `${fence}${lang}\n${segment.code}\n${fence}`
}

const VISUAL_LANGUAGES = ["openui", "openui-lang", "visual", "json-render"]
const BREAKOUT_NO_META_LANGUAGES = VISUAL_LANGUAGES
const BREAKOUT_META_LANGUAGES = ["flow", "flowchart", "mermaid", "excalidraw"]
const ALL_BREAKOUT_LANGUAGES = [...BREAKOUT_NO_META_LANGUAGES, ...BREAKOUT_META_LANGUAGES]
const FENCE_HEADER = /^ {0,3}(`{3,}|~{3,})[ \t]*([\w-]*)(?:[ \t]+([^\r\n]*?))?[ \t]*$/i
const FENCE_CLOSE = /^ {0,3}(`+|~+)[ \t]*$/

function pendingVisualFence(line: string): boolean {
  const match = FENCE_HEADER.exec(line)
  if (!match) return false
  const lang = match[2]!.toLowerCase()
  const meta = match[3]
  if (meta) return BREAKOUT_META_LANGUAGES.includes(lang)
  return ALL_BREAKOUT_LANGUAGES.some((candidate) => candidate.startsWith(lang))
}

export function visualFenceHeader(line: string) {
  const match = FENCE_HEADER.exec(line)
  if (!match || match[3]) return null
  const lang = match[2]!.toLowerCase()
  return VISUAL_LANGUAGES.includes(lang) ? { marker: match[1]!, lang } : null
}

function breakoutFenceHeader(line: string) {
  const match = FENCE_HEADER.exec(line)
  if (!match) return null
  const lang = match[2]!.toLowerCase()
  const meta = match[3]?.trim() || undefined
  if (BREAKOUT_NO_META_LANGUAGES.includes(lang) && !meta) {
    return { marker: match[1]!, lang, meta: undefined }
  }
  if (BREAKOUT_META_LANGUAGES.includes(lang)) {
    return { marker: match[1]!, lang, meta }
  }
  return null
}

export function splitPendingMarker(text: string): { readonly visible: string; readonly held: string } {
  const lastNl = text.lastIndexOf("\n")
  const lineStart = lastNl + 1
  const tailLine = text.slice(lineStart).replace(/\r$/, "")
  const trimmed = tailLine.trim()
  if (!trimmed) return { visible: text, held: "" }

  if (pendingVisualFence(tailLine)) {
    return { visible: text.slice(0, lineStart), held: tailLine }
  }

  if (tailLine.length > 16) return { visible: text, held: "" }

  const first = trimmed.charCodeAt(0)
  if (
    first === 0x23 ||
    first === 0x60 ||
    first === 0x7e ||
    first === 0x2d ||
    first === 0x2a ||
    first === 0x5f ||
    first === 0x24 ||
    first === 0x3d
  ) {
    let allSame = true
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed.charCodeAt(i) !== first) {
        allSame = false
        break
      }
    }
    if (allSame) {
      const maxHold = first === 0x23 ? 6 : first === 0x60 || first === 0x7e ? 3 : 2
      if (trimmed.length <= maxHold) return { visible: text.slice(0, lineStart), held: tailLine }
    }
  }

  if (trimmed === "+" || trimmed === "•" || trimmed === ">" || trimmed === "\\[") {
    return { visible: text.slice(0, lineStart), held: tailLine }
  }

  let digits = 0
  while (digits < trimmed.length && trimmed.charCodeAt(digits) >= 0x30 && trimmed.charCodeAt(digits) <= 0x39) digits++
  if (digits > 0) {
    const rest = trimmed.slice(digits)
    if (rest === "" || rest === "." || rest === ")") return { visible: text.slice(0, lineStart), held: tailLine }
  }

  return { visible: text, held: "" }
}

const ANY_FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[^`~]*$/

export function splitOpenUISegments(raw: string, streaming: boolean): readonly OpenUISegment[] {
  if (!raw) return []

  const lines = raw.split(/\r?\n/)
  const segments: OpenUISegment[] = []
  let proseLines: string[] = []
  let inOtherFence: string | null = null
  let inBlock: { readonly marker: string; readonly lang: string; readonly meta?: string; readonly lines: string[] } | null = null

  const pushBlock = (
    block: { readonly lang: string; readonly meta?: string; readonly lines: string[] },
    open: boolean,
  ) => {
    const code = block.lines.join("\n")
    const lower = block.lang.toLowerCase()
    if (lower === "flow" || lower === "flowchart") {
      segments.push(block.meta ? { kind: "flowchart", code, open, meta: block.meta } : { kind: "flowchart", code, open })
    } else if (lower === "mermaid") {
      segments.push(block.meta ? { kind: "mermaid", code, open, meta: block.meta } : { kind: "mermaid", code, open })
    } else if (lower === "excalidraw") {
      segments.push(block.meta ? { kind: "excalidraw", code, open, meta: block.meta } : { kind: "excalidraw", code, open })
    } else if (lower.startsWith("openui")) {
      segments.push({ kind: "openui", code, open })
    } else {
      segments.push({ kind: "visual", code, open, lang: lower })
    }
  }

  const flushProse = (trimTrailingMarker: boolean) => {
    let joined = proseLines.join("\n")
    proseLines = []
    if (trimTrailingMarker) {
      joined = splitPendingMarker(joined).visible
    }
    const trimmed = joined.trim()
    if (trimmed) segments.push({ kind: "prose", text: trimmed })
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const isLast = i === lines.length - 1

    if (inBlock) {
      const closing = FENCE_CLOSE.exec(line)?.[1]
      if (closing?.startsWith(inBlock.marker)) {
        pushBlock(inBlock, false)
        inBlock = null
      } else if (streaming && isLast && closing && inBlock.marker.startsWith(closing)) {
        const lower = inBlock.lang.toLowerCase()
        if (lower === "flow" || lower === "flowchart") {
          inBlock.lines.push("")
        }
      } else {
        inBlock.lines.push(line)
      }
      continue
    }

    if (inOtherFence) {
      proseLines.push(line)
      if (FENCE_CLOSE.exec(line)?.[1]?.startsWith(inOtherFence)) inOtherFence = null
      continue
    }

    if (streaming && isLast && pendingVisualFence(line)) {
      continue
    }

    const openMatch = breakoutFenceHeader(line)
    if (openMatch && (!streaming || !isLast)) {
      flushProse(false)
      inBlock = { ...openMatch, lines: [] }
      continue
    }

    const otherMatch = ANY_FENCE_OPEN.exec(line)
    if (otherMatch && !openMatch) {
      inOtherFence = otherMatch[1]!
    }

    proseLines.push(line)
  }

  if (inBlock) {
    pushBlock(inBlock, streaming)
  }
  flushProse(streaming && inOtherFence === null)

  return segments
}

const BLOCK_FENCE = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/
const BLOCK_CONTINUATION = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/
const INSIGHT_OPEN = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u
const INSIGHT_CLOSE = /^( {0,3})(`?)─{3,}\2[ \t]*$/u
const UNDECIDED_LINE = /^(?:[ \t]|[-*+](?:[ \t]|$)|\d{1,9}(?:[.)](?:[ \t]|$)|$))/
const HTML_OPEN = /^ {0,3}<([A-Za-z][\w-]*)(?=[\s>/]|$)/
const HTML_VOID = new Set(["br", "hr", "img", "input", "wbr", "source", "track", "col", "area"])
const DIRECTIVE = /^ {0,3}:::(.*)$/

export interface IncrementalBlockSplitter {
  readonly push: (text: string) => readonly string[]
  readonly generation: () => number
}

export function createIncrementalBlockSplitter(): IncrementalBlockSplitter {
  let sealed: string[] = []
  let sealedSource = ""
  let generation = 0
  let frozen = false
  return {
    generation: () => generation,
    push(text) {
      if (!text.startsWith(sealedSource)) {
        sealed = []
        sealedSource = ""
        frozen = false
        generation++
      }
      const tail = text.slice(sealedSource.length)
      if (frozen) return [...sealed, tail]
      const lines = tail.split("\n")
      let blockStart = 0
      let lineStart = 0
      let fence: string | null = null
      let fenceIndent = 0
      let insightIndent: string | null = null
      let html = null as { tag: string; depth: number } | null
      let directives = 0
      let afterBlankLine = false
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index]!
        if (index === lines.length - 1) {
          const open = fence !== null || insightIndent !== null || html !== null || directives > 0
          if (afterBlankLine && !open && line !== "" && lineStart > blockStart && !UNDECIDED_LINE.test(line)) {
            sealed.push(tail.slice(blockStart, lineStart))
            blockStart = lineStart
          }
          break
        }
        const opener = BLOCK_FENCE.exec(line)?.[1]
        if (fence !== null) {
          if (/\S/.test(line.slice(0, fenceIndent))) {
            frozen = true
            break
          }
          if (opener && opener[0] === fence[0] && opener.length >= fence.length && line.trim() === opener) fence = null
        } else if (insightIndent !== null && INSIGHT_CLOSE.exec(line)?.[1] === insightIndent) {
          insightIndent = null
          afterBlankLine = false
        } else if (line.trim() === "") {
          afterBlankLine = true
        } else {
          const open = insightIndent !== null || html !== null || directives > 0
          if (afterBlankLine && !open && lineStart > blockStart && !BLOCK_CONTINUATION.test(line)) {
            sealed.push(tail.slice(blockStart, lineStart))
            blockStart = lineStart
          }
          afterBlankLine = false
          if (insightIndent === null) insightIndent = INSIGHT_OPEN.exec(line)?.[1] ?? null
          fence = opener ?? null
          if (opener) {
            fenceIndent = line.indexOf(opener)
          } else {
            const tag: string | undefined = html?.tag ?? HTML_OPEN.exec(line)?.[1]?.toLowerCase()
            if (tag && !HTML_VOID.has(tag)) {
              const opens = line.match(new RegExp(`<${tag}(?=[\\s>/]|$)(?![^>]*/>)`, "gi"))?.length ?? 0
              const closes = line.match(new RegExp(`</${tag}\\s*>`, "gi"))?.length ?? 0
              const depth: number = (html?.depth ?? 0) + opens - closes
              html = depth > 0 ? { tag, depth } : null
            }
            const directive = DIRECTIVE.exec(line)?.[1]
            if (directive !== undefined) directives = directive.trim() === "" ? Math.max(0, directives - 1) : directives + 1
          }
        }
        lineStart += line.length + 1
      }
      sealedSource += tail.slice(0, blockStart)
      return [...sealed, tail.slice(blockStart)]
    },
  }
}
