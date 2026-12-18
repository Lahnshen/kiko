import type { AssistantMessage, EntryRecord, LiveState } from "@kiko/protocol";
import { fillSentence, TOOL_SENTENCES } from "@kiko/protocol/work-log/sentences";
import { describe, expect, it } from "vitest";

import { deriveMessagesTimelineRows } from "../timeline/MessagesTimeline.logic";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../timeline/session-logic";
import { turnItemOutputImages, turnItemOutputText } from "../work-log/itemDetail";
import { ASK_APPROVAL_OPTIONS, kikoTimelineInput, type KikoTimelineSource } from "./turnItems";

const T0 = Date.UTC(2026, 10, 30, 9, 0, 0);
const at = (second: number) => T0 + second * 1000;

const turn: EntryRecord[] = [
  { id: "e1", kind: "message", model: [{ role: "user", content: "Check the build", timestamp: at(0) }] },
  {
    id: "e2",
    kind: "message",
    model: [
      {
        role: "assistant",
        timestamp: at(1),
        stopReason: "toolUse",
        content: [
          { type: "thinking", thinking: "Looking at the logs first." },
          { type: "toolCall", id: "call-1", name: "file_read", arguments: { path: "/repo/build.log" } },
          { type: "toolCall", id: "call-2", name: "http_request", arguments: { url: "https://ci.example.com" } },
        ],
      },
      { role: "toolResult", toolCallId: "call-1", toolName: "file_read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: at(3) },
      { role: "toolResult", toolCallId: "call-2", toolName: "http_request", content: [{ type: "text", text: "502" }], isError: true, timestamp: at(4) },
      { role: "assistant", timestamp: at(5), stopReason: "stop", content: [{ type: "text", text: "The build is **green**." }] },
    ],
  },
];

const source = (overrides: Partial<KikoTimelineSource> = {}): KikoTimelineSource => ({
  threadId: "thread-1",
  entries: turn,
  live: null,
  steps: { [`${at(1)}:0`]: { id: `${at(1)}:0`, kind: "thinking", startedAt: at(1), endedAt: at(2), status: "done" } },
  now: at(10),
  ...overrides,
});

const rowsOf = (input: ReturnType<typeof kikoTimelineInput>) =>
  deriveMessagesTimelineRows({
    pendingApprovalRequestIds: new Set(input.pendingApprovals.map((approval) => approval.requestId)),
    timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({ visibleTurnItems: input.visibleTurnItems, optimisticMessages: [] }),
    latestRun: input.latestRun,
    runningRunId: input.runningRunId,
    isWorking: input.isWorking,
    activeTurnStartedAt: input.activeTurnStartedAt,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
  });

describe("kikoTimelineInput", () => {
  it("records a turn as t3code's turn items, in order, under one run", () => {
    const input = kikoTimelineInput(source());
    expect(input.visibleTurnItems.map(({ item }) => [item.type, item.id, item.status])).toEqual([
      ["user_message", "e1:0", "completed"],
      ["reasoning", `${at(1)}:0`, "completed"],
      ["dynamic_tool", "call-1", "completed"],
      ["dynamic_tool", "call-2", "failed"],
      ["assistant_message", `text:${at(5)}:0`, "completed"],
    ]);
    expect(new Set(input.visibleTurnItems.map(({ item }) => item.runId))).toEqual(new Set(["run:e1:0"]));
    expect(input.latestRun).toMatchObject({ runId: "run:e1:0", status: "completed" });
    expect(input.isWorking).toBe(false);
  });

  it("folds a finished turn into t3code's 'Worked for' row above the answer", () => {
    const rows = rowsOf(kikoTimelineInput(source()));
    expect(rows.map((row) => row.kind)).toEqual(["message", "turn-fold", "message"]);
    const fold = rows[1];
    expect(fold?.kind === "turn-fold" && fold.label).toBe("Worked for 5s");
  });

  it("streams the live message as running reasoning and tools while the run is working", () => {
    const live: LiveState = {
      run: { taskId: "task-1", turns: 1 },
      generation: {
        attempt: 1,
        message: {
          role: "assistant",
          timestamp: at(6),
          content: [
            { type: "thinking", thinking: "Now the deploy." },
            { type: "toolCall", id: "call-3", name: "codemode", arguments: { code: "deploy()" } },
          ],
        } satisfies AssistantMessage,
      },
      tools: [{ callId: "call-3", name: "codemode", status: "running", output: "deploying…" }],
    };
    const input = kikoTimelineInput(source({ live }));
    const tail = input.visibleTurnItems.slice(-2).map(({ item }) => [item.type, item.status]);
    expect(tail).toEqual([
      ["reasoning", "completed"],
      ["command_execution", "running"],
    ]);
    const tool = input.visibleTurnItems.at(-1)?.item;
    expect(tool?.type === "command_execution" && tool.output).toBe("deploying…");
    expect(input.isWorking).toBe(true);
    expect(input.runningRunId).toBe("run:e1:0");
    expect(rowsOf(input).some((row) => row.kind === "work-live" || row.kind === "work")).toBe(true);
  });

  it("marks a stopped turn interrupted and keeps its stop as t3code's run_interrupt_result", () => {
    const stopped: EntryRecord[] = [
      turn[0]!,
      {
        id: "e3",
        kind: "message",
        model: [
          {
            role: "assistant",
            timestamp: at(2),
            stopReason: "aborted",
            content: [{ type: "toolCall", id: "call-9", name: "codemode", arguments: {} }],
          },
        ],
      },
    ];
    const input = kikoTimelineInput(source({ entries: stopped }));
    expect(input.visibleTurnItems.map(({ item }) => [item.type, item.status])).toEqual([
      ["user_message", "completed"],
      ["command_execution", "interrupted"],
      ["run_interrupt_result", "completed"],
    ]);
    expect(input.latestRun?.status).toBe("interrupted");
  });

  it("names a routine's run as a scheduled task and drops its tag from the text", () => {
    // Both the renamed `kiko.routine` kind and the legacy `tock.routine` stored entries are recognised.
    for (const kind of ["kiko.routine", "tock.routine"] as const) {
      const routine: EntryRecord = { id: "r1", kind, data: { name: "standup" }, model: [{ role: "user", content: "[routine:standup] Post the standup", timestamp: at(0) }] };
      const [row] = kikoTimelineInput(source({ entries: [routine] })).visibleTurnItems;
      expect(row?.item).toMatchObject({ type: "user_message", text: "Post the standup", scheduledTaskId: "standup", createdBy: "system" });
    }
  });

  it("hands image blocks to t3code as image attachments with data URLs", () => {
    const withImage: EntryRecord = {
      id: "i1",
      kind: "message",
      model: [{ role: "user", timestamp: at(0), content: [{ type: "text", text: "Look" }, { type: "image", data: "AAAA", mimeType: "image/png" }] }],
    };
    const input = kikoTimelineInput(source({ entries: [withImage] }));
    expect(input.visibleTurnItems[0]?.item).toMatchObject({ type: "user_message", text: "Look", attachments: [{ type: "image", id: "i1:0:image:1", mimeType: "image/png" }] });
    expect(input.attachmentUrlById.get("i1:0:image:1")).toBe("data:image/png;base64,AAAA");
  });

  describe("provider retries", () => {
    const toolTurn: EntryRecord = {
      id: "r1",
      kind: "message",
      model: [
        { role: "user", content: "Run the flaky job", timestamp: at(0) },
        { role: "assistant", timestamp: at(1), stopReason: "toolUse", content: [{ type: "toolCall", id: "call-a", name: "memory_search", arguments: { query: "a" } }] },
        { role: "toolResult", toolCallId: "call-a", toolName: "memory_search", content: [{ type: "text", text: "ok" }], isError: false, timestamp: at(2) },
      ],
    };
    const failure = (id: string, second: number): EntryRecord => ({
      id,
      kind: "message",
      model: [{ role: "assistant", timestamp: at(second), stopReason: "error", errorMessage: "overloaded (529)", content: [] } as AssistantMessage],
    });
    const errorItems = (input: ReturnType<typeof kikoTimelineInput>) => input.visibleTurnItems.flatMap(({ item }) => (item.type === "error" ? [item] : []));
    const running: LiveState = { run: { taskId: "task-1", turns: 2 }, generation: { attempt: 2, retry: { at: at(9), error: "overloaded (529)" } } };

    it("keeps one retrying error item while the provider retries, never one per try", () => {
      const input = kikoTimelineInput(source({ entries: [toolTurn, failure("f1", 3), failure("f2", 4)], live: running, now: at(7) }));
      expect(errorItems(input)).toEqual([expect.objectContaining({ id: "f1:0:error", status: "running", retry: { attempt: 2, maxAttempts: null, retryDelayMs: 2000 } })]);
      const labels = rowsOf(input).flatMap((row) => (row.kind === "work" || row.kind === "work-live" ? (row.kind === "work" ? row.groupedEntries : [row.entry]) : [])).map((entry) => entry.label);
      expect(labels.filter((label) => label.startsWith("Provider error"))).toEqual([]);
      expect(labels).toContain("Retrying provider (2)");
    });

    it("settles the retries as one failed item: Provider error after n retries", () => {
      const input = kikoTimelineInput(source({ entries: [toolTurn, failure("f1", 3), failure("f2", 4), failure("f3", 5), failure("f4", 6)], now: at(10) }));
      expect(errorItems(input)).toEqual([expect.objectContaining({ id: "f1:0:error", status: "failed", retry: { attempt: 3, maxAttempts: null, retryDelayMs: null } })]);
      const failed = rowsOf(input).filter((row) => row.kind === "work" && row.groupedEntries.some((entry) => entry.itemType === "error"));
      expect(failed).toHaveLength(1);
      expect(failed[0]?.kind === "work" && failed[0].groupedEntries[0]?.label).toBe("Provider error after 3 retries");
    });

    it("marks the item recovered when a later try answers", () => {
      const answer: EntryRecord = { id: "ok", kind: "message", model: [{ role: "assistant", timestamp: at(8), stopReason: "stop", content: [{ type: "text", text: "Done." }] }] };
      const input = kikoTimelineInput(source({ entries: [toolTurn, failure("f1", 3), failure("f2", 4), answer], now: at(10) }));
      expect(errorItems(input)).toEqual([expect.objectContaining({ status: "completed", retry: { attempt: 2, maxAttempts: null, retryDelayMs: null } })]);
      expect(input.latestRun?.status).toBe("completed");
    });

    it("keeps a single failure without retries as t3code's plain Provider error", () => {
      const input = kikoTimelineInput(source({ entries: [toolTurn, failure("f1", 3)], now: at(10) }));
      expect(errorItems(input)).toEqual([expect.not.objectContaining({ retry: expect.anything() })]);
      expect(input.latestRun?.status).toBe("failed");
    });

    it("itemizes a failed run's work like t3code (itemizedFailedRunIds): loose rows, no Worked for fold", () => {
      const rows = rowsOf(kikoTimelineInput(source({ entries: [toolTurn, failure("f1", 3)], now: at(10) })));
      expect(rows.map((row) => row.kind)).toEqual(["message", "work", "work"]);
      expect(rows.some((row) => row.kind === "turn-fold")).toBe(false);
    });
  });

  describe("asks", () => {
    const askTurn = (name: string, args: Record<string, unknown>, answer?: string): EntryRecord => ({
      id: "a1",
      kind: "message",
      model: [
        { role: "user", content: "Ship it", timestamp: at(0) },
        { role: "assistant", timestamp: at(1), stopReason: "toolUse", content: [{ type: "toolCall", id: "call-stage", name: "codemode", arguments: { description: "Stage the change", code: "return 1" } }] },
        { role: "toolResult", toolCallId: "call-stage", toolName: "codemode", content: [{ type: "text", text: "staged" }], isError: false, timestamp: at(2) },
        { role: "assistant", timestamp: at(3), stopReason: "toolUse", content: [{ type: "toolCall", id: "call-ask", name, arguments: args }] },
        ...(answer === undefined ? [] : [{ role: "toolResult" as const, toolCallId: "call-ask", toolName: name, content: [{ type: "text" as const, text: answer }], isError: false, timestamp: at(5) }]),
      ],
    });
    const waiting: LiveState = { run: { taskId: "task-1", turns: 2 } };
    const approval = { kind: "approval", question: "Ship the staged change?", summary: "Publishes it." };

    it("records an approval ask as t3code's approval_request and lists it as pending", () => {
      const input = kikoTimelineInput(source({ entries: [askTurn("ask_owner", approval)], live: waiting }));
      const item = input.visibleTurnItems.at(-1)?.item;
      expect(item).toMatchObject({ type: "approval_request", status: "waiting", requestId: "call-ask", requestKind: "permission", prompt: "Ship the staged change?", reason: "Publishes it." });
      expect(input.pendingApprovals).toEqual([expect.objectContaining({ requestId: "call-ask", detail: "Ship the staged change?", responseCapability: "live" })]);
    });

    it("pauses the live work row while an approval waits: the approval is its own row", () => {
      const rows = rowsOf(kikoTimelineInput(source({ entries: [askTurn("ask_owner", approval)], live: waiting })));
      expect(rows.some((row) => row.kind === "work-live" && row.active)).toBe(false);
      const approvalRow = rows.find((row) => row.kind === "work" && row.groupedEntries.some((entry) => entry.projectedItem?.item.type === "approval_request"));
      expect(approvalRow?.kind === "work" && approvalRow.groupedEntries).toHaveLength(1);
    });

    it("shows nothing for an ask whose arguments are still streaming, then docks it whole once the harness holds the call", () => {
      const user: EntryRecord = { id: "u1", kind: "message", model: [{ role: "user", content: "two questions", timestamp: at(0) }] };
      const partial = (args: Record<string, unknown>): AssistantMessage =>
        ({ role: "assistant", timestamp: at(1), stopReason: "toolUse", content: [{ type: "toolCall", id: "call-ask", name: "ask_owner", arguments: args }] }) as AssistantMessage;
      const streaming = (args: Record<string, unknown>, tools: LiveState["tools"] = []): LiveState => ({ run: { taskId: "task-1", turns: 1 }, generation: { attempt: 1, message: partial(args) }, tools });
      const writing = kikoTimelineInput(source({ entries: [user], live: streaming({ kind: "question", question: "Which bra" }) }));
      expect(writing.pendingQuestions).toEqual([]);
      expect(writing.visibleTurnItems.some(({ item }) => item.type === "user_input_request")).toBe(false);
      const held = kikoTimelineInput(source({ entries: [user], live: streaming({ kind: "question", question: "Which branch?", options: ["main", "dev"] }, [{ callId: "call-ask", name: "ask_owner", status: "sleeping" }]) }));
      expect(held.pendingQuestions.map((ask) => ask.questions[0]?.options.length)).toEqual([2]);
      expect(held.isWorking).toBe(false);
      expect(held.activeTurnStartedAt).toBeNull();
    });

    it("times a run that resumed after an answer from the answer, not from the send that asked", () => {
      const resumed = kikoTimelineInput(source({ entries: [askTurn("ask_owner", approval, '{"answer":"Approve"}')], live: waiting, now: at(8 * 3600) }));
      expect(resumed.isWorking).toBe(true);
      expect(resumed.activeTurnStartedAt).toBe(new Date(at(5)).toISOString());
    });

    it("drops the approval from pending once answered", () => {
      const input = kikoTimelineInput(source({ entries: [askTurn("ask_owner", approval, '{"answer":"Approve"}')], live: waiting }));
      expect(input.pendingApprovals).toEqual([]);
      expect(input.visibleTurnItems.at(-1)?.item).toMatchObject({ type: "approval_request", status: "completed" });
    });

    it("parks the run while a secret waits: not working and no live timer, then working again once it is saved", () => {
      const waitingSecret = kikoTimelineInput(source({ entries: [askTurn("request_secret", { name: "KEY", purpose: "For forecasts" })], live: waiting }));
      expect(waitingSecret.isWorking).toBe(false);
      expect(waitingSecret.activeTurnStartedAt).toBeNull();
      const saved = kikoTimelineInput(source({ entries: [askTurn("request_secret", { name: "KEY", purpose: "For forecasts" }, '{"stored":true}')], live: waiting }));
      expect(saved.isWorking).toBe(true);
    });

    it("records questions as user_input_request and secrets as secret_request", () => {
      const question = kikoTimelineInput(source({ entries: [askTurn("ask_owner", { kind: "question", question: "Which branch?", options: ["main", "dev"] })], live: waiting }));
      expect(question.visibleTurnItems.at(-1)?.item).toMatchObject({ type: "user_input_request", status: "waiting", questions: [{ question: "Which branch?", options: [{ label: "main" }, { label: "dev" }] }] });
      expect(question.pendingApprovals).toEqual([]);
      const secret = kikoTimelineInput(source({ entries: [askTurn("request_secret", { name: "KEY", purpose: "For forecasts" }, '{"stored":true}')] }));
      expect(secret.visibleTurnItems.at(-1)?.item).toMatchObject({ type: "secret_request", label: "KEY", vaultName: "KEY", reason: "For forecasts", secretStatus: "saved" });
      const richSecret = kikoTimelineInput(source({
        entries: [askTurn("request_secret", {
          name: "NPM_TOKEN",
          label: "npm Access Token (Publish)",
          placeholder: "npm_...",
          purpose: "Publish package to npm",
          origin: "https://registry.npmjs.org",
          url: "https://www.npmjs.com/settings/~/tokens",
        })],
        live: waiting,
      }));
      expect(richSecret.visibleTurnItems.at(-1)?.item).toMatchObject({
        type: "secret_request",
        label: "npm Access Token (Publish)",
        placeholder: "npm_...",
        vaultName: "NPM_TOKEN",
        origin: "https://registry.npmjs.org",
        url: "https://www.npmjs.com/settings/~/tokens",
        reason: "Publish package to npm",
        secretStatus: "pending",
      });
    });

    it("docks every waiting question and feedback request for the composer, approvals as approvals, and none once answered", () => {
      const question = kikoTimelineInput(source({ entries: [askTurn("ask_owner", { kind: "question", question: "Which branch?", options: ["main", "dev"] })], live: waiting }));
      expect(question.pendingQuestions).toEqual([{ requestId: "call-ask", questions: [{ id: "q0", header: "Question", question: "Which branch?", options: [{ label: "main", description: "" }, { label: "dev", description: "" }], multiSelect: false }], dismissible: true }]);
      const asked = kikoTimelineInput(source({ entries: [askTurn("ask_owner", approval)], live: waiting }));
      expect(asked.pendingQuestions).toEqual([]);
      expect(asked.pendingApprovals).toHaveLength(1);
      expect(asked.isWorking).toBe(false);
      const feedback = kikoTimelineInput(source({ entries: [askTurn("request_feedback", { question: "How was it?" })], live: waiting }));
      expect(feedback.pendingQuestions[0]?.questions[0]?.options.map((option) => option.label)).toEqual(["Good", "Needs work"]);
      const answered = kikoTimelineInput(source({ entries: [askTurn("ask_owner", approval, '{"answer":"Approve"}')], live: waiting }));
      expect(answered.pendingQuestions).toEqual([]);
    });

    it("docks destructive backend_call for ApprovalDock while non-destructive backend_call stays a normal tool row", () => {
      const destructive = kikoTimelineInput(source({
        entries: [askTurn("backend_call", { method: "mcp.delete", payload: { idOrName: "linear" } })],
        live: waiting,
      }));
      expect(destructive.pendingApprovals).toHaveLength(1);
      expect(destructive.pendingApprovals[0]?.detail).toBe("Allow mcp.delete (linear)?");
      expect(destructive.visibleTurnItems.at(-1)?.item).toMatchObject({
        type: "approval_request",
        status: "waiting",
        prompt: "Allow mcp.delete (linear)?",
      });

      const nonDestructive = kikoTimelineInput(source({
        entries: [askTurn("backend_call", { method: "settings.update", payload: { patch: { timezone: "UTC" } } })],
        live: waiting,
      }));
      expect(nonDestructive.pendingApprovals).toEqual([]);
      expect(nonDestructive.visibleTurnItems.at(-1)?.item.type).toBe("command_execution");
    });

    const pendingApprovalAsk = (overrides: Partial<NonNullable<KikoTimelineSource["pendingAsks"]>[number]> = {}) => ({
      askId: "ask-1",
      callId: "call-ask",
      kind: "approval" as const,
      question: "Approve this action?",
      options: ["Approve", "Deny"],
      createdAt: at(4),
      answered: false,
      ...overrides,
    });

    it("docks a computer_run call with a pending server approval ask as approval_request and pending approval", () => {
      const question = "Run on your computer: rm -rf build";
      const input = kikoTimelineInput(source({
        entries: [askTurn("computer_run", { command: "rm -rf build" })],
        live: waiting,
        pendingAsks: [pendingApprovalAsk({ question, summary: "In /repo", method: "computer_run" })],
      }));
      expect(input.visibleTurnItems.at(-1)?.item).toMatchObject({
        type: "approval_request",
        status: "waiting",
        requestId: "call-ask",
        title: question,
        requestKind: "permission",
        prompt: question,
        reason: "In /repo",
        options: ASK_APPROVAL_OPTIONS,
      });
      expect(input.pendingApprovals).toEqual([
        {
          requestId: "call-ask",
          askId: "ask-1",
          requestKind: "permission",
          createdAt: new Date(at(3)).toISOString(),
          detail: question,
          reason: "In /repo",
          method: "computer_run",
          groupKey: "computer_run",
          body: "rm -rf build",
          options: ASK_APPROVAL_OPTIONS,
          responseCapability: "live",
        },
      ]);
    });

    it("carries the complete multi-line command and its folder on a pending computer_run approval", () => {
      const command = Array.from({ length: 100 }, (_, index) => `echo line ${index} ${"x".repeat(50)}`).join("\n");
      expect(command.length).toBeGreaterThanOrEqual(5000);
      const input = kikoTimelineInput(source({
        entries: [askTurn("computer_run", { command, cwd: "/repo" })],
        live: waiting,
        pendingAsks: [pendingApprovalAsk({ question: "Run a command?", summary: "In /repo", method: "computer_run" })],
      }));
      expect(input.pendingApprovals).toEqual([
        expect.objectContaining({
          detail: "Run a command?",
          reason: "In /repo",
          body: command,
          bodyLabel: "In /repo",
        }),
      ]);
      expect(input.pendingApprovals[0]?.body).toHaveLength(command.length);

      const noCwd = kikoTimelineInput(source({
        entries: [askTurn("computer_run", { command: "ls" })],
        live: waiting,
        pendingAsks: [pendingApprovalAsk({ method: "computer_run" })],
      }));
      expect(noCwd.pendingApprovals[0]?.body).toBe("ls");
      expect(noCwd.pendingApprovals[0]?.bodyLabel).toBeUndefined();
    });

    it("carries a write approval's content, append label and base64 summary, and gives reads and other approvals no body", () => {
      const write = kikoTimelineInput(source({
        entries: [askTurn("computer_write_file", { path: "/repo/notes.md", content: "line 1\nline 2\n" })],
        live: waiting,
        pendingAsks: [pendingApprovalAsk({ method: "computer_write_file" })],
      }));
      expect(write.pendingApprovals[0]).toMatchObject({
        body: "line 1\nline 2\n",
        bodyLabel: "Write /repo/notes.md",
      });

      const append = kikoTimelineInput(source({
        entries: [askTurn("computer_write_file", { path: "/repo/notes.md", content: "more", append: true })],
        live: waiting,
        pendingAsks: [pendingApprovalAsk({ method: "computer_write_file" })],
      }));
      expect(append.pendingApprovals[0]).toMatchObject({
        body: "more",
        bodyLabel: "Add to /repo/notes.md",
      });

      const base64 = kikoTimelineInput(source({
        entries: [askTurn("computer_write_file", { path: "/repo/logo.png", content: "QUJDREVG", encoding: "base64" })],
        live: waiting,
        pendingAsks: [pendingApprovalAsk({ method: "computer_write_file" })],
      }));
      expect(base64.pendingApprovals[0]).toMatchObject({
        body: "Binary content, 8 base64 characters",
        bodyLabel: "Write /repo/logo.png",
      });

      const read = kikoTimelineInput(source({
        entries: [askTurn("computer_read_file", { path: "/etc/hosts" })],
        live: waiting,
        pendingAsks: [pendingApprovalAsk({ method: "computer_read_file" })],
      }));
      expect(read.pendingApprovals[0]?.detail).toBe("Approve this action?");
      expect(read.pendingApprovals[0]?.body).toBeUndefined();
      expect(read.pendingApprovals[0]?.bodyLabel).toBeUndefined();

      const other = kikoTimelineInput(source({
        entries: [askTurn("computer_list_files", { path: "/repo" })],
        live: waiting,
        pendingAsks: [pendingApprovalAsk({ method: "computer_list_files" })],
      }));
      expect(other.pendingApprovals[0]?.body).toBeUndefined();
      expect(other.pendingApprovals[0]?.bodyLabel).toBeUndefined();

      const ask = kikoTimelineInput(source({ entries: [askTurn("ask_owner", approval)], live: waiting }));
      expect(ask.pendingApprovals[0]).not.toHaveProperty("body");
      expect(ask.pendingApprovals[0]).not.toHaveProperty("bodyLabel");
    });

    it("docks computer_write_file and computer_save_from_kiko asks, falling back to the tool name for method and groupKey", () => {
      for (const [name, args, question] of [
        ["computer_write_file", { path: "notes.md", content: "hi" }, "Write notes.md on your computer"],
        ["computer_save_from_kiko", { file: "@file:abc", path: "copy.txt" }, "Write copy.txt on your computer"],
      ] as const) {
        const input = kikoTimelineInput(source({
          entries: [askTurn(name, args)],
          live: waiting,
          pendingAsks: [pendingApprovalAsk({ askId: `ask-${name}`, question, summary: "12 bytes" })],
        }));
        expect(input.visibleTurnItems.at(-1)?.item).toMatchObject({
          type: "approval_request",
          status: "waiting",
          title: question,
          prompt: question,
          reason: "12 bytes",
          requestKind: "permission",
          options: ASK_APPROVAL_OPTIONS,
        });
        expect(input.pendingApprovals).toEqual([
          expect.objectContaining({
            requestId: "call-ask",
            askId: `ask-${name}`,
            detail: question,
            reason: "12 bytes",
            method: name,
            groupKey: name,
          }),
        ]);
      }
    });

    it("renders a computer tool normally without an approval item when no server approval ask exists", () => {
      const input = kikoTimelineInput(source({
        entries: [askTurn("computer_run", { command: "npm test" })],
        live: waiting,
      }));
      expect(input.pendingApprovals).toEqual([]);
      expect(input.visibleTurnItems.at(-1)?.item).toMatchObject({ type: "command_execution", status: "running" });
      expect(input.visibleTurnItems.some(({ item }) => item.type === "approval_request")).toBe(false);
    });

    it("shows no approval for a computer tool once its server ask is answered or the tool has returned", () => {
      const answeredAsk = kikoTimelineInput(source({
        entries: [askTurn("computer_run", { command: "npm test" })],
        live: waiting,
        pendingAsks: [pendingApprovalAsk({ answered: true })],
      }));
      expect(answeredAsk.pendingApprovals).toEqual([]);
      expect(answeredAsk.visibleTurnItems.some(({ item }) => item.type === "approval_request")).toBe(false);

      const settled = kikoTimelineInput(source({
        entries: [askTurn("computer_run", { command: "npm test" }, "exit_code: 0")],
        live: waiting,
        pendingAsks: [pendingApprovalAsk({ answered: true })],
      }));
      expect(settled.pendingApprovals).toEqual([]);
      expect(settled.visibleTurnItems.some(({ item }) => item.type === "approval_request")).toBe(false);
    });

    it("renders pending connect_mcp OAuth card from pendingOAuth and settles into compact oauth_request receipt", () => {
      const pendingOAuth = {
        kind: "oauth" as const,
        serverId: "conn_1",
        serverName: "Notion",
        serverUrl: "https://mcp.notion.example/mcp",
        authMode: "oauth" as const,
        authUrl: "https://auth.notion.example/authorize?state=1.conn_1",
        reason: "Authorize Notion to read pages",
      };
      const pending = kikoTimelineInput(source({
        entries: [askTurn("connect_mcp", { name: "Notion", url: "https://mcp.notion.example/mcp" })],
        live: waiting,
        pendingOAuth,
      }));
      expect(pending.isWorking).toBe(false);
      expect(pending.visibleTurnItems.at(-1)?.item).toMatchObject({
        type: "oauth_request",
        oauthStatus: "pending",
        serverName: "Notion",
        authMode: "oauth",
        authUrl: "https://auth.notion.example/authorize?state=1.conn_1",
      });

      const connected = kikoTimelineInput(source({
        entries: [
          askTurn(
            "connect_mcp",
            { name: "Notion", url: "https://mcp.notion.example/mcp" },
            '{"ok":true,"connected":true,"interactive":true,"server":"Notion","toolCount":8}',
          ),
        ],
        live: waiting,
      }));
      expect(connected.isWorking).toBe(true);
      expect(connected.visibleTurnItems.at(-1)?.item).toMatchObject({
        type: "oauth_request",
        oauthStatus: "connected",
        serverName: "Notion",
        toolCount: 8,
      });

      const directApiKey = kikoTimelineInput(source({
        entries: [
          askTurn(
            "connect_mcp",
            { name: "Linear", url: "https://mcp.linear.example/mcp", apiKey: "redacted" },
            '{"ok":true,"connected":true,"authFlow":"headers","server":"Linear","toolCount":4}',
          ),
        ],
        live: waiting,
      }));
      expect(directApiKey.visibleTurnItems.at(-1)?.item.type).toBe("dynamic_tool");
    });

    it("renders connect_mcp oauth_request immediately while sleeping before pendingOAuth arrives, then upgrades with authUrl, while running apiKey calls stay dynamic_tool", () => {
      const sleepingBeforePending = kikoTimelineInput(source({
        entries: [
          askTurn("connect_mcp", {
            name: "Composio",
            url: "https://connect.composio.dev/mcp",
            authMode: "oauth",
            purpose: "Authorize Composio tools",
            headerName: "x-api-key",
            headerPrefix: "",
          }),
        ],
        live: {
          run: { taskId: "task-1", turns: 1 },
          tools: [{ callId: "call-ask", name: "connect_mcp", status: "sleeping" }],
        },
        pendingOAuth: null,
      }));
      expect(sleepingBeforePending.isWorking).toBe(false);
      expect(sleepingBeforePending.visibleTurnItems.at(-1)?.item).toMatchObject({
        type: "oauth_request",
        oauthStatus: "pending",
        serverName: "Composio",
        serverUrl: "https://connect.composio.dev/mcp",
        authMode: "oauth",
        headerName: "x-api-key",
        headerPrefix: "",
        reason: "Authorize Composio tools",
      });

      const enriched = kikoTimelineInput(source({
        entries: [
          askTurn("connect_mcp", {
            name: "Composio",
            url: "https://connect.composio.dev/mcp",
            authMode: "oauth",
          }),
        ],
        live: {
          run: { taskId: "task-1", turns: 1 },
          tools: [{ callId: "call-ask", name: "connect_mcp", status: "sleeping" }],
        },
        pendingOAuth: {
          kind: "oauth",
          serverId: "conn_comp",
          serverName: "Composio",
          serverUrl: "https://connect.composio.dev/mcp",
          authMode: "oauth",
          authUrl: "https://connect.composio.dev/oauth?state=1.conn_comp",
        },
      }));
      expect(enriched.visibleTurnItems.at(-1)?.item).toMatchObject({
        type: "oauth_request",
        oauthStatus: "pending",
        serverId: "conn_comp",
        authUrl: "https://connect.composio.dev/oauth?state=1.conn_comp",
      });

      const directRunning = kikoTimelineInput(source({
        entries: [
          askTurn("connect_mcp", {
            name: "Linear",
            url: "https://mcp.linear.example/mcp",
            apiKey: "sk-live",
          }),
        ],
        live: {
          run: { taskId: "task-1", turns: 1 },
          tools: [{ callId: "call-ask", name: "connect_mcp", status: "running" }],
        },
        pendingOAuth: null,
      }));
      expect(directRunning.isWorking).toBe(true);
      expect(directRunning.visibleTurnItems.at(-1)?.item.type).toBe("dynamic_tool");
    });
  });

  it("keeps a tool result's images for t3code's inspector (turnItemOutputImages) beside its text", () => {
    const shot: EntryRecord = {
      id: "s1",
      kind: "message",
      model: [
        { role: "user", content: "Screenshot it", timestamp: at(0) },
        { role: "assistant", timestamp: at(1), stopReason: "toolUse", content: [{ type: "toolCall", id: "call-shot", name: "codemode", arguments: { code: "return shot()" } }] },
        { role: "toolResult", toolCallId: "call-shot", toolName: "codemode", content: [{ type: "text", text: "shot taken" }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }], isError: false, timestamp: at(2) },
      ],
    };
    const item = kikoTimelineInput(source({ entries: [shot] })).visibleTurnItems.at(-1)!.item;
    expect(turnItemOutputText(item)).toBe("shot taken");
    expect(turnItemOutputImages(item)).toHaveLength(1);
  });
});

describe("a provider that reuses tool call ids across turns", () => {
  const reused: EntryRecord[] = [
    ...turn,
    { id: "e3", kind: "message", model: [{ role: "user", content: "Again", timestamp: at(60) }] },
    {
      id: "e4",
      kind: "message",
      model: [
        { role: "assistant", timestamp: at(61), stopReason: "toolUse", content: [{ type: "toolCall", id: "call-1", name: "file_read", arguments: { path: "/repo/next.log" } }] },
        { role: "toolResult", toolCallId: "call-1", toolName: "file_read", content: [{ type: "text", text: "second" }], isError: false, timestamp: at(62) },
      ],
    },
  ];
  const reads = (input: ReturnType<typeof kikoTimelineInput>) => input.visibleTurnItems.filter(({ item }) => item.type === "dynamic_tool" && item.toolName === "Read").map(({ item }) => item);

  it("gives each call its own result and a unique item id", () => {
    const [first, second] = reads(kikoTimelineInput(source({ entries: reused })));
    expect([first?.id, second?.id]).toEqual(["call-1", "call-1#1"]);
    expect([turnItemOutputText(first!), turnItemOutputText(second!)]).toEqual(["ok", "second"]);
  });

  it("times a call by its own message, not by an earlier call's step record", () => {
    const steps = { "call-1": { id: "call-1", kind: "tool" as const, startedAt: at(2), endedAt: at(3), status: "done" as const } };
    const [first, second] = reads(kikoTimelineInput(source({ entries: reused, steps })));
    expect(first?.startedAt?.epochMilliseconds).toBe(at(2));
    expect(second?.startedAt?.epochMilliseconds).toBe(at(61));
  });
});


describe("burst summaries, counted the way t3code counts them", () => {
  const burst = (id: string, at0: number, calls: { id: string; name: string; arguments: Record<string, unknown> }[], text?: string): EntryRecord => ({
    id,
    kind: "message",
    model: [
      { role: "assistant", timestamp: at(at0), stopReason: "toolUse", content: [...(text ? [{ type: "text" as const, text }] : []), ...calls.map((call) => ({ type: "toolCall" as const, ...call }))] },
      ...calls.map((call, index) => ({ role: "toolResult" as const, toolCallId: call.id, toolName: call.name, content: [{ type: "text" as const, text: "ok" }], isError: false, timestamp: at(at0 + 1 + index) })),
    ],
  });
  const entries: EntryRecord[] = [
    { id: "u", kind: "message", model: [{ role: "user", content: "Investigate", timestamp: at(0) }] },
    burst("b1", 1, [{ id: "a", name: "codemode", arguments: { description: "List the workspace", code: "return 1" } }], "First, the codebase."),
    burst("b2", 10, [{ id: "b", name: "codemode", arguments: { code: "return 2" } }, { id: "c", name: "memory_search", arguments: { query: "x" } }, { id: "d", name: "memory_search", arguments: { query: "y" } }], "Now the provider."),
    burst("b3", 20, [{ id: "e", name: "codemode", arguments: { code: "return 3" } }, { id: "f", name: "file_read", arguments: { id: "schema" } }], "Then the schema."),
    burst("b4", 30, [{ id: "g", name: "file_write", arguments: { name: "notes.md", content: "x" } }], "And a note."),
    { id: "end", kind: "message", model: [{ role: "assistant", timestamp: at(40), stopReason: "stop", content: [{ type: "text", text: "Done." }] }] },
  ];
  it("labels each burst between narration by its commands, reads, edits and tools", () => {
    const input = kikoTimelineInput(source({ entries, steps: {} }));
    const rows = deriveMessagesTimelineRows({
      pendingApprovalRequestIds: new Set(),
      timelineEntries: deriveTimelineEntriesFromVisibleTurnItems({ visibleTurnItems: input.visibleTurnItems, optimisticMessages: [] }),
      latestRun: input.latestRun,
      runningRunId: input.runningRunId,
      isWorking: input.isWorking,
      activeTurnStartedAt: input.activeTurnStartedAt,
      expandedRunIds: new Set([input.latestRun!.runId]),
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const summaries = rows.flatMap((row) => (row.kind === "work-toggle" ? [row.summary] : []));
    expect(summaries).toEqual(["Ran 1 command and used 2 tools", "Ran 1 command and read 1 file"]);
  });
});

describe("surface probes and html_render timeline projection", () => {
  const layout = [{ type: "Text", text: "Probe" }];

  it("strips a surface opened and closed inside the same assistant turn while keeping ordinals contiguous", () => {
    const entries: EntryRecord[] = [
      { id: "u1", kind: "message", model: [{ role: "user", content: "Show visual", timestamp: at(0) }] },
      {
        id: "t1",
        kind: "message",
        model: [
          {
            role: "assistant",
            timestamp: at(1),
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "s1", name: "show_surface", arguments: { id: "probe", title: "Probe", layout } }],
          },
          { role: "toolResult", toolCallId: "s1", toolName: "show_surface", content: [{ type: "text", text: JSON.stringify({ id: "probe", version: 1, status: "open" }) }], isError: false, timestamp: at(2) },
          {
            role: "assistant",
            timestamp: at(3),
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "s2", name: "update_surface", arguments: { id: "probe", close: true } }],
          },
          { role: "toolResult", toolCallId: "s2", toolName: "update_surface", content: [{ type: "text", text: JSON.stringify({ id: "probe", version: 2, status: "closed" }) }], isError: false, timestamp: at(4) },
          { role: "assistant", timestamp: at(5), stopReason: "stop", content: [{ type: "text", text: "Ready." }] },
        ],
      },
    ];
    const input = kikoTimelineInput(source({ entries, steps: {} }));
    expect(input.cardsById.size).toBe(0);
    expect(input.visibleTurnItems.map(({ item }) => item.ordinal)).toEqual(input.visibleTurnItems.map((_, i) => i));
  });

  it("preserves a surface shown in an earlier turn when closed after a steer or without a user run", () => {
    const steered: EntryRecord[] = [
      { id: "u1", kind: "message", model: [{ role: "user", content: "Start", timestamp: at(0) }] },
      {
        id: "t1",
        kind: "message",
        model: [
          {
            role: "assistant",
            timestamp: at(1),
            stopReason: "aborted",
            content: [{ type: "toolCall", id: "s1", name: "show_surface", arguments: { id: "card-1", title: "Card", layout } }],
          },
          { role: "toolResult", toolCallId: "s1", toolName: "show_surface", content: [{ type: "text", text: JSON.stringify({ id: "card-1", version: 1, status: "open" }) }], isError: false, timestamp: at(2) },
        ],
      },
      { id: "u2", kind: "message", model: [{ role: "user", content: "Close it", timestamp: at(5) }] },
      {
        id: "t2",
        kind: "message",
        model: [
          {
            role: "assistant",
            timestamp: at(6),
            stopReason: "stop",
            content: [{ type: "toolCall", id: "s2", name: "update_surface", arguments: { id: "card-1", close: true } }],
          },
          { role: "toolResult", toolCallId: "s2", toolName: "update_surface", content: [{ type: "text", text: JSON.stringify({ id: "card-1", version: 2, status: "closed" }) }], isError: false, timestamp: at(7) },
        ],
      },
    ];
    const steeredOut = kikoTimelineInput(source({ entries: steered, steps: {} }));
    expect(steeredOut.cardsById.size).toBe(1);
    const card = [...steeredOut.cardsById.values()][0];
    expect(card?.type === "surface" && card.surface.status).toBe("closed");

    const nullRun: EntryRecord[] = [
      {
        id: "a1",
        kind: "message",
        model: [
          { role: "assistant", timestamp: at(1), stopReason: "stop", content: [{ type: "toolCall", id: "s1", name: "show_surface", arguments: { id: "orphan", title: "Orphan", layout } }] },
          { role: "toolResult", toolCallId: "s1", toolName: "show_surface", content: [{ type: "text", text: JSON.stringify({ id: "orphan", version: 1, status: "open" }) }], isError: false, timestamp: at(2) },
        ],
      },
      {
        id: "a2",
        kind: "message",
        model: [
          { role: "assistant", timestamp: at(50), stopReason: "stop", content: [{ type: "toolCall", id: "s2", name: "update_surface", arguments: { id: "orphan", close: true } }] },
          { role: "toolResult", toolCallId: "s2", toolName: "update_surface", content: [{ type: "text", text: JSON.stringify({ id: "orphan", version: 2, status: "closed" }) }], isError: false, timestamp: at(51) },
        ],
      },
    ];
    expect(kikoTimelineInput(source({ entries: nullRun, steps: {} })).cardsById.size).toBe(1);
  });

  it("updates html_render metadata in place across versions", () => {
    const entries: EntryRecord[] = [
      { id: "u1", kind: "message", model: [{ role: "user", content: "Draw", timestamp: at(0) }] },
      {
        id: "t1",
        kind: "message",
        model: [
          { role: "assistant", timestamp: at(1), stopReason: "toolUse", content: [{ type: "toolCall", id: "h1", name: "html_render", arguments: { title: "V1", html: "<div/>" } }] },
          { role: "toolResult", toolCallId: "h1", toolName: "html_render", content: [{ type: "text", text: JSON.stringify({ id: "vis-1", title: "V1", version: 1, height: 240 }) }], isError: false, timestamp: at(2) },
          { role: "assistant", timestamp: at(10), stopReason: "stop", content: [{ type: "toolCall", id: "h2", name: "html_render", arguments: { id: "vis-1", title: "V2", html: "<div/>" } }] },
          { role: "toolResult", toolCallId: "h2", toolName: "html_render", content: [{ type: "text", text: JSON.stringify({ id: "vis-1", title: "V2", version: 2, height: 320 }) }], isError: false, timestamp: at(11) },
        ],
      },
    ];
    const out = kikoTimelineInput(source({ entries, steps: {} }));
    const htmlItems = out.visibleTurnItems.filter(({ item }) => item.type === "dynamic_tool" && item.toolName === "t3-code.html_render");
    expect(htmlItems).toHaveLength(1);
    expect(htmlItems[0]?.item.title).toBe("V2");
    expect(htmlItems[0]?.item.updatedAt.epochMilliseconds).toBe(at(11));
  });

  it("streams show_surface progressively while running and formats [surface-action] user messages cleanly", () => {
    const streamingEntries: EntryRecord[] = [
      {
        id: "u1",
        kind: "message",
        model: [
          {
            role: "user",
            content: '[surface-action] {"surfaceId":"edge-observatory","title":"Edge Runtime Observatory","event":"edge_budget_saved","values":{"/budget/workers":42}}',
            timestamp: at(0),
          },
        ],
      },
    ];
    const live = {
      run: { taskId: "r1", turns: 1 },
      tools: [],
      generation: {
        message: {
          role: "assistant" as const,
          timestamp: at(1),
          stopReason: "toolUse" as const,
          content: [
            {
              type: "toolCall" as const,
              id: "s-live",
              name: "show_surface",
              arguments: {
                id: "edge-live",
                title: "Edge Live",
                palette: "rose-pine",
                layout: [
                  { type: "Stats", items: [{ label: "p50", value: "14ms" }] },
                  { type: "Chart", variant: "area", labels: ["1m"], series: [{ name: "Req", values: [12] }] },
                ],
              },
            },
          ],
        },
        attempt: 1,
      },
    };
    const out = kikoTimelineInput(source({ entries: streamingEntries, live, steps: {} }));
    const userItem = out.visibleTurnItems.find(({ item }) => item.type === "user_message")?.item;
    expect(userItem?.type === "user_message" && userItem.text).toBe("Edge Runtime Observatory · Edge budget saved");
    const liveCard = [...out.cardsById.values()].find((c) => c.type === "surface");
    expect(liveCard?.type === "surface" && liveCard.surface.streaming).toBe(true);
    expect(liveCard?.type === "surface" && liveCard.surface.layout).toHaveLength(1);
    expect(liveCard?.type === "surface" && liveCard.surface.pendingTail).toBe("Chart");
  });

  it("projects successful slate_publish tool calls into inline slate cards", () => {
    const entries: EntryRecord[] = [
      { id: "u1", kind: "message", model: [{ role: "user", content: "build sprint board", timestamp: at(0) }] },
      {
        id: "a1",
        kind: "message",
        model: [
          {
            role: "assistant",
            timestamp: at(1),
            stopReason: "toolUse",
            content: [
              {
                type: "toolCall",
                id: "slate-1",
                name: "slate_publish",
                arguments: { title: "Daily Momentum", surface: "product", visibility: "public", files: {} },
              },
            ],
          },
          {
            role: "toolResult",
            toolCallId: "slate-1",
            toolName: "slate_publish",
            isError: false,
            timestamp: at(2),
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: true,
                  versionNumber: 1,
                  app: {
                    id: "app_123",
                    slug: "daily-momentum-m1zmzi",
                    title: "Daily Momentum",
                    description: "Small sprint board",
                    surface: "product",
                    visibility: "public",
                    versionNumber: 1,
                  },
                }),
              },
            ],
          },
        ],
      },
    ];
    const out = kikoTimelineInput(source({ entries, steps: {} }));
    const card = out.cardsById.get("slate-1");
    expect(card).toEqual({
      type: "slate",
      appId: "app_123",
      slug: "daily-momentum-m1zmzi",
      title: "Daily Momentum",
      description: "Small sprint board",
      surface: "product",
      visibility: "public",
      versionNumber: 1,
    });
  });
});

describe("O(1) append-only projection and canonical keys", () => {
  it("reuses exact prefix projected item references across live streaming ticks", () => {
    const sharedEntries: EntryRecord[] = [
      { id: "u1", kind: "message", model: [{ role: "user", content: "Hello", timestamp: at(0) }] },
      { id: "a1", kind: "message", model: [{ role: "assistant", timestamp: at(1), stopReason: "stop", content: [{ type: "text", text: "Hi!" }] }] },
    ];
    const sharedSteps = {};
    const tick1 = kikoTimelineInput(
      source({
        entries: sharedEntries,
        steps: sharedSteps,
        live: {
          run: { taskId: "r1", turns: 1 },
          generation: {
            attempt: 1,
            message: { role: "assistant", timestamp: at(2), content: [{ type: "text", text: "Working" }] },
          },
        },
      }),
    );
    const tick2 = kikoTimelineInput(
      source({
        entries: sharedEntries,
        steps: sharedSteps,
        live: {
          run: { taskId: "r1", turns: 1 },
          generation: {
            attempt: 1,
            message: { role: "assistant", timestamp: at(2), content: [{ type: "text", text: "Working on it..." }] },
          },
        },
      }),
    );
    expect(tick1.visibleTurnItems).toHaveLength(3);
    expect(tick2.visibleTurnItems).toHaveLength(3);
    // Prefix items keep exact referential identity (O(1) tail-only projection)
    expect(tick2.visibleTurnItems[0]).toBe(tick1.visibleTurnItems[0]);
    expect(tick2.visibleTurnItems[1]).toBe(tick1.visibleTurnItems[1]);
    // Only the live tail updated
    expect(tick2.visibleTurnItems[2]).not.toBe(tick1.visibleTurnItems[2]);
    expect(tick2.visibleTurnItems[2]?.item.type === "assistant_message" && tick2.visibleTurnItems[2].item.text).toBe("Working on it...");
  });

  it("aliases placed user entries to canonical operationId and keeps turnWorkId stable across live -> settled", () => {
    const placed = { "op-client-42": "entry-server-9" };
    const userEntry: EntryRecord = { id: "entry-server-9", kind: "message", model: [{ role: "user", content: "Deploy", timestamp: at(0) }] };
    const live = kikoTimelineInput(
      source({
        entries: [userEntry],
        steps: {},
        placed,
        live: {
          run: { taskId: "task-7", turns: 1 },
          generation: {
            attempt: 1,
            message: { role: "assistant", timestamp: at(1), content: [{ type: "text", text: "Deploying" }] },
          },
        },
      }),
    );
    const settled = kikoTimelineInput(
      source({
        entries: [
          userEntry,
          { id: "entry-server-10", kind: "message", model: [{ role: "assistant", timestamp: at(1), stopReason: "stop", content: [{ type: "text", text: "Deployed." }] }] },
        ],
        steps: {},
        placed,
        live: null,
      }),
    );
    expect(live.visibleTurnItems[0]?.item).toMatchObject({ type: "user_message", id: "op-client-42", messageId: "op-client-42", runId: "run:op-client-42" });
    expect(settled.visibleTurnItems[0]?.item).toMatchObject({ type: "user_message", id: "op-client-42", messageId: "op-client-42", runId: "run:op-client-42" });
    expect(live.turnWorkId).toBe("turn-work:run:op-client-42");
    expect(settled.turnWorkId).toBe(live.turnWorkId);
  });
});

describe("orphaned tool calls and orphaned asks from crashed earlier turns", () => {
  it("never renders a historical orphaned toolCall as running when a future run starts", () => {
    const entries: EntryRecord[] = [
      { id: "u1", kind: "message", model: [{ role: "user", content: "First try", timestamp: at(0) }] },
      {
        id: "a1",
        kind: "message",
        model: [
          {
            role: "assistant",
            timestamp: at(1),
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "orphan-call", name: "codemode", arguments: { code: "hang()" } }],
          },
        ],
      },
      { id: "u2", kind: "message", model: [{ role: "user", content: "Try again", timestamp: at(20) }] },
    ];
    const input = kikoTimelineInput(source({ entries, steps: {}, live: { run: { taskId: "task-2", turns: 1 } } }));
    const orphanItem = input.visibleTurnItems.find(({ item }) => item.id === "orphan-call")?.item;
    expect(orphanItem?.type).toBe("command_execution");
    expect(orphanItem?.status).not.toBe("running");
    expect(orphanItem?.status).toBe("completed");
  });

  it("keeps a toolCall in the current active run's latest assistant message running even before live.tools populates", () => {
    const entries: EntryRecord[] = [
      { id: "u1", kind: "message", model: [{ role: "user", content: "Run it", timestamp: at(0) }] },
      {
        id: "a1",
        kind: "message",
        model: [
          {
            role: "assistant",
            timestamp: at(1),
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "active-call", name: "codemode", arguments: { code: "run()" } }],
          },
        ],
      },
    ];
    const input = kikoTimelineInput(source({ entries, steps: {}, live: { run: { taskId: "task-1", turns: 1 } } }));
    const activeItem = input.visibleTurnItems.find(({ item }) => item.id === "active-call")?.item;
    expect(activeItem?.status).toBe("running");
  });

  it("does not mark an earlier orphaned toolCall running when a later turn reuses the same callId in live.tools", () => {
    const entries: EntryRecord[] = [
      { id: "u1", kind: "message", model: [{ role: "user", content: "First", timestamp: at(0) }] },
      {
        id: "a1",
        kind: "message",
        model: [
          {
            role: "assistant",
            timestamp: at(1),
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "call-1", name: "codemode", arguments: { code: "old()" } }],
          },
        ],
      },
      { id: "u2", kind: "message", model: [{ role: "user", content: "Second", timestamp: at(20) }] },
      {
        id: "a2",
        kind: "message",
        model: [
          {
            role: "assistant",
            timestamp: at(21),
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "call-1", name: "codemode", arguments: { code: "new()" } }],
          },
        ],
      },
    ];
    const input = kikoTimelineInput(
      source({
        entries,
        steps: {},
        live: { run: { taskId: "task-2", turns: 1 }, tools: [{ callId: "call-1", name: "codemode", status: "running" }] },
      }),
    );
    const cmds = input.visibleTurnItems.filter(({ item }) => item.type === "command_execution").map(({ item }) => item);
    expect(cmds.map((c) => [c.id, c.status])).toEqual([
      ["call-1", "completed"],
      ["call-1#1", "running"],
    ]);
  });

  it("never lets an orphaned ask from an earlier turn lock waitingOnOwner or suppress future Thinking", () => {
    const entries: EntryRecord[] = [
      { id: "u1", kind: "message", model: [{ role: "user", content: "Deploy?", timestamp: at(0) }] },
      {
        id: "a1",
        kind: "message",
        model: [
          {
            role: "assistant",
            timestamp: at(1),
            stopReason: "toolUse",
            content: [
              { type: "toolCall", id: "ask-old-approval", name: "ask_owner", arguments: { kind: "approval", question: "Approve?" } },
              { type: "toolCall", id: "ask-old-question", name: "ask_owner", arguments: { kind: "question", question: "Which?", options: ["A", "B"] } },
              { type: "toolCall", id: "ask-old-secret", name: "request_secret", arguments: { name: "API_KEY", purpose: "Auth" } },
            ],
          },
        ],
      },
      { id: "u2", kind: "message", model: [{ role: "user", content: "Never mind, do something else", timestamp: at(30) }] },
    ];
    const input = kikoTimelineInput(source({ entries, steps: {}, live: { run: { taskId: "task-2", turns: 1 } } }));
    expect(input.pendingApprovals).toEqual([]);
    expect(input.pendingQuestions).toEqual([]);
    expect(input.isWorking).toBe(true);
    expect(input.activeTurnStartedAt).toBe(new Date(at(30)).toISOString());
    const oldAskStatuses = input.visibleTurnItems
      .filter(({ item }) => item.id.startsWith("ask-old-"))
      .map(({ item }) => [item.id, item.status]);
    expect(oldAskStatuses).toEqual([
      ["ask-old-approval", "interrupted"],
      ["ask-old-question", "interrupted"],
      ["ask-old-secret", "interrupted"],
    ]);
  });

  it("marks an unanswered ask interrupted when followed by a later assistant entry or a runFailure, but keeps an active idle toolUse ask waiting", () => {
    const askEntry: EntryRecord = {
      id: "a1",
      kind: "message",
      model: [
        { role: "user", content: "Ship it", timestamp: at(0) },
        {
          role: "assistant",
          timestamp: at(1),
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "call-ask", name: "ask_owner", arguments: { kind: "question", question: "Which?", options: ["a", "b"] } }],
        },
      ],
    };

    // Idle with stopReason: "toolUse" and no runFailure and no subsequent messages -> still waiting
    const idleWaiting = kikoTimelineInput(source({ entries: [askEntry], steps: {}, live: null }));
    expect(idleWaiting.pendingQuestions).toHaveLength(1);
    expect(idleWaiting.visibleTurnItems.at(-1)?.item.status).toBe("waiting");

    // Idle with runFailure -> interrupted, not waiting
    const failedAsk = kikoTimelineInput(
      source({ entries: [askEntry], steps: {}, live: { runFailure: { reason: "error", detail: "crashed" } } }),
    );
    expect(failedAsk.pendingQuestions).toEqual([]);
    expect(failedAsk.visibleTurnItems.find(({ item }) => item.id === "call-ask")?.item.status).toBe("interrupted");

    // Followed by a subsequent assistant message -> interrupted, not waiting
    const laterAssistant: EntryRecord = {
      id: "a2",
      kind: "message",
      model: [{ role: "assistant", timestamp: at(5), stopReason: "stop", content: [{ type: "text", text: "Moved on." }] }],
    };
    const superseded = kikoTimelineInput(source({ entries: [askEntry, laterAssistant], steps: {}, live: null }));
    expect(superseded.pendingQuestions).toEqual([]);
    expect(superseded.visibleTurnItems.find(({ item }) => item.id === "call-ask")?.item.status).toBe("interrupted");
  });
});

describe("asks, stops and saved replies", () => {
  const ask = (args: Record<string, unknown>): EntryRecord[] => [
    { id: "u1", kind: "message", model: [{ role: "user", content: "Deploy", timestamp: at(0) }] },
    {
      id: "a1",
      kind: "message",
      model: [{ role: "assistant", timestamp: at(1), stopReason: "toolUse", content: [{ type: "toolCall", id: "ask-1", name: "ask_owner", arguments: args }] }],
    },
  ];
  const askItem = (input: ReturnType<typeof kikoTimelineInput>) => input.visibleTurnItems.find(({ item }) => item.id === "ask-1")?.item;

  it("asks for approval when the owner gets no options to pick from", () => {
    const input = kikoTimelineInput(source({ entries: ask({ question: "Ship to production?" }), steps: {} }));
    expect(askItem(input)?.type).toBe("approval_request");
    expect(input.pendingApprovals.map((approval) => approval.requestId)).toEqual(["ask-1"]);
    expect(input.pendingQuestions).toEqual([]);
  });

  it("asks a question when the owner gets options to pick from", () => {
    const input = kikoTimelineInput(source({ entries: ask({ question: "Which region?", options: ["eu", "us"] }), steps: {} }));
    expect(askItem(input)?.type).toBe("user_input_request");
    expect(input.pendingApprovals).toEqual([]);
    expect(input.pendingQuestions[0]?.questions[0]?.options.map((option) => option.label)).toEqual(["eu", "us"]);
  });

  it("marks a tool whose result was saved by an aborted run as interrupted", () => {
    const entries: EntryRecord[] = [
      turn[0]!,
      {
        id: "e2",
        kind: "message",
        data: { diagnostics: [{ code: "aborted" }] },
        model: [
          { role: "assistant", timestamp: at(1), stopReason: "toolUse", content: [{ type: "toolCall", id: "call-1", name: "file_read", arguments: { path: "/repo/a.ts" } }] },
          { role: "toolResult", toolCallId: "call-1", toolName: "file_read", content: [{ type: "text", text: "partial" }], isError: false, timestamp: at(2) },
        ],
      },
    ];
    const input = kikoTimelineInput(source({ entries, steps: {} }));
    expect(input.visibleTurnItems.find(({ item }) => item.id === "call-1")?.item.status).toBe("interrupted");
  });

  it("records a stopped run that the owner followed up as a superseded attempt", () => {
    const entries: EntryRecord[] = [
      turn[0]!,
      { id: "e2", kind: "message", model: [{ role: "assistant", timestamp: at(1), stopReason: "aborted", content: [{ type: "text", text: "Starting the build" }] }] },
      { id: "e3", kind: "message", model: [{ role: "user", content: "Use the cache instead", timestamp: at(5) }] },
    ];
    const input = kikoTimelineInput(source({ entries, steps: {} }));
    expect(input.attempts.map((attempt) => [attempt.runId, attempt.attemptOrdinal, attempt.status])).toEqual([["run:e1:0", 1, "superseded"]]);
  });

  it("shows a reply that is still parting once, not again beside its saved copy", () => {
    const saved = turn[1]!.model!.at(-1) as AssistantMessage;
    const input = kikoTimelineInput(source({ parting: saved }));
    expect(input.visibleTurnItems.filter(({ item }) => item.type === "assistant_message")).toHaveLength(1);
    const unsavedReply: AssistantMessage = { role: "assistant", timestamp: at(9), stopReason: "stop", content: [{ type: "text", text: "One more thing." }] };
    const parting = kikoTimelineInput(source({ parting: unsavedReply }));
    expect(parting.visibleTurnItems.filter(({ item }) => item.type === "assistant_message")).toHaveLength(2);
  });

  it("gives two replies sent in the same millisecond distinct message ids", () => {
    const entries: EntryRecord[] = [
      turn[0]!,
      {
        id: "e2",
        kind: "message",
        model: [
          { role: "assistant", timestamp: at(1), stopReason: "stop", content: [{ type: "text", text: "First." }] },
          { role: "assistant", timestamp: at(1), stopReason: "stop", content: [{ type: "text", text: "Second." }] },
        ],
      },
    ];
    const replies = kikoTimelineInput(source({ entries, steps: {} })).visibleTurnItems.flatMap(({ item }) => (item.type === "assistant_message" ? [item] : []));
    expect(replies.map((item) => item.text)).toEqual(["First.", "Second."]);
    expect(new Set(replies.map((item) => item.messageId)).size).toBe(2);
    expect(replies.map((item) => item.messageId)).toEqual(replies.map((item) => item.id));
  });

  it("times a reused call id by the step that follows it, not by a later call's step", () => {
    const entries: EntryRecord[] = [
      ...turn,
      { id: "e3", kind: "message", model: [{ role: "user", content: "Again", timestamp: at(60) }] },
      {
        id: "e4",
        kind: "message",
        model: [
          { role: "assistant", timestamp: at(61), stopReason: "toolUse", content: [{ type: "toolCall", id: "call-1", name: "file_read", arguments: { path: "/repo/next.log" } }] },
          { role: "toolResult", toolCallId: "call-1", toolName: "file_read", content: [{ type: "text", text: "second" }], isError: false, timestamp: at(63) },
        ],
      },
    ];
    const steps = { "call-1": { id: "call-1", kind: "tool" as const, startedAt: at(61.5), endedAt: at(62), status: "done" as const } };
    const reads = kikoTimelineInput(source({ entries, steps })).visibleTurnItems.filter(({ item }) => item.type === "dynamic_tool" && item.toolName === "Read");
    expect(reads.map(({ item }) => item.startedAt?.epochMilliseconds)).toEqual([at(1), at(61.5)]);
  });
});

describe("surface cards", () => {
  const layout = [{ type: "Text", text: "Probe" }];
  const show = (callId: string, version: number, timestamp: number) => [
    { role: "assistant" as const, timestamp: at(timestamp), stopReason: "toolUse" as const, content: [{ type: "toolCall" as const, id: callId, name: "show_surface", arguments: { id: "probe", title: "Probe", layout } }] },
    { role: "toolResult" as const, toolCallId: callId, toolName: "show_surface", content: [{ type: "text" as const, text: JSON.stringify({ id: "probe", version, status: "open" }) }], isError: false, timestamp: at(timestamp + 1) },
  ];
  const close = (callId: string, version: number, timestamp: number) => [
    { role: "assistant" as const, timestamp: at(timestamp), stopReason: "toolUse" as const, content: [{ type: "toolCall" as const, id: callId, name: "update_surface", arguments: { id: "probe", close: true } }] },
    { role: "toolResult" as const, toolCallId: callId, toolName: "update_surface", content: [{ type: "text" as const, text: JSON.stringify({ id: "probe", version, status: "closed" }) }], isError: false, timestamp: at(timestamp + 1) },
  ];
  const surfaceItems = (input: ReturnType<typeof kikoTimelineInput>) =>
    input.visibleTurnItems.flatMap(({ item }) => (item.type === "dynamic_tool" && item.toolName === "t3-code.send_to_user" ? [item] : []));
  const cardOf = (input: ReturnType<typeof kikoTimelineInput>, item: ReturnType<typeof surfaceItems>[number]) => {
    const sent = (item.output as { sentMessage?: string } | undefined)?.sentMessage;
    return sent?.startsWith("kiko-card:") ? input.cardsById.get(sent.slice("kiko-card:".length)) : undefined;
  };
  const user: EntryRecord = { id: "u1", kind: "message", model: [{ role: "user", content: "Show visual", timestamp: at(0) }] };

  it("links a shown surface's row to its card", () => {
    const input = kikoTimelineInput(source({ entries: [user, { id: "t1", kind: "message", model: show("s1", 1, 1) }], steps: {} }));
    const [item] = surfaceItems(input);
    expect(cardOf(input, item!)).toMatchObject({ type: "surface", surface: { id: "probe", status: "open" } });
  });

  it("drops a surface opened and closed in the same turn, and shows it again when reopened", () => {
    const closed = kikoTimelineInput(source({ entries: [user, { id: "t1", kind: "message", model: [...show("s1", 1, 1), ...close("s2", 2, 3)] }], steps: {} }));
    expect(surfaceItems(closed)).toEqual([]);

    const reopened = kikoTimelineInput(
      source({ entries: [user, { id: "t1", kind: "message", model: [...show("s1", 1, 1), ...close("s2", 2, 3), ...show("s3", 3, 5)] }], steps: {} }),
    );
    const items = surfaceItems(reopened);
    expect(items.map((item) => item.id)).toEqual(["s3"]);
    expect(cardOf(reopened, items[0]!)).toMatchObject({ type: "surface", surface: { status: "open" } });
  });

  it("drops a surface the parting reply opens and closes while the earlier turn stays cached", () => {
    const entries: EntryRecord[] = [user, { id: "a1", kind: "message", model: [{ role: "assistant", timestamp: at(1), stopReason: "stop", content: [{ type: "text", text: "Sure." }] }] }];
    const before = kikoTimelineInput(source({ entries, steps: {} }));
    const parting: AssistantMessage = {
      role: "assistant",
      timestamp: at(2),
      stopReason: "toolUse",
      content: [
        { type: "toolCall", id: "s1", name: "show_surface", arguments: { id: "probe", title: "Probe", layout } },
        { type: "toolCall", id: "s2", name: "update_surface", arguments: { id: "probe", close: true } },
      ],
    };
    const during = kikoTimelineInput(source({ entries, steps: {}, parting }));
    expect(surfaceItems(during)).toEqual([]);
    expect(during.visibleTurnItems[0]?.item).toBe(before.visibleTurnItems[0]?.item);
    const after = kikoTimelineInput(source({ entries, steps: {} }));
    expect(after.visibleTurnItems.map(({ item }) => item.id)).toEqual(before.visibleTurnItems.map(({ item }) => item.id));
  });

  it("does not project show_visual dry runs as chat surface cards before publication", () => {
    const code = `root = Metric("Revenue", "$100")`;
    const dryAndPublish: EntryRecord = {
      id: "t-dry",
      kind: "message",
      model: [
        {
          role: "assistant",
          timestamp: at(1),
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "dry-1", name: "show_visual", arguments: { title: "Rev", code, dryRun: true } }],
        },
        {
          role: "toolResult",
          toolCallId: "dry-1",
          toolName: "show_visual",
          content: [{ type: "text", text: JSON.stringify({ ok: true, dryRun: true }) }],
          isError: false,
          timestamp: at(2),
        },
        {
          role: "assistant",
          timestamp: at(3),
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "pub-1", name: "show_visual", arguments: { title: "Rev", code } }],
        },
        {
          role: "toolResult",
          toolCallId: "pub-1",
          toolName: "show_visual",
          content: [{ type: "text", text: JSON.stringify({ ok: true, id: "vis-rev", version: 1, status: "open" }) }],
          isError: false,
          timestamp: at(4),
        },
      ],
    };
    const input = kikoTimelineInput(source({ entries: [user, dryAndPublish], steps: {} }));
    const items = surfaceItems(input);
    expect(items.map((item) => item.id)).toEqual(["pub-1"]);
    expect(cardOf(input, items[0]!)).toMatchObject({ type: "surface", surface: { id: "vis-rev", status: "open" } });
  });
});

describe("computer tools", () => {
  const callTurn = (
    name: string,
    args: Record<string, unknown>,
    result?: { readonly text: string; readonly isError?: boolean },
    id = "call-1",
  ): EntryRecord[] => [
    { id: "u-computer", kind: "message", model: [{ role: "user", content: "Use the computer", timestamp: at(0) }] },
    {
      id: "a-computer",
      kind: "message",
      model: [
        { role: "assistant", timestamp: at(1), stopReason: "toolUse", content: [{ type: "toolCall", id, name, arguments: args }] },
        ...(result === undefined
          ? []
          : [
              {
                role: "toolResult" as const,
                toolCallId: id,
                toolName: name,
                content: [{ type: "text" as const, text: result.text }],
                isError: result.isError === true,
                timestamp: at(2),
              },
            ]),
      ],
    },
  ];
  const waiting: LiveState = { run: { taskId: "task-1", turns: 2 } };
  const itemOf = (
    name: string,
    args: Record<string, unknown>,
    result?: { readonly text: string; readonly isError?: boolean },
    live: LiveState | null = null,
  ) => kikoTimelineInput(source({ entries: callTurn(name, args, result), steps: {}, live })).visibleTurnItems.at(-1)?.item;
  const runText = (options: { readonly exitCode?: string; readonly stdout?: string; readonly stderr?: string } = {}): string =>
    [
      `exit_code: ${options.exitCode ?? "0"}`,
      "signal: none",
      "timed_out: false",
      "duration_ms: 12",
      "cwd: /repo",
      "stdout:",
      options.stdout ?? "",
      "stderr:",
      options.stderr ?? "",
    ].join("\n");

  it("names the computer in sentences, clips the command's first line, and counts groups", () => {
    const sentence = (name: string) => {
      const found = TOOL_SENTENCES[name];
      if (!found) throw new Error(`missing sentence: ${name}`);
      return found;
    };
    const run = sentence("computer_run");
    expect(fillSentence(run.status.inProgress, run.object?.({ command: "echo a\necho b" }))).toBe("Running echo a on your computer");
    expect(fillSentence(run.status.declined, run.object?.({ command: "rm -rf build" }))).toBe("You declined rm -rf build");
    expect(run.counted?.(3)).toBe("Ran 3 commands on your computer");
    const long = "a".repeat(70);
    expect(run.object?.({ command: `${long}\necho second` })).toBe(`${"a".repeat(59)}…`);
    expect(sentence("computer_read_file").counted?.(2)).toBe("Read 2 files on your computer");
    expect(sentence("computer_list_files").counted?.(4)).toBe("Listed 4 folders on your computer");
    expect(fillSentence(sentence("computer_list_files").status.inProgress, undefined)).toBe("Listing on your computer");
    expect(sentence("computer_write_file").counted?.(1)).toBe("Wrote 1 files on your computer");
    const toKiko = sentence("computer_save_to_kiko");
    expect(fillSentence(toKiko.status.completed, toKiko.object?.({ path: "a.txt" }))).toBe("Saved a.txt to Kiko files");
    const fromKiko = sentence("computer_save_from_kiko");
    expect(fillSentence(fromKiko.status.completed, fromKiko.object?.({ file: "@file:abc", path: "copy.txt" }))).toBe(
      "Copied @file:abc to your computer",
    );
  });

  it("renders computer_run as a command item while running, completed and failed", () => {
    const running = itemOf("computer_run", { command: "npm test", cwd: "/repo" }, undefined, waiting);
    expect(running).toMatchObject({
      type: "command_execution",
      status: "running",
      title: "Running npm test on your computer",
      input: "# in /repo\nnpm test",
    });
    expect(running).not.toHaveProperty("exitCode");
    expect(running).not.toHaveProperty("output");

    const completed = itemOf("computer_run", { command: "npm test" }, { text: runText({ exitCode: "0", stdout: "ok\n", stderr: "warn\n" }) });
    expect(completed).toMatchObject({
      type: "command_execution",
      status: "completed",
      title: "Ran npm test on your computer",
      input: "npm test",
      output: "ok\nwarn\n",
      exitCode: 0,
    });

    const failed = itemOf("computer_run", { command: "npm test" }, { text: "The owner did not allow this.", isError: true });
    expect(failed).toMatchObject({
      type: "command_execution",
      status: "failed",
      title: "Couldn't finish running a command on your computer",
      input: "npm test",
      output: "The owner did not allow this.",
    });
    expect(failed).not.toHaveProperty("exitCode");
  });

  it("parses computer_run exit codes, appends stderr, keeps cwd, and omits exitCode while unfinished", () => {
    const zero = itemOf("computer_run", { command: "true", cwd: "/repo/sub" }, { text: runText({ exitCode: "0", stdout: "out", stderr: "" }) });
    expect(zero).toMatchObject({ type: "command_execution", input: "# in /repo/sub\ntrue", output: "out", exitCode: 0 });

    const two = itemOf("computer_run", { command: "false" }, { text: runText({ exitCode: "2", stdout: "", stderr: "bad\n" }) });
    expect(two).toMatchObject({ type: "command_execution", output: "bad\n", exitCode: 2 });

    const none = itemOf("computer_run", { command: "kill" }, { text: runText({ exitCode: "none", stdout: "bye" }) });
    expect(none).toMatchObject({ type: "command_execution", output: "bye" });
    expect(none).not.toHaveProperty("exitCode");

    const malformed = itemOf("computer_run", { command: "odd" }, { text: "plain output" });
    expect(malformed).toMatchObject({ type: "command_execution", output: "plain output" });
    expect(malformed).not.toHaveProperty("exitCode");

    const unfinished = itemOf("computer_run", { command: "sleep 1" }, undefined, {
      run: { taskId: "task-1", turns: 2 },
      tools: [{ callId: "call-1", name: "computer_run", status: "running", output: runText({ exitCode: "0", stdout: "partial" }) }],
    });
    expect(unfinished).toMatchObject({ type: "command_execution", status: "running", output: "partial" });
    expect(unfinished).not.toHaveProperty("exitCode");
  });

  it("renders computer_read_file as a Read item carrying file_path while running, completed and failed", () => {
    const args = { path: "/repo/a.txt" };
    const running = itemOf("computer_read_file", args, undefined, waiting);
    expect(running).toMatchObject({
      type: "dynamic_tool",
      toolName: "Read",
      status: "running",
      title: "Reading /repo/a.txt on your computer",
      input: { file_path: "/repo/a.txt" },
    });
    expect(running).not.toHaveProperty("output");

    const text = "path: /repo/a.txt\nsize: 2\nencoding: utf8\ntruncated: false\ncontent:\nhi";
    const completed = itemOf("computer_read_file", args, { text });
    expect(completed).toMatchObject({
      type: "dynamic_tool",
      toolName: "Read",
      status: "completed",
      title: "Read /repo/a.txt on your computer",
      input: { file_path: "/repo/a.txt" },
      output: text,
    });

    const failed = itemOf("computer_read_file", args, { text: "The computer did not answer.", isError: true });
    expect(failed).toMatchObject({
      type: "dynamic_tool",
      toolName: "Read",
      status: "failed",
      title: "Couldn't finish reading a file on your computer",
      input: { file_path: "/repo/a.txt" },
      output: "The computer did not answer.",
    });
  });

  it("renders computer_list_files as a Read item with the folder path while running, completed and failed", () => {
    const args = { path: "/repo/src" };
    const running = itemOf("computer_list_files", args, undefined, waiting);
    expect(running).toMatchObject({
      type: "dynamic_tool",
      toolName: "Read",
      status: "running",
      title: "Listing /repo/src on your computer",
      input: { file_path: "/repo/src" },
    });

    const text = "path: /repo/src\nentries: 0";
    const completed = itemOf("computer_list_files", args, { text });
    expect(completed).toMatchObject({
      type: "dynamic_tool",
      toolName: "Read",
      status: "completed",
      title: "Listed /repo/src on your computer",
      input: { file_path: "/repo/src" },
      output: text,
    });

    const failed = itemOf("computer_list_files", args, { text: "The computer did not answer.", isError: true });
    expect(failed).toMatchObject({
      type: "dynamic_tool",
      toolName: "Read",
      status: "failed",
      title: "Couldn't finish listing folders on your computer",
      input: { file_path: "/repo/src" },
      output: "The computer did not answer.",
    });

    const workspace = itemOf("computer_list_files", {}, { text: "path: /repo\nentries: 0" });
    expect(workspace).toMatchObject({ type: "dynamic_tool", toolName: "Read", title: "Listed on your computer", input: {} });
  });

  it("renders computer_write_file as a file_change item and keeps base64 content out of newStr", () => {
    const args = { path: "/repo/notes.md", content: "one\ntwo" };
    const running = itemOf("computer_write_file", args, undefined, waiting);
    expect(running).toMatchObject({
      type: "file_change",
      status: "running",
      title: "Writing /repo/notes.md on your computer",
      fileName: "/repo/notes.md",
      newStr: "one\ntwo",
      additions: 2,
    });

    const completed = itemOf("computer_write_file", args, { text: "path: /repo/notes.md\nsize: 7 bytes\nappended: false" });
    expect(completed).toMatchObject({
      type: "file_change",
      status: "completed",
      title: "Wrote /repo/notes.md on your computer",
      fileName: "/repo/notes.md",
      newStr: "one\ntwo",
      additions: 2,
    });

    const failed = itemOf("computer_write_file", args, { text: "The owner did not allow this.", isError: true });
    expect(failed).toMatchObject({
      type: "file_change",
      status: "failed",
      title: "Couldn't finish writing a file on your computer",
      fileName: "/repo/notes.md",
      newStr: "one\ntwo",
      additions: 2,
    });

    const binary = itemOf(
      "computer_write_file",
      { path: "/repo/bin.dat", content: "aGk=", encoding: "base64" },
      { text: "path: /repo/bin.dat\nsize: 2 bytes\nappended: false" },
    );
    expect(binary).toMatchObject({
      type: "file_change",
      status: "completed",
      fileName: "/repo/bin.dat",
      newStr: "",
      additions: 0,
    });
  });

  it("renders computer_save_to_kiko while running, completed and failed", () => {
    const args = { path: "/repo/report.pdf" };
    const running = itemOf("computer_save_to_kiko", args, undefined, waiting);
    expect(running).toMatchObject({
      type: "dynamic_tool",
      toolName: "computer_save_to_kiko",
      status: "running",
      title: "Saving /repo/report.pdf to Kiko files",
      input: args,
    });

    const completed = itemOf("computer_save_to_kiko", args, {
      text: '{"id":"file-1","name":"report.pdf","size":2,"ref":"@file:file-1"}',
    });
    expect(completed).toMatchObject({
      type: "dynamic_tool",
      toolName: "computer_save_to_kiko",
      status: "completed",
      title: "Saved /repo/report.pdf to Kiko files",
      input: args,
    });

    const failed = itemOf("computer_save_to_kiko", args, { text: "File is larger than the limit.", isError: true });
    expect(failed).toMatchObject({
      type: "dynamic_tool",
      toolName: "computer_save_to_kiko",
      status: "failed",
      title: "Couldn't finish saving a file to Kiko files",
      input: args,
    });
  });

  it("renders computer_save_from_kiko while running, completed and failed", () => {
    const args = { file: "@file:abc", path: "/repo/copy.txt" };
    const running = itemOf("computer_save_from_kiko", args, undefined, waiting);
    expect(running).toMatchObject({
      type: "dynamic_tool",
      toolName: "computer_save_from_kiko",
      status: "running",
      title: "Copying @file:abc to your computer",
      input: args,
    });

    const completed = itemOf("computer_save_from_kiko", args, { text: "path: /repo/copy.txt\nsize: 2 bytes" });
    expect(completed).toMatchObject({
      type: "dynamic_tool",
      toolName: "computer_save_from_kiko",
      status: "completed",
      title: "Copied @file:abc to your computer",
      input: args,
    });

    const failed = itemOf("computer_save_from_kiko", args, { text: "Kiko file not found: abc", isError: true });
    expect(failed).toMatchObject({
      type: "dynamic_tool",
      toolName: "computer_save_from_kiko",
      status: "failed",
      title: "Couldn't finish copying a file to your computer",
      input: args,
    });
  });

  it("keeps an unanswered computer approval ask as the approval request instead of a computer item", () => {
    for (const [name, args] of [
      ["computer_run", { command: "npm test" }],
      ["computer_write_file", { path: "/repo/notes.md", content: "hi" }],
      ["computer_save_from_kiko", { file: "@file:abc", path: "/repo/copy.txt" }],
    ] as const) {
      const input = kikoTimelineInput(
        source({
          entries: callTurn(name, args),
          steps: {},
          live: waiting,
          pendingAsks: [
            {
              askId: `ask-${name}`,
              callId: "call-1",
              kind: "approval",
              question: `Approve ${name}?`,
              options: ["Approve", "Deny"],
              createdAt: at(1),
              answered: false,
            },
          ],
        }),
      );
      expect(input.visibleTurnItems.at(-1)?.item).toMatchObject({
        type: "approval_request",
        status: "waiting",
        requestId: "call-1",
        prompt: `Approve ${name}?`,
      });
      expect(
        input.visibleTurnItems.some(
          ({ item }) => item.type === "command_execution" || item.type === "file_change",
        ),
      ).toBe(false);
      expect(input.pendingApprovals).toHaveLength(1);
    }
  });
});
