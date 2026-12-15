import type { EditorView } from "@tiptap/pm/view"
import type { Transaction } from "@tiptap/pm/state"
import type { Node as ProseNode } from "@tiptap/pm/model"

/** The characters that open the composer's suggestions: @ helpers, files, apps; # channels; / skills and commands. */
export type TriggerChar = "@" | "#" | "/"

/**
 * How each trigger matches. A file path after @ may hold slashes (`@src/chat/composer.tsx`), so a slash inside an @
 * query belongs to that query instead of opening the / menu; # and / queries stop at a slash.
 */
const TRIGGER_RULES: readonly { readonly char: TriggerChar; readonly pattern: RegExp; readonly maxLength: number }[] = [
  { char: "@", pattern: /[^\s@#\ufffc]/u, maxLength: 80 },
  { char: "#", pattern: /[^\s@#/\ufffc]/u, maxLength: 40 },
  { char: "/", pattern: /[^\s@#/\ufffc]/u, maxLength: 40 },
]

/** The mention chip a chosen suggestion inserts. */
export interface MentionToken {
  readonly kind: string
  readonly value: string
  readonly label: string
}

export type SuggestEditorChange =
  | { readonly type: "input"; readonly inserted: string; readonly range: { readonly start: number; readonly end: number }; readonly user: boolean }
  | { readonly type: "selection" }
  | { readonly type: "compositionstart" }
  | { readonly type: "compositionend" }

export interface SuggestInsertToken {
  readonly type: string
  readonly value: string
  readonly label: string
  readonly data?: unknown
}

export interface SuggestEditor {
  readonly element: HTMLElement | undefined
  textBefore(length: number): { readonly text: string; readonly offset: number } | null
  selection(): { readonly start: number; readonly end: number } | null
  rectAt(offset: number): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null
  replace(range: { readonly start: number; readonly end: number }, content: string | SuggestInsertToken): void
  subscribe(listener: (change: SuggestEditorChange) => void): () => void
  composing(): boolean
  readonly tokens?: boolean
}

export interface ActiveTriggerMatch {
  readonly char: TriggerChar
  readonly query: string
  readonly start: number
  readonly end: number
}

/** Marks a transaction the program made (a restored draft, a recalled prompt), so it never opens the suggestions. */
export const PROGRAM_EDIT = "kiko:program-edit"

/**
 * Finds the active @, # or / trigger at the caret using TRIGGER_RULES (same word-boundary and per-trigger character rules
 * as ui-sdk TriggerMenu in apps/web).
 */
export function findTriggerMatch(editor: SuggestEditor): ActiveTriggerMatch | null {
  if (editor.composing()) return null
  const maxLen = TRIGGER_RULES.reduce((acc, rule) => Math.max(acc, rule.maxLength), 0)
  const before = editor.textBefore(maxLen + 2)
  if (!before) return null
  const { text, offset } = before
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i]!
    if (/\s/.test(ch) || ch === "\ufffc") return null
    const rule = TRIGGER_RULES.find((entry) => entry.char === ch)
    if (!rule) continue
    const prev = i > 0 ? text[i - 1]! : ""
    if (i > 0 && !/[\s(\n]/.test(prev)) continue
    const query = text.slice(i + 1)
    if (query.length > rule.maxLength) return null
    let valid = true
    for (const c of query) {
      if (!rule.pattern.test(c)) {
        valid = false
        break
      }
    }
    if (!valid) continue
    return {
      char: rule.char,
      query,
      start: offset + i,
      end: offset + text.length,
    }
  }
  return null
}

/**
 * The composer's editor as TextEditorAdapter, so ComposerCommandMenu reads and writes ProseMirror. Offsets are document
 * positions: inside one text block they count characters, and a chip (an atom) counts as one, read as U+FFFC.
 */
export function editorAdapter(view: EditorView): EditorAdapter {
  const listeners = new Set<(change: SuggestEditorChange) => void>()
  const emit = (change: SuggestEditorChange) => listeners.forEach((listener) => listener(change))
  const onStart = () => emit({ type: "compositionstart" })
  const onEnd = () => emit({ type: "compositionend" })
  return {
    get element() {
      return view.dom.isConnected ? view.dom : undefined
    },
    textBefore(length) {
      const { selection } = view.state
      const { $from } = selection
      if (!selection.empty || $from.parent.type.spec.code || $from.marks().some((mark) => mark.type.name === "code")) return null
      const text = $from.parent.textBetween(Math.max(0, $from.parentOffset - length), $from.parentOffset, undefined, "\ufffc")
      // A request that reaches past the block's start gets the block's opening as a line break (it is one position
      // wide, like a character), so a trigger that opens a paragraph sits after whitespace, at a word boundary.
      const opening = length > $from.parentOffset ? "\n" : ""
      return { text: opening + text, offset: selection.from - text.length - opening.length }
    },
    selection: () => (view.hasFocus() ? { start: view.state.selection.from, end: view.state.selection.to } : null),
    rectAt(offset) {
      try {
        const at = view.coordsAtPos(Math.max(0, Math.min(offset, view.state.doc.content.size)))
        return { x: at.left, y: at.top, width: 0, height: at.bottom - at.top }
      } catch {
        return null
      }
    },
    replace(range, content) {
      const { schema, tr } = view.state
      const end = Math.min(range.end, view.state.doc.content.size)
      if (typeof content === "string") return void view.dispatch(tr.insertText(content, range.start, end).scrollIntoView())
      const attrs = (content.data as MentionToken | undefined) ?? { kind: content.type, value: content.value, label: content.label }
      view.dispatch(tr.replaceWith(range.start, end, [schema.nodes.mention!.create(attrs), schema.text(" ")]).scrollIntoView())
    },
    subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1) {
        view.dom.addEventListener("compositionstart", onStart)
        view.dom.addEventListener("compositionend", onEnd)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0) return
        view.dom.removeEventListener("compositionstart", onStart)
        view.dom.removeEventListener("compositionend", onEnd)
      }
    },
    composing: () => view.composing,
    tokens: true,
    /** The editor reports each change it applied (appended transactions included): the text an edit replaced, or that the caret moved. */
    transaction(tr, before, after) {
      const start = before.content.findDiffStart(after.content)
      if (start === null || start === undefined) return void (tr.selectionSet && emit({ type: "selection" }))
      const diff = before.content.findDiffEnd(after.content)!
      // Repeated text can make the two ends overlap: the edit then ends where it started, on the shorter side.
      const overlap = Math.max(0, start - Math.min(diff.a, diff.b))
      const range = { start, end: diff.a + overlap }
      const inserted = after.textBetween(start, diff.b + overlap, "\n", "\ufffc")
      emit({ type: "input", inserted, range, user: !tr.getMeta(PROGRAM_EDIT) && !tr.getMeta("history$") })
    },
  }
}

/** The adapter plus the hook the editor calls with each transaction. */
export type EditorAdapter = SuggestEditor & { transaction: (tr: Transaction, before: ProseNode, after: ProseNode) => void }

const URL_TYPED = /(?:^|\s)((?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s\ufffc]*)?)\s$/i

/** A URL followed by a space becomes a link token (with https:// added when it was typed bare). */
export function linkTyped(view: EditorView): boolean {
  const { selection } = view.state
  if (!selection.empty) return false
  const { $from } = selection
  if ($from.parent.type.spec.code || $from.marks().some((mark) => mark.type.name === "code")) return false
  const text = $from.parent.textBetween(0, $from.parentOffset, undefined, "\ufffc")
  const match = URL_TYPED.exec(text)
  if (!match) return false
  const typed = match[1]!.replace(/[.,;:!?)'"]+$/, "")
  const href = linkHref(typed)
  if (!href) return false
  const end = selection.from - 1 - (match[1]!.length - typed.length)
  const start = end - typed.length
  const node = view.state.schema.nodes.mention!.create({ kind: "link", value: href, label: "" })
  view.dispatch(view.state.tr.replaceWith(start, end, node))
  return true
}

/** The address a typed or pasted URL points at, or null when it is not a web address. */
export function linkHref(typed: string): string | null {
  try {
    const url = new URL(/^https?:\/\//i.test(typed) ? typed : `https://${typed}`)
    return url.protocol === "http:" || url.protocol === "https:" ? url.href.replace(/\/$/, url.pathname === "/" && !typed.endsWith("/") ? "" : "/") : null
  } catch {
    return null
  }
}
