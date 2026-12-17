import { prefersReducedMotion } from "~/lib/motion"

/**
 * Deterministic compositor motion for streaming replies:
 * - Each spring is sampled once at module load into a CSS `linear()` easing.
 * - Every animated channel uses a single tracked animation ID (`composite: "replace"`) rather than
 *   stacking overlapping `composite: "add"` animations, so rapid bursts and virtualizer height
 *   corrections algebraically cancel instead of overshooting, drifting, or clipping.
 * - Column slide and row glide coordinate via a shared per-viewport timestamp so a collapsing status
 *   row never double-animates in opposite directions.
 */

/** A spring's position over its settle time as a CSS `linear()` easing, sampled every ~1/40 of it. */
function springEasing(omega: number, zeta: number): { readonly easing: string; readonly duration: number } {
  const position = (t: number) => {
    if (zeta >= 1) return 1 - (1 + omega * t) * Math.exp(-omega * t)
    const damped = omega * Math.sqrt(1 - zeta * zeta)
    return 1 - Math.exp(-zeta * omega * t) * (Math.cos(damped * t) + ((zeta * omega) / damped) * Math.sin(damped * t))
  }
  let duration = 0.05
  for (let t = 0.05; t < 3; t += 0.005) {
    if (Math.abs(1 - position(t)) > 0.002) duration = t + 0.005
  }
  const steps = 40
  const points: string[] = []
  for (let i = 0; i <= steps; i++) points.push(position((duration * i) / steps).toFixed(4))
  return { easing: `linear(${points.join(", ")})`, duration: Math.round(duration * 1000) }
}

/** A unit joining an open reply: crisp critically damped spring (settles cleanly in ~340ms). */
const ADD = springEasing(18, 1)
/** The first unit: the bubble grows in from nothing. */
const GROW = springEasing(22, 1)

/** How long after a turn stops its rows and column still glide: the reply is committed and settles in this window. */
const TURN_TAIL_MS = 2500
/** Maximum bottom reveal clip on a single prose bubble so fast bursts never hide multiple lines. */
const MAX_BUBBLE_REVEAL_PX = 84
/** Maximum column glide offset so tall visual cards never lag off-screen behind overflow clip. */
const MAX_COLUMN_SLIDE_PX = 180
/** Suppresses row glide when column slide already glided the viewport in the same layout tick. */
const COORDINATION_WINDOW_MS = 60

const lastColumnSlideAt = new WeakMap<HTMLElement, number>()
const openGenByBubble = new WeakMap<HTMLElement, number>()
// A width change is not a new streaming unit. LegendList can confirm a row
// shrink on the following frame, after the pointer/toggle has already settled.
const reflowUntil = new WeakMap<HTMLElement, number>()

export function resetMotionForReflow(viewport: HTMLElement): void {
  reflowUntil.set(viewport, performance.now() + 150)
  for (const animation of viewport.getAnimations?.({ subtree: true }) ?? []) {
    if (animation.id === "tk-col-slide" || animation.id === "tk-row-glide" || animation.id === "tk-open") {
      animation.cancel()
    }
  }
}

const still = () =>
  prefersReducedMotion() ||
  (typeof document !== "undefined" &&
    (document.hidden ||
      document.documentElement.hasAttribute("data-still") ||
      document.documentElement.dataset.rightPanelTransition === "1"))

const TRANSCRIPT_MOTION_IDS = new Set(["tk-open", "tk-part-in", "tk-row-glide", "tk-col-slide"])

/** Cancels any in-flight transcript WAAPI springs so a pane resize or toggle starts from settled geometry. */
export function cancelTranscriptMotion(root?: Element | null): void {
  if (typeof document === "undefined") return
  const scope = root ?? document.getElementById("main") ?? document.documentElement
  if (!scope || typeof scope.getAnimations !== "function") return
  for (const anim of scope.getAnimations({ subtree: true })) {
    if (TRANSCRIPT_MOTION_IDS.has(anim.id)) anim.cancel()
  }
  for (const node of scope.querySelectorAll<HTMLElement>("[data-tk-opening]")) {
    delete node.dataset.tkOpening
  }
  for (const viewport of scope.querySelectorAll<HTMLElement>("[data-timeline-viewport]")) {
    const content = viewport.firstElementChild
    if (content instanceof HTMLElement && content.style.overflowY === "clip") {
      content.style.overflowY = ""
    }
  }
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))

/** Reads the live Y translation (px) from an element's computed transform matrix without forcing layout. */
function currentTranslateY(element: Element): number {
  const transform = getComputedStyle(element).transform
  if (!transform || transform === "none") return 0
  if (typeof DOMMatrixReadOnly !== "undefined") {
    const y = new DOMMatrixReadOnly(transform).m42
    return Number.isFinite(y) ? y : 0
  }
  const m = /matrix\([^,]+,[^,]+,[^,]+,[^,]+,[^,]+,\s*(-?[\d.]+)\)/.exec(transform)
  return m ? Number.parseFloat(m[1]!) || 0 : 0
}

/** How much of the bubble's bottom a running opening still hides, so a new opening continues smoothly. */
function hiddenNow(element: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(element).getPropertyValue("--tk-reveal")) || 0
}

/**
 * Opens an actively streaming prose bubble from `fromHeight` to its laid-out height.
 * Sets `data-tk-opening="true"` strictly for the lifetime of the WAAPI animation so the airy mask
 * and reveal clip stay in 100% lockstep and automatically clear the instant the spring settles.
 */
export function openBubble(bubble: HTMLElement, fromHeight: number, radius: string): void {
  const height = bubble.offsetHeight
  const delta = height - fromHeight
  if (still() || fromHeight <= 0 || delta < 6) return
  const hidden = Math.min(delta + hiddenNow(bubble), Math.min(height * 0.42, MAX_BUBBLE_REVEAL_PX))
  if (hidden < 4) return
  for (const running of bubble.getAnimations()) {
    if (running.id === "tk-open") running.cancel()
  }
  const gen = (openGenByBubble.get(bubble) ?? 0) + 1
  openGenByBubble.set(bubble, gen)
  bubble.dataset.tkOpening = "true"
  const anim = bubble.animate(
    [
      { clipPath: `inset(0px 0px ${hidden}px 0px round ${radius})`, "--tk-reveal": `${hidden}px`, "--tk-air": "1.7em" },
      { clipPath: `inset(0px 0px 0px 0px round ${radius})`, "--tk-reveal": "0px", "--tk-air": "0px" },
    ],
    { id: "tk-open", duration: ADD.duration, easing: ADD.easing },
  )
  const finishOpen = () => {
    if (openGenByBubble.get(bubble) === gen) delete bubble.dataset.tkOpening
  }
  void anim.finished.then(finishOpen, finishOpen)
}

/** The first unit: the bubble grows from its top left corner. */
export function growBubble(bubble: HTMLElement, radius: string): void {
  if (still()) return
  const width = bubble.offsetWidth
  const height = bubble.offsetHeight
  for (const running of bubble.getAnimations()) {
    if (running.id === "tk-open") running.cancel()
  }
  const gen = (openGenByBubble.get(bubble) ?? 0) + 1
  openGenByBubble.set(bubble, gen)
  delete bubble.dataset.tkOpening
  bubble.animate(
    [
      { clipPath: `inset(0px ${Math.max(0, width - 58)}px ${Math.max(0, height - 34)}px 0px round ${radius})`, opacity: 0.6 },
      { clipPath: `inset(0px 0px 0px 0px round ${radius})`, opacity: 1 },
    ],
    { id: "tk-open", duration: GROW.duration, easing: GROW.easing },
  )
}

/**
 * Smoothly reveals each newly mounted top-level subtree inside a streaming OpenUI visual.
 * Filters out nested children whose ancestor is already animating in the same mutation batch and uses
 * a single replaced animation (`id: "tk-part-in"`) instead of `composite: "add"`, preventing stacked bounce.
 */
export function enterParts(root: HTMLElement): () => void {
  const observer = new MutationObserver((records) => {
    if (still()) return
    const added = new Set<HTMLElement>()
    for (const record of records) {
      for (const node of record.addedNodes) {
        // Leave chart internals, SVGs, and detached nodes alone.
        if (!(node instanceof HTMLElement) || !root.contains(node) || node.closest("svg, [data-visual-chart] *")) continue
        added.add(node)
      }
    }
    let count = 0
    for (const node of added) {
      if (count >= 12) break
      let parent = node.parentElement
      let ancestorAdded = false
      while (parent && parent !== root) {
        if (added.has(parent)) {
          ancestorAdded = true
          break
        }
        parent = parent.parentElement
      }
      if (ancestorAdded) continue
      for (const running of node.getAnimations()) {
        if (running.id === "tk-part-in") running.cancel()
      }
      node.animate(
        [{ opacity: 0.2, transform: "translateY(4px)" }, { opacity: 1, transform: "translateY(0px)" }],
        {
          id: "tk-part-in",
          duration: GROW.duration,
          delay: Math.min(count++, 4) * 28,
          fill: "backwards",
          easing: GROW.easing,
        },
      )
    }
  })
  observer.observe(root, { childList: true, subtree: true })
  return () => observer.disconnect()
}

const topOf = (style: string | null) => {
  const match = /(?:^|;)\s*top:\s*(-?[\d.]+)px/.exec(style ?? "")
  return match ? Number(match[1]) : null
}

/**
 * Rows that move up because something above them left or shrank glide smoothly into place on ADD.
 * Coordinates with `installColumnSlide` so a collapsing status row never double-animates, and tracks
 * a single replaced offset (`id: "tk-row-glide"`) so rapid virtualizer re-measurements never stack.
 */
export function installRowGlide(viewport: HTMLElement, active: () => boolean): () => void {
  const rowOf = (container: Element) => container.querySelector("[data-timeline-row-id]")?.getAttribute("data-timeline-row-id") ?? null
  const shown = new WeakMap<Element, string | null>()
  let lastActive = Number.NEGATIVE_INFINITY
  const observer = new MutationObserver((records) => {
    const now = performance.now()
    if (active()) lastActive = now
    const live = now - lastActive < TURN_TAIL_MS && !still() && now >= (reflowUntil.get(viewport) ?? 0)
    const colSlideAt = lastColumnSlideAt.get(viewport) ?? Number.NEGATIVE_INFINITY
    const columnHandled = now - colSlideAt < COORDINATION_WINDOW_MS
    for (const record of records) {
      const container = record.target
      if (!(container instanceof HTMLElement) || container.style.position !== "absolute") continue
      const row = rowOf(container)
      const before = shown.get(container)
      shown.set(container, row)
      if (!live || columnHandled || row === null || before !== row) continue
      const from = topOf(record.oldValue)
      const to = topOf(container.getAttribute("style"))
      if (from === null || to === null || to >= from || from - to > 600) continue
      const offset = clamp(currentTranslateY(container) + (from - to), 0, MAX_COLUMN_SLIDE_PX)
      for (const running of container.getAnimations()) {
        if (running.id === "tk-row-glide") running.cancel()
      }
      container.animate([{ transform: `translateY(${offset}px)` }, { transform: "translateY(0px)" }], {
        id: "tk-row-glide",
        duration: ADD.duration,
        easing: ADD.easing,
      })
    }
  })
  observer.observe(viewport, { attributes: true, attributeFilter: ["style"], attributeOldValue: true, subtree: true })
  return () => observer.disconnect()
}

/**
 * Turns the list's programmatic follow-to-end jumps into a single continuous compositor glide.
 * Tracks one deterministic Y offset (`id: "tk-col-slide"`) instead of stacking `composite: "add"`,
 * so consecutive virtualizer growth and height corrections cancel cleanly with zero bounce or clipping.
 */
export function installColumnSlide(viewport: HTMLElement, active: () => boolean): () => void {
  const contentOf = () => (viewport.firstElementChild instanceof HTMLElement ? viewport.firstElementChild : null)
  let top = viewport.scrollTop
  let height = contentOf()?.offsetHeight ?? 0
  let pendingShrinkUntil = 0
  let input = Number.NEGATIVE_INFINITY
  let lastActive = Number.NEGATIVE_INFINITY
  let wasActive = false
  let slideGen = 0

  const touched = (event: Event) => {
    if (event.type === "pointerdown") {
      const target = event.target
      const inViewport = target instanceof Node && viewport.contains(target)
      const inMinimap = target instanceof Element && Boolean(target.closest('[data-testid="timeline-minimap"]'))
      if (!inViewport && !inMinimap) return
    }
    if (event.type === "keydown") {
      const key = (event as KeyboardEvent).key
      const field = event.target instanceof HTMLElement && (event.target.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName))
      if (field || !/^(?:PageUp|PageDown|Home|End|ArrowUp|ArrowDown| )$/.test(key)) return
    }
    input = performance.now()
  }

  const slide = (moved: number) => {
    const content = contentOf()
    if (!content) return
    const parts = Array.from(content.children)
    if (parts.length === 0) return
    const existing = currentTranslateY(parts[0]!)
    const nextOffset = clamp(existing + moved, -MAX_COLUMN_SLIDE_PX, MAX_COLUMN_SLIDE_PX)
    // Only suppress row-glide during the shrinking/clamping case (moved < 0), where column slide
    // already compensates for the upward shift; downward growth (moved > 0) must not block row-glide.
    if (moved < 0) lastColumnSlideAt.set(viewport, performance.now())
    const gen = ++slideGen
    if (Math.abs(nextOffset) < 2) {
      for (const part of parts) {
        for (const running of part.getAnimations()) if (running.id === "tk-col-slide") running.cancel()
      }
      content.style.overflowY = ""
      return
    }
    content.style.overflowY = "clip"
    const slides = parts.map((part) => {
      for (const running of part.getAnimations()) if (running.id === "tk-col-slide") running.cancel()
      return part.animate([{ transform: `translateY(${nextOffset}px)` }, { transform: "translateY(0px)" }], {
        id: "tk-col-slide",
        duration: ADD.duration,
        easing: ADD.easing,
      })
    })
    void Promise.allSettled(slides.map((each) => each.finished)).then(() => {
      if (slideGen === gen) content.style.overflowY = ""
    })
  }

  const settle = () => {
    const now = performance.now()
    const nextTop = viewport.scrollTop
    const nextHeight = contentOf()?.offsetHeight ?? 0
    const moved = nextTop - top
    const grew = nextHeight - height
    top = nextTop
    if (moved === 0) {
      if (grew < 0) {
        height = nextHeight
        pendingShrinkUntil = now + 80
      }
      return
    }
    height = nextHeight
    const isActive = active()
    if (isActive && !wasActive) input = Number.NEGATIVE_INFINITY
    wasActive = isActive
    if (isActive) lastActive = now
    if (now - lastActive > TURN_TAIL_MS || now - input < 1000 || still() || now < (reflowUntil.get(viewport) ?? 0)) return
    const distance = viewport.scrollHeight - nextTop - viewport.clientHeight
    // Tolerates LegendList's 2-step estimate-then-measure scroll when growing at the end so step 1 never snaps.
    const atEnd = distance <= 2 || (moved > 0 && grew > 0 && distance <= Math.max(64, grew + 16))
    const shrank = grew < 0 || now < pendingShrinkUntil
    if (moved < 0 && shrank) pendingShrinkUntil = 0
    const follows = moved > 0 || (moved < 0 && shrank)
    if (follows && atEnd && Math.abs(moved) <= 600) slide(moved)
  }

  const native = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!
  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get: () => native.get!.call(viewport),
    set: (value: number) => {
      native.set!.call(viewport, value)
      settle()
    },
  })
  for (const method of ["scrollTo", "scrollBy"] as const) {
    const original = Element.prototype[method]
    Object.defineProperty(viewport, method, {
      configurable: true,
      value: function (this: Element, ...args: unknown[]) {
        Reflect.apply(original, this, args)
        settle()
      },
    })
  }
  const resize = new ResizeObserver(settle)
  const content = contentOf()
  if (content) resize.observe(content)
  const options = { passive: true, capture: true } as const
  const inputs = ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"] as const
  viewport.addEventListener("scroll", settle, { passive: true })
  for (const type of inputs) window.addEventListener(type, touched, options)
  return () => {
    resize.disconnect()
    viewport.removeEventListener("scroll", settle)
    for (const type of inputs) window.removeEventListener(type, touched, options)
    delete (viewport as { scrollTop?: number }).scrollTop
    delete (viewport as Partial<Element>).scrollTo
    delete (viewport as Partial<Element>).scrollBy
  }
}
