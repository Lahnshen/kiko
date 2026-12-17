import { AlertCircleIcon, ArrowExpand01Icon, ArrowRight01Icon, Cancel01Icon, CenterFocusIcon, CodeIcon, Copy01Icon, Delete02Icon, Download01Icon, MinusSignIcon, PauseIcon, PlayIcon, PlusSignIcon, Table01Icon, TextWrapIcon, Tick02Icon, ViewIcon } from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { Skeleton } from "~/components/ui/skeleton"
import { LoadingBand } from "./LoadingBand"
import {
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { createPortal } from "react-dom"
import { formatAttachmentSize } from "@kiko/client/chat/attachmentFormat"
import { lang } from "sugar-high/lang"
import {
  previewDelimiter,
  previewKind,
  renderedMode,
  type PreviewKind,
  type RenderedMode,
} from "~/chat/composer/preview-kind"
import { isLightboxOpen, openLightbox } from "~/chat/lightbox-state"
import { ChatMarkdown, preloadMarkdownMermaidBlock } from "~/chat/markdown/ChatMarkdown"
import { decodeText, maskFrontmatter, parseDelimited } from "~/chat/preview-read"
import { AttachmentImage } from "~/components/chat/AttachmentImage"
import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon"
import type { OfficeDocumentKind } from "~/components/files/OfficeViewer"
import { toast } from "~/components/ui/toast"
import { Button, IconButton } from "~/components/ui/button"
import { Slider } from "~/components/ui/controls"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { behavior } from "~/lib/behavior"
import { writeTextToClipboard } from "~/lib/clipboard"
import { highlightCode, SUGAR_HIGH } from "~/lib/code-highlight"
import { lazyChunk, preloadChunk } from "~/lib/chunkReloadGuard"
import { limits } from "~/lib/limits"
import { cn } from "~/lib/utils"

const loadPdfViewer = () => import("~/components/files/PdfViewer")
const loadMermaidViewer = () => import("~/components/files/MermaidViewer")
const loadExcalidrawViewer = () => import("~/components/files/ExcalidrawViewer")
const loadOfficeViewer = () => import("~/components/files/OfficeViewer")
const loadBinaryViewer = () => import("~/components/files/BinaryViewer")

const PdfViewer = lazyChunk(loadPdfViewer)
const MermaidViewer = lazyChunk(loadMermaidViewer)
const ExcalidrawViewer = lazyChunk(loadExcalidrawViewer)
const OfficeViewer = lazyChunk(loadOfficeViewer)
const BinaryViewer = lazyChunk(loadBinaryViewer)

export function preloadAttachmentViewer(kind: PreviewKind): void {
  if (kind === "pdf") preloadChunk(loadPdfViewer)
  else if (kind === "mermaid") {
    preloadChunk(loadMermaidViewer)
    preloadMarkdownMermaidBlock()
  } else if (kind === "markdown") preloadMarkdownMermaidBlock()
  else if (kind === "excalidraw") preloadChunk(loadExcalidrawViewer)
  else if (isOfficeDocumentKind(kind)) preloadChunk(loadOfficeViewer)
  else if (kind === "archive" || kind === "sqlite") preloadChunk(loadBinaryViewer)
}

function isOfficeDocumentKind(kind: PreviewKind): kind is OfficeDocumentKind {
  return (
    kind === "docx" ||
    kind === "xlsx" ||
    kind === "pptx" ||
    kind === "odt" ||
    kind === "ods" ||
    kind === "odp" ||
    kind === "rtf" ||
    kind === "epub"
  )
}

export const FILE_SURFACE_SUBHEADER_CLASS =
  "flex h-10 min-h-10 shrink-0 items-center gap-2 border-b border-hairline bg-page px-3 in-data-[preview-panel-mode=inline]:mb-3 in-data-[preview-panel-mode=inline]:h-7 in-data-[preview-panel-mode=inline]:min-h-7 in-data-[preview-panel-mode=inline]:border-b-transparent"

export function FileSurfaceAction({
  label,
  pressed,
  disabled,
  onPress,
  children,
}: {
  readonly label: string
  readonly pressed?: boolean
  readonly disabled?: boolean
  readonly onPress: () => void
  readonly children: ReactNode
}) {
  return (
    <IconButton
      type="button"
      className="shrink-0"
      label={label}
      disabled={disabled ?? false}
      aria-pressed={pressed === undefined ? undefined : pressed ? "true" : "false"}
      onClick={onPress}
      variant={pressed === undefined ? "ghost" : "ghost-muted"}
      size="icon-sm"
    >
      {children}
    </IconButton>
  )
}

const escapeHtml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

function isJsonFile(name: string, mimeType?: string): boolean {
  const lower = (mimeType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? ""
  if (lower === "application/json" || lower.endsWith("+json")) return true
  return /\.json$/i.test(name)
}

function formatJsonIfValid(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

function sourceLangFor(name: string, kind: PreviewKind, delimiter: "," | "\t" | null): string {
  if (kind === "markdown") return "md"
  if (kind === "html") return "html"
  if (kind === "ipynb" || kind === "excalidraw") return "json"
  if (kind === "mermaid" || delimiter) return "text"
  const ext = name.split(".").pop()?.toLowerCase() ?? ""
  return lang(ext) && lang(ext) !== "plaintext" ? ext : "text"
}


function UnsupportedBand({ name, reason }: { readonly name: string; readonly reason?: string }) {
  const ext = /\.([^./]+)$/.exec(name)?.[1] ?? null
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center" role="status">
      <p className="text-body font-medium text-primary">No preview for this file</p>
      <p className="max-w-sm text-caption leading-relaxed text-secondary">
        {reason
          ? `${reason} Save it to open in another app.`
          : ext
            ? `Save it to open in an app that supports ${ext} files.`
            : "Save it to open in an app that supports this format."}
      </p>
    </div>
  )
}

function FileFailureBand({
  message,
  onRetry,
}: {
  readonly message: string
  readonly onRetry: () => void
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center" role="alert">
      <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
        <AppIcon icon={AlertCircleIcon} className="size-4" aria-hidden="true" />
      </span>
      <p className="max-w-md text-body text-secondary wrap-anywhere">{message}</p>
      <Button type="button" size="xs" variant="ghost" onClick={onRetry}>
        Try again
      </Button>
    </div>
  )
}

const VIRTUAL_LINE_HEIGHT = 20
const VIRTUAL_OVERSCAN = 30
const LARGE_TEXT_LINE_THRESHOLD = 1000

/** Windowed virtualized plain-text viewer for large files (>1,000 lines). */
function LargeTextViewer({
  lines,
  language,
  wrap,
}: {
  readonly lines: readonly string[]
  readonly language: string
  readonly wrap: boolean
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewHeight, setViewHeight] = useState(600)
  const [wrapLimit, setWrapLimit] = useState(2000)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- a ResizeObserver keeps the view height in step with the scroll container
  useLayoutEffect(() => {
    const node = scrollRef.current
    if (!node) return
    const update = () => setViewHeight(node.clientHeight || 600)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const gutterCh = Math.max(3, String(lines.length).length)

  if (wrap) {
    // Wrapped lines have variable height, so they can't be windowed like the
    // fixed-height virtual view below. Cap the rendered chunk (with an
    // explicit "Show more") so a 1 MB wrapped file never hangs the tab.
    const visibleLines = lines.slice(0, wrapLimit)
    return (
      <div
        dir="ltr"
        data-preview-code=""
        data-language={language}
        className="tk-scroll [scrollbar-gutter:stable] flex min-h-0 min-w-0 flex-1 flex-col overflow-auto bg-page font-mono text-code leading-5"
      >
        <p className="sticky top-0 z-10 border-b border-hairline bg-fill-card px-3 py-1.5 font-sans text-caption text-secondary">
          {lines.length.toLocaleString()} lines · Plain text mode
          {visibleLines.length < lines.length
            ? ` · showing first ${visibleLines.length.toLocaleString()}`
            : ""}
        </p>
        <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 py-2 pl-3 pr-4">
          {visibleLines.map((line, idx) => (
            <div key={idx} className="contents">
              <span
                aria-hidden="true"
                className="select-none text-right text-muted tabular-nums"
                style={{ minWidth: `${gutterCh}ch` }}
              >
                {idx + 1}
              </span>
              <span className="whitespace-pre-wrap break-words text-primary">
                {line || "\u200b"}
              </span>
            </div>
          ))}
        </div>
        {visibleLines.length < lines.length ? (
          <div className="flex justify-center pb-4">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              onClick={() => setWrapLimit((limit) => limit + 2000)}
            >
              Show more ({(lines.length - visibleLines.length).toLocaleString()} remaining)
            </Button>
          </div>
        ) : null}
      </div>
    )
  }

  const totalHeight = lines.length * VIRTUAL_LINE_HEIGHT
  const start = Math.max(0, Math.floor(scrollTop / VIRTUAL_LINE_HEIGHT) - VIRTUAL_OVERSCAN)
  const end = Math.min(
    lines.length,
    Math.ceil((scrollTop + viewHeight) / VIRTUAL_LINE_HEIGHT) + VIRTUAL_OVERSCAN,
  )
  const visible = lines.slice(start, end)

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-page">
      <p className="shrink-0 border-b border-hairline bg-fill-card px-3 py-1.5 text-caption text-secondary">
        {lines.length.toLocaleString()} lines · Virtualized large text view
      </p>
      <div
        ref={scrollRef}
        dir="ltr"
        data-preview-code=""
        data-language={language}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        className="tk-scroll [scrollbar-gutter:stable] relative min-h-0 min-w-0 flex-1 overflow-auto py-2 pl-3 pr-4 font-mono text-code leading-5"
      >
        <div className="relative" style={{ height: totalHeight }}>
          <div
            className="absolute right-0 left-0"
            style={{ transform: `translateY(${start * VIRTUAL_LINE_HEIGHT}px)` }}
          >
            {visible.map((line, offset) => {
              const lineNumber = start + offset + 1
              return (
                <div
                  key={lineNumber}
                  className="flex h-5 items-baseline gap-3 whitespace-pre"
                >
                  <span
                    aria-hidden="true"
                    className="shrink-0 select-none text-right text-muted tabular-nums"
                    style={{ minWidth: `${gutterCh}ch` }}
                  >
                    {lineNumber}
                  </span>
                  <span className="text-primary">{line}</span>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}

/** Sugar-high highlighted code surface with aligned tabular line numbers, word wrap, and large-file virtualization. */
function HighlightedCodeSurface({
  code,
  language,
  wrap = false,
}: {
  readonly code: string
  readonly language: string
  readonly wrap?: boolean
}) {
  const normalized = useMemo(() => code.replace(/\r\n?/g, "\n"), [code])
  const lines = useMemo(() => normalized.split("\n"), [normalized])
  const isLarge = lines.length > LARGE_TEXT_LINE_THRESHOLD
  const gutterCh = Math.max(3, String(lines.length).length)

  const highlighted = useMemo(() => {
    if (isLarge || normalized.length > limits["code-highlight"]) return null
    return highlightCode(normalized, language, false)
  }, [isLarge, normalized, language])

  const highlightedLines = useMemo(() => {
    if (!wrap || highlighted === null) return null
    return lines.map((line) => (line ? highlightCode(line, language, false) : ""))
  }, [wrap, highlighted, lines, language])

  if (isLarge) {
    return <LargeTextViewer lines={lines} language={language} wrap={wrap} />
  }

  if (wrap) {
    return (
      <div
        dir="ltr"
        data-preview-code=""
        data-language={language}
        className="tk-scroll [scrollbar-gutter:stable] min-h-0 min-w-0 flex-1 overflow-auto bg-page py-2 pl-3 pr-4 font-mono text-code leading-5"
      >
        <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3">
          {lines.map((line, idx) => (
            <div key={idx} className="contents">
              <span
                aria-hidden="true"
                className="select-none text-right text-muted tabular-nums"
                style={{ minWidth: `${gutterCh}ch` }}
              >
                {idx + 1}
              </span>
              {highlightedLines !== null ? (
                <code
                  className={cn("block min-w-0 whitespace-pre-wrap break-words", SUGAR_HIGH)}
                  dangerouslySetInnerHTML={{ __html: highlightedLines[idx] || "\u200b" }}
                />
              ) : (
                <code className="block min-w-0 whitespace-pre-wrap break-words text-primary">
                  {line || "\u200b"}
                </code>
              )}
            </div>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div
      dir="ltr"
      data-preview-code=""
      data-language={language}
      className="tk-scroll [scrollbar-gutter:stable] flex min-h-0 min-w-0 flex-1 overflow-auto bg-page py-2 pl-3 pr-4 font-mono text-code leading-5"
    >
      <div
        aria-hidden="true"
        className="flex shrink-0 select-none flex-col pr-3 text-right text-muted tabular-nums"
        style={{ minWidth: `calc(${gutterCh}ch + 0.75rem)` }}
      >
        {lines.map((_, idx) => (
          <span key={idx} className="leading-5">
            {idx + 1}
          </span>
        ))}
      </div>
      {highlighted !== null ? (
        <pre className="m-0 min-w-0 flex-1 overflow-visible bg-transparent p-0 font-mono text-code leading-5">
          <code
            className={cn("block whitespace-pre", SUGAR_HIGH)}
            dangerouslySetInnerHTML={{ __html: highlighted }}
          />
        </pre>
      ) : (
        <pre className="m-0 min-w-0 flex-1 overflow-visible bg-transparent p-0 font-mono text-code leading-5 text-primary">
          <code className="block whitespace-pre">{normalized}</code>
        </pre>
      )}
    </div>
  )
}

function ImagePreviewBody({
  url,
  name,
  mimeType,
  sizeBytes,
  blob,
  onFail,
}: {
  readonly url: string
  readonly name: string
  readonly mimeType?: string
  readonly sizeBytes?: number
  readonly blob?: Blob | null
  readonly onFail: (message: string) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [natural, setNatural] = useState<{
    readonly width: number
    readonly height: number
    readonly src: string
  }>({ width: 0, height: 0, src: url })
  const [viewport, setViewport] = useState({ width: 0, height: 0 })
  const [zoom, setZoom] = useState<number | null>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- a ResizeObserver keeps the viewport size in step with the host node
  useLayoutEffect(() => {
    const node = hostRef.current
    if (!node) return
    const update = () => {
      const style = getComputedStyle(node)
      setViewport({
        width: Math.floor(Number.parseFloat(style.width) || 0),
        height: Math.floor(Number.parseFloat(style.height) || 0),
      })
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const fitScale =
    natural.width > 0 && viewport.width > 0 && viewport.height > 0
      ? Math.min(
          1,
          Math.max(1, viewport.width - 32) / natural.width,
          Math.max(1, viewport.height - 32) / natural.height,
        )
      : 1
  const scale = zoom ?? fitScale
  const changeZoom = (factor: number) =>
    setZoom(Math.max(0.05, Math.min(8, Math.round(scale * factor * 1000) / 1000)))

  const handleExpand = (trigger: HTMLElement | null) => {
    if (!isLightboxOpen()) {
      openLightbox(
        [
          {
            id: url,
            name,
            src: natural.src || url,
            mime: mimeType,
            size: sizeBytes ?? blob?.size,
            ...(blob ? { blob } : {}),
          },
        ],
        0,
        trigger,
      )
      return
    }
    setZoom((prev) => (prev === 1 ? null : 1))
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline bg-page px-3 py-1 text-caption text-secondary">
        <span className="tabular-nums">
          <Skeleton
            data={natural.width > 0 ? `${natural.width.toLocaleString()} × ${natural.height.toLocaleString()}` : null}
            sample="1,920 × 1,080"
            label="Loading image"
          >
            {(size) => size}
          </Skeleton>
        </span>
        <div className="flex items-center gap-1">
          <IconButton
            size="icon-xs"
            variant="ghost-muted"
            label="Zoom out"
            disabled={!natural.width || scale <= 0.05}
            onClick={() => changeZoom(1 / 1.25)}
          >
            <AppIcon icon={MinusSignIcon} className="size-3.5" aria-hidden="true" />
          </IconButton>
          <span className="min-w-10 text-center tabular-nums">{Math.round(scale * 100)}%</span>
          <IconButton
            size="icon-xs"
            variant="ghost-muted"
            label="Zoom in"
            disabled={!natural.width || scale >= 8}
            onClick={() => changeZoom(1.25)}
          >
            <AppIcon icon={PlusSignIcon} className="size-3.5" aria-hidden="true" />
          </IconButton>
          <IconButton
            size="icon-xs"
            variant="ghost-muted"
            label="Fit image"
            aria-pressed={zoom === null ? "true" : "false"}
            onClick={() => setZoom(null)}
          >
            <AppIcon icon={CenterFocusIcon} className="size-3.5" aria-hidden="true" />
          </IconButton>
          <IconButton
            size="icon-xs"
            variant="ghost-muted"
            label="Expand image"
            onClick={(event) => handleExpand(event.currentTarget)}
          >
            <AppIcon icon={ArrowExpand01Icon} className="size-3.5" aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      <div ref={hostRef} className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto bg-fill-card">
        <div
          className="flex min-h-full min-w-full items-center justify-center p-4"
          style={
            natural.width > 0
              ? {
                  width: Math.max(viewport.width, natural.width * scale + 32),
                  height: Math.max(viewport.height, natural.height * scale + 32),
                }
              : undefined
          }
        >
          <button
            type="button"
            aria-label={`Expand ${name}`}
            onClick={(event) => handleExpand(event.currentTarget)}
            className="shrink-0 cursor-zoom-in border-0 bg-transparent p-0 outline-none focus-visible:shadow-focus"
          >
            <AttachmentImage
              name={name}
              mimeType={mimeType}
              src={url}
              alt={name}
              className={cn(
                "block rounded-md shadow-sm",
                natural.width > 0 ? "max-w-none" : "max-h-[70dvh] max-w-full object-contain",
              )}
              onLoad={(event) => {
                setNatural({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                  src: event.currentTarget.currentSrc || url,
                })
              }}
              onError={() => onFail("Unable to load image. Save it to open in another app.")}
            />
          </button>
        </div>
      </div>
    </div>
  )
}

function TablePreview({
  text,
  delimiter,
  name,
}: {
  readonly text: string
  readonly delimiter: "," | "\t"
  readonly name: string
}) {
  const { rows, truncated } = useMemo(() => parseDelimited(text, delimiter), [text, delimiter])
  const [head, ...body] = rows
  return (
    <div className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto [&_table]:min-w-full [&_table]:border-separate [&_table]:border-spacing-0 [&_table]:text-caption [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:min-w-32 [&_th]:max-w-80 [&_th]:border-b [&_th]:border-line [&_th]:bg-fill-card [&_th]:px-3 [&_th]:py-1.5 [&_th]:text-left [&_th]:font-medium [&_th]:whitespace-nowrap [&_td]:max-w-80 [&_td]:border-b [&_td]:border-hairline [&_td]:px-3 [&_td]:py-1.5 [&_td]:whitespace-pre-wrap [&_td]:break-words [&_td]:tabular-nums">
      {truncated ? (
        <p className="bg-fill-card px-3 py-1.5 text-caption text-secondary" role="status">
          Showing the first {body.length} rows. Save the file to read it in full.
        </p>
      ) : null}
      <table aria-label={name}>
        <thead>
          <tr>
            <th className="w-14 min-w-14! text-secondary" aria-label="Row" />
            {(head ?? []).map((cell, idx) => (
              <th key={idx}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, rowIdx) => (
            <tr key={rowIdx}>
              <td className="w-14 text-secondary">{rowIdx + 1}</td>
              {row.map((cell, cellIdx) => (
                <td key={cellIdx}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function HtmlPagePreview({ html, title }: { readonly html: string; readonly title: string }) {
  return (
    <iframe
      className="block h-full min-h-0 w-full flex-1 border-0 bg-paper"
      title={title}
      sandbox="allow-scripts allow-forms allow-popups allow-downloads"
      referrerPolicy="no-referrer"
      srcDoc={html}
    />
  )
}

function FontPreview({
  blob,
  name,
  onFail,
}: {
  readonly blob: Blob
  readonly name: string
  readonly onFail: (message: string) => void
}) {
  const [doc, setDoc] = useState<string | null>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- loads the font file through the FontFace API with a timeout, dropping stale loads
  useEffect(() => {
    let cancelled = false
    const timer = window.setTimeout(() => {
      if (!cancelled) onFail("The font took too long to load.")
    }, limits["font-timeout"])

    void (async () => {
      if (blob.size > limits["font-bytes"]) throw new Error("Font previews are limited to 10 MB.")
      await new FontFace("kiko-file-preview", await blob.arrayBuffer()).load()
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(new Error("The font could not be decoded."))
        reader.readAsDataURL(blob)
      })
      if (cancelled) return
      const style = getComputedStyle(document.documentElement)
      const sample = "The quick brown fox jumps over the lazy dog."
      setDoc(
        `<!doctype html><html><head><meta charset="utf-8"><style>@font-face{font-family:preview;src:url('${data}')}html{background:${style.getPropertyValue("--cds-surface-panel")};color:${style.getPropertyValue("--cds-text-primary")}}body{margin:0;padding:32px;font-family:preview;overflow-wrap:anywhere}h1{font-size:40px;font-weight:normal}p{line-height:1.4}small{font:12px monospace;display:block;opacity:.6;margin-bottom:8px}</style></head><body><h1>Font preview</h1><p style="font-size:24px">ABCDEFGHIJKLMNOPQRSTUVWXYZ<br>abcdefghijklmnopqrstuvwxyz<br>0123456789 !?&amp;@#%(){}[]</p>${[ // typography-ignore: sandboxed iframe preview of uploaded font file
          12, 16, 24, 40, 64,
        ]
          .map((sz) => `<p style="font-size:${sz}px"><small>${sz} px</small>${escapeHtml(sample)}</p>`) // typography-ignore: sandboxed iframe preview of uploaded font file sizes
          .join("")}</body></html>`,
      )
      window.clearTimeout(timer)
    })().catch((cause: unknown) => {
      window.clearTimeout(timer)
      if (cancelled) return
      onFail(
        cause instanceof Error && /limited|decoded/.test(cause.message)
          ? cause.message
          : "The font is damaged or unsupported.",
      )
    })

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [blob, onFail])

  if (!doc) return <LoadingBand />
  return (
    <iframe
      className="block h-full min-h-0 w-full flex-1 border-0 bg-paper"
      title={name}
      sandbox=""
      srcDoc={doc}
    />
  )
}

type NotebookOutput =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly src: string }
  | { readonly kind: "html"; readonly html: string }

interface NotebookCell {
  readonly type: "markdown" | "code" | "raw"
  readonly source: string
  readonly count: number | null
  readonly outputs: readonly NotebookOutput[]
}

const joined = (value: unknown) =>
  Array.isArray(value) ? value.join("") : typeof value === "string" ? value : ""

function parseNotebook(text: string): { readonly language: string; readonly cells: readonly NotebookCell[] } {
  const book = JSON.parse(text) as {
    cells?: unknown[]
    metadata?: { language_info?: { name?: string }; kernelspec?: { language?: string } }
  }
  if (!Array.isArray(book.cells)) throw new Error("This notebook has no cells.")
  const language = book.metadata?.language_info?.name ?? book.metadata?.kernelspec?.language ?? "python"
  const cells = book.cells.map((raw): NotebookCell => {
    const cell = raw as {
      cell_type?: string
      source?: unknown
      execution_count?: number | null
      outputs?: Record<string, unknown>[]
    }
    const outputs = (cell.outputs ?? []).flatMap((output): NotebookOutput[] => {
      if (output.output_type === "stream") return [{ kind: "text", text: joined(output.text) }]
      if (output.output_type === "error") {
        return [{ kind: "text", text: `${String(output.ename ?? "Error")}: ${String(output.evalue ?? "")}` }]
      }
      const data = (output.data ?? {}) as Record<string, unknown>
      for (const type of ["image/png", "image/jpeg", "image/gif"]) {
        if (data[type]) {
          return [{ kind: "image", src: `data:${type};base64,${joined(data[type]).replace(/\s/g, "")}` }]
        }
      }
      if (data["image/svg+xml"]) {
        return [{ kind: "image", src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(joined(data["image/svg+xml"]))}` }]
      }
      if (data["text/html"]) return [{ kind: "html", html: joined(data["text/html"]) }]
      if (data["text/plain"]) return [{ kind: "text", text: joined(data["text/plain"]) }]
      return []
    })
    return {
      type: cell.cell_type === "markdown" ? "markdown" : cell.cell_type === "code" ? "code" : "raw",
      source: joined(cell.source),
      count: cell.execution_count ?? null,
      outputs,
    }
  })
  return { language, cells }
}

function NotebookPreview({
  text,
  onFail,
}: {
  readonly text: string
  readonly onFail: (message: string) => void
}) {
  const parsed = useMemo(() => {
    try {
      return { ok: true as const, book: parseNotebook(text) }
    } catch {
      return { ok: false as const }
    }
  }, [text])

  // Deliberately do not call onFail here: that would replace the whole body
  // (and hide the Preview/Source toggle) with a failure band. Rendering an
  // inline notice keeps the toggle accessible so the user can switch to
  // the notebook source.
  void onFail

  if (!parsed.ok) {
    return (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center"
        role="status"
      >
        <p className="text-body font-medium text-primary">This notebook could not be read.</p>
        <p className="max-w-sm text-caption leading-relaxed text-secondary">
          Show its source to read it.
        </p>
      </div>
    )
  }

  return (
    <div className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto">
      <p className="sticky top-0 z-10 bg-fill-card px-3 py-1.5 text-caption text-secondary" role="status">
        Saved outputs only. Code is never executed.
      </p>
      <div className="mx-auto max-w-4xl space-y-5 px-5 py-6">
        {parsed.book.cells.map((cell, idx) => (
          <section
            key={idx}
            className="min-w-0 overflow-hidden rounded-md bg-neutral"
            data-type={cell.type}
          >
            {cell.type === "markdown" ? (
              <div className="px-4 py-3">
                <ChatMarkdown text={cell.source} />
              </div>
            ) : (
              <>
                <span className="block bg-fill-ghost-hover px-3 py-2 text-caption text-secondary tabular-nums">
                  [{cell.count ?? " "}]
                </span>
                <pre
                  className={cn(
                    "overflow-x-auto p-4 font-mono text-caption whitespace-pre-wrap break-words",
                    SUGAR_HIGH,
                  )}
                  dangerouslySetInnerHTML={{
                    __html: highlightCode(
                      cell.source.slice(0, limits["code-highlight"]),
                      cell.type === "code" ? parsed.book.language : "text",
                      false,
                    ),
                  }}
                />
              </>
            )}
            {cell.outputs.map((out, outIdx) => {
              if (out.kind === "image") {
                return (
                  <img
                    key={outIdx}
                    className="box-content max-h-96 max-w-full object-contain p-4"
                    src={out.src}
                    alt="Cell output"
                  />
                )
              }
              if (out.kind === "html") {
                return (
                  <iframe
                    key={outIdx}
                    className="box-content block h-40 w-full border-0 bg-paper"
                    sandbox=""
                    title="Cell output"
                    srcDoc={out.html}
                  />
                )
              }
              return (
                <pre
                  key={outIdx}
                  className="box-content overflow-x-auto p-4 text-caption whitespace-pre-wrap break-words"
                >
                  {out.text}
                </pre>
              )
            })}
          </section>
        ))}
      </div>
    </div>
  )
}

const clock = (seconds: number): string =>
  Number.isFinite(seconds)
    ? `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`
    : "0:00"

function AudioPreview({
  url,
  name,
  onFail,
}: {
  readonly url: string
  readonly name: string
  readonly onFail: (message: string) => void
}) {
  const [playing, setPlaying] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [duration, setDuration] = useState(0)
  const audioRef = useRef<HTMLAudioElement | null>(null)

  return (
    <div className="flex min-h-0 flex-1 items-center justify-center gap-3 p-6">
      <IconButton
        size="icon-sm"
        variant="secondary"
        label={playing ? "Pause" : "Play"}
        onClick={() => {
          const el = audioRef.current
          if (!el) return
          if (el.paused) void el.play().catch(() => setPlaying(false))
          else el.pause()
        }}
      >
        {playing ? <AppIcon icon={PauseIcon} className="size-4" aria-hidden="true" /> : <AppIcon icon={PlayIcon} className="size-4" aria-hidden="true" />}
      </IconButton>
      <Slider
        label="Seek"
        min={0}
        max={duration || 1}
        step={0.1}
        value={elapsed}
        onValueChange={(at) => {
          if (audioRef.current) audioRef.current.currentTime = at
        }}
      />
      <span className="shrink-0 text-caption text-secondary tabular-nums">
        {clock(elapsed)} / {clock(duration)}
      </span>
      <audio
        ref={audioRef}
        src={url}
        preload="metadata"
        aria-label={name}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(event) => setElapsed(event.currentTarget.currentTime)}
        onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
        onDurationChange={(event) => setDuration(event.currentTarget.duration)}
        onError={() => onFail("This audio can’t be played here. Download it to listen.")}
      />
    </div>
  )
}

function VideoPreview({
  url,
  name,
  onFail,
}: {
  readonly url: string
  readonly name: string
  readonly onFail: (message: string) => void
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center bg-scrim p-4">
      <video
        src={url}
        aria-label={name}
        controls
        playsInline
        preload="auto"
        className="max-h-full max-w-full rounded-lg shadow-lg"
        onError={() => onFail("This video can’t be played here. Download it to watch it.")}
      />
    </div>
  )
}

function TextBackedBody({
  name,
  mimeType,
  kind,
  mode,
  delimiter,
  blob,
  textContent,
  view,
  wrap,
  onFail,
  onText,
}: {
  readonly name: string
  readonly mimeType?: string
  readonly kind: PreviewKind
  readonly mode: RenderedMode | null
  readonly delimiter: "," | "\t" | null
  readonly blob: Blob
  readonly textContent?: string | undefined
  readonly view: "preview" | "source"
  readonly wrap: boolean
  readonly onFail: (message: string) => void
  readonly onText: (text: string, truncated: boolean) => void
}) {
  type TextBackedContent = {
    readonly text: string
    readonly truncated: boolean
    readonly sceneText?: string
    readonly sceneTooLarge?: boolean
  }
  const [blobContent, setBlobContent] = useState<TextBackedContent | null>(null)
  const reportText = useEffectEvent((text: string, truncated: boolean) => onText(text, truncated))
  const reportFail = useEffectEvent((message: string) => onFail(message))

  const inlineContent = useMemo<TextBackedContent | null>(() => {
    if (textContent === undefined) return null
    if (mode === "excalidraw") {
      return { text: textContent, truncated: false, sceneText: textContent }
    }
    return { text: textContent, truncated: false }
  }, [mode, textContent])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- reads the Blob as text when no synchronous textContent is provided, dropping stale reads
  useEffect(() => {
    if (textContent !== undefined) {
      reportText(textContent, false)
      return
    }
    let cancelled = false
    setBlobContent(null)
    void blob
      .arrayBuffer()
      .then((buffer) => {
        if (cancelled) return
        const bytes = new Uint8Array(buffer)
        const decoded = decodeText(bytes)
        reportText(decoded.text, decoded.truncated)
        if (mode === "excalidraw") {
          const MAX_EXCALIDRAW_BYTES = 10 * 1024 * 1024
          if (bytes.byteLength <= MAX_EXCALIDRAW_BYTES) {
            setBlobContent({
              ...decoded,
              sceneText: decoded.truncated ? new TextDecoder("utf-8").decode(bytes) : decoded.text,
            })
          } else {
            setBlobContent({ ...decoded, sceneTooLarge: true })
          }
          return
        }
        setBlobContent(decoded)
      })
      .catch((cause: unknown) => {
        if (!cancelled) reportFail(cause instanceof Error ? cause.message : "Could not load this file.")
      })
    return () => {
      cancelled = true
    }
  }, [blob, mode, textContent])

  const content = inlineContent ?? blobContent

  const formattedCode = useMemo(() => {
    if (!content) return ""
    if (kind === "text" && !delimiter && isJsonFile(name, mimeType)) {
      return formatJsonIfValid(content.text)
    }
    return content.text
  }, [content, delimiter, kind, mimeType, name])

  if (!content) return <LoadingBand />

  const showRendered = Boolean((mode || kind === "ipynb") && view === "preview")

  return (
    <>
      {content.truncated && !(showRendered && mode === "excalidraw" && content.sceneText) ? (
        <p className="bg-fill-card px-3 py-1.5 text-caption text-secondary" role="status">
          Preview limited to the first 1 MB of a {blob.size.toLocaleString()} byte file. Save the file to read it in full.
        </p>
      ) : null}
      {showRendered ? (
        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          data-mode={mode ?? "notebook"}
        >
          {kind === "ipynb" ? (
            <NotebookPreview text={content.text} onFail={onFail} />
          ) : mode === "mermaid" ? (
            <ErrorBoundary variant="panel" resetKey={name} label="file preview">
              <Suspense fallback={<LoadingBand />}>
                <MermaidViewer text={content.text} title={name} />
              </Suspense>
            </ErrorBoundary>
          ) : mode === "excalidraw" ? (
            content.sceneTooLarge ? (
              <div className="flex flex-1 items-center justify-center p-6 text-caption text-secondary">
                Excalidraw drawing exceeds the 10 MB inline preview limit ({blob.size.toLocaleString()} bytes). Save the file to open it locally.
              </div>
            ) : (
              <ErrorBoundary variant="panel" resetKey={name} label="file preview">
                <Suspense fallback={<LoadingBand />}>
                  <ExcalidrawViewer text={content.sceneText ?? content.text} title={name} />
                </Suspense>
              </ErrorBoundary>
            )
          ) : mode === "html" ? (
            <HtmlPagePreview html={content.text} title={name} />
          ) : mode === "table" && delimiter ? (
            <TablePreview text={content.text} delimiter={delimiter} name={name} />
          ) : mode === "markdown" ? (
            <div className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto">
              <div className="mx-auto max-w-4xl px-6 py-5">
                <ChatMarkdown text={maskFrontmatter(content.text)} />
              </div>
            </div>
          ) : (
            <HighlightedCodeSurface code={content.text} language="text" wrap={wrap} />
          )}
        </div>
      ) : (
        <HighlightedCodeSurface
          code={formattedCode}
          language={sourceLangFor(name, kind, delimiter)}
          wrap={wrap}
        />
      )}
    </>
  )
}

export interface AttachmentFilePreviewProps {
  readonly name: string
  readonly mimeType?: string
  readonly sizeBytes?: number
  /** Optional for streaming media (`video`, `audio`, `image`) so previews mount immediately via HTTP Range / Cache API. */
  readonly blob?: Blob | null
  /** Optional already-decoded UTF-8 text so text/markdown/code switches render synchronously with zero LoadingBand flash. */
  readonly textContent?: string | undefined
  readonly url: string
  readonly origin?: string
  readonly actionsTarget?: HTMLElement | null | undefined
  readonly wordWrap?: boolean
  readonly onWordWrapChange?: (wrap: boolean) => void
  readonly onRemove?: () => void
  readonly onClose?: () => void
  readonly onText?: (text: string, truncated: boolean) => void
  readonly onPages?: (pages: number) => void
}

/**
 * Ported from t3code:apps/web/src/components/files/AttachmentFilePreview.tsx:
 * renders an attachment's subheader (Pierre icon, breadcrumb, size, view toggle, word wrap, copy, download, close)
 * above the format-specific preview body (Image, Code, JSON, Markdown, Mermaid, CSV/TSV, PDF, Office DOCX/XLSX/PPTX/ODF/RTF/EPUB,
 * Interactive Archive & SQLite, Video, Audio, HTML, Font, Notebook, Plain Text).
 */
export function AttachmentFilePreview({
  name,
  mimeType,
  sizeBytes,
  blob,
  textContent,
  url,
  origin,
  actionsTarget,
  wordWrap: controlledWordWrap,
  onWordWrapChange,
  onRemove,
  onClose,
  onText,
  onPages,
}: AttachmentFilePreviewProps) {
  const embedded = actionsTarget !== undefined
  const effectiveMime = mimeType ?? blob?.type
  const kind = useMemo(() => previewKind(name, effectiveMime), [name, effectiveMime])
  const delimiter = useMemo(() => previewDelimiter(name, effectiveMime), [name, effectiveMime])
  const mode = useMemo(() => renderedMode(kind, delimiter), [kind, delimiter])

  const [rendered, setRendered] = useState(true)
  const [uncontrolledWrap, setUncontrolledWrap] = useState(false)
  const wrap = controlledWordWrap ?? uncontrolledWrap
  const toggleWrap = () => {
    const next = !wrap
    if (onWordWrapChange) onWordWrapChange(next)
    else setUncontrolledWrap(next)
  }
  const [failure, setFailure] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [content, setContent] = useState<string | null>(() => textContent ?? null)
  const [copied, flashCopied] = useFlash(behavior.ackMs)
  const [saving, setSaving] = useState(false)

  const [shown, setShown] = useState({ name, url, blob, textContent })
  if (shown.name !== name || shown.url !== url || shown.blob !== blob || shown.textContent !== textContent) {
    const fileChanged = shown.name !== name || shown.url !== url
    setShown({ name, url, blob, textContent })
    if (fileChanged) setRendered(true)
    setFailure(null)
    setContent(textContent ?? null)
  }

  const handleFail = useCallback((message: string) => {
    setFailure(message)
  }, [])

  const handleText = useCallback(
    (text: string, truncated: boolean) => {
      setContent(text)
      onText?.(text, truncated)
    },
    [onText],
  )

  const handlePages = useCallback(
    (pages: number) => {
      onPages?.(pages)
    },
    [onPages],
  )

  const renderedToggleLabel = () => {
    if (mode === "mermaid") return rendered ? "Show Mermaid source" : "Show rendered diagram"
    if (mode === "excalidraw") return rendered ? "Show Excalidraw source" : "Show Excalidraw canvas"
    if (mode === "markdown") return rendered ? "Show markdown source" : "Show rendered markdown"
    if (mode === "table") return rendered ? "Show source" : "Show table"
    if (kind === "ipynb") return rendered ? "Show notebook source" : "Show rendered notebook"
    return rendered ? "Show HTML source" : "Show rendered page"
  }

  const handleCopy = () => {
    if (content === null) return
    void writeTextToClipboard(content, {
      target: name,
      unavailable: "Copying needs a secure page (https) or a newer browser.",
      failure: `Couldn’t copy ${name}`,
    }).then(
      () => {
        flashCopied(true)
      },
      () => {
        toast.error(`Couldn't copy ${name}`)
      },
    )
  }

  const handleSave = () => {
    setSaving(true)
    const href = blob ? URL.createObjectURL(blob) : url
    if (blob) window.setTimeout(() => URL.revokeObjectURL(href), 30_000)
    const anchor = document.createElement("a")
    anchor.href = href
    anchor.download = name
    document.body.appendChild(anchor)
    try {
      anchor.click()
    } finally {
      document.body.removeChild(anchor)
      setSaving(false)
    }
  }

  const isTextBacked =
    kind === "text" || kind === "markdown" || kind === "mermaid" || kind === "excalidraw" || kind === "html" || kind === "ipynb"
  const hasToggle = Boolean(mode || kind === "ipynb")
  const showingCodeSurface = isTextBacked && (!hasToggle || !rendered)
  const displaySize = sizeBytes ?? blob?.size ?? 0

  const actions = (
    <>
      {(!failure || kind === "ipynb") && hasToggle ? (
        <FileSurfaceAction
          label={renderedToggleLabel()}
          pressed={rendered}
          onPress={() => {
            const next = !rendered
            setRendered(next)
            // Switching a failed notebook preview to its source must clear
            // the failure band so the source actually becomes visible.
            if (!next) setFailure(null)
          }}
        >
          {rendered ? (
            <AppIcon icon={CodeIcon} className="size-3.5" aria-hidden="true" />
          ) : mode === "table" ? (
            <AppIcon icon={Table01Icon} className="size-3.5" aria-hidden="true" />
          ) : (
            <AppIcon icon={ViewIcon} className="size-3.5" aria-hidden="true" />
          )}
        </FileSurfaceAction>
      ) : null}
      {!failure && showingCodeSurface ? (
        <FileSurfaceAction
          label={wrap ? "Disable word wrap" : "Enable word wrap"}
          pressed={wrap}
          onPress={toggleWrap}
        >
          <AppIcon icon={TextWrapIcon} className="size-3.5" aria-hidden="true" />
        </FileSurfaceAction>
      ) : null}
      {!failure && content !== null ? (
        <FileSurfaceAction label={copied ? "Copied" : "Copy contents"} onPress={handleCopy}>
          {copied ? (
            <AppIcon icon={Tick02Icon} className="size-3.5 text-success" aria-hidden="true" />
          ) : (
            <AppIcon icon={Copy01Icon} className="size-3.5" aria-hidden="true" />
          )}
        </FileSurfaceAction>
      ) : null}
      <FileSurfaceAction label={saving ? "Preparing file…" : "Save file"} disabled={saving} onPress={handleSave}>
        <AppIcon icon={Download01Icon} className="size-3.5" aria-hidden="true" />
      </FileSurfaceAction>
      {onRemove ? (
        <FileSurfaceAction label="Remove from draft" onPress={onRemove}>
          <AppIcon icon={Delete02Icon} className="size-3.5" aria-hidden="true" />
        </FileSurfaceAction>
      ) : null}
      {onClose ? (
        <FileSurfaceAction label="Close" onPress={onClose}>
          <AppIcon icon={Cancel01Icon} className="size-3.5" aria-hidden="true" />
        </FileSurfaceAction>
      ) : null}
    </>
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-page">
      {embedded ? (
        actionsTarget ? (
          createPortal(actions, actionsTarget)
        ) : null
      ) : (
        <div className={FILE_SURFACE_SUBHEADER_CLASS} data-surface-subheader="">
          <div className="flex min-w-0 flex-1 items-center gap-1 text-caption">
            <PierreEntryIcon pathValue={name} kind="file" className="me-1 size-4 shrink-0" />
            <span className="shrink-0 px-0.5 text-secondary">{origin ?? "Attachment"}</span>
            <AppIcon icon={ArrowRight01Icon} className="mx-0.5 size-3.5 shrink-0 text-secondary" aria-hidden="true" />
            <span aria-current="page" className="min-w-0 truncate px-0.5 font-medium text-primary">
              {name}
            </span>
            {displaySize > 0 ? (
              <span className="ms-2 shrink-0 text-secondary tabular-nums">
                {formatAttachmentSize(displaySize)}
              </span>
            ) : null}
          </div>
          {actions}
        </div>
      )}

      {failure ? (
        <FileFailureBand
          message={failure}
          onRetry={() => {
            setFailure(null)
            setAttempt((n) => n + 1)
          }}
        />
      ) : kind === "image" ? (
        <ImagePreviewBody
          key={`${url}:${attempt}`}
          url={url}
          name={name}
          mimeType={effectiveMime}
          sizeBytes={displaySize}
          blob={blob}
          onFail={handleFail}
        />
      ) : kind === "pdf" && blob ? (
        <ErrorBoundary variant="panel" resetKey={`${url}:${attempt}`} label="file preview">
          <Suspense fallback={<LoadingBand />}>
            <PdfViewer
              key={`${url}:${attempt}`}
              blob={blob}
              title={name}
              onPages={handlePages}
            />
          </Suspense>
        </ErrorBoundary>
      ) : isOfficeDocumentKind(kind) && blob ? (
        <ErrorBoundary variant="panel" resetKey={`${url}:${attempt}`} label="file preview">
          <Suspense fallback={<LoadingBand />}>
            <OfficeViewer
              key={`${url}:${attempt}`}
              kind={kind}
              blob={blob}
              name={name}
              sizeBytes={displaySize}
            />
          </Suspense>
        </ErrorBoundary>
      ) : (kind === "archive" || kind === "sqlite") && blob ? (
        <ErrorBoundary variant="panel" resetKey={`${url}:${attempt}`} label="file preview">
          <Suspense fallback={<LoadingBand />}>
            <BinaryViewer
              key={`${url}:${attempt}`}
              kind={kind}
              blob={blob}
              name={name}
              sizeBytes={displaySize}
            />
          </Suspense>
        </ErrorBoundary>
      ) : kind === "video" ? (
        <VideoPreview key={`${url}:${attempt}`} url={url} name={name} onFail={handleFail} />
      ) : kind === "audio" ? (
        <AudioPreview key={`${url}:${attempt}`} url={url} name={name} onFail={handleFail} />
      ) : kind === "font" && blob ? (
        <FontPreview key={`${url}:${attempt}`} blob={blob} name={name} onFail={handleFail} />
      ) : isTextBacked && (blob || textContent !== undefined) ? (
        <TextBackedBody
          key={`${url}:${attempt}`}
          name={name}
          mimeType={effectiveMime}
          kind={kind}
          mode={mode}
          delimiter={delimiter}
          blob={blob ?? new Blob([textContent ?? ""], { type: effectiveMime ?? "text/plain" })}
          textContent={textContent}
          view={rendered ? "preview" : "source"}
          wrap={wrap}
          onFail={handleFail}
          onText={handleText}
        />
      ) : (
        <UnsupportedBand name={name} />
      )}
    </div>
  )
}
