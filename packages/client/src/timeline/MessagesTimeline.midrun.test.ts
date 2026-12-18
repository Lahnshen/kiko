import { midRunReplyMessageId } from "@kiko/protocol";
import { describe, expect, it } from "vitest";
import { MessageId, RunId } from "../contracts";
import { deriveMessagesTimelineRows } from "./MessagesTimeline.logic";
import type { TimelineEntry } from "./session-logic";

const runId = RunId.make("run:e1:0");
const at = (s: number) => new Date(Date.UTC(2026, 11, 18, 6, 1, s)).toISOString();

const message = (id: string, role: "user" | "assistant", text: string, s: number, extra: object = {}): TimelineEntry => ({
  kind: "message",
  id,
  createdAt: at(s),
  message: { id: MessageId.make(id), role, text, runId, createdAt: at(s), updatedAt: at(s), streaming: false, ...extra },
});

const tool = (id: string, s: number): TimelineEntry => ({
  kind: "work",
  id,
  createdAt: at(s),
  entry: { id, runId, createdAt: at(s), label: "http_request", tone: "tool", itemType: "dynamic_tool", toolLifecycleStatus: "completed" },
});

describe("a stored side reply in a settled run", () => {
  it("stays visible instead of folding into the run's work group", () => {
    const reply = midRunReplyMessageId("op-side");
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        message("task", "user", "GET it twice", 0, { inputIntent: "turn_start" }),
        tool("tool-1", 1),
        message("op-side", "user", "what are you doing?", 5, { inputIntent: "steer" }),
        message(reply, "assistant", "Fetching the first URL.", 6),
        tool("tool-2", 9),
        message("final", "assistant", "FINISHED", 20),
      ],
      isWorking: false,
      runningRunId: null,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
      expandedWorkGroupIds: new Set(),
    });
    const order = rows.map((row) => (row.kind === "message" ? (row.message.id as string) : row.kind));
    // The reply sits right under its question; the run's work after it still folds, then the final answer.
    expect(order).toEqual(["task", "turn-fold", "op-side", reply, "turn-fold", "final"]);
  });
});
