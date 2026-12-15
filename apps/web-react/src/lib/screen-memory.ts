import { BACKEND_CONFIG_KEY } from "~/backend/BackendConfig"
import { L0_HOLD_ATTRIBUTE, REMEMBERED_SCREEN_KEY } from "./l0"
import { withStorage } from "./web-storage"

const MAX_SHAPES = 900
/** Decorative art that stays as it is while loading (the mascot): index.html paints the image itself. */
const SKELETON_KEEP = "data-skeleton-keep"

type Skullet = typeof import("skullet/internal")
let skullet: Skullet | null = null
const loadSkullet = () => import("skullet/internal").then((module) => (skullet = module))

/**
 * One painted shape, in viewport px: [x, y, width, height, radius, style, main]. `style` -1 is a skeleton bar; any other
 * index names an entry of `s`: a surface's CSS, or `img:<path>` for art that stays (the mascot). `main` 1 marks the
 * route's own content, painted only when the page opens on the same path.
 */
type Shape = [number, number, number, number, string, number, 0 | 1]

/** The last settled screen as skullet draws it (on the design's Yuki-skeleton theme), painted by index.html before any JS. */
export interface RememberedScreen {
  readonly v: 2
  /** The Clerk user whose screen this is; the painter refuses it for anyone else's session cookie. */
  readonly u: string | null
  readonly p: string
  readonly w: number
  readonly h: number
  readonly at: number
  /** The page colour and the skeleton tokens, resolved: bar fill, sweep, sweep duration, reveal duration, easing. */
  readonly bg: string
  readonly base: string
  readonly hi: string
  readonly sweep: string
  readonly reveal: string
  readonly ease: string
  readonly s: readonly string[]
  readonly r: readonly Shape[]
}

interface Box {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

const intersect = (a: Box, b: Box): Box | null => {
  const box = { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) }
  return box.right - box.left >= 1 && box.bottom - box.top >= 1 ? box : null
}

const invisible = (color: string) => color === "transparent" || /(?:,\s*0|\/\s*0)\)$/.test(color)

interface ResolvedTokens {
  readonly key: string
  readonly bg: string
  readonly base: string
  readonly hi: string
  readonly sweep: string
  readonly reveal: string
  readonly ease: string
  readonly accentFills: ReadonlySet<string>
}

let cachedTokens: ResolvedTokens | null = null

function themeCacheKey(): string {
  const theme = document.documentElement.dataset.theme ?? ""
  const scheme =
    typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark"
  return `${theme}:${scheme}`
}

/** A probe resolves tokens once per theme so idle measurements never mutate document.body repeatedly. */
function resolveThemeTokens(): ResolvedTokens {
  const key = themeCacheKey()
  if (cachedTokens && cachedTokens.key === key) return cachedTokens
  const probe = document.createElement("i")
  probe.style.position = "fixed"
  probe.style.visibility = "hidden"
  probe.style.pointerEvents = "none"
  document.body.appendChild(probe)
  const read = (property: "color" | "transition-duration" | "transition-timing-function", token: string) => {
    probe.style.setProperty(property, `var(${token})`)
    return getComputedStyle(probe).getPropertyValue(property)
  }
  const readBg = (token: string) => {
    probe.style.removeProperty("background")
    probe.style.setProperty("background", `var(${token})`)
    return getComputedStyle(probe).backgroundColor
  }
  const base = read("color", "--skullet-base")
  const hi = read("color", "--skullet-highlight")
  const sweep = read("transition-duration", "--yk-dur-skeleton-sweep")
  const reveal = read("transition-duration", "--yk-dur-base")
  const ease = read("transition-timing-function", "--yk-ease-out")
  const accentFills = new Set(
    [readBg("--yk-btn-primary"), readBg("--yk-bubble-me"), readBg("--yk-switch-on")].filter(
      (color) => Boolean(color) && !invisible(color),
    ),
  )
  probe.remove()
  cachedTokens = {
    key,
    bg: getComputedStyle(document.body).backgroundColor,
    base,
    hi,
    sweep,
    reveal,
    ease,
    accentFills,
  }
  return cachedTokens
}

/** Surfaces keep their real colour: every visible background and border skullet left alone, clipped as on screen. */
function surfaces(
  app: HTMLElement,
  viewport: Box,
  covered: ReadonlySet<Element>,
  main: Element | null,
  tokens: ResolvedTokens,
  styles: string[],
  shapes: Shape[],
): void {
  const index = new Map<string, number>()
  const styleOf = (css: string) => {
    let at = index.get(css)
    if (at === undefined) {
      at = styles.push(css) - 1
      index.set(css, at)
    }
    return at
  }
  const walk = (parent: Element, clip: Box, inMain: boolean) => {
    for (const element of parent.children) {
      if (shapes.length >= MAX_SHAPES) return
      const style = getComputedStyle(element)
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue
      const box = intersect(element.getBoundingClientRect(), clip)
      if (!box) continue
      const isMain = inMain || element === main
      const at = [Math.round(box.left), Math.round(box.top), Math.round(box.right - box.left), Math.round(box.bottom - box.top)] as const
      if (element.hasAttribute(SKELETON_KEEP) && element instanceof HTMLImageElement) {
        const path = new URL(element.src, location.href)
        if (path.origin === location.origin) shapes.push([...at, style.borderRadius || "0", styleOf(`img:${path.pathname}`), isMain ? 1 : 0])
        continue
      }
      // What skullet drew as a block (an avatar, an image, an icon) is a bar, not a surface.
      if (covered.has(element) || element instanceof HTMLImageElement || element instanceof SVGElement) continue
      const rawBg = style.backgroundColor
      const mappedBg = tokens.accentFills.has(rawBg) ? tokens.base : rawBg
      const fill = invisible(mappedBg) ? "" : `background:${mappedBg}`
      const width = parseFloat(style.borderTopWidth) || 0
      const edge = width > 0 && style.borderTopStyle !== "none" && !invisible(style.borderTopColor) ? `box-shadow:inset 0 0 0 ${width}px ${style.borderTopColor}` : ""
      if (fill || edge) shapes.push([...at, style.borderRadius || "0", styleOf([fill, edge].filter(Boolean).join(";")), isMain ? 1 : 0])
      const clips = style.overflowX !== "visible" || style.overflowY !== "visible"
      walk(element, clips ? box : clip, isMain)
    }
  }
  walk(app, viewport, false)
}

/** Measures what is on screen now into the screen index.html paints on the next load. */
function measureScreen(userId: string | null): RememberedScreen | null {
  const app = document.getElementById("app")
  if (!skullet || !app || window.__kikoL0 || document.hidden) return null
  const viewport = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
  // Only a settled screen is worth remembering: nothing on screen loading, no dialog over it.
  const loading = [...app.querySelectorAll(`[aria-busy="true"], [${L0_HOLD_ATTRIBUTE}]`)].some((element) => intersect(element.getBoundingClientRect(), viewport))
  if (loading || document.querySelector("[role=dialog], [role=alertdialog]")) return null
  const main = app.querySelector("main")
  const mainBox = main?.getBoundingClientRect() ?? null
  const tokens = resolveThemeTokens()
  // Never mutate attributes on #app during live measurement: toggling CSS custom properties and
  // `transition: none` forces a synchronous style flush that makes every button/switch blink back on restore.
  let covered: ReadonlySet<Element> = new Set()
  const bars = skullet.measureSkeleton(app, app, { mark: false, onCovered: (set) => (covered = set) })
  const styles: string[] = []
  const shapes: Shape[] = []
  surfaces(app, viewport, covered, main, tokens, styles, shapes)
  for (const bar of bars) {
    if (shapes.length >= MAX_SHAPES) break
    const box = intersect({ left: bar.x, top: bar.y, right: bar.x + bar.width, bottom: bar.y + bar.height }, viewport)
    if (!box) continue
    const cx = (box.left + box.right) / 2
    const cy = (box.top + box.bottom) / 2
    const isMain = mainBox !== null && cx >= mainBox.left && cx <= mainBox.right && cy >= mainBox.top && cy <= mainBox.bottom
    shapes.push([Math.round(box.left), Math.round(box.top), Math.round(box.right - box.left), Math.max(2, Math.round(box.bottom - box.top)), bar.radius, -1, isMain ? 1 : 0])
  }
  if (shapes.length === 0) return null
  return {
    v: 2,
    u: userId,
    p: location.pathname,
    w: window.innerWidth,
    h: window.innerHeight,
    at: Date.now(),
    bg: tokens.bg,
    base: tokens.base,
    hi: tokens.hi,
    sweep: tokens.sweep,
    reveal: tokens.reveal,
    ease: tokens.ease,
    s: styles,
    r: shapes,
  }
}

const signedInUser = (): string | null =>
  withStorage("local", (store) => {
    try {
      const stored: unknown = JSON.parse(store.getItem(BACKEND_CONFIG_KEY) ?? "null")
      return typeof stored === "object" && stored !== null && "clerkUserId" in stored && typeof stored.clerkUserId === "string" ? stored.clerkUserId : null
    } catch {
      return null
    }
  }) ?? null

function rememberScreen(): void {
  const screen = measureScreen(signedInUser())
  if (screen) withStorage("local", (store) => store.setItem(REMEMBERED_SCREEN_KEY, JSON.stringify(screen)))
}

let installed = false
let timer: number | undefined
let lastMeasuredAt = 0
let pointerActive = false
const QUIET_MS = 3_000
const MIN_MEASURE_INTERVAL_MS = 4_000

/**
 * Keeps the remembered screen current: it is measured in an idle callback once the app has been quiet for a moment (no
 * DOM changes, scrolling or resizing). Never while the page unloads: that would hold the reload up by the measuring.
 */
export function installScreenMemory(): void {
  if (installed) return
  installed = true
  const app = document.getElementById("app")
  if (!app) return
  const runRemember = () => {
    if (pointerActive) return
    const now = Date.now()
    if (now - lastMeasuredAt < MIN_MEASURE_INTERVAL_MS) return
    lastMeasuredAt = now
    rememberScreen()
  }
  const quiet = () => {
    window.clearTimeout(timer)
    timer = window.setTimeout(() => (window.requestIdleCallback ?? ((run: () => void) => run()))(runRemember, { timeout: 2_000 }), QUIET_MS)
  }
  addEventListener("pointerdown", () => {
    pointerActive = true
  }, { capture: true, passive: true })
  addEventListener("pointerup", () => {
    pointerActive = false
  }, { capture: true, passive: true })
  addEventListener("pointercancel", () => {
    pointerActive = false
  }, { capture: true, passive: true })
  void loadSkullet().then(() => {
    quiet()
    new MutationObserver(() => {
      quiet()
    }).observe(app, { childList: true, subtree: true })
    addEventListener("scroll", quiet, { capture: true, passive: true })
    addEventListener("resize", quiet)
  })
}
