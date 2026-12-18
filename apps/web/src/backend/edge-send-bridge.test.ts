import { describe, expect, it } from "vitest"
import { initialChatState } from "@kiko/client/state/chat"
import type { AssistantMessage } from "@kiko/protocol"
import { createEdgeSendBridge, isChatEligibleForEdgeStream, outboxRoute } from "./edge-send-bridge"

function sseResponse(chunks: readonly string[], headers?: Record<string, string>): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "x-kiko-lease-id": "lease-1",
      "x-kiko-turn-id": "turn-1",
      ...headers,
    },
  })
}

describe("edge-send-bridge", () => {
  it("streams text and reasoning deltas into AssistantMessage snapshots", async () => {
    const messages: AssistantMessage[] = []
    const bridge = createEdgeSendBridge({
      baseUrl: "https://tock.example",
      fetchImpl: async () =>
        sseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"think "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"hello "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"world"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]),
    })

    const outcome = await bridge.send({
      sessionId: "main",
      text: "hi",
      operationId: "op-1",
      timestamp: 1_000,
      onMessage: (msg) => messages.push(msg),
    })

    expect(outcome).toEqual({ kind: "completed", aborted: false })
    expect(messages.length).toBe(3)
    expect(messages.at(-1)?.content).toEqual([
      { type: "thinking", thinking: "think " },
      { type: "text", text: "hello world" },
    ])
  })

  it("backs off for 5 minutes after 404/501 and falls back without alreadyExecuted", async () => {
    let calls = 0
    let clock = 10_000
    const bridge = createEdgeSendBridge({
      baseUrl: "https://tock.example",
      now: () => clock,
      fetchImpl: async () => {
        calls += 1
        return new Response("not found", { status: 404 })
      },
    })

    const first = await bridge.send({
      sessionId: "main",
      text: "hi",
      operationId: "op-1",
      timestamp: clock,
      onMessage: () => {},
    })
    expect(first).toEqual({ kind: "fallback", alreadyExecuted: false, reason: "http_404" })
    expect(calls).toBe(1)

    clock += 10_000
    const second = await bridge.send({
      sessionId: "main",
      text: "hi again",
      operationId: "op-2",
      timestamp: clock,
      onMessage: () => {},
    })
    expect(second).toEqual({ kind: "fallback", alreadyExecuted: false, reason: "unsupported_backoff" })
    expect(calls).toBe(1)
  })

  it("aborts an active edge stream via abortSession", async () => {
    const bridge = createEdgeSendBridge({
      baseUrl: "https://tock.example",
      fetchImpl: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"))
          })
        }),
    })

    const pending = bridge.send({
      sessionId: "s-abort",
      text: "stop me",
      operationId: "op-abort",
      timestamp: 100,
      onMessage: () => {},
    })

    expect(bridge.isStreaming("s-abort")).toBe(true)
    expect(bridge.abortSession("s-abort")).toBe(true)
    const outcome = await pending
    expect(outcome).toEqual({ kind: "completed", aborted: true })
    expect(bridge.isStreaming("s-abort")).toBe(false)
  })

  it("streams a 3-hop edge-loop turn without losing or corrupting earlier hop tool calls", async () => {
    const sseLine = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`
    const frames = [
      sseLine({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_fetch",
                  function: {
                    name: "webfetch",
                    arguments: JSON.stringify({ url: "https://example.com/page" }),
                  },
                },
              ],
            },
          },
        ],
      }),
      sseLine({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]\n\n",
      sseLine({
        type: "edge_hop",
        hop: 1,
        toolResults: [{ id: "call_fetch", name: "webfetch", ok: true, output: "body" }],
      }),
      sseLine({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_search",
                  function: { name: "memory_search", arguments: JSON.stringify({ q: "tock" }) },
                },
                {
                  index: 1,
                  id: "call_notes",
                  function: { name: "notes_read", arguments: JSON.stringify({ path: "todo.md" }) },
                },
              ],
            },
          },
        ],
      }),
      sseLine({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]\n\n",
      sseLine({
        type: "edge_hop",
        hop: 2,
        toolResults: [
          { id: "call_search", name: "memory_search", ok: true, output: "do:memory_search" },
          { id: "call_notes", name: "notes_read", ok: true, output: "do:notes_read" },
        ],
      }),
      sseLine({ choices: [{ delta: { content: "Done after 3 hops" } }] }),
      sseLine({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ].join("")

    const messages: AssistantMessage[] = []
    const bridge = createEdgeSendBridge({
      baseUrl: "https://tock.example",
      fetchImpl: async () => sseResponse([frames]),
    })

    const outcome = await bridge.send({
      sessionId: "main",
      text: "multi-hop",
      operationId: "op-multihop",
      timestamp: 2_000,
      onMessage: (msg) => messages.push(msg),
    })

    expect(outcome).toEqual({ kind: "completed", aborted: false })
    expect(messages.at(-1)?.content).toEqual([
      { type: "text", text: "Done after 3 hops" },
      {
        type: "toolCall",
        id: "call_fetch",
        name: "webfetch",
        arguments: { url: "https://example.com/page" },
      },
      { type: "toolCall", id: "call_search", name: "memory_search", arguments: { q: "tock" } },
      { type: "toolCall", id: "call_notes", name: "notes_read", arguments: { path: "todo.md" } },
    ])
  })

  it("separates streamed text across hops and surfaces circuit breaker errors", async () => {
    const sseLine = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`
    const messages: AssistantMessage[] = []
    const bridge = createEdgeSendBridge({
      baseUrl: "https://tock.example",
      fetchImpl: async () =>
        sseResponse([
          [
            sseLine({ choices: [{ delta: { content: "Checking" } }] }),
            sseLine({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
            "data: [DONE]\n\n",
            sseLine({ type: "edge_hop", hop: 1, toolResults: [] }),
            sseLine({ choices: [{ delta: { content: "Done" } }] }),
            sseLine({ choices: [{ delta: {}, finish_reason: "stop" }] }),
            "data: [DONE]\n\n",
            sseLine({ type: "edge_circuit_breaker", circuitBreaker: "zero_output", hops: 2 }),
          ].join(""),
        ]),
    })

    await bridge.send({
      sessionId: "main",
      text: "two texts",
      operationId: "op-text-hops",
      timestamp: 3_000,
      onMessage: (msg) => messages.push(msg),
    })

    expect(messages.at(-1)?.content).toEqual([{ type: "text", text: "Checking\nDone" }])
    expect(messages.at(-1)?.errorMessage).toBe("circuit_breaker: zero_output")
  })

  it("only treats idle chats with no queued sends as edge-eligible", () => {
    expect(isChatEligibleForEdgeStream(initialChatState)).toBe(true)
    expect(
      isChatEligibleForEdgeStream({
        ...initialChatState,
        queued: [{ operationId: "q1", text: "steer" }],
      }),
    ).toBe(false)
  })

  it("routes outbox sends to edge, wait, or backend by eligibility and live streaming state", () => {
    expect(outboxRoute({ eligible: true, streaming: false, connected: false })).toBe("edge")
    expect(outboxRoute({ eligible: false, streaming: false, connected: false })).toBe("backend")
    expect(outboxRoute({ eligible: true, streaming: true, connected: false })).toBe("wait")
    expect(outboxRoute({ eligible: true, streaming: true, connected: true })).toBe("backend")
    expect(outboxRoute({ eligible: false, streaming: true, connected: true })).toBe("backend")
  })

  it("aborts an in-flight edge stream cleanly when a steering send arrives on the same session", async () => {
    let firstAborted = false
    let callCount = 0
    const messages: AssistantMessage[] = []
    const bridge = createEdgeSendBridge({
      baseUrl: "https://tock.example",
      fetchImpl: async (_input, init) => {
        callCount += 1
        if (callCount === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              firstAborted = true
              reject(new DOMException("Aborted", "AbortError"))
            })
          })
        }
        return sseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Steered answer" } }] })}\n\n`,
          "data: [DONE]\n\n",
        ])
      },
    })

    const first = bridge.send({
      sessionId: "main",
      text: "initial slow prompt",
      operationId: "op-slow",
      timestamp: 4_000,
      onMessage: () => {},
    })
    expect(bridge.isStreaming("main")).toBe(true)

    const second = bridge.send({
      sessionId: "main",
      text: "steer right now",
      operationId: "op-steer",
      timestamp: 4_010,
      onMessage: (msg) => messages.push(msg),
    })

    const [firstOutcome, secondOutcome] = await Promise.all([first, second])
    expect(firstAborted).toBe(true)
    expect(firstOutcome).toEqual({ kind: "completed", aborted: true })
    expect(secondOutcome).toEqual({ kind: "completed", aborted: false })
    expect(bridge.isStreaming("main")).toBe(false)
    expect(messages.at(-1)?.content).toEqual([{ type: "text", text: "Steered answer" }])
  })
})
