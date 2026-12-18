import { describe, expect, test } from "vitest"
import type { AssistantMessage, EntryRecord } from "@kiko/protocol"
import type { Pending } from "@kiko/client/tock/pending"
import { edgeLiveState } from "~/backend/edge-send-bridge"
import { createTimelineProjector } from "./projection"

const T0 = Date.UTC(2026, 11, 18, 9, 0, 0)
const earlier: EntryRecord[] = [
  { id: "e1", kind: "message", model: [{ role: "user", content: "Hi", timestamp: T0 - 60_000 }] },
  { id: "e2", kind: "message", model: [{ role: "assistant", timestamp: T0 - 59_000, stopReason: "stop", content: [{ type: "text", text: "Hello." }] }] },
] as EntryRecord[]

const streaming = {
  role: "assistant",
  // The bridge stamps the streamed turn with the send's time, earlier than when the projector first saw the prompt.
  timestamp: T0 - 50,
  content: [
    { type: "text", text: "I'll fetch it three times." },
    { type: "toolCall", id: "call-1", name: "http_request", arguments: { url: "https://httpbin.org/delay/10" } },
  ],
} as unknown as AssistantMessage

function project(projector: ReturnType<typeof createTimelineProjector>, now: number, pending: readonly Pending[], streamingNow: boolean) {
  return projector.project({
    sessionId: "edge-session",
    entries: earlier,
    live: streamingNow ? edgeLiveState("edge:op-task", streaming, new Set()) : null,
    steps: {},
    placed: {},
    parting: null,
    pending,
    online: true,
    expandedWorkGroupIds: new Set<string>(),
    expandedRunIds: new Set(),
    expandedAttemptIds: new Set(),
    now,
  })
}

describe("an edge turn streaming before its slice lands", () => {
  test("draws its prompt above its live run, then side messages below, with the working row last", () => {
    const projector = createTimelineProjector()
    const task: Pending = { id: "op-task", text: "Fetch it three times", status: "sending" }
    project(projector, T0, [task], false)
    const result = project(
      projector,
      T0 + 5_000,
      [{ ...task, status: "placed" }, { id: "op-side", text: "how's it going?", status: "placed", midRun: true, sideReply: "Fetching the first one.", sideReplyDone: true }],
      true,
    )
    const order = result.timelineEntries.map((entry) => (entry.kind === "message" ? `${entry.message.role}:${entry.message.text}` : entry.kind))
    const prompt = order.indexOf("user:Fetch it three times")
    expect(prompt).toBeGreaterThan(order.indexOf("assistant:Hello."))
    expect(order.indexOf("assistant:I'll fetch it three times.")).toBeGreaterThan(prompt)
    expect(order.indexOf("user:how's it going?")).toBeGreaterThan(order.indexOf("assistant:I'll fetch it three times."))
    const promptEntry = result.timelineEntries[prompt]
    expect(promptEntry?.kind === "message" && promptEntry.message.inputIntent).toBeFalsy()

    expect(result.input.runningRunId).toBe("run:op-task")
    // The clock runs from the prompt's send, not from the side message.
    expect(result.input.activeTurnStartedAt).toBe(new Date(T0 - 51).toISOString())
    const kinds = result.rows.map((row) => row.kind)
    expect(kinds).toContain("work-live")
    expect(kinds.slice(-4)).toEqual(["work-live", "message", "message", "working"])
  })
})
