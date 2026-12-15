import { Extension, Node } from "@tiptap/core"
import { DOMSerializer } from "@tiptap/pm/model"
import { NodeSelection, Plugin, PluginKey, Selection, type EditorState as State } from "@tiptap/pm/state"
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view"
import { formatMention, parseMentions, type MentionKind } from "@kiko/protocol"
import { loadPierreIcons } from "~/components/chat/PierreEntryIcon"
import { skillList } from "~/state/skills"
import { mentionSpec, viewOf } from "./mention"

// Eagerly load Pierre icons with the lazy editor chunk so file chips render colored Pierre SVGs immediately.
void loadPierreIcons()

/** Everything the composer's editor needs, in one chunk the composer loads after first paint (TipTap and ProseMirror stay out of the initial JS). */
export { Editor } from "@tiptap/core"
export { default as StarterKit } from "@tiptap/starter-kit"
export { Markdown } from "@tiptap/markdown"
export { Placeholder } from "@tiptap/extensions"
export { EditorState } from "@tiptap/pm/state"
export { Fragment, Slice } from "@tiptap/pm/model"
export { CodeHighlight } from "./code-highlight"
export { convertCodeFenceOnEnter, exitCodeBlockOnClosingFence, linkSelection, RichTextExtensions, splitOrLiftListItem } from "./rich-text"

export interface MentionAttrs {
  readonly kind: MentionKind | "link"
  readonly value: string
  readonly label: string
}

export interface MentionOptions {
  readonly onChipClick?: (
    attrs: MentionAttrs,
    element: HTMLElement,
    event: MouseEvent | KeyboardEvent,
  ) => void
}

const wire = (attrs: MentionAttrs) => (attrs.kind === "link" ? attrs.value : formatMention(attrs.kind, attrs.value))

const SVG_NS = "http://www.w3.org/2000/svg"

function createFallbackFileIcon(doc: Document): HTMLElement {
  const wrap = doc.createElement("span")
  wrap.className = "inline-grid size-[1em] flex-none place-items-center self-center"
  wrap.setAttribute("aria-hidden", "true")
  const svg = doc.createElementNS(SVG_NS, "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "2")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  svg.setAttribute("class", "size-3.5 shrink-0")
  const p1 = doc.createElementNS(SVG_NS, "path")
  p1.setAttribute("d", "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z")
  const p2 = doc.createElementNS(SVG_NS, "path")
  p2.setAttribute("d", "M14 2v4a2 2 0 0 0 2 2h4")
  svg.append(p1, p2)
  wrap.appendChild(svg)
  return wrap
}

/**
 * A chip in the draft (TDS ChipSystem): one atom with the same markup as a sent chip, so it moves and deletes as a
 * unit. It copies, saves and sends as its wire text (t3code serializes mentions the same way).
 */
export const Mention = Node.create<MentionOptions>({
  name: "mention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  draggable: true,
  addOptions() {
    return {
      onChipClick: undefined,
    }
  },
  addAttributes: () => ({ kind: { default: "helper" }, value: { default: "" }, label: { default: "" } }),
  parseHTML: () => [
    {
      tag: "[data-mention]:not(code)",
      getAttrs: (el) => ({
        kind: el.dataset.kind,
        value: el.dataset.value,
        label: el.dataset.label ?? el.querySelector("[data-slot=context-chip-label]")?.textContent ?? el.textContent ?? "",
      }),
    },
  ],
  renderHTML: ({ node }) => mentionSpec((node.attrs as MentionAttrs).kind, (node.attrs as MentionAttrs).value, (node.attrs as MentionAttrs).label) as never,
  renderText: ({ node }) => wire(node.attrs as MentionAttrs),
  renderMarkdown: (node) => wire(node.attrs as MentionAttrs),
  addNodeView() {
    const onChipClick = this.options.onChipClick
    return ({ node }) => {
      const attrs = node.attrs as MentionAttrs
      const rendered = DOMSerializer.renderSpec(
        document,
        mentionSpec(attrs.kind, attrs.value, attrs.label) as never,
      )
      const dom = rendered.dom as HTMLElement
      dom.classList.add("select-none")
      dom.setAttribute("spellcheck", "false")

      // Handle broken SVG/image thumbnails gracefully (mirrors t3code's SvgFileChip fallback)
      // and hide favicon placeholder glyphs once the favicon loads.
      const favGlyph = dom.querySelector<SVGElement>("[data-fav-glyph]")
      const img = dom.querySelector<HTMLImageElement>("img")
      const onImgLoad = () => {
        if (favGlyph) favGlyph.style.opacity = "0"
      }
      const onImgError = () => {
        if (!img) return
        if (favGlyph) {
          img.style.display = "none"
          favGlyph.style.opacity = ""
          return
        }
        img.replaceWith(createFallbackFileIcon(document))
      }
      if (img) {
        img.addEventListener("load", onImgLoad)
        img.addEventListener("error", onImgError)
      }

      const onClick = (event: MouseEvent) => {
        if (!onChipClick) return
        if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return
        event.preventDefault()
        event.stopPropagation()
        onChipClick(attrs, dom, event)
      }
      const onKeyDown = (event: KeyboardEvent) => {
        if (!onChipClick) return
        if ((event.key !== "Enter" && event.key !== " ") || event.metaKey || event.ctrlKey || event.altKey) return
        event.preventDefault()
        event.stopPropagation()
        onChipClick(attrs, dom, event)
      }

      if (onChipClick) {
        dom.setAttribute("role", "button")
        dom.classList.add("cursor-pointer")
        dom.addEventListener("click", onClick)
        dom.addEventListener("keydown", onKeyDown)
      }

      return {
        dom,
        update: (updatedNode) => {
          if (updatedNode.type !== node.type) return false
          const next = updatedNode.attrs as MentionAttrs
          return next.kind === attrs.kind && next.value === attrs.value && next.label === attrs.label
        },
        stopEvent: (event) => {
          if (
            onChipClick &&
            event.type === "click" &&
            event instanceof MouseEvent &&
            event.button === 0 &&
            !event.shiftKey &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey
          ) {
            return true
          }
          return false
        },
        ignoreMutation: () => true,
        destroy: () => {
          if (img) {
            img.removeEventListener("load", onImgLoad)
            img.removeEventListener("error", onImgError)
          }
          if (onChipClick) {
            dom.removeEventListener("click", onClick)
            dom.removeEventListener("keydown", onKeyDown)
          }
        },
      }
    }
  },
})

const ChipSelectionPluginKey = new PluginKey<DecorationSet>("composerChipSelection")

function chipSelectionDecorations(state: State): DecorationSet {
  const { doc, selection } = state
  if (selection.empty) return DecorationSet.empty
  const decorations: Decoration[] = []
  doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (node.type.name !== "mention") return true
    decorations.push(
      Decoration.node(pos, pos + node.nodeSize, {
        "data-composer-chip-selected": "true",
        class: "composer-chip-range-selected",
      }),
    )
    return false
  })
  return DecorationSet.create(doc, decorations)
}

/**
 * Highlights atom chip nodes covered by any non-empty range selection (matches t3code's
 * `ComposerChipSelectionExtension`) because `select-none` node views draw no native selection highlight.
 */
export const ComposerChipSelection = Extension.create({
  name: "composerChipSelection",
  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        key: ChipSelectionPluginKey,
        state: {
          init: (_, state) => chipSelectionDecorations(state),
          apply: (tr, old, _, state) =>
            tr.docChanged || tr.selectionSet ? chipSelectionDecorations(state) : old,
        },
        props: {
          decorations: (state) => ChipSelectionPluginKey.getState(state),
          handleDOMEvents: {
            // Chrome's IME skips deleting a range bounded by a user-select: none chip.
            compositionstart: (view) => {
              if (ChipSelectionPluginKey.getState(view.state)?.find().length) {
                view.dispatch(view.state.tr.deleteSelection())
              }
              return false
            },
          },
        },
      }),
    ]
  },
})

/**
 * The editor rebuilds chips from their wire text, so a restored draft, an edit, a paste or an undo of plain text gets
 * its chips back. A mention turns into a chip once whitespace (or the end of the line, away from the caret) follows
 * it (a paste, an edit or a restored draft may also end on one); a /word becomes a skill chip only when that skill is
 * installed, so a path stays a path.
 */
export const MentionSource = Extension.create({
  name: "mentionSource",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction(transactions, _, state) {
          const type = state.schema.nodes.mention
          const code = state.schema.marks.code
          if (!type || !transactions.some((tr) => tr.docChanged)) return null
          // An undo or redo restores the wire text as it was typed: converting it again would undo the undo, forever.
          if (transactions.some((tr) => tr.getMeta("history$"))) return null
          const tr = state.tr
          const bulk = transactions.some((tr) =>
            tr.steps.some((step) => ((step as unknown as { slice?: { content: { size: number } } }).slice?.content.size ?? 0) > 1),
          )
          const caret = state.selection.empty && !bulk ? state.selection.from : -1
          const skills = new Set(skillList().map((skill) => skill.name))
          state.doc.descendants((node, pos) => {
            if (!node.isTextblock) return true
            if (node.type.spec.code) return false
            node.forEach((child, offset) => {
              if (!child.isText || !child.text || (code && code.isInSet(child.marks))) return
              const start = pos + 1 + offset
              for (const mention of parseMentions(child.text)) {
                const from = start + mention.start
                const to = start + mention.end
                const next = child.text[mention.end]
                if (next === undefined && to === caret) continue
                if (next !== undefined && !/[\s.,;:!?)\]]/.test(next)) continue
                if ((next === "." || next === ":") && to + 1 === caret) continue
                if (mention.kind === "skill" && !skills.has(mention.value)) continue
                tr.replaceWith(
                  tr.mapping.map(from),
                  tr.mapping.map(to),
                  type.create({ kind: mention.kind, value: mention.value, label: viewOf(mention.kind, mention.value).label }),
                )
              }
            })
            return false
          })
          return tr.docChanged ? tr : null
        },
      }),
    ]
  },
})

const isMention = (node: { type: { name: string } } | null | undefined) => node?.type.name === "mention"

/**
 * Backspace next to a chip: the first press selects it (it brightens, no outline), the second deletes the whole chip
 * with the space after it. Never letter by letter. A caret after the chip's trailing space counts as next to it.
 */
export function backspaceMention(view: EditorView): boolean {
  const { selection, doc } = view.state
  if (selection instanceof NodeSelection && isMention(selection.node)) {
    const end = doc.textBetween(selection.to, Math.min(selection.to + 1, doc.content.size), "", "") === " " ? selection.to + 1 : selection.to
    view.dispatch(view.state.tr.delete(selection.from, end))
    return true
  }
  if (!selection.empty) return false
  const before = selection.$from.nodeBefore
  let at = selection.from
  if (before?.isText && before.text === " " && isMention(doc.resolve(at - 1).nodeBefore)) at -= 1
  else if (!isMention(before)) return false
  const chip = doc.resolve(at).nodeBefore!
  view.dispatch(view.state.tr.setSelection(NodeSelection.create(doc, at - chip.nodeSize)))
  return true
}

const touchesCode = (state: State) => {
  const code = state.schema.marks.code
  const { $from } = state.selection
  return !!code && [$from.nodeBefore, $from.nodeAfter].some((node) => node && code.isInSet(node.marks))
}

/**
 * Inline code never traps the caret: clearing the last code character drops the code mark instead of keeping it for the next keystroke,
 * typing over a selection that starts where code starts replaces it with plain text, and typing a backtick while in code steps out of it
 * (ArrowRight at the end already exits, as the mark is exitable).
 */
export const CodeExit = Extension.create({
  name: "codeExit",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleTextInput(view, from, to, text) {
            const code = view.state.schema.marks.code
            if (text !== "`" || from !== to || !code) return false
            const active = (view.state.storedMarks ?? view.state.selection.$from.marks()).some((mark) => mark.type === code)
            if (!active) return false
            view.dispatch(view.state.tr.removeStoredMark(code))
            return true
          },
        },
        appendTransaction(transactions, before, after) {
          const code = after.schema.marks.code
          if (!code || !transactions.some((tr) => tr.docChanged) || !after.selection.empty) return null
          const { empty } = before.selection
          const start = Selection.findFrom(before.selection.$from, 1, true)?.$from ?? before.selection.$from
          const end = Selection.findFrom(before.selection.$to, -1, true)?.$to ?? before.selection.$to
          if (!empty && !before.storedMarks && code.isInSet(start.marksAcross(end) ?? []) && !(start.nodeBefore && code.isInSet(start.nodeBefore.marks))) {
            const from = transactions.reduce((pos, tr) => tr.mapping.map(pos, -1), start.pos)
            if (after.selection.from > from && after.doc.rangeHasMark(from, after.selection.from, code)) {
              return after.tr.removeMark(from, after.selection.from, code).setStoredMarks(code.removeFromSet(after.selection.$from.marks()))
            }
          }
          const stored = after.storedMarks ?? after.selection.$from.marks()
          if (!stored.some((mark) => mark.type === code) || touchesCode(after) || !touchesCode(before)) return null
          return after.tr.setStoredMarks(stored.filter((mark) => mark.type !== code))
        },
      }),
    ]
  },
})
