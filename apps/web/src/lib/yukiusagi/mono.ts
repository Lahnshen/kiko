import { yukiusagi } from "./index"

/* Vendored from yukiusagi (MIT, see LICENSE beside this file). The line face follows yuki-mono-faces.md. */

export const AGENT_HUES = [
  "#A78BFA", // 0 Violet
  "#F59E0B", // 1 Amber
  "#F472B6", // 2 Pink
  "#38BDF8", // 3 Sky
  "#2DD4BF", // 4 Teal
  "#A3E635", // 5 Lime
  "#FB7185", // 6 Coral
  "#818CF8", // 7 Indigo
] as const

/** `text-secondary` on Lighter. Working faces stay grey until the agent settles. */
export const WORKING_FACE_COLOR = "var(--cds-text-secondary, #8B8D87)"

/** An agent's colour: launch order within its parent chat, round the list. Persisted on the agent. */
export function agentHue(launchIndex: number): string {
  const idx =
    ((Math.trunc(launchIndex) % AGENT_HUES.length) + AGENT_HUES.length) % AGENT_HUES.length
  return AGENT_HUES[idx]!
}

const monoCache = new Map<string, string>()
const MONO_CACHE_MAX = 256

/**
 * The agent's yukiusagi as a line face: back ear, body loaf, front ear, two solid eye dots.
 * Rules (yuki-mono-faces.md):
 * - Single colour via `currentColor`.
 * - 1.4px non-scaling-stroke with round joins at every size.
 * - Closed shapes filled with `var(--yk-bg)` so the back ear stays hidden behind the body.
 * - Throws if body or eyes cannot be extracted (fail loudly on upstream markup drift).
 *
 * `eye: "nanten"` is pinned because the default eyes may draw `<ellipse>`/`<path>` rather than
 * circles for some flavours, which the extraction below could not read. Every trait hashes
 * independently, so pinning the eye leaves facing, ears and body loaf identical.
 */
export function yukiMono(name: string): string {
  const key = name.trim() || "agent"
  const cached = monoCache.get(key)
  if (cached !== undefined) return cached

  const svg = yukiusagi(key, {
    eye: "nanten",
    charm: "none",
    outfit: "none",
    pattern: "none",
    blush: false,
    mouth: false,
  })
  const facing = /<g transform="(translate\(120 0\) scale\(-1 1\))">/.exec(svg)?.[1] ?? ""
  const ears = [
    ...svg.matchAll(/<g transform="(translate\([^)]*\) rotate\([^)]*\))"><path d="([^"]+)"/g),
  ]
  const body = /<\/g><path d="([^"]+)" fill="#[0-9A-Fa-f]{6}"\/><g clip-path/.exec(svg)?.[1]
  if (!body) throw new Error(`yukiMono: no body in yukiusagi("${key}")`)

  const eyes: [number, number, number][] = []
  for (const m of svg.matchAll(
    /<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)" fill="#[0-9A-Fa-f]{6}"\/>/g,
  )) {
    const [cx, cy, r] = [Number(m[1]), Number(m[2]), Number(m[3])]
    if (r < 2.5 || eyes.some(([x, y]) => Math.abs(cx - x) < 4 && Math.abs(cy - y) < 4)) continue
    eyes.push([cx, cy, r])
  }
  if (eyes.length < 2) throw new Error(`yukiMono: expected 2 eyes in yukiusagi("${key}")`)

  const closedLine = `fill="var(--yk-bg)" stroke="currentColor" stroke-width="1.4" vector-effect="non-scaling-stroke" stroke-linejoin="round"`
  const openLine = `fill="none" stroke="currentColor" stroke-width="1.4" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"`
  const ear = (match: RegExpMatchArray) => {
    const t = match[1]!
    const d = match[2]!
    return `<g transform="${t}"><path d="${d}" ${d.endsWith("Z") ? closedLine : openLine}/></g>`
  }

  const parts = [
    ears[0] ? ear(ears[0]) : "",
    `<path d="${body}" ${closedLine}/>`,
    ...ears.slice(1).map(ear),
    ...eyes
      .slice(0, 2)
      .map(
        ([cx, cy, r]) => `<circle cx="${cx}" cy="${cy}" r="${r.toFixed(2)}" fill="currentColor"/>`,
      ),
  ]
  const out = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="6 0 108 108" aria-hidden="true"><g transform="${facing}">${parts.join("")}</g></svg>`

  if (monoCache.size >= MONO_CACHE_MAX) {
    const oldest = monoCache.keys().next().value
    if (oldest !== undefined) monoCache.delete(oldest)
  }
  monoCache.set(key, out)
  return out
}
