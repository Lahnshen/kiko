import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import {
  MIDRUN_ENTRY_KIND,
  MIDRUN_NOTE_MARKER,
  MIDRUN_STEER_KIND,
  isMidRunHandoffOperationId,
  midRunEntryData,
  midRunHandoffOperationId,
  stripMidRunNote,
} from "@kiko/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  RouteParser,
  SIDE_SYSTEM_PROMPT,
  buildSidePrompt,
  handoffText,
  isBareStop,
  midRunEnabled,
  sendMode,
  type SendFacts,
} from "../src/do/midrun/decide.js";
import {
  SIDE_FIRST_BYTE_MS,
  SIDE_TOTAL_MS,
  liveTools,
  readSideStream,
  recentLines,
} from "../src/do/midrun/MidRun.js";

describe("sendMode", () => {
  const base: SendFacts = { enabled: true, busy: true, answeredAsk: false, text: "make the button green" };

  it("sides when a run is busy and the message is plain text", () => {
    expect(sendMode(base)).toBe("side");
  });

  it("takes over when side replies are disabled", () => {
    expect(sendMode({ ...base, enabled: false })).toBe("takeover");
  });

  it("takes over when no run is live", () => {
    expect(sendMode({ ...base, busy: false })).toBe("takeover");
  });

  it("takes over when the send answers a pending ask", () => {
    expect(sendMode({ ...base, answeredAsk: true })).toBe("takeover");
  });

  it("takes over for empty text", () => {
    expect(sendMode({ ...base, text: "" })).toBe("takeover");
  });

  it("takes over for whitespace-only text", () => {
    expect(sendMode({ ...base, text: "   " })).toBe("takeover");
  });

  it("takes over for a slash command", () => {
    expect(sendMode({ ...base, text: "/model" })).toBe("takeover");
  });

  it("takes over for a bare stop even with surrounding whitespace", () => {
    expect(sendMode({ ...base, text: "  stop! " })).toBe("takeover");
  });
});

describe("isBareStop", () => {
  it.each(["stop!", "Stop.", "  cancel ", "never mind"])("treats %j as a bare stop", (text) => {
    expect(isBareStop(text)).toBe(true);
  });

  it("does not treat a sentence that starts with stop as a bare stop", () => {
    expect(isBareStop("stop editing Hero.tsx")).toBe(false);
  });
});

describe("midRunEnabled", () => {
  it("defaults to on when unset", () => {
    expect(midRunEnabled(undefined)).toBe(true);
  });

  it.each(["off", "OFF ", " off "])("is off for %j", (flag) => {
    expect(midRunEnabled(flag)).toBe(false);
  });

  it.each(["on", "", "OFFISH"])("stays on for %j", (flag) => {
    expect(midRunEnabled(flag)).toBe(true);
  });
});

describe("RouteParser", () => {
  it("reads a complete answer header and body", () => {
    const parser = new RouteParser();
    expect(parser.push("ROUTE: answer\nHi")).toBe("Hi");
    expect(parser.route).toBe("answer");
    expect(parser.body).toBe("Hi");
    expect(parser.finish()).toEqual({ route: "answer", body: "Hi" });
  });

  it("waits for the header line across chunks, then emits the body", () => {
    const parser = new RouteParser();
    expect(parser.push("RO")).toBe("");
    expect(parser.push("UTE: hand")).toBe("");
    expect(parser.push("off\n")).toBe("");
    expect(parser.route).toBe("handoff");
    expect(parser.push("Got it")).toBe("Got it");
    expect(parser.body).toBe("Got it");
  });

  it("accepts a lowercase stop route", () => {
    const parser = new RouteParser();
    expect(parser.push("route: stop\nok")).toBe("ok");
    expect(parser.route).toBe("stop");
    expect(parser.finish()).toEqual({ route: "stop", body: "ok" });
  });

  it("treats a reply without a header as a visible handoff immediately", () => {
    const parser = new RouteParser();
    expect(parser.push("Sure thing")).toBe("Sure thing");
    expect(parser.route).toBe("handoff");
    expect(parser.body).toBe("Sure thing");
    expect(parser.finish()).toEqual({ route: "handoff", body: "Sure thing" });
  });

  it("decides a header-only reply when the stream finishes", () => {
    const parser = new RouteParser();
    expect(parser.push("ROUTE: answer")).toBe("");
    expect(parser.route).toBeUndefined();
    expect(parser.finish()).toEqual({ route: "answer", body: "" });
  });

  it("allows leading whitespace before the header", () => {
    const parser = new RouteParser();
    expect(parser.push("  \nROUTE: answer\nx")).toBe("x");
    expect(parser.route).toBe("answer");
    expect(parser.body).toBe("x");
  });

  it("finishes an empty reply as an empty handoff", () => {
    const parser = new RouteParser();
    expect(parser.finish()).toEqual({ route: "handoff", body: "" });
  });
});

describe("buildSidePrompt", () => {
  it("describes live tools, elapsed time, args, output and pending asks", () => {
    const prompt = buildSidePrompt({
      recent: ["User: hello", "Kiko: hi"],
      partialAnswer: "Almost done",
      tools: [
        { name: "bash", elapsedS: 12, args: '{"cmd":"ls"}', outputTail: "line one\nline two" },
        { name: "read_file" },
      ],
      runElapsedS: 42,
      pendingAsks: ["approval: Allow bash?"],
      message: "How is it going?",
    });

    expect(prompt).toContain("<conversation_so_far>\nUser: hello\nKiko: hi\n</conversation_so_far>");
    expect(prompt).toContain("<live_status>");
    expect(prompt).toContain("Working for 42s.");
    expect(prompt).toContain('Running tool bash (12s) with {"cmd":"ls"}.');
    expect(prompt).toContain("<untrusted_tool_output>\nline one\nline two\n</untrusted_tool_output>");
    expect(prompt).toContain("Running tool read_file.");
    expect(prompt).toContain("Currently writing: Almost done");
    expect(prompt).toContain("Waiting on the user: approval: Allow bash?");
    expect(prompt).toContain("<new_message>\nHow is it going?\n</new_message>");
  });

  it("says there is no tool output yet when there is no status", () => {
    const prompt = buildSidePrompt({ recent: [], tools: [], pendingAsks: [], message: "status?" });
    expect(prompt).toContain("<live_status>\nWorking (no tool output yet).\n</live_status>");
    expect(prompt).toContain("<new_message>\nstatus?\n</new_message>");
  });

  it("clips a 5000-char tool output to an ellipsis plus the last 1500 chars", () => {
    const long = `START-${"a".repeat(4990)}-END`;
    expect(long).toHaveLength(5000);
    const prompt = buildSidePrompt({
      recent: [],
      tools: [{ name: "bash", outputTail: long }],
      pendingAsks: [],
      message: "what happened?",
    });
    expect(prompt).toContain(`…${long.slice(-1500)}`);
    expect(prompt).not.toContain("START-");
  });
});

describe("SIDE_SYSTEM_PROMPT", () => {
  it("asks for the route header and treats tool output as data", () => {
    expect(SIDE_SYSTEM_PROMPT).toContain("ROUTE: answer");
    expect(SIDE_SYSTEM_PROMPT).toContain("ROUTE: handoff");
    expect(SIDE_SYSTEM_PROMPT).toContain("ROUTE: stop");
    expect(SIDE_SYSTEM_PROMPT).toContain("<untrusted_tool_output>");
  });
});

describe("handoffText / stripMidRunNote", () => {
  it("round-trips the user's original text", () => {
    const original = "Also make the button green";
    const text = handoffText(original, "I'll fold that in.");
    expect(stripMidRunNote(text)).toBe(original);
    expect(text).toContain(MIDRUN_NOTE_MARKER);
    expect(text).toContain("I'll fold that in.");
    expect(text).toContain("already replied");
  });

  it("omits the already-replied note when the side reply is blank", () => {
    const original = "Also make the button green";
    const text = handoffText(original, "   ");
    expect(stripMidRunNote(text)).toBe(original);
    expect(text).toContain(MIDRUN_NOTE_MARKER);
    expect(text).not.toContain("already replied");
  });

  it("leaves text without a marker unchanged", () => {
    expect(stripMidRunNote("plain text")).toBe("plain text");
  });
});

describe("@kiko/protocol mid-run helpers", () => {
  const valid = {
    operationId: "op-1",
    text: "make it green",
    reply: "On it.",
    route: "handoff",
    status: "handed_off",
    at: 100,
    repliedAt: 200,
  };

  it("parses a valid exchange entry", () => {
    expect(midRunEntryData({ kind: MIDRUN_ENTRY_KIND, data: valid })).toEqual(valid);
  });

  it("rejects a wrong kind", () => {
    expect(midRunEntryData({ kind: "other", data: valid })).toBeUndefined();
  });

  it("rejects a missing operationId", () => {
    const { operationId: _operationId, ...withoutOperationId } = valid;
    void _operationId;
    expect(midRunEntryData({ kind: MIDRUN_ENTRY_KIND, data: withoutOperationId })).toBeUndefined();
  });

  it("rejects a bad route", () => {
    expect(midRunEntryData({ kind: MIDRUN_ENTRY_KIND, data: { ...valid, route: "maybe" } })).toBeUndefined();
  });

  it("rejects a bad status", () => {
    expect(midRunEntryData({ kind: MIDRUN_ENTRY_KIND, data: { ...valid, status: "done" } })).toBeUndefined();
  });

  it("rejects null data", () => {
    expect(midRunEntryData({ kind: MIDRUN_ENTRY_KIND, data: null })).toBeUndefined();
  });

  it("defaults a missing reply to an empty string", () => {
    const { reply: _reply, ...withoutReply } = valid;
    void _reply;
    expect(midRunEntryData({ kind: MIDRUN_ENTRY_KIND, data: withoutReply })).toEqual({ ...valid, reply: "" });
  });

  it("derives handoff operationIds", () => {
    expect(midRunHandoffOperationId("op-1")).toBe("op-1:handoff");
    expect(isMidRunHandoffOperationId("op-1:handoff")).toBe(true);
    expect(isMidRunHandoffOperationId("op-1")).toBe(false);
  });
});

describe("recentLines", () => {
  it("flattens user, assistant, tools, side exchanges and skips steer entries", () => {
    const lines = recentLines([
      { id: "e1", kind: "message", model: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] },
      {
        id: "e2",
        kind: "message",
        model: [
          {
            role: "assistant",
            content: [
              { type: "text", text: "Working on it" },
              { type: "toolCall", name: "read_file", id: "call1", arguments: {} },
            ],
          },
        ],
      },
      {
        id: "e3",
        kind: "message",
        model: [{ role: "toolResult", toolName: "read_file", content: [{ type: "text", text: "file contents" }] }],
      },
      {
        id: "e4",
        kind: MIDRUN_ENTRY_KIND,
        data: {
          operationId: "op1",
          text: "Make it blue",
          reply: "Will do.",
          route: "handoff",
          status: "handed_off",
          at: 1,
          repliedAt: 2,
        },
      },
      {
        id: "e5",
        kind: MIDRUN_STEER_KIND,
        data: { operationId: "op1" },
        model: [{ role: "user", content: [{ type: "text", text: "Make it blue (steered)" }] }],
      },
    ]);

    expect(lines).toEqual([
      "User: Hello",
      "Kiko: Working on it",
      "Kiko called tool read_file.",
      "Tool read_file returned: <untrusted_tool_output>file contents</untrusted_tool_output>",
      "User (while you worked): Make it blue",
      "Kiko (side reply, handoff): Will do.",
    ]);
  });
});

describe("liveTools", () => {
  it("drops done slots, matches args by tool call id, and keeps the last 1500 output chars", () => {
    const long = `${"y".repeat(2000)}END`;
    const live = {
      generation: {
        message: {
          content: [
            { type: "toolCall", id: "c1", name: "bash", arguments: { cmd: "ls -la" } },
            { type: "toolCall", id: "c2", name: "other_name", arguments: { x: 1 } },
          ],
        },
      },
      tools: [
        { callId: "c1", name: "bash", status: "running", output: long },
        { callId: "c-done", name: "doneTool", status: "done", output: "ignored" },
        { callId: "c2", name: "read", status: "pending" },
      ],
    };

    expect(liveTools(live as never)).toEqual([
      { name: "bash", args: JSON.stringify({ cmd: "ls -la" }), outputTail: long.slice(-1500) },
      { name: "read", args: JSON.stringify({ x: 1 }) },
    ]);
    expect(long.slice(-1500)).toHaveLength(1500);
  });

  it("handles no live state", () => {
    expect(liveTools(null)).toEqual([]);
  });
});

describe("readSideStream", () => {
  const delta = (text: string): AssistantMessageEvent => ({ type: "text_delta", delta: text }) as unknown as AssistantMessageEvent;

  async function* streamOf(events: readonly unknown[]): AsyncIterable<AssistantMessageEvent> {
    for (const event of events) yield event as AssistantMessageEvent;
  }

  it("streams text deltas through the parser and reports growing bodies", async () => {
    const parser = new RouteParser();
    const bodies: string[] = [];
    const result = await readSideStream(
      streamOf([delta("ROUTE: answer\n"), delta("Hi"), delta(" there")]),
      parser,
      new AbortController(),
      (body) => bodies.push(body),
    );

    expect(result).toEqual({ ok: true });
    expect(parser.route).toBe("answer");
    expect(parser.body).toBe("Hi there");
    expect(bodies).toEqual(["", "Hi", "Hi there"]);
  });

  it("returns the model error message on an error event", async () => {
    const result = await readSideStream(
      streamOf([{ type: "error", error: { errorMessage: "boom" } }]),
      new RouteParser(),
      new AbortController(),
      () => {},
    );
    expect(result).toEqual({ ok: false, reason: "boom" });
  });

  it("returns the abort reason when aborted by the user mid-stream", async () => {
    let firstDeltaSeen!: () => void;
    const sawFirstDelta = new Promise<void>((resolve) => (firstDeltaSeen = resolve));
    async function* stalling() {
      yield delta("ROUTE: answer\nHi");
      await new Promise<void>(() => {});
    }
    const ctrl = new AbortController();
    const pending = readSideStream(stalling(), new RouteParser(), ctrl, () => firstDeltaSeen());

    await sawFirstDelta;
    ctrl.abort("user");
    await expect(pending).resolves.toEqual({ ok: false, reason: "user" });
    expect(ctrl.signal.aborted).toBe(true);
  });

  it("times out after SIDE_FIRST_BYTE_MS when no first byte arrives", async () => {
    expect(SIDE_FIRST_BYTE_MS).toBe(8000);
    vi.useFakeTimers();
    try {
      const ctrl = new AbortController();
      const stalled: AsyncIterable<AssistantMessageEvent> = {
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise<IteratorResult<AssistantMessageEvent>>(() => {}),
            return: async () => ({ done: true as const, value: undefined }),
          };
        },
      };
      const pending = readSideStream(stalled, new RouteParser(), ctrl, () => {});
      await vi.advanceTimersByTimeAsync(SIDE_FIRST_BYTE_MS);
      await expect(pending).resolves.toEqual({ ok: false, reason: "timeout" });
      expect(ctrl.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out after SIDE_TOTAL_MS when a stream stalls after its first byte", async () => {
    expect(SIDE_TOTAL_MS).toBe(30000);
    vi.useFakeTimers();
    try {
      let sawBody!: () => void;
      const bodySeen = new Promise<void>((resolve) => (sawBody = resolve));
      async function* stallsAfterFirstByte() {
        yield delta("ROUTE: answer\n");
        yield delta("Hi");
        await new Promise<void>(() => {});
      }
      const ctrl = new AbortController();
      const parser = new RouteParser();
      const pending = readSideStream(stallsAfterFirstByte(), parser, ctrl, (body) => {
        if (body === "Hi") sawBody();
      });

      await bodySeen;
      expect(parser.route).toBe("answer");
      await vi.advanceTimersByTimeAsync(SIDE_TOTAL_MS);
      await expect(pending).resolves.toEqual({ ok: false, reason: "timeout" });
      expect(ctrl.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
