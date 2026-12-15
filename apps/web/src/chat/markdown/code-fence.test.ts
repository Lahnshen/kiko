import { describe, expect, it } from "vitest"
import { isClosedCodeFence } from "./code-fence"

const at = (text: string, from: number) => ({ position: { start: { offset: from }, end: { offset: text.length } } })

describe("isClosedCodeFence", () => {
  it("tells a closed fence from one still streaming", () => {
    const open = "```mermaid\ngraph TD\nA --> B"
    expect(isClosedCodeFence(at(open, 0), open, "graph TD\nA --> B")).toBe(false)
    const closed = `${open}\n\`\`\``
    expect(isClosedCodeFence(at(closed, 0), closed, "graph TD\nA --> B\n")).toBe(true)
  })

  it("does not take the next outer fence for a quoted fence's closer", () => {
    const body = "> ```mermaid\n> graph TD\n>   A --> B"
    const outer = `${body}\n\`\`\``
    expect(isClosedCodeFence(at(outer, 2), outer, "graph TD\n  A --> B")).toBe(false)
    const quoted = `${body}\n> \`\`\``
    expect(isClosedCodeFence(at(quoted, 2), quoted, "graph TD\n  A --> B\n")).toBe(true)
  })
})
