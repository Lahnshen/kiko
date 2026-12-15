/// <reference types="bun" />
import { afterEach, describe, expect, it } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  closeLightbox,
  getLightboxOpening,
  isLightboxOpen,
  openLightbox,
} from "~/chat/lightbox-state"
import { decodeText, maskFrontmatter, parseDelimited } from "~/chat/preview-read"
import {
  authorOf,
  clearQuote,
  excerpt,
  parseQuote,
  quoteFor,
  replyToMessage,
  scrollToQuotedMessage,
  setQuote,
  withQuote,
  type Quote,
} from "~/chat/quote"
import { lightboxFailureMessage } from "~/chat/transcript/Lightbox"
import { ReplyBar } from "./Composer"

afterEach(() => {
  closeLightbox()
  clearQuote("test-session")
})

describe("lightbox-state shared store", () => {
  it("opens, guards against concurrent opens, wraps index, and revokes owned blob URLs on close", () => {
    expect(isLightboxOpen()).toBe(false)
    expect(getLightboxOpening()).toBeUndefined()
    expect(openLightbox([], 0)).toBe(false)

    const revoked: string[] = []
    const originalRevoke = URL.revokeObjectURL
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url)
    }

    try {
      const items = [
        { id: "img-1", name: "hero.png", src: "blob:https://kiko.local/1", size: 4096, mime: "image/png" },
        {
          id: "vid-1",
          name: "clip.mp4",
          src: "blob:https://kiko.local/2",
          size: 8192,
          mime: "video/mp4",
          revokeOnClose: true,
        },
      ] as const

      expect(openLightbox(items, 1, null)).toBe(true)
      expect(isLightboxOpen()).toBe(true)
      expect(getLightboxOpening()?.index).toBe(1)
      expect(getLightboxOpening()?.items[0]?.size).toBe(4096)

      // Second open while already open is ignored
      expect(openLightbox(items, 0, null)).toBe(false)
      expect(getLightboxOpening()?.index).toBe(1)

      closeLightbox()
      expect(isLightboxOpen()).toBe(false)
      expect(getLightboxOpening()).toBeUndefined()
      // Only items marked revokeOnClose with blob: URLs are revoked
      expect(revoked).toEqual(["blob:https://kiko.local/2"])
    } finally {
      URL.revokeObjectURL = originalRevoke
    }
  })
})

describe("preview-read & lightboxFailureMessage", () => {
  it("decodes UTF-8 text, rejects binary NUL bytes, masks YAML frontmatter, and parses CSV/TSV", () => {
    const utf8 = new TextEncoder().encode("hello world\nline 2")
    expect(decodeText(utf8)).toEqual({ text: "hello world\nline 2", truncated: false })

    const binary = new Uint8Array([0x89, 0x50, 0x00, 0x47])
    expect(() => decodeText(binary)).toThrow(/binary data/)

    const md = "---\ntitle: Spec\n---\n# Heading"
    expect(maskFrontmatter(md)).toContain("# Heading")
    expect(maskFrontmatter(md).split("\n").length).toBe(md.split("\n").length)

    const csv = 'name,note\n"Alice","hello, ""world"""\nBob,ok'
    expect(parseDelimited(csv, ",")).toEqual({
      rows: [
        ["name", "note"],
        ["Alice", 'hello, "world"'],
        ["Bob", "ok"],
      ],
      truncated: false,
    })

    const tsv = "col1\tcol2\n10\t20"
    expect(parseDelimited(tsv, "\t")).toEqual({
      rows: [
        ["col1", "col2"],
        ["10", "20"],
      ],
      truncated: false,
    })
  })

  it("produces kind-specific friendly failure messages matching apps/web", () => {
    expect(lightboxFailureMessage("demo.mp4", false)).toContain("Video unavailable")
    expect(lightboxFailureMessage("demo.mp4", true)).toContain("video can’t be played")
    expect(lightboxFailureMessage("voice.mp3")).toContain("audio can’t be played")
    expect(lightboxFailureMessage("spec.pdf")).toContain("PDF unavailable")
    expect(lightboxFailureMessage("photo.png", true)).toContain("isn’t a valid image")
    expect(lightboxFailureMessage("photo.png", false)).toContain("Image unavailable")
    expect(lightboxFailureMessage("notes.docx")).toContain("Document unavailable")
  })
})

describe("quote.ts helpers (excerpt, withQuote, parseQuote, scrollToQuotedMessage, replyToMessage)", () => {
  it("formats excerpts and roundtrips quotes with kind, author, brackets, and partial flags", () => {
    const long = "word ".repeat(50)
    const cut = excerpt(long)
    expect(cut.endsWith("…")).toBe(true)
    expect(cut.length).toBeLessThanOrEqual(141)

    const quote: Quote = {
      ref: "fx-1:0:0",
      kind: "code",
      author: "Claude",
      text: "const [x] = parse(input)\nreturn x",
      partial: true,
    }
    const wire = withQuote(quote, "Can we simplify this?")
    const parsed = parseQuote(wire)
    expect(parsed).toEqual({
      ref: "fx-1:0:0",
      excerpt: "const [x] = parse(input) return x",
      body: "Can we simplify this?",
      kind: "code",
      partial: true,
    })
    expect(authorOf("fx-1:0:0")).toBe("Yuki")
    expect(authorOf("fx-1:0")).toBe("You")
  })

  it("scrolls to and briefly highlights the matching [data-timeline-column] [data-ref] bubble", async () => {
    const added: string[] = []
    const removed: string[] = []
    let scrollArgs: ScrollIntoViewOptions | undefined

    const fakeTarget = {
      scrollIntoView: (opts: ScrollIntoViewOptions) => {
        scrollArgs = opts
      },
      classList: {
        add: (...cls: string[]) => added.push(...cls),
        remove: (...cls: string[]) => removed.push(...cls),
      },
    } as unknown as HTMLElement

    let queriedSelector = ""
    const originalDoc = globalThis.document
    ;(globalThis as unknown as { document: unknown }).document = {
      querySelector: (selector: string) => {
        queriedSelector = selector
        return selector.includes("fx-42:0:0") ? fakeTarget : null
      },
    }

    try {
      expect(scrollToQuotedMessage("missing")).toBe(false)
      expect(scrollToQuotedMessage("fx-42:0:0")).toBe(true)
      expect(queriedSelector).toContain("[data-timeline-column]")
      expect(queriedSelector).toContain('data-ref="fx-42:0:0"')
      expect(scrollArgs).toEqual({ behavior: "smooth", block: "center" })
      expect(added).toContain("tk-quote-flash")
      expect(added).not.toContain("ring-2")
      expect(added).not.toContain("ring-fill-accent")
    } finally {
      ;(globalThis as unknown as { document: unknown }).document = originalDoc
    }
  })

  it("sets quote and schedules composer focus in replyToMessage", () => {
    let focused = false
    const originalDoc = globalThis.document
    const originalRaf = globalThis.requestAnimationFrame
    ;(globalThis as unknown as { document: unknown }).document = {
      querySelector: () => ({
        focus: () => {
          focused = true
        },
      }),
    }
    ;(globalThis as unknown as { requestAnimationFrame: (cb: () => void) => number }).requestAnimationFrame = (cb) => {
      cb()
      return 1
    }

    try {
      replyToMessage("test-session", { ref: "fx-2:0", text: "Hello there", author: "You" })
      expect(quoteFor("test-session")).toEqual({ ref: "fx-2:0", text: "Hello there", author: "You" })
      expect(focused).toBe(true)
    } finally {
      ;(globalThis as unknown as { document: unknown }).document = originalDoc
      ;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = originalRaf
    }
  })
})

describe("ReplyBar rendering", () => {
  it("renders nothing when no quote is active and renders accent bar, jump button, excerpt, and cancel button when active", () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(ReplyBar, { sessionId: "test-session", onCancel: () => {} }),
    )
    expect(emptyHtml).toBe("")

    setQuote("test-session", {
      ref: "fx-7:0:0",
      author: "Yuki",
      text: "Check the latency metrics before rollout.",
    })
    const html = renderToStaticMarkup(
      createElement(ReplyBar, { sessionId: "test-session", onCancel: () => {} }),
    )
    expect(html).toContain("data-reply-bar")
    expect(html).toContain('aria-label="Jump to quoted message from Yuki"')
    expect(html).toContain('aria-label="Cancel reply"')
    expect(html).toContain(">Yuki<")
    expect(html).toContain("Check the latency metrics before rollout.")
  })
})
