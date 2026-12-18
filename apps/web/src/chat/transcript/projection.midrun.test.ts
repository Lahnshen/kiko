import { describe, expect, test } from "vitest"
import type { EntryRecord } from "@kiko/protocol"
import type { PendingSend } from "@kiko/client/state/chat"
import { samePendingList } from "~/state/app-store"
import { createTimelineProjector } from "./projection"

function projectPending(pending: Parameters<ReturnType<typeof createTimelineProjector>["project"]>[0]["pending"]) {
  const projector = createTimelineProjector()
  const entries: EntryRecord[] = []
  const projected = projector.project({
    sessionId: "midrun-session",
    entries,
    live: null,
    steps: {},
    placed: {},
    parting: null,
    pending,
    online: true,
    expandedWorkGroupIds: new Set<string>(),
    expandedRunIds: new Set(),
    expandedAttemptIds: new Set(),
    now: Date.UTC(2026, 5, 10, 12, 0, 0),
  })
  return projected.timelineEntries.filter(
    (entry): entry is Extract<(typeof projected.timelineEntries)[number], { kind: "message" }> =>
      entry.kind === "message",
  )
}

describe("mid-run side reply projection", () => {
  test("emits the placed user message with inputIntent steer followed by the streaming side reply", () => {
    const entries = projectPending([
      {
        id: "op1",
        text: "how's it going?",
        status: "placed",
        sideReply: "Running the tests now",
      },
    ])
    expect(entries).toHaveLength(2)
    expect(entries[0]!.message).toMatchObject({
      id: "op1",
      role: "user",
      text: "how's it going?",
      inputIntent: "steer",
    })
    expect(entries[1]!.message).toMatchObject({
      id: "midrun:op1:reply",
      role: "assistant",
      text: "Running the tests now",
      runId: null,
      streaming: true,
    })
    expect(entries[1]!.message.createdAt).toBe(entries[0]!.message.createdAt)
  })

  test("emits only the user message when there is no side reply", () => {
    const entries = projectPending([
      { id: "op1", text: "how's it going?", status: "placed" },
    ])
    expect(entries).toHaveLength(1)
    expect(entries[0]!.message).toMatchObject({
      id: "op1",
      role: "user",
      text: "how's it going?",
      inputIntent: "steer",
    })
  })
})

describe("samePendingList sideReply equality", () => {
  const base: PendingSend = { id: "op1", text: "how's it going?", status: "placed" }

  test("returns false when only sideReply differs", () => {
    expect(samePendingList([{ ...base, sideReply: "one" }], [{ ...base, sideReply: "two" }])).toBe(
      false,
    )
    expect(samePendingList([{ ...base }], [{ ...base, sideReply: "one" }])).toBe(false)
  })

  test("returns true when sideReply is equal", () => {
    expect(
      samePendingList(
        [{ ...base, sideReply: "Running the tests now" }],
        [{ ...base, sideReply: "Running the tests now" }],
      ),
    ).toBe(true)
    expect(samePendingList([{ ...base }], [{ ...base }])).toBe(true)
  })
})
