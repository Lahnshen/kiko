// @vitest-environment happy-dom
import {
  FLOW_SHAPES,
  FLOW_TONES,
  parseFlowchart,
  resolveNodePrompt,
  validateFlowchart,
} from "@kiko/protocol/flowchart"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"
import {
  isBreakoutSegment,
  isDiagramSegment,
  serializeBreakoutSegment,
  splitOpenUISegments,
  splitPendingMarker,
} from "~/chat/markdown/splitOpenUISegments"
import { MessageBubble } from "~/chat/transcript/MessageBubble"
import { wholeLength } from "~/chat/markdown/stream-units"
import { previewKind, renderedMode } from "~/chat/composer/preview-kind"
import { parseExcalidrawFile, serializeExcalidrawScene } from "./excalidraw/scene"
import { computeFlowLayout } from "./layout/dagre-layout"
import { measureNode } from "./layout/measure"
import { buildShapeGeometry } from "./layout/shapes"
import StreamingFlowchart, { stabilizeStreamingDoc } from "./StreamingFlowchart"

const BUG_FIX_FLOW = `flow TB "Bug-Fix Workflow"
node start [pill, emerald, icon=bug] "Bug report received"
node repro [process, dusk] "Reproduce the bug" | "Write a failing test" [prompt="Show me how to write a minimal failing test"]
edge start -> repro
node check [decision, amber] "Reproduced?"
edge repro -> check
node ask [manual, clay, icon=user] "Ask reporter" | "Request steps"
edge check -> ask : "No" [tone=clay]
edge ask -.-> repro [tone=clay, loop=right]
node root [process, dusk, icon=search] "Find root cause" | "Trace to the first fault"
edge check -> root : "Yes" [tone=emerald]
node fix [process, dusk, icon=code] "Fix in code" | "Change the faulty line"
edge root -> fix
node test [subproc, sky, icon=terminal] "Run test suite"
edge fix -> test
node pass [decision, amber] "Tests pass?"
edge test -> pass
edge pass -.-> fix : "No" [tone=rose, loop=left]
node ship [pill, emerald, icon=check] "Ship the fix"
edge pass -> ship : "Yes" [tone=emerald]`

const GROUPED_SYSTEM_FLOW = `flow LR "Checkout Pipeline"
lane client [clay] "Client" {
  node ui [display, sky, icon=globe] "Checkout UI" | "Submit order"
}
group backend [dusk] "Order Service" {
  node api [card, dusk, badge="POST", status=running, meta="Timeout:2s; Retries:3"] "Create Order" | "Validate cart & idempotency"
  node db [database, sky, icon=database] "Postgres DB" | "Persist order"
  node bus [queue, lagoon, icon=queue] "Payment Queue" | "Async settlement"
  edge api -> db : "Write"
  edge api -.-> bus : "Publish" [animated]
}
node stripe [cloud, lagoon, icon=cloud] "Stripe API"
edge ui -> api : "HTTPS"
edge bus ==> stripe : "Charge"`

describe("flowchart protocol parser & streaming resilience", () => {
  it("parses full bug-fix workflow with shapes, tones, icons, subtitles, and loops", () => {
    const res = validateFlowchart(BUG_FIX_FLOW)
    expect(res.ok).toBe(true)
    expect(res.problems).toEqual([])
    expect(res.document.direction).toBe("TB")
    expect(res.document.title).toBe("Bug-Fix Workflow")
    expect(res.document.nodes).toHaveLength(9)
    expect(res.document.edges).toHaveLength(10)

    const repro = res.document.nodes.find((n) => n.id === "repro")!
    expect(repro.shape).toBe("process")
    expect(repro.tone).toBe("dusk")
    expect(repro.subtitle).toBe("Write a failing test")
    expect(repro.prompt).toBe("Show me how to write a minimal failing test")

    const loopEdge = res.document.edges.find((e) => e.from === "pass" && e.to === "fix")!
    expect(loopEdge.style).toBe("dashed")
    expect(loopEdge.tone).toBe("rose")
    expect(loopEdge.loop).toBe("left")
  })

  it("handles character-by-character streaming prefixes with zero crashes or mid-token phantom nodes", () => {
    const validIds = new Set(parseFlowchart(BUG_FIX_FLOW).nodes.map((n) => n.id))
    for (let len = 0; len <= BUG_FIX_FLOW.length; len += 3) {
      const prefix = BUG_FIX_FLOW.slice(0, len)
      const doc = parseFlowchart(prefix, { streaming: true })
      for (const node of doc.nodes) {
        expect(validIds.has(node.id)).toBe(true)
      }
      const layout = computeFlowLayout(doc)
      expect(Number.isFinite(layout.width)).toBe(true)
      expect(Number.isFinite(layout.height)).toBe(true)
      expect(layout.width).toBeGreaterThan(0)
      expect(layout.height).toBeGreaterThan(0)
    }
  })

  it("normalizes common LLM aliases and shorthand syntax gracefully", () => {
    const loose = `flowchart TD "Alias Test"
node a [start, green] "Begin"
node b [diamond, yellow] "Ready?"
node c [db, blue] "Users Store"
a -> b
b ->|Yes| c
b -.-> a : "Retry"`
    const doc = parseFlowchart(loose)
    expect(doc.direction).toBe("TB")
    expect(doc.nodes.map((n) => [n.shape, n.tone])).toEqual([
      ["pill", "emerald"],
      ["decision", "amber"],
      ["database", "sky"],
    ])
    expect(doc.edges[1]!.label).toBe("Yes")
    expect(doc.edges[1]!.tone).toBe("emerald")
    expect(doc.edges[2]!.tone).toBe("clay")
  })

  it("resolves hybrid follow-up prompts (custom LLM prompt vs graph-aware template)", () => {
    const doc = parseFlowchart(BUG_FIX_FLOW)
    const repro = doc.nodes.find((n) => n.id === "repro")!
    expect(resolveNodePrompt(doc, repro)).toBe("Show me how to write a minimal failing test")

    const pass = doc.nodes.find((n) => n.id === "pass")!
    const decisionPrompt = resolveNodePrompt(doc, pass)
    expect(decisionPrompt).toContain("Bug-Fix Workflow")
    expect(decisionPrompt).toContain("Tests pass?")
    expect(decisionPrompt).toContain("Ship the fix")
    expect(decisionPrompt).toContain("Fix in code")
  })
})

describe("21 shapes geometry, Dagre layout, and orthogonal back-edge routing", () => {
  it("builds valid SVG geometry and finite perimeter ports for every shape and tone", () => {
    for (const shape of FLOW_SHAPES) {
      const tone = FLOW_TONES[FLOW_SHAPES.indexOf(shape) % FLOW_TONES.length]!
      const measured = measureNode({
        id: `n-${shape}`,
        shape,
        tone,
        title: `Shape ${shape}`,
        subtitle: shape === "connector" ? undefined : "Subtitle detail",
        order: 0,
      })
      const geom = buildShapeGeometry(shape, measured.width, measured.height)
      expect(geom.outline.startsWith("M ")).toBe(true)
      for (const side of ["top", "right", "bottom", "left"] as const) {
        expect(Number.isFinite(geom.ports[side].x)).toBe(true)
        expect(Number.isFinite(geom.ports[side].y)).toBe(true)
      }
    }
  })

  it("routes multi-loop flowcharts with non-overlapping channels and handles groups/lanes", () => {
    const bugLayout = computeFlowLayout(parseFlowchart(BUG_FIX_FLOW))
    expect(bugLayout.nodes).toHaveLength(9)
    const backEdges = bugLayout.edges.filter((e) => e.isBackEdge)
    expect(backEdges.length).toBeGreaterThanOrEqual(2)
    for (const e of bugLayout.edges) {
      expect(e.path.startsWith("M ")).toBe(true)
    }
    // Verify back-edge from `ask` to `repro` routes around obstacles (never crossing `root`)
    const askToRepro = bugLayout.edges.find((e) => e.edge.from === "ask" && e.edge.to === "repro")!
    const rootNode = bugLayout.nodes.find((n) => n.node.id === "root")!
    for (let i = 0; i < askToRepro.points.length - 1; i++) {
      const a = askToRepro.points[i]!
      const b = askToRepro.points[i + 1]!
      if (Math.abs(a.y - b.y) < 1 && a.y >= rootNode.y && a.y <= rootNode.y + rootNode.height) {
        const lo = Math.min(a.x, b.x)
        const hi = Math.max(a.x, b.x)
        expect(hi <= rootNode.x || lo >= rootNode.x + rootNode.width).toBe(true)
      }
    }

    const sysLayout = computeFlowLayout(parseFlowchart(GROUPED_SYSTEM_FLOW))
    expect(sysLayout.groups).toHaveLength(2)
    expect(sysLayout.nodes).toHaveLength(5)
    expect(sysLayout.direction).toBe("LR")
  })
})

describe("markdown streaming fence splitting for ```flow", () => {
  it("holds partial ```flo headers and streams complete lines progressively", () => {
    expect(splitOpenUISegments("Intro\n```flo", true)).toEqual([{ kind: "prose", text: "Intro" }])

    const streamingBlock = "Intro\n```flow\nflow TB \"Demo\"\nnode a [pill] \"Start\"\n"
    const segs = splitOpenUISegments(streamingBlock, true)
    expect(segs).toHaveLength(2)
    expect(segs[1]).toEqual({
      kind: "flowchart",
      code: 'flow TB "Demo"\nnode a [pill] "Start"\n',
      open: true,
    })

    const rawFence = '```flow\nflow TB "Demo"\nnode a [pill] "Start"\nnode b [pro'
    expect(wholeLength(rawFence, false)).toBe(rawFence.lastIndexOf("\n") + 1)

    const withMeta = 'Intro\n```flow title="Deploy"\nnode a [pill] "Start"\n``'
    expect(splitOpenUISegments(withMeta, true)).toEqual([
      { kind: "prose", text: "Intro" },
      { kind: "flowchart", code: 'node a [pill] "Start"\n', open: true, meta: 'title="Deploy"' },
    ])
  })
})

describe("StreamingFlowchart React component", () => {
  it("holds a single trailing disconnected node while streaming until its edge lands, without blocking nodes-first graphs", () => {
    const oneNode = parseFlowchart('flow TB "S"\nnode a "Start"\n', { streaming: true })
    expect(stabilizeStreamingDoc(oneNode, true).nodes.map((n) => n.id)).toEqual(["a"])

    const pendingSecond = parseFlowchart('flow TB "S"\nnode a "Start"\nnode b "Next"\n', { streaming: true })
    expect(stabilizeStreamingDoc(pendingSecond, true).nodes.map((n) => n.id)).toEqual(["a"])
    expect(stabilizeStreamingDoc(pendingSecond, false).nodes.map((n) => n.id)).toEqual(["a", "b"])

    const connectedSecond = parseFlowchart('flow TB "S"\nnode a "Start"\nnode b "Next"\nedge a -> b\n', { streaming: true })
    expect(stabilizeStreamingDoc(connectedSecond, true).nodes.map((n) => n.id)).toEqual(["a", "b"])

    const pendingThird = parseFlowchart('flow TB "S"\nnode a "Start"\nnode b "Next"\nedge a -> b\nnode c "Check"\n', { streaming: true })
    expect(stabilizeStreamingDoc(pendingThird, true).nodes.map((n) => n.id)).toEqual(["a", "b"])

    const nodesFirst = parseFlowchart('flow TB "S"\nnode a "A"\nnode b "B"\nnode c "C"\n', { streaming: true })
    expect(stabilizeStreamingDoc(nodesFirst, true).nodes.map((n) => n.id)).toEqual(["a", "b", "c"])

    const emptyGroup = parseFlowchart('flow TB "S"\ngroup svc [sky] "Service" {\n', { streaming: true })
    expect(stabilizeStreamingDoc(emptyGroup, true).groups).toEqual([])
  })

  it("renders interactive nodes and sends resolved follow-up prompt on click", async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const onSend = vi.fn()
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      await act(async () => {
        root.render(createElement(StreamingFlowchart, { code: BUG_FIX_FLOW, isStreaming: false, onSend }))
      })

      expect(host.querySelector("[data-flowchart]")).not.toBeNull()
      const nodes = host.querySelectorAll("[data-node-id]")
      expect(nodes).toHaveLength(9)

      const reproBtn = host.querySelector('[data-node-id="repro"]')!
      await act(async () => {
        reproBtn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))
        reproBtn.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }))
      })
      for (const path of host.querySelectorAll('[data-layer="edges"] path')) {
        expect(path.getAttribute("stroke")).not.toContain("--yk-a-")
        expect(path.getAttribute("stroke")).not.toContain("--fc-wire-active")
      }

      await act(async () => {
        reproBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      })
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onSend).toHaveBeenCalledWith("Show me how to write a minimal failing test")

      const sourceBtn = host.querySelector('button[aria-label="Show source"]')!
      await act(async () => {
        sourceBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      })
      expect(host.textContent).toContain('flow TB "Bug-Fix Workflow"')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })
})

describe("Excalidraw scene parsing & .excalidraw file preview detection", () => {
  it("parses and round-trips .excalidraw scenes and bare element arrays", () => {
    const bare = parseExcalidrawFile('[{"type":"rectangle","id":"r1","x":0,"y":0,"width":120,"height":60}]')
    expect(bare).not.toBeNull()
    expect(bare!.elements).toHaveLength(1)

    const serialized = serializeExcalidrawScene(bare!.elements)
    const reparsed = parseExcalidrawFile(serialized)
    expect(reparsed).not.toBeNull()
    expect(reparsed!.elements).toHaveLength(1)
    expect(parseExcalidrawFile("{not valid json")).toBeNull()
  })

  it("classifies .excalidraw files for rendered Excalidraw preview mode", () => {
    expect(previewKind("architecture.excalidraw")).toBe("excalidraw")
    expect(previewKind("architecture.excalidraw", "application/json")).toBe("excalidraw")
    expect(previewKind("sketch.json", "application/vnd.excalidraw+json")).toBe("excalidraw")
    expect(renderedMode("excalidraw", null)).toBe("excalidraw")
  })
})

describe("Diagram breakout outside chat bubbles (flowchart, mermaid, excalidraw)", () => {
  it("splits mermaid (with meta) and excalidraw fences and holds partial streaming openers", () => {
    expect(splitPendingMarker("Intro\n```merm")).toEqual({ visible: "Intro\n", held: "```merm" })
    expect(splitPendingMarker("Intro\n```excal")).toEqual({ visible: "Intro\n", held: "```excal" })
    expect(splitPendingMarker("Intro\n```mermaid title=\"Auth\"")).toEqual({
      visible: "Intro\n",
      held: '```mermaid title="Auth"',
    })
    expect(splitPendingMarker("Intro\n```md")).toEqual({ visible: "Intro\n```md", held: "" })

    const mixed = [
      "Before.",
      "",
      '```mermaid title="Auth Flow"',
      "sequenceDiagram",
      "A->>B: hello",
      "```",
      "",
      "Middle.",
      "",
      '```excalidraw title="Sketch"',
      '{"type":"excalidraw","elements":[]}',
      "```",
      "",
      "After.",
    ].join("\n")

    const segs = splitOpenUISegments(mixed, false)
    expect(segs).toEqual([
      { kind: "prose", text: "Before." },
      { kind: "mermaid", code: "sequenceDiagram\nA->>B: hello", open: false, meta: 'title="Auth Flow"' },
      { kind: "prose", text: "Middle." },
      { kind: "excalidraw", code: '{"type":"excalidraw","elements":[]}', open: false, meta: 'title="Sketch"' },
      { kind: "prose", text: "After." },
    ])

    const breakout = segs.filter(isBreakoutSegment)
    expect(breakout).toHaveLength(2)
    expect(breakout.every(isDiagramSegment)).toBe(true)
    expect(serializeBreakoutSegment(breakout[0]!)).toBe(
      '```mermaid title="Auth Flow"\nsequenceDiagram\nA->>B: hello\n```',
    )
    expect(serializeBreakoutSegment(breakout[1]!)).toBe(
      '```excalidraw title="Sketch"\n{"type":"excalidraw","elements":[]}\n```',
    )
  })

  it("renders flowchart, mermaid, and excalidraw outside .tk-bubble-agent while keeping prose inside bubbles", async () => {
    const renderedCalls: string[] = []
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    const body = [
      "Intro prose.",
      "",
      "```flow",
      'flow TB "Demo"',
      'node a [pill, emerald] "Start"',
      "```",
      "",
      "```mermaid",
      "graph TD",
      "A --> B",
      "```",
      "",
      "```excalidraw",
      '[{"type":"rectangle","x":0,"y":0,"width":100,"height":50}]',
      "```",
      "",
      "Outro prose.",
    ].join("\n")

    try {
      await act(async () => {
        root.render(
          createElement(MessageBubble, {
            role: "assistant",
            text: body,
            isStreaming: false,
            renderMarkdown: ({ content }) => {
              renderedCalls.push(content)
              return createElement("div", { "data-md-rendered": content.split("\n")[0] }, content)
            },
          }),
        )
      })

      const bubbles = host.querySelectorAll("[data-agent-message-bubble]")
      expect(bubbles).toHaveLength(2)
      expect(bubbles[0]!.textContent).toContain("Intro prose.")
      expect(bubbles[1]!.textContent).toContain("Outro prose.")

      const flowOut = host.querySelector('[data-breakout-visual="flowchart"]')
      const mermaidOut = host.querySelector('[data-breakout-visual="mermaid"]')
      const excalOut = host.querySelector('[data-breakout-visual="excalidraw"]')
      expect(flowOut).not.toBeNull()
      expect(mermaidOut).not.toBeNull()
      expect(excalOut).not.toBeNull()

      // None of the diagram breakouts live inside a chat bubble
      expect(flowOut!.closest("[data-agent-message-bubble]")).toBeNull()
      expect(mermaidOut!.closest("[data-agent-message-bubble]")).toBeNull()
      expect(excalOut!.closest("[data-agent-message-bubble]")).toBeNull()

      // Reconstructed fences preserve exact language (never rewritten to openui)
      expect(renderedCalls.some((c) => c.startsWith("```flow\n"))).toBe(true)
      expect(renderedCalls.some((c) => c.startsWith("```mermaid\n"))).toBe(true)
      expect(renderedCalls.some((c) => c.startsWith("```excalidraw\n"))).toBe(true)
      expect(renderedCalls.some((c) => c.startsWith("```openui"))).toBe(false)
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  it("parses compact arrows without creating phantom nodes", () => {
    const doc = parseFlowchart(["flow TB", "a-.->b", "c-->d"].join("\n"))
    expect(doc.nodes.map((n) => n.id)).toEqual(["a", "b", "c", "d"])
    expect(doc.edges).toHaveLength(2)
    expect(doc.edges[0]).toMatchObject({ from: "a", to: "b", style: "dashed" })
    expect(doc.edges[1]).toMatchObject({ from: "c", to: "d", style: "solid" })
  })

  it("keeps top-level nodes outside a group even when referenced first by an in-group edge", () => {
    const doc = parseFlowchart(
      [
        "flow TB",
        'group order "Order Service" {',
        '  node api "API"',
        "  edge api -> payment",
        "}",
        'node payment "Payment provider"',
      ].join("\n"),
    )
    const api = doc.nodes.find((n) => n.id === "api")
    const payment = doc.nodes.find((n) => n.id === "payment")
    expect(api?.groupId).toBe("order")
    expect(payment?.groupId).toBeUndefined()
  })

  it("routes parallel forward edges onto distinct lanes so labels do not overlap", () => {
    const doc = parseFlowchart(
      [
        "flow TB",
        'node check [decision] "Check"',
        'node log "Log result"',
        'edge check -> log : "Yes"',
        'edge check -> log : "No"',
      ].join("\n"),
    )
    const layout = computeFlowLayout(doc)
    expect(layout.edges).toHaveLength(2)
    const [first, second] = layout.edges
    expect(first?.labelPosition).toBeDefined()
    expect(second?.labelPosition).toBeDefined()
    const dx = Math.abs(first!.labelPosition!.x - second!.labelPosition!.x)
    const dy = Math.abs(first!.labelPosition!.y - second!.labelPosition!.y)
    expect(dx + dy).toBeGreaterThan(10)
  })
})
