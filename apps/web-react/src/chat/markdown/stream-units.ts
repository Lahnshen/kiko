import { escapeCurrency } from "./math"
import { visualFenceHeader } from "./splitOpenUISegments"

/**
 * Where a streaming Markdown block can be cut so that what shows is whole: a reply reveals in units, never letter by
 * letter. A unit ends at the end of a sentence, a list item, a line of code, a table row, a heading or a quote line;
 * a block that closes (a blank line) is whole by definition. Inline markup is never cut open: a cut that would leave
 * `**`, `_`, `` ` ``, `[` or `$` unbalanced falls back to the previous cut. Nothing is paced: every complete unit shows
 * the moment it arrives, so the reply never lags the network.
 */

/** A sentence ends at . ! ? : or ; after any closing markup or quotes, followed by whitespace. */
const SENTENCE_END = /[.!?:;…](?:[*_`)\]"'”’]*)(?=\s)/g

type BlockKind = "fence" | "math" | "table" | "lines" | "prose"

function kindOf(block: string): BlockKind {
  const first = block.trimStart()
  if (/^(?:```|~~~)/.test(first)) return "fence"
  if (first.startsWith("$$")) return "math"
  if (first.startsWith("|")) return "table"
  // Lists, headings, quotes and task lists show a line (an item) at a time.
  if (/^(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>)/.test(first)) return "lines"
  return "prose"
}

/** Inline markup still open in `text`: an odd count of a delimiter means the cut would show it raw. */
function inlineOpen(text: string): boolean {
  const code = text.match(/`+/g) ?? []
  if (code.length % 2 === 1) return true
  // Outside code spans: bold, italics, links and inline math must be balanced.
  const plain = text.replace(/`[^`]*`/g, "")
  if ((plain.match(/\*\*/g) ?? []).length % 2 === 1) return true
  if ((plain.replace(/\*\*/g, "").match(/(?<![\w\\])\*(?!\s)|(?<!\s)\*(?![\w])/g) ?? []).length % 2 === 1) return true
  if ((plain.match(/(?<![\w\\])__?(?=\S)|(?<=\S)__?(?![\w])/g) ?? []).length % 2 === 1) return true
  const opens = (plain.match(/\[/g) ?? []).length
  const closes = (plain.match(/\]/g) ?? []).length
  if (opens > closes) return true
  if (/\]\([^)]*$/.test(plain)) return true
  if ((escapeCurrency(plain).replace(/\\\$/g, "").match(/\$/g) ?? []).length % 2 === 1) return true
  return false
}

/** The last line end in `block` at or after `from`, as a cut (the newline included), or -1. */
const lastLineEnd = (block: string) => block.lastIndexOf("\n") + 1

/**
 * The end of the last whole statement of a streaming OpenUI fence: a line end outside any string and with every bracket
 * closed, so the renderer never sees half a value (a data row cut mid-number draws a chart that dives to zero).
 */
function lastStatementEnd(block: string, start: number): number {
  let end = start
  let depth = 0
  let quote: string | null = null
  for (let index = start; index < block.length; index++) {
    const char = block[index]!
    if (quote !== null) {
      if (char === "\\") index++
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'" || char === "`") quote = char
    else if (char === "(" || char === "[" || char === "{") depth++
    else if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1)
    else if (char === "\n" && depth === 0) end = index + 1
  }
  return end
}

/**
 * The length of `block` that is whole now. `final` shows everything. `stalled` (the stream has paused with text still
 * held) also allows a cut at the last word boundary, so a run-on sentence never waits forever.
 */
export function wholeLength(block: string, final: boolean, stalled = false): number {
  if (final) return block.length
  const kind = kindOf(block)
  if (kind === "fence") {
    // An OpenUI program shows a statement at a time; other code a line at a time (the opening line names the language).
    const newline = block.indexOf("\n")
    if (newline < 0) return 0
    if (visualFenceHeader(block.slice(0, newline).trim())) return lastStatementEnd(block, newline + 1)
    return lastLineEnd(block)
  }
  if (kind === "math") return 0
  if (kind === "table") {
    // A table is only a table from its separator row on: show it whole rows at a time after that.
    const end = lastLineEnd(block)
    const rows = block.slice(0, end).split("\n").filter(Boolean)
    return rows.length >= 2 ? end : 0
  }
  const candidates: number[] = []
  const lineEnd = lastLineEnd(block)
  if (lineEnd > 0) candidates.push(lineEnd)
  if (kind === "prose" || kind === "lines") {
    // Sentences close a unit inside a paragraph, and inside a long list item.
    for (const match of block.matchAll(SENTENCE_END)) candidates.push(match.index + match[0].length)
  }
  if (stalled) {
    const space = block.search(/\s\S*$/)
    if (space > 0) candidates.push(space)
  }
  candidates.sort((a, b) => b - a)
  for (const cut of candidates) {
    const shown = block.slice(0, cut)
    // A list marker ("2.") is not the end of a sentence, and a bullet never shows without its text.
    const line = shown.slice(shown.lastIndexOf("\n") + 1)
    if (cut !== lineEnd && /^\s*(?:[-*+]|\d+[.)])\s*$/.test(line)) continue
    if (!inlineOpen(shown)) return cut
  }
  return 0
}

/**
 * Where the units end in `text` after `from`: each sentence end and line end, so a burst that lands at once (a fast
 * model, a slow network, the end of a reply) still arrives as its sentences, one after another, rather than one block.
 */
export function unitEndsAfter(text: string, from: number): number[] {
  const cuts = new Set<number>()
  for (const match of text.matchAll(SENTENCE_END)) {
    const end = match.index + match[0].length
    if (end > from && end < text.length) cuts.add(end)
  }
  for (let at = text.indexOf("\n", from); at !== -1 && at < text.length - 1; at = text.indexOf("\n", at + 1)) cuts.add(at + 1)
  return [...cuts].sort((a, b) => a - b)
}
