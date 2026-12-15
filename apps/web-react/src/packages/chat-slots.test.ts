// @vitest-environment happy-dom
import type { AdditiveSlotName, ExclusiveSlotName } from "@kiko/protocol/packages"
import type { TockClientSdk, TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { ChatMarkdown } from "~/chat/markdown/ChatMarkdown"
import { MessageBubble } from "~/chat/transcript/MessageBubble"
import {
  getPackageSlotSnapshot,
  resetPackageSlots,
  setPackageBootState,
  setPackageSlots,
} from "./slot-store"
import { ExclusiveSlot } from "./SlotOutlet"

function makeDummySdk(packageId: string): TockClientSdk {
  return {
    packageId,
    version: "1.0.0",
    useActiveThread: () => null,
    useMessages: () => [],
    useStreamingState: () => ({ busy: false, streamingText: "" }),
    sendMessage: async () => {},
    navigate: () => {},
    toast: () => {},
    usePackageState: <T,>() => ({ value: null as T, version: 0, loading: false, patch: async () => {} }),
    usePackageSettings: () => ({}) as never,
    callServer: async () => undefined as never,
    onServerEvent: () => () => {},
  }
}

function makeEntry(
  overrides: Partial<TockSlotEntryDescriptor> & {
    readonly packageId: string
    readonly slot: ExclusiveSlotName | AdditiveSlotName
  },
): TockSlotEntryDescriptor {
  return {
    version: "1.0.0",
    trust: "native",
    exportName: "default",
    order: 0,
    scope: "global",
    config: {},
    connectAllowlist: [],
    sdk: makeDummySdk(overrides.packageId),
    ...overrides,
  }
}

let root: Root | undefined

const getHost = () => {
  let el = document.body.querySelector("#chat-slot-root") as HTMLDivElement | null
  if (!el) {
    el = document.createElement("div")
    el.id = "chat-slot-root"
    document.body.appendChild(el)
  }
  return el
}

const renderNode = async (element: ReturnType<typeof createElement>) => {
  root ??= createRoot(getHost())
  await act(async () => root!.render(element))
  return getHost()
}

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  document.body.innerHTML = ""
  resetPackageSlots()
  vi.restoreAllMocks()
})

describe("Chat Slot Anchors (zero visual change by default)", () => {
  it("renders user MessageBubble directly with zero extra DOM wrappers by default", async () => {
    const userHost = await renderNode(
      createElement(MessageBubble, {
        role: "user",
        text: "Hello Tock",
        sessionId: "s-1",
        messageRef: "u-1",
      }),
    )
    expect(userHost.children).toHaveLength(1)
    expect(userHost.firstElementChild?.getAttribute("data-side")).toBe("me")
    expect(userHost.querySelector("[data-user-message-bubble]")?.textContent).toContain("Hello Tock")
  })

  it("renders assistant MessageBubble directly with zero extra DOM wrappers by default", async () => {
    const assistantHost = await renderNode(
      createElement(MessageBubble, {
        role: "assistant",
        text: "Hello back",
        sessionId: "s-1",
        messageRef: "a-1",
      }),
    )
    expect(assistantHost.children).toHaveLength(1)
    expect(assistantHost.firstElementChild?.getAttribute("data-side")).toBe("agent")
    expect(assistantHost.querySelector("[data-agent-message-bubble]")?.textContent).toContain("Hello back")
  })

  it("renders ChatMarkdown fenced code blocks directly with zero extra wrappers by default", async () => {
    const host = await renderNode(
      createElement(ChatMarkdown, {
        text: "```ts\nconst answer = 42\n```",
      }),
    )
    expect(host.children).toHaveLength(1)
    expect(host.firstElementChild?.classList.contains("chat-markdown")).toBe(true)
    const codeBlock = host.querySelector('.chat-markdown-codeblock[data-language="ts"]')
    expect(codeBlock).not.toBeNull()
    expect(codeBlock?.textContent).toContain("const answer = 42")
  })
})

describe("chat.message ExclusiveSlot (Bubbles -> Streamed Prose)", () => {
  it("swaps AssistantMessageBubble live to @alex/streamed-prose and restores default in Safe Mode", async () => {
    const receivedProps: Readonly<Record<string, unknown>>[] = []
    const element = createElement(MessageBubble, {
      role: "assistant",
      text: "Streaming minimalist prose",
      sessionId: "thread-9",
      messageRef: "msg-9",
      timestamp: 1700000000000,
      isStreaming: true,
    })

    const host = await renderNode(element)
    expect(host.querySelector("[data-agent-message-bubble]")).not.toBeNull()
    expect(host.querySelector('[data-testid="streamed-prose"]')).toBeNull()

    await act(async () => {
      setPackageSlots({
        exclusive: new Map([
          [
            "chat.message",
            makeEntry({
              packageId: "@alex/streamed-prose",
              slot: "chat.message",
              component: ({ props }) => {
                receivedProps.push(props)
                return createElement(
                  "article",
                  {
                    "data-testid": "streamed-prose",
                    "data-role": String(props.role ?? ""),
                    "data-streaming": String(Boolean(props.isStreaming)),
                  },
                  String(props.text ?? ""),
                )
              },
            }),
          ],
        ]),
        additive: new Map(),
      })
    })

    const prose = host.querySelector('[data-testid="streamed-prose"]')
    expect(prose?.textContent).toBe("Streaming minimalist prose")
    expect(prose?.getAttribute("data-role")).toBe("assistant")
    expect(prose?.getAttribute("data-streaming")).toBe("true")
    expect(host.querySelector("[data-agent-message-bubble]")).toBeNull()
    expect(receivedProps.at(-1)).toEqual({
      role: "assistant",
      text: "Streaming minimalist prose",
      sessionId: "thread-9",
      messageRef: "msg-9",
      timestamp: 1700000000000,
      isStreaming: true,
    })

    await act(async () => {
      setPackageBootState("safe_mode", true)
    })

    expect(host.querySelector('[data-testid="streamed-prose"]')).toBeNull()
    expect(host.querySelector("[data-agent-message-bubble]")?.textContent).toContain(
      "Streaming minimalist prose",
    )
  })

  it("falls back to Tock's built-in bubble immediately if @alex/streamed-prose throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    setPackageSlots({
      exclusive: new Map([
        [
          "chat.message",
          makeEntry({
            packageId: "@alex/streamed-prose",
            slot: "chat.message",
            component: () => {
              throw new Error("prose_renderer_crash")
            },
          }),
        ],
      ]),
      additive: new Map(),
    })

    const host = await renderNode(
      createElement(MessageBubble, {
        role: "assistant",
        text: "Recovered bubble message",
        sessionId: "thread-err",
        messageRef: "msg-err",
      }),
    )

    expect(host.querySelector("[data-agent-message-bubble]")?.textContent).toContain(
      "Recovered bubble message",
    )
    expect(getPackageSlotSnapshot().crashed.get("@alex/streamed-prose")).toBe("prose_renderer_crash")
  })
})

describe("message.blockRenderer AdditiveSlot (Custom Fenced Code Blocks)", () => {
  it("renders ```chord blocks via package while keeping ```ts on Tock's default code block, and restores default in Safe Mode", async () => {
    setPackageSlots({
      exclusive: new Map(),
      additive: new Map([
        [
          "message.blockRenderer",
          [
            makeEntry({
              packageId: "@music/chord-charts",
              slot: "message.blockRenderer",
              config: { language: "chord" },
              component: ({ props }) =>
                createElement(
                  "div",
                  {
                    "data-testid": "chord-chart",
                    "data-lang": String(props.language ?? ""),
                    "data-streaming": String(Boolean(props.isStreaming)),
                  },
                  `Chords: ${String(props.code ?? "").trim()}`,
                ),
            }),
          ],
        ],
      ]),
    })

    const markdown = [
      "```chord",
      "C G Am F",
      "```",
      "",
      "```ts",
      "const bpm = 120",
      "```",
    ].join("\n")

    const host = await renderNode(createElement(ChatMarkdown, { text: markdown }))

    const chord = host.querySelector('[data-testid="chord-chart"]')
    expect(chord?.textContent).toBe("Chords: C G Am F")
    expect(chord?.getAttribute("data-lang")).toBe("chord")
    expect(chord?.getAttribute("data-streaming")).toBe("false")
    expect(host.querySelector('.chat-markdown-codeblock[data-language="chord"]')).toBeNull()

    const tsBlock = host.querySelector('.chat-markdown-codeblock[data-language="ts"]')
    expect(tsBlock).not.toBeNull()
    expect(tsBlock?.textContent).toContain("const bpm = 120")

    await act(async () => {
      setPackageBootState("safe_mode", true)
    })

    expect(host.querySelector('[data-testid="chord-chart"]')).toBeNull()
    const restoredChord = host.querySelector('.chat-markdown-codeblock[data-language="chord"]')
    expect(restoredChord).not.toBeNull()
    expect(restoredChord?.textContent).toContain("C G Am F")
  })

  it("supports config.languages arrays, wildcard renderers, and falls back on crash", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    setPackageSlots({
      exclusive: new Map(),
      additive: new Map([
        [
          "message.blockRenderer",
          [
            makeEntry({
              packageId: "@broken/chord",
              slot: "message.blockRenderer",
              config: { language: "chord" },
              component: () => {
                throw new Error("chord_boom")
              },
            }),
            makeEntry({
              packageId: "@games/board-blocks",
              slot: "message.blockRenderer",
              config: { languages: ["chess", "go"] },
              component: ({ props }) =>
                createElement("div", { "data-testid": `board-${String(props.language)}` }, String(props.code ?? "").trim()),
            }),
          ],
        ],
      ]),
    })

    const markdown = [
      "```chord",
      "Dm7 G7 Cmaj7",
      "```",
      "",
      "```chess",
      "1. e4 e5",
      "```",
    ].join("\n")

    const host = await renderNode(createElement(ChatMarkdown, { text: markdown }))

    const fallbackChord = host.querySelector('.chat-markdown-codeblock[data-language="chord"]')
    expect(fallbackChord).not.toBeNull()
    expect(fallbackChord?.textContent).toContain("Dm7 G7 Cmaj7")
    expect(getPackageSlotSnapshot().crashed.get("@broken/chord")).toBe("chord_boom")

    expect(host.querySelector('[data-testid="board-chess"]')?.textContent).toBe("1. e4 e5")

    await act(async () => {
      setPackageSlots({
        exclusive: new Map(),
        additive: new Map([
          [
            "message.blockRenderer",
            [
              makeEntry({
                packageId: "@custom/any-block",
                slot: "message.blockRenderer",
                config: {},
                component: ({ props }) =>
                  createElement(
                    "div",
                    { "data-testid": `wildcard-${String(props.language)}` },
                    String(props.code ?? "").trim(),
                  ),
              }),
            ],
          ],
        ]),
      })
    })

    expect(host.querySelector('[data-testid="wildcard-chess"]')?.textContent).toBe("1. e4 e5")
  })
})

describe("chat.transcript & chat.composer ExclusiveSlots", () => {
  it("swaps transcript and composer live and restores defaults in Safe Mode", async () => {
    const host = await renderNode(
      createElement(
        ExclusiveSlot,
        { name: "chat.transcript", props: { sessionId: "session-42" } },
        createElement(
          "section",
          { "data-testid": "default-transcript" },
          createElement(
            ExclusiveSlot,
            { name: "chat.composer", props: { sessionId: "session-42" } },
            createElement("form", { "data-testid": "default-composer" }, "Default Composer"),
          ),
        ),
      ),
    )

    expect(host.firstElementChild?.tagName).toBe("SECTION")
    expect(host.querySelector('[data-testid="default-transcript"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="default-composer"]')?.textContent).toBe("Default Composer")

    await act(async () => {
      setPackageSlots({
        exclusive: new Map([
          [
            "chat.composer",
            makeEntry({
              packageId: "@vim/composer",
              slot: "chat.composer",
              component: ({ props }) =>
                createElement("div", { "data-testid": "vim-composer" }, `Vim:${String(props.sessionId)}`),
            }),
          ],
        ]),
        additive: new Map(),
      })
    })

    expect(host.querySelector('[data-testid="default-transcript"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="default-composer"]')).toBeNull()
    expect(host.querySelector('[data-testid="vim-composer"]')?.textContent).toBe("Vim:session-42")

    await act(async () => {
      setPackageSlots({
        exclusive: new Map([
          [
            "chat.transcript",
            makeEntry({
              packageId: "@canvas/transcript",
              slot: "chat.transcript",
              component: ({ props }) =>
                createElement("main", { "data-testid": "canvas-transcript" }, `Canvas:${String(props.sessionId)}`),
            }),
          ],
          [
            "chat.composer",
            makeEntry({
              packageId: "@vim/composer",
              slot: "chat.composer",
              component: ({ props }) =>
                createElement("div", { "data-testid": "vim-composer" }, `Vim:${String(props.sessionId)}`),
            }),
          ],
        ]),
        additive: new Map(),
      })
    })

    expect(host.querySelector('[data-testid="canvas-transcript"]')?.textContent).toBe("Canvas:session-42")
    expect(host.querySelector('[data-testid="default-transcript"]')).toBeNull()

    await act(async () => {
      setPackageBootState("safe_mode", true)
    })

    expect(host.querySelector('[data-testid="canvas-transcript"]')).toBeNull()
    expect(host.querySelector('[data-testid="vim-composer"]')).toBeNull()
    expect(host.querySelector('[data-testid="default-transcript"]')).not.toBeNull()
    expect(host.querySelector('[data-testid="default-composer"]')?.textContent).toBe("Default Composer")
  })
})
