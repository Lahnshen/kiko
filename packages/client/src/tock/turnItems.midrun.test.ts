import { MIDRUN_STEER_KIND, type EntryRecord, type MidRunEntryData } from "@kiko/protocol";
import { describe, expect, it } from "vitest";

import { kikoTimelineInput, type KikoTimelineSource } from "./turnItems";

const T0 = Date.UTC(2026, 10, 30, 9, 0, 0);
const at = (second: number) => T0 + second * 1000;

const source = (entries: EntryRecord[], overrides: Partial<KikoTimelineSource> = {}): KikoTimelineSource => ({
  threadId: "thread-1",
  entries,
  live: null,
  steps: {},
  now: at(10),
  ...overrides,
});

const midrunEntry = (overrides: Partial<MidRunEntryData> = {}, id = "m1"): EntryRecord => ({
  id,
  kind: "kiko.midrun",
  data: {
    operationId: "op-1",
    text: "Also add tests",
    reply: "Sure, noted.",
    route: "answer",
    status: "answered",
    at: at(2),
    repliedAt: at(3),
    ...overrides,
  },
});

const userEntry = (id = "e1", content = "Check the build"): EntryRecord => ({
  id,
  kind: "message",
  model: [{ role: "user", content, timestamp: at(0) }],
});

const answerEntry = (id = "e3", second = 5, text = "Done checking."): EntryRecord => ({
  id,
  kind: "message",
  model: [{ role: "assistant", timestamp: at(second), stopReason: "stop", content: [{ type: "text", text }] }],
});

describe("kikoTimelineInput mid-run side replies", () => {
  it("renders a side exchange in place, inside the current run", () => {
    const entries: EntryRecord[] = [
      userEntry(),
      {
        id: "e2",
        kind: "message",
        model: [
          {
            role: "assistant",
            timestamp: at(1),
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "call-1", name: "file_read", arguments: { path: "/repo/build.log" } }],
          },
        ],
      },
      midrunEntry(),
      {
        id: "e3",
        kind: "message",
        model: [
          { role: "toolResult", toolCallId: "call-1", toolName: "file_read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: at(4) },
          { role: "assistant", timestamp: at(5), stopReason: "stop", content: [{ type: "text", text: "Done checking." }] },
        ],
      },
    ];

    const input = kikoTimelineInput(source(entries));
    const items = input.visibleTurnItems.map(({ item }) => item);
    expect(items.map((item) => [item.type, item.id])).toEqual([
      ["user_message", "e1:0"],
      ["dynamic_tool", "call-1"],
      ["user_message", "midrun:op-1:user"],
      ["assistant_message", "midrun:op-1:reply"],
      ["assistant_message", `text:${at(5)}:0`],
    ]);
    expect(items[2]).toMatchObject({
      type: "user_message",
      status: "completed",
      messageId: "op-1",
      text: "Also add tests",
      attachments: [],
      inputIntent: "steer",
      createdBy: "user",
      creationSource: "web",
    });
    expect(items[3]).toMatchObject({
      type: "assistant_message",
      status: "completed",
      messageId: "midrun:op-1:reply",
      text: "Sure, noted.",
      streaming: false,
    });
    expect(items[2]?.startedAt?.epochMilliseconds).toBe(at(2));
    expect(items[3]?.startedAt?.epochMilliseconds).toBe(at(3));
    expect(new Set(items.map((item) => item.runId))).toEqual(new Set(["run:e1:0"]));
    expect(input.latestRun).toMatchObject({ runId: "run:e1:0", status: "completed" });
  });

  it("gives an empty side reply only its side user message", () => {
    const input = kikoTimelineInput(
      source([userEntry(), midrunEntry({ reply: "   " }), answerEntry("e2", 5, "Done.")]),
    );
    const items = input.visibleTurnItems.map(({ item }) => item);
    expect(items.filter((item) => item.id.startsWith("midrun:")).map((item) => [item.type, item.id])).toEqual([
      ["user_message", "midrun:op-1:user"],
    ]);
    expect(new Set(items.map((item) => item.runId))).toEqual(new Set(["run:e1:0"]));
  });

  it("hides a kiko.midrun.steer handoff entry without starting a new run", () => {
    const entries: EntryRecord[] = [
      userEntry(),
      {
        id: "s1",
        kind: MIDRUN_STEER_KIND,
        model: [{ role: "user", content: "Also make the button green", timestamp: at(1) }],
      },
      answerEntry("e2", 2, "Done."),
    ];

    const input = kikoTimelineInput(source(entries));
    const items = input.visibleTurnItems.map(({ item }) => item);
    expect(items.map((item) => [item.type, item.id])).toEqual([
      ["user_message", "e1:0"],
      ["assistant_message", `text:${at(2)}:0`],
    ]);
    expect(items.some((item) => item.type === "user_message" && item.text.includes("button green"))).toBe(false);
    expect(new Set(items.map((item) => item.runId))).toEqual(new Set(["run:e1:0"]));
    expect(input.latestRun).toMatchObject({ runId: "run:e1:0" });
  });

  it("ignores a malformed kiko.midrun entry without an operationId", () => {
    const malformed: EntryRecord = {
      id: "bad",
      kind: "kiko.midrun",
      data: {
        text: "no id",
        reply: "reply",
        route: "answer",
        status: "answered",
        at: at(1),
        repliedAt: at(2),
      },
    };

    expect(kikoTimelineInput(source([malformed])).visibleTurnItems).toEqual([]);

    const input = kikoTimelineInput(source([userEntry(), malformed, answerEntry("e2", 3, "Done.")]));
    expect(input.visibleTurnItems.map(({ item }) => [item.type, item.id])).toEqual([
      ["user_message", "e1:0"],
      ["assistant_message", `text:${at(3)}:0`],
    ]);
    expect(new Set(input.visibleTurnItems.map(({ item }) => item.runId))).toEqual(new Set(["run:e1:0"]));
  });
});
