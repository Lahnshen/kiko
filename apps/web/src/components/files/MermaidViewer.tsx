import { AlertCircleIcon, ArrowExpand01Icon, ArrowTurnBackwardIcon, Copy01Icon, MinusSignIcon, PlusSignIcon, Tick02Icon } from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { useEffect, useRef, useState } from "react"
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

function serializeSvgToBlobUrl(svg: SVGSVGElement, host: HTMLElement): string {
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

  const markup = new XMLSerializer().serializeToString(clone)
  return URL.createObjectURL(new Blob([markup], { type: "image/svg+xml;charset=utf-8" }))
}

export interface MermaidViewerProps {
  readonly text: string
  readonly title?: string
  readonly variant?: "panel" | "inline"
}

export default function MermaidViewer({ text, title, variant = "panel" }: MermaidViewerProps) {
  const mountRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading")
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [copied, flashCopied] = useFlash(1600)
  const [naturalSize, setNaturalSize] = useState<{ readonly width: number; readonly height: number } | null>(null)


  const handleCopySource = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard) return
    void navigator.clipboard.writeText(text).then(() => {
      flashCopied(true)
    })
  }

  // Measure the unzoomed diagram size so zoom can be applied through layout
  // width/height (below) instead of transform: scale(), which would leave
  // zoomed edges outside the scrollable overflow area.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- measures the rendered SVG in the DOM to fit it
  useEffect(() => {
    if (status !== "ready") return
    const svg = mountRef.current?.querySelector<SVGSVGElement>("svg")
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const natural = { width: rect.width / zoom, height: rect.height / zoom }
    setNaturalSize((prev) =>
      prev && Math.abs(prev.width - natural.width) < 1 && Math.abs(prev.height - natural.height) < 1
        ? prev
        : natural,
    )
  }, [status, zoom, text, attempt])

  const unsafe = UNSAFE_MERMAID_SYNTAX.test(text)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- renders the diagram into the mount node through mermaid, dropping stale renders
  useEffect(() => {
    if (unsafe) return
    const trimmed = text.trim()
    const mount = mountRef.current
    if (!mount) return

    if (!trimmed) {
      setStatus("error")
      setErrorMessage("This Mermaid diagram is empty.")
      return
    }

    let cancelled = false
    let mounted: { destroy: () => void; refresh?: () => void } | undefined
    setStatus("loading")
    setErrorMessage(null)
    mount.replaceChildren()

    void loadCore().then(async (core) => {
      if (cancelled || !mountRef.current) return
      if (core.status === "failed") {
        setStatus("error")
        setErrorMessage("The diagram renderer failed to load.")
        return
      }

      const detected = detectDiagramType(core.pele, trimmed)
      const loaded = detected ? await loadDiagramType(core.pele, detected) : core
      if (cancelled || !mountRef.current) return
      if (loaded.status === "failed") {
        setStatus("error")
        setErrorMessage("Failed to load this diagram module.")
        return
      }

      const fontSize = variant === "inline" ? 12 : 13
      const cs = getComputedStyle(mountRef.current)
      const fontFamily = cs.getPropertyValue("--pele-font").trim() || cs.fontFamily
      const fontFamilyMono = cs.getPropertyValue("--pele-font-mono").trim() || undefined
      mounted = loaded.pele.mount(mountRef.current, trimmed, {
        links: false,
        images: false,
        zoom: false,
        autoDirection: false,
        fontSize,
        padding: 16,
        ...(fontFamily ? { fontFamily } : {}),
        ...(fontFamilyMono ? { fontFamilyMono } : {}),
        sanitize: sanitizeDiagramSvg,
        onRender: () => {
          if (cancelled) return
          setStatus("ready")
          setErrorMessage(null)
        },
        onError: (cause) => {
          if (cancelled) return
          setStatus("error")
          setErrorMessage(
            cause instanceof Error ? cause.message : "The diagram could not be rendered.",
          )
        },
      })
      if (typeof document !== "undefined" && document.fonts && document.fonts.status !== "loaded") {
        void document.fonts.ready.then(() => {
          if (!cancelled) mounted?.refresh?.()
        })
      }
    }).catch(() => {
      if (!cancelled) setStatus("error")
    })

    return () => {
      cancelled = true
      mounted?.destroy()
    }
  }, [text, unsafe, attempt, variant])

  if (unsafe) {
    return (
      <div
        role="alert"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
      >
        <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
          <AppIcon icon={AlertCircleIcon} className="size-4" aria-hidden="true" />
        </span>
        <p className="max-w-md text-caption leading-relaxed text-secondary">
          This diagram contains resource URLs, markup, node metadata, or custom configuration. Show
          Mermaid source to inspect it safely.
        </p>
      </div>
    )
  }

  const handleExpand = (trigger: HTMLElement | null) => {
    const mount = mountRef.current
    const svg = mount?.querySelector<SVGSVGElement>("svg")
    if (!mount || !svg) return

    if (!isLightboxOpen()) {
      const objectUrl = serializeSvgToBlobUrl(svg, mount)
      const vb = svg.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number)
      const pad = 24
      const box =
        vb && vb.length === 4 && vb.every((n) => Number.isFinite(n)) && vb[2]! > 0 && vb[3]! > 0
          ? { x: vb[0]! - pad, y: vb[1]! - pad, width: Math.ceil(vb[2]! + pad * 2), height: Math.ceil(vb[3]! + pad * 2) }
          : (() => {
              const rect = svg.getBoundingClientRect()
              const w = Math.max(1, Math.ceil(rect.width || 640))
              const h = Math.max(1, Math.ceil(rect.height || 400))
              return { x: -pad, y: -pad, width: w + pad * 2, height: h + pad * 2 }
            })()
      const inlineClone = svg.cloneNode(true) as SVGSVGElement
      inlineClone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
      inlineClone.setAttribute("viewBox", `${box.x} ${box.y} ${box.width} ${box.height}`)
      inlineClone.setAttribute("width", String(box.width))
      inlineClone.setAttribute("height", String(box.height))
      inlineClone.setAttribute("preserveAspectRatio", "xMidYMid meet")
      const opened = openLightbox(
        [
          {
            id: `mermaid-${Date.now()}`,
            name: `${title?.replace(/\.(mmd|mermaid)$/i, "") || "Mermaid diagram"}.svg`,
            src: objectUrl,
            mime: "image/svg+xml",
            svgMarkup: new XMLSerializer().serializeToString(inlineClone),
            svgClassName: "tk-pele",
            svgSize: { width: box.width, height: box.height },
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
    return (
      <div className="group/mermaid relative my-3 rounded-xl border border-hairline bg-surface-panel">
        {status === "ready" ? (
          <div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-1 rounded-lg border border-hairline bg-surface-popover/90 p-0.5 opacity-0 backdrop-blur-sm transition-opacity duration-fast focus-within:opacity-100 group-hover/mermaid:opacity-100 pointer-coarse:opacity-100">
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
              label="Expand diagram"
              onClick={(event) => handleExpand(event.currentTarget)}
            >
              <AppIcon icon={ArrowExpand01Icon} className="size-3.5" aria-hidden="true" />
            </IconButton>
          </div>
        ) : null}

        <div className="tk-scroll relative overflow-x-auto p-4">
          {status === "error" ? (
            <div
              role="alert"
              className="flex flex-col items-center justify-center gap-2 py-4 text-center"
            >
              <p className="max-w-md text-footnote text-secondary wrap-anywhere">
                {errorMessage ?? "Could not render Mermaid diagram."}
              </p>
              <div className="flex items-center gap-1.5">
                <Button type="button" size="xs" variant="ghost" onClick={handleCopySource}>
                  {copied ? "Copied" : "Copy code"}
                </Button>
                <Button type="button" size="xs" variant="ghost" onClick={() => setAttempt((n) => n + 1)}>
                  Try again
                </Button>
              </div>
            </div>
          ) : null}

          {status === "loading" ? (
            <div
              className="flex min-h-24 items-center justify-center text-caption text-muted"
              role="status"
              aria-label="Rendering diagram"
            >
              Rendering diagram…
            </div>
          ) : null}

          <div
            ref={mountRef}
            className="tk-pele flex min-w-max justify-center select-text [&_*]:animate-none! [&_svg]:h-auto [&_svg]:max-w-none [&_svg_text]:select-text"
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
              <IconButton
                size="icon-xs"
                variant="ghost-muted"
                label="Reset zoom"
                onClick={() => setZoom(1)}
              >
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
          <div
            role="alert"
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 text-center"
          >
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
            className="tk-pele flex w-full cursor-zoom-in justify-center rounded-lg bg-surface-panel p-4 shadow-card-ring outline-none focus-visible:shadow-focus [&_*]:animate-none! [&_svg]:h-auto [&_svg]:w-auto [&_svg]:max-w-full"
          />
        </div>
      </div>
    </div>
  )
}
