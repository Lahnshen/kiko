import { AlertCircleIcon, ArrowLeft01Icon, ArrowRight01Icon, BookOpen01Icon, MinusSignIcon, PlusSignIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { formatAttachmentSize } from "@kiko/client/chat/attachmentFormat"
import { ChatMarkdown } from "~/chat/markdown/ChatMarkdown"
import { Button, IconButton } from "~/components/ui/button"
import { Select } from "~/components/ui/controls"
import { cn } from "~/lib/utils"
import * as Predicate from "effect/Predicate"

export type OfficeDocumentKind = "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp" | "rtf" | "epub"

const MAX_OFFICE_BYTES = 50 * 1024 * 1024
const MAX_SPREADSHEET_ROWS = 1000
const MAX_SPREADSHEET_COLS = 100
const MAX_SLIDES = 500
const MAX_DOCX_PAGES = 1000
const EMU_PER_PIXEL = 9525

interface SheetGrid {
  readonly name: string
  readonly rows: readonly (readonly { readonly text: string; readonly formula?: string | null; readonly numeric?: boolean }[])[]
  readonly colCount: number
  readonly totalRows: number
  readonly truncated: boolean
}

type DocBlock =
  | { readonly kind: "heading"; readonly level: number; readonly text: string }
  | { readonly kind: "paragraph"; readonly text: string }
  | { readonly kind: "list"; readonly items: readonly string[] }
  | { readonly kind: "table"; readonly rows: readonly (readonly string[])[] }
  | { readonly kind: "quote"; readonly text: string }

interface SlideCardData {
  readonly title: string
  readonly blocks: readonly DocBlock[]
  readonly notes?: string
}

interface EpubChapter {
  readonly title: string
  readonly blocks: readonly DocBlock[]
}

interface XmlOrderedNode {
  readonly [tag: string]: unknown
  readonly ":@"?: Record<string, string>
}

function columnLabel(index: number): string {
  let label = ""
  let n = index
  do {
    label = String.fromCharCode(65 + (n % 26)) + label
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return label
}

function parseA1(a1: string): { readonly row: number; readonly col: number } | null {
  const match = /^\$?([A-Z]+)\$?(\d+)$/i.exec(a1.trim())
  if (!match) return null
  const letters = match[1]!.toUpperCase()
  const row = Number.parseInt(match[2]!, 10) - 1
  let col = 0
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64)
  }
  col -= 1
  if (row < 0 || col < 0) return null
  return { row, col }
}

function xmlTagName(node: XmlOrderedNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ":@") return key
  }
  return null
}

function xmlChildren(node: XmlOrderedNode, tag: string): XmlOrderedNode[] {
  const val = node[tag]
  return Array.isArray(val) ? (val as XmlOrderedNode[]) : []
}

function xmlAttr(node: XmlOrderedNode, name: string): string | undefined {
  return node[":@"]?.[`@_${name}`]
}

function xmlCollectText(nodes: readonly XmlOrderedNode[]): string {
  let out = ""
  for (const node of nodes) {
    if ("#text" in node) {
      out += String(node["#text"] ?? "")
      continue
    }
    const tag = xmlTagName(node)
    if (!tag) continue
    if (tag === "text:s") {
      const count = Math.min(20, Number.parseInt(xmlAttr(node, "text:c") ?? "1", 10) || 1)
      out += " ".repeat(count)
      continue
    }
    if (tag === "text:tab") {
      out += "\t"
      continue
    }
    if (tag === "text:line-break" || tag === "br") {
      out += "\n"
      continue
    }
    if (tag === "script" || tag === "style" || tag === "office:annotation" || tag === "presentation:notes") {
      continue
    }
    out += xmlCollectText(xmlChildren(node, tag))
  }
  return out
}

function xmlFindFirst(nodes: readonly XmlOrderedNode[], targetTag: string): XmlOrderedNode | null {
  for (const node of nodes) {
    const tag = xmlTagName(node)
    if (!tag || tag === "#text") continue
    if (tag === targetTag) return node
    const nested = xmlFindFirst(xmlChildren(node, tag), targetTag)
    if (nested) return nested
  }
  return null
}

function xmlFindAll(nodes: readonly XmlOrderedNode[], targetTag: string, acc: XmlOrderedNode[] = []): XmlOrderedNode[] {
  for (const node of nodes) {
    const tag = xmlTagName(node)
    if (!tag || tag === "#text") continue
    if (tag === targetTag) {
      acc.push(node)
    } else {
      xmlFindAll(xmlChildren(node, tag), targetTag, acc)
    }
  }
  return acc
}

function extractOdfBlocks(nodes: readonly XmlOrderedNode[]): DocBlock[] {
  const blocks: DocBlock[] = []
  for (const node of nodes) {
    const tag = xmlTagName(node)
    if (!tag || tag === "#text") continue
    const children = xmlChildren(node, tag)

    if (tag === "text:h") {
      const text = xmlCollectText(children).trim()
      if (text) {
        const level = Math.min(6, Math.max(1, Number.parseInt(xmlAttr(node, "text:outline-level") ?? "1", 10) || 1))
        blocks.push({ kind: "heading", level, text })
      }
      continue
    }
    if (tag === "text:p") {
      const text = xmlCollectText(children).trim()
      if (text) blocks.push({ kind: "paragraph", text })
      continue
    }
    if (tag === "text:list") {
      const items = xmlFindAll(children, "text:list-item")
        .map((item) => xmlCollectText(xmlChildren(item, "text:list-item")).trim())
        .filter(Boolean)
      if (items.length > 0) blocks.push({ kind: "list", items })
      continue
    }
    if (tag === "table:table") {
      const rows: string[][] = []
      for (const rowNode of xmlFindAll(children, "table:table-row")) {
        if (rows.length >= 200) break
        const cells: string[] = []
        for (const child of xmlChildren(rowNode, "table:table-row")) {
          const cellTag = xmlTagName(child)
          if (cellTag !== "table:table-cell" && cellTag !== "table:covered-table-cell") continue
          const repeat = Math.min(25, Number.parseInt(xmlAttr(child, "table:number-columns-repeated") ?? "1", 10) || 1)
          const cellText = cellTag === "table:table-cell" ? xmlCollectText(xmlChildren(child, cellTag)).trim() : ""
          for (let i = 0; i < repeat && cells.length < 40; i++) {
            cells.push(cellText)
          }
        }
        while (cells.length > 0 && cells[cells.length - 1] === "") cells.pop()
        if (cells.length > 0) rows.push(cells)
      }
      if (rows.length > 0) blocks.push({ kind: "table", rows })
      continue
    }
    if (tag === "text:section" || tag === "draw:frame" || tag === "draw:text-box") {
      blocks.push(...extractOdfBlocks(children))
    }
  }
  return blocks
}

async function parseOdt(bytes: ArrayBuffer): Promise<readonly DocBlock[]> {
  const [{ default: JSZip }, { XMLParser }] = await Promise.all([
    import("jszip"),
    import("fast-xml-parser"),
  ])
  const zip = await JSZip.loadAsync(bytes)
  const contentFile = zip.file("content.xml")
  if (!contentFile) throw new Error("This OpenDocument text file is missing content.xml.")
  const xml = await contentFile.async("string")
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    trimValues: false,
  })
  const parsed = parser.parse(xml) as XmlOrderedNode[]
  const textBody = xmlFindFirst(parsed, "office:text")
  if (!textBody) throw new Error("This ODT document contains no readable body.")
  const blocks = extractOdfBlocks(xmlChildren(textBody, "office:text"))
  if (blocks.length === 0) return [{ kind: "paragraph", text: "(Empty document)" }]
  return blocks
}

async function parseOds(bytes: ArrayBuffer): Promise<readonly SheetGrid[]> {
  const [{ default: JSZip }, { XMLParser }] = await Promise.all([
    import("jszip"),
    import("fast-xml-parser"),
  ])
  const zip = await JSZip.loadAsync(bytes)
  const contentFile = zip.file("content.xml")
  if (!contentFile) throw new Error("This OpenDocument spreadsheet is missing content.xml.")
  const xml = await contentFile.async("string")
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    trimValues: false,
  })
  const parsed = parser.parse(xml) as XmlOrderedNode[]
  const spreadsheet = xmlFindFirst(parsed, "office:spreadsheet")
  if (!spreadsheet) throw new Error("This ODS file contains no readable sheets.")

  const tables = xmlFindAll(xmlChildren(spreadsheet, "office:spreadsheet"), "table:table")
  const sheets: SheetGrid[] = []

  for (let tableIdx = 0; tableIdx < tables.length; tableIdx++) {
    const tableNode = tables[tableIdx]!
    const name = xmlAttr(tableNode, "table:name") || `Sheet ${tableIdx + 1}`
    const rowNodes = xmlFindAll(xmlChildren(tableNode, "table:table"), "table:table-row")
    const rows: { readonly text: string; readonly formula?: string | null; readonly numeric?: boolean }[][] = []
    let maxCol = 0
    let truncated = false

    for (const rowNode of rowNodes) {
      if (rows.length >= MAX_SPREADSHEET_ROWS) {
        truncated = true
        break
      }
      const rowRepeatRaw = Number.parseInt(xmlAttr(rowNode, "table:number-rows-repeated") ?? "1", 10) || 1
      const rowCells: { readonly text: string; readonly formula?: string | null; readonly numeric?: boolean }[] = []

      for (const child of xmlChildren(rowNode, "table:table-row")) {
        const cellTag = xmlTagName(child)
        if (cellTag !== "table:table-cell" && cellTag !== "table:covered-table-cell") continue
        const colRepeatRaw = Number.parseInt(xmlAttr(child, "table:number-columns-repeated") ?? "1", 10) || 1
        const cellText =
          cellTag === "table:table-cell"
            ? xmlCollectText(xmlChildren(child, cellTag)).trim() || xmlAttr(child, "office:value") || ""
            : ""
        const formula = xmlAttr(child, "table:formula") ?? null
        const valueType = xmlAttr(child, "office:value-type")
        const numeric = valueType === "float" || valueType === "currency" || valueType === "percentage"

        if (!cellText && colRepeatRaw > MAX_SPREADSHEET_COLS) break
        const colRepeat = Math.min(colRepeatRaw, MAX_SPREADSHEET_COLS - rowCells.length)
        for (let c = 0; c < colRepeat; c++) {
          rowCells.push({ text: cellText, formula, numeric })
        }
        if (rowCells.length >= MAX_SPREADSHEET_COLS) {
          if (colRepeatRaw > colRepeat) truncated = true
          break
        }
      }

      while (rowCells.length > 0 && rowCells[rowCells.length - 1]!.text === "") {
        rowCells.pop()
      }

      if (rowCells.length === 0 && rowRepeatRaw > 50) {
        continue
      }
      const rowRepeat = Math.min(rowRepeatRaw, MAX_SPREADSHEET_ROWS - rows.length)
      if (rowRepeatRaw > rowRepeat && rowCells.length > 0) truncated = true
      for (let r = 0; r < rowRepeat; r++) {
        rows.push(rowCells)
      }
      if (rowCells.length > maxCol) maxCol = rowCells.length
    }

    while (rows.length > 0 && rows[rows.length - 1]!.length === 0) {
      rows.pop()
    }

    sheets.push({
      name,
      rows,
      colCount: Math.max(1, maxCol),
      totalRows: rows.length,
      truncated,
    })
  }

  if (sheets.length === 0) throw new Error("This ODS workbook has no sheets.")
  return sheets
}

async function parseOdp(bytes: ArrayBuffer): Promise<readonly SlideCardData[]> {
  const [{ default: JSZip }, { XMLParser }] = await Promise.all([
    import("jszip"),
    import("fast-xml-parser"),
  ])
  const zip = await JSZip.loadAsync(bytes)
  const contentFile = zip.file("content.xml")
  if (!contentFile) throw new Error("This OpenDocument presentation is missing content.xml.")
  const xml = await contentFile.async("string")
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    trimValues: false,
  })
  const parsed = parser.parse(xml) as XmlOrderedNode[]
  const presentation = xmlFindFirst(parsed, "office:presentation")
  if (!presentation) throw new Error("This ODP file contains no slides.")

  const pages = xmlFindAll(xmlChildren(presentation, "office:presentation"), "draw:page")
  if (pages.length === 0) throw new Error("This ODP presentation has no slides.")

  return pages.slice(0, MAX_SLIDES).map((pageNode, index): SlideCardData => {
    const children = xmlChildren(pageNode, "draw:page")
    const blocks = extractOdfBlocks(children)
    const notesNode = xmlFindFirst(children, "presentation:notes")
    const notes = notesNode ? xmlCollectText(xmlChildren(notesNode, "presentation:notes")).trim() : undefined
    const title = xmlAttr(pageNode, "draw:name") || `Slide ${index + 1}`
    return {
      title,
      blocks: blocks.length > 0 ? blocks : [{ kind: "paragraph", text: "(No text on this slide)" }],
      ...(notes ? { notes } : {}),
    }
  })
}

function resolveRelativePath(baseFile: string, href: string): string {
  const cleanHref = decodeURIComponent(href.split("#", 1)[0]!.split("?", 1)[0]!)
  if (cleanHref.startsWith("/")) return cleanHref.slice(1)
  const baseParts = baseFile.split("/").slice(0, -1)
  for (const segment of cleanHref.split("/")) {
    if (!segment || segment === ".") continue
    if (segment === "..") baseParts.pop()
    else baseParts.push(segment)
  }
  return baseParts.join("/")
}

function extractHtmlBlocks(nodes: readonly XmlOrderedNode[]): DocBlock[] {
  const blocks: DocBlock[] = []
  for (const node of nodes) {
    const tag = xmlTagName(node)?.toLowerCase()
    if (!tag || tag === "#text") continue
    const children = xmlChildren(node, xmlTagName(node)!)
    if (tag === "script" || tag === "style" || tag === "head" || tag === "nav") continue

    if (/^h[1-6]$/.test(tag)) {
      const text = xmlCollectText(children).replace(/\s+/g, " ").trim()
      if (text) blocks.push({ kind: "heading", level: Number(tag[1]), text })
      continue
    }
    if (tag === "p") {
      const text = xmlCollectText(children).replace(/\s+/g, " ").trim()
      if (text) blocks.push({ kind: "paragraph", text })
      continue
    }
    if (tag === "blockquote") {
      const text = xmlCollectText(children).replace(/\s+/g, " ").trim()
      if (text) blocks.push({ kind: "quote", text })
      continue
    }
    if (tag === "ul" || tag === "ol") {
      const items = xmlFindAll(children, "li")
        .map((li) => xmlCollectText(xmlChildren(li, "li")).replace(/\s+/g, " ").trim())
        .filter(Boolean)
      if (items.length > 0) blocks.push({ kind: "list", items })
      continue
    }
    if (tag === "table") {
      const rows = xmlFindAll(children, "tr")
        .slice(0, 100)
        .map((tr) =>
          xmlChildren(tr, "tr")
            .filter((c) => {
              const t = xmlTagName(c)?.toLowerCase()
              return t === "td" || t === "th"
            })
            .map((cell) => xmlCollectText(xmlChildren(cell, xmlTagName(cell)!)).replace(/\s+/g, " ").trim()),
        )
        .filter((row) => row.some(Boolean))
      if (rows.length > 0) blocks.push({ kind: "table", rows })
      continue
    }
    blocks.push(...extractHtmlBlocks(children))
  }
  return blocks
}

async function parseEpub(bytes: ArrayBuffer): Promise<{
  readonly bookTitle: string
  readonly author?: string
  readonly chapters: readonly EpubChapter[]
}> {
  const [{ default: JSZip }, { XMLParser }] = await Promise.all([
    import("jszip"),
    import("fast-xml-parser"),
  ])
  const zip = await JSZip.loadAsync(bytes)
  const containerFile = zip.file("META-INF/container.xml")
  if (!containerFile) throw new Error("This EPUB is missing META-INF/container.xml.")

  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    trimValues: false,
  })
  const containerDoc = parser.parse(await containerFile.async("string")) as XmlOrderedNode[]
  const rootfileNode = xmlFindFirst(containerDoc, "rootfile")
  const opfPath = rootfileNode ? xmlAttr(rootfileNode, "full-path") : undefined
  if (!opfPath) throw new Error("This EPUB has no package rootfile.")

  const opfFile = zip.file(opfPath)
  if (!opfFile) throw new Error("This EPUB package manifest could not be found.")
  const opfDoc = parser.parse(await opfFile.async("string")) as XmlOrderedNode[]

  const titleNode = xmlFindFirst(opfDoc, "dc:title")
  const authorNode = xmlFindFirst(opfDoc, "dc:creator")
  const bookTitle = titleNode ? xmlCollectText(xmlChildren(titleNode, "dc:title")).trim() : "EPUB Book"
  const author = authorNode ? xmlCollectText(xmlChildren(authorNode, "dc:creator")).trim() : undefined

  const manifestMap = new Map<string, { readonly href: string; readonly mediaType: string }>()
  for (const item of xmlFindAll(opfDoc, "item")) {
    const id = xmlAttr(item, "id")
    const href = xmlAttr(item, "href")
    const mediaType = xmlAttr(item, "media-type") ?? ""
    if (id && href) manifestMap.set(id, { href, mediaType })
  }

  const spineRefs = xmlFindAll(opfDoc, "itemref")
  const chapters: EpubChapter[] = []

  for (const ref of spineRefs.slice(0, 120)) {
    const idref = xmlAttr(ref, "idref")
    if (!idref) continue
    const item = manifestMap.get(idref)
    if (!item) continue
    const chapterPath = resolveRelativePath(opfPath, item.href)
    const entry = zip.file(chapterPath)
    if (!entry) continue
    const xhtml = await entry.async("string")
    const doc = parser.parse(xhtml) as XmlOrderedNode[]
    const body = xmlFindFirst(doc, "body")
    const blocks = extractHtmlBlocks(body ? xmlChildren(body, "body") : doc)
    if (blocks.length === 0) continue
    const firstHeading = blocks.find((b) => b.kind === "heading")
    const chapterTitle =
      firstHeading && firstHeading.kind === "heading"
        ? firstHeading.text
        : `Chapter ${chapters.length + 1}`
    chapters.push({ title: chapterTitle, blocks })
  }

  if (chapters.length === 0) throw new Error("This EPUB contains no readable chapters.")
  return { bookTitle, ...(author ? { author } : {}), chapters }
}

const RTF_SKIP_DESTINATIONS = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "info",
  "pict",
  "object",
  "header",
  "headerl",
  "headerr",
  "headerf",
  "footer",
  "footerl",
  "footerr",
  "footerf",
  "footnote",
  "listtable",
  "listoverridetable",
  "revtbl",
  "rsidtbl",
  "generator",
  "datastore",
  "themedata",
  "colorschememapping",
  "latentstyles",
  "mmathPr",
  "xmlnstbl",
])

function parseRtf(bytes: ArrayBuffer): readonly DocBlock[] {
  const input = new TextDecoder("latin1").decode(new Uint8Array(bytes))
  if (!input.trimStart().startsWith("{\\rtf")) {
    throw new Error("This file is not a valid RTF document.")
  }

  const stack: { skip: boolean; uc: number }[] = [{ skip: false, uc: 1 }]
  const paragraphs: string[] = []
  let current = ""
  let skipChars = 0

  const flushParagraph = () => {
    const trimmed = current.trim()
    if (trimmed) paragraphs.push(trimmed)
    current = ""
  }

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    const state = stack[stack.length - 1]!

    if (ch === "{") {
      stack.push({ skip: state.skip, uc: state.uc })
      continue
    }
    if (ch === "}") {
      if (stack.length > 1) stack.pop()
      continue
    }
    if (ch === "\r" || ch === "\n") continue

    if (ch === "\\") {
      const next = input[i + 1]
      if (!next) break
      if (next === "\\" || next === "{" || next === "}") {
        if (!state.skip) {
          if (skipChars > 0) skipChars--
          else current += next
        }
        i++
        continue
      }
      if (next === "*") {
        state.skip = true
        i++
        continue
      }
      if (next === "~") {
        if (!state.skip) current += "\u00a0"
        i++
        continue
      }
      if (next === "_") {
        if (!state.skip) current += "-"
        i++
        continue
      }
      if (next === "'") {
        const hex = input.slice(i + 2, i + 4)
        if (/^[0-9a-f]{2}$/i.test(hex)) {
          if (!state.skip) {
            if (skipChars > 0) skipChars--
            else current += String.fromCharCode(Number.parseInt(hex, 16))
          }
          i += 3
          continue
        }
      }
      if (next === "\r" || next === "\n") {
        if (!state.skip) flushParagraph()
        i++
        continue
      }

      const wordMatch = /^([a-zA-Z]+)(-?\d+)? ?/.exec(input.slice(i + 1))
      if (wordMatch) {
        const word = wordMatch[1]!
        const param = wordMatch[2] !== undefined ? Number.parseInt(wordMatch[2], 10) : undefined
        i += wordMatch[0].length

        if (RTF_SKIP_DESTINATIONS.has(word)) {
          state.skip = true
          continue
        }
        if (state.skip) continue

        if (word === "uc" && param !== undefined && param >= 0) {
          state.uc = param
        } else if (word === "u" && param !== undefined) {
          const codePoint = param < 0 ? param + 65536 : param
          current += String.fromCodePoint(codePoint)
          skipChars = state.uc
        } else if (word === "par" || word === "sect" || word === "page") {
          flushParagraph()
        } else if (word === "line") {
          current += "\n"
        } else if (word === "tab") {
          current += "\t"
        } else if (word === "emdash") {
          current += "—"
        } else if (word === "endash") {
          current += "–"
        } else if (word === "lquote") {
          current += "‘"
        } else if (word === "rquote") {
          current += "’"
        } else if (word === "ldblquote") {
          current += "“"
        } else if (word === "rdblquote") {
          current += "”"
        } else if (word === "bullet") {
          current += "• "
        }
        continue
      }
      i++
      continue
    }

    if (!state.skip) {
      if (skipChars > 0) skipChars--
      else current += ch
    }
  }
  flushParagraph()

  if (paragraphs.length === 0) return [{ kind: "paragraph", text: "(Empty RTF document)" }]
  return paragraphs.map((text): DocBlock => ({ kind: "paragraph", text }))
}

function StructuredBlocks({
  blocks,
  serif = false,
}: {
  readonly blocks: readonly DocBlock[]
  readonly serif?: boolean
}) {
  return (
    <div className={cn("space-y-3 text-body leading-relaxed text-primary", serif && "font-serif text-prose")}>
      {blocks.map((block, index) => {
        if (block.kind === "heading") {
          const sizeClass =
            block.level <= 1
              ? "text-title font-header pt-2"
              : block.level === 2
                ? "text-heading font-header pt-1.5"
                : "text-body font-semibold pt-1"
          return (
            <h3 key={index} className={cn("m-0 text-primary", sizeClass)}>
              {block.text}
            </h3>
          )
        }
        if (block.kind === "quote") {
          return (
            <blockquote
              key={index}
              className="m-0 border-s-2 border-strong ps-3.5 text-secondary italic"
            >
              {block.text}
            </blockquote>
          )
        }
        if (block.kind === "list") {
          return (
            <ul key={index} className="m-0 list-disc space-y-1 ps-5">
              {block.items.map((item, itemIdx) => (
                <li key={itemIdx} className="wrap-anywhere">
                  {item}
                </li>
              ))}
            </ul>
          )
        }
        if (block.kind === "table") {
          return (
            <div key={index} className="overflow-x-auto rounded-md border border-hairline">
              <table className="min-w-full border-collapse text-caption">
                <tbody>
                  {block.rows.map((row, rIdx) => (
                    <tr key={rIdx} className={rIdx === 0 ? "bg-fill-card font-medium" : "even:bg-neutral/40"}>
                      {row.map((cell, cIdx) => (
                        <td
                          key={cIdx}
                          className="border-b border-e border-hairline px-2.5 py-1.5 align-top whitespace-pre-wrap break-words last:border-e-0"
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        }
        return (
          <p key={index} className="m-0 whitespace-pre-wrap break-words">
            {block.text}
          </p>
        )
      })}
    </div>
  )
}

function SpreadsheetView({
  sheets,
  name,
  sizeBytes,
}: {
  readonly sheets: readonly SheetGrid[]
  readonly name: string
  readonly sizeBytes?: number
}) {
  const [sheetIndex, setSheetIndex] = useState(0)
  const active = sheets[sheetIndex] ?? sheets[0]
  if (!active) return null

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-10 shrink-0 items-center gap-2 border-b border-hairline bg-page px-3 py-1 text-caption">
        <div className="tk-scroll flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {sheets.map((sheet, idx) => {
            const selected = idx === sheetIndex
            return (
              <button
                key={`${sheet.name}:${idx}`}
                type="button"
                aria-pressed={selected ? "true" : "false"}
                onClick={() => setSheetIndex(idx)}
                className={cn(
                  "shrink-0 cursor-pointer rounded px-2.5 py-1 text-caption font-control transition-colors duration-fast",
                  selected
                    ? "bg-fill-control text-primary font-medium shadow-xs"
                    : "text-secondary hover:bg-fill-ghost-hover hover:text-primary",
                )}
              >
                {sheet.name}
              </button>
            )
          })}
        </div>
        <span className="shrink-0 text-secondary tabular-nums">
          {active.totalRows.toLocaleString()} {active.totalRows === 1 ? "row" : "rows"} · {active.colCount}{" "}
          {active.colCount === 1 ? "col" : "cols"}
          {sizeBytes ? ` · ${formatAttachmentSize(sizeBytes)}` : ""}
        </span>
      </div>

      {active.truncated ? (
        <p className="shrink-0 border-b border-hairline bg-fill-card px-3 py-1.5 text-caption text-secondary" role="status">
          Preview limited to {MAX_SPREADSHEET_ROWS.toLocaleString()} rows × {MAX_SPREADSHEET_COLS} columns. Save the file to inspect it in full.
        </p>
      ) : null}

      <div className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto bg-page">
        {active.rows.length === 0 ? (
          <div className="flex h-full items-center justify-center p-6 text-caption text-secondary">
            This sheet is empty.
          </div>
        ) : (
          <table
            aria-label={`${name}: ${active.name}`}
            className="min-w-full border-separate border-spacing-0 text-caption"
          >
            <thead>
              <tr>
                <th className="sticky top-0 left-0 z-20 w-12 min-w-12 border-r border-b border-line bg-fill-card px-2 py-1.5 text-center font-medium text-muted" />
                {Array.from({ length: active.colCount }, (_, colIdx) => (
                  <th
                    key={colIdx}
                    scope="col"
                    className="sticky top-0 z-10 min-w-24 max-w-72 border-r border-b border-line bg-fill-card px-2.5 py-1.5 text-left font-medium text-secondary whitespace-nowrap"
                  >
                    {columnLabel(colIdx)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {active.rows.map((row, rowIdx) => (
                <tr key={rowIdx} className="even:bg-neutral/30">
                  <td className="sticky left-0 z-10 w-12 border-r border-b border-hairline bg-fill-card px-2 py-1 text-right text-muted tabular-nums">
                    {rowIdx + 1}
                  </td>
                  {Array.from({ length: active.colCount }, (_, colIdx) => {
                    const cell = row[colIdx]
                    return (
                      <td
                        key={colIdx}
                        title={cell?.formula ? `=${cell.formula}` : undefined}
                        className={cn(
                          "max-w-72 border-r border-b border-hairline px-2.5 py-1 align-top whitespace-pre-wrap break-words tabular-nums",
                          cell?.numeric && "text-right",
                        )}
                      >
                        {cell?.text ?? ""}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}

function DocxViewer({
  bytes,
  sizeBytes,
  onError,
}: {
  readonly bytes: ArrayBuffer
  readonly sizeBytes?: number
  readonly onError: (message: string) => void
}) {
  const [mode, setMode] = useState<
    | { readonly kind: "loading" }
    | { readonly kind: "canvas"; readonly pageCount: number; readonly images: readonly string[] }
    | { readonly kind: "markdown"; readonly markdown: string }
  >({ kind: "loading" })
  const [zoom, setZoom] = useState(1)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- loads the docx editor wasm for these bytes and disposes it and its object URLs on change
  useEffect(() => {
    let cancelled = false
    const objectUrls: string[] = []

    void (async () => {
      const data = new Uint8Array(bytes)
      try {
        const [yrsMod, editorMod, layoutMod, renderMod, fontsMod] = await Promise.all([
          import("@betteroffice/docx/yrs"),
          import("@betteroffice/docx/editor"),
          import("@betteroffice/docx/layout"),
          import("@betteroffice/docx/layout/render"),
          import("@betteroffice/fonts"),
        ])

        fontsMod.configureFontCdn({ baseUrl: false })
        const session = await yrsMod.createYrsSession()
        if (cancelled) return

        const opened = session.openDocx(data, true, { mediaTokens: true })
        const doc = opened.document
        const settings = doc.package.settings

        const bundled = {
          resolve: (family: string, bold: boolean, italic: boolean) => {
            const face = fontsMod.resolveMetricCompatFace(family, bold, italic)
            return face ? () => fontsMod.loadBundledFontBytes(face) : undefined
          },
          resolveFamily: (family: string, bold: boolean, italic: boolean) => {
            const face = fontsMod.resolveBundledFamilyFace(family, bold, italic)
            return face ? () => fontsMod.loadBundledFontBytes(face) : undefined
          },
          resolveScriptFallback: (
            script: Parameters<typeof fontsMod.resolveScriptFallbackFace>[0],
            bold: boolean,
            italic: boolean,
          ) => {
            const face = fontsMod.resolveScriptFallbackFace(script, bold, italic)
            return face ? () => fontsMod.loadBundledFontBytes(face) : undefined
          },
          resolveLastResort: (family: string, bold: boolean, italic: boolean) => () =>
            fontsMod.loadBundledFontBytes(fontsMod.resolveLastResortFace(family, bold, italic, "word")),
        }

        const measure = layoutMod.createRustMeasureSource({
          engine: {
            registerFont: (font) => session.registerFont(font),
            registerSubstituteFont: (id, family) => session.registerSubstituteFont(id, family),
            clearFonts: () => session.clearFonts(),
          },
          bundled,
        })
        measure.setCompat(settings?.compatibilityFlags)

        const request = editorMod.buildResidentRegionLayoutRequest(doc, 0, {
          themeColors: Object.fromEntries(
            Object.entries(doc.package.theme?.colorScheme ?? {}).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          ),
          defaultTabStopTwips: settings?.defaultTabStop ?? null,
          numericIds: {},
          mediaTokens: true,
        })

        const rawReqs = JSON.parse(session.layoutFontRequirementsJson(JSON.stringify(request))) as Array<{
          key: string
          family: string
          bold: boolean
          italic: boolean
          scripts?: string[]
        }>
        const allowedScripts = new Set(["cjk-sc", "cjk-tc", "cjk-jp", "cjk-kr", "arabic", "hebrew"])
        const requirements = rawReqs.map(({ scripts, ...rest }) => ({
          ...rest,
          ...(scripts
            ? {
                scripts: scripts.filter(
                  (s): s is "cjk-sc" | "cjk-tc" | "cjk-jp" | "cjk-kr" | "arabic" | "hebrew" =>
                    allowedScripts.has(s),
                ),
              }
            : {}),
        }))

        await measure.prepareFontRequirements(requirements)
        if (cancelled) return

        const measurement = measure.measurementConfigForRequirements(requirements)
        if (!measurement) throw new Error("Word fonts could not be prepared.")

        const inputJson = JSON.stringify({ ...request, measurement })
        let layoutReply = session.layoutDocumentWithRegionsPrefixRetainedJson(inputJson, 8)
        const parsedReply = JSON.parse(layoutReply) as { provisional?: boolean }

        if (parsedReply.provisional) {
          const begun = session.beginRegionLayout(inputJson)
          let fullJson = begun.layoutJson
          while (fullJson === undefined) {
            if (cancelled) return
            const step = session.resumeRegionLayout(256)
            fullJson = step.layoutJson
          }
          layoutReply = fullJson
        }

        const layout = editorMod.workerLayoutComputation(layoutReply).layout
        const totalPages = Math.min(MAX_DOCX_PAGES, layout.pages?.length ?? 1)
        session.setDisplayWindow(0, Math.min(totalPages, 25))

        const kernelInputs = editorMod.getLayoutKernelInputs(layout)
        const extras = renderMod.encodeDisplayListFrameExtras({
          measured: [],
          options: {},
          layout,
          fontChains: measurement.fontChains,
          ...(kernelInputs?.headersFooters ? { headersFooters: kernelInputs.headersFooters } : {}),
          resolvedCommentIds: [],
        })

        let retained = renderMod.applyFrameDelta(
          null,
          renderMod.decodeFrameDelta(session.buildDisplayListFrame(extras, 0)),
        )

        const pagesToRender = Math.min(retained.displayList.pages.length, 60)
        if (pagesToRender === 0) throw new Error("This Word document has no pages.")

        const glyphCache = new renderMod.GlyphCache({
          provider: (font, glyph) => {
            if (glyph === 0) throw new Error("Missing glyph")
            return session.outlineGlyphJson(font, glyph)
          },
        })

        const decodedImages = new Map<string, Promise<CanvasImageSource | null>>()
        const bitmapsToClose: ImageBitmap[] = []
        const resolveImage = (src: string): Promise<CanvasImageSource | null> | null => {
          if (!/^media:(?:0|[1-9]\d*)$/.test(src)) return null
          const cached = decodedImages.get(src)
          if (cached) return cached
          const found = session.mediaSource(src)
          if (!found) return null
          const blob = new Blob([new Uint8Array(found.bytes)], { type: found.mimeType })
          const promise = createImageBitmap(blob).then(
            (bitmap): CanvasImageSource => {
              bitmapsToClose.push(bitmap)
              return bitmap
            },
            () => null,
          )
          decodedImages.set(src, promise)
          return promise
        }

        const dpr = Math.min(2, window.devicePixelRatio || 1)
        const renderedUrls: string[] = []

        for (let i = 0; i < pagesToRender; i++) {
          if (cancelled) return
          let page = retained.displayList.pages[i]
          if (page?.unbuilt) {
            retained = renderMod.applyFrameDelta(
              retained,
              renderMod.decodeFrameDelta(session.buildDisplayPagesFrame([i], retained.frameEpoch)),
            )
            page = retained.displayList.pages[i]
          }
          if (!page) continue

          const canvas = document.createElement("canvas")
          canvas.width = Math.max(1, Math.ceil(page.width * dpr))
          canvas.height = Math.max(1, Math.ceil(page.height * dpr))
          await renderMod.rasterizeDisplayPageToBackBuffer(
            canvas,
            page,
            { glyphCache, resolveImage },
            dpr,
            1,
          )
          const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
          if (cancelled) return
          if (blob) {
            const url = URL.createObjectURL(blob)
            objectUrls.push(url)
            renderedUrls.push(url)
          }
          canvas.width = 0
        }

        for (const bitmap of bitmapsToClose) bitmap.close()
        if (renderedUrls.length === 0) throw new Error("Could not rasterize DOCX pages.")
        setMode({ kind: "canvas", pageCount: retained.displayList.pages.length, images: renderedUrls })
      } catch {
        // Fallback to headless structured Markdown export from @betteroffice/docx
        try {
          const docxMod = await import("@betteroffice/docx")
          const exported = await docxMod.exportDocxMarkdown(data, { revisionView: "accepted" })
          if (cancelled) return
          const cleaned = exported.markdown.replace(/<!--\s*docx-export:\d+\s*-->\s*/g, "").trim()
          setMode({ kind: "markdown", markdown: cleaned || "(Empty document)" })
        } catch (fallbackCause: unknown) {
          if (!cancelled) {
            onError(
              fallbackCause instanceof Error
                ? fallbackCause.message
                : "Could not render this Word document.",
            )
          }
        }
      }
    })()

    return () => {
      cancelled = true
      for (const url of objectUrls) URL.revokeObjectURL(url)
    }
  }, [bytes, onError])

  if (mode.kind === "loading") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-caption text-secondary" role="status">
        Rendering Word document…
      </div>
    )
  }

  if (mode.kind === "markdown") {
    return (
      <div className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto bg-page">
        <div className="mx-auto max-w-3xl px-6 py-6">
          <ChatMarkdown text={mode.markdown} />
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-hairline bg-page px-3 py-1 text-caption text-secondary">
        <span className="tabular-nums">
          {mode.pageCount} {mode.pageCount === 1 ? "page" : "pages"}
          {mode.images.length < mode.pageCount ? ` (showing first ${mode.images.length})` : ""}
          {sizeBytes ? ` · ${formatAttachmentSize(sizeBytes)}` : ""}
        </span>
        <div className="flex items-center gap-1">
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
            disabled={zoom >= 2}
            onClick={() => setZoom((z) => Math.min(2, Math.round((z + 0.25) * 100) / 100))}
          >
            <AppIcon icon={PlusSignIcon} className="size-3.5" aria-hidden="true" />
          </IconButton>
        </div>
      </div>
      <div
        className={cn(
          "tk-scroll [scrollbar-gutter:stable_both-edges] flex min-h-0 flex-1 flex-col gap-4 overflow-auto bg-fill-card p-5",
          zoom > 1 ? "items-start" : "items-center",
        )}
      >
        {mode.images.map((src, idx) => (
          <img
            key={src}
            src={src}
            alt={`Page ${idx + 1}`}
            style={{ width: `${Math.round(760 * zoom)}px` }}
            className={cn(
              "block h-auto flex-none bg-paper shadow-sm",
              // Once zoomed past 100% the page must be allowed to exceed the
              // container (and scroll) instead of being clamped to it.
              zoom > 1 ? "mx-auto max-w-none" : "max-w-full",
            )}
          />
        ))}
      </div>
    </div>
  )
}

function XlsxViewer({
  bytes,
  name,
  sizeBytes,
  onError,
}: {
  readonly bytes: ArrayBuffer
  readonly name: string
  readonly sizeBytes?: number
  readonly onError: (message: string) => void
}) {
  const [sheets, setSheets] = useState<readonly SheetGrid[] | null>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- opens the workbook in the xlsx wasm module and disposes it on change
  useEffect(() => {
    let cancelled = false
    let disposeWorkbook: (() => void) | undefined

    void (async () => {
      const xlsx = await import("@betteroffice/xlsx")
      await xlsx.initWasm()
      if (cancelled) return
      const workbook = xlsx.openWorkbook(new Uint8Array(bytes))
      disposeWorkbook = () => workbook.dispose()

      const info = workbook.sheetInfo()
      const parsedSheets: SheetGrid[] = []

      for (let idx = 0; idx < info.sheetNames.length; idx++) {
        const sheetName = info.sheetNames[idx] ?? `Sheet ${idx + 1}`
        const exported = workbook.exportStructured({
          scope: [{ sheet: idx, range: "A1:XFD1048576" }],
          maxCells: 50_000,
          includeDefinedNames: false,
        })

        const cells = exported.ok ? (exported.content.sheets[0]?.cells ?? []) : []
        let maxRow = -1
        let maxCol = -1
        let truncated = exported.ok ? Boolean(exported.content.truncated || exported.content.sheets[0]?.truncated) : false

        const cellMap = new Map<
          string,
          { readonly text: string; readonly formula?: string | null; readonly numeric?: boolean }
        >()

        for (const cell of cells) {
          if (cell.anchor.kind !== "cell") continue
          const pos = parseA1(cell.anchor.a1)
          if (!pos) continue
          if (pos.row >= MAX_SPREADSHEET_ROWS || pos.col >= MAX_SPREADSHEET_COLS) {
            truncated = true
            continue
          }
          if (!cell.displayText && !cell.formula) continue
          if (pos.row > maxRow) maxRow = pos.row
          if (pos.col > maxCol) maxCol = pos.col
          const numeric = Predicate.hasProperty(cell.value, "kind") && cell.value.kind === "number"
          cellMap.set(`${pos.row}:${pos.col}`, {
            text: cell.displayText,
            formula: cell.formula,
            numeric,
          })
        }

        const rowCount = maxRow + 1
        const colCount = Math.max(1, maxCol + 1)
        const rows = Array.from({ length: rowCount }, (_, r) =>
          Array.from({ length: colCount }, (_, c) => cellMap.get(`${r}:${c}`) ?? { text: "" }),
        )

        parsedSheets.push({
          name: sheetName,
          rows,
          colCount,
          totalRows: rowCount,
          truncated,
        })
      }

      workbook.dispose()
      disposeWorkbook = undefined

      if (cancelled) return
      if (parsedSheets.length === 0) throw new Error("This Excel workbook has no readable sheets.")
      setSheets(parsedSheets)
    })().catch((cause: unknown) => {
      if (!cancelled) {
        onError(cause instanceof Error ? cause.message : "Could not read this Excel workbook.")
      }
    })

    return () => {
      cancelled = true
      disposeWorkbook?.()
    }
  }, [bytes, onError])

  if (!sheets) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-caption text-secondary" role="status">
        Loading spreadsheet…
      </div>
    )
  }

  return <SpreadsheetView sheets={sheets} name={name} sizeBytes={sizeBytes} />
}

interface PptxSlideMeta {
  readonly index: number
  readonly width: number
  readonly height: number
  readonly notes?: string
}

function PptxViewer({
  bytes,
  sizeBytes,
  onError,
}: {
  readonly bytes: ArrayBuffer
  readonly sizeBytes?: number
  readonly onError: (message: string) => void
}) {
  const [slides, setSlides] = useState<readonly PptxSlideMeta[] | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [canvasWidth, setCanvasWidth] = useState(720)
  const hostRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const handleRef = useRef<Awaited<ReturnType<typeof import("@betteroffice/pptx")["openPresentation"]>> | null>(null)
  const pptxModRef = useRef<typeof import("@betteroffice/pptx") | null>(null)
  const imageCacheRef = useRef<Map<string, CanvasImageSource | null>>(new Map())

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- a ResizeObserver keeps the slide canvas width in step with its host
  useLayoutEffect(() => {
    const node = hostRef.current
    if (!node) return
    const update = () => setCanvasWidth(Math.max(240, node.clientWidth - 40))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- opens the presentation in the pptx wasm module and closes it on change
  useEffect(() => {
    let cancelled = false
    let localHandle: Awaited<ReturnType<typeof import("@betteroffice/pptx")["openPresentation"]>> | null = null

    void (async () => {
      const [pptx, fonts] = await Promise.all([
        import("@betteroffice/pptx"),
        import("@betteroffice/fonts"),
      ])
      fonts.configureFontCdn({ baseUrl: false })
      await pptx.initWasm()
      if (cancelled) return

      const handle = pptx.openPresentation(new Uint8Array(bytes))
      localHandle = handle
      handleRef.current = handle
      pptxModRef.current = pptx
      imageCacheRef.current = new Map()

      // Register a default PowerPoint fallback face so text metrics measure reliably.
      try {
        const fallbackFace = fonts.resolveLastResortFace("Calibri", false, false, "powerpoint")
        const faceBytes = await fonts.loadBundledFontBytes(fallbackFace)
        if (!cancelled) {
          handle.registerFallbackFont({
            family: fallbackFace.family,
            bytes: new Uint8Array(faceBytes),
            bold: false,
            italic: false,
          })
        }
      } catch (error) {
        reportError(error)
      }

      const snapshot = handle.snapshot()
      if (cancelled) return
      if (snapshot.slides.length === 0 || snapshot.slides.length > MAX_SLIDES) {
        throw new Error("Preview limited to presentations with 1 to 500 slides.")
      }

      const width = Math.max(1, snapshot.widthEmu / EMU_PER_PIXEL)
      const height = Math.max(1, snapshot.heightEmu / EMU_PER_PIXEL)
      setSlides(
        snapshot.slides.map((slide, index) => ({
          index,
          width,
          height,
          notes: slide.notes?.trim() || undefined,
        })),
      )
      setActiveIndex(0)
    })().catch((cause: unknown) => {
      if (!cancelled) {
        onError(cause instanceof Error ? cause.message : "Could not open this PowerPoint presentation.")
      }
    })

    return () => {
      cancelled = true
      handleRef.current = null
      imageCacheRef.current.clear()
      localHandle?.dispose()
    }
  }, [bytes, onError])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- paints the active slide onto the canvas through the pptx module
  useEffect(() => {
    const handle = handleRef.current
    const pptx = pptxModRef.current
    const canvas = canvasRef.current
    const slide = slides?.[activeIndex]
    if (!handle || !pptx || !canvas || !slide) return

    let cancelled = false

    void (async () => {
      const displayList = handle.layoutSlide(activeIndex)
      if (cancelled) return
      const scale = Math.min(2, canvasWidth / Math.max(1, displayList.width))
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      pptx.sizeCanvasForSlide(canvas, displayList, dpr, scale)
      const ctx = canvas.getContext("2d")
      if (!ctx) return
      ctx.clearRect(0, 0, canvas.width, canvas.height)

      await pptx.paintSlide(ctx, displayList, dpr, scale, {
        resolveImage: async (assetId: string) => {
          if (imageCacheRef.current.has(assetId)) {
            return imageCacheRef.current.get(assetId) ?? null
          }
          try {
            const media = handle.mediaBytes(assetId)
            const blob = pptx.presentationImageBlob(media)
            const bitmap = await createImageBitmap(blob)
            imageCacheRef.current.set(assetId, bitmap)
            return bitmap
          } catch {
            imageCacheRef.current.set(assetId, null)
            return null
          }
        },
      })
    })().catch((cause: unknown) => {
      if (!cancelled) {
        onError(cause instanceof Error ? cause.message : "Could not render this slide.")
      }
    })

    return () => {
      cancelled = true
    }
  }, [slides, activeIndex, canvasWidth, onError])

  const currentSlide = slides?.[activeIndex]

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {slides ? (
        <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-hairline bg-page px-3 py-1 text-caption text-secondary">
          <div className="flex items-center gap-1">
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label="Previous slide"
              disabled={activeIndex === 0}
              onClick={() => setActiveIndex((i) => Math.max(0, i - 1))}
            >
              <AppIcon icon={ArrowLeft01Icon} className="size-3.5" aria-hidden="true" />
            </IconButton>
            <span className="px-1.5 tabular-nums" aria-live="polite">
              Slide {activeIndex + 1} of {slides.length}
            </span>
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label="Next slide"
              disabled={activeIndex + 1 >= slides.length}
              onClick={() => setActiveIndex((i) => Math.min(slides.length - 1, i + 1))}
            >
              <AppIcon icon={ArrowRight01Icon} className="size-3.5" aria-hidden="true" />
            </IconButton>
          </div>
          {sizeBytes ? <span className="tabular-nums">{formatAttachmentSize(sizeBytes)}</span> : null}
        </div>
      ) : null}

      <div
        ref={hostRef}
        className="tk-scroll [scrollbar-gutter:stable_both-edges] flex min-h-0 flex-1 flex-col items-center gap-4 overflow-auto bg-fill-card p-5"
      >
        {!slides ? (
          <div className="flex min-h-0 flex-1 items-center justify-center text-caption text-secondary" role="status">
            Loading presentation…
          </div>
        ) : (
          <>
            <canvas
              ref={canvasRef}
              aria-label={`Slide ${activeIndex + 1}`}
              className="block max-w-full flex-none rounded-md bg-paper shadow-md"
            />
            {currentSlide?.notes ? (
              <div className="w-full max-w-2xl rounded-lg bg-surface-panel p-4 shadow-card-ring">
                <p className="mb-1 text-caption font-medium text-muted">Speaker notes</p>
                <p className="m-0 whitespace-pre-wrap break-words text-caption leading-relaxed text-secondary">
                  {currentSlide.notes}
                </p>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}

function ExtractedDocumentViewer({
  kind,
  bytes,
  name,
  sizeBytes,
  onError,
}: {
  readonly kind: Extract<OfficeDocumentKind, "odt" | "ods" | "odp" | "rtf" | "epub">
  readonly bytes: ArrayBuffer
  readonly name: string
  readonly sizeBytes?: number
  readonly onError: (message: string) => void
}) {
  const [state, setState] = useState<
    | { readonly kind: "loading" }
    | { readonly kind: "blocks"; readonly blocks: readonly DocBlock[]; readonly label: string }
    | { readonly kind: "sheets"; readonly sheets: readonly SheetGrid[] }
    | { readonly kind: "slides"; readonly slides: readonly SlideCardData[] }
    | { readonly kind: "epub"; readonly bookTitle: string; readonly author?: string; readonly chapters: readonly EpubChapter[] }
  >({ kind: "loading" })
  const [index, setIndex] = useState(0)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- parses the OpenDocument bytes off the render path, dropping stale results
  useEffect(() => {
    let cancelled = false
    setState({ kind: "loading" })
    setIndex(0)

    void (async () => {
      if (kind === "odt") {
        const blocks = await parseOdt(bytes)
        if (!cancelled) setState({ kind: "blocks", blocks, label: "OpenDocument Text" })
      } else if (kind === "ods") {
        const sheets = await parseOds(bytes)
        if (!cancelled) setState({ kind: "sheets", sheets })
      } else if (kind === "odp") {
        const slides = await parseOdp(bytes)
        if (!cancelled) setState({ kind: "slides", slides })
      } else if (kind === "epub") {
        const epub = await parseEpub(bytes)
        if (!cancelled) setState({ kind: "epub", ...epub })
      } else {
        const blocks = parseRtf(bytes)
        if (!cancelled) setState({ kind: "blocks", blocks, label: "Rich Text Document" })
      }
    })().catch((cause: unknown) => {
      if (!cancelled) {
        onError(cause instanceof Error ? cause.message : "Could not preview this document.")
      }
    })

    return () => {
      cancelled = true
    }
  }, [kind, bytes, onError])

  if (state.kind === "loading") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-caption text-secondary" role="status">
        Loading document…
      </div>
    )
  }

  if (state.kind === "sheets") {
    return <SpreadsheetView sheets={state.sheets} name={name} sizeBytes={sizeBytes} />
  }

  if (state.kind === "slides") {
    const slide = state.slides[index] ?? state.slides[0]
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex min-h-10 shrink-0 items-center justify-between gap-2 border-b border-hairline bg-page px-3 py-1 text-caption text-secondary">
          <div className="flex items-center gap-1">
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label="Previous slide"
              disabled={index === 0}
              onClick={() => setIndex((i) => Math.max(0, i - 1))}
            >
              <AppIcon icon={ArrowLeft01Icon} className="size-3.5" aria-hidden="true" />
            </IconButton>
            <span className="px-1.5 tabular-nums" aria-live="polite">
              Slide {index + 1} of {state.slides.length}
            </span>
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label="Next slide"
              disabled={index + 1 >= state.slides.length}
              onClick={() => setIndex((i) => Math.min(state.slides.length - 1, i + 1))}
            >
              <AppIcon icon={ArrowRight01Icon} className="size-3.5" aria-hidden="true" />
            </IconButton>
          </div>
          {slide?.title ? <span className="truncate text-muted">{slide.title}</span> : null}
        </div>
        <div className="tk-scroll [scrollbar-gutter:stable_both-edges] flex min-h-0 flex-1 flex-col items-center gap-4 overflow-auto bg-fill-card p-6">
          {slide ? (
            <>
              <article className="w-full max-w-3xl rounded-xl bg-surface-panel p-8 shadow-md">
                <StructuredBlocks blocks={slide.blocks} />
              </article>
              {slide.notes ? (
                <div className="w-full max-w-3xl rounded-lg bg-surface-panel p-4 shadow-card-ring">
                  <p className="mb-1 text-caption font-medium text-muted">Speaker notes</p>
                  <p className="m-0 whitespace-pre-wrap break-words text-caption text-secondary">
                    {slide.notes}
                  </p>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    )
  }

  if (state.kind === "epub") {
    const chapter = state.chapters[index] ?? state.chapters[0]
    const chapterOptions = state.chapters.map((ch, idx) => ({
      value: String(idx),
      label: `${idx + 1}. ${ch.title}`,
    }))
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-page px-3 py-1 text-caption text-secondary">
          <AppIcon icon={BookOpen01Icon} className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
          <span className="max-w-44 truncate font-medium text-primary">{state.bookTitle}</span>
          {state.author ? <span className="hidden truncate text-muted sm:inline">· {state.author}</span> : null}
          <div className="ms-auto flex items-center gap-1">
            <div className="w-44">
              <Select
                label="Chapter"
                value={String(index)}
                options={chapterOptions}
                onValueChange={(val) => setIndex(Number.parseInt(val, 10) || 0)}
                triggerClassName="h-control-xs text-caption"
              />
            </div>
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label="Previous chapter"
              disabled={index === 0}
              onClick={() => setIndex((i) => Math.max(0, i - 1))}
            >
              <AppIcon icon={ArrowLeft01Icon} className="size-3.5" aria-hidden="true" />
            </IconButton>
            <span className="px-1 tabular-nums">
              {index + 1}/{state.chapters.length}
            </span>
            <IconButton
              size="icon-xs"
              variant="ghost-muted"
              label="Next chapter"
              disabled={index + 1 >= state.chapters.length}
              onClick={() => setIndex((i) => Math.min(state.chapters.length - 1, i + 1))}
            >
              <AppIcon icon={ArrowRight01Icon} className="size-3.5" aria-hidden="true" />
            </IconButton>
          </div>
        </div>
        <div className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto bg-page">
          <article className="mx-auto max-w-2xl px-6 py-7">
            {chapter ? <StructuredBlocks blocks={chapter.blocks} serif /> : null}
          </article>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-10 shrink-0 items-center justify-between border-b border-hairline bg-page px-3 py-1 text-caption text-secondary">
        <span>{state.label}</span>
        {sizeBytes ? <span className="tabular-nums">{formatAttachmentSize(sizeBytes)}</span> : null}
      </div>
      <div className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto bg-page">
        <article className="mx-auto max-w-3xl px-6 py-6">
          <StructuredBlocks blocks={state.blocks} />
        </article>
      </div>
    </div>
  )
}

export interface OfficeViewerProps {
  readonly kind: OfficeDocumentKind
  readonly blob: Blob
  readonly name: string
  readonly sizeBytes?: number
  readonly onFail?: (message: string) => void
}

export default function OfficeViewer({ kind, blob, name, sizeBytes }: OfficeViewerProps) {
  const [bytes, setBytes] = useState<ArrayBuffer | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [allowLarge, setAllowLarge] = useState(false)
  const [attempt, setAttempt] = useState(0)

  const tooLarge = blob.size > MAX_OFFICE_BYTES && !allowLarge

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- reads the Blob into bytes, dropping a stale read when the file changes
  useEffect(() => {
    if (tooLarge) {
      setBytes(null)
      return
    }
    let cancelled = false
    setBytes(null)
    setError(null)
    void blob
      .arrayBuffer()
      .then((buffer) => {
        if (!cancelled) setBytes(buffer)
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "Could not read this file.")
        }
      })
    return () => {
      cancelled = true
    }
  }, [blob, tooLarge, attempt])

  const handleError = useCallback((message: string) => {
    setError(message)
  }, [])

  const effectiveSize = useMemo(() => sizeBytes ?? blob.size, [sizeBytes, blob.size])

  let body: ReactNode
  if (tooLarge) {
    body = (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center" role="status">
        <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
          <AppIcon icon={AlertCircleIcon} className="size-4" aria-hidden="true" />
        </span>
        <p className="max-w-md text-body text-secondary">
          This document is {formatAttachmentSize(effectiveSize)} (preview limit is 50 MB). Save it or load anyway.
        </p>
        <Button type="button" size="xs" variant="secondary" onClick={() => setAllowLarge(true)}>
          Load anyway
        </Button>
      </div>
    )
  } else if (error) {
    body = (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center" role="alert">
        <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
          <AppIcon icon={AlertCircleIcon} className="size-4" aria-hidden="true" />
        </span>
        <p className="max-w-md text-body text-secondary wrap-anywhere">{error}</p>
        <p className="text-caption text-muted">Save it to open in another app.</p>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => {
            setError(null)
            setAttempt((n) => n + 1)
          }}
        >
          Try again
        </Button>
      </div>
    )
  } else if (!bytes) {
    body = (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-caption text-secondary" role="status">
        Loading document…
      </div>
    )
  } else if (kind === "docx") {
    body = <DocxViewer bytes={bytes} sizeBytes={effectiveSize} onError={handleError} />
  } else if (kind === "xlsx") {
    body = <XlsxViewer bytes={bytes} name={name} sizeBytes={effectiveSize} onError={handleError} />
  } else if (kind === "pptx") {
    body = <PptxViewer bytes={bytes} sizeBytes={effectiveSize} onError={handleError} />
  } else {
    body = (
      <ExtractedDocumentViewer
        kind={kind}
        bytes={bytes}
        name={name}
        sizeBytes={effectiveSize}
        onError={handleError}
      />
    )
  }

  return <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{body}</div>
}
