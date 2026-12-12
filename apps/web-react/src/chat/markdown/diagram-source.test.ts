import { describe, expect, it } from "vitest"
import { diagramKind, themedDiagramSource } from "./diagram-source"

describe("a diagram takes the app's theme", () => {
  it("drops the diagram's own styling and keeps the four tones", () => {
    const source = [
      "%%{init: {'theme':'forest'}}%%",
      "flowchart TD",
      "  A[Start]:::ok --> B{Cached?}:::pinky",
      "  B -->|no| C[Origin]:::fail",
      "  classDef pinky fill:#f9c,stroke:#333",
      "  style A fill:#bbf",
      "  linkStyle 0 stroke:#f00",
      "  class C,B warn",
      "  class A pinky",
    ].join("\n")
    expect(themedDiagramSource(source)).toBe(
      ["flowchart TD", "  A[Start]:::ok --> B{Cached?}", "  B -->|no| C[Origin]:::fail", "  class C,B warn"].join("\n"),
    )
  })

  it("names the kind of diagram for its card", () => {
    expect(diagramKind("flowchart LR\n A-->B")).toBe("Flowchart")
    expect(diagramKind("sequenceDiagram\n A->>B: hi")).toBe("Sequence")
    expect(diagramKind("stateDiagram-v2\n [*] --> A")).toBe("State")
  })
})
