import { describe, expect, it } from "vitest"
import { unitEndsAfter, wholeLength } from "./stream-units"

const shown = (block: string, final = false, stalled = false) => block.slice(0, wholeLength(block, final, stalled))

describe("a streaming block shows whole units only", () => {
  it("shows a paragraph a sentence at a time, never a half word", () => {
    expect(shown("Here is the quarter. EU gr")).toBe("Here is the quarter.")
    expect(shown("Here is the quar")).toBe("")
    expect(shown("It moved: EU, mostly. And then")).toBe("It moved: EU, mostly.")
  })

  it("never shows open inline markup", () => {
    expect(shown("Revenue rose. **EU grew 12%. US held")).toBe("Revenue rose.")
    expect(shown("Revenue rose. **EU grew 12%.** US held")).toBe("Revenue rose. **EU grew 12%.**")
    expect(shown("Use `npm i`. Then run `npm")).toBe("Use `npm i`.")
    expect(shown("See [the docs](https://exa")).toBe("")
  })

  it("brings a list item in with its text, never a bare bullet", () => {
    expect(shown("- EU grew 12%\n- US")).toBe("- EU grew 12%\n")
    expect(shown("- ")).toBe("")
    expect(shown("1. First step\n2. Sec")).toBe("1. First step\n")
  })

  it("shows code a line at a time and a table a row at a time once it is a table", () => {
    expect(shown("```python\ndef f(x):\n    return x")).toBe("```python\ndef f(x):\n")
    expect(shown("| Region | Revenue |\n")).toBe("")
    expect(shown("| Region | Revenue |\n| --- | --- |\n| EU | 1.8M |\n| US")).toBe("| Region | Revenue |\n| --- | --- |\n| EU | 1.8M |\n")
  })

  it("holds display math until the block closes", () => {
    expect(shown("$$\nE = mc^2\n")).toBe("")
  })

  it("lets a stalled run-on sentence through at a word boundary", () => {
    expect(shown("a long sentence with no stop yet", false, true)).toBe("a long sentence with no stop")
  })

  it("shows everything once the stream ends", () => {
    expect(shown("unfinished **bold", true)).toBe("unfinished **bold")
  })

  it("shows an OpenUI program a whole statement at a time", () => {
    const head = "```openui\nroot = Card([a, b])\na = Text(\"x\")\n"
    expect(wholeLength(head + 'b = Table([{m: "Jan", v: 4', false)).toBe(head.length)
    const multi = head + 'b = Table([\n  {m: "Jan", v: 4},\n'
    expect(wholeLength(multi, false)).toBe(head.length)
    const done = multi + "])\n"
    expect(wholeLength(done, false)).toBe(done.length)
    const quoted = head + 'c = Text("a ) ] \\" still open\n'
    expect(wholeLength(quoted, false)).toBe(head.length)
  })

  it.each(["openui-lang", "OPENUI", "visual", "json-render"])("holds partial %s data during a stall", (lang) => {
    const head = "```" + lang + "\n"
    expect(wholeLength(head + 'root = LineChart([\n  {m: "Jan", value: 4', false, true)).toBe(head.length)
  })

  it("holds incomplete tilde-fenced chart rows through a stall", () => {
    const head = "~~~~OpenUI-Lang\r\nroot = Card([line])\r\n"
    expect(shown(head + 'line = LineChart([\r\n  {m: "Jan", v: 12', false, true)).toBe(head)
  })

  it("splits a burst into the sentences and lines that landed in it", () => {
    const text = "Done. Now the next part arrives: one sentence. Another one!\n- an item\n- the last"
    expect(unitEndsAfter(text, 5)).toEqual([text.indexOf(":") + 1, text.indexOf("sentence.") + 9, text.indexOf("!") + 1, text.indexOf("\n") + 1, text.indexOf("- the") ])
  })
})
