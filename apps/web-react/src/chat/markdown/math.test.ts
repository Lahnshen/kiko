import { describe, expect, it } from "vitest"
import { escapeCurrency } from "./math"

describe("money is not math", () => {
  it("escapes dollar amounts and leaves math and code alone", () => {
    expect(escapeCurrency("about $19.1M, with the US at $8.1M.")).toBe("about \\$19.1M, with the US at \\$8.1M.")
    expect(escapeCurrency("costs $5")).toBe("costs \\$5")
    expect(escapeCurrency("where $2x$ and $x^2$")).toBe("where $2x$ and $x^2$")
    expect(escapeCurrency("run `echo $1 $2` now")).toBe("run `echo $1 $2` now")
    expect(escapeCurrency("```sh\nexport A=$1 B=$2\n```")).toBe("```sh\nexport A=$1 B=$2\n```")
    expect(escapeCurrency("already \\$5")).toBe("already \\$5")
  })
})
