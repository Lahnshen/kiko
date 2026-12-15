import { limits } from "~/lib/limits"

/** Reading a file for its preview (text, tables, archives), split from preview-kind so the type check stays in the first load and this only arrives with the lightbox. */

const ENCODINGS = ["utf-8", "gb18030"] as const

/** Text up to the preview cap, refusing binary and undecodable bytes, as t3code's decodeFilePreviewText. */
export function decodeText(bytes: Uint8Array): { text: string; truncated: boolean } {
  const cap = limits["preview-text-bytes"]
  const bounded = bytes.subarray(0, cap)
  if (bounded.some((byte) => byte === 0)) {
    throw new Error("This file contains binary data and cannot be shown as text.")
  }
  const truncated = bytes.length > bounded.length
  for (const encoding of ENCODINGS) {
    try {
      return {
        text: new TextDecoder(encoding, { fatal: true }).decode(bounded, { stream: truncated }),
        truncated,
      }
    } catch (error) {
      if (!(error instanceof TypeError)) throw error
    }
  }
  throw new Error("This file is not UTF-8 text. Open it in another app to view its contents.")
}

const FRONTMATTER =
  /^\uFEFF?---[ \t]*(?:\r\n|\r|\n)(?:[\s\S]*?(?:\r\n|\r|\n))??(?:---|\.\.\.)[ \t]*(?=\r\n|\r|\n|$)/

/** Blanks leading YAML frontmatter so the rendered view skips it instead of showing a rule and a setext heading. */
export const maskFrontmatter = (markdown: string): string =>
  markdown.replace(FRONTMATTER, (block) => block.replace(/[^\r\n]/g, " "))

function csvDelimiter(text: string): "," | ";" {
  const commas = [0, 0]
  const semicolons = [0, 0]
  let record = 0
  let second = false
  let quoted = false
  let fieldStart = true
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char !== '"') continue
      if (text[i + 1] === '"') i++
      else quoted = false
    } else if (char === '"' && fieldStart) quoted = true
    else if (char === "\n" || char === "\r") {
      if (record === 1) break
      if (char === "\r" && text[i + 1] === "\n") i++
      record = 1
      fieldStart = true
      continue
    } else if (char === ",") commas[record]!++
    else if (char === ";") semicolons[record]!++
    second ||= record === 1
    fieldStart = char === "," || char === ";"
  }
  if (semicolons[0]! <= commas[0]!) return ","
  if (!second) return ";"
  const consistentCommas = commas[0]! > 0 && commas[1] === commas[0]
  return semicolons[1] === semicolons[0] && !consistentCommas ? ";" : ","
}

/** RFC 4180 rows with quoted fields, bounded in rows, columns and cell length (t3code parseDelimitedPreview). */
export function parseDelimited(text: string, delimiter: "," | "\t") {
  const { "table-rows": maxRows, "table-columns": maxColumns, "table-cell": maxCell } = limits
  const split = delimiter === "," ? csvDelimiter(text) : delimiter
  const rows: string[][] = []
  let row: string[] = []
  let cell = ""
  let quoted = false
  let truncated = false
  let rowStart = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const endCell = () => {
    if (cell.length > maxCell) {
      cell = cell.slice(0, maxCell)
      truncated = true
    }
    if (row.length < maxColumns) row.push(cell)
    else truncated = true
    cell = ""
  }
  for (let i = rowStart; i < text.length; i++) {
    const char = text[i]!
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"'
        i++
        continue
      }
      if (quoted || cell === "") {
        quoted = !quoted
        continue
      }
    }
    if (!quoted && (char === split || char === "\n" || char === "\r")) {
      endCell()
      if (char !== split) {
        rows.push(row)
        row = []
        if (char === "\r" && text[i + 1] === "\n") i++
        rowStart = i + 1
        if (rows.length === maxRows) return { rows, truncated: truncated || i < text.length - 1 }
      }
    } else if (cell.length <= maxCell) cell += char
    else truncated = true
  }
  if (rowStart < text.length) {
    endCell()
    rows.push(row)
  }
  return { rows, truncated: truncated || quoted }
}
