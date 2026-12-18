import { env } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  MidRunInboxRequest,
  MidRunInboxResult,
  ReleaseTurnLeaseRequest,
  TurnLeaseRequest,
  TurnLeaseResponse,
  TurnSliceCommit,
  TurnSliceCommitResult,
  TurnSliceEntry,
} from "../src/do/edge-lease.js";
import type { TockDO } from "../src/do/index.js";
import {
  buildDefaultNextRequest,
  type EdgeNextRequestInput,
} from "../src/edge/edge-loop.js";
import { handleEdgeChatStreamRequest } from "../src/edge/edge-lease-handlers.js";
import { sealEdgeIoTicket } from "../src/edge/io-ticket.js";
import type { LlmStreamSummary } from "../src/edge/llm-proxy.js";
import type { WorkerEnv } from "../src/worker-env.js";

const baseEnv = env as unknown as WorkerEnv;
const MASTER_KEY = "test-midrun-edge-loop-master-key-2026";
const encoder = new TextEncoder();
const LLM_URL = "https://api.openai.com/v1/chat/completions";

afterEach(() => {
  vi.restoreAllMocks();
});

function makeStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function textHopSse(text: string): Response {
  return new Response(
    makeStream([
      `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n`,
      "data: [DONE]\n\n",
    ]),
    { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}

function toolHopSse(
  calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly args: Record<string, unknown> }>,
): Response {
  return new Response(
    makeStream([
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: calls.map((call, index) => ({
                index,
                id: call.id,
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              })),
            },
          },
        ],
      })}\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n`,
      "data: [DONE]\n\n",
    ]),
    { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}

async function makeLease(nowMs: number, sessionId = "sess-midrun"): Promise<TurnLeaseResponse> {
  const turnId = `turn-${crypto.randomUUID()}`;
  const ticket = await sealEdgeIoTicket(
    {
      v: 1,
      jti: `jti-${crypto.randomUUID()}`,
      owner: "alice@test",
      sessionId,
      turnId,
      exp: nowMs + 60_000,
      maxSubrequests: 12,
      secrets: [],
    },
    MASTER_KEY,
    { now: nowMs },
  );
  return {
    leaseId: `lease-${crypto.randomUUID()}`,
    turnId,
    sessionId,
    providerRequest: {
      url: LLM_URL,
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-key" },
      body: JSON.stringify({
        model: "gpt-4.1",
        stream: true,
        messages: [{ role: "user", content: "hello midrun" }],
      }),
    },
    ticket,
    commitToken: "commit-token",
    expiresAt: nowMs + 60_000,
    missingSecrets: [],
  };
}

function makeWaitUntilCtx() {
  const tasks: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      tasks.push(promise);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return { ctx, tasks };
}

const SIDE_DATA = {
  operationId: "op-side",
  text: "quick side question",
  reply: "quick side answer",
  route: "answer" as const,
  status: "answered" as const,
  at: 1_780_000_000_000,
  repliedAt: 1_780_000_000_050,
};

function makeCommitRecorder(commits: TurnSliceCommit[]) {
  return async (commit: TurnSliceCommit): Promise<TurnSliceCommitResult> => {
    commits.push(commit);
    return {
      ok: true,
      leaseId: commit.leaseId,
      turnId: commit.turnId,
      seq: commit.seq,
      committedEntries: commit.entries.length,
      toolResults: [],
      aborted: commit.aborted === true,
    };
  };
}

describe("edge-loop mid-run inbox", () => {
  it("injects midrun entries in order, passes steer text to the next hop, and reports hop progress", async () => {
    const nowMs = 1_780_000_400_000;
    const lease = await makeLease(nowMs);
    const commits: TurnSliceCommit[] = [];
    const inboxCalls: MidRunInboxRequest[] = [];
    const llmRequestBodies: string[] = [];

    const stub = {
      prepareTurnLease: async (_request: TurnLeaseRequest) => lease,
      commitTurnSlice: makeCommitRecorder(commits),
      executeStatelessTool: async () => ({ ok: true, output: "stateless tool output" }),
      takeMidRunInbox: async (request: MidRunInboxRequest): Promise<MidRunInboxResult> => {
        inboxCalls.push(request);
        return {
          items: [
            { type: "side", data: SIDE_DATA },
            { type: "steer", operationId: "op-steer", text: "please also check the logs" },
          ],
          stop: false,
        };
      },
    } as unknown as DurableObjectStub<TockDO>;

    const hopResponses = [
      toolHopSse([{ id: "call_fetch", name: "webfetch", args: { url: "https://example.com/page" } }]),
      textHopSse("Final after steer"),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) {
        llmRequestBodies.push(typeof init?.body === "string" ? init.body : "");
        return hopResponses.shift() ?? new Response("unexpected hop", { status: 500 });
      }
      return new Response("unexpected url", { status: 404 });
    });

    const { ctx, tasks } = makeWaitUntilCtx();
    const response = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello midrun", sessionId: lease.sessionId }),
        }),
        { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
        "alice@test",
        stub,
        nowMs,
        ctx,
      ),
    );
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).toContain("Final after steer");
    await Promise.all(tasks);

    expect(llmRequestBodies).toHaveLength(2);
    const hop2Body = JSON.parse(llmRequestBodies[1]!) as {
      messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
    };
    expect(hop2Body.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
    ]);
    expect(hop2Body.messages[2]).toMatchObject({ role: "tool", tool_call_id: "call_fetch" });
    expect(hop2Body.messages[3]).toEqual({ role: "user", content: "please also check the logs" });

    expect(inboxCalls).toHaveLength(1);
    expect(inboxCalls[0]).toMatchObject({
      leaseId: lease.leaseId,
      turnId: lease.turnId,
      sessionId: lease.sessionId,
      commitToken: lease.commitToken,
      hop: 1,
    });
    expect(inboxCalls[0]?.progress?.tools).toEqual([
      {
        name: "webfetch",
        args: JSON.stringify({ url: "https://example.com/page" }),
        ok: true,
        output: "stateless tool output",
      },
    ]);

    expect(commits).toHaveLength(1);
    const commit = commits[0]!;
    expect(commit.aborted).toBe(false);
    expect(commit.entries.map((entry) => entry.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "midrun",
      "user",
      "assistant",
    ]);
    expect(commit.entries[3]).toMatchObject({ role: "midrun", content: "", midrun: SIDE_DATA });
    expect(commit.entries[4]).toMatchObject({
      role: "user",
      content: "please also check the logs",
      steerOf: "op-steer",
    });
    expect(commit.entries[5]).toMatchObject({ role: "assistant", content: "Final after steer" });
  });

  it("stops before the next model call when the inbox reports stop", async () => {
    const nowMs = 1_780_000_500_000;
    const lease = await makeLease(nowMs);
    const commits: TurnSliceCommit[] = [];
    let llmCalls = 0;

    const stub = {
      prepareTurnLease: async () => lease,
      commitTurnSlice: makeCommitRecorder(commits),
      executeStatelessTool: async () => ({ ok: true, output: "stateless tool output" }),
      takeMidRunInbox: async (): Promise<MidRunInboxResult> => ({ items: [], stop: true }),
    } as unknown as DurableObjectStub<TockDO>;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) {
        llmCalls += 1;
        return toolHopSse([{ id: "call_fetch", name: "webfetch", args: { url: "https://example.com/page" } }]);
      }
      return new Response("unexpected", { status: 404 });
    });

    const { ctx, tasks } = makeWaitUntilCtx();
    const response = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello midrun", sessionId: lease.sessionId }),
        }),
        { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
        "alice@test",
        stub,
        nowMs,
        ctx,
      ),
    );
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    await Promise.all(tasks);

    expect(llmCalls).toBe(1);
    expect(bodyText).toContain('"type":"edge_stopped"');
    expect(bodyText).toContain('"hop":1');
    expect(commits).toHaveLength(1);
    expect(commits[0]?.aborted).toBe(true);
  });

  it("ignores a throwing takeMidRunInbox and completes the loop", async () => {
    const nowMs = 1_780_000_600_000;
    const lease = await makeLease(nowMs);
    const commits: TurnSliceCommit[] = [];
    const llmRequestBodies: string[] = [];

    const stub = {
      prepareTurnLease: async () => lease,
      commitTurnSlice: makeCommitRecorder(commits),
      executeStatelessTool: async () => ({ ok: true, output: "stateless tool output" }),
      takeMidRunInbox: async (): Promise<MidRunInboxResult> => {
        throw new Error("inbox unavailable");
      },
    } as unknown as DurableObjectStub<TockDO>;

    const hopResponses = [
      toolHopSse([{ id: "call_fetch", name: "webfetch", args: { url: "https://example.com/page" } }]),
      textHopSse("Done despite inbox error"),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) {
        llmRequestBodies.push(typeof init?.body === "string" ? init.body : "");
        return hopResponses.shift() ?? new Response("unexpected hop", { status: 500 });
      }
      return new Response("unexpected", { status: 404 });
    });

    const { ctx, tasks } = makeWaitUntilCtx();
    const response = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello midrun", sessionId: lease.sessionId }),
        }),
        { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
        "alice@test",
        stub,
        nowMs,
        ctx,
      ),
    );
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).toContain("Done despite inbox error");
    await Promise.all(tasks);

    expect(llmRequestBodies).toHaveLength(2);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.aborted).toBe(false);
    expect(commits[0]?.entries.map((entry) => entry.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
  });

  it("releases the turn lease when the turn aborts before any output", async () => {
    const nowMs = 1_780_000_700_000;
    const lease = await makeLease(nowMs);
    const commits: TurnSliceCommit[] = [];
    const releases: ReleaseTurnLeaseRequest[] = [];

    const stub = {
      prepareTurnLease: async () => lease,
      commitTurnSlice: makeCommitRecorder(commits),
      releaseTurnLease: async (request: ReleaseTurnLeaseRequest) => {
        releases.push(request);
      },
    } as unknown as DurableObjectStub<TockDO>;

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            // First byte opens the stream with no text, then it stays open: the idle timeout aborts it with zero output.
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: {} }] })}\n\n`),
            );
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );
    });

    const { ctx, tasks } = makeWaitUntilCtx();
    const response = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello midrun", sessionId: lease.sessionId }),
        }),
        { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
        "alice@test",
        stub,
        nowMs,
        ctx,
        { firstByteTimeoutMs: 1_000, streamIdleTimeoutMs: 30 },
      ),
    );
    expect(response.status).toBe(200);
    await response.text();
    await Promise.all(tasks);

    expect(commits).toHaveLength(0);
    expect(releases).toEqual([
      {
        leaseId: lease.leaseId,
        turnId: lease.turnId,
        sessionId: lease.sessionId,
        commitToken: lease.commitToken,
        aborted: true,
      },
    ]);
  });
});

describe("edge-loop next-request builders with midrun and steer entries", () => {
  const summary: LlmStreamSummary = {
    text: "",
    textTruncated: false,
    reasoning: "",
    toolCalls: [],
    toolArgsTruncated: false,
    finishReason: null,
    usage: null,
    chunkCount: 0,
    bytesForwarded: 0,
    dataEvents: 0,
    aborted: false,
  };
  const entries: TurnSliceEntry[] = [
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          index: 0,
          id: "call_1",
          name: "webfetch",
          arguments: '{"url":"https://example.com"}',
          truncated: false,
          argumentsBytes: 29,
        },
      ],
      finishReason: "tool_calls",
      usage: null,
    },
    { role: "tool", content: "tool output", toolCallId: "call_1", toolName: "webfetch" },
    { role: "midrun", content: "SIDE REPLY MUST NOT APPEAR", midrun: SIDE_DATA },
    { role: "user", content: "steer text", steerOf: "op-steer" },
  ];

  function inputFor(
    originalBody: Record<string, unknown>,
    url: string,
    headers: Record<string, string>,
  ): EdgeNextRequestInput {
    return {
      providerRequest: { url, method: "POST", headers, body: JSON.stringify(originalBody) },
      originalBody: JSON.stringify(originalBody),
      body: JSON.stringify(originalBody),
      entries,
      hop: 1,
      summary,
      toolResults: [],
    };
  }

  it("merges an Anthropic steer text block into the tool_result user message", () => {
    const body = buildDefaultNextRequest(
      inputFor(
        { model: "claude", max_tokens: 100, messages: [{ role: "user", content: "hello" }] },
        "https://api.anthropic.com/v1/messages",
        { "anthropic-version": "2023-06-01", "content-type": "application/json" },
      ),
    );
    expect(body).not.toContain("SIDE REPLY MUST NOT APPEAR");
    const parsed = JSON.parse(body) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(parsed.messages).toHaveLength(3);
    expect(parsed.messages[1]).toMatchObject({ role: "assistant" });
    expect(parsed.messages[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_1", content: "tool output" },
        { type: "text", text: "steer text" },
      ],
    });
  });

  it("appends a Responses user message for a steer entry and skips midrun", () => {
    const body = buildDefaultNextRequest(
      inputFor(
        { model: "gpt-4.1", input: "hello" },
        "https://api.openai.com/v1/responses",
        { "content-type": "application/json" },
      ),
    );
    expect(body).not.toContain("SIDE REPLY MUST NOT APPEAR");
    const parsed = JSON.parse(body) as { input: unknown[] };
    expect(parsed.input).toEqual([
      { role: "user", content: "hello" },
      { type: "function_call", call_id: "call_1", name: "webfetch", arguments: '{"url":"https://example.com"}' },
      { type: "function_call_output", call_id: "call_1", output: "tool output" },
      { role: "user", content: "steer text" },
    ]);
  });

  it("merges a Gemini steer part into the functionResponse user content and skips midrun", () => {
    const body = buildDefaultNextRequest(
      inputFor(
        {
          model: "gemini-2.5-pro",
          contents: [{ role: "user", parts: [{ text: "hello" }] }],
        },
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
        { "content-type": "application/json" },
      ),
    );
    expect(body).not.toContain("SIDE REPLY MUST NOT APPEAR");
    const parsed = JSON.parse(body) as {
      contents: Array<{ role: string; parts: unknown[] }>;
    };
    expect(parsed.contents).toHaveLength(3);
    expect(parsed.contents[1]).toMatchObject({ role: "model" });
    expect(parsed.contents[2]).toEqual({
      role: "user",
      parts: [
        { functionResponse: { name: "webfetch", response: { result: "tool output" } } },
        { text: "steer text" },
      ],
    });
  });
});
