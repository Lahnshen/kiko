import { splitMentions } from "@kiko/protocol"
import {
  assistantCitationsToPlainText,
  splitsSurrogatePair,
} from "@kiko/client/shared/assistantCitations"
import {
  composerContextProviderTextForDisplay,
  isAttachmentOnlyBootstrapPrompt,
} from "@kiko/client/shared/composerContextReferences"
import type { MessagesTimelineRow } from "@kiko/client/timeline/MessagesTimeline.logic"
import { markdownTree } from "@kiko/client/timeline/markdown/wordsHast"

type HastRoot = ReturnType<typeof markdownTree>
type HastNode = HastRoot | HastRoot["children"][number]

export interface TimelineMinimapItem {
  readonly id: string
  readonly rowIndex: number
  readonly userText: string | null
  readonly assistantText: string | null
}

/** Port of t3code:apps/web/src/components/chat/timelineMinimapItems.ts with Kiko wire-token normalization. */
export function deriveTimelineMinimapItems(
  rows: ReadonlyArray<MessagesTimelineRow>,
): TimelineMinimapItem[] {
  const items: TimelineMinimapItem[] = []
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row?.kind !== "message" || row.message.role !== "user") {
      continue
    }

    items.push({
      id: row.id,
      rowIndex: index,
      userText: isAttachmentOnlyBootstrapPrompt(row.message.text) ? "" : row.message.text,
      assistantText: resolveFinalAssistantTextForTurn(rows, index),
    })
  }
  return items
}

function resolveFinalAssistantTextForTurn(
  rows: ReadonlyArray<MessagesTimelineRow>,
  userRowIndex: number,
): string | null {
  let finalAssistantText: string | null = null
  for (let index = userRowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index]
    if (row?.kind !== "message") {
      continue
    }
    if (row.message.role === "user") {
      break
    }
    if (row.message.role === "assistant") {
      finalAssistantText = row.message.text ?? null
    }
  }
  return finalAssistantText
}

// Elements whose children run together; every other element is separated by a space.
const INLINE_PARENTS = new Set([
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "td",
  "th",
  "em",
  "strong",
  "del",
  "a",
  "code",
  "span",
  "sup",
  "sub",
])

function markdownNodeText(node: HastNode): string {
  if (node.type === "text") return node.value
  if (node.type === "element" && node.tagName === "br") return " "
  if (node.type === "element" && node.tagName === "img") return String(node.properties.alt ?? "")
  if (node.type !== "element" && node.type !== "root") return ""
  if (
    node.type === "element" &&
    (node.properties.dataFootnotes !== undefined || node.properties.dataFootnoteRef !== undefined)
  ) {
    return ""
  }
  const separator = node.type === "element" && INLINE_PARENTS.has(node.tagName) ? "" : " "
  return node.children.map(markdownNodeText).join(separator)
}

const KIKO_QUOTE_PREFIX = /^(?:>\s*[^\n]*\n)+\n?/
const KIKO_FILE_TAIL_LINE = /^\[([^\]]+)\]\((?:kiko|tock)-file:[^)\s]+\)$/
const IMAGE_NOTES_TAIL = /\n\n\[Image notes:[^\]]*\]\s*$/

/** Replaces Kiko wire tokens (`@file:`, `@channel:`, `kiko-file:`) with readable labels. */
function normalizeKikoMinimapText(raw: string): string {
  let text = raw.replace(IMAGE_NOTES_TAIL, "").replace(KIKO_QUOTE_PREFIX, "").trim()

  const lines = text.split("\n")
  const attachedNames: string[] = []
  while (lines.length > 0) {
    const match = KIKO_FILE_TAIL_LINE.exec(lines[lines.length - 1]!.trim())
    if (!match) break
    attachedNames.unshift(match[1]!)
    lines.pop()
  }
  text = lines.join("\n").trim()

  if (!text && attachedNames.length > 0) {
    return attachedNames.join(", ")
  }

  // Replace inline Kiko `@kind:value` tokens with their readable label.
  const parts = splitMentions(text)
  if (parts.length > 1 || (parts.length === 1 && typeof parts[0] !== "string")) {
    text = parts
      .map((part) => {
        if (typeof part === "string") return part
        if (part.kind === "file") {
          const slash = part.value.indexOf("/")
          return slash >= 0 ? part.value.slice(slash + 1) : part.value
        }
        return part.value
      })
      .join("")
  }
  return text
}

/** Markdown as one line of the text it renders, without markup or link targets. */
function markdownPlainText(
  markdown: string,
  options?: { readonly singleTilde?: boolean },
): string {
  return markdownNodeText(markdownTree(markdown, options)).replace(/\s+/g, " ").trim()
}

// The tooltip shows a few lines; bound parsing work BEFORE parsing, respecting UTF-16 surrogate pairs.
function markdownMinimapPreview(
  markdown: string | null,
  options?: { readonly singleTilde?: boolean },
): string | null {
  if (markdown === null) return null
  const slice = markdown.slice(0, splitsSurrogatePair(markdown, 1_500) ? 1_499 : 1_500)
  const compact = markdownPlainText(slice, options)
  return compact.length > 0 ? compact : null
}

const T3_CONTEXT_LINK = /!?\[([^\]]+)\]\(t3-context:\/\/v1\/[^)\s]+\)/g

export function resolveTimelineMinimapPreview(
  item: TimelineMinimapItem | null,
): TimelineMinimapItem | null {
  return item === null
    ? null
    : {
        ...item,
        userText: markdownMinimapPreview(
          item.userText === null
            ? null
            : assistantCitationsToPlainText(
                composerContextProviderTextForDisplay(
                  normalizeKikoMinimapText(item.userText).replace(T3_CONTEXT_LINK, "$1"),
                ),
              ),
          { singleTilde: false },
        ),
        assistantText: markdownMinimapPreview(
          item.assistantText === null ? null : normalizeKikoMinimapText(item.assistantText),
        ),
      }
}
