import { describe, expect, it } from "vitest"
import { nearestDiagramTint, themedDiagramSource } from "./diagram-source"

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

  it("maps sequence diagram rect rgb/rgba/hex/named colors to nearest Yuki tints", () => {
    const source = [
      "sequenceDiagram",
      "  autonumber",
      "  participant User",
      "  participant Kiko",
      "  participant Workspace",
      "  rect rgb(30, 58, 95)",
      "    Note over User,Kiko: Request",
      "    User->>Kiko: Create a .md with diagrams",
      "  end",
      "  rect rgb(28, 60, 40)",
      "    Note over Kiko,Workspace: Create",
      "    Kiko->>Workspace: Write diagrams-sample.md",
      "    Workspace-->>Kiko: File saved",
      "  end",
      "  rect rgb(50, 35, 80)",
      "    Note over User,Kiko: Deliver",
      "    Kiko-->>User: Share file link",
      "  end",
    ].join("\n")
    expect(themedDiagramSource(source)).toBe(
      [
        "sequenceDiagram",
        "  autonumber",
        "  participant User",
        "  participant Kiko",
        "  participant Workspace",
        "  rect var(--dg-blue)",
        "    Note over User,Kiko: Request",
        "    User->>Kiko: Create a .md with diagrams",
        "  end",
        "  rect var(--dg-aqua)",
        "    Note over Kiko,Workspace: Create",
        "    Kiko->>Workspace: Write diagrams-sample.md",
        "    Workspace-->>Kiko: File saved",
        "  end",
        "  rect var(--dg-violet)",
        "    Note over User,Kiko: Deliver",
        "    Kiko-->>User: Share file link",
        "  end",
      ].join("\n"),
    )
  })

  it("maps hex, hsl, named colors, achromatic greys, and sequence box colors", () => {
    expect(nearestDiagramTint("#1e3a5f")).toBe("blue")
    expect(nearestDiagramTint("#2e7d32")).toBe("green")
    expect(nearestDiagramTint("hsl(45, 70%, 40%)")).toBe("yellow")
    expect(nearestDiagramTint("rgba(255, 255, 255, 0.08)")).toBe("group")
    expect(nearestDiagramTint("rgb(50, 50, 50)")).toBe("group")
    expect(nearestDiagramTint("lightblue")).toBe("blue")
    expect(nearestDiagramTint("lavender")).toBe("violet")

    const withBox = [
      "sequenceDiagram",
      "  box rgb(30, 58, 95) Services",
      "    participant API",
      "  end",
      "  box Untitled Group",
      "    participant Worker",
      "  end",
    ].join("\n")
    expect(themedDiagramSource(withBox)).toBe(
      [
        "sequenceDiagram",
        "  box var(--dg-blue) Services",
        "    participant API",
        "  end",
        "  box Untitled Group",
        "    participant Worker",
        "  end",
      ].join("\n"),
    )
  })
})
