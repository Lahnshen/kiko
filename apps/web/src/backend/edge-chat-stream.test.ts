import { describe, expect, it } from "vitest"
import {
  isEligibleForEdgeStream,
  streamChatViaEdge,
  type EdgeChatStreamDelta,
  type EdgeChatStreamFetch,
  type EdgeChatStreamRequest,
} from "./edge-chat-stream"

const BASE = "https://kiko.user.workers.dev"

const request: EdgeChatStreamRequest = {
  text: "Hello",
  sessionId: "session_1",
  threadId: "thread_1",
  clientOpId: "op_1",
  model: "gpt-test",
  thinkingLevel: "high",
}

const sseLine = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })

const eventStream = (
  chunks: readonly (string | Uint8Array)[],
  headers: Record<string, string> = {},
): Response => {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk)
      }
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", ...headers },
  })
}

const fetcherAnswering = (
  response: Response,
  seen?: Array<{ url: string; init?: RequestInit }>,
): EdgeChatStreamFetch => {
  return async (input, init) => {
    seen?.push({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init })
    return response
  }
}

/** Splits `bytes` at regular intervals plus a cut inside the first 4-byte UTF-8 sequence. */
const splitAcrossUtf8Boundaries = (text: string): Uint8Array[] => {
  const bytes = new TextEncoder().encode(text)
  const emojiStart = bytes.indexOf(0xf0)
  expect(emojiStart).toBeGreaterThan(-1)
  const cuts = new Set<number>([emojiStart + 2])
  for (let index = 11; index < bytes.length; index += 11) cuts.add(index)
  const sorted = [...cuts].sort((a, b) => a - b)
  const chunks: Uint8Array[] = []
  let start = 0
  for (const cut of sorted) {
    const slice = bytes.slice(start, cut)
    if (slice.length > 0) chunks.push(slice)
    start = cut
  }
  const tail = bytes.slice(start)
  if (tail.length > 0) chunks.push(tail)
  return chunks
}

describe("streamChatViaEdge request", () => {
  it("posts authenticated JSON to /api/chat/stream and reads lease headers", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const response = eventStream(
      [sseLine({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] }), "data: [DONE]\n\n"],
      { "x-kiko-lease-id": "lease-1", "x-kiko-turn-id": "turn-1" },
    )

    const result = await streamChatViaEdge(request, {
      baseUrl: `${BASE}/`,
      token: "jwt-1",
      fetch: fetcherAnswering(response, seen),
    })

    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe(`${BASE}/api/chat/stream`)
    expect(seen[0]!.init?.method).toBe("POST")
    const headers = new Headers(seen[0]!.init?.headers)
    expect(headers.get("authorization")).toBe("Bearer jwt-1")
    expect(headers.get("accept")).toBe("text/event-stream")
    expect(headers.get("content-type")).toBe("application/json")
    expect(JSON.parse(String(seen[0]!.init?.body))).toEqual({
      text: "Hello",
      sessionId: "session_1",
      threadId: "thread_1",
      clientOpId: "op_1",
      model: "gpt-test",
      thinkingLevel: "high",
    })
    expect(result).toMatchObject({ kind: "streamed", text: "ok", leaseId: "lease-1", turnId: "turn-1" })
  })

  it("omits unset optional fields from the request body", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const response = eventStream([sseLine({ choices: [{ delta: {}, finish_reason: "stop" }] })])

    await streamChatViaEdge(
      { text: "plain", sessionId: "session_2" },
      { baseUrl: BASE, token: "jwt-2", fetch: fetcherAnswering(response, seen) },
    )

    expect(JSON.parse(String(seen[0]!.init?.body))).toEqual({ text: "plain", sessionId: "session_2" })
  })
})

describe("streamChatViaEdge SSE formats", () => {
  it("streams OpenAI Chat Completions deltas across UTF-8 and chunk boundaries", async () => {
    const frames = [
      sseLine({ choices: [{ delta: { content: "Hello " }, finish_reason: null }] }),
      sseLine({ choices: [{ delta: { reasoning_content: "thinking..." }, finish_reason: null }] }),
      sseLine({ choices: [{ delta: { content: "😀 café" }, finish_reason: null }] }),
      sseLine({ choices: [{ delta: {}, finish_reason: "stop" }] }),
      sseLine({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }),
      "data: [DONE]\n\n",
    ].join("")
    const chunks = splitAcrossUtf8Boundaries(frames)
    const deltas: EdgeChatStreamDelta[] = []

    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(eventStream(chunks)),
      onDelta: (delta) => void deltas.push(delta),
    })

    expect(result).toEqual({
      kind: "streamed",
      text: "Hello 😀 café",
      reasoning: "thinking...",
      toolCalls: [],
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
      leaseId: null,
      turnId: null,
    })
    expect(deltas.filter((delta) => delta.type === "text")).toEqual([
      { type: "text", text: "Hello " },
      { type: "text", text: "😀 café" },
    ])
    expect(deltas).toContainEqual({ type: "reasoning", reasoning: "thinking..." })
    expect(deltas).toContainEqual({ type: "finish", finishReason: "stop" })
    expect(deltas).toContainEqual({
      type: "usage",
      usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
    })
  })

  it("streams Anthropic Messages text and thinking deltas", async () => {
    const response = eventStream([
      `event: message_start\n${sseLine({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } })}`,
      sseLine({
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "Let me " },
      }),
      sseLine({
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "Hi" },
      }),
      sseLine({
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: " there" },
      }),
      sseLine({
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 5 },
      }),
    ])
    const deltas: EdgeChatStreamDelta[] = []

    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(response),
      onDelta: (delta) => void deltas.push(delta),
    })

    expect(result).toEqual({
      kind: "streamed",
      text: "Hi there",
      reasoning: "Let me ",
      toolCalls: [],
      finishReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
      leaseId: null,
      turnId: null,
    })
    expect(deltas).toContainEqual({ type: "reasoning", reasoning: "Let me " })
    expect(deltas).toContainEqual({ type: "text", text: "Hi" })
    expect(deltas).toContainEqual({ type: "finish", finishReason: "end_turn" })
  })

  it("streams OpenAI Responses output text deltas, finish status, and usage", async () => {
    const response = eventStream([
      sseLine({ type: "response.output_text.delta", delta: "Hel" }),
      sseLine({ type: "response.output_text.delta", delta: "lo" }),
      sseLine({
        type: "response.completed",
        response: { status: "completed", usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } },
      }),
    ])
    const deltas: EdgeChatStreamDelta[] = []

    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(response),
      onDelta: (delta) => void deltas.push(delta),
    })

    expect(result).toEqual({
      kind: "streamed",
      text: "Hello",
      reasoning: "",
      toolCalls: [],
      finishReason: "completed",
      usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
      leaseId: null,
      turnId: null,
    })
    expect(deltas.filter((delta) => delta.type === "text")).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ])
  })

  it("streams Google Gemini candidates text, finishReason, and usageMetadata", async () => {
    const response = eventStream([
      sseLine({
        candidates: [{ content: { parts: [{ text: "Hel" }], role: "model" } }],
      }),
      sseLine({
        candidates: [
          {
            content: { parts: [{ text: "lo" }], role: "model" },
            finishReason: "STOP",
          },
        ],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
      }),
      "data: [DONE]\n\n",
    ])
    const deltas: EdgeChatStreamDelta[] = []

    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(response),
      onDelta: (delta) => void deltas.push(delta),
    })

    expect(result).toEqual({
      kind: "streamed",
      text: "Hello",
      reasoning: "",
      toolCalls: [],
      finishReason: "STOP",
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
      leaseId: null,
      turnId: null,
    })
    expect(deltas.filter((delta) => delta.type === "text")).toEqual([
      { type: "text", text: "Hel" },
      { type: "text", text: "lo" },
    ])
    expect(deltas).toContainEqual({ type: "finish", finishReason: "STOP" })
    expect(deltas).toContainEqual({
      type: "usage",
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
    })
  })

  it("concatenates multi-line data fields and dispatches on blank lines or EOF", async () => {
    const response = eventStream([
      'data: {"choices":\ndata: [{"delta":{"content":"joined"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"content":" !"},"finish_reason":"stop"}]}',
    ])

    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(response),
    })

    expect(result).toMatchObject({
      kind: "streamed",
      text: "joined !",
      finishReason: "stop",
    })
  })
})

describe("streamChatViaEdge tool calls", () => {
  it("signals OpenAI Chat tool-call starts and deltas and assembles arguments", async () => {
    const response = eventStream([
      sseLine({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: "call_1", function: { name: "lookup", arguments: '{"q":' } },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
      sseLine({
        choices: [
          {
            delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] },
            finish_reason: null,
          },
        ],
      }),
      sseLine({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
    ])
    const deltas: EdgeChatStreamDelta[] = []

    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(response),
      onDelta: (delta) => void deltas.push(delta),
    })

    expect(deltas).toContainEqual({
      type: "tool_call_start",
      index: 0,
      id: "call_1",
      name: "lookup",
    })
    expect(deltas).toContainEqual({
      type: "tool_call_delta",
      index: 0,
      id: "call_1",
      name: "lookup",
      argumentsDelta: '{"q":',
    })
    expect(deltas).toContainEqual({
      type: "tool_call_delta",
      index: 0,
      id: "call_1",
      name: "lookup",
      argumentsDelta: '"x"}',
    })
    expect(result).toMatchObject({
      kind: "streamed",
      finishReason: "tool_calls",
      toolCalls: [{ index: 0, id: "call_1", name: "lookup", arguments: '{"q":"x"}' }],
    })
  })

  it("signals Anthropic tool_use blocks and input_json_delta arguments", async () => {
    const response = eventStream([
      sseLine({
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_1", name: "search", input: {} },
      }),
      sseLine({
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"q":"a"}' },
      }),
      sseLine({
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 2 },
      }),
    ])
    const deltas: EdgeChatStreamDelta[] = []

    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(response),
      onDelta: (delta) => void deltas.push(delta),
    })

    expect(deltas).toContainEqual({
      type: "tool_call_start",
      index: 1,
      id: "toolu_1",
      name: "search",
    })
    expect(deltas).toContainEqual({
      type: "tool_call_delta",
      index: 1,
      id: "toolu_1",
      name: "search",
      argumentsDelta: '{"q":"a"}',
    })
    expect(result).toMatchObject({
      kind: "streamed",
      finishReason: "tool_use",
      toolCalls: [{ index: 1, id: "toolu_1", name: "search", arguments: '{"q":"a"}' }],
    })
  })

  it("signals OpenAI Responses function_call items and argument deltas keyed by item id", async () => {
    const response = eventStream([
      sseLine({
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "function_call", id: "fc_1", call_id: "call_r1", name: "lookup" },
      }),
      sseLine({
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        delta: '{"a":',
      }),
      sseLine({
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        delta: "1}",
      }),
    ])
    const deltas: EdgeChatStreamDelta[] = []

    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(response),
      onDelta: (delta) => void deltas.push(delta),
    })

    expect(deltas).toContainEqual({
      type: "tool_call_start",
      index: 0,
      id: "call_r1",
      name: "lookup",
    })
    expect(result).toMatchObject({
      kind: "streamed",
      toolCalls: [{ index: 0, id: "call_r1", name: "lookup", arguments: '{"a":1}' }],
    })
  })
})

describe("streamChatViaEdge fallback detection", () => {
  it("falls back on 404 and 501", async () => {
    for (const status of [404, 501] as const) {
      const result = await streamChatViaEdge(request, {
        baseUrl: BASE,
        token: "jwt",
        fetch: fetcherAnswering(json({ ok: false, error: "not_found" }, status)),
      })
      expect(result).toEqual({
        kind: "fallback",
        reason: `http_${status}`,
        status,
        fallbackPayload: { ok: false, error: "not_found" },
        alreadyExecuted: false,
      })
    }
  })

  it("falls back when the server sets x-kiko-edge-stream: fallback and returns its payload", async () => {
    const payload = { accepted: true, operationId: "op_1" }
    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(json(payload, 200, { "x-kiko-edge-stream": "fallback" })),
    })
    expect(result).toEqual({
      kind: "fallback",
      reason: "server_fallback",
      status: 200,
      fallbackPayload: payload,
      alreadyExecuted: true,
    })
  })

  it("falls back on a non-event-stream JSON response", async () => {
    const payload = { entryId: "entry_1" }
    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(json(payload)),
    })
    expect(result).toEqual({
      kind: "fallback",
      reason: "not_event_stream",
      status: 200,
      fallbackPayload: payload,
      alreadyExecuted: true,
    })
  })

  it("falls back on other HTTP errors and network failures", async () => {
    const error = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(json({ error: "boom" }, 503)),
    })
    expect(error).toEqual({
      kind: "fallback",
      reason: "http_503",
      status: 503,
      fallbackPayload: { error: "boom" },
      alreadyExecuted: false,
    })

    const offline = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: async () => {
        throw new TypeError("offline")
      },
    })
    expect(offline).toEqual({ kind: "fallback", reason: "network_error", alreadyExecuted: false })
  })

  it("marks mid-stream read failures as already executed so callers do not duplicate the turn", async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sseLine({ choices: [{ delta: { content: "part" } }] })))
        controller.error(new Error("connection reset"))
      },
    })
    const response = new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })
    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(response),
    })
    expect(result).toEqual({
      kind: "fallback",
      reason: "stream_error",
      status: 200,
      alreadyExecuted: true,
    })
  })
})

describe("streamChatViaEdge cancellation", () => {
  it("aborts mid-stream, cancels the reader, and returns partial text and reasoning", async () => {
    const controller = new AbortController()
    let canceled = false
    const encoder = new TextEncoder()
    const initial = [
      sseLine({ choices: [{ delta: { reasoning_content: "why " }, finish_reason: null }] }),
      sseLine({ choices: [{ delta: { content: "first" }, finish_reason: null }] }),
    ].join("")
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(encoder.encode(initial))
      },
      cancel() {
        canceled = true
      },
    })
    const response = new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "x-kiko-lease-id": "lease-abort",
        "x-kiko-turn-id": "turn-abort",
      },
    })

    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      fetch: fetcherAnswering(response),
      signal: controller.signal,
      onDelta: (delta) => {
        if (delta.type === "text") controller.abort()
      },
    })

    expect(result).toEqual({
      kind: "aborted",
      text: "first",
      reasoning: "why ",
      leaseId: "lease-abort",
      turnId: "turn-abort",
    })
    expect(canceled).toBe(true)
  })

  it("returns aborted without fetching when the signal is already aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    let called = false
    const result = await streamChatViaEdge(request, {
      baseUrl: BASE,
      token: "jwt",
      signal: controller.signal,
      fetch: async () => {
        called = true
        return eventStream([])
      },
    })
    expect(called).toBe(false)
    expect(result).toEqual({ kind: "aborted", text: "", reasoning: "", leaseId: null, turnId: null })
  })
})

describe("isEligibleForEdgeStream", () => {
  it("accepts plain text turns and rejects empty text, slash commands, binary attachments, and visual context", () => {
    expect(isEligibleForEdgeStream({ text: "Summarize this" })).toBe(true)
    expect(isEligibleForEdgeStream({ text: "  hi  " })).toBe(true)
    expect(isEligibleForEdgeStream({ text: "" })).toBe(false)
    expect(isEligibleForEdgeStream({ text: "   \n" })).toBe(false)
    expect(isEligibleForEdgeStream({ text: "/help" })).toBe(false)
    expect(isEligibleForEdgeStream({ text: "hello", isSlashCommand: true })).toBe(false)
    expect(isEligibleForEdgeStream({ text: "hello", hasBinaryAttachments: true })).toBe(false)
    expect(
      isEligibleForEdgeStream({
        text: "hello",
        attachments: [{ name: "img.png", mimeType: "image/png" }],
      }),
    ).toBe(false)
    expect(
      isEligibleForEdgeStream({
        text: "hello",
        attachments: [{ name: "blob", binary: true }],
      }),
    ).toBe(false)
    expect(
      isEligibleForEdgeStream({
        text: "hello",
        attachments: [{ name: "blob", kind: "binary" }],
      }),
    ).toBe(false)
    expect(
      isEligibleForEdgeStream({
        text: "hello",
        attachments: [{ name: "unknown" }],
      }),
    ).toBe(false)
    expect(
      isEligibleForEdgeStream({
        text: "hello",
        attachments: [{ name: "notes.txt", mimeType: "text/plain" }],
      }),
    ).toBe(true)
    expect(isEligibleForEdgeStream({ text: "hello", visualContext: "screenshot" })).toBe(false)
  })
})
