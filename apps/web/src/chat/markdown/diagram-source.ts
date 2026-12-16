/**
 * Themes every Mermaid diagram onto Kiko's Yuki tokens (index.css .tk-pele):
 * - Strips author theme directives (`%%{init}%%`), YAML front matter, `classDef`, `style`, and `linkStyle`.
 * - Keeps the four semantic flowchart tones (`:::ok`, `:::warn`, `:::fail`, `:::info`) and drops unknown classes.
 * - Maps sequence diagram `rect <color>` and `box <color>` fills to the nearest of Yuki's seven tints
 *   (`var(--dg-blue|aqua|green|yellow|orange|pink|violet)`) or neutral `var(--dg-group)`. Because CSS custom
 *   properties are not raw dark fills, pele keeps arrows and labels on Yuki tokens instead of forcing pure white.
 * What the model wrote is still what the Code view shows and copies.
 */
const TONES = new Set(["ok", "warn", "fail", "info"])

export type DiagramTint = "blue" | "aqua" | "green" | "yellow" | "orange" | "pink" | "violet" | "group"

const TINT_HUES: readonly (readonly [Exclude<DiagramTint, "group">, number])[] = [
  ["orange", 26],
  ["yellow", 42],
  ["green", 91],
  ["aqua", 178],
  ["blue", 211],
  ["violet", 257],
  ["pink", 335],
]

const KEYWORD_TINTS: Readonly<Record<string, DiagramTint>> = {
  transparent: "group",
  none: "group",
  white: "group",
  black: "group",
  gray: "group",
  grey: "group",
  silver: "group",
  slate: "blue",
  blue: "blue",
  navy: "blue",
  royal: "blue",
  sky: "blue",
  azure: "blue",
  steel: "blue",
  cornflower: "blue",
  cobalt: "blue",
  aqua: "aqua",
  cyan: "aqua",
  teal: "aqua",
  turquoise: "aqua",
  mint: "aqua",
  sea: "aqua",
  emerald: "aqua",
  green: "green",
  lime: "green",
  olive: "green",
  forest: "green",
  sage: "green",
  chartreuse: "green",
  yellow: "yellow",
  gold: "yellow",
  amber: "yellow",
  khaki: "yellow",
  lemon: "yellow",
  cream: "yellow",
  orange: "orange",
  coral: "orange",
  salmon: "orange",
  peach: "orange",
  tomato: "orange",
  brown: "orange",
  tan: "orange",
  sienna: "orange",
  chocolate: "orange",
  red: "pink",
  crimson: "pink",
  rose: "pink",
  pink: "pink",
  magenta: "pink",
  fuchsia: "pink",
  maroon: "pink",
  plum: "violet",
  purple: "violet",
  violet: "violet",
  lavender: "violet",
  indigo: "violet",
  orchid: "violet",
  thistle: "violet",
}

function rgbToHsl(r: number, g: number, b: number): { readonly h: number; readonly s: number; readonly l: number } {
  const rn = Math.max(0, Math.min(255, r)) / 255
  const gn = Math.max(0, Math.min(255, g)) / 255
  const bn = Math.max(0, Math.min(255, b)) / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  const d = max - min
  if (d < 1e-4) return { h: 0, s: 0, l }
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0)
  else if (max === gn) h = (bn - rn) / d + 2
  else h = (rn - gn) / d + 4
  return { h: (h * 60 + 360) % 360, s, l }
}

function hueToTint(hue: number, saturation: number): DiagramTint {
  if (saturation < 0.08) return "group"
  const norm = ((hue % 360) + 360) % 360
  let best: DiagramTint = "group"
  let bestDist = Infinity
  for (const [tone, target] of TINT_HUES) {
    const raw = Math.abs(norm - target)
    const dist = Math.min(raw, 360 - raw)
    if (dist < bestDist) {
      bestDist = dist
      best = tone
    }
  }
  return best
}

function parseRgbChannel(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed.endsWith("%")) {
    const pct = Number.parseFloat(trimmed.slice(0, -1))
    return Number.isFinite(pct) ? (pct / 100) * 255 : null
  }
  const n = Number.parseFloat(trimmed)
  return Number.isFinite(n) ? n : null
}

/** Maps any CSS color expression (rgb/rgba/hex/hsl/hsla/keyword) to the nearest Yuki diagram tint. */
export function nearestDiagramTint(rawColor: string): DiagramTint | null {
  const value = rawColor.trim().toLowerCase()
  if (!value) return null

  // Preserve an already-mapped Yuki tint variable.
  const existing = /^var\(--dg-(blue|aqua|green|yellow|orange|pink|violet|group)\)$/.exec(value)
  if (existing) return existing[1] as DiagramTint

  // Hex: #rgb, #rgba, #rrggbb, #rrggbbaa
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(value)
  if (hex) {
    const digits = hex[1]!
    let r: number
    let g: number
    let b: number
    if (digits.length === 3 || digits.length === 4) {
      r = Number.parseInt(digits[0]! + digits[0]!, 16)
      g = Number.parseInt(digits[1]! + digits[1]!, 16)
      b = Number.parseInt(digits[2]! + digits[2]!, 16)
    } else {
      r = Number.parseInt(digits.slice(0, 2), 16)
      g = Number.parseInt(digits.slice(2, 4), 16)
      b = Number.parseInt(digits.slice(4, 6), 16)
    }
    const { h, s } = rgbToHsl(r, g, b)
    return hueToTint(h, s)
  }

  // rgb(...) / rgba(...)
  const rgb = /^rgba?\(\s*([^,/\s]+)\s*[,\s]\s*([^,/\s]+)\s*[,\s]\s*([^,/\s)]+)(?:[\s,/]+([^)]+))?\s*\)$/.exec(value)
  if (rgb) {
    const r = parseRgbChannel(rgb[1]!)
    const g = parseRgbChannel(rgb[2]!)
    const b = parseRgbChannel(rgb[3]!)
    if (r === null || g === null || b === null) return "group"
    const { h, s } = rgbToHsl(r, g, b)
    return hueToTint(h, s)
  }

  // hsl(...) / hsla(...)
  const hsl = /^hsla?\(\s*([+-]?[\d.]+)(?:deg)?\s*[,\s]\s*([\d.]+)%\s*[,\s]\s*([\d.]+)%(?:[\s,/]+([^)]+))?\s*\)$/.exec(value)
  if (hsl) {
    const h = Number.parseFloat(hsl[1]!)
    const s = Number.parseFloat(hsl[2]!) / 100
    if (!Number.isFinite(h) || !Number.isFinite(s)) return "group"
    return hueToTint(h, s)
  }

  // Named colors (including light/dark/medium/pale/deep/dim/bright prefixes).
  if (/^[a-z]+$/.test(value)) {
    const direct = KEYWORD_TINTS[value]
    if (direct) return direct
    for (const [stem, tint] of Object.entries(KEYWORD_TINTS)) {
      if (stem.length >= 4 && value.includes(stem)) return tint
    }
  }

  return null
}

function rewriteSequenceLine(line: string): string {
  // `rect rgb(30, 58, 95)` -> `rect var(--dg-blue)`
  const rectMatch = /^(\s*rect\s+)(.+?)(\s*)$/i.exec(line)
  if (rectMatch) {
    const tint = nearestDiagramTint(rectMatch[2]!) ?? "group"
    return `${rectMatch[1]!}var(--dg-${tint})${rectMatch[3]!}`
  }

  // `box rgb(30, 58, 95) Backend` or `box Purple Backend` -> `box var(--dg-blue) Backend`
  const boxFunc = /^(\s*box\s+)((?:rgba?|hsla?)\([^)]*\))(\s+.*|\s*)$/i.exec(line)
  if (boxFunc) {
    const tint = nearestDiagramTint(boxFunc[2]!) ?? "group"
    return `${boxFunc[1]!}var(--dg-${tint})${boxFunc[3]!}`
  }
  const boxToken = /^(\s*box\s+)([^\s]+)(\s+.*|\s*)$/i.exec(line)
  if (boxToken) {
    const tint = nearestDiagramTint(boxToken[2]!)
    if (tint !== null) {
      return `${boxToken[1]!}var(--dg-${tint})${boxToken[3]!}`
    }
  }

  return line
}

export function themedDiagramSource(source: string): string {
  let text = source.replace(/%%\{[\s\S]*?\}%%\s*\n?/g, "")
  text = text.replace(/^---\n[\s\S]*?\n---\n/, "")
  const isSequence = /^\s*sequenceDiagram\b/m.test(text)
  const lines = text
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim()
      if (/^(?:classDef|style|linkStyle)\s/.test(trimmed)) return false
      // `class A,B fail` assigns a class: keep it for a tone, drop it otherwise.
      const assignment = /^class\s+[^\s]+\s+([\w-]+)\s*;?$/.exec(trimmed)
      if (assignment && !TONES.has(assignment[1]!)) return false
      return true
    })
    .map((line) => (isSequence ? rewriteSequenceLine(line) : line))
  return lines.join("\n").replace(/:::([\w-]+)/g, (match, name: string) => (TONES.has(name) ? match : ""))
}
