// @vitest-environment happy-dom
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"
import { ChatMarkdown } from "~/chat/markdown/ChatMarkdown"
import { MessageBubble } from "./MessageBubble"
import { enterParts, installRowGlide, openBubble } from "./stream-motion"

describe("deterministic streaming motion & multi-segment stability", () => {
  it("keeps prose-0 DOM identity intact and scopes data-air strictly to the actively streaming prose bubble", async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)

    const renderMd = ({ content }: { readonly content: string }) =>
      createElement("div", { className: "chat-markdown" }, content)

    try {
      // Phase 1: Initial prose streaming (no visual yet)
      await act(async () => {
        root.render(
          createElement(MessageBubble, {
            role: "assistant",
            text: "Here is a fuller version.\n\n",
            isStreaming: true,
            renderMarkdown: renderMd,
          }),
        )
      })

      const outerBefore = host.querySelector('[data-side="agent"]')!
      const prose0Before = host.querySelector("[data-agent-message-bubble]")!
      expect(outerBefore.getAttribute("data-air")).toBeNull()
      expect(prose0Before.getAttribute("data-air")).toBe("on")

      // Phase 2: OpenUI visual starts streaming below prose-0
      await act(async () => {
        root.render(
          createElement(MessageBubble, {
            role: "assistant",
            text: 'Here is a fuller version.\n\n```openui\nroot = Card([h], "Shopping")\n',
            isStreaming: true,
            renderMarkdown: renderMd,
          }),
        )
      })

      const prose0DuringVisual = host.querySelector("[data-agent-message-bubble]")!
      const visualEl = host.querySelector('[data-breakout-visual="openui"]')!
      // Exact same DOM node — zero unmount/remount flicker
      expect(prose0DuringVisual).toBe(prose0Before)
      // prose-0 is no longer masked while visual grows; visual has no data-air mask
      expect(prose0DuringVisual.getAttribute("data-air")).toBeNull()
      expect(visualEl.getAttribute("data-air")).toBeNull()
      expect(outerBefore.getAttribute("data-air")).toBeNull()

      // Phase 3: Visual closes, trailing prose-2 starts streaming
      await act(async () => {
        root.render(
          createElement(MessageBubble, {
            role: "assistant",
            text: 'Here is a fuller version.\n\n```openui\nroot = Card([h], "Shopping")\n```\n\nWhat is new:',
            isStreaming: true,
            renderMarkdown: renderMd,
          }),
        )
      })

      const bubbles = host.querySelectorAll("[data-agent-message-bubble]")
      expect(bubbles).toHaveLength(2)
      expect(bubbles[0]).toBe(prose0Before)
      // Only the trailing active prose bubble carries data-air="on"
      expect(bubbles[0]!.getAttribute("data-air")).toBeNull()
      expect(bubbles[1]!.getAttribute("data-air")).toBe("on")
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  it("enterParts animates only top-level newly added elements per mutation batch (never nested children)", async () => {
    const root = document.createElement("div")
    document.body.appendChild(root)
    const animated: HTMLElement[] = []

    const card = document.createElement("div")
    const title = document.createElement("p")
    const btn = document.createElement("button")
    card.append(title, btn)

    for (const el of [card, title, btn]) {
      el.getAnimations = () => []
      el.animate = vi.fn(() => {
        animated.push(el)
        return {} as Animation
      })
    }

    const stop = enterParts(root)
    try {
      root.appendChild(card)
      // Also mutate inside the card in the same microtask turn
      const extra = document.createElement("span")
      extra.getAnimations = () => []
      extra.animate = vi.fn(() => {
        animated.push(extra)
        return {} as Animation
      })
      card.appendChild(extra)
      await Promise.resolve()

      expect(animated).toEqual([card])
    } finally {
      stop()
      root.remove()
    }
  })

  it("openBubble locks data-tk-opening strictly to the reveal animation lifetime and ignores sub-6px jitter", async () => {
    const bubble = document.createElement("div")
    document.body.appendChild(bubble)
    Object.defineProperty(bubble, "offsetHeight", { configurable: true, value: 100 })
    bubble.getAnimations = () => []

    let resolveFinished!: () => void
    const animateSpy = vi.fn(() => {
      const finished = new Promise<Animation>((resolve) => {
        resolveFinished = () => resolve({} as Animation)
      })
      return { id: "tk-open", cancel: vi.fn(), finished } as unknown as Animation
    })
    bubble.animate = animateSpy

    try {
      // Sub-6px delta should NOT trigger a clip-path reveal
      openBubble(bubble, 96, "18px")
      expect(animateSpy).not.toHaveBeenCalled()
      expect(bubble.dataset.tkOpening).toBeUndefined()

      // Real growth sets data-tk-opening while animating and clears it deterministically on finish
      openBubble(bubble, 60, "18px")
      expect(animateSpy).toHaveBeenCalledTimes(1)
      expect(bubble.dataset.tkOpening).toBe("true")

      resolveFinished()
      await Promise.resolve()
      await Promise.resolve()
      expect(bubble.dataset.tkOpening).toBeUndefined()
    } finally {
      bubble.remove()
    }
  })

  it("does not animate idle row-glide mutations, then glides immediately on the first active upward move", async () => {
    const viewport = document.createElement("div")
    const container = document.createElement("div")
    container.style.position = "absolute"
    const row = document.createElement("div")
    row.setAttribute("data-timeline-row-id", "row-1")
    container.appendChild(row)
    viewport.appendChild(container)
    document.body.appendChild(viewport)
    container.getAnimations = () => []
    const animate = vi.fn(() => ({ id: "tk-row-glide", cancel: vi.fn() }) as unknown as Animation)
    container.animate = animate
    let active = false
    const stop = installRowGlide(viewport, () => active)
    try {
      container.style.top = "100px"
      await Promise.resolve()
      container.style.top = "80px"
      await Promise.resolve()
      expect(animate).not.toHaveBeenCalled()

      active = true
      container.style.top = "40px"
      await Promise.resolve()
      expect(animate).toHaveBeenCalledTimes(1)
    } finally {
      stop()
      viewport.remove()
    }
  })

  it("keeps 1-sentence streaming .tk-unit spans intact on settle and never replays .tk-viz-in on settled mounts", async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)

    try {
      // 1-sentence streaming block keeps its .tk-unit span when settling (no mid-fade teardown)
      await act(async () => {
        root.render(createElement(ChatMarkdown, { text: "Single sentence reply.", isStreaming: true }))
      })
      const unitBefore = host.querySelector(".tk-unit")
      expect(unitBefore).not.toBeNull()

      await act(async () => {
        root.render(createElement(ChatMarkdown, { text: "Single sentence reply.", isStreaming: false }))
      })
      expect(host.querySelector(".tk-unit")).toBe(unitBefore)

      // A freshly mounted settled visual (commit/reload) must NOT replay .tk-viz-in
      await act(async () => {
        root.render(
          createElement(ChatMarkdown, {
            text: '```flow\nflow TB "Demo"\nnode a "Start"\n```',
            isStreaming: false,
            renderFlowchart: () => createElement("div", { "data-demo-flow": "" }),
          }),
        )
      })
      expect(host.querySelector(".tk-viz-in")).toBeNull()
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })
})
