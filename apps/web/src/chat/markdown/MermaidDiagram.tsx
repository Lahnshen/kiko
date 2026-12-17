// Ported from T3 Code apps/web/src/components/chat/MermaidDiagram.tsx at a7d41cbd. MIT, T3 Tools Inc. See T3-LICENSE.txt.
// Kiko keeps its own look: the diagram draws on the Yuki theme (index.css .tk-pele) from themedDiagramSource.
import DOMPurify from "dompurify"
import type { DiagramType, MathResolver } from "pele/lazy"
import { use, useState } from "react"

import { Button } from "~/components/ui/button"
import { themedDiagramSource } from "./diagram-source"

function codeFenceFor(code: string): string {
  const longestRun = [...(code.match(/`{3,}/g) ?? [])].reduce((max, run) => Math.max(max, run.length), 0)
  return "`".repeat(Math.max(3, longestRun + 1))
}

function serializeCodeBlockToMarkdown(source: string, language: string | null): string {
  const code = source.replace(/\n$/, "")
  const fence = codeFenceFor(code)
  return `${fence}${language ?? ""}\n${code}\n${fence}\n\n`
}

export type Pele = typeof import("pele/lazy")
export type PeleLoad = { readonly status: "loaded"; readonly pele: Pele } | { readonly status: "failed" }

let coreLoad: Promise<PeleLoad> | null = null
// Each diagram type is its own chunk, so a chat with one flowchart loads only
// the flowchart parser and layout.
const diagramLoads = new Map<DiagramType, Promise<PeleLoad>>()

const MAX_RENDERED_SVG_CACHE = 64
const renderedSvgCache = new Map<string, string>()

function getCachedDiagramSvg(key: string): string | null {
  const hit = renderedSvgCache.get(key)
  if (hit === undefined) return null
  renderedSvgCache.delete(key)
  renderedSvgCache.set(key, hit)
  return hit
}

function setCachedDiagramSvg(key: string, html: string): void {
  if (renderedSvgCache.has(key)) renderedSvgCache.delete(key)
  renderedSvgCache.set(key, html)
  while (renderedSvgCache.size > MAX_RENDERED_SVG_CACHE) {
    const oldest = renderedSvgCache.keys().next().value
    if (oldest === undefined) break
    renderedSvgCache.delete(oldest)
  }
}

export function loadPeleCore(): Promise<PeleLoad> {
  coreLoad ??= import("pele/lazy").then(
    (pele): PeleLoad => ({ status: "loaded", pele }),
    (): PeleLoad => {
      coreLoad = null
      return { status: "failed" }
    },
  )
  return coreLoad
}

export function loadPeleDiagramType(pele: Pele, type: DiagramType): Promise<PeleLoad> {
  let load = diagramLoads.get(type)
  if (!load) {
    load = pele.load(type).then(
      (ok): PeleLoad => {
        if (ok === false) {
          diagramLoads.delete(type)
          return { status: "failed" }
        }
        return { status: "loaded", pele }
      },
      (): PeleLoad => {
        diagramLoads.delete(type)
        return { status: "failed" }
      },
    )
    diagramLoads.set(type, load)
  }
  return load
}

export function detectPeleDiagramType(pele: Pele, source: string): DiagramType | null {
  try {
    return pele.detectType(source)
  } catch {
    return null
  }
}

/**
 * Loads the renderer and the parser for `source`'s kind of diagram ahead of time: a block calls it while its code still
 * streams or when a markdown document opens, so the diagram draws immediately instead of flashing blank.
 */
export function preloadDiagram(source: string): void {
  void loadPeleCore().then((core) => {
    if (core.status !== "loaded") return
    const type = detectPeleDiagramType(core.pele, themedDiagramSource(source).trim())
    if (type) void loadPeleDiagramType(core.pele, type)
  })
}

let commonDiagramsPreloaded = false
export function preloadCommonDiagrams(): void {
  if (commonDiagramsPreloaded) return
  commonDiagramsPreloaded = true
  void loadPeleCore().then((core) => {
    if (core.status !== "loaded") return
    void loadPeleDiagramType(core.pele, "flowchart")
    void loadPeleDiagramType(core.pele, "sequence")
  })
}

let mathLoad: Promise<MathResolver | null> | null = null

// Pele has no typesetter, so $$...$$ labels go through the KaTeX the chat
// already uses for math. It only loads for diagrams that contain math.
function loadMath(): Promise<MathResolver | null> {
  mathLoad ??= import("katex").then(
    ({ default: katex }) => {
      const typeset = new Map<string, ReturnType<MathResolver>>()
      let probe: HTMLDivElement | null = null
      // Pele calls this on every layout, including resizes.
      return (tex, size) => {
        const key = `${size}:${tex}`
        if (typeset.has(key)) return typeset.get(key)
        let markup: ReturnType<MathResolver> = null
        try {
          if (!probe) {
            probe = document.createElement("div")
            probe.style.cssText =
              "position:absolute;left:-9999px;visibility:hidden;display:inline-block;white-space:nowrap"
            document.body.append(probe)
          }
          probe.style.fontSize = `${size}px`
          probe.innerHTML = katex.renderToString(tex, {
            displayMode: true,
            output: "mathml",
            throwOnError: true,
            // No \href, \url, \htmlClass, or other commands that emit active HTML.
            trust: false,
            strict: "ignore",
            maxSize: 20,
            maxExpand: 1000,
          })
          const expression = probe.querySelector("math")
          // The annotation repeats the TeX source; the sanitizer would keep its text.
          expression?.querySelector("annotation")?.remove()
          if (expression) {
            const { width, height } = expression.getBoundingClientRect()
            markup = { html: expression.outerHTML, width, height }
          }
        } catch {
          // Unsupported TeX stays readable as its source.
        }
        typeset.set(key, markup)
        return markup
      }
    },
    () => null,
  )
  return mathLoad
}

// MathML element types KaTeX emits, without annotation (the resolver removes it),
// semantics (only a wrapper, so its content is kept), and mglyph (an image).
const KATEX_MATHML_TAGS = new Set([
  "math",
  "menclose",
  "mfrac",
  "mi",
  "mlabeledtr",
  "mn",
  "mo",
  "mover",
  "mpadded",
  "mphantom",
  "mroot",
  "mrow",
  "mspace",
  "msqrt",
  "mstyle",
  "msub",
  "msubsup",
  "msup",
  "mtable",
  "mtd",
  "mtext",
  "mtr",
  "munder",
  "munderover",
])
// Presentation attributes KaTeX sets on those elements. The profiles already
// cover class, style, width, height, display, and xmlns.
const KATEX_MATHML_ATTRIBUTES = new Set([
  "accent",
  "accentunder",
  "columnalign",
  "columnlines",
  "columnspacing",
  "depth",
  "displaystyle",
  "fence",
  "largeop",
  "linebreak",
  "linethickness",
  "lspace",
  "mathbackground",
  "mathcolor",
  "mathsize",
  "mathvariant",
  "maxsize",
  "minsize",
  "notation",
  "rowlines",
  "rowspacing",
  "rspace",
  "scriptlevel",
  "separator",
  "stretchy",
  "voffset",
])

let purifier: ReturnType<typeof DOMPurify> | null = null

// Diagrams can come from untrusted PR descriptions. Pele escapes labels and
// links and images are off, so this is defense in depth against anything that
// could navigate, run script, or fetch remote content.
function sanitizeDiagramSvg(svg: string): Node {
  purifier ??= DOMPurify(window)
  return purifier.sanitize(svg, {
    FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
    FORBID_TAGS: ["a", "image", "foreignObject", "style"],
    USE_PROFILES: { svg: true, svgFilters: true },
    RETURN_DOM_FRAGMENT: true,
  }) ?? document.createDocumentFragment()
}

// Pele puts MathML labels in a <foreignObject> with an HTML <div> around them.
function sanitizeMathDiagramSvg(svg: string): Node {
  purifier ??= DOMPurify(window)
  return purifier.sanitize(svg, {
    // DOMPurify still only accepts <math> under an HTML parent and checks every
    // MathML child's namespace.
    ADD_TAGS: ["foreignObject", ...KATEX_MATHML_TAGS],
    ADD_ATTR: (attribute, tagName) =>
      KATEX_MATHML_TAGS.has(tagName) && KATEX_MATHML_ATTRIBUTES.has(attribute),
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
    FORBID_TAGS: ["a", "img", "image", "script", "style"],
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    RETURN_DOM_FRAGMENT: true,
  }) ?? document.createDocumentFragment()
}

// Pele colors & typography tokens copied onto standalone SVG exports.
const PELE_EXPORT_VARIABLES = [
  "--pele-bg",
  "--pele-fg",
  "--pele-fg-on-dark",
  "--pele-fg-on-light",
  "--pele-muted",
  "--pele-line",
  "--pele-surface",
  "--pele-surface-alt",
  "--pele-border",
  "--pele-accent",
  "--pele-critical",
  "--pele-error",
  "--pele-font",
  "--pele-font-mono",
  "--pele-radius",
  "--pele-bold-weight",
  "--dg-group",
  "--dg-blue",
  "--dg-aqua",
  "--dg-green",
  "--dg-yellow",
  "--dg-orange",
  "--dg-pink",
  "--dg-violet",
  ...Array.from({ length: 8 }, (_, index) => `--pele-series-${index + 1}`),
]

const EXPORT_PAD_PX = 24
const DIAGRAM_PADDING = 16
const SEQUENCE_PADDING = 8
const SEQUENCE_FONT_SIZE = 16
const DEFAULT_FONT_SIZE = 14

/** Shared pele config for all Mermaid diagrams: render sequence actors once at the top. */
export const MERMAID_PELE_CONFIG = {
  sequence: {
    mirrorActors: false,
  },
} as const

/**
 * Tags sequence diagram `Note` elements positioned inside a `rect` phase band so CSS drops the redundant inner box
 * and colors each phase label in its band's Yuki tint (`data-in-rect` + `data-tone`).
 */
export function annotateSequencePhases(root: Element | null): void {
  if (!root) return
  const rects = [...root.querySelectorAll<SVGRectElement>(".pele-rect")]
  if (rects.length === 0) return

  const bands = rects
    .map((el) => {
      const x = Number.parseFloat(el.getAttribute("x") ?? "")
      const y = Number.parseFloat(el.getAttribute("y") ?? "")
      const width = Number.parseFloat(el.getAttribute("width") ?? "")
      const height = Number.parseFloat(el.getAttribute("height") ?? "")
      if (![x, y, width, height].every(Number.isFinite)) return null
      const style = el.getAttribute("style") ?? ""
      const toneMatch = /var\(--dg-(blue|aqua|green|yellow|orange|pink|violet|group)\)/.exec(style)
      return {
        x,
        y,
        right: x + width,
        bottom: y + height,
        tone: toneMatch?.[1] ?? "group",
        area: width * height,
      }
    })
    .filter((b): b is NonNullable<typeof b> => b !== null)
    // Prefer the tightest enclosing band if rects are nested.
    .sort((a, b) => a.area - b.area)

  for (const note of root.querySelectorAll<SVGGElement>(".pele-note")) {
    const box = note.querySelector<SVGRectElement>("rect")
    if (!box) continue
    const nx = Number.parseFloat(box.getAttribute("x") ?? "")
    const ny = Number.parseFloat(box.getAttribute("y") ?? "")
    const nw = Number.parseFloat(box.getAttribute("width") ?? "")
    const nh = Number.parseFloat(box.getAttribute("height") ?? "")
    if (![nx, ny, nw, nh].every(Number.isFinite)) continue
    const cx = nx + nw / 2
    const cy = ny + nh / 2
    const match = bands.find((b) => cx >= b.x && cx <= b.right && cy >= b.y && cy <= b.bottom)
    if (match) {
      note.setAttribute("data-in-rect", "true")
      if (match.tone !== "group") {
        note.setAttribute("data-tone", match.tone)
      } else {
        note.removeAttribute("data-tone")
      }
    } else {
      note.removeAttribute("data-in-rect")
      note.removeAttribute("data-tone")
    }
  }
}

/** Triggers Allo webfont loading if not yet ready and refreshes pele text measurements once available. */
export function ensureAlloFontThenRefresh(refresh: () => void, isDisposed: () => boolean): void {
  if (typeof document === "undefined" || !document.fonts) return
  const checkReady = () => {
    try {
      return document.fonts.check('400 14px "Allo"') && document.fonts.check('500 14px "Allo"')
    } catch {
      return document.fonts.status === "loaded"
    }
  }
  if (checkReady()) return
  void Promise.all([
    document.fonts.load('400 14px "Allo"').catch(() => []),
    document.fonts.load('500 14px "Allo"').catch(() => []),
    document.fonts.ready,
  ]).then(() => {
    if (!isDisposed()) refresh()
  })
}

export interface ExpandedDiagramPayload {
  readonly src: string
  readonly svgMarkup: string
  readonly svgClassName: string
  readonly svgSize: { readonly width: number; readonly height: number }
}

function measurePaddedSvg(svg: SVGSVGElement): {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
} {
  const vb = svg.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number)
  if (vb && vb.length === 4 && vb.every((n) => Number.isFinite(n)) && vb[2]! > 0 && vb[3]! > 0) {
    return {
      x: vb[0]! - EXPORT_PAD_PX,
      y: vb[1]! - EXPORT_PAD_PX,
      width: Math.ceil(vb[2]! + EXPORT_PAD_PX * 2),
      height: Math.ceil(vb[3]! + EXPORT_PAD_PX * 2),
    }
  }
  const rect = svg.getBoundingClientRect()
  const rawWidth = Math.max(1, Math.ceil(rect.width || Number.parseFloat(svg.getAttribute("width") ?? "640") || 640))
  const rawHeight = Math.max(1, Math.ceil(rect.height || Number.parseFloat(svg.getAttribute("height") ?? "400") || 400))
  return {
    x: -EXPORT_PAD_PX,
    y: -EXPORT_PAD_PX,
    width: rawWidth + EXPORT_PAD_PX * 2,
    height: rawHeight + EXPORT_PAD_PX * 2,
  }
}

function inlineComputedSvgStyles(sourceSvg: SVGSVGElement, cloneSvg: SVGSVGElement): void {
  const selector = "rect, path, polygon, circle, ellipse, line, polyline, text, tspan"
  const srcNodes = sourceSvg.querySelectorAll(selector)
  const dstNodes = cloneSvg.querySelectorAll(selector)
  const count = Math.min(srcNodes.length, dstNodes.length)
  for (let i = 0; i < count; i++) {
    const srcEl = srcNodes[i]
    const dstEl = dstNodes[i]
    if (!(srcEl instanceof Element) || !(dstEl instanceof SVGElement)) continue
    const cs = getComputedStyle(srcEl)
    if (cs.fill) dstEl.style.fill = cs.fill
    if (cs.stroke && cs.stroke !== "none") dstEl.style.stroke = cs.stroke
    if (cs.strokeWidth) dstEl.style.strokeWidth = cs.strokeWidth
    if (cs.opacity && cs.opacity !== "1") dstEl.style.opacity = cs.opacity
    if (cs.fillOpacity && cs.fillOpacity !== "1") dstEl.style.fillOpacity = cs.fillOpacity
    if (srcEl.tagName === "text" || srcEl.tagName === "tspan") {
      if (cs.fontFamily) dstEl.style.fontFamily = cs.fontFamily
      if (cs.fontWeight) dstEl.style.fontWeight = cs.fontWeight
      if (cs.fontSize) dstEl.style.fontSize = cs.fontSize
    }
  }
}

let expandedImageUrl: string | null = null

/**
 * Produces both a padded inline SVG payload (for crisp Lightbox rendering with full Yuki CSS & Allo font)
 * and a standalone self-contained blob URL (with inlined computed colors for Save / Copy actions).
 */
export function prepareDiagramExpand(svg: SVGSVGElement): ExpandedDiagramPayload {
  const box = measurePaddedSvg(svg)

  // 1. Clean padded inline SVG for Lightbox DOM rendering (inherits .tk-pele & Allo @font-face natively).
  const inlineClone = svg.cloneNode(true) as SVGSVGElement
  inlineClone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
  inlineClone.setAttribute("viewBox", `${box.x} ${box.y} ${box.width} ${box.height}`)
  inlineClone.setAttribute("width", String(box.width))
  inlineClone.setAttribute("height", String(box.height))
  inlineClone.setAttribute("preserveAspectRatio", "xMidYMid meet")
  inlineClone.style.maxWidth = "none"
  inlineClone.style.height = "100%"
  inlineClone.style.width = "100%"
  const svgMarkup = new XMLSerializer().serializeToString(inlineClone)

  // 2. Self-contained export blob URL with computed fills/strokes inlined for download/copy.
  const exportClone = svg.cloneNode(true) as SVGSVGElement
  exportClone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
  exportClone.setAttribute("viewBox", `${box.x} ${box.y} ${box.width} ${box.height}`)
  exportClone.setAttribute("width", String(box.width))
  exportClone.setAttribute("height", String(box.height))
  exportClone.setAttribute("preserveAspectRatio", "xMidYMid meet")
  const computed = getComputedStyle(svg)
  for (const name of PELE_EXPORT_VARIABLES) {
    const value = computed.getPropertyValue(name).trim()
    if (value) exportClone.style.setProperty(name, value)
  }
  exportClone.style.maxWidth = "none"
  exportClone.style.backgroundColor = getComputedStyle(document.body).backgroundColor
  inlineComputedSvgStyles(svg, exportClone)

  if (expandedImageUrl) URL.revokeObjectURL(expandedImageUrl)
  expandedImageUrl = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(exportClone)], { type: "image/svg+xml;charset=utf-8" }),
  )

  return {
    src: expandedImageUrl,
    svgMarkup,
    svgClassName: "tk-pele",
    svgSize: { width: box.width, height: box.height },
  }
}

export function MermaidDiagram({
  source,
  onExpand,
}: {
  source: string
  onExpand: (payload: ExpandedDiagramPayload) => void
}) {
  const [, setAttempt] = useState(0)
  const [renderError, setRenderError] = useState<string | null>(null)
  const trimmedSource = themedDiagramSource(source).trim()
  const core = use(loadPeleCore())
  const type = core.status === "loaded" ? detectPeleDiagramType(core.pele, trimmedSource) : null
  const load = core.status === "loaded" && type ? use(loadPeleDiagramType(core.pele, type)) : core
  const math = trimmedSource.includes("$$") ? use(loadMath()) : null

  // Re-created, and so remounted, whenever the renderer, math support or source changes.
  const mountDiagram = (container: HTMLSpanElement) => {
    if (load.status !== "loaded") return
    let disposed = false
    const cs = getComputedStyle(container)
    const fontFamily = cs.getPropertyValue("--pele-font").trim() || cs.fontFamily
    const fontFamilyMono = cs.getPropertyValue("--pele-font-mono").trim() || undefined
    const fontSize = type === "sequence" ? SEQUENCE_FONT_SIZE : DEFAULT_FONT_SIZE
    const padding = type === "sequence" ? SEQUENCE_PADDING : DIAGRAM_PADDING
    const cacheKey = `${type ?? ""}\0${fontFamily}\0${fontFamilyMono ?? ""}\0${trimmedSource}`
    const cachedHtml = getCachedDiagramSvg(cacheKey)
    if (cachedHtml) {
      container.innerHTML = cachedHtml
      setRenderError(null)
      return () => {
        disposed = true
        container.innerHTML = ""
      }
    }
    const mounted = load.pele.mount(container, trimmedSource, {
      links: false,
      images: false,
      zoom: false,
      fontSize,
      padding,
      // Let responsive SVG scaling fit the panel instead of pele's narrow compact mode wrapping message lines.
      maxWidth: 0,
      config: MERMAID_PELE_CONFIG,
      ...(fontFamily ? { fontFamily } : {}),
      ...(fontFamilyMono ? { fontFamilyMono } : {}),
      // Keep the author's direction; a wide diagram scales down to fit instead of turning vertical.
      autoDirection: false,
      ...(math ? { math, sanitize: sanitizeMathDiagramSvg } : { sanitize: sanitizeDiagramSvg }),
      onRender: () => {
        annotateSequencePhases(container)
        if (container.querySelector("svg")) setCachedDiagramSvg(cacheKey, container.innerHTML)
        setRenderError(null)
      },
      onError: (error) =>
        setRenderError(
          error instanceof Error ? error.message : "The diagram could not be rendered.",
        ),
    })
    annotateSequencePhases(container)
    if (container.querySelector("svg")) setCachedDiagramSvg(cacheKey, container.innerHTML)
    ensureAlloFontThenRefresh(() => mounted.refresh(), () => disposed)
    return () => {
      disposed = true
      mounted.destroy()
    }
  }

  if (load.status === "failed") {
    return (
      <DiagramError
        message="The diagram renderer failed to load."
        source={source}
        onRetry={() => {
          if (core.status === "failed") coreLoad = null
          if (type) diagramLoads.delete(type)
          setAttempt((attempt) => attempt + 1)
        }}
      />
    )
  }

  return (
    <div
      className="chat-markdown-mermaid tk-pele overflow-x-auto"
      data-markdown-mermaid=""
      data-markdown-copy={serializeCodeBlockToMarkdown(source, "mermaid")}
    >
      {renderError ? <DiagramError message={renderError} source={source} /> : null}
      <button
        type="button"
        aria-label="Expand diagram"
        hidden={renderError !== null}
        className="block w-full cursor-zoom-in rounded-md focus-visible:outline-2 focus-visible:outline-fill-accent"
        onClick={(event) => {
          const svg = event.currentTarget.querySelector("svg")
          if (svg) onExpand(prepareDiagramExpand(svg))
        }}
      >
        <span
          ref={mountDiagram}
          className="flex w-full justify-center [&_svg]:h-auto [&_svg]:max-h-[600px] [&_svg]:w-auto [&_svg]:max-w-full"
        />
      </button>
    </div>
  )
}

function DiagramError({
  message,
  source,
  onRetry,
}: {
  message: string
  source: string
  onRetry?: () => void
}) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="m-0 text-caption text-danger">Unable to render diagram: {message}</p>
        {onRetry ? (
          <Button type="button" variant="ghost" size="xs" onClick={onRetry}>
            Retry
          </Button>
        ) : null}
      </div>
      <pre
        data-thread-find-ignore
        className="mt-2 mb-0 overflow-auto font-mono text-caption whitespace-pre-wrap"
      >
        {source}
      </pre>
    </div>
  )
}
