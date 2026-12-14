import { describe, expect, it } from "vitest"
import { matchBrandLogo } from "./explore-shared"

describe("matchBrandLogo", () => {
  it("matches exact brands and compound slugs without substring false positives", () => {
    expect(matchBrandLogo("github")?.src).toContain("github")
    expect(matchBrandLogo("Linear")?.src).toContain("linear")
    expect(matchBrandLogo("composio:slack")?.src).toContain("slack")
    expect(matchBrandLogo("io.github.linear/linear")?.src).toContain("linear")
    expect(matchBrandLogo("x")?.src).toContain("simple-icons_x.svg")
    expect(matchBrandLogo("twitter")?.src).toContain("simple-icons_x.svg")
    expect(matchBrandLogo("google-calendar")?.src).toContain("google-calendar")
  })

  it("never maps unrelated apps containing the letter x to the X logo", () => {
    for (const slug of ["docx", "xlsx", "pptx", "excalidraw", "box", "dropbox", "mixpanel", "context7", "convex", "expense"]) {
      expect(matchBrandLogo(slug)).toBeNull()
    }
  })

  it("never maps unrelated apps containing drive or calendar substrings to Google logos", () => {
    expect(matchBrandLogo("pipedrive")).toBeNull()
    expect(matchBrandLogo("onedrive")).toBeNull()
    expect(matchBrandLogo("cal-com")).toBeNull()
  })
})
