// Adapted from T3 Code apps/web/src/components/chat/ at 1809b8df. MIT, T3 Tools Inc. See T3-LICENSE.txt.
import DOMPurify from "dompurify"
import type { DiagramType, MathResolver } from "pele/lazy"
import { memo, use, useLayoutEffect, useRef, useState } from "react"
import { Button } from "~/components/ui/button"
import { openLightbox } from "~/chat/lightbox-state"

export const UNSAFE_MERMAID_SYNTAX =
  /%%\s*\{|^\s*---|<\/?(?!(?:br|b|strong|i|em|code|sub|sup)\b\s*\/?>)[A-Za-z]|<[!?]|@\s*\{|\b(?:img|image)\s*:|url\s*\(|@import|(?:https?|data|blob|file):/im

type Pele = typeof import("pele/lazy")
type PeleLoad = { readonly status: "loaded"; readonly pele: Pele } | { readonly status: "failed" }

let coreLoad: Promise<PeleLoad> | null = null
// Each diagram type is its own chunk, so a chat with one flowchart loads only
// the flowchart parser and layout.
const diagramLoads = new Map<DiagramType, Promise<PeleLoad>>()

export function loadCore(): Promise<PeleLoad> {
  coreLoad ??= import("pele/lazy").then(
    (pele): PeleLoad => ({ status: "loaded", pele }),
    (): PeleLoad => ({ status: "failed" }),
  )
  return coreLoad
}

export function loadDiagramType(pele: Pele, type: DiagramType): Promise<PeleLoad> {
  let load = diagramLoads.get(type)
  if (!load) {
    load = pele.load(type).then(
      (ok): PeleLoad => ok === false ? { status: "failed" } : { status: "loaded", pele },
      (): PeleLoad => ({ status: "failed" }),
    )
    diagramLoads.set(type, load)
  }
  return load
}

// React.use needs a stable promise even on failure. Invalidate it only on
// explicit retry, including retries from the file panel.
export function retryDiagramLoad(type?: DiagramType | null) {
  if (type) diagramLoads.delete(type)
  else coreLoad = null
}

export function detectDiagramType(pele: Pele, source: string): DiagramType | null {
  try {
    return pele.detectType(source)
  } catch {
    return null
  }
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
export function sanitizeDiagramSvg(svg: string): Node {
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
    ADD_ATTR: (attribute, tagName) => KATEX_MATHML_TAGS.has(tagName) && KATEX_MATHML_ATTRIBUTES.has(attribute),
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
    FORBID_TAGS: ["a", "img", "image", "script", "style"],
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    RETURN_DOM_FRAGMENT: true,
  }) ?? document.createDocumentFragment()
}

// Pele colors diagrams through these, which a standalone image cannot inherit.
const PELE_COLOR_VARIABLES = [
  "--pele-radius",
  "--pele-bold-weight",
  "--pele-font",
  "--pele-font-mono",
  "--pele-error",
  "--pele-bg",
  "--pele-fg",
  "--pele-muted",
  "--pele-line",
  "--pele-surface",
  "--pele-surface-alt",
  "--pele-border",
  "--pele-accent",
  "--pele-critical",
  ...Array.from({ length: 8 }, (_, index) => `--pele-series-${index + 1}`),
]

/**
 * A blob URL, unlike a data URL, passes the desktop connect-src policy that media
 * save and copy actions fetch through.
 */
function diagramImageUrl(svg: SVGSVGElement): string {
  const element = svg.cloneNode(true) as SVGSVGElement
  const computed = getComputedStyle(svg)
  for (const name of PELE_COLOR_VARIABLES) {
    const value = computed.getPropertyValue(name).trim()
    if (value) element.style.setProperty(name, value)
  }
  element.style.maxWidth = "none"
  element.style.backgroundColor = getComputedStyle(document.body).backgroundColor
  const colored = ".pele-node rect, .pele-node tspan, .pele-edge-label text, .pele-label tspan"
  const originals = svg.querySelectorAll(colored)
  element.querySelectorAll(colored).forEach((node, i) => {
    const original = originals[i]
    if (!original) return
    const style = getComputedStyle(original)
    node.setAttribute("fill", style.fill)
    if (node.tagName === "rect") node.setAttribute("stroke", style.stroke)
  })
  const expandedImageUrl = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(element)], { type: "image/svg+xml" }),
  )
  return expandedImageUrl
}

export const MermaidDiagram = memo(function MermaidDiagram({
  source,
  streaming,
}: {
  source: string
  streaming: boolean
}) {
  const [, setAttempt] = useState(0)
  const [renderError, setRenderError] = useState<string | null>(null)
  const trimmedSource = source.trim()
  const core = use(loadCore())
  const type = core.status === "loaded" ? detectDiagramType(core.pele, trimmedSource) : null
  const load = core.status === "loaded" && type ? use(loadDiagramType(core.pele, type)) : core
  const math = trimmedSource.includes("$$") ? use(loadMath()) : null

  // Pele's mounted.update retains the last good diagram when a partial
  // program cannot be laid out yet. Do not tear it down at each line.
  const container = useRef<HTMLSpanElement>(null)
  const instance = useRef<ReturnType<Pele["mount"]> | null>(null)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- attach the Pele renderer to the DOM and release its resize observer on unmount
  useLayoutEffect(
    () => () => {
      instance.current?.destroy()
      instance.current = null
    },
    [load],
  )
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- update the mounted SVG on a complete line or fence close
  useLayoutEffect(() => {
    const host = container.current
    if (load.status !== "loaded" || !host) return
    const ids = streaming
      ? new Set(Array.from(host.querySelectorAll("[data-id]"), (node) => node.getAttribute("data-id")))
      : null
    const options = {
      links: false,
      images: false,
      zoom: false,
      autoDirection: false,
      ...(math ? { math, sanitize: sanitizeMathDiagramSvg } : { sanitize: sanitizeDiagramSvg }),
      onRender: () => {
        setRenderError(null)
        if (ids) {
          for (const node of host.querySelectorAll(".pele-node[data-id],.pele-edge[data-id]")) {
            if (!ids.has(node.getAttribute("data-id"))) node.classList.add("tk-arrival")
          }
        }
      },
      onError: (error: unknown) =>
        setRenderError(error instanceof Error ? error.message : "The diagram could not be rendered."),
    }
    if (instance.current) instance.current.update(trimmedSource, options)
    else instance.current = load.pele.mount(host, trimmedSource, options)
  }, [load, math, trimmedSource, streaming])

  if (load.status === "failed") {
    return (
      <DiagramError
        message={"The diagram renderer failed to load."}
        source={source}
        onRetry={() => {
          retryDiagramLoad(type)
          setAttempt((attempt) => attempt + 1)
        }}
      />
    )
  }

  return (
    <div
      className="chat-markdown-mermaid tk-pele overflow-x-auto"
      data-previewing={streaming ? "" : undefined}
      data-markdown-mermaid=""
      data-markdown-copy={"```mermaid\n" + source + "\n```"}
    >
      {renderError && !streaming ? <DiagramError message={renderError} source={source} /> : null}
      <button
        type="button"
        aria-label="Expand diagram"
        hidden={renderError !== null && !streaming}
        className="block w-full cursor-zoom-in rounded-md focus-visible:outline-2 focus-visible:outline-ring"
        onClick={(event) => {
          const svg = event.currentTarget.querySelector("svg")
          if (!svg) return
          const src = diagramImageUrl(svg)
          if (
            !openLightbox(
              [{ id: src, src, name: "Mermaid diagram.svg", mime: "image/svg+xml", revokeOnClose: true }],
              0,
              event.currentTarget,
            )
          )
            URL.revokeObjectURL(src)
        }}
      >
        <span ref={container} className="flex w-full justify-center" />
      </button>
    </div>
  )
})

function DiagramError({ message, source, onRetry }: { message: string; source: string; onRetry?: () => void }) {
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="m-0 text-caption text-danger">Unable to render diagram. {message}</p>
        {onRetry ? (
          <Button type="button" variant="ghost" size="xs" onClick={onRetry}>
            Retry
          </Button>
        ) : null}
      </div>
      <pre data-thread-find-ignore className="mt-2 mb-0 overflow-auto font-mono text-caption whitespace-pre-wrap">
        {source}
      </pre>
    </div>
  )
}
