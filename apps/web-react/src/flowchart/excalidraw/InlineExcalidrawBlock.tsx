import {
  ArrowExpand01Icon,
  Cancel01Icon,
  CodeIcon,
  Copy01Icon,
  Download01Icon,
  PencilEdit01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons"
import {
  convertToExcalidrawElements,
  Excalidraw,
  exportToBlob,
  exportToSvg,
} from "@excalidraw/excalidraw"
import type { ExcalidrawImperativeAPI, ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types"
import "@excalidraw/excalidraw/index.css"
import { useEffect, useMemo, useRef, useState } from "react"
import { MarkdownCodeBody } from "~/chat/markdown/MarkdownCodeBlock"
import { Button, buttonClass, IconButton } from "~/components/ui/button"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "~/components/ui/dialog"
import { AppIcon } from "~/components/ui/huge-icon"
import { useFlash } from "~/hooks/useFlash"
import { writeTextToClipboard } from "~/lib/clipboard"
import { cn } from "~/lib/utils"
import { parseExcalidrawFile, serializeExcalidrawScene } from "./scene"

export interface InlineExcalidrawBlockProps {
  readonly code: string
  readonly title?: string | null
  readonly isStreaming: boolean
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "excalidraw"
  )
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

type ExcalidrawElements = NonNullable<ExcalidrawInitialDataState["elements"]>
const EMPTY_APP_STATE: Record<string, unknown> = {}
const EMPTY_FILES = {} as ExcalidrawInitialDataState["files"]

function normalizeElements(raw: readonly Record<string, unknown>[]): ExcalidrawElements {
  if (raw.length === 0) return [] as unknown as ExcalidrawElements
  const looksFull = raw.every((el) => typeof el.seed === "number" && typeof el.versionNonce === "number")
  if (looksFull) return raw as unknown as ExcalidrawElements
  try {
    return convertToExcalidrawElements(
      raw as unknown as Parameters<typeof convertToExcalidrawElements>[0],
      { regenerateIds: false },
    )
  } catch {
    return raw as unknown as ExcalidrawElements
  }
}

/**
 * Standalone Excalidraw scene card for ```excalidraw fences in chat.
 * Renders a crisp dark-mode vector preview inline (zero wheel-scroll hijacking)
 * with 1-click full-screen interactive Excalidraw editing and source toggle.
 */
export default function InlineExcalidrawBlock({ code, title, isStreaming }: InlineExcalidrawBlockProps) {
  const [showCode, setShowCode] = useState(false)
  const [modalOpen, setModalOpen] = useState(false)
  const [svgNode, setSvgNode] = useState<SVGSVGElement | null>(null)
  const [renderError, setRenderError] = useState<string | null>(null)
  const [copied, flashCopied] = useFlash(1500)
  const [editedScene, setEditedScene] = useState<{
    readonly sourceCode: string
    readonly elements: ExcalidrawElements
    readonly appState: Record<string, unknown>
    readonly files: ExcalidrawInitialDataState["files"]
  } | null>(null)
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null)
  const previewHostRef = useRef<HTMLSpanElement | null>(null)

  const parsed = useMemo(() => (isStreaming ? null : parseExcalidrawFile(code)), [code, isStreaming])
  const baseElements = useMemo(
    () => (parsed ? normalizeElements(parsed.elements) : null),
    [parsed],
  )
  const activeEdited = editedScene && editedScene.sourceCode === code ? editedScene : null
  const activeElements = activeEdited ? activeEdited.elements : baseElements
  const activeAppState = activeEdited ? activeEdited.appState : (parsed?.appState ?? EMPTY_APP_STATE)
  const activeFiles = activeEdited
    ? activeEdited.files
    : ((parsed?.files ?? EMPTY_FILES) as ExcalidrawInitialDataState["files"])
  const activeCode = useMemo(
    () =>
      activeEdited
        ? serializeExcalidrawScene(
            activeEdited.elements,
            activeEdited.appState,
            (activeEdited.files ?? {}) as Record<string, unknown>,
          )
        : code,
    [activeEdited, code],
  )

  const handleModalOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && apiRef.current) {
      const api = apiRef.current
      const elements = api.getSceneElements()
      if (elements.length > 0) {
        setEditedScene({
          sourceCode: code,
          elements: elements.map((el) => ({ ...el })) as unknown as ExcalidrawElements,
          appState: { ...(api.getAppState() as unknown as Record<string, unknown>) },
          files: { ...api.getFiles() },
        })
      }
      apiRef.current = null
    }
    setModalOpen(nextOpen)
  }

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- renders the Excalidraw scene to static SVG for scroll-safe inline display
  useEffect(() => {
    if (isStreaming || !parsed || !activeElements || activeElements.length === 0) {
      setSvgNode(null)
      setRenderError(null)
      return
    }
    let cancelled = false
    const render = async () => {
      try {
        await document.fonts?.ready
        const svg = await exportToSvg({
          elements: activeElements,
          appState: {
            ...activeAppState,
            exportWithDarkMode: true,
            exportBackground: false,
          },
          files: activeFiles,
          exportPadding: 16,
        })
        const vb = svg.getAttribute("viewBox")?.split(/\s+/).map(Number)
        const natW = Number(svg.getAttribute("width")) || (vb && vb.length === 4 ? vb[2] : 0) || 640
        svg.removeAttribute("width")
        svg.removeAttribute("height")
        svg.style.width = "100%"
        svg.style.maxWidth = `${Math.round(natW)}px`
        svg.style.height = "auto"
        svg.style.display = "block"
        if (!cancelled) {
          setSvgNode(svg)
          setRenderError(null)
        }
      } catch (err) {
        if (!cancelled) {
          setSvgNode(null)
          setRenderError(err instanceof Error ? err.message : "Could not render Excalidraw scene")
        }
      }
    }
    void render()
    return () => {
      cancelled = true
    }
  }, [isStreaming, activeElements, activeAppState, activeFiles, parsed])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- mounts the generated Excalidraw SVG element into the preview container
  useEffect(() => {
    const host = previewHostRef.current
    if (!host) return
    if (svgNode) {
      host.replaceChildren(svgNode)
    } else {
      host.replaceChildren()
    }
  }, [svgNode, showCode])

  const handleCopy = () => {
    void writeTextToClipboard(activeCode).then(() => flashCopied(true))
  }

  const handleDownloadJson = () => {
    const api = apiRef.current
    const json = api
      ? serializeExcalidrawScene(
          api.getSceneElements(),
          api.getAppState() as unknown as Record<string, unknown>,
          api.getFiles() as unknown as Record<string, unknown>,
        )
      : activeCode
    triggerDownload(
      new Blob([json], { type: "application/vnd.excalidraw+json;charset=utf-8" }),
      `${slugify(title ?? "excalidraw")}.excalidraw`,
    )
  }

  const handleDownloadPng = async () => {
    const api = apiRef.current
    const elements = api ? api.getSceneElements() : activeElements
    if (!elements || elements.length === 0) return
    const blob = await exportToBlob({
      elements,
      appState: {
        ...(api ? api.getAppState() : activeAppState),
        exportWithDarkMode: true,
        exportBackground: true,
      },
      files: (api ? api.getFiles() : activeFiles) as ExcalidrawInitialDataState["files"],
      mimeType: "image/png",
      exportPadding: 20,
    })
    triggerDownload(blob, `${slugify(title ?? "excalidraw")}.png`)
  }

  const elementCount = activeElements?.length ?? 0
  const canRenderScene = !isStreaming && parsed !== null && elementCount > 0 && renderError === null

  return (
    <figure
      className="group/excalidraw m-0 w-full min-w-0 select-none"
      data-excalidraw-block=""
      data-streaming={isStreaming ? "true" : undefined}
      data-markdown-copy={`\`\`\`excalidraw\n${activeCode.replace(/\n$/, "")}\n\`\`\`\n\n`}
    >
      <figcaption className="flex items-center justify-between gap-2 px-0.5 pb-2">
        <span className="truncate text-footnote font-medium text-primary">
          {title || (isStreaming ? "Building Excalidraw scene…" : "Excalidraw")}
        </span>

        <div
          className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity duration-snap group-hover/excalidraw:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100"
          role="toolbar"
          aria-label="Excalidraw actions"
        >
          {canRenderScene ? (
            <>
              <IconButton
                variant="ghost-muted"
                size="icon-xs"
                label="Download PNG"
                onClick={() => void handleDownloadPng()}
              >
                <AppIcon icon={Download01Icon} className="size-3.5" aria-hidden="true" />
              </IconButton>
              <IconButton
                variant="ghost-muted"
                size="icon-xs"
                label="Edit in Excalidraw"
                onClick={() => setModalOpen(true)}
              >
                <AppIcon icon={ArrowExpand01Icon} className="size-3.5" aria-hidden="true" />
              </IconButton>
            </>
          ) : null}

          {!isStreaming ? (
            <IconButton
              variant="ghost-muted"
              size="icon-xs"
              label={showCode ? "Show drawing" : "Show JSON"}
              onClick={() => setShowCode((v) => !v)}
            >
              <AppIcon icon={showCode ? PencilEdit01Icon : CodeIcon} className="size-3.5" aria-hidden="true" />
            </IconButton>
          ) : null}

          <IconButton
            variant="ghost-muted"
            size="icon-xs"
            label={copied ? "Copied" : "Copy Excalidraw JSON"}
            onClick={handleCopy}
          >
            <AppIcon
              icon={copied ? Tick02Icon : Copy01Icon}
              className={cn("size-3.5", copied && "text-success")}
              aria-hidden="true"
            />
          </IconButton>
        </div>
      </figcaption>

      <div className="tk-diagram-rule" data-streaming={isStreaming ? "true" : undefined} />

      {isStreaming ? (
        <div className="flex h-24 items-center justify-center px-4 text-caption text-muted">
          Drawing Excalidraw scene…
        </div>
      ) : showCode || !canRenderScene ? (
        <div className="my-2 overflow-hidden rounded-lg border border-hairline bg-code text-start">
          {renderError && !showCode ? (
            <p className="border-b border-hairline px-3.5 py-2 text-caption text-danger">{renderError}</p>
          ) : null}
          <MarkdownCodeBody code={activeCode} language="json" isStreaming={false} />
        </div>
      ) : (
        <div className="relative flex w-full justify-center overflow-x-auto px-1 py-5 sm:px-2 sm:py-6 tk-scroll">
          <button
            type="button"
            aria-label="Open Excalidraw editor"
            onClick={() => setModalOpen(true)}
            className="block w-full cursor-zoom-in rounded-md focus-visible:outline-2 focus-visible:outline-fill-accent"
          >
            <span ref={previewHostRef} className="flex w-full justify-center" />
            {!svgNode ? (
              <span className="flex h-24 w-full items-center justify-center text-caption text-muted">
                Rendering drawing…
              </span>
            ) : null}
          </button>
        </div>
      )}

      <div className="tk-diagram-rule" />

      {modalOpen && activeElements ? (
        <Dialog open={modalOpen} onOpenChange={handleModalOpenChange}>
          <DialogContent
            showCloseButton={false}
            className="tk-excalidraw-modal flex h-[88dvh] w-[min(95vw,1200px)] max-w-[calc(100vw-2rem)] flex-col gap-3 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <DialogTitle className="truncate text-body font-medium text-primary">
                {title || "Excalidraw Canvas"}
              </DialogTitle>
              <div className="flex items-center gap-1.5">
                <Button type="button" size="xs" variant="secondary" onClick={handleDownloadJson}>
                  <AppIcon icon={Download01Icon} className="size-3.5" aria-hidden="true" />
                  <span>.excalidraw</span>
                </Button>
                <Button type="button" size="xs" variant="secondary" onClick={() => void handleDownloadPng()}>
                  <AppIcon icon={Download01Icon} className="size-3.5" aria-hidden="true" />
                  <span>PNG</span>
                </Button>
                <DialogClose aria-label="Close Excalidraw" className={buttonClass("ghost", "icon-xs")}>
                  <AppIcon icon={Cancel01Icon} className="size-3.5" aria-hidden="true" />
                </DialogClose>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden rounded-panel border border-hairline bg-sunken">
              <Excalidraw
                excalidrawAPI={(api) => {
                  const firstBind = apiRef.current !== api
                  apiRef.current = api
                  if (firstBind) {
                    requestAnimationFrame(() => {
                      api.scrollToContent(activeElements, { fitToContent: true, viewportZoomFactor: 0.78 })
                    })
                  }
                }}
                theme="dark"
                initialData={{
                  elements: activeElements,
                  appState: {
                    ...activeAppState,
                    theme: "dark",
                  },
                  files: activeFiles,
                  scrollToContent: true,
                }}
                UIOptions={{
                  canvasActions: {
                    loadScene: true,
                    saveToActiveFile: false,
                    export: { saveFileToDisk: true },
                    toggleTheme: true,
                  },
                }}
              />
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </figure>
  )
}
