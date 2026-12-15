import { AlertCircleIcon, ArrowDown01Icon, ArrowUp01Icon, Cancel01Icon, MinusSignIcon, PlusSignIcon, Search01Icon, SquareLock01Icon } from "@hugeicons/core-free-icons"
import { LoadingBand } from "./LoadingBand"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type MouseEvent,
} from "react"
import type { PDFDocumentLoadingTask, PDFDocumentProxy, TextLayer as PdfTextLayer } from "pdfjs-dist"
import { Button, IconButton } from "~/components/ui/button"
import { Input } from "~/components/ui/controls"
import { lazyModule } from "~/lib/lazy"
import { cn } from "~/lib/utils"
import { reportAndNull } from "~/lib/expected"

const PDF_PAGE_GAP = 16
const PDF_MIN_ZOOM = 0.25
const PDF_MAX_ZOOM = 3
const PDF_ZOOM_STEP = 0.25
const MAX_PDF_PAGES = 2000
const MAX_PDF_BYTES = 50 * 1024 * 1024
const MAX_FIND_TEXT = 4 * 1024 * 1024
const PDF_LOAD_TIMEOUT_MS = 30_000

const loadPdfJs = lazyModule(() =>
  Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]).then(
    ([pdfjs, worker]) => {
      if (!pdfjs.GlobalWorkerOptions.workerSrc) {
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default
      }
      return pdfjs
    },
  ),
)

type PdfJsModule = Awaited<ReturnType<typeof loadPdfJs>>

type PdfLink =
  | { readonly box: readonly [number, number, number, number]; readonly url: string }
  | { readonly box: readonly [number, number, number, number]; readonly page: number }

const PDF_TEXT_LAYER_CSS = `
[data-pdf-text-layer] {
  position: absolute;
  inset: 0;
  overflow: clip;
  line-height: 1;
  text-align: initial;
  letter-spacing: normal;
  word-spacing: normal;
  text-size-adjust: none;
  forced-color-adjust: none;
  transform-origin: 0 0;
  --total-scale-factor: 1;
  --min-font-size: 1;
  --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
  --min-font-size-inv: calc(1 / var(--min-font-size));
}
[data-pdf-text-layer][data-main-rotation="90"] {
  transform: rotate(90deg) translateY(-100%);
}
[data-pdf-text-layer][data-main-rotation="180"] {
  transform: rotate(180deg) translate(-100%, -100%);
}
[data-pdf-text-layer][data-main-rotation="270"] {
  transform: rotate(270deg) translateX(-100%);
}
[data-pdf-text-layer] :is(span, br) {
  color: transparent;
  position: absolute;
  white-space: pre;
  cursor: text;
  transform-origin: 0 0;
  user-select: text;
}
[data-pdf-text-layer] > :not(.markedContent),
[data-pdf-text-layer] .markedContent span:not(.markedContent) {
  --font-height: 0;
  --scale-x: 1;
  --rotate: 0deg;
  font-size: calc(var(--text-scale-factor) * var(--font-height)); /* typography-ignore: PDF.js text layer scales glyphs to PDF viewport */
  transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
}
[data-pdf-text-layer] .markedContent {
  display: contents;
}
[data-pdf-text-layer] ::selection {
  background: color-mix(in srgb, var(--cds-fill-accent) 35%, transparent);
}
[data-pdf-text-layer] .pdf-find-match {
  background: color-mix(in srgb, var(--cds-fill-warning) 45%, transparent);
  border-radius: 2px;
}
`

function pdfPageWidth(viewportWidth: number, pageWidth: number, zoom: number | null) {
  const fitWidth = Math.max(1, viewportWidth - 2 * PDF_PAGE_GAP)
  return {
    scale: zoom ?? fitWidth / pageWidth,
    width: zoom === null ? fitWidth : pageWidth * zoom,
  }
}

function stepPdfZoom(scale: number, direction: 1 | -1): number {
  return direction > 0
    ? Math.min(PDF_MAX_ZOOM, Math.round((scale + PDF_ZOOM_STEP) * 100) / 100)
    : Math.max(PDF_MIN_ZOOM, Math.round((scale - PDF_ZOOM_STEP) * 100) / 100)
}

function pdfPageOffsets(ratios: readonly number[], width: number): number[] {
  const result = [PDF_PAGE_GAP]
  for (const ratio of ratios) {
    result.push(result[result.length - 1]! + width * ratio + PDF_PAGE_GAP)
  }
  return result
}

function currentPdfPage(offsets: readonly number[], pageCount: number, scrollTop: number): number {
  for (let index = 0; index < pageCount; index++) {
    if ((offsets[index + 1] ?? 0) > scrollTop + PDF_PAGE_GAP + 1) return index
  }
  return Math.max(0, pageCount - 1)
}

function visiblePdfPages(
  ratios: readonly number[],
  offsets: readonly number[],
  scrollTop: number,
  viewportHeight: number,
): { readonly index: number; readonly ratio: number }[] {
  return ratios.flatMap((ratio, index) =>
    (offsets[index + 1] ?? 0) >= scrollTop - viewportHeight &&
    (offsets[index] ?? 0) <= scrollTop + viewportHeight * 3
      ? [{ index, ratio }]
      : [],
  )
}

function pdfPageScrollTop(offsets: readonly number[], index: number): number {
  return Math.max(0, (offsets[index] ?? PDF_PAGE_GAP) - PDF_PAGE_GAP)
}

function pdfResizedScrollTop(
  ratios: readonly number[],
  from: { readonly top: number; readonly width: number },
  width: number,
): number {
  if (ratios.length === 0 || from.width <= 0) return 0
  const offsets = pdfPageOffsets(ratios, from.width)
  const page = currentPdfPage(offsets, ratios.length, from.top)
  const offset = from.top - ((offsets[page] ?? PDF_PAGE_GAP) - PDF_PAGE_GAP)
  const nextOffsets = pdfPageOffsets(ratios, width)
  return (
    (nextOffsets[page] ?? PDF_PAGE_GAP) -
    PDF_PAGE_GAP +
    Math.min((offset * width) / from.width, Math.max(0, width * (ratios[page] ?? 1) - 1))
  )
}

function pdfPageText(items: readonly ({ str: string; hasEOL: boolean } | { type: string })[]): string {
  return items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("")
}

function foldPdfFindCharacters(text: string): string {
  return text
    .toLowerCase()
    .replace(/ς/g, "σ")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
}

function pdfFindText(runs: readonly string[]) {
  const chars = runs.flatMap((run, index) =>
    Array.from(foldPdfFindCharacters(run), (char) => ({ char, run: index })),
  )
  let text = ""
  let last = ""
  const owner: number[] = []
  for (let index = 0; index < chars.length; index++) {
    const { char, run } = chars[index]!
    if (/\s/.test(char)) {
      if (!text.endsWith(" ")) {
        text += " "
        last = " "
        owner.push(run)
      }
    } else if (
      char === "-" &&
      chars[index + 1]?.char === "\n" &&
      /\p{L}/u.test(last) &&
      /\p{L}/u.test(chars[index + 2]?.char ?? "")
    ) {
      index++
    } else {
      text += char
      last = char
      for (let unit = 0; unit < char.length; unit++) owner.push(run)
    }
  }
  return { text, owner }
}

function pdfFindIncludes(text: string, query: string): boolean {
  const needle = foldPdfFindCharacters(query).replace(/\s+/g, " ")
  if (!needle.trim()) return false
  return foldPdfFindCharacters(text)
    .replace(/(\p{L})-\n(?=\p{L})/gu, "$1")
    .replace(/\s+/g, " ")
    .includes(needle)
}

function pdfFindMatchRuns(runs: readonly string[], query: string): boolean[] {
  const { text, owner } = pdfFindText(runs)
  const needle = foldPdfFindCharacters(query).replace(/\s+/g, " ")
  const hits = runs.map(() => false)
  if (!needle.trim()) return hits
  for (
    let match = text.indexOf(needle);
    match !== -1;
    match = text.indexOf(needle, match + needle.length)
  ) {
    for (let index = match; index < match + needle.length; index++) {
      const runIndex = owner[index]
      if (runIndex !== undefined) hits[runIndex] = true
    }
  }
  return hits
}

async function pdfLinkPage(pdf: PDFDocumentProxy, dest: unknown): Promise<number | null> {
  const explicit: unknown = typeof dest === "string" ? await pdf.getDestination(dest) : dest
  if (!Array.isArray(explicit)) return null
  const [ref] = explicit as unknown[]
  if (typeof ref === "number" && Number.isInteger(ref)) return ref
  if (typeof ref !== "object" || ref === null) return null
  return pdf.getPageIndex(ref as Parameters<PDFDocumentProxy["getPageIndex"]>[0])
}

function PdfPasswordPrompt({
  incorrect,
  onSubmit,
}: {
  readonly incorrect: boolean
  readonly onSubmit: (password: string) => void
}) {
  const [value, setValue] = useState("")

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (!value) return
    onSubmit(value)
    setValue("")
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center p-6">
      <form
        onSubmit={handleSubmit}
        className="flex w-full max-w-xs flex-col items-center gap-3 rounded-lg bg-fill-card p-5 text-center shadow-card-ring"
      >
        <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
          <AppIcon icon={SquareLock01Icon} className="size-4" aria-hidden="true" />
        </span>
        <div className="space-y-1">
          <p className="text-body font-medium text-primary">Password-protected PDF</p>
          <p className="text-caption text-secondary">
            {incorrect
              ? "That password didn’t work. Try again."
              : "Enter the document password to unlock this preview."}
          </p>
        </div>
        <Input
          type="password"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="Password"
          aria-label="PDF password"
          autoFocus
          autoComplete="off"
        />
        <Button type="submit" size="sm" variant="primary" className="w-full" disabled={!value}>
          Unlock PDF
        </Button>
      </form>
    </div>
  )
}

function PdfPage({
  pdfjs,
  document: pdf,
  index,
  width,
  query,
  onSize,
  onError,
  onPageLink,
  onOpenLink,
}: {
  readonly pdfjs: PdfJsModule
  readonly document: PDFDocumentProxy
  readonly index: number
  readonly width: number
  readonly query: string
  readonly onSize: (index: number, ratio: number) => void
  readonly onError: (error: string) => void
  readonly onPageLink: (index: number) => void
  readonly onOpenLink?: (url: string, event: MouseEvent) => void
}) {
  const [links, setLinks] = useState<readonly PdfLink[]>([])
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textRef = useRef<HTMLDivElement>(null)
  const paintedDocRef = useRef<PDFDocumentProxy | null>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- renders the page and its text layer through pdf.js and cancels the paint on change
  useEffect(() => {
    let cancelled = false
    let paintTask: ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]> | undefined
    let layer: PdfTextLayer | undefined
    let loadedPage: Awaited<ReturnType<PDFDocumentProxy["getPage"]>> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined

    void (async () => {
      if (paintedDocRef.current === pdf) {
        await new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 150)
        })
      }
      if (cancelled) return
      const page = await pdf.getPage(index + 1)
      loadedPage = page
      if (cancelled || !canvasRef.current || !textRef.current) {
        page.cleanup()
        return
      }

      const natural = page.getViewport({ scale: 1 })
      onSize(index, natural.height / natural.width)
      const viewport = page.getViewport({ scale: width / natural.width })
      const pixelRatio = Math.min(
        2,
        window.devicePixelRatio || 1,
        Math.sqrt((8 * 1024 * 1024) / Math.max(1, viewport.width * viewport.height)),
      )

      const buffer = document.createElement("canvas")
      buffer.width = Math.max(1, Math.ceil(viewport.width * pixelRatio))
      buffer.height = Math.max(1, Math.ceil(viewport.height * pixelRatio))

      paintTask = page.render({
        canvas: buffer,
        viewport,
        transform: [pixelRatio, 0, 0, pixelRatio, 0, 0],
        background: "white",
      })

      textRef.current.replaceChildren()
      textRef.current.style.setProperty("--total-scale-factor", String(viewport.scale))
      layer = new pdfjs.TextLayer({
        container: textRef.current,
        viewport,
        textContentSource: page.streamTextContent(),
      })

      const shown = paintTask.promise.then(() => {
        if (cancelled || !canvasRef.current) return
        canvasRef.current.width = buffer.width
        canvasRef.current.height = buffer.height
        canvasRef.current.getContext("2d", { alpha: false })?.drawImage(buffer, 0, 0)
        buffer.width = 0
        paintedDocRef.current = pdf
      })

      const linked = page
        .getAnnotations({ intent: "display" })
        .then(async (annotations) => {
          const found: PdfLink[] = []
          for (const annotation of annotations) {
            if (annotation.subtype !== "Link" || !Array.isArray(annotation.rect)) continue
            const [x1, y1] = viewport.convertToViewportPoint(annotation.rect[0], annotation.rect[1])
            const [x2, y2] = viewport.convertToViewportPoint(annotation.rect[2], annotation.rect[3])
            const box = [
              Math.min(x1, x2) / viewport.width,
              Math.min(y1, y2) / viewport.height,
              Math.abs(x2 - x1) / viewport.width,
              Math.abs(y2 - y1) / viewport.height,
            ] as const
            if (typeof annotation.url === "string" && /^https?:\/\//i.test(annotation.url)) {
              found.push({ box, url: annotation.url })
              continue
            }
            const target = await pdfLinkPage(pdf, annotation.dest).catch(reportAndNull)
            if (target !== null && target >= 0 && target < pdf.numPages) {
              found.push({ box, page: target })
            }
          }
          if (!cancelled) setLinks(found)
        })
        .catch(reportAndNull)

      await Promise.all([shown, layer.render(), linked])
    })().catch((cause: unknown) => {
      if (cancelled) return
      if (cause instanceof Error && cause.name === "RenderingCancelledException") return
      onError(cause instanceof Error ? cause.message : "This PDF page could not render.")
    })

    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
      paintTask?.cancel()
      layer?.cancel()
      void Promise.allSettled([paintTask?.promise]).then(() => loadedPage?.cleanup())
    }
  }, [pdfjs, pdf, index, width, onSize, onError])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- marks find matches on the pdf.js text-layer DOM
  useEffect(() => {
    const node = textRef.current
    if (!node) return
    const mark = () => {
      const elements = Array.from(node.querySelectorAll('span[role="presentation"], br'))
      const hits = pdfFindMatchRuns(
        elements.map((element) => (element.tagName === "BR" ? "\n" : (element.textContent ?? ""))),
        query,
      )
      elements.forEach((element, idx) => element.classList.toggle("pdf-find-match", Boolean(hits[idx])))
    }
    mark()
    const observer = new MutationObserver(mark)
    observer.observe(node, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [query])

  return (
    <>
      <canvas
        ref={canvasRef}
        aria-label={`Page ${index + 1}`}
        className="block size-full"
      />
      <div ref={textRef} data-pdf-text-layer="" />
      {links.length > 0 ? (
        <div className="pointer-events-none absolute inset-0">
          {links.map((link) => {
            const [left, top, boxWidth, boxHeight] = link.box
            const key = `${link.box.join()}:${"url" in link ? link.url : link.page}`
            const style: CSSProperties = {
              left: `${left * 100}%`,
              top: `${top * 100}%`,
              width: `${boxWidth * 100}%`,
              height: `${boxHeight * 100}%`,
            }
            return "url" in link ? (
              <a
                key={key}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={link.url}
                className="pointer-events-auto absolute rounded-xs hover:bg-accent/20"
                style={style}
                onClick={(event) => {
                  if (!onOpenLink) return
                  event.preventDefault()
                  onOpenLink(link.url, event)
                }}
              />
            ) : (
              <a
                key={key}
                href={`#page=${link.page + 1}`}
                aria-label={`Page ${link.page + 1}`}
                className="pointer-events-auto absolute rounded-xs hover:bg-accent/20"
                style={style}
                onClick={(event) => {
                  event.preventDefault()
                  onPageLink(link.page)
                }}
                onAuxClick={(event) => {
                  if (event.button === 1) event.preventDefault()
                }}
              />
            )
          })}
        </div>
      ) : null}
    </>
  )
}

export interface PdfViewerProps {
  readonly blob: Blob
  readonly title: string
  readonly onPages?: (pages: number) => void
  readonly onOpenLink?: (url: string, event: MouseEvent) => void
}

export default function PdfViewer({ blob, title, onPages, onOpenLink }: PdfViewerProps) {
  const reportPages = useEffectEvent((pages: number) => onPages?.(pages))
  const [pdfjs, setPdfjs] = useState<PdfJsModule | null>(null)
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tooLarge, setTooLarge] = useState(false)
  const [loadAnyway, setLoadAnyway] = useState(false)
  const [incorrectPassword, setIncorrectPassword] = useState<boolean | null>(null)
  const submitPasswordRef = useRef<((password: string) => void) | null>(null)
  const [revision, setRevision] = useState(0)

  const [ratios, setRatios] = useState<readonly number[]>([])
  const [zoom, setZoom] = useState<number | null>(null)
  const [pageWidth, setPageWidth] = useState(612)
  const [viewport, setViewport] = useState({ width: 640, height: 800 })
  const [scrolled, setScrolled] = useState<{
    readonly top: number
    readonly width: number
    readonly pdf: PDFDocumentProxy | null
  }>({ top: 0, width: 0, pdf: null })

  const [findOpen, setFindOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [matches, setMatches] = useState<number[]>([])
  const [finding, setFinding] = useState(false)
  const [findError, setFindError] = useState<string | null>(null)
  const [matchIndex, setMatchIndex] = useState(0)

  const scrollRef = useRef<HTMLDivElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const zoomAnchorRef = useRef<{ page: number; offset: number; width: number } | null>(null)

  const ready = pdf !== null && pdfjs !== null && error === null

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- moves DOM focus to the find input when the find bar opens
  useLayoutEffect(() => {
    if (ready && findOpen) findInputRef.current?.focus({ preventScroll: true })
  }, [ready, findOpen])

  const closeFind = useCallback(() => {
    scrollRef.current?.focus({ preventScroll: true })
    setFindOpen(false)
    setQuery("")
    setMatches([])
    setFindError(null)
    setFinding(false)
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- opens the document in pdf.js and destroys it when the blob changes or unmounts
  useEffect(() => {
    if (blob.size > MAX_PDF_BYTES && !loadAnyway) {
      setTooLarge(true)
      setError(
        `This PDF is ${Math.round(blob.size / (1024 * 1024))} MB (preview limit is 50 MB). Save it or load anyway.`,
      )
      setPdf(null)
      return
    }

    let disposed = false
    let task: PDFDocumentLoadingTask | undefined
    let timeout: ReturnType<typeof setTimeout> | undefined

    const startTimeout = () => {
      if (timeout !== undefined) clearTimeout(timeout)
      timeout = setTimeout(() => {
        if (disposed) return
        setError("This PDF took too long to load. Try again.")
        void task?.destroy()
      }, PDF_LOAD_TIMEOUT_MS)
    }

    setError(null)
    setTooLarge(false)
    setIncorrectPassword(null)
    setPdf(null)

    if (!loadAnyway) startTimeout()

    void (async () => {
      const [mod, buffer] = await Promise.all([loadPdfJs(), blob.arrayBuffer()])
      if (disposed) return
      setPdfjs(mod)

      const header = new TextDecoder("latin1").decode(new Uint8Array(buffer, 0, Math.min(1024, buffer.byteLength)))
      if (!header.includes("%PDF-")) {
        throw new Error("PDF unavailable. The file may be damaged or not a PDF.")
      }

      if (loadAnyway) startTimeout()

      task = mod.getDocument({
        data: new Uint8Array(buffer),
        useSystemFonts: true,
        canvasMaxAreaInBytes: 32 * 1024 * 1024,
      })

      task.onPassword = (updatePassword: (password: string) => void, reason: number) => {
        if (disposed) return
        if (timeout !== undefined) clearTimeout(timeout)
        submitPasswordRef.current = (password: string) => {
          submitPasswordRef.current = null
          startTimeout()
          updatePassword(password)
        }
        setIncorrectPassword(reason === mod.PasswordResponses.INCORRECT_PASSWORD)
      }

      const document = await task.promise
      if (disposed) {
        void task.destroy()
        return
      }
      if (document.numPages > MAX_PDF_PAGES) {
        void task.destroy()
        throw new Error("Preview limited to 2,000 pages. Save this PDF to read it in full.")
      }

      const firstPage = await document.getPage(1)
      const firstViewport = firstPage.getViewport({ scale: 1 })
      firstPage.cleanup()
      if (disposed) {
        void task.destroy()
        return
      }

      const ratio = firstViewport.height / firstViewport.width
      setPageWidth(firstViewport.width)
      setRatios(Array.from({ length: document.numPages }, () => ratio))
      setPdf(document)
      reportPages(document.numPages)
    })()
      .catch((cause: unknown) => {
        if (disposed) return
        setError(cause instanceof Error ? cause.message : "Unable to open PDF.")
      })
      .finally(() => {
        if (timeout !== undefined) clearTimeout(timeout)
      })

    return () => {
      disposed = true
      submitPasswordRef.current = null
      if (timeout !== undefined) clearTimeout(timeout)
      void task?.destroy()
    }
  }, [blob, loadAnyway, revision])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- a ResizeObserver keeps the viewport size in step with the scroll container
  useLayoutEffect(() => {
    const node = scrollRef.current
    if (!node) return
    const update = () => setViewport({ width: node.clientWidth, height: node.clientHeight })
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const { scale, width } = pdfPageWidth(viewport.width, pageWidth, zoom)
  const offsets = pdfPageOffsets(ratios, width)
  const resized = pdf !== null && scrolled.pdf === pdf && scrolled.width !== width
  const scrollTop = resized ? pdfResizedScrollTop(ratios, scrolled, width) : scrolled.top
  const current = currentPdfPage(offsets, ratios.length, scrollTop)
  const visible = visiblePdfPages(ratios, offsets, scrollTop, viewport.height)

  const handlePageSize = useCallback((index: number, ratio: number) => {
    setRatios((old) =>
      old[index] === ratio ? old : old.map((value, idx) => (idx === index ? ratio : value)),
    )
  }, [])

  const showPage = useCallback(
    (index: number) => {
      scrollRef.current?.scrollTo({ top: pdfPageScrollTop(offsets, index) })
    },
    [offsets],
  )

  const stepPage = (delta: -1 | 1) => {
    if (!pdf) return
    const next = Math.max(0, Math.min(pdf.numPages - 1, current + delta))
    showPage(next)
  }

  const changeZoom = (value: number | null) => {
    zoomAnchorRef.current = {
      page: current,
      offset: (scrollRef.current?.scrollTop ?? 0) - ((offsets[current] ?? PDF_PAGE_GAP) - PDF_PAGE_GAP),
      width,
    }
    setZoom(value)
  }

  const stepZoom = (direction: -1 | 1) => {
    changeZoom(stepPdfZoom(scale, direction))
  }

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- restores the scroll position in the DOM after a zoom or resize
  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current
    zoomAnchorRef.current = null
    const node = scrollRef.current
    if (!node || !pdf) return
    if (anchor && anchor.width !== width) {
      node.scrollTo({
        top: (offsets[anchor.page] ?? PDF_PAGE_GAP) - PDF_PAGE_GAP + (anchor.offset * width) / anchor.width,
      })
    } else if (resized) {
      node.scrollTo({ top: scrollTop })
    }
  })

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- debounced full-text search through the pdf.js document, cancelled on change
  useEffect(() => {
    if (!pdf || !query.trim()) {
      setFinding(false)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      setFinding(true)
      setFindError(null)
      setMatches([])
      setMatchIndex(0)
      void (async () => {
        const found: number[] = []
        const sizes: number[] = []
        let totalChars = 0
        for (let index = 0; index < pdf.numPages; index++) {
          const page = await pdf.getPage(index + 1)
          const pageSize = page.getViewport({ scale: 1 })
          sizes.push(pageSize.height / pageSize.width)
          const content = await page.getTextContent()
          if (cancelled) return
          const text = pdfPageText(content.items)
          totalChars += text.length
          if (totalChars > MAX_FIND_TEXT) {
            throw new Error("This PDF has too much text to search. Save it to search in another app.")
          }
          if (!pdfFindIncludes(text, query)) continue
          found.push(index)
          if (found.length === 1) {
            setRatios((old) => [...sizes, ...old.slice(sizes.length)])
            setMatches([index])
          }
        }
        if (cancelled) return
        setRatios(sizes)
        setMatches(found)
      })()
        .catch((cause: unknown) => {
          if (!cancelled) {
            setFindError(cause instanceof Error ? cause.message : "Could not search this PDF.")
          }
        })
        .finally(() => {
          if (!cancelled) setFinding(false)
        })
    }, 250)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [pdf, query])

  const firstMatch = matches[0]
  const scrollToPage = useEffectEvent((index: number) => {
    scrollRef.current?.scrollTo({ top: pdfPageScrollTop(offsets, index) })
  })
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- scrolls the DOM to the first find match
  useLayoutEffect(() => {
    if (firstMatch !== undefined) scrollToPage(firstMatch)
  }, [firstMatch])

  const jumpMatch = (delta: -1 | 1) => {
    if (!matches.length) return
    const next = (matchIndex + delta + matches.length) % matches.length
    setMatchIndex(next)
    showPage(matches[next]!)
  }

  const retry = () => {
    closeFind()
    setError(null)
    setTooLarge(false)
    setPdf(null)
    setRevision((n) => n + 1)
  }

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      onKeyDown={(event) => {
        if (!ready || event.defaultPrevented || event.nativeEvent.isComposing) return
        if (findOpen && event.key === "Escape") {
          event.preventDefault()
          event.stopPropagation()
          closeFind()
          return
        }
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
          event.preventDefault()
          event.stopPropagation()
          if (findOpen) {
            findInputRef.current?.focus({ preventScroll: true })
            findInputRef.current?.select()
          } else {
            setFindOpen(true)
          }
        }
      }}
    >
      <style>{PDF_TEXT_LAYER_CSS}</style>

      {ready ? (
        <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-1 border-b border-hairline bg-page px-2 py-1 text-caption text-secondary">
          <span className="me-auto px-1.5 whitespace-nowrap tabular-nums" aria-live="polite">
            {current + 1} / {pdf.numPages} {pdf.numPages === 1 ? "page" : "pages"}
          </span>
          <IconButton
            size="icon-xs"
            variant="ghost-muted"
            label="Previous page"
            disabled={current === 0}
            onClick={() => stepPage(-1)}
          >
            <AppIcon icon={ArrowUp01Icon} className="size-3.5" aria-hidden="true" />
          </IconButton>
          <IconButton
            size="icon-xs"
            variant="ghost-muted"
            label="Next page"
            disabled={current + 1 >= pdf.numPages}
            onClick={() => stepPage(1)}
          >
            <AppIcon icon={ArrowDown01Icon} className="size-3.5" aria-hidden="true" />
          </IconButton>
          <IconButton
            size="icon-xs"
            variant="ghost-muted"
            label="Zoom out"
            disabled={scale <= PDF_MIN_ZOOM}
            onClick={() => stepZoom(-1)}
          >
            <AppIcon icon={MinusSignIcon} className="size-3.5" aria-hidden="true" />
          </IconButton>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="shrink-0 tabular-nums"
            aria-label="Fit width"
            onClick={() => {
              changeZoom(null)
              scrollRef.current?.scrollTo({ left: 0 })
            }}
          >
            {zoom === null ? "Fit width" : `${Math.round(scale * 100)}%`}
          </Button>
          <IconButton
            size="icon-xs"
            variant="ghost-muted"
            label="Zoom in"
            disabled={scale >= PDF_MAX_ZOOM}
            onClick={() => stepZoom(1)}
          >
            <AppIcon icon={PlusSignIcon} className="size-3.5" aria-hidden="true" />
          </IconButton>
          <IconButton
            size="icon-xs"
            variant="ghost-muted"
            label="Find in PDF (Cmd/Ctrl+F)"
            aria-pressed={findOpen ? "true" : "false"}
            onClick={() => {
              if (findOpen) closeFind()
              else setFindOpen(true)
            }}
          >
            <AppIcon icon={Search01Icon} className="size-3.5" aria-hidden="true" />
          </IconButton>
        </div>
      ) : null}

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {ready && findOpen ? (
          <div
            role="search"
            aria-label="Find in PDF"
            className="absolute top-2 right-3 z-20 flex w-[min(20rem,calc(100%-1.5rem))] flex-col gap-1"
          >
            <div className="flex items-center gap-1 rounded-lg bg-surface-panel p-1 shadow-panel">
              <input
                ref={findInputRef}
                type="text"
                role="searchbox"
                aria-label="Find in PDF"
                placeholder="Find in PDF"
                spellCheck={false}
                autoComplete="off"
                className="w-full min-w-0 bg-transparent px-2 text-caption text-primary outline-none placeholder:text-secondary"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value)
                  setMatches([])
                  setFindError(null)
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.nativeEvent.isComposing) return
                  event.preventDefault()
                  event.stopPropagation()
                  jumpMatch(event.shiftKey ? -1 : 1)
                }}
              />
              {query && !findError ? (
                <span role="status" className="shrink-0 px-1 text-caption text-muted tabular-nums">
                  {finding ? "Searching…" : `${matches.length ? matchIndex + 1 : 0}/${matches.length}`}
                </span>
              ) : null}
              {query ? (
                <>
                  <IconButton
                    size="icon-xs"
                    variant="ghost-muted"
                    label="Previous matching page"
                    disabled={!matches.length}
                    onClick={() => jumpMatch(-1)}
                  >
                    <AppIcon icon={ArrowUp01Icon} className="size-3.5" aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    size="icon-xs"
                    variant="ghost-muted"
                    label="Next matching page"
                    disabled={!matches.length}
                    onClick={() => jumpMatch(1)}
                  >
                    <AppIcon icon={ArrowDown01Icon} className="size-3.5" aria-hidden="true" />
                  </IconButton>
                </>
              ) : null}
              <IconButton
                size="icon-xs"
                variant="ghost-muted"
                label="Close find"
                onClick={closeFind}
              >
                <AppIcon icon={Cancel01Icon} className="size-3.5" aria-hidden="true" />
              </IconButton>
            </div>
            {findError ? (
              <p role="status" className="rounded-md bg-surface-panel p-2 text-caption text-danger shadow-panel-sm">
                {findError}
              </p>
            ) : null}
          </div>
        ) : null}

        <div
          ref={scrollRef}
          role="region"
          aria-label={title}
          tabIndex={0}
          className={cn(
            "tk-scroll [scrollbar-gutter:stable_both-edges] relative min-h-0 min-w-0 w-full flex-1 overflow-auto bg-fill-card outline-none",
            !ready && "flex flex-col",
          )}
          onScroll={(event) => {
            setScrolled({ top: event.currentTarget.scrollTop, width, pdf })
          }}
        >
          {error ? (
            <div
              className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
              role="alert"
            >
              <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
                <AppIcon icon={AlertCircleIcon} className="size-4" aria-hidden="true" />
              </span>
              <p className="max-w-md text-body text-secondary wrap-anywhere">{error}</p>
              <div className="flex items-center gap-2">
                {tooLarge && !loadAnyway ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    onClick={() => {
                      setLoadAnyway(true)
                      setError(null)
                      setTooLarge(false)
                    }}
                  >
                    Load anyway
                  </Button>
                ) : (
                  <Button type="button" size="xs" variant="ghost" onClick={retry}>
                    Try again
                  </Button>
                )}
              </div>
            </div>
          ) : incorrectPassword !== null ? (
            <PdfPasswordPrompt
              incorrect={incorrectPassword}
              onSubmit={(password) => {
                setIncorrectPassword(null)
                submitPasswordRef.current?.(password)
              }}
            />
          ) : !ready ? (
            <LoadingBand />
          ) : (
            <div
              className="relative"
              style={{
                height: `max(${offsets.at(-1) ?? 0}px, calc(100% + ${(offsets.at(-2) ?? PDF_PAGE_GAP) - PDF_PAGE_GAP}px))`,
                minWidth: width + 2 * PDF_PAGE_GAP,
              }}
            >
              {visible.map(({ index, ratio }) => (
                <div
                  key={index}
                  className="absolute bg-paper shadow-sm"
                  style={{
                    top: offsets[index],
                    left: Math.max(PDF_PAGE_GAP, (viewport.width - width) / 2),
                    width,
                    height: width * ratio,
                  }}
                >
                  <PdfPage
                    pdfjs={pdfjs}
                    document={pdf}
                    index={index}
                    width={width}
                    query={query}
                    onSize={handlePageSize}
                    onError={setError}
                    onPageLink={showPage}
                    onOpenLink={onOpenLink}
                  />
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
