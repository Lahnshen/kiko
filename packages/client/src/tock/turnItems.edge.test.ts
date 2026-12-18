import type { AssistantMessage, EntryRecord, LiveState } from "@kiko/protocol";
import { describe, expect, it } from "vitest";

import { deriveMessagesTimelineRows } from "../timeline/MessagesTimeline.logic";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../timeline/session-logic";
import { EDGE_TURN_PREFIX, edgeTurnPromptId } from "./edgeTurn";
import { kikoTimelineInput } from "./turnItems";

const T0 = Date.UTC(2026, 11, 18, 9, 0, 0);
const at = (second: number) => T0 + second * 1000;

/** A finished turn before the edge turn: its run must not absorb the edge turn's live work. */
const earlier: EntryRecord[] = [
  { id: "e1", kind: "message", model: [{ role: "user", content: "Hi", timestamp: at(0) }] },
  { id: "e2", kind: "message", model: [{ role: "assistant", timestamp: at(1), stopReason: "stop", content: [{ type: "text", text: "Hello." }] }] },
];

const streaming = {
  role: "assistant",
  timestamp: at(20),
  content: [
    { type: "text", text: "I'll fetch it three times." },
    { type: "toolCall", id: "call-1", name: "http_request", arguments: { url: "https://httpbin.org/delay/10" } },
  ],
} as unknown as AssistantMessage;

const edgeLive = (taskId: string): LiveState => ({
  run: { taskId, turns: 1 },
  generation: { attempt: 1, message: streaming },
  tools: [{ callId: "call-1", name: "http_request", status: "running" }],
});

const rowsOf = (input: ReturnType<typeof kikoTimelineInput>) =>
  deriveMessagesTimelineRows({
    pendingApprovalRequestIds: new Set(),
    timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({ visibleTurnItems: input.visibleTurnItems, optimisticMessages: [] }),
    latestRun: input.latestRun,
    runningRunId: input.runningRunId,
    isWorking: input.isWorking,
    activeTurnStartedAt: input.activeTurnStartedAt,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  });

describe("an edge turn whose prompt has not landed", () => {
  it("reads its prompt's operation id from the live task id", () => {
    expect(edgeTurnPromptId(`${EDGE_TURN_PREFIX}op-7`)).toBe("op-7");
    expect(edgeTurnPromptId("task-1")).toBeNull();
    expect(edgeTurnPromptId(undefined)).toBeNull();
  });

  it("runs its live work as its own run, with the tool running, not folded into the turn before", () => {
    const input = kikoTimelineInput({ threadId: "t", entries: earlier, live: edgeLive(`${EDGE_TURN_PREFIX}op-7`), steps: {}, now: at(25) });
    expect(input.runningRunId).toBe("run:op-7");
    expect(input.isWorking).toBe(true);
    // The timer is the prompt's send time, which only the pending send knows.
    expect(input.activeTurnStartedAt).toBeNull();
    const live = input.visibleTurnItems.filter(({ item }) => item.runId === "run:op-7").map(({ item }) => [item.type, item.status]);
    expect(live).toEqual([
      ["assistant_message", "completed"],
      ["dynamic_tool", "running"],
    ]);
    expect(rowsOf(input).some((row) => row.kind === "work-live")).toBe(true);
  });

  it("goes back to the entries' run once a slice lands", () => {
    const landed = [...earlier, { id: "e3", kind: "message", model: [{ role: "user", content: "Fetch it", timestamp: at(19) }] } as EntryRecord];
    const input = kikoTimelineInput({ threadId: "t", entries: landed, live: edgeLive("edge-turn:op-7"), steps: {}, now: at(25) });
    expect(input.runningRunId).toBe("run:e3:0");
    expect(input.activeTurnStartedAt).toBe(new Date(at(19)).toISOString());
  });
});
