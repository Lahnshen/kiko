import type { FlowNode, FlowShape } from "@kiko/protocol/flowchart"

export interface MeasuredNode {
  readonly width: number
  readonly height: number
  readonly titleLines: readonly string[]
  readonly subtitleLines: readonly string[]
  readonly titleLineHeight: number
  readonly subtitleLineHeight: number
}

const TITLE_FONT = '560 13px "Allo", ui-sans-serif, system-ui, sans-serif'
const SUBTITLE_FONT = '400 11px "Allo", ui-sans-serif, system-ui, sans-serif'
const LABEL_FONT = '550 10.5px "Allo", ui-sans-serif, system-ui, sans-serif'

const TITLE_LINE_H = 17
const SUBTITLE_LINE_H = 15

let measureCtx: CanvasRenderingContext2D | null | undefined

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (measureCtx !== undefined) return measureCtx
  if (typeof document === "undefined") {
    measureCtx = null
    return null
  }
  try {
    const canvas = document.createElement("canvas")
    measureCtx = canvas.getContext("2d")
  } catch {
    measureCtx = null
  }
  return measureCtx
}

const widthCache = new Map<string, number>()

function measureTextWidth(text: string, font: string, fallbackCharWidth: number): number {
  if (!text) return 0
  const key = `${font}\u0000${text}`
  const cached = widthCache.get(key)
  if (cached !== undefined) return cached
  const ctx = getMeasureContext()
  let width: number
  if (ctx) {
    ctx.font = font
    width = ctx.measureText(text).width
  } else {
    width = text.length * fallbackCharWidth
  }
  if (widthCache.size > 2000) widthCache.clear()
  widthCache.set(key, width)
  return width
}

export function measureEdgeLabel(label: string): { readonly width: number; readonly height: number } {
  const textW = measureTextWidth(label, LABEL_FONT, 6.2)
  return {
    width: Math.max(28, Math.ceil(textW + 14)),
    height: 20,
  }
}

function wrapText(text: string, maxWidth: number, font: string, fallbackCharWidth: number): string[] {
  const clean = text.trim()
  if (!clean) return []
  const paragraphs = clean.split("\n")
  const lines: string[] = []
  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean)
    if (words.length === 0) continue
    let current = words[0]!
    for (let i = 1; i < words.length; i++) {
      const candidate = `${current} ${words[i]!}`
      if (measureTextWidth(candidate, font, fallbackCharWidth) <= maxWidth) {
        current = candidate
      } else {
        lines.push(current)
        current = words[i]!
      }
    }
    lines.push(current)
  }
  return lines
}

function maxContentWidthFor(shape: FlowShape): number {
  switch (shape) {
    case "connector":
      return 48
    case "decision":
      return 136
    case "card":
      return 228
    case "note":
      return 196
    default:
      return 192
  }
}

export function measureNode(node: FlowNode): MeasuredNode {
  const maxTextW = maxContentWidthFor(node.shape)
  const titleLines = wrapText(node.title, maxTextW, TITLE_FONT, 7.2)
  const subtitleLines = node.subtitle ? wrapText(node.subtitle, maxTextW, SUBTITLE_FONT, 6.0) : []

  const iconExtra = node.icon || node.shape === "pill" || node.status ? 18 : 0
  const badgeExtra = node.badge ? Math.ceil(measureTextWidth(node.badge, LABEL_FONT, 6) + 18) : 0

  let contentW = 0
  for (let i = 0; i < titleLines.length; i++) {
    const extra = i === 0 ? iconExtra + badgeExtra : 0
    contentW = Math.max(contentW, measureTextWidth(titleLines[i]!, TITLE_FONT, 7.2) + extra)
  }
  for (const line of subtitleLines) {
    contentW = Math.max(contentW, measureTextWidth(line, SUBTITLE_FONT, 6.0))
  }

  const titleH = Math.max(1, titleLines.length) * TITLE_LINE_H
  const subH = subtitleLines.length > 0 ? 3 + subtitleLines.length * SUBTITLE_LINE_H : 0
  let contentH = titleH + subH

  if (node.shape === "card" && node.meta && node.meta.length > 0) {
    contentH += 10 + node.meta.length * 18
    for (const row of node.meta) {
      const rowW = measureTextWidth(`${row.key}  ${row.value}`, SUBTITLE_FONT, 6.2) + 20
      contentW = Math.max(contentW, rowW)
    }
  }

  let width: number
  let height: number

  switch (node.shape) {
    case "connector": {
      const d = Math.max(46, Math.min(72, Math.ceil(Math.max(contentW, contentH) + 18)))
      width = d
      height = d
      break
    }
    case "decision": {
      // Inscribed rectangle inside a diamond has width = W/2 and height = H/2 at mid-slopes;
      // padding generously keeps labels crisp without clipping diagonal edges.
      width = Math.max(148, Math.ceil(contentW * 1.46 + 44))
      height = Math.max(66, Math.ceil(contentH * 1.65 + 32))
      break
    }
    case "pill": {
      width = Math.max(156, Math.ceil(contentW + 44))
      height = Math.max(40, Math.ceil(contentH + 22))
      break
    }
    case "subproc": {
      width = Math.max(176, Math.ceil(contentW + 52))
      height = Math.max(46, Math.ceil(contentH + 24))
      break
    }
    case "io":
    case "manual":
    case "prep": {
      width = Math.max(168, Math.ceil(contentW + 54))
      height = Math.max(48, Math.ceil(contentH + 24))
      break
    }
    case "manual-input": {
      width = Math.max(168, Math.ceil(contentW + 38))
      height = Math.max(54, Math.ceil(contentH + 30))
      break
    }
    case "database": {
      width = Math.max(160, Math.ceil(contentW + 38))
      height = Math.max(60, Math.ceil(contentH + 38))
      break
    }
    case "queue": {
      width = Math.max(168, Math.ceil(contentW + 48))
      height = Math.max(48, Math.ceil(contentH + 24))
      break
    }
    case "document":
    case "documents": {
      width = Math.max(168, Math.ceil(contentW + 38))
      height = Math.max(54, Math.ceil(contentH + 32))
      break
    }
    case "cloud": {
      width = Math.max(176, Math.ceil(contentW + 58))
      height = Math.max(62, Math.ceil(contentH + 38))
      break
    }
    case "offpage": {
      width = Math.max(156, Math.ceil(contentW + 38))
      height = Math.max(54, Math.ceil(contentH + 32))
      break
    }
    case "card": {
      width = Math.max(204, Math.ceil(contentW + 36))
      height = Math.max(56, Math.ceil(contentH + 28))
      break
    }
    default: {
      width = Math.max(172, Math.ceil(contentW + 38))
      height = Math.max(46, Math.ceil(contentH + 24))
      break
    }
  }

  // Round to even pixels so centers stay on crisp pixel boundaries.
  width = Math.ceil(width / 2) * 2
  height = Math.ceil(height / 2) * 2

  return {
    width,
    height,
    titleLines,
    subtitleLines,
    titleLineHeight: TITLE_LINE_H,
    subtitleLineHeight: SUBTITLE_LINE_H,
  }
}
