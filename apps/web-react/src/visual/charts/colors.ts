const CHART_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
  "var(--chart-7)",
  "var(--chart-8)",
] as const

const NAMED_COLORS: Record<string, string> = {
  accent: "var(--cds-fill-accent)",
  primary: "var(--chart-1)",
  blue: "var(--chart-1)",
  orange: "var(--chart-2)",
  aqua: "var(--chart-3)",
  teal: "var(--chart-3)",
  yellow: "var(--chart-6)",
  amber: "var(--chart-6)",
  magenta: "var(--chart-4)",
  pink: "var(--chart-4)",
  green: "var(--chart-5)",
  success: "var(--cds-chart-status-good)",
  good: "var(--cds-chart-status-good)",
  warning: "var(--cds-chart-status-warning)",
  warn: "var(--cds-chart-status-warning)",
  danger: "var(--cds-chart-status-critical)",
  bad: "var(--cds-chart-status-critical)",
  error: "var(--cds-chart-status-critical)",
  violet: "var(--chart-7)",
  purple: "var(--chart-8)",
  red: "var(--yk-red)",
  info: "var(--yk-info)",
  neutral: "var(--yk-text-secondary)",
  muted: "var(--cds-chart-muted)",
}

export function resolveChartColor(color: string | undefined, index: number): string {
  if (!color) return CHART_COLORS[index % CHART_COLORS.length]!
  const trimmed = color.trim()
  const lower = trimmed.toLowerCase()
  if (Object.hasOwn(NAMED_COLORS, lower)) return NAMED_COLORS[lower]!
  if (/^chart-[1-8]$/.test(lower)) return `var(--${lower})`
  if (trimmed.startsWith("var(--")) return trimmed
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed)) return trimmed
  if (/^(?:rgb|hsl|oklch|oklab)\(/.test(trimmed)) return trimmed
  return CHART_COLORS[index % CHART_COLORS.length]!
}

// Assign by identity, so sorting a legend or switching chart types keeps the
// same colors. Reserve explicit choices first and separate colliding siblings.
export function seriesColors(items: readonly { label: string; color?: string }[]): string[] {
  const used = new Set<string>()
  const names = items.map((item) => item.label.trim().toLowerCase())
  const explicit = items.map(({ color }, i) => {
    const status = names[i]!
    const choice =
      color ??
      (["success", "warning", "error", "danger", "good", "bad", "warn"].includes(status) ? status : undefined)
    if (!choice) return
    const resolved = resolveChartColor(choice, i)
    used.add(resolved)
    return resolved
  })
  const assigned = new Map<string, string>()
  const keys = new Set(names.filter((_, i) => !explicit[i]))
  for (const key of [...keys].sort()) {
    let hash = 0
    for (const char of key) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0
    // Keep the two violet accents for dense comparisons and explicit requests.
    const first = hash % 6
    const color =
      CHART_COLORS.map((_, i) => CHART_COLORS[i < 6 ? (first + i) % 6 : i]!).find(
        (candidate) => !used.has(candidate),
      ) ?? CHART_COLORS[first]!
    assigned.set(key, color)
    used.add(color)
  }
  return names.map((name, i) => explicit[i] ?? assigned.get(name)!)
}
