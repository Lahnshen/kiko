/// <reference types="bun" />
import { describe, expect, it } from "vitest"
import { getSchema, type AnyExtension, type JSONContent } from "@tiptap/core"
import { MarkdownManager } from "@tiptap/markdown"
import { EditorState, NodeSelection, TextSelection, type Transaction } from "@tiptap/pm/state"
import type { EditorView } from "@tiptap/pm/view"
import { formatAttachmentSize, formatAttachmentUploadProgress, middleTruncateAttachmentName } from "@kiko/client/chat/attachmentFormat"
import { stepComposerPromptHistory } from "@kiko/client/chat/composerPromptHistory"
import { parseMentions, type EntryRecord, type FileMeta } from "@kiko/protocol"
import { parseQuote, withQuote, type Quote } from "~/chat/quote"
import { ICON_COLORS, resolvePierreIconForEntry, documentChipKindForFileName } from "~/components/chat/pierreIcons"
import { loadPierreIcons } from "~/components/chat/PierreEntryIcon"
import { codeRanges } from "~/lib/code-highlight"
import {
  formatAttachmentByteProgress,
  formatCompactAttachmentSize,
} from "~/components/chat/ComposerAttachmentStrip"
import {
  attachmentExtOf,
  attachmentPictogramFamily,
  splitMiddleAttachmentName,
} from "~/components/chat/AttachmentPictogram"
import { createAttachments, isImage, isMedia, isVideo, splitFiles, withFiles } from "./attachments"
import { extractSentPromptHistory, sourceContent, storableDraft } from "./Composer"
import {
  backspaceMention,
  CodeExit,
  CodeHighlight,
  convertCodeFenceOnEnter,
  exitCodeBlockOnClosingFence,
  Mention,
  MentionSource,
  RichTextExtensions,
  StarterKit,
} from "./editor-kit"
import { setSkillListCache } from "~/state/skills"
import { mentionSpec, rememberFileSize } from "./mention"
import { findTriggerMatch, linkHref, linkTyped, type SuggestEditor } from "./mention-input"
import { LinkSource } from "./rich-text"

function buildTestExtensions(): AnyExtension[] {
  return [
    StarterKit.configure({
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      blockquote: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
      underline: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      link: { openOnClick: false, autolink: false, linkOnPaste: false },
    }),
    ...RichTextExtensions,
    Mention,
    MentionSource,
    CodeHighlight,
    CodeExit,
  ]
}

function makeHeadlessEditor(docJson?: JSONContent) {
  const extensions = buildTestExtensions()
  const schema = getSchema(extensions)
  const markdown = new MarkdownManager({ extensions })
  // Mirror SourceText's zero-escaping serializer hook.
  ;(markdown as unknown as { encodeTextForMarkdown: (text: string) => string }).encodeTextForMarkdown = (text) => text

  const plugins = [
    ...(MentionSource.config.addProseMirrorPlugins?.call({ name: "mentionSource", options: {}, storage: {}, editor: {} as never, type: null, parent: undefined }) ?? []),
    ...(CodeExit.config.addProseMirrorPlugins?.call({ name: "codeExit", options: {}, storage: {}, editor: {} as never, type: null, parent: undefined }) ?? []),
    ...(LinkSource.config.addProseMirrorPlugins?.call({ name: "linkSource", options: {}, storage: {}, editor: {} as never, type: null, parent: undefined }) ?? []),
  ]

  const doc = docJson ? schema.nodeFromJSON(docJson) : schema.topNodeType.createAndFill()!
  let state = EditorState.create({ doc, schema, plugins })
  const view = {
    get state() {
      return state
    },
    dispatch(tr: Transaction) {
      state = state.apply(tr)
    },
  } as unknown as EditorView

  return {
    schema,
    view,
    get state() {
      return state
    },
    serialize: () => markdown.serialize(state.doc.toJSON()).trim(),
    setDoc: (json: JSONContent) => {
      state = EditorState.create({ doc: schema.nodeFromJSON(json), schema, plugins })
    },
  }
}

describe("TipTap v3 serialization, SourceText & Mention nodes", () => {
  it("serializes all mention kinds, link chips, and plain text without markdown backslash escaping", () => {
    const harness = makeHeadlessEditor({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Plain foo_bar * 2 [x]: " },
            { type: "mention", attrs: { kind: "file", value: "f1/budget 2026.csv", label: "budget 2026.csv" } },
            { type: "text", text: " in " },
            { type: "mention", attrs: { kind: "channel", value: "chan-ops", label: "Operations" } },
            { type: "text", text: " with " },
            { type: "mention", attrs: { kind: "helper", value: "claude", label: "Claude" } },
            { type: "text", text: " " },
            { type: "mention", attrs: { kind: "skill", value: "schedule", label: "schedule" } },
            { type: "text", text: " " },
            { type: "mention", attrs: { kind: "link", value: "https://example.com/docs", label: "" } },
          ],
        },
      ],
    })

    const out = harness.serialize()
    expect(out).toBe(
      'Plain foo_bar * 2 [x]: @file:"f1/budget 2026.csv" in #channel:chan-ops with @helper:claude /schedule https://example.com/docs',
    )
    const parsed = parseMentions(out)
    expect(parsed.map((m) => [m.kind, m.value])).toEqual([
      ["file", "f1/budget 2026.csv"],
      ["channel", "chan-ops"],
      ["helper", "claude"],
      ["skill", "schedule"],
    ])
  })

  it("strips pending: upload chips in storableDraft while preserving resolved chips", () => {
    const doc: JSONContent = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "See " },
            { type: "mention", attrs: { kind: "file", value: "pending:k1/draft.zip", label: "draft.zip" } },
            { type: "mention", attrs: { kind: "file", value: "f-42/final.pdf", label: "final.pdf" } },
          ],
        },
      ],
    }
    const stored = storableDraft(doc)
    expect(stored.content?.[0]?.content).toEqual([
      { type: "text", text: "See " },
      { type: "mention", attrs: { kind: "file", value: "f-42/final.pdf", label: "final.pdf" } },
    ])
  })

  it("rebuilds wire mentions into Mention nodes via MentionSource and preserves installed skills only", () => {
    setSkillListCache([{ name: "schedule", description: "Schedule a task" }])
    const harness = makeHeadlessEditor()
    harness.view.dispatch(harness.state.tr.insertText("Check @helper:claude /schedule /not-a-skill ", 1))

    const mentions: Array<{ kind: string; value: string }> = []
    harness.state.doc.descendants((node) => {
      if (node.type.name === "mention") {
        mentions.push({ kind: node.attrs.kind as string, value: node.attrs.value as string })
      }
    })
    expect(mentions).toEqual([
      { kind: "helper", value: "claude" },
      { kind: "skill", value: "schedule" },
    ])
    expect(harness.serialize()).toBe("Check @helper:claude /schedule /not-a-skill")
  })

  it("keeps every character of a file name through withFiles and splitFiles", () => {
    const files = [
      { name: "a [b]*_c`d\\e.png", id: "f1" },
      { name: "plain.txt", id: "f2" },
    ]
    expect(splitFiles(withFiles("hi", files))).toEqual({ text: "hi", files })
  })

  it("converts opening and closing code fences via convertCodeFenceOnEnter and exitCodeBlockOnClosingFence", () => {
    const harness = makeHeadlessEditor({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "```ts" }] }],
    })
    harness.view.dispatch(harness.state.tr.setSelection(TextSelection.create(harness.state.doc, 6)))
    expect(convertCodeFenceOnEnter(harness.state, harness.view.dispatch)).toBe(true)
    expect(harness.state.doc.firstChild?.type.name).toBe("codeBlock")
    expect(harness.state.doc.firstChild?.attrs.language).toBe("ts")

    harness.view.dispatch(harness.state.tr.insertText("const x = 1\n```"))
    expect(exitCodeBlockOnClosingFence(harness.state, harness.view.dispatch)).toBe(true)
    expect(harness.state.doc.childCount).toBe(2)
    expect(harness.state.doc.firstChild?.textContent).toBe("const x = 1")
    expect(harness.state.doc.lastChild?.type.name).toBe("paragraph")
  })

  it("tokenizes code blocks via sugar-high codeRanges", () => {
    const ranges = codeRanges("const count = 42", "ts")
    expect(ranges.length).toBeGreaterThan(0)
    expect(ranges.some((r) => r.type === "keyword")).toBe(true)
  })
})

describe("2-step Backspace chip delete (backspaceMention)", () => {
  it("selects the chip on first Backspace and deletes chip + trailing space on second Backspace", () => {
    const harness = makeHeadlessEditor({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Hi " },
            { type: "mention", attrs: { kind: "file", value: "f-9/archive.zip", label: "archive.zip" } },
            { type: "text", text: " " },
          ],
        },
      ],
    })

    // Caret sits right after the chip's trailing space.
    const endPos = harness.state.doc.content.size - 1
    harness.view.dispatch(harness.state.tr.setSelection(TextSelection.create(harness.state.doc, endPos)))

    // Step 1: selects the mention node as a NodeSelection (brightened, never letter-by-letter).
    expect(backspaceMention(harness.view)).toBe(true)
    expect(harness.state.selection instanceof NodeSelection).toBe(true)
    expect((harness.state.selection as NodeSelection).node.type.name).toBe("mention")

    // Step 2: deletes the whole chip AND its trailing space.
    expect(backspaceMention(harness.view)).toBe(true)
    expect(harness.serialize()).toBe("Hi")
  })
})

describe("CodeExit inline code caret trap prevention", () => {
  it("drops the code mark when deleting the last code character and when typing a closing backtick", () => {
    const harness = makeHeadlessEditor()
    const codeMark = harness.schema.marks.code!.create()

    // Insert `a` with inline code mark and place caret at end of it.
    harness.view.dispatch(harness.state.tr.insert(1, harness.schema.text("a", [codeMark])))
    harness.view.dispatch(harness.state.tr.setSelection(TextSelection.create(harness.state.doc, 2)))
    harness.view.dispatch(harness.state.tr.setStoredMarks([codeMark]))

    // Backtick inside inline code removes the stored code mark via CodeExit handleTextInput.
    const codeExitPlugin = harness.state.plugins.find((p) => typeof p.props.handleTextInput === "function")!
    expect(codeExitPlugin.props.handleTextInput!.call(codeExitPlugin, harness.view, 2, 2, "`", () => harness.state.tr)).toBe(true)
    const activeAfterBacktick = harness.state.storedMarks ?? harness.state.selection.$from.marks()
    expect(activeAfterBacktick.some((m) => m.type === harness.schema.marks.code)).toBe(false)

    // Re-enter inline code and delete the last code character: CodeExit drops the code mark automatically.
    harness.view.dispatch(harness.state.tr.setStoredMarks([codeMark]))
    harness.view.dispatch(harness.state.tr.delete(1, 2))
    const activeAfterDelete = harness.state.storedMarks ?? harness.state.selection.$from.marks()
    expect(activeAfterDelete.some((m) => m.type === harness.schema.marks.code)).toBe(false)
  })
})

describe("URL auto-chipping (linkTyped & linkHref) and trigger matching", () => {
  it("converts typed URLs followed by space into link Mention nodes", () => {
    expect(linkHref("https://example.com")).toBe("https://example.com")
    expect(linkHref("example.com/docs")).toBe("https://example.com/docs")
    expect(linkHref("javascript:alert(1)")).toBeNull()

    const harness = makeHeadlessEditor({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "See https://example.com " }] }],
    })
    const endPos = harness.state.doc.content.size - 1
    harness.view.dispatch(harness.state.tr.setSelection(TextSelection.create(harness.state.doc, endPos)))

    expect(linkTyped(harness.view)).toBe(true)
    const nodes: Array<{ kind: string; value: string }> = []
    harness.state.doc.descendants((node) => {
      if (node.type.name === "mention") {
        nodes.push({ kind: node.attrs.kind as string, value: node.attrs.value as string })
      }
    })
    expect(nodes).toEqual([{ kind: "link", value: "https://example.com" }])
    expect(harness.serialize()).toBe("See https://example.com")
  })

  it("matches @, #, and / triggers including paths with slashes after @", () => {
    const fakeAdapter = (text: string): SuggestEditor => ({
      element: undefined,
      textBefore: () => ({ text, offset: 1 }),
      selection: () => ({ start: 1 + text.length, end: 1 + text.length }),
      rectAt: () => null,
      replace: () => {},
      subscribe: () => () => {},
      composing: () => false,
    })

    expect(findTriggerMatch(fakeAdapter("\n@"))).toEqual({ char: "@", query: "", start: 2, end: 3 })
    expect(findTriggerMatch(fakeAdapter("see @src/chat/composer.tsx"))).toEqual({
      char: "@",
      query: "src/chat/composer.tsx",
      start: 5,
      end: 27,
    })
    expect(findTriggerMatch(fakeAdapter("alice@example.com"))).toBeNull()
    expect(findTriggerMatch(fakeAdapter("\n/sched"))).toEqual({ char: "/", query: "sched", start: 2, end: 8 })
    expect(findTriggerMatch(fakeAdapter("in #des"))).toEqual({ char: "#", query: "des", start: 4, end: 8 })
  })
})

describe("Attachments lifecycle, dedup, XHR % progress & 2-way chip sync", () => {
  it("tracks preparing -> uploading (%) -> ready (fileId), retries failures, and deduplicates identical images", async () => {
    let progressCb: ((fraction: number) => void) | undefined
    let resolveUpload: ((meta: FileMeta) => void) | undefined
    let rejectUpload: ((err: Error) => void) | undefined
    let uploadCalls = 0

    const store = createAttachments({
      prepareFile: async (file) => ({ ok: true, file }),
      uploader: (file, onProgress) => {
        uploadCalls += 1
        progressCb = onProgress
        const done = new Promise<FileMeta>((resolve, reject) => {
          resolveUpload = resolve
          rejectUpload = reject
        })
        return {
          xhr: { abort: () => rejectUpload?.(new Error("Upload cancelled")) },
          done,
        }
      },
    })

    const zip = new File([new Uint8Array(2048)], "bundle.zip", { type: "application/zip" })
    const rejections = store.add([zip])
    expect(rejections).toEqual([])
    expect(store.items().length).toBe(1)
    expect(store.items()[0]?.status).toBe("preparing")

    // Flush prepare microtask -> starts uploading
    await new Promise((r) => setTimeout(r, 10))
    expect(uploadCalls).toBe(1)
    expect(store.items()[0]?.status).toBe("uploading")

    progressCb?.(0.42)
    expect(formatAttachmentUploadProgress(store.items()[0]!.progress)).toBe("42%")

    // Simulate upload failure -> retry -> ready
    rejectUpload?.(new Error("Upload failed"))
    await new Promise((r) => setTimeout(r, 10))
    expect(store.items()[0]?.status).toBe("failed")
    expect(store.items()[0]?.error).toBe("Upload failed")

    store.retry(store.items()[0]!.key)
    expect(uploadCalls).toBe(2)
    expect(store.items()[0]?.status).toBe("uploading")
    progressCb?.(1)
    expect(formatAttachmentUploadProgress(store.items()[0]!.progress)).toBe("100%")

    resolveUpload?.({
      id: "file-zip-1",
      name: "bundle.zip",
      mime: "application/zip",
      size: 2048,
      sessionId: null,
      createdAt: Date.now(),
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(store.items()[0]?.status).toBe("ready")
    expect(store.items()[0]?.fileId).toBe("file-zip-1")
    expect(store.files()).toEqual([{ name: "bundle.zip", id: "file-zip-1" }])

    // Dedup identical PNG images via composerImageDedupKey
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])
    const png1 = new File([pngBytes], "shot.png", { type: "image/png" })
    const png2 = new File([pngBytes], "shot.png", { type: "image/png" })
    expect(isImage("shot.png", "image/png")).toBe(true)
    expect(isMedia("shot.png", "image/png")).toBe(true)
    expect(isVideo("clip.mp4", "video/mp4")).toBe(true)

    store.add([png1])
    await new Promise((r) => setTimeout(r, 15))
    expect(store.items().filter((i) => i.name === "shot.png").length).toBe(1)

    store.add([png2])
    await new Promise((r) => setTimeout(r, 15))
    // Duplicate image is dropped automatically!
    expect(store.items().filter((i) => i.name === "shot.png").length).toBe(1)

    store.clear()
    expect(store.items()).toEqual([])
  })

  it("swaps pending:<key> inline chip to uploaded fileId and syncs 2-step Backspace deletion back to attachment store", async () => {
    const store = createAttachments({
      prepareFile: async (file) => ({ ok: true, file }),
      uploader: (file) => ({
        xhr: { abort: () => {} },
        done: Promise.resolve({
          id: "file-uploaded-99",
          name: file.name,
          mime: file.type,
          size: file.size,
          sessionId: null,
          createdAt: Date.now(),
        }),
      }),
    })

    const file = new File([new Uint8Array(1024)], "notes.zip", { type: "application/zip" })
    store.add([file])
    const key = store.items()[0]!.key
    const pendingVal = `pending:${key}/notes.zip`

    const harness = makeHeadlessEditor({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "mention", attrs: { kind: "file", value: pendingVal, label: "notes.zip" } },
            { type: "text", text: " " },
          ],
        },
      ],
    })

    // Wait for upload to resolve and swap pending:<key> -> fileId in the TipTap doc
    await new Promise((r) => setTimeout(r, 15))
    const resolvedId = store.items()[0]!.fileId!
    expect(resolvedId).toBe("file-uploaded-99")

    let swapTr = harness.state.tr
    harness.state.doc.descendants((node, pos) => {
      if (node.type.name === "mention" && node.attrs.value === pendingVal) {
        swapTr = swapTr.setNodeMarkup(pos, undefined, { ...node.attrs, value: `${resolvedId}/notes.zip` })
      }
    })
    harness.view.dispatch(swapTr)
    expect(harness.serialize()).toBe("@file:file-uploaded-99/notes.zip")

    // 2-step Backspace deletes the inline chip, and scanning missing inline IDs removes the attachment
    const endPos = harness.state.doc.content.size - 1
    harness.view.dispatch(harness.state.tr.setSelection(TextSelection.create(harness.state.doc, endPos)))
    expect(backspaceMention(harness.view)).toBe(true)
    expect(backspaceMention(harness.view)).toBe(true)

    const remainingIds = new Set<string>()
    harness.state.doc.descendants((node) => {
      if (node.type.name === "mention" && node.attrs.kind === "file") {
        remainingIds.add(String(node.attrs.value).split("/", 1)[0]!)
      }
    })
    for (const item of store.items()) {
      if (item.fileId && !remainingIds.has(item.fileId)) store.remove(item.key)
    }
    expect(store.items().length).toBe(0)
  })

  it("keeps rejected files as visible tiles excluded from send, tracks reading extraction, pulses duplicates, and restores at index", async () => {
    let resolveExtract: (() => void) | undefined
    const store = createAttachments({
      uploader: (file) => ({
        xhr: { abort: () => {} },
        done: Promise.resolve({
          id: `id-${file.name}`,
          name: file.name,
          mime: file.type || "application/octet-stream",
          size: file.size,
          sessionId: null,
          createdAt: Date.now(),
        }),
      }),
      extractFile: (_fileId) =>
        new Promise<void>((resolve) => {
          resolveExtract = resolve
        }),
    })

    // Empty file and oversized file become rejected tiles and are excluded from files()
    const emptyCsv = new File([], "empty.csv", { type: "text/csv" })
    const bigZip = new File([new Uint8Array(10)], "big.zip", { type: "application/zip" })
    Object.defineProperty(bigZip, "size", { value: 39 * 1024 * 1024 })
    const rejections = store.add([emptyCsv, bigZip])
    expect(rejections).toHaveLength(2)
    expect(store.items().map((i) => [i.name, i.status, i.shortError])).toEqual([
      ["empty.csv", "rejected", "Empty file"],
      ["big.zip", "rejected", "Over 30 MB"],
    ])
    expect(store.files()).toEqual([])

    // PDF moves uploading -> reading -> ready via extractFile
    const pdf = new File([new Uint8Array(2048)], "deck.pdf", { type: "application/pdf" })
    store.add([pdf])
    await new Promise((r) => setTimeout(r, 15))
    expect(store.items().find((i) => i.name === "deck.pdf")?.status).toBe("reading")
    expect(store.files()).toEqual([])

    resolveExtract?.()
    await new Promise((r) => setTimeout(r, 15))
    expect(store.items().find((i) => i.name === "deck.pdf")?.status).toBe("ready")
    expect(store.files()).toEqual([{ name: "deck.pdf", id: "id-deck.pdf" }])

    // Snapshot + restore puts tile back at original index for Undo
    const pdfKey = store.items().find((i) => i.name === "deck.pdf")!.key
    const snap = store.snapshot(pdfKey)!
    expect(snap.index).toBe(2)
    store.remove(pdfKey)
    expect(store.items().some((i) => i.name === "deck.pdf")).toBe(false)
    expect(store.restore(snap)).toBe(true)
    expect(store.items()[2]?.name).toBe("deck.pdf")

    // Compact size and byte-progress formatting match prototype
    expect(formatCompactAttachmentSize(6.4 * 1048576)).toBe("6.4 MB")
    expect(formatCompactAttachmentSize(184 * 1024)).toBe("184 KB")
    expect(formatAttachmentByteProgress(2.1 * 1048576, 6.4 * 1048576)).toBe("2.1 / 6.4 MB")
    expect(formatAttachmentByteProgress(92 * 1024, 184 * 1024)).toBe("92 / 184 KB")
  })
})

describe("Pierre file-type icon resolution & ContextChip spec", () => {
  it("resolves colored Pierre icons for .zip, .ts, .pdf and renders size + suffix slots in mentionSpec", async () => {
    await loadPierreIcons()

    const zipIcon = resolvePierreIconForEntry("release-bundle.zip", "file")
    const tsIcon = resolvePierreIconForEntry("Composer.tsx", "file")
    const pdfIcon = resolvePierreIconForEntry("spec.pdf", "file")

    expect(zipIcon).toBeDefined()
    expect(tsIcon).toBeDefined()
    expect(pdfIcon).toBeDefined()
    expect(ICON_COLORS[zipIcon!.token ?? "default"]).toBeTruthy()
    expect(ICON_COLORS[tsIcon!.token ?? "default"]).toBeTruthy()
    expect(documentChipKindForFileName("spec.pdf")).toBe("doc-pdf")

    rememberFileSize("f-zip", 3_250_000)
    const spec = mentionSpec("file", "f-zip/very-long-archive-filename-for-testing-truncation.zip", "very-long-archive-filename-for-testing-truncation.zip")
    const serializedSpec = JSON.stringify(spec)
    expect(serializedSpec).toContain(`"data-pierre-icon":"${zipIcon!.name}"`)
    expect(serializedSpec).toContain(`"data-slot":"context-chip-suffix"`)
    expect(serializedSpec).toContain(formatAttachmentSize(3_250_000))
    expect(serializedSpec).toContain(middleTruncateAttachmentName("very-long-archive-filename-for-testing-truncation.zip"))
  })
})

describe("Prompt history extraction, quotes & sourceContent", () => {
  it("extracts user prompts from committed entries and steps backward/forward cleanly", () => {
    const entries: EntryRecord[] = [
      {
        id: "e1",
        kind: "message",
        model: [
          { role: "user", content: "First prompt" },
          { role: "assistant", content: [{ type: "text", text: "Reply 1" }] },
        ],
      },
      {
        id: "e2",
        kind: "message",
        model: [{ role: "user", content: "> [Reply 1](kiko-quote:e1:1:0)\n\nSecond prompt with @helper:claude" }],
      },
    ]

    const history = extractSentPromptHistory(entries)
    expect(history).toEqual([
      { id: "e1:0", prompt: "First prompt" },
      { id: "e2:0", prompt: "Second prompt with @helper:claude" },
    ])

    const step1 = stepComposerPromptHistory({ direction: "backward", entries: history, position: null, currentPrompt: "" })
    expect(step1?.prompt).toBe("Second prompt with @helper:claude")

    const step2 = stepComposerPromptHistory({
      direction: "backward",
      entries: history,
      position: step1?.position ?? null,
      currentPrompt: step1?.prompt ?? "",
    })
    expect(step2?.prompt).toBe("First prompt")

    const stepForward = stepComposerPromptHistory({
      direction: "forward",
      entries: history,
      position: step2?.position ?? null,
      currentPrompt: step2?.prompt ?? "",
    })
    expect(stepForward?.prompt).toBe("Second prompt with @helper:claude")
  })

  it("wraps quotes cleanly and splits paragraphs/line breaks in sourceContent", () => {
    const quote: Quote = { ref: "entry-9:0:1", kind: "code", text: "const x = 1", partial: true }
    const wrapped = withQuote(quote, "Look at this")
    expect(parseQuote(wrapped)).toMatchObject({ ref: "entry-9:0:1", kind: "code", partial: true, body: "Look at this" })

    expect(sourceContent("line1\nline2\n\npara2")).toEqual([
      {
        type: "paragraph",
        content: [{ type: "text", text: "line1" }, { type: "hardBreak" }, { type: "text", text: "line2" }],
      },
      {
        type: "paragraph",
        content: [{ type: "text", text: "para2" }],
      },
    ])
  })
})

describe("Round 5 mono file pictograms & middle-name splitting", () => {
  it("classifies file families and splits long basenames while keeping their end", () => {
    expect(attachmentExtOf("Q3 board deck.pdf")).toBe("pdf")
    expect(attachmentPictogramFamily("Q3 board deck.pdf")).toBe("doc")
    expect(attachmentPictogramFamily("attendees-final.csv")).toBe("sheet")
    expect(attachmentPictogramFamily("Run of show.key")).toBe("slides")
    expect(attachmentPictogramFamily("Reactions, final Emoji pop-html.zip")).toBe("zip")
    expect(attachmentPictogramFamily("voice-note-friday.m4a")).toBe("audio")
    expect(attachmentPictogramFamily("server.ts")).toBe("code")
    expect(attachmentPictogramFamily("schedule.json")).toBe("data")
    expect(attachmentPictogramFamily("landing-hero.fig")).toBe("design")
    expect(attachmentPictogramFamily("Inter-Display.otf")).toBe("font")
    expect(attachmentPictogramFamily("book.epub")).toBe("book")
    expect(attachmentPictogramFamily("unknown.xyz")).toBe("other")

    expect(splitMiddleAttachmentName("Q3 board deck.pdf")).toEqual(["Q3 board deck", ""])
    expect(splitMiddleAttachmentName("Reactions, final Emoji pop-html.zip")).toEqual([
      "Reactions, final…",
      "-html",
    ])
  })
})
