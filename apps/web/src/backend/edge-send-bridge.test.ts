import { describe, expect, it } from "vitest"
import { initialChatState } from "@kiko/client/state/chat"
import type { AssistantMessage } from "@kiko/protocol"
import { createEdgeSendBridge, isChatEligibleForEdgeStream } from "./edge-send-bridge"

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

  it("only treats idle chats with no queued sends as edge-eligible", () => {
    expect(isChatEligibleForEdgeStream(initialChatState)).toBe(true)
    expect(
      isChatEligibleForEdgeStream({
        ...initialChatState,
        queued: [{ operationId: "q1", text: "steer" }],
      }),
    ).toBe(false)
  })
})
