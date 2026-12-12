import {
  AlertCircleIcon,
  ArrowExpand01Icon,
  ArrowTurnBackwardIcon,
  Copy01Icon,
  Download01Icon,
  MinusSignIcon,
  PlusSignIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { downloadMedia } from "~/lib/mediaContent"
import { behavior } from "~/lib/behavior"
import { writeTextToClipboard } from "~/lib/clipboard"
import { useEffect, useId, useRef, useState } from "react"
import DOMPurify from "dompurify"
import type { DiagramType } from "pele/lazy"
import { isLightboxOpen, openLightbox } from "~/chat/lightbox-state"
import { Button, IconButton } from "~/components/ui/button"

type Pele = typeof import("pele/lazy")
type PeleLoad = { readonly status: "loaded"; readonly pele: Pele } | { readonly status: "failed" }

let coreLoad: Promise<PeleLoad> | null = null
const diagramLoads = new Map<DiagramType, Promise<PeleLoad>>()

function loadCore(): Promise<PeleLoad> {
  coreLoad ??= import("pele/lazy").then(
    (pele): PeleLoad => ({ status: "loaded", pele }),
    (): PeleLoad => {
      coreLoad = null
      return { status: "failed" }
    },
  )
  return coreLoad
}

function loadDiagramType(pele: Pele, type: DiagramType): Promise<PeleLoad> {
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

function detectDiagramType(pele: Pele, source: string): DiagramType | null {
  try {
    return pele.detectType(source)
  } catch {
    return null
  }
}

let purifier: ReturnType<typeof DOMPurify> | null = null

function sanitizeDiagramSvg(svg: string): Node {
  try {
    purifier ??= DOMPurify(window)
    return (
      purifier.sanitize(svg, {
        FORBID_ATTR: ["href", "xlink:href", "src", "srcset"],
        FORBID_TAGS: ["a", "image", "foreignObject", "style"],
        USE_PROFILES: { svg: true, svgFilters: true },
        RETURN_DOM_FRAGMENT: true,
      }) ?? document.createDocumentFragment()
    )
  } catch {
    return document.createDocumentFragment()
  }
}

const PELE_VARS = [
  "--pele-bold-weight",
  "--pele-bg",
  "--pele-fg",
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
  "--pele-series-1",
  "--pele-series-2",
  "--pele-series-3",
  "--pele-series-4",
  "--pele-series-5",
  "--pele-series-6",
  "--pele-series-7",
  "--pele-series-8",
] as const

const UNSAFE_MERMAID_SYNTAX =
  /%%\s*\{|^\s*---|<\/?(?!(?:br|b|strong|i|em|code|sub|sup)\b\s*\/?>)[A-Za-z]|<[!?]|@\s*\{|\b(?:img|image)\s*:|url\s*\(|@import|(?:https?|data|blob|file):/im

function diagramBlob(svg: SVGSVGElement, host: HTMLElement): Blob {
  const clone = svg.cloneNode(true) as SVGSVGElement
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
  const computed = getComputedStyle(host)
  const rect = svg.getBoundingClientRect()
  const width = Math.max(1, Math.ceil(rect.width || Number.parseFloat(svg.getAttribute("width") ?? "800") || 800))
  const height = Math.max(1, Math.ceil(rect.height || Number.parseFloat(svg.getAttribute("height") ?? "600") || 600))
  if (!clone.getAttribute("viewBox")) {
    clone.setAttribute("viewBox", `0 0 ${width} ${height}`)
  }
  clone.setAttribute("width", String(width))
  clone.setAttribute("height", String(height))

  const inlineStyle: string[] = []
  for (const name of PELE_VARS) {
    const val = computed.getPropertyValue(name).trim()
    if (val) inlineStyle.push(`${name}:${val}`)
  }
  const bg = computed.getPropertyValue("--pele-bg").trim()
  if (bg) inlineStyle.push(`background:${bg}`)
  if (inlineStyle.length > 0) {
    const existing = clone.getAttribute("style")
    clone.setAttribute("style", existing ? `${inlineStyle.join(";")};${existing}` : inlineStyle.join(";"))
  }

  // A standalone SVG cannot inherit the chat stylesheet's label and status colors.
  const colored = ".pele-node rect, .pele-node tspan, .pele-edge-label text, .pele-label tspan"
  const originals = svg.querySelectorAll(colored)
  clone.querySelectorAll(colored).forEach((node, i) => {
    const original = originals[i]
    if (!original) return
    const style = getComputedStyle(original)
    node.setAttribute("fill", style.fill)
    if (node.tagName === "rect") node.setAttribute("stroke", style.stroke)
  })
  const markup = new XMLSerializer().serializeToString(clone)
  return new Blob([markup], { type: "image/svg+xml;charset=utf-8" })
}

export interface MermaidViewerProps {
  readonly text: string
  readonly title?: string
  readonly streaming?: boolean
  readonly variant?: "panel" | "inline"
}

export default function MermaidViewer({ text, title, streaming = false, variant = "panel" }: MermaidViewerProps) {
  const [source, setSource] = useState(false)
  const prefix = useId().replace(/[^a-z0-9]/gi, "")
  const lastPaint = useRef(0)
  const mountRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading")
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [copied, flashCopied] = useFlash(1600)
  const [naturalSize, setNaturalSize] = useState<{
    readonly width: number
    readonly height: number
  } | null>(null)

  const handleCopySource = () => {
    void writeTextToClipboard(text).then(
      () => flashCopied(true),
      () => setSource(true),
    )
  }

  // Measure the unzoomed diagram size so zoom can be applied through layout
  // width/height (below) instead of transform: scale(), which would leave
  // zoomed edges outside the scrollable overflow area.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- measures the rendered SVG in the DOM to fit it
  useEffect(() => {
    if (variant === "inline" || status !== "ready") return
    const svg = mountRef.current?.querySelector<SVGSVGElement>("svg")
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const natural = { width: rect.width / zoom, height: rect.height / zoom }
    setNaturalSize((prev) =>
      prev && Math.abs(prev.width - natural.width) < 1 && Math.abs(prev.height - natural.height) < 1 ? prev : natural,
    )
  }, [status, zoom, text, attempt, variant])

  const unsafe = UNSAFE_MERMAID_SYNTAX.test(text)

  // A partial edge can be valid Mermaid with an unintended destination. Only
  // preview terminated lines. Closing the fence bypasses the rate limit.
  const program = streaming ? text.slice(0, text.lastIndexOf("\n") + 1) : text
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- atomically replace sanitized SVG after the diagram type loads
  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return
    if (unsafe) {
      mount.replaceChildren()
      setStatus("error")
      return
    }
    let cancelled = false
    const render = async () => {
      if (!program.trim() || (streaming && !program.trim().includes("\n"))) {
        mount.replaceChildren()
        setStatus(streaming ? "loading" : "error")
        return
      }
      const core = await loadCore()
      if (cancelled) return
      if (core.status === "failed") throw new Error("The diagram renderer failed to load.")
      const type = detectDiagramType(core.pele, program)
      const loaded = type ? await loadDiagramType(core.pele, type) : core
      if (cancelled) return
      if (loaded.status === "failed") throw new Error("Failed to load this diagram module.")
      lastPaint.current = performance.now()
      const fontSize = Number.parseFloat(getComputedStyle(mount).fontSize)
      const result = loaded.pele.render(program, {
        links: false,
        images: false,
        autoDirection: false,
        idPrefix: "diagram-" + prefix + "-",
        fontSize,
      })
      const fragment = sanitizeDiagramSvg(result.svg)
      if (!fragment.hasChildNodes()) throw new Error("Could not display this diagram.")
      // Keep existing labels steady. Only newly arrived nodes and edges fade in.
      const ids = streaming
        ? new Set(Array.from(mount.querySelectorAll("[data-id]"), (node) => node.getAttribute("data-id")))
        : null
      // Fit modest overflow without shrinking dense graphs to illegible text.
      // Keep native scrolling below the legibility floor, including on mobile.
      if (variant === "inline") {
        mount.style.width = result.width + "px"
        mount.style.minWidth = result.width * 0.8 + "px"
      }
      mount.replaceChildren(fragment)
      if (ids) {
        for (const node of mount.querySelectorAll(".pele-node[data-id], .pele-edge[data-id]")) {
          if (!ids.has(node.getAttribute("data-id"))) node.classList.add("tk-arrival")
        }
      }
      setStatus("ready")
      setErrorMessage(null)
    }
    const update = () => {
      void render().catch((error) => {
        if (cancelled || streaming) return
        mount.replaceChildren()
        setStatus("error")
        setErrorMessage(error instanceof Error ? error.message : "Could not render this diagram.")
      })
    }
    const delay = streaming ? lastPaint.current + behavior.diagramPreviewMs - performance.now() : 0
    const timer = delay > 0 ? window.setTimeout(update, delay) : undefined
    if (timer === undefined) update()
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [program, unsafe, attempt, variant, streaming, prefix])

  if (unsafe && variant === "panel") {
    return (
      <div role="alert" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
          <AppIcon icon={AlertCircleIcon} className="size-4" aria-hidden="true" />
        </span>
        <p className="max-w-md text-caption leading-relaxed text-secondary">
          This diagram contains resource URLs, markup, node metadata, or custom configuration. Show Mermaid source to
          inspect it safely.
        </p>
      </div>
    )
  }

  const handleExpand = (trigger: HTMLElement | null) => {
    const mount = mountRef.current
    const svg = mount?.querySelector<SVGSVGElement>("svg")
    if (!mount || !svg) return

    if (!isLightboxOpen()) {
      const objectUrl = URL.createObjectURL(diagramBlob(svg, mount))
      const opened = openLightbox(
        [
          {
            id: `mermaid-${Date.now()}`,
            name: `${title?.replace(/\.(mmd|mermaid)$/i, "") || "Mermaid diagram"}.svg`,
            src: objectUrl,
            mime: "image/svg+xml",
            revokeOnClose: true,
          },
        ],
        0,
        trigger,
      )
      if (!opened) URL.revokeObjectURL(objectUrl)
      return
    }

    setZoom((prev) => (prev === 1 ? 1.5 : 1))
  }

  if (variant === "inline") {
    const fallback = unsafe || (!streaming && status === "error")
    const showCode = source || fallback
    const download = () => {
      const mount = mountRef.current
      const svg = mount?.querySelector("svg")
      const name = title?.replace(/\.(mmd|mermaid)$/i, "") || "diagram"
      if (showCode) {
        void downloadMedia("", name + ".mmd", new Blob([text], { type: "text/plain;charset=utf-8" }))
      } else if (mount && svg) {
        void downloadMedia("", name + ".svg", diagramBlob(svg, mount))
      }
    }
    return (
      <div
        dir="ltr"
        className="chat-markdown-codeblock my-3 flex h-[min(22rem,50dvh)] min-w-0 flex-col overflow-hidden rounded-xl border border-hairline bg-surface-panel"
      >
        <div className="chat-markdown-codeblock-header flex shrink-0 items-center justify-between gap-2 border-b border-hairline px-3 py-1.5">
          <span className="truncate font-mono text-2xs text-secondary">{title ?? "mermaid"}</span>
          <div className="flex items-center gap-1">
            {!fallback && (
              <Button type="button" size="xs" variant="ghost" aria-pressed={source} onClick={() => setSource(!source)}>
                {source ? "Diagram" : "Code"}
              </Button>
            )}
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label={copied ? "Copied Mermaid code" : "Copy Mermaid code"}
              onClick={handleCopySource}
            >
              <AppIcon icon={copied ? Tick02Icon : Copy01Icon} className="size-3.5" aria-hidden="true" />
            </IconButton>
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label={showCode ? "Download Mermaid source" : "Download SVG"}
              disabled={!showCode && status !== "ready"}
              onClick={download}
            >
              <AppIcon icon={Download01Icon} className="size-3.5" aria-hidden="true" />
            </IconButton>
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label="Expand diagram"
              disabled={status !== "ready" || showCode}
              onClick={(event) => handleExpand(event.currentTarget)}
            >
              <AppIcon icon={ArrowExpand01Icon} className="size-3.5" aria-hidden="true" />
            </IconButton>
          </div>
        </div>
        {fallback && (
          <div role="status" className="px-3 pt-2 text-caption text-secondary">
            {unsafe ? "Preview disabled for resource links or custom markup." : "Unable to preview this diagram."}
          </div>
        )}
        {(showCode || status !== "ready") && (
          <div className="tk-scroll min-h-0 flex-1 overflow-auto">
            <pre>
              <code>{text}</code>
            </pre>
          </div>
        )}
        <div className={showCode || status !== "ready" ? "hidden" : "tk-scroll flex min-h-0 flex-1 overflow-auto p-4"}>
          <div
            ref={mountRef}
            className="tk-pele text-caption m-auto flex max-w-full shrink-0 justify-center [&_svg]:w-full [&_svg]:h-auto [&_svg_text]:select-text"
          />
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {status === "ready" ? (
        <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-hairline bg-page px-3 py-1 text-caption text-secondary">
          <span>Mermaid diagram</span>
          <div className="flex items-center gap-1">
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label={copied ? "Copied Mermaid code" : "Copy Mermaid code"}
              onClick={handleCopySource}
            >
              {copied ? (
                <AppIcon icon={Tick02Icon} className="size-3.5 text-success" aria-hidden="true" />
              ) : (
                <AppIcon icon={Copy01Icon} className="size-3.5" aria-hidden="true" />
              )}
            </IconButton>
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label="Zoom out"
              disabled={zoom <= 0.5}
              onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100))}
            >
              <AppIcon icon={MinusSignIcon} className="size-3.5" aria-hidden="true" />
            </IconButton>
            <span className="min-w-10 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label="Zoom in"
              disabled={zoom >= 3}
              onClick={() => setZoom((z) => Math.min(3, Math.round((z + 0.25) * 100) / 100))}
            >
              <AppIcon icon={PlusSignIcon} className="size-3.5" aria-hidden="true" />
            </IconButton>
            {zoom !== 1 ? (
              <IconButton size="icon-xs" variant="ghost-muted" label="Reset zoom" onClick={() => setZoom(1)}>
                <AppIcon icon={ArrowTurnBackwardIcon} className="size-3.5" aria-hidden="true" />
              </IconButton>
            ) : null}
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label="Expand diagram"
              onClick={(event) => handleExpand(event.currentTarget)}
            >
              <AppIcon icon={ArrowExpand01Icon} className="size-3.5" aria-hidden="true" />
            </IconButton>
          </div>
        </div>
      ) : null}

      <div className="tk-scroll [scrollbar-gutter:stable_both-edges] relative flex min-h-0 flex-1 overflow-auto bg-page p-6">
        {status === "error" ? (
          <div role="alert" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-center">
            <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
              <AppIcon icon={AlertCircleIcon} className="size-4" aria-hidden="true" />
            </span>
            <p className="max-w-md text-body text-secondary wrap-anywhere">
              {errorMessage ?? "Could not render Mermaid diagram."}
            </p>
            <p className="text-caption text-muted">Switch to source view to inspect the diagram code.</p>
            <Button type="button" size="xs" variant="ghost" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </Button>
          </div>
        ) : null}

        {status === "loading" ? (
          <div
            className="pointer-events-none absolute inset-0 flex items-center justify-center text-caption text-secondary"
            role="status"
            aria-label="Rendering diagram"
          >
            Rendering diagram…
          </div>
        ) : null}

        <div
          className="m-auto flex items-center justify-center"
          style={
            zoom !== 1 && naturalSize
              ? { width: naturalSize.width * zoom, height: naturalSize.height * zoom }
              : undefined
          }
        >
          <div
            ref={mountRef}
            role="button"
            tabIndex={status === "ready" ? 0 : -1}
            aria-label="Expand Mermaid diagram"
            onClick={(event) => {
              if (status === "ready") handleExpand(event.currentTarget)
            }}
            onKeyDown={(event) => {
              if (status === "ready" && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault()
                handleExpand(event.currentTarget)
              }
            }}
            className="tk-pele text-footnote flex w-full cursor-zoom-in justify-center rounded-lg bg-surface-panel p-4 shadow-card-ring outline-none focus-visible:shadow-focus [&_*]:animate-none! [&_svg]:h-auto [&_svg]:w-full [&_svg]:max-w-none"
          />
        </div>
      </div>
    </div>
  )
}
