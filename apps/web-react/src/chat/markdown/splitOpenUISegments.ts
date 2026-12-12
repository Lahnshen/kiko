export type OpenUISegment =
  | { readonly kind: "prose"; readonly text: string }
  | { readonly kind: "openui"; readonly code: string; readonly open: boolean }
  | { readonly kind: "visual"; readonly code: string; readonly open: boolean; readonly lang: string }

export type AssistantSegment = OpenUISegment

const OPENUI_LANG_PREFIX =
  /^`{3,}[ \t]*(?:o(?:p(?:e(?:n(?:u(?:i(?:-(?:l(?:a(?:n(?:g)?)?)?)?)?)?)?)?)?)?|v(?:i(?:s(?:u(?:a(?:l)?)?)?)?)?|j(?:s(?:o(?:n(?:-(?:r(?:e(?:n(?:d(?:e(?:r)?)?)?)?)?)?)?)?)?)?)?$/i

export function splitPendingMarker(text: string): { readonly visible: string; readonly held: string } {
  const lastNl = text.lastIndexOf("\n")
  const lineStart = lastNl + 1
  const tailLine = text.slice(lineStart).replace(/\r$/, "")
  const trimmed = tailLine.trim()
  if (!trimmed) return { visible: text, held: "" }

  if (OPENUI_LANG_PREFIX.test(trimmed)) {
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

const OPENUI_FENCE_OPEN = /^[ \t]*(`{3,})[ \t]*(openui(?:-lang)?|visual|json-render)[ \t]*$/i
const ANY_FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})[^`~]*$/

export function splitOpenUISegments(raw: string, streaming: boolean): readonly OpenUISegment[] {
  if (!raw) return []

  const lines = raw.split(/\r?\n/)
  const segments: OpenUISegment[] = []
  let proseLines: string[] = []
  let inOtherFence: { readonly char: string; readonly len: number } | null = null
  let inBlock: { readonly len: number; readonly lang: string; readonly lines: string[] } | null = null

  const pushBlock = (block: { readonly lang: string; readonly lines: string[] }, open: boolean) => {
    const code = block.lines.join("\n")
    const lower = block.lang.toLowerCase()
    if (lower.startsWith("openui")) {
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
      const closeRe = new RegExp(`^[ \\t]*\`{${inBlock.len},}[ \\t]*$`)
      if (closeRe.test(line)) {
        pushBlock(inBlock, false)
        inBlock = null
      } else if (streaming && isLast && /^[ \t]*`+[ \t]*$/.test(line)) {
        continue
      } else {
        inBlock.lines.push(line)
      }
      continue
    }

    if (inOtherFence) {
      proseLines.push(line)
      const closeRe = new RegExp(`^[ \\t]*${inOtherFence.char}{${inOtherFence.len},}[ \\t]*$`)
      if (closeRe.test(line)) inOtherFence = null
      continue
    }

    if (streaming && isLast && OPENUI_LANG_PREFIX.test(line.trim())) {
      continue
    }

    const openMatch = OPENUI_FENCE_OPEN.exec(line)
    if (openMatch && (!streaming || !isLast)) {
      flushProse(false)
      inBlock = { len: openMatch[1]!.length, lang: openMatch[2]!, lines: [] }
      continue
    }

    const otherMatch = ANY_FENCE_OPEN.exec(line)
    if (otherMatch && !openMatch) {
      const marker = otherMatch[1]!
      inOtherFence = { char: marker[0]!, len: marker.length }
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

export const FOG_SLICE = 6
export const FOG_SPAN = FOG_SLICE * 4
const PLAYOUT_LAG_MS = 240
const PLAYOUT_MIN_CPS = 45
const PLAYOUT_MAX_CPS = 2200
const END_DRAIN_MS = 200
const END_RESOLVE_MS = 80
const IDLE_GRACE_MS = 150
const IDLE_RESOLVE_MS = 240
const REDUCED_RESOLVE_MS = 180

export interface PlayoutState {
  readonly front: number
  readonly tail: number
  readonly fog: number
  readonly resolving: boolean
  readonly stalledMs: number
  readonly endedMs: number
}

export interface PlayoutInput {
  readonly total: number
  readonly ended: boolean
  readonly reduced: boolean
}

export const playoutAt = (offset: number): PlayoutState => ({
  front: offset,
  tail: offset,
  fog: 1,
  resolving: false,
  stalledMs: 0,
  endedMs: 0,
})

export const playoutDone = (state: PlayoutState, total: number): boolean => state.front >= total && state.tail >= state.front

export function stepPlayout(state: PlayoutState, input: PlayoutInput, dtMs: number): PlayoutState {
  const total = input.total
  let front = Math.min(state.front, total)
  let tail = Math.min(state.tail, front)
  let { fog, resolving, stalledMs, endedMs } = state
  if (resolving) {
    fog -= dtMs / (input.reduced ? REDUCED_RESOLVE_MS : input.ended ? END_RESOLVE_MS : IDLE_RESOLVE_MS)
    if (fog <= 1e-6) {
      tail = front
      fog = 1
      resolving = false
      stalledMs = 0
    }
  } else if (front < total) {
    if (input.reduced) {
      front = total
      resolving = true
    } else {
      const backlog = total - front
      let advance = (Math.min(PLAYOUT_MAX_CPS, Math.max(PLAYOUT_MIN_CPS, (backlog * 1000) / PLAYOUT_LAG_MS)) * dtMs) / 1000
      if (input.ended) {
        advance = Math.max(advance, (backlog * dtMs) / Math.max(dtMs, END_DRAIN_MS - endedMs))
        endedMs += dtMs
      }
      front = Math.min(total, front + advance)
      tail = Math.max(tail, front - FOG_SPAN)
      stalledMs = 0
      if (input.ended && front >= total) resolving = true
    }
  } else if (tail < front) {
    stalledMs += dtMs
    if (input.ended || stalledMs >= IDLE_GRACE_MS) resolving = true
  }
  if (total >= 1 && front < 1) front = 1
  return { front, tail, fog, resolving, stalledMs, endedMs }
}

const joinsPrevious = (code: number): boolean =>
  (code >= 0xdc00 && code <= 0xdfff) || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f) || (code >= 0x0300 && code <= 0x036f)

function graphemeCut(value: string, index: number): number {
  let at = index
  while (at > 0 && at < value.length && (joinsPrevious(value.charCodeAt(at)) || value.charCodeAt(at - 1) === 0x200d)) at--
  return at
}

export interface FogSlices {
  readonly prefix: string
  readonly slots: readonly [string, string, string, string]
}

export function fogSlices(value: string, start: number, front: number, tail: number): FogSlices {
  const edge = Math.floor(front)
  const local = (offset: number) => graphemeCut(value, Math.min(value.length, Math.max(0, Math.floor(offset) - start)))
  const end = local(edge)
  const clearEnd = Math.min(local(tail), end)
  const cut = (slot: number) => Math.min(end, Math.max(clearEnd, local(edge - (4 - slot) * FOG_SLICE)))
  const edges = [clearEnd, cut(1), cut(2), cut(3), end] as const
  return {
    prefix: value.slice(0, clearEnd),
    slots: [value.slice(edges[0], edges[1]), value.slice(edges[1], edges[2]), value.slice(edges[2], edges[3]), value.slice(edges[3], edges[4])],
  }
}

function createBubbleArrivalRegistry(limit = 1000) {
  const armed = new Set<string>()
  const consumed = new Set<string>()
  const touch = (set: Set<string>, key: string) => {
    set.delete(key)
    set.add(key)
    if (set.size > limit) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
  }
  return {
    arm: (key: string) => {
      if (!consumed.has(key)) touch(armed, key)
    },
    claim(key: string, still = false): boolean {
      if (!armed.delete(key)) return false
      touch(consumed, key)
      return !still
    },
    consume: (key: string) => {
      armed.delete(key)
      touch(consumed, key)
    },
    consumed: (key: string): boolean => consumed.has(key),
    size: (): number => consumed.size,
  }
}

export type BubbleArrivalRegistry = ReturnType<typeof createBubbleArrivalRegistry>
