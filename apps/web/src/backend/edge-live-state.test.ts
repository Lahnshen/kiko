import type { AssistantMessage } from "@kiko/protocol"
import { describe, expect, test } from "vitest"
import { edgeLiveState } from "./edge-send-bridge"

const message = {
  role: "assistant",
  timestamp: 1,
  content: [
    { type: "thinking", thinking: "Three GETs, one at a time." },
    { type: "toolCall", id: "call-1", name: "http_request", arguments: { url: "https://httpbin.org/delay/10" } },
    { type: "toolCall", id: "call-2", name: "http_request", arguments: { url: "https://httpbin.org/delay/10" } },
  ],
} as AssistantMessage

describe("an edge turn drawn as a live run", () => {
  test("is a run with its streamed message and a running slot per unfinished tool call", () => {
    expect(edgeLiveState("edge:op", message, new Set(["call-1"]))).toEqual({
      run: { taskId: "edge:op", turns: 1 },
      generation: { attempt: 1, message },
      tools: [
        { callId: "call-1", name: "http_request", status: "done" },
        { callId: "call-2", name: "http_request", status: "running" },
      ],
    })
  })

  test("is a run before its first token", () => {
    expect(edgeLiveState("edge:op", null, new Set())).toEqual({ run: { taskId: "edge:op", turns: 1 } })
  })
})
