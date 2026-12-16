import { env } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  TurnLeaseProviderRequest,
  TurnLeaseRequest,
  TurnLeaseResponse,
  TurnSliceCommit,
  TurnSliceCommitResult,
  TurnSliceEntry,
  TurnSliceToolResult,
} from "../src/do/edge-lease.js";
import type { TockDO } from "../src/do/index.js";
import {
  DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS,
  buildDefaultNextRequest,
  executeDefaultStatelessTool,
  type EdgeNextRequestInput,
  type EdgeStatelessToolContext,
  type EdgeToolBatchRequest,
} from "../src/edge/edge-loop.js";
import { handleEdgeChatStreamRequest } from "../src/edge/edge-lease-handlers.js";
import {
  CLOUDFLARE_MAX_CONCURRENT_FETCHES,
  createFetchLimiter,
  type FetchLimiter,
} from "../src/edge/fetch-limiter.js";
import { createSubrequestBudget } from "../src/edge/http-mcp-proxy.js";
import type { EdgeIoTicketPayload } from "../src/edge/io-ticket.js";
import { sealEdgeIoTicket } from "../src/edge/io-ticket.js";
import type { LlmStreamSummary } from "../src/edge/llm-proxy.js";
import type { WorkerEnv } from "../src/worker-env.js";

const baseEnv = env as unknown as WorkerEnv;
const MASTER_KEY = "test-w2-4-live-loop-wiring-master-key-2026";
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

function summaryFor(overrides: Partial<LlmStreamSummary> = {}): LlmStreamSummary {
  return {
    text: "",
    textTruncated: false,
    reasoning: "",
    toolArgsTruncated: false,
    toolCalls: [],
    finishReason: null,
    usage: null,
    chunkCount: 0,
    bytesForwarded: 0,
    dataEvents: 0,
    aborted: false,
    ...overrides,
  };
}

async function makeLease(nowMs: number, sessionId = "sess-live-wiring"): Promise<TurnLeaseResponse> {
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
        messages: [{ role: "user", content: "hello live loop" }],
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

function makeEntries(assistantText = ""): readonly TurnSliceEntry[] {
  return [
    { role: "user", content: "hi" },
    {
      role: "assistant",
      content: assistantText,
      toolCalls: [
        {
          index: 0,
          id: "call_1",
          name: "web_fetch",
          arguments: '{"url":"https://example.com"}',
          argumentsBytes: 29,
          truncated: false,
        },
      ],
    },
    {
      role: "tool",
      content: "fetched body",
      toolCallId: "call_1",
      toolName: "web_fetch",
    },
  ];
}

function makeNextRequestInput(
  url: string,
  headers: Readonly<Record<string, string>>,
  body: Record<string, unknown>,
  entries = makeEntries(),
): EdgeNextRequestInput {
  const serialized = JSON.stringify(body);
  const providerRequest: TurnLeaseProviderRequest = {
    url,
    method: "POST",
    headers,
    body: serialized,
  };
  const toolResults: readonly TurnSliceToolResult[] = [
    { id: "call_1", name: "web_fetch", ok: true, output: "fetched body" },
  ];
  return {
    providerRequest,
    originalBody: serialized,
    body: serialized,
    entries,
    hop: 1,
    summary: summaryFor({ toolCalls: entries[1]?.toolCalls ?? [] }),
    toolResults,
  };
}

describe("W2-4 default next-request wire format adapters", () => {
  it("formats OpenAI Chat Completions next-hop messages", () => {
    const raw = buildDefaultNextRequest(
      makeNextRequestInput(
        LLM_URL,
        { authorization: "Bearer test-key" },
        {
          model: "gpt-4.1",
          max_tokens: 512,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        },
      ),
    );
    const parsed = JSON.parse(raw) as {
      messages: Array<{
        role: string;
        content?: string | null;
        tool_calls?: Array<{
          id: string;
          type: string;
          function: { name: string; arguments: string };
        }>;
        tool_call_id?: string;
      }>;
    };
    expect(parsed.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(parsed.messages[1]).toMatchObject({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "web_fetch", arguments: '{"url":"https://example.com"}' },
        },
      ],
    });
    expect(parsed.messages[2]).toMatchObject({
      role: "tool",
      tool_call_id: "call_1",
      content: "fetched body",
    });
  });

  it("formats Anthropic Messages next-hop text/tool_use and tool_result blocks", () => {
    const raw = buildDefaultNextRequest(
      makeNextRequestInput(
        "https://api.anthropic.com/v1/messages",
        { "anthropic-version": "2023-06-01", "x-api-key": "test-key" },
        {
          model: "claude-sonnet-4-5",
          max_tokens: 1024,
          messages: [{ role: "user", content: "hi" }],
        },
        makeEntries("Checking the page"),
      ),
    );
    const parsed = JSON.parse(raw) as {
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
    };
    expect(parsed.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(parsed.messages[1]?.content).toEqual([
      { type: "text", text: "Checking the page" },
      {
        type: "tool_use",
        id: "call_1",
        name: "web_fetch",
        input: { url: "https://example.com" },
      },
    ]);
    expect(parsed.messages[2]?.content).toEqual([
      { type: "tool_result", tool_use_id: "call_1", content: "fetched body" },
    ]);
  });

  it("formats OpenAI Responses next-hop function_call and function_call_output items", () => {
    const raw = buildDefaultNextRequest(
      makeNextRequestInput(
        "https://api.openai.com/v1/responses",
        { authorization: "Bearer test-key" },
        {
          model: "gpt-5",
          input: [{ role: "user", content: "hi" }],
        },
      ),
    );
    const parsed = JSON.parse(raw) as { input: Array<Record<string, unknown>> };
    expect(parsed.input.slice(0, 1)).toEqual([{ role: "user", content: "hi" }]);
    expect(parsed.input).toContainEqual({
      type: "function_call",
      call_id: "call_1",
      name: "web_fetch",
      arguments: '{"url":"https://example.com"}',
    });
    expect(parsed.input).toContainEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: "fetched body",
    });
  });

  it("formats Google Gemini next-hop model functionCall and user functionResponse contents", () => {
    const raw = buildDefaultNextRequest(
      makeNextRequestInput(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent",
        { "x-goog-api-key": "test-key" },
        {
          contents: [{ role: "user", parts: [{ text: "hi" }] }],
        },
      ),
    );
    const parsed = JSON.parse(raw) as {
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    };
    expect(parsed.contents.map((content) => content.role)).toEqual(["user", "model", "user"]);
    expect(parsed.contents[1]?.parts).toEqual([
      { functionCall: { name: "web_fetch", args: { url: "https://example.com" } } },
    ]);
    expect(parsed.contents[2]?.parts).toEqual([
      {
        functionResponse: {
          name: "web_fetch",
          response: { result: "fetched body" },
        },
      },
    ]);
  });
});

describe("W2-4 default stateless tool executor", () => {
  it("runs web_fetch in-isolate via proxyHttpRequest with budget + limiter and rejects unsupported tools", async () => {
    const nowMs = 1_780_000_000_000;
    const lease = await makeLease(nowMs);
    const limiter = createFetchLimiter(1);
    const budget = createSubrequestBudget(2);
    const ticket: EdgeIoTicketPayload = {
      v: 1,
      jti: "jti-live-1",
      owner: "alice@test",
      sessionId: lease.sessionId,
      turnId: lease.turnId,
      exp: nowMs + 60_000,
      maxSubrequests: 2,
      secrets: [],
    };
    const seen: Array<{ url: string; method: string; header: string | null; body: string | null }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      seen.push({
        url,
        method: init?.method ?? "GET",
        header: new Headers(init?.headers).get("x-test"),
        body: typeof init?.body === "string" ? init.body : null,
      });
      return new Response("worker fetch result", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    });
    const context: EdgeStatelessToolContext = {
      owner: "alice@test",
      lease,
      ticket,
      budget,
      signal: new AbortController().signal,
      hop: 1,
      nowMs,
      fetchLimiter: limiter,
    };
    const result = await executeDefaultStatelessTool(
      {
        index: 0,
        id: "call_1",
        name: "web_fetch",
        arguments: JSON.stringify({
          url: "https://example.com/data",
          method: "POST",
          headers: { "x-test": "yes" },
          body: "payload",
        }),
        argumentsBytes: 100,
        truncated: false,
      },
      context,
    );
    expect(result).toEqual({ ok: true, output: "worker fetch result" });
    expect(seen).toEqual([
      {
        url: "https://example.com/data",
        method: "POST",
        header: "yes",
        body: "payload",
      },
    ]);
    expect(budget.snapshot()).toMatchObject({ used: 1, remaining: 1, limit: 2 });
    expect(limiter.activeCount()).toBe(0);

    const unsupported = await executeDefaultStatelessTool(
      {
        index: 1,
        id: "call_2",
        name: "memory_search",
        arguments: "{}",
        argumentsBytes: 2,
        truncated: false,
      },
      context,
    );
    expect(unsupported).toEqual({ ok: false, error: "unsupported_stateless_tool" });
    expect(budget.snapshot()).toMatchObject({ used: 1, remaining: 1, limit: 2 });
  });
});

describe("W2-4 live multi-step handleEdgeChatStreamRequest wiring", () => {
  it("runs a live 3-hop turn: Worker web_fetch (0 DO tool RPCs) -> 1 batched stateful RPC -> final text -> 1 commit", async () => {
    const nowMs = 1_780_000_100_000;
    const lease = await makeLease(nowMs);
    const prepareCalls: TurnLeaseRequest[] = [];
    const commits: TurnSliceCommit[] = [];
    const batches: EdgeToolBatchRequest[] = [];
    const llmRequestBodies: string[] = [];
    let workerFetchCalls = 0;
    let batchesDuringWorkerFetch = -1;

    const stub = {
      prepareTurnLease: async (request: TurnLeaseRequest) => {
        prepareCalls.push(request);
        return lease;
      },
      commitTurnSlice: async (commit: TurnSliceCommit): Promise<TurnSliceCommitResult> => {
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
      },
      executeEdgeToolBatch: async (request: EdgeToolBatchRequest) => {
        batches.push(request);
        return {
          ok: true as const,
          results: request.calls.map((tool) => ({
            id: tool.id,
            name: tool.name,
            ok: true,
            output: `do:${tool.name}`,
          })),
          durationMs: 1,
        };
      },
    } as unknown as DurableObjectStub<TockDO>;

    const hopResponses = [
      toolHopSse([
        { id: "call_webfetch", name: "web_fetch", args: { url: "https://example.com/data.txt" } },
      ]),
      toolHopSse([{ id: "call_stateful", name: "memory_search", args: { q: "tock" } }]),
      textHopSse("Final live hop text"),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) {
        llmRequestBodies.push(typeof init?.body === "string" ? init.body : "");
        return hopResponses.shift() ?? new Response("unexpected hop", { status: 500 });
      }
      if (url === "https://example.com/data.txt") {
        workerFetchCalls += 1;
        batchesDuringWorkerFetch = batches.length;
        return new Response("worker fetched payload", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      return new Response("unexpected url", { status: 404 });
    });

    const innerLimiter = createFetchLimiter(CLOUDFLARE_MAX_CONCURRENT_FETCHES);
    let acquireCount = 0;
    const limiter: FetchLimiter = {
      acquire: (signal) => {
        acquireCount += 1;
        return innerLimiter.acquire(signal);
      },
      activeCount: innerLimiter.activeCount,
      waitingCount: innerLimiter.waitingCount,
    };

    const { ctx, tasks } = makeWaitUntilCtx();
    const response = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello live loop", sessionId: lease.sessionId }),
        }),
        { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
        "alice@test",
        stub,
        nowMs,
        ctx,
        { fetchLimiter: limiter },
      ),
    );
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).toContain("Final live hop text");
    await Promise.all(tasks);

    expect(prepareCalls).toHaveLength(1);
    // Hop 0's web_fetch executed fully inside the stateless Worker with 0 DO tool RPCs.
    expect(workerFetchCalls).toBe(1);
    expect(batchesDuringWorkerFetch).toBe(0);
    // Hop 1's single stateful tool ran in exactly 1 batched executeEdgeToolBatch RPC.
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual({
      leaseId: lease.leaseId,
      turnId: lease.turnId,
      sessionId: lease.sessionId,
      commitToken: lease.commitToken,
      batchSeq: 2,
      calls: [{ id: "call_stateful", name: "memory_search", arguments: '{"q":"tock"}' }],
    });
    // Exactly 1 commitTurnSlice for the whole turn.
    expect(commits).toHaveLength(1);
    expect(commits[0]?.entries.map((entry) => entry.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(commits[0]?.entries[2]).toMatchObject({
      role: "tool",
      content: "worker fetched payload",
      toolCallId: "call_webfetch",
    });
    expect(commits[0]?.entries[4]).toMatchObject({
      role: "tool",
      content: "do:memory_search",
      toolCallId: "call_stateful",
    });

    // Default OpenAI next-hop builder carried Worker + DO tool output into later hops.
    expect(llmRequestBodies).toHaveLength(3);
    const hop2 = JSON.parse(llmRequestBodies[1] ?? "{}") as {
      messages: Array<{ role: string; content?: string; tool_call_id?: string }>;
    };
    expect(hop2.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(hop2.messages[2]?.content).toBe("worker fetched payload");
    const hop3 = JSON.parse(llmRequestBodies[2] ?? "{}") as {
      messages: Array<{ role: string; tool_call_id?: string; content?: string }>;
    };
    expect(hop3.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
    ]);
    expect(hop3.messages[4]).toMatchObject({
      role: "tool",
      tool_call_id: "call_stateful",
      content: "do:memory_search",
    });

    // One per-request limiter covered all 3 LLM hops + 1 Worker web_fetch and released every slot.
    expect(acquireCount).toBe(4);
    expect(innerLimiter.activeCount()).toBe(0);
    expect(innerLimiter.waitingCount()).toBe(0);
  });

  it("activates 45s first-byte / 120s idle watchdog defaults and live overrides on handleEdgeChatStreamRequest", async () => {
    expect(DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS).toBe(45_000);
    expect(DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS).toBe(120_000);
    expect(CLOUDFLARE_MAX_CONCURRENT_FETCHES).toBe(6);

    // Override firstByteTimeoutMs for a fast live first-byte stall test.
    const nowMs = 1_780_000_200_000;
    const lease = await makeLease(nowMs);
    let hangingCalls = 0;
    const hangingStub = {
      prepareTurnLease: async () => lease,
      commitTurnSlice: async (commit: TurnSliceCommit): Promise<TurnSliceCommitResult> => ({
        ok: true,
        leaseId: commit.leaseId,
        turnId: commit.turnId,
        seq: commit.seq,
        committedEntries: commit.entries.length,
        toolResults: [],
        aborted: commit.aborted === true,
      }),
    } as unknown as DurableObjectStub<TockDO>;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) {
        hangingCalls += 1;
        return new Promise<Response>(() => undefined);
      }
      return new Response("unexpected", { status: 404 });
    });
    const firstByteRes = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "stall first byte", sessionId: lease.sessionId }),
        }),
        { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
        "alice@test",
        hangingStub,
        nowMs,
        undefined,
        { firstByteTimeoutMs: 25 },
      ),
    );
    expect(firstByteRes.status).toBe(504);
    expect(await firstByteRes.json()).toMatchObject({
      ok: false,
      error: "first_byte_timeout",
    });
    expect(hangingCalls).toBe(5);

    // Override streamIdleTimeoutMs for a fast live silent-stream abort test.
    vi.restoreAllMocks();
    const nowMs2 = 1_780_000_300_000;
    const lease2 = await makeLease(nowMs2);
    const commits: TurnSliceCommit[] = [];
    const idleStub = {
      prepareTurnLease: async () => lease2,
      commitTurnSlice: async (commit: TurnSliceCommit): Promise<TurnSliceCommitResult> => {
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
      },
    } as unknown as DurableObjectStub<TockDO>;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url !== LLM_URL) return new Response("unexpected", { status: 404 });
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ choices: [{ delta: { content: "stalled partial" } }] })}\n\n`,
              ),
            );
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );
    });
    const { ctx, tasks } = makeWaitUntilCtx();
    const idleRes = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "stall stream", sessionId: lease2.sessionId }),
        }),
        { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
        "alice@test",
        idleStub,
        nowMs2,
        ctx,
        { firstByteTimeoutMs: 1_000, streamIdleTimeoutMs: 35 },
      ),
    );
    expect(idleRes.status).toBe(200);
    const idleBody = await idleRes.text();
    expect(idleBody).toContain("stalled partial");
    await Promise.all(tasks);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.aborted).toBe(true);
    expect(commits[0]?.summary?.idleTimedOut).toBe(true);
  });
});
