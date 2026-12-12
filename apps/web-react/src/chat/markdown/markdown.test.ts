import { describe, expect, it } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { AiryStreamingText } from "./AiryStreamingText"
import { ChatMarkdown } from "./ChatMarkdown"
import {
  createIncrementalBlockSplitter,
  FOG_SLICE,
  FOG_SPAN,
  fogSlices,
  playoutAt,
  playoutDone,
  splitOpenUISegments,
  splitPendingMarker,
  stepPlayout,
  type PlayoutState,
} from "./splitOpenUISegments"

describe("splitPendingMarker", () => {
  it("holds bare markdown openers and partial openui fence headers while streaming", () => {
    expect(splitPendingMarker("Intro line\n```")).toEqual({ visible: "Intro line\n", held: "```" })
    expect(splitPendingMarker("Intro line\n```open")).toEqual({ visible: "Intro line\n", held: "```open" })
    expect(splitPendingMarker("Intro line\n```openui")).toEqual({ visible: "Intro line\n", held: "```openui" })
    expect(splitPendingMarker("Intro line\n```openui-lang")).toEqual({ visible: "Intro line\n", held: "```openui-lang" })
    expect(splitPendingMarker("Intro line\n##")).toEqual({ visible: "Intro line\n", held: "##" })
    expect(splitPendingMarker("Intro line\n-")).toEqual({ visible: "Intro line\n", held: "-" })
    expect(splitPendingMarker("Intro line\n+")).toEqual({ visible: "Intro line\n", held: "+" })
    expect(splitPendingMarker("Intro line\n>")).toEqual({ visible: "Intro line\n", held: ">" })
    expect(splitPendingMarker("Intro line\n1.")).toEqual({ visible: "Intro line\n", held: "1." })
    expect(splitPendingMarker("Intro line\n12)")).toEqual({ visible: "Intro line\n", held: "12)" })
  })

  it("releases lines once real content arrives", () => {
    expect(splitPendingMarker("Intro line\n## Heading")).toEqual({ visible: "Intro line\n## Heading", held: "" })
    expect(splitPendingMarker("Intro line\n- item")).toEqual({ visible: "Intro line\n- item", held: "" })
    expect(splitPendingMarker("Intro line\n")).toEqual({ visible: "Intro line\n", held: "" })
  })
})

describe("splitOpenUISegments", () => {
  it("returns an empty array for empty input", () => {
    expect(splitOpenUISegments("", false)).toEqual([])
    expect(splitOpenUISegments("", true)).toEqual([])
  })

  it("splits mixed prose + openui + prose cleanly", () => {
    const raw = [
      "Added both cities.",
      "",
      "```openui",
      'root = Card([h], "Hubs")',
      'h = HeroMetric("Tax", "€24,000")',
      "```",
      "",
      "Hand check: €120,000 × 20% = €24,000.",
    ].join("\n")

    expect(splitOpenUISegments(raw, false)).toEqual([
      { kind: "prose", text: "Added both cities." },
      { kind: "openui", code: 'root = Card([h], "Hubs")\nh = HeroMetric("Tax", "€24,000")', open: false },
      { kind: "prose", text: "Hand check: €120,000 × 20% = €24,000." },
    ])
  })

  it("supports multiple openui blocks and openui-lang tag", () => {
    const raw = [
      "First.",
      "```openui-lang",
      "a = Metric(1)",
      "```",
      "Middle.",
      "```openui",
      "b = Metric(2)",
      "```",
      "Last.",
    ].join("\n")

    expect(splitOpenUISegments(raw, false)).toEqual([
      { kind: "prose", text: "First." },
      { kind: "openui", code: "a = Metric(1)", open: false },
      { kind: "prose", text: "Middle." },
      { kind: "openui", code: "b = Metric(2)", open: false },
      { kind: "prose", text: "Last." },
    ])
  })

  it("holds partial openui fence openers and closing backticks while streaming", () => {
    expect(splitOpenUISegments("Intro text.\n\n```open", true)).toEqual([{ kind: "prose", text: "Intro text." }])
    expect(splitOpenUISegments("Intro text.\n\n```openui-", true)).toEqual([{ kind: "prose", text: "Intro text." }])
    expect(splitOpenUISegments("Intro text.\n\n``` openui", true)).toEqual([{ kind: "prose", text: "Intro text." }])
    expect(splitOpenUISegments("Intro text.\n\n   ```openui-lang", true)).toEqual([
      { kind: "prose", text: "Intro text." },
    ])
    expect(splitOpenUISegments("Intro text.\n\n`````openui\nroot = Card([h])\n````", true)).toEqual([
      { kind: "prose", text: "Intro text." },
      { kind: "openui", code: "root = Card([h])", open: true },
    ])
    expect(splitOpenUISegments("```openui\nroot = Card([h])\n``", true)).toEqual([
      { kind: "openui", code: "root = Card([h])", open: true },
    ])
  })

  it("marks an unclosed openui block as open while streaming and closed once settled", () => {
    const raw = "```openui\nroot = Card([h])"
    expect(splitOpenUISegments(raw, true)).toEqual([{ kind: "openui", code: "root = Card([h])", open: true }])
    expect(splitOpenUISegments(raw, false)).toEqual([{ kind: "openui", code: "root = Card([h])", open: false }])
  })

  it("handles CRLF line endings cleanly", () => {
    const raw = "Intro.\r\n\r\n```openui\r\nroot = Card([h])\r\n```\r\n\r\nOutro."
    expect(splitOpenUISegments(raw, false)).toEqual([
      { kind: "prose", text: "Intro." },
      { kind: "openui", code: "root = Card([h])", open: false },
      { kind: "prose", text: "Outro." },
    ])
  })

  it("keeps regular code fences and nested openui examples inside prose untouched", () => {
    const regular = "Run this:\n\n```ts\nconst x = 1\n```"
    expect(splitOpenUISegments(regular, false)).toEqual([{ kind: "prose", text: regular }])

    const nested = "Example:\n\n````markdown\n```openui\nroot = Card([])\n```\n````"
    expect(splitOpenUISegments(nested, false)).toEqual([{ kind: "prose", text: nested }])
  })
})

describe("createIncrementalBlockSplitter", () => {
  const stream = (text: string, step = 3) => {
    const splitter = createIncrementalBlockSplitter()
    const seen: (readonly string[])[] = []
    for (let end = step; end < text.length + step; end += step) {
      seen.push(splitter.push(text.slice(0, end)))
    }
    return { splitter, seen, last: seen.at(-1)! }
  }

  it("seals blocks when the next block starts and round-trips to the exact source text", () => {
    const text = "First paragraph.\n\nSecond paragraph.\n\nThird."
    const { last } = stream(text)
    expect(last).toEqual(["First paragraph.\n\n", "Second paragraph.\n\n", "Third."])
    expect(last.join("")).toBe(text)
  })

  it("never mutates or splits an already-sealed block as tokens arrive", () => {
    const text =
      "# Setup: `bun` **now**\n\nBody one.\n\n# Setup: `bun` **now**\n\n[ref]: https://example.com\n\n★ Insight ─────\ninside\n\nstill inside\n─────\n\nEnd.\n"
    const { seen } = stream(text, 1)
    for (let index = 1; index < seen.length; index++) {
      const before = seen[index - 1]!
      const after = seen[index]!
      expect(after.length).toBeGreaterThanOrEqual(before.length)
      expect(after.slice(0, before.length - 1)).toEqual(before.slice(0, -1))
    }
    expect(seen.at(-1)!.join("")).toBe(text)
    expect(seen.at(-1)).toContain("★ Insight ─────\ninside\n\nstill inside\n─────\n\n")
  })

  it("keeps code fences, loose lists, raw HTML, and container directives whole across blank lines", () => {
    expect(stream("```ts\nconst a = 1\n\nconst b = 2\n```\n\nAfter.\n").last).toEqual([
      "```ts\nconst a = 1\n\nconst b = 2\n```\n\n",
      "After.\n",
    ])
    expect(stream("- one\n\n- two\n\n  more\n\nAfter.\n").last).toEqual([
      "- one\n\n- two\n\n  more\n\n",
      "After.\n",
    ])
    expect(stream("<details>\n<summary>S</summary>\n\nHidden.\n\n</details>\n\nAfter.\n").last).toEqual([
      "<details>\n<summary>S</summary>\n\nHidden.\n\n</details>\n\n",
      "After.\n",
    ])
    expect(stream(":::note\nline one\n\nline two\n:::\n\nAfter.\n").last).toEqual([
      ":::note\nline one\n\nline two\n:::\n\n",
      "After.\n",
    ])
  })

  it("does not seal early on an undecided line that could become a list marker", () => {
    const splitter = createIncrementalBlockSplitter()
    expect(splitter.push("- one\n\n2")).toEqual(["- one\n\n2"])
    expect(splitter.push("- one\n\n2. two\n")).toEqual(["- one\n\n2. two\n"])
  })

  it("resets and bumps generation when text stops extending the sealed prefix", () => {
    const splitter = createIncrementalBlockSplitter()
    splitter.push("One.\n\nTwo.\n")
    expect(splitter.generation()).toBe(0)
    expect(splitter.push("Rewritten.\n\nTwo.\n")).toEqual(["Rewritten.\n\n", "Two.\n"])
    expect(splitter.generation()).toBe(1)
  })
})

describe("stepPlayout", () => {
  const run = (
    state: PlayoutState,
    input: { total: number; ended: boolean; reduced?: boolean },
    ms: number,
    frame = 16,
  ) => {
    let next = state
    for (let at = 0; at < ms; at += frame) {
      next = stepPlayout(next, { reduced: false, ...input }, frame)
    }
    return next
  }

  it("reveals the first character immediately once text arrives", () => {
    expect(stepPlayout(playoutAt(0), { total: 40, ended: false, reduced: false }, 0).front).toBe(1)
    expect(stepPlayout(playoutAt(0), { total: 0, ended: false, reduced: false }, 16).front).toBe(0)
  })

  it("paces advance speed by backlog between 45 and 2200 cps", () => {
    expect(stepPlayout(playoutAt(100), { total: 102, ended: false, reduced: false }, 1000).front).toBe(102)
    expect(stepPlayout(playoutAt(100), { total: 110, ended: false, reduced: false }, 100).front).toBeCloseTo(104.5)
    expect(stepPlayout(playoutAt(0), { total: 100_000, ended: false, reduced: false }, 100).front).toBeCloseTo(220)
    expect(stepPlayout(playoutAt(0), { total: 240, ended: false, reduced: false }, 16).front).toBeCloseTo(16)
  })

  it("advances monotonically and keeps the fog span bounded by FOG_SPAN", () => {
    let state = playoutAt(0)
    let total = 0
    for (let frame = 0; frame < 400; frame++) {
      if (frame < 200 && frame % 3 === 0) total += 11
      const next = stepPlayout(state, { total, ended: frame >= 200, reduced: false }, 16)
      expect(next.front).toBeGreaterThanOrEqual(state.front)
      expect(next.tail).toBeGreaterThanOrEqual(state.tail)
      expect(next.tail).toBeLessThanOrEqual(next.front)
      expect(next.front - next.tail).toBeLessThanOrEqual(FOG_SPAN)
      state = next
    }
    expect(playoutDone(state, total)).toBe(true)
  })

  it("drains remaining backlog and clears fog within 280ms when streaming ends", () => {
    const streaming = run(playoutAt(0), { total: 3000, ended: false }, 160)
    expect(streaming.front).toBeLessThan(3000)

    const justEnded = stepPlayout(streaming, { total: 3000, ended: true, reduced: false }, 16)
    expect(justEnded.front).toBeLessThan(3000)

    const done = run(streaming, { total: 3000, ended: true }, 296)
    expect(playoutDone(done, 3000)).toBe(true)
    expect(done.resolving).toBe(false)
  })

  it("clears fog on a paused stream after idle grace and holds front while clearing", () => {
    const caught = run(playoutAt(0), { total: 30, ended: false }, 1200)
    expect(caught.front).toBe(30)
    expect(caught.tail).toBe(30)

    const paused = run(playoutAt(0), { total: 30, ended: false }, 800)
    expect(paused.resolving).toBe(true)

    const held = stepPlayout(paused, { total: 90, ended: false, reduced: false }, 16)
    expect(held.front).toBe(30)
    expect(held.fog).toBeLessThan(paused.fog)
  })

  it("reveals full chunks immediately under reduced motion and resolves cleanly", () => {
    const chunk = stepPlayout(playoutAt(10), { total: 400, ended: false, reduced: true }, 16)
    expect(chunk.front).toBe(400)
    expect(chunk.tail).toBe(10)
    expect(chunk.resolving).toBe(true)
    expect(playoutDone(run(chunk, { total: 400, ended: false, reduced: true }, 220), 400)).toBe(true)
  })
})

describe("fogSlices", () => {
  it("splits settled prefix and four FOG_SLICE slots up to front", () => {
    expect(FOG_SLICE).toBe(6)
    expect(FOG_SPAN).toBe(24)

    const value = "abcdefghijklmnopqrstuvwxyz0123456789"
    const cut = fogSlices(value, 0, 30, 6)
    expect(cut.prefix).toBe("abcdef")
    expect(cut.slots).toEqual(["ghijkl", "mnopqr", "stuvwx", "yz0123"])
    expect(cut.prefix + cut.slots.join("")).toBe(value.slice(0, 30))
  })

  it("slices a leaf relative to its document start offset", () => {
    expect(fogSlices("hello", 100, 103, 80)).toEqual({ prefix: "", slots: ["", "", "", "hel"] })
    expect(fogSlices("hello", 100, 120, 96)).toEqual({ prefix: "", slots: ["he", "llo", "", ""] })
    expect(fogSlices("hello", 100, 90, 80)).toEqual({ prefix: "", slots: ["", "", "", ""] })
    expect(fogSlices("hello", 100, 200, 200)).toEqual({ prefix: "hello", slots: ["", "", "", ""] })
  })

  it("never splits surrogate pairs, skin-tone modifiers, ZWJ emoji, or combining marks", () => {
    const samples = ["ab👍🏽cd", "hi👨‍👩‍👧‍👦end", "cafe\u0301!"]
    for (const value of samples) {
      for (let front = 0; front <= value.length; front++) {
        for (let tail = 0; tail <= front; tail += 2) {
          const cut = fogSlices(value, 0, front, tail)
          for (const piece of [cut.prefix, ...cut.slots]) {
            expect(piece).toBe(piece.toWellFormed())
          }
          expect(cut.prefix + cut.slots.join("")).toBe(value.slice(0, (cut.prefix + cut.slots.join("")).length))
        }
      }
    }
  })
})


describe("ChatMarkdown & AiryStreamingText rendering", () => {
  it("renders zero fog spans when settled", () => {
    const html = renderToStaticMarkup(createElement(AiryStreamingText, { text: "Settled text.", isStreaming: false }))
    expect(html).toBe("Settled text.")
    expect(html).not.toContain("tk-fog-slot")
  })

  it("renders GFM tables, code blocks, safe links, Kiko chips, citations, and OpenUI slots", () => {
    const citationHref =
      "t3-citation://v1/env-1/thr-42/msg-7?text=quoted+fact&start=0&end=11&prefix=&suffix="
    const markdown = [
      "Visit [Docs](https://example.com), [Unsafe](javascript:alert(1)), [Spec](tock-file:file-9), [Thread](tock-thread:thr-9), and [Assistant quote](" +
        citationHref +
        ").",
      "",
      "| Col A | Col B |",
      "| ----- | ----- |",
      "| 1     | 2     |",
      "",
      "```ts",
      "const ok = true",
      "```",
      "",
      "```openui",
      'root = Card([], "Demo")',
      "```",
    ].join("\n")

    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        text: markdown,
        isStreaming: false,
        renderOpenUI: (code, streaming, index) =>
          createElement("div", { "data-openui-test": `${index}:${streaming}` }, code),
      }),
    )

    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).not.toContain("javascript:")
    expect(html).toContain("/api/files/file-9")
    expect(html).toContain("/c/thr-9")
    expect(html).toContain("quoted fact")
    expect(html).toContain("<table>")
    expect(html).toContain("chat-markdown-codeblock")
    expect(html).toContain('data-language="ts"')
    expect(html).toContain('data-openui-test="0:false"')
  })

  it("renders collapsible fallback card when renderOpenUI is omitted", () => {
    const openHtml = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        text: "```openui\nroot = Card([])",
        isStreaming: true,
      }),
    )
    expect(openHtml).toContain("Generating interactive visual")

    const closedHtml = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        text: "```openui\nroot = Card([])\n```",
        isStreaming: false,
      }),
    )
    expect(closedHtml).toContain("Interactive visual")
  })

  it("applies the rehype fog transform cleanly while streaming", () => {
    const html = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        text: "Hello **world**",
        isStreaming: true,
      }),
    )
    expect(html).toContain("<strong>")
    expect(html).not.toContain("data-tk-fog-start")
    expect(html).not.toContain("data-tk-fog-total")
  })
})
