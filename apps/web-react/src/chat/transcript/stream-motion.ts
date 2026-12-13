import { prefersReducedMotion } from "~/lib/motion"

/**
 * The motion of a streaming reply, measured from the Claude Duet recording frame by frame (60 fps): each time a unit
 * lands the column slides up on a critically damped spring at ω ≈ 14 (41% of the way in 100 ms, 77% by 200 ms, at rest
 * by ~450 ms). The bubble opens on the same spring, so its bottom edge holds still on screen while the new line is
 * uncovered from the top. The first unit grows the bubble from nothing on ω 22. New words fade in over 140 ms.
 *
 * Everything here is a Web Animation on transform, clip-path or opacity: the compositor runs it and no script runs
 * per frame. A spring becomes a CSS `linear()` easing once, at module load.
 */

/** A spring's position over its settle time as a CSS `linear()` easing, sampled every ~1/40 of it. */
export function springEasing(omega: number, zeta: number): { readonly easing: string; readonly duration: number } {
  const position = (t: number) => {
    if (zeta >= 1) return 1 - (1 + omega * t) * Math.exp(-omega * t)
    const damped = omega * Math.sqrt(1 - zeta * zeta)
    return 1 - Math.exp(-zeta * omega * t) * (Math.cos(damped * t) + ((zeta * omega) / damped) * Math.sin(damped * t))
  }
  // Settled once within 0.2% of rest for good.
  let duration = 0.05
  for (let t = 0.05; t < 3; t += 0.005) {
    if (Math.abs(1 - position(t)) > 0.002) duration = t + 0.005
  }
  const steps = 40
  const points: string[] = []
  for (let i = 0; i <= steps; i++) points.push(position((duration * i) / steps).toFixed(4))
  return { easing: `linear(${points.join(", ")})`, duration: Math.round(duration * 1000) }
}

/** A unit joining an open reply: the column slide and the bubble opening share it. */
export const ADD = springEasing(14, 1)
/** The first unit: the bubble grows in from nothing. */
export const GROW = springEasing(22, 1)
const FADE_MS = 140

/** How long after a turn stops its rows and column still glide: the reply is committed and settles in this window. */
const TURN_TAIL_MS = 2500

const still = () => prefersReducedMotion() || (typeof document !== "undefined" && document.hidden)

/** How much of the reply's bottom a running opening still hides, so a new opening continues from where the last one is. */
function hiddenNow(element: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(element).getPropertyValue("--tk-reveal")) || 0
}

/**
 * Opens `bubble` from `fromHeight` (what showed before this unit) to its laid-out height: the bubble is already its new
 * size, and its edge sweeps down over the added lines. The bubble itself keeps a crisp rounded edge (the clip); its text
 * fades out above that edge (index.css [data-air] .chat-markdown follows --tk-reveal and --tk-air), so new words
 * surface softly and never get cut by a hard line. The fade rides the edge and shrinks to nothing as the lines land, so
 * text that has arrived is fully bright even while the model pauses.
 */
export function openBubble(bubble: HTMLElement, fromHeight: number, radius: string): void {
  const height = bubble.offsetHeight
  if (still() || fromHeight <= 0 || height <= fromHeight) return
  const hidden = height - fromHeight + hiddenNow(bubble)
  for (const running of bubble.getAnimations()) if (running.id === "tk-open") running.cancel()
  bubble.animate(
    [
      { clipPath: `inset(0px 0px ${hidden}px 0px round ${radius})`, "--tk-reveal": `${hidden}px`, "--tk-air": "1.7em" },
      { clipPath: `inset(0px 0px 0px 0px round ${radius})`, "--tk-reveal": "0px", "--tk-air": "0px" },
    ],
    { id: "tk-open", duration: ADD.duration, easing: ADD.easing },
  )
}

/** The first unit: the bubble grows from its top left corner. */
export function growBubble(bubble: HTMLElement, radius: string): void {
  if (still()) return
  const width = bubble.offsetWidth
  const height = bubble.offsetHeight
  bubble.animate(
    [
      { clipPath: `inset(0px ${Math.max(0, width - 58)}px ${Math.max(0, height - 34)}px 0px round ${radius})`, opacity: 0.6 },
      { clipPath: `inset(0px 0px 0px 0px round ${radius})`, opacity: 1 },
    ],
    { id: "tk-open", duration: GROW.duration, easing: GROW.easing },
  )
}

/** New words fade in, a beat after the bubble starts to open. */
export function fadeIn(elements: Iterable<Element>, delay: number): void {
  if (still()) return
  for (const element of elements) {
    element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, delay, easing: "ease-out", fill: "backwards" })
  }
}

/**
 * Fades in and lifts each part a streaming visual adds (an OpenUI statement's component) the moment it mounts, so a
 * new KPI or chart never pops in. A part inside an SVG is the chart's own drawing and is left to it.
 */
export function enterParts(root: HTMLElement): () => void {
  const observer = new MutationObserver((records) => {
    if (still()) return
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLElement) || node.closest("svg")) continue
        node.animate([{ opacity: 0.35, transform: "translateY(6px)" }, { opacity: 1, transform: "translateY(0px)" }], {
          duration: ADD.duration,
          easing: ADD.easing,
          composite: "add",
        })
      }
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
 * Rows that move up because something above them left or shrank (the live "Working" row when a reply settles, a step
 * folding away) glide up into the space on ADD instead of jumping. The list positions each row with `top`; a row that
 * keeps its content and moves up starts where it was and slides to its place. Only while a turn runs or has just
 * ended: a row measured while the reader browses history is not animated, and neither is one that moves down (it would
 * slide over what opened above it).
 */
export function installRowGlide(viewport: HTMLElement, active: () => boolean): () => void {
  const rowOf = (container: Element) => container.querySelector("[data-timeline-row-id]")?.getAttribute("data-timeline-row-id") ?? null
  const shown = new WeakMap<Element, string | null>()
  let lastActive = Number.NEGATIVE_INFINITY
  const observer = new MutationObserver((records) => {
    if (active()) lastActive = performance.now()
    const live = performance.now() - lastActive < TURN_TAIL_MS && !still()
    for (const record of records) {
      const container = record.target
      if (!(container instanceof HTMLElement) || container.style.position !== "absolute") continue
      const row = rowOf(container)
      const before = shown.get(container)
      shown.set(container, row)
      if (!live || row === null || before !== row) continue
      const from = topOf(record.oldValue)
      const to = topOf(container.getAttribute("style"))
      if (from === null || to === null || to >= from || from - to > 600) continue
      container.animate([{ transform: `translateY(${from - to}px)` }, { transform: "translateY(0px)" }], {
        duration: ADD.duration,
        easing: ADD.easing,
        composite: "add",
      })
    }
  })
  observer.observe(viewport, { attributes: true, attributeFilter: ["style"], attributeOldValue: true, subtree: true })
  return () => observer.disconnect()
}

/**
 * Turns the list's jumps to its end into slides: when the reply grows while the reader is at the end, the list scrolls
 * by the growth at once; the content is moved back down by that much and glides up on ADD. Slides that overlap add up
 * (composite "add"), so a burst of units is one continuous glide. A reader's own scroll never slides.
 *
 * What slides is each part of the content (header, rows, footer) inside the content box, which clips them vertically:
 * moved down, they would otherwise add to the list's scrollable height, and the list's own follow-to-end would scroll
 * into that extra height and undo the glide in one frame.
 */
export function installColumnSlide(viewport: HTMLElement, active: () => boolean): () => void {
  // The content's laid-out height, not scrollHeight: a running slide's transform adds to the scrollable overflow.
  const contentOf = () => (viewport.firstElementChild instanceof HTMLElement ? viewport.firstElementChild : null)
  let top = viewport.scrollTop
  let height = contentOf()?.offsetHeight ?? 0
  let input = Number.NEGATIVE_INFINITY
  let lastActive = Number.NEGATIVE_INFINITY
  let sliding = 0
  // The reader moving the transcript: a wheel or touch anywhere, a press inside it, a scrolling key outside a text field.
  // Typing and sending in the composer is not reading, so the reply it starts still glides.
  const touched = (event: Event) => {
    if (event.type === "pointerdown" && !(event.target instanceof Node && viewport.contains(event.target))) return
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
    // The clip holds only while parts slide: at rest the content box lays out as the list expects.
    content.style.overflowY = "clip"
    sliding++
    const slides = Array.from(content.children, (part) =>
      part.animate([{ transform: `translateY(${moved}px)` }, { transform: "translateY(0px)" }], {
        duration: ADD.duration,
        easing: ADD.easing,
        composite: "add",
      }),
    )
    void Promise.allSettled(slides.map((each) => each.finished)).then(() => {
      if (--sliding === 0) content.style.overflowY = ""
    })
  }
  /**
   * Called the moment the scroll position may have changed, in the same frame (a scroll event only arrives a frame
   * later, after the move has already painted). Only a turn's own movement slides: content growing at the end while the
   * list follows it slides the column up, and the end shrinking (the reply's live footer leaving when it settles)
   * lowers it the same way. What the reader opens, closes or scrolls keeps the list's own behaviour.
   */
  const settle = () => {
    const nextTop = viewport.scrollTop
    const nextHeight = contentOf()?.offsetHeight ?? 0
    const moved = nextTop - top
    const grew = nextHeight - height
    top = nextTop
    if (moved === 0) {
      // Growth with no move yet: keep the old height so the move that follows still reads as following it.
      if (grew < 0) height = nextHeight
      return
    }
    height = nextHeight
    const now = performance.now()
    if (active()) lastActive = now
    if (now - lastActive > TURN_TAIL_MS || now - input < 1000 || still()) return
    const atEnd = viewport.scrollHeight - nextTop - viewport.clientHeight <= 2
    // Down onto the end: the list following its content (a unit, or a reply re-measured as it is committed). Up: the
    // end shrinking under a reader who is on it.
    const follows = moved > 0 || (moved < 0 && grew < 0)
    if (follows && atEnd && Math.abs(moved) <= 600) slide(moved)
  }
  // Every programmatic move (the list following its end, the transcript pinning it) settles as it happens.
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
  // A clamp when the end shrinks happens at layout, with no call to catch: the resize, observed before paint, settles it.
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
