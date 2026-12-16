import { env } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  TurnLeaseRequest,
  TurnLeaseResponse,
  TurnSliceCommit,
  TurnSliceCommitResult,
} from "../src/do/edge-lease.js";
import type { TockDO } from "../src/do/index.js";
import {
  MAX_EDGE_TOOL_HOPS,
  MAX_ZERO_OUTPUT_HOPS,
  classifyEdgeToolCall,
  type EdgeToolBatchRequest,
} from "../src/edge/edge-loop.js";
import {
  handleEdgeChatStreamRequest,
  handleEdgeChatWarmRequest,
} from "../src/edge/edge-lease-handlers.js";
import { sealEdgeIoTicket } from "../src/edge/io-ticket.js";
import type { WorkerEnv } from "../src/worker-env.js";

const baseEnv = env as unknown as WorkerEnv;
const MASTER_KEY = "test-nc10-multistep-master-key-2026";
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

function emptyHopSse(): Response {
  return new Response(
    makeStream([
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n`,
      "data: [DONE]\n\n",
    ]),
    { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}

async function makeLease(nowMs: number, sessionId = "sess-multistep"): Promise<TurnLeaseResponse> {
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
        messages: [{ role: "user", content: "hello multi-step" }],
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

function makeFakeKv() {
  const store = new Map<string, string>();
  let writes = 0;
  const kv = {
    async list() {
      return { keys: [], list_complete: true, cacheStatus: null };
    },
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      writes += 1;
      store.set(key, value);
    },
    async delete(key: string) {
      writes += 1;
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return { kv, writes: () => writes };
}

describe("NC-10 stateless multi-step edge loop constants and tool classification", () => {
  it("uses the specified hop breaker constants and classifies stateless vs stateful tools", () => {
    expect(MAX_EDGE_TOOL_HOPS).toBe(12);
    expect(MAX_ZERO_OUTPUT_HOPS).toBe(5);
    expect(classifyEdgeToolCall({ name: "webfetch" }, new Set())).toBe("stateless");
    expect(classifyEdgeToolCall({ name: "web_fetch" }, new Set())).toBe("stateless");
    expect(classifyEdgeToolCall({ name: "mcp_proxy_fetch" }, new Set(["mcp_proxy_fetch"]))).toBe(
      "stateless",
    );
    expect(classifyEdgeToolCall({ name: "memory_search" }, new Set(["mcp_proxy_fetch"]))).toBe(
      "stateful",
    );
  });
});

describe("NC-10 stateless multi-step edge chat loop", () => {
  it("runs a 3-hop tool turn with 1 prepare, 1 batched executeEdgeToolBatch for stateful calls, 0 DO calls for stateless hops, and 1 final commit", async () => {
    const nowMs = 1_780_000_000_000;
    const lease = await makeLease(nowMs);
    const prepareCalls: TurnLeaseRequest[] = [];
    const commits: TurnSliceCommit[] = [];
    const batches: EdgeToolBatchRequest[] = [];
    const llmRequestBodies: string[] = [];
    const llmHeaders: Array<Headers> = [];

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
        { id: "call_fetch", name: "webfetch", args: { url: "https://example.com/page" } },
      ]),
      toolHopSse([
        { id: "call_search", name: "memory_search", args: { q: "tock" } },
        { id: "call_notes", name: "notes_read", args: { path: "todo.md" } },
      ]),
      textHopSse("Done after 3 hops"),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) {
        llmRequestBodies.push(typeof init?.body === "string" ? init.body : "");
        llmHeaders.push(new Headers(init?.headers));
        return hopResponses.shift() ?? new Response("unexpected hop", { status: 500 });
      }
      if (url === "https://example.com/page") {
        return new Response("stateless webfetch body", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      return new Response("unexpected url", { status: 404 });
    });

    const { ctx, tasks } = makeWaitUntilCtx();
    const response = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello multi-step", sessionId: lease.sessionId }),
        }),
        { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
        "alice@test",
        stub,
        nowMs,
        ctx,
      ),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-kiko-lease-id")).toBe(lease.leaseId);
    expect(response.headers.get("x-kiko-turn-id")).toBe(lease.turnId);
    const bodyText = await response.text();
    expect(bodyText).toContain("Done after 3 hops");
    await Promise.all(tasks);

    // 1 prepareTurnLease for the whole multi-hop turn.
    expect(prepareCalls).toHaveLength(1);
    expect(prepareCalls[0]).toMatchObject({
      owner: "alice@test",
      sessionId: lease.sessionId,
      text: "hello multi-step",
    });
    // Hop 0 was stateless -> 0 DO tool batch calls. Hop 1 had 2 stateful tools -> 1 batched RPC.
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual({
      leaseId: lease.leaseId,
      turnId: lease.turnId,
      sessionId: lease.sessionId,
      commitToken: lease.commitToken,
      batchSeq: 2,
      calls: [
        { id: "call_search", name: "memory_search", arguments: '{"q":"tock"}' },
        { id: "call_notes", name: "notes_read", arguments: '{"path":"todo.md"}' },
      ],
    });

    // 3 LLM hops, with accumulated tool history sent on later hops.
    expect(llmRequestBodies).toHaveLength(3);
    expect(llmHeaders.every((headers) => headers.get("authorization") === "Bearer test-key")).toBe(true);
    const hop2Body = JSON.parse(llmRequestBodies[1]!) as { messages: Array<{ role: string; content?: string }> };
    expect(hop2Body.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
    ]);
    expect(hop2Body.messages[2]?.content).toBe("stateless webfetch body");
    const hop3Body = JSON.parse(llmRequestBodies[2]!) as {
      messages: Array<{ role: string; content?: string; tool_call_id?: string }>;
    };
    expect(hop3Body.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "tool",
    ]);
    expect(hop3Body.messages[4]).toMatchObject({
      role: "tool",
      tool_call_id: "call_search",
      content: "do:memory_search",
    });
    expect(hop3Body.messages[5]).toMatchObject({
      role: "tool",
      tool_call_id: "call_notes",
      content: "do:notes_read",
    });

    // Exactly one final commitTurnSlice containing all accumulated entries.
    expect(commits).toHaveLength(1);
    const commit = commits[0]!;
    expect(commit.aborted).toBe(false);
    expect(commit.entries.map((entry) => entry.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "tool",
      "assistant",
    ]);
    expect(commit.entries[0]).toMatchObject({ role: "user", content: "hello multi-step" });
    expect(commit.entries[1]?.toolCalls?.map((call) => call.name)).toEqual(["webfetch"]);
    expect(commit.entries[2]).toMatchObject({
      role: "tool",
      content: "stateless webfetch body",
      toolCallId: "call_fetch",
      toolName: "webfetch",
    });
    expect(commit.entries[3]?.toolCalls?.map((call) => call.name)).toEqual([
      "memory_search",
      "notes_read",
    ]);
    expect(commit.entries[4]).toMatchObject({
      role: "tool",
      content: "do:memory_search",
      toolCallId: "call_search",
    });
    expect(commit.entries[5]).toMatchObject({
      role: "tool",
      content: "do:notes_read",
      toolCallId: "call_notes",
    });
    expect(commit.entries[6]).toMatchObject({ role: "assistant", content: "Done after 3 hops" });
  });

  it("trips the MAX_ZERO_OUTPUT_HOPS zero_output circuit breaker cleanly", async () => {
    const nowMs = 1_780_000_100_000;
    const lease = await makeLease(nowMs);
    const commits: TurnSliceCommit[] = [];
    let llmCalls = 0;
    let batchCalls = 0;
    const stub = {
      prepareTurnLease: async () => lease,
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
      executeEdgeToolBatch: async () => {
        batchCalls += 1;
        return { ok: true as const, results: [], durationMs: 0 };
      },
    } as unknown as DurableObjectStub<TockDO>;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) {
        llmCalls += 1;
        return emptyHopSse();
      }
      return new Response("unexpected", { status: 500 });
    });

    const { ctx, tasks } = makeWaitUntilCtx();
    const response = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "empty please", sessionId: lease.sessionId }),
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

    expect(llmCalls).toBe(MAX_ZERO_OUTPUT_HOPS);
    expect(batchCalls).toBe(0);
    expect(bodyText).toContain("edge_circuit_breaker");
    expect(bodyText).toContain("zero_output");
    const breaker = bodyText
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((line) => line !== "[DONE]" && line.includes("edge_circuit_breaker"))
      .map((line) => JSON.parse(line) as { circuitBreaker?: string; hops?: number });
    expect(breaker).toEqual([{ type: "edge_circuit_breaker", circuitBreaker: "zero_output", hops: 5 }]);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.entries.map((entry) => entry.role)).toEqual(["user"]);
    expect(commits[0]?.aborted).toBe(false);
  });

  it("never retries provider 4xx responses and fails immediately", async () => {
    const nowMs = 1_780_000_200_000;
    const lease = await makeLease(nowMs);
    const commits: TurnSliceCommit[] = [];
    let llmCalls = 0;
    let batchCalls = 0;
    const stub = {
      prepareTurnLease: async () => lease,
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
      executeEdgeToolBatch: async () => {
        batchCalls += 1;
        return { ok: true as const, results: [], durationMs: 0 };
      },
    } as unknown as DurableObjectStub<TockDO>;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) {
        llmCalls += 1;
        return new Response("bad request from provider", { status: 400 });
      }
      return new Response("unexpected", { status: 500 });
    });

    const { ctx, tasks } = makeWaitUntilCtx();
    const response = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "fail fast", sessionId: lease.sessionId }),
        }),
        { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
        "alice@test",
        stub,
        nowMs,
        ctx,
      ),
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      ok: false,
      error: "upstream_error",
      message: "bad request from provider",
    });
    await Promise.all(tasks);
    expect(llmCalls).toBe(1);
    expect(batchCalls).toBe(0);
    expect(commits).toHaveLength(0);
  });
});

describe("NC-10 POST /api/chat/warm handler", () => {
  it("returns 200 with 0 writes, calls warmTurnContext read-only once, and falls back cleanly when unavailable", async () => {
    const nowMs = 1_780_000_300_000;
    const fakeKv = makeFakeKv();
    const warmCalls: Array<{ readonly owner: string; readonly sessionId?: string }> = [];
    let readOnlyWrites = 0;
    const warmStub = {
      warmTurnContext: async (request: { readonly owner: string; readonly sessionId?: string }) => {
        warmCalls.push(request);
        return { ok: true, warmed: true };
      },
    } as unknown as DurableObjectStub<TockDO>;

    const envWithKv: WorkerEnv = {
      ...baseEnv,
      VAULT_MASTER_KEY: MASTER_KEY,
      EDGE_KV: fakeKv.kv,
      TOCK_DO: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: () => {
          throw new Error("unexpected_do_wake");
        },
      } as unknown as WorkerEnv["TOCK_DO"],
    };

    const warmRes = await Effect.runPromise(
      handleEdgeChatWarmRequest(
        new Request("https://kiko.local/api/chat/warm", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: "sess-warm-1" }),
        }),
        envWithKv,
        "alice@test",
        warmStub,
        nowMs,
      ),
    );
    expect(warmRes.status).toBe(200);
    expect(warmRes.headers.get("cache-control")).toBe("no-store");
    expect(await warmRes.json()).toEqual({ ok: true, warmed: true });
    expect(warmCalls).toEqual([{ owner: "alice@test", sessionId: "sess-warm-1" }]);
    expect(fakeKv.writes()).toBe(0);
    expect(readOnlyWrites).toBe(0);

    // Empty body is accepted and optional sessionId omitted.
    const emptyBodyRes = await Effect.runPromise(
      handleEdgeChatWarmRequest(
        new Request("https://kiko.local/api/chat/warm", { method: "POST" }),
        envWithKv,
        "alice@test",
        warmStub,
        nowMs,
      ),
    );
    expect(emptyBodyRes.status).toBe(200);
    expect(await emptyBodyRes.json()).toEqual({ ok: true, warmed: true });
    expect(warmCalls[1]).toEqual({ owner: "alice@test", sessionId: undefined });

    // Stub without warmTurnContext falls back cleanly with 0 writes.
    const unwarmableStub = {} as unknown as DurableObjectStub<TockDO>;
    const fallbackRes = await Effect.runPromise(
      handleEdgeChatWarmRequest(
        new Request("https://kiko.local/api/chat/warm", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: "sess-warm-2" }),
        }),
        envWithKv,
        "alice@test",
        unwarmableStub,
        nowMs,
      ),
    );
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get("cache-control")).toBe("no-store");
    expect(await fallbackRes.json()).toEqual({ ok: true, warmed: false });
    expect(fakeKv.writes()).toBe(0);
    expect(readOnlyWrites).toBe(0);

    // Throwing warmTurnContext still degrades to 200 with 0 writes.
    const throwingStub = {
      warmTurnContext: async () => {
        throw new Error("warm unavailable");
      },
    } as unknown as DurableObjectStub<TockDO>;
    const degradedRes = await Effect.runPromise(
      handleEdgeChatWarmRequest(
        new Request("https://kiko.local/api/chat/warm", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: "sess-warm-3" }),
        }),
        envWithKv,
        "alice@test",
        throwingStub,
        nowMs,
      ),
    );
    expect(degradedRes.status).toBe(200);
    expect(await degradedRes.json()).toEqual({ ok: true, warmed: false });
    expect(fakeKv.writes()).toBe(0);
    expect(readOnlyWrites).toBe(0);
  });
});
