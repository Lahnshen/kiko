import { CanvasRenderer, SVGRenderer } from "echarts/renderers"
import type { ComponentType, CSSProperties, ReactNode } from "preact/compat"
import * as echarts from "echarts/core"

export const ECHARTS_RENDERERS = {
  canvas: "canvas",
  svg: "svg",
} as const

export type EChartsRenderer = (typeof ECHARTS_RENDERERS)[keyof typeof ECHARTS_RENDERERS]

export const DEFAULT_ECHARTS_RENDERER = ECHARTS_RENDERERS.canvas

echarts.use([CanvasRenderer, SVGRenderer])

// Yuki themes are dark-only (Lighter & Moss). Map both EvilCharts theme keys so user configs
// passing either `{ dark: [...] }` or `{ light: [...] }` resolve cleanly inside Yuki artifacts.
export const THEMES = { light: "", dark: "" } as const
export type ThemeKey = keyof typeof THEMES
export const THEME_KEYS = Object.keys(THEMES) as ThemeKey[]

export const YUKI_VIZ_TOKENS = [
  "var(--yk-viz-1)",
  "var(--yk-viz-2)",
  "var(--yk-viz-3)",
  "var(--yk-viz-4)",
  "var(--yk-viz-5)",
  "var(--yk-viz-6)",
  "var(--yk-viz-7)",
  "var(--yk-viz-8)",
] as const

export const YUKI_VIZ_FALLBACKS = [
  "#8A7CC0",
  "#7FB8F4",
  "#6FD3CF",
  "#F6C453",
  "#B9A2F2",
  "#A3CF7A",
  "#F2A66B",
  "#F08CB5",
] as const

export type AtLeastOneThemeColor =
  | { light: string[]; dark?: string[] }
  | { light?: string[]; dark: string[] }

export type ChartConfig = Record<
  string,
  {
    label?: ReactNode
    icon?: ComponentType
    colors?: AtLeastOneThemeColor
  }
>

export type ChartSeriesShorthand =
  | string
  | {
      readonly key?: string
      readonly dataKey?: string
      readonly label?: ReactNode
      readonly name?: ReactNode
      readonly color?: string
    }

const DEFAULT_CATEGORY_KEYS = new Set(["x", "name", "label", "category", "date", "day", "month", "year", "time", "timestamp", "id"])

/**
 * Normalizes an optional/partial `ChartConfig` so charts never throw on missing `config`,
 * accept `series` shorthand arrays, and auto-infer numeric columns from `data` when needed.
 */
export function normalizeChartConfig(
  config: ChartConfig | null | undefined,
  data?: readonly Record<string, unknown>[] | null,
  options?: {
    readonly series?: readonly ChartSeriesShorthand[] | null
    readonly excludeKeys?: readonly (string | undefined)[]
    readonly fallbackKeys?: readonly string[]
  },
): ChartConfig {
  if (config && typeof config === "object" && !Array.isArray(config)) {
    const out: ChartConfig = {}
    for (const [key, raw] of Object.entries(config)) {
      out[key] = raw && typeof raw === "object" ? raw : { label: key }
    }
    if (Object.keys(out).length > 0) return out
  }

  const out: ChartConfig = {}
  if (Array.isArray(options?.series) && options.series.length > 0) {
    for (const entry of options.series) {
      if (typeof entry === "string" && entry.trim()) {
        out[entry.trim()] = { label: entry.trim() }
      } else if (entry && typeof entry === "object") {
        const key = (entry.key ?? entry.dataKey ?? "").trim()
        if (!key) continue
        out[key] = {
          label: entry.label ?? entry.name ?? key,
          ...(entry.color ? { colors: { dark: [entry.color], light: [entry.color] } } : {}),
        }
      }
    }
    if (Object.keys(out).length > 0) return out
  }

  if (Array.isArray(options?.fallbackKeys) && options.fallbackKeys.length > 0) {
    for (const key of options.fallbackKeys) {
      if (key) out[key] = { label: key }
    }
    if (Object.keys(out).length > 0) return out
  }

  if (Array.isArray(data) && data.length > 0) {
    const excluded = new Set(
      (options?.excludeKeys ?? []).filter((k): k is string => typeof k === "string" && k.length > 0),
    )
    const sample = data.find((row) => row && typeof row === "object")
    if (sample) {
      for (const [key, val] of Object.entries(sample)) {
        if (excluded.has(key) || DEFAULT_CATEGORY_KEYS.has(key.toLowerCase())) continue
        if (typeof val === "number" && Number.isFinite(val)) {
          out[key] = { label: key }
        }
      }
      // Fallback: if all keys were in DEFAULT_CATEGORY_KEYS, still pick any numeric column.
      if (Object.keys(out).length === 0) {
        for (const [key, val] of Object.entries(sample)) {
          if (excluded.has(key)) continue
          if (typeof val === "number" && Number.isFinite(val)) {
            out[key] = { label: key }
          }
        }
      }
    }
  }
  return out
}

export function getColorsCount(item?: ChartConfig[string] | null): number {
  if (!item?.colors) return 1
  const counts = THEME_KEYS.map((theme) => item.colors?.[theme]?.length ?? 0)
  return Math.max(...counts, 1)
}

export function distributeColors(colors: string[], maxCount: number): string[] {
  const available = colors.length
  if (available === 0) return Array.from({ length: maxCount }, () => YUKI_VIZ_TOKENS[0])
  if (available >= maxCount) return colors.slice(0, maxCount)

  const result: string[] = []
  const baseSlots = Math.floor(maxCount / available)
  const extraSlots = maxCount % available

  for (let i = 0; i < available; i++) {
    const isExtra = i >= available - extraSlots
    const slots = baseSlots + (isExtra ? 1 : 0)
    const color = colors[i] ?? colors[0] ?? YUKI_VIZ_TOKENS[0]
    for (let j = 0; j < slots; j++) result.push(color)
  }

  return result
}

/**
 * Sanitizes an arbitrary series/node key into a safe CSS custom property suffix
 * so keys with spaces or punctuation (e.g. "US Revenue") never break `--color-*` declarations.
 */
export function cssKey(key: string): string {
  const cleaned = String(key ?? "").trim().replace(/[^A-Za-z0-9_-]/g, "-")
  return cleaned || "series"
}

export function mergeChartClassName(className?: string, cls?: string): string {
  return ["yk-chart", className, cls].filter((v): v is string => typeof v === "string" && v.trim().length > 0).join(" ")
}

export function mergeChartRootStyle(
  height?: number | string,
  style?: CSSProperties | string,
): CSSProperties | string | undefined {
  if (height === undefined) return style
  const hStr = typeof height === "number" ? `${height}px` : height
  if (typeof style === "string") {
    return `height:${hStr};min-height:${hStr};${style}`
  }
  return { height: hStr, minHeight: hStr, ...style }
}

/**
 * Emits `--color-{key}-{n}` scoped to `[data-chart="{id}"]`.
 * Prefers `item.colors.dark`, falls back to `item.colors.light`, and if `colors` is omitted,
 * automatically assigns Yuki's `--yk-viz-1..8` categorical palette in order.
 */
export function buildChartCss(id: string, config?: ChartConfig | null, extraKeys?: readonly string[]): string {
  const safeConfig: ChartConfig = config && typeof config === "object" ? config : {}
  const keys = Array.from(new Set([...Object.keys(safeConfig), ...(extraKeys ?? [])]))
  if (!keys.length) return ""

  const decls: string[] = []
  keys.forEach((key, seriesIdx) => {
    const rawItem = safeConfig[key]
    const item = rawItem && typeof rawItem === "object" ? rawItem : {}
    const authored = item.colors?.dark?.length
      ? item.colors.dark
      : item.colors?.light?.length
        ? item.colors.light
        : [YUKI_VIZ_TOKENS[seriesIdx % YUKI_VIZ_TOKENS.length]!]
    const count = getColorsCount(item)
    const distributed = distributeColors(authored, count)
    const safeKey = cssKey(key)
    distributed.forEach((color, index) => {
      decls.push(`  --color-${safeKey}-${index}: ${color};`)
    })
  })

  return `[data-chart="${id}"] {\n${decls.join("\n")}\n}`
}

let normalizerCtx: CanvasRenderingContext2D | null = null
export function normalizeColor(value: string): string {
  const raw = value.trim()
  if (!raw || typeof document === "undefined") return raw

  if (!normalizerCtx) {
    try {
      const canvas = document.createElement("canvas")
      canvas.width = 1
      canvas.height = 1
      normalizerCtx = canvas.getContext("2d", { willReadFrequently: true })
    } catch {
      normalizerCtx = null
    }
  }
  if (!normalizerCtx) return raw

  try {
    normalizerCtx.clearRect(0, 0, 1, 1)
    // Sentinel color detects invalid CSS color strings instead of silently turning them black.
    normalizerCtx.fillStyle = "#010203"
    normalizerCtx.fillStyle = raw
    if (normalizerCtx.fillStyle === "#010203" && raw.toLowerCase() !== "#010203" && raw !== "rgb(1, 2, 3)") {
      return raw
    }
    normalizerCtx.fillRect(0, 0, 1, 1)
    const data = normalizerCtx.getImageData(0, 0, 1, 1).data
    const r = data[0] ?? 0
    const g = data[1] ?? 0
    const b = data[2] ?? 0
    const a = data[3] ?? 255
    return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`
  } catch {
    return raw
  }
}

export function withAlpha(color: string, alpha: number): string {
  const match = color.match(/rgba?\(([^)]+)\)/)
  if (!match?.[1]) return color
  const parts = match[1].split(",").map((p) => p.trim())
  const r = parts[0] ?? "0"
  const g = parts[1] ?? "0"
  const b = parts[2] ?? "0"
  const a = parts[3]
  const base = a === undefined ? 1 : Number.parseFloat(a) || 0
  return `rgba(${r}, ${g}, ${b}, ${(base * alpha).toFixed(3)})`
}

export type ResolvedColors = {
  series: Record<string, string[]>
  tokens: {
    mutedForeground: string
    border: string
    foreground: string
    background: string
  }
}

function readCssToken(
  computed: CSSStyleDeclaration,
  names: readonly string[],
  fallback: string,
): string {
  for (const name of names) {
    const val = computed.getPropertyValue(name).trim()
    if (val) return normalizeColor(val)
  }
  return normalizeColor(fallback)
}

/**
 * Reads series colors & Yuki v3 tokens directly from the live DOM (zero shadcn/Tailwind probe).
 */
export function resolveColors(
  container: HTMLElement,
  config: ChartConfig | null | undefined,
  seriesKeys: string[],
): ResolvedColors {
  const safeConfig: ChartConfig = config && typeof config === "object" ? config : {}
  const computed = getComputedStyle(container)
  const series: Record<string, string[]> = {}

  seriesKeys.forEach((key, idx) => {
    const item = safeConfig[key] ?? {}
    const count = getColorsCount(item)
    const fallback = YUKI_VIZ_FALLBACKS[idx % YUKI_VIZ_FALLBACKS.length]!
    const slots: string[] = []
    const safeKey = cssKey(key)
    for (let n = 0; n < count; n++) {
      const raw = computed.getPropertyValue(`--color-${safeKey}-${n}`).trim()
      if (raw) {
        slots.push(normalizeColor(raw))
      } else {
        const vizToken = computed.getPropertyValue(`--yk-viz-${(idx % 8) + 1}`).trim()
        slots.push(normalizeColor(vizToken || fallback))
      }
    }
    series[key] = slots
  })

  const tokens = {
    mutedForeground: readCssToken(computed, ["--yk-text-muted", "--cds-chart-muted"], "#8C8C8C"),
    border: readCssToken(computed, ["--yk-line", "--cds-chart-grid"], "rgba(255, 255, 255, 0.09)"),
    foreground: readCssToken(computed, ["--yk-text-primary"], "#F3F3F3"),
    background: readCssToken(computed, ["--yk-bg-canvas", "--yk-n-1"], "#141414"),
  }

  return { series, tokens }
}

export function seriesPaint(slots: string[]): string | echarts.graphic.LinearGradient {
  if (slots.length <= 1) return slots[0] ?? YUKI_VIZ_FALLBACKS[0]
  const stops = slots.map((color, i) => ({ offset: i / (slots.length - 1), color }))
  return new echarts.graphic.LinearGradient(0, 0, 1, 0, stops)
}

export function indicatorBackground(key: string, colorsCount: number): string {
  const safeKey = cssKey(key)
  if (colorsCount <= 1) return `var(--color-${safeKey}-0)`
  const stops = Array.from({ length: colorsCount }, (_, i) => {
    const offset = (i / (colorsCount - 1)) * 100
    return `var(--color-${safeKey}-${i}) ${offset}%`
  }).join(", ")
  return `linear-gradient(to right, ${stops})`
}

export function flattenColor(color: string, base: string): string {
  const parse = (value: string): [number, number, number, number] => {
    const parts = value
      .match(/rgba?\(([^)]+)\)/)?.[1]
      ?.split(",")
      .map((part) => Number.parseFloat(part))
    if (!parts || parts.length < 3) return [0, 0, 0, 1]
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 1]
  }
  const [r, g, b, a] = parse(color)
  const [baseR, baseG, baseB] = parse(base)
  const mix = (channel: number, baseChannel: number) =>
    Math.round(channel * a + baseChannel * (1 - a))
  return `rgb(${mix(r, baseR)}, ${mix(g, baseG)}, ${mix(b, baseB)})`
}
