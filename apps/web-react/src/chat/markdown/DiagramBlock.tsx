import { ArrowExpand01Icon, Copy01Icon, Flowchart01Icon, Tick02Icon } from "@hugeicons/core-free-icons"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { isLightboxOpen, openLightbox } from "~/chat/lightbox-state"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  detectDiagramType,
  loadCore,
  loadDiagramType,
  sanitizeDiagramSvg,
  serializeSvgToBlobUrl,
  UNSAFE_MERMAID_SYNTAX,
} from "~/components/files/MermaidViewer"
import { useFlash } from "~/hooks/useFlash"
import { isClipboardUnavailable, writeTextToClipboard } from "~/lib/clipboard"
import { highlightCode, SUGAR_HIGH } from "~/lib/code-highlight"
import { prefersReducedMotion } from "~/lib/motion"
import { cn } from "~/lib/utils"
import { ADD } from "~/chat/transcript/stream-motion"
import { diagramKind, themedDiagramSource } from "./diagram-source"

type Mounted = { update(text: string, options?: object): void; destroy(): void }

/** A diagram re-lays out at most this often while its code streams; the final program renders at once. */
const STREAM_LAYOUT_MS = 90

/** Where every node and edge of a rendered diagram sits, by id, to morph the next layout from. */
interface Layout {
  readonly nodes: Map<string, { readonly x: number; readonly y: number }>
  readonly edges: Map<string, readonly string[]>
}

function readLayout(host: HTMLElement): Layout {
  const nodes = new Map<string, { x: number; y: number }>()
  const edges = new Map<string, string[]>()
  for (const node of host.querySelectorAll<SVGGElement>(".pele-node[data-id]")) {
    const match = /translate\(\s*([-\d.]+)[ ,]+([-\d.]+)\s*\)/.exec(node.getAttribute("transform") ?? "")
    if (match) nodes.set(node.dataset.id!, { x: Number(match[1]), y: Number(match[2]) })
  }
  for (const edge of host.querySelectorAll<SVGGElement>(".pele-edge[data-id]")) {
    edges.set(edge.dataset.id!, Array.from(edge.querySelectorAll("path"), (path) => path.getAttribute("d") ?? ""))
  }
  return { nodes, edges }
}

const commands = (d: string) => d.replace(/[^A-Za-z]/g, "")

/**
 * Morphs a new layout from the last one: nodes that stay glide to their new place, paths that keep their shape bend to
 * it, and what is new fades in, on the column's spring. All of it is Web Animations on transform, d and opacity.
 */
function morph(host: HTMLElement, before: Layout | null): void {
  if (!before || prefersReducedMotion() || document.hidden) return
  const timing = { duration: ADD.duration, easing: ADD.easing }
  for (const node of host.querySelectorAll<SVGGElement>(".pele-node[data-id]")) {
    const was = before.nodes.get(node.dataset.id!)
    const match = /translate\(\s*([-\d.]+)[ ,]+([-\d.]+)\s*\)/.exec(node.getAttribute("transform") ?? "")
    if (!match) continue
    const parts = Array.from(node.children) as SVGElement[]
    if (!was) {
      for (const part of parts) {
        part.style.transformBox = "fill-box"
        part.style.transformOrigin = "center"
        part.animate([{ opacity: 0, transform: "scale(0.94)" }, { opacity: 1, transform: "scale(1)" }], { ...timing, delay: 40, fill: "backwards" })
      }
      continue
    }
    const dx = was.x - Number(match[1])
    const dy = was.y - Number(match[2])
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue
    for (const part of parts) part.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0px, 0px)" }], timing)
  }
  for (const edge of host.querySelectorAll<SVGGElement>(".pele-edge[data-id], .pele-edge-label")) {
    const was = edge.dataset.id ? before.edges.get(edge.dataset.id) : undefined
    const paths = Array.from(edge.querySelectorAll("path"))
    if (!was || was.length !== paths.length) {
      edge.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, delay: 120, easing: "ease-out", fill: "backwards" })
      continue
    }
    paths.forEach((path, index) => {
      const from = was[index] ?? ""
      const to = path.getAttribute("d") ?? ""
      if (from && from !== to && commands(from) === commands(to)) path.animate([{ d: `path("${from}")` }, { d: `path("${to}")` }], timing)
    })
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await writeTextToClipboard(text)
    return true
  } catch (error) {
    if (isClipboardUnavailable(error)) return false
    throw error
  }
}

/**
 * A Mermaid diagram in chat (design: Yuki-diagrams). One card from the first line to the last, so nothing remounts when
 * the reply ends: the diagram builds live while its code streams (morph), the last line of code ticks underneath, and
 * the header switches between the diagram and its code and copies the code. The app's theme (index.css .tk-pele)
 * replaces any styling in the code.
 */
export default function DiagramBlock({ code, streaming, title }: { readonly code: string; readonly streaming: boolean; readonly title?: string }) {
  const source = code.replace(/\n$/, "")
  const themed = themedDiagramSource(source)
  const unsafe = UNSAFE_MERMAID_SYNTAX.test(themed)
  const [view, setView] = useState<"diagram" | "code">("diagram")
  const [failed, setFailed] = useState<string | null>(null)
  const [rendered, setRendered] = useState(false)
  const [copied, flashCopied] = useFlash(1500)
  const host = useRef<HTMLDivElement>(null)
  const mounted = useRef<Mounted | null>(null)
  const [program, setProgram] = useState(streaming ? "" : themed)
  const lastLayout = useRef(0)

  // While streaming, a new layout at most every STREAM_LAYOUT_MS; once the code is complete, at once.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- paces diagram layouts against the streaming code, never delaying the final program
  useEffect(() => {
    if (!streaming) {
      setProgram(themed)
      return
    }
    const wait = Math.max(0, lastLayout.current + STREAM_LAYOUT_MS - performance.now())
    const timer = window.setTimeout(() => {
      lastLayout.current = performance.now()
      setProgram(themed)
    }, wait)
    return () => window.clearTimeout(timer)
  }, [streaming, themed])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- mounts pele into the card and morphs each new layout from the last
  useLayoutEffect(() => {
    const element = host.current
    if (!element || unsafe || !program.trim() || view !== "diagram") return
    let cancelled = false
    void loadCore().then(async (core) => {
      if (cancelled || core.status === "failed") return
      const type = detectDiagramType(core.pele, program)
      const loaded = type ? await loadDiagramType(core.pele, type) : core
      if (cancelled || loaded.status === "failed" || !host.current) return
      const before = host.current.querySelector("svg") ? readLayout(host.current) : null
      const options = {
        links: false,
        images: false,
        zoom: false,
        autoDirection: false,
        fontSize: 13,
        sanitize: sanitizeDiagramSvg,
        onRender: () => {
          setFailed(null)
          setRendered(true)
          if (host.current) morph(host.current, before)
        },
        onError: (error: unknown) => {
          // A partial program keeps the last good layout; only a finished one reports.
          if (!streaming) setFailed(error instanceof Error ? error.message : "This diagram could not be drawn.")
        },
      }
      if (mounted.current) mounted.current.update(program, options)
      else mounted.current = loaded.pele.mount(host.current, program, options) as Mounted
    })
    return () => {
      cancelled = true
    }
  }, [program, streaming, unsafe, view])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- releases pele's renderer with the card
  useEffect(
    () => () => {
      mounted.current?.destroy()
      mounted.current = null
    },
    [],
  )

  const showDiagram = view === "diagram" && !unsafe && failed === null
  const lastLine = streaming ? source.split("\n").filter((line) => line.trim()).at(-1) ?? "" : ""

  const expand = (trigger: HTMLElement) => {
    const svg = host.current?.querySelector<SVGSVGElement>("svg")
    if (!svg || !host.current || isLightboxOpen()) return
    const url = serializeSvgToBlobUrl(svg, host.current)
    const opened = openLightbox([{ id: `diagram-${Date.now()}`, name: `${title || diagramKind(source)}.svg`, src: url, mime: "image/svg+xml", revokeOnClose: true }], 0, trigger)
    if (!opened) URL.revokeObjectURL(url)
  }

  return (
    <div className="tk-diagram my-[0.65rem]" data-diagram="" data-streaming={streaming ? "" : undefined} data-markdown-copy={"```mermaid\n" + source + "\n```"}>
      <div className="tk-diagram-head">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <AppIcon icon={Flowchart01Icon} className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{title ?? diagramKind(source)}</span>
          {streaming ? <span className="tk-diagram-live" aria-label="Drawing" /> : null}
        </span>
        <span className="flex shrink-0 items-center gap-0.5" role="toolbar" aria-label="Diagram actions">
          <span className="tk-diagram-seg" role="tablist" aria-label="Show">
            <button type="button" role="tab" aria-selected={view === "diagram"} onClick={() => setView("diagram")}>
              Diagram
            </button>
            <button type="button" role="tab" aria-selected={view === "code"} onClick={() => setView("code")}>
              Code
            </button>
          </span>
          <button
            type="button"
            className="tk-diagram-icon"
            aria-label={copied ? "Copied" : "Copy code"}
            title={copied ? "Copied" : "Copy code"}
            onClick={() => void copyText(source).then((ok) => ok && flashCopied(true))}
          >
            <AppIcon icon={copied ? Tick02Icon : Copy01Icon} className={cn("size-3.5", copied && "text-success")} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="tk-diagram-icon"
            aria-label="Expand diagram"
            title="Expand diagram"
            disabled={!rendered}
            onClick={(event) => expand(event.currentTarget)}
          >
            <AppIcon icon={ArrowExpand01Icon} className="size-3.5" aria-hidden="true" />
          </button>
        </span>
      </div>
      {showDiagram ? (
        <div className="tk-diagram-body tk-scroll">
          <div ref={host} className="tk-pele" data-pending={rendered ? undefined : ""} />
          {!rendered ? (
            <pre className="tk-diagram-pending" aria-hidden="true">
              {source}
            </pre>
          ) : null}
        </div>
      ) : (
        <div className="tk-diagram-code tk-scroll">
          {failed ? <p className="tk-diagram-error">{failed}</p> : null}
          <pre>
            <code className={SUGAR_HIGH} dangerouslySetInnerHTML={{ __html: highlightCode(source, "mermaid", !streaming) }} />
          </pre>
        </div>
      )}
      {lastLine && showDiagram ? (
        <div className="tk-diagram-ticker" aria-hidden="true">
          <code key={lastLine}>{lastLine.trim()}</code>
        </div>
      ) : null}
    </div>
  )
}
