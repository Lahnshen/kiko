// Ported from T3 Code apps/web/src/components/chat/MarkdownCodeBlock.logic.ts at a7d41cbd. MIT, T3 Tools Inc. See T3-LICENSE.txt.

/** The parts of a hast element isClosedCodeFence reads: where it sits in the Markdown it was parsed from. */
interface PositionedNode {
  readonly position?: { readonly start: { readonly offset?: number }; readonly end: { readonly offset?: number } } | undefined
}

/** Whether the fenced code block `node` (parsed from `text`, holding `code`) has its closing fence yet. */
export function isClosedCodeFence(node: PositionedNode | undefined, text: string, code: string): boolean {
  const start = node?.position?.start.offset
  const end = node?.position?.end.offset
  if (start === undefined || end === undefined) return false
  const source = text.slice(start, end)
  const opening = /^(?:`{3,}|~{3,})/.exec(source)?.[0]
  // One class for the blockquote prefix: nested quantifiers here backtrack
  // exponentially on code lines that start with many `> ` markers.
  const closingMatch = /(?:^|[\r\n])([ \t>]*)(`{3,}|~{3,})[ \t\r]*$/.exec(source)
  const closing = closingMatch?.[2]
  let lineStart = start
  while (lineStart > 0 && text[lineStart - 1] !== "\n" && text[lineStart - 1] !== "\r") {
    lineStart--
  }
  // A closer must sit at the opener's blockquote depth; a shallower fence opens the next block.
  const quoteDepth = (prefix: string) => prefix.replace(/[^>]/g, "").length
  return (
    opening !== undefined &&
    closing !== undefined &&
    quoteDepth(closingMatch?.[1] ?? "") === quoteDepth(text.slice(lineStart, start)) &&
    opening[0] === closing[0] &&
    closing.length >= opening.length &&
    // Only a real closer is omitted from parsed code. A CRLF stream cut after
    // CR must not count as an extra source line.
    source.replace(/\r$/, "").split(/\r\n|\r|\n/).length > code.split(/\r\n|\r|\n/).length
  )
}
