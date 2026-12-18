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
  runStatelessMultiStepLoop,
  type EdgeLoopStub,
  type EdgeToolBatchRequest,
} from "../src/edge/edge-loop.js";
import {
  edgeLoopStubOf,
  handleEdgeChatStreamRequest,
} from "../src/edge/edge-lease-handlers.js";
import { sealEdgeIoTicket } from "../src/edge/io-ticket.js";
import type { WorkerEnv } from "../src/worker-env.js";

const baseEnv = env as unknown as WorkerEnv;
const MASTER_KEY = "test-edge-rpc-stub-master-key-2026";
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
  calls: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
  }>,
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

async function makeLease(nowMs: number, sessionId = "sess-rpc-stub"): Promise<TurnLeaseResponse> {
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
        messages: [{ role: "user", content: "hello rpc stub" }],
      }),
    },
    ticket,
    commitToken: "commit-token",
    expiresAt: nowMs + 60_000,
    missingSecrets: [],
  };
}

function makeCommitResult(commit: TurnSliceCommit): TurnSliceCommitResult {
  return {
    ok: true,
    leaseId: commit.leaseId,
    turnId: commit.turnId,
    seq: commit.seq,
    committedEntries: commit.entries.length,
    toolResults: [],
    aborted: commit.aborted === true,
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

function parseSseEvents(body: string): Array<Record<string, unknown>> {
  return body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((payload) => payload.length > 0 && payload !== "[DONE]")
    .map((payload) => JSON.parse(payload) as Record<string, unknown>);
}

describe("edgeLoopStubOf", () => {
  it("exposes only TockDO lease methods from an RPC stub and forwards calls", async () => {
    const calls: Array<{ readonly prop: string; readonly args: readonly unknown[] }> = [];
    const proxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (typeof prop !== "string") return undefined;
          return (...args: unknown[]) => {
            calls.push({ prop, args });
            return undefined;
          };
        },
      },
    ) as unknown as EdgeLoopStub;

    // The raw RPC stub answers every property with a function.
    expect(typeof (proxy as unknown as Record<string, unknown>).executeStatelessTool).toBe(
      "function",
    );
    expect(typeof (proxy as unknown as Record<string, unknown>).buildNextRequest).toBe("function");

    const wrapped = edgeLoopStubOf(proxy);
    expect(Object.keys(wrapped).sort()).toEqual([
      "commitTurnSlice",
      "executeEdgeToolBatch",
      "prepareTurnLease",
      "releaseTurnLease",
      "takeMidRunInbox",
    ]);
    const wrappedRecord = wrapped as unknown as Record<string, unknown>;
    expect(wrappedRecord.executeStatelessTool).toBeUndefined();
    expect(wrappedRecord.buildNextRequest).toBeUndefined();
    expect(calls).toEqual([]);

    const commit = { marker: "commit-x" } as unknown as TurnSliceCommit;
    await wrapped.commitTurnSlice!(commit);
    expect(calls).toEqual([{ prop: "commitTurnSlice", args: [commit] }]);
  });

  it("returns a plain lease stub object unchanged", () => {
    const plain = {
      prepareTurnLease: async (_request: TurnLeaseRequest) => {
        throw new Error("not called");
      },
      executeStatelessTool: async () => ({ ok: true, output: "plain" }),
    };
    const result = edgeLoopStubOf(plain as unknown as EdgeLoopStub);
    expect(result).toBe(plain);
  });
});

describe("runStatelessMultiStepLoop tool routing from an RPC stub lease", () => {
  it("routes http_request to executeEdgeToolBatch and continues to a second hop", async () => {
    const nowMs = 1_780_001_000_000;
    const lease = await makeLease(nowMs);
    const batches: EdgeToolBatchRequest[] = [];
    const llmRequestBodies: string[] = [];
    const commits: TurnSliceCommit[] = [];

    const leaseStub = {
      prepareTurnLease: async () => lease,
      commitTurnSlice: async (commit: TurnSliceCommit) => {
        commits.push(commit);
        return makeCommitResult(commit);
      },
      executeEdgeToolBatch: async (request: EdgeToolBatchRequest) => {
        batches.push(request);
        return {
          ok: true as const,
          results: request.calls.map((tool) => ({
            id: tool.id,
            name: tool.name,
            ok: true,
            output: `batch:${tool.name}`,
          })),
          durationMs: 1,
        };
      },
    } as unknown as EdgeLoopStub;

    const hopResponses = [
      toolHopSse([
        {
          id: "call_http",
          name: "http_request",
          args: { url: "https://example.com/data" },
        },
      ]),
      textHopSse("Final after batch"),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) {
        llmRequestBodies.push(typeof init?.body === "string" ? init.body : "");
        return hopResponses.shift() ?? new Response("unexpected hop", { status: 500 });
      }
      return new Response("unexpected url", { status: 404 });
    });

    const response = await runStatelessMultiStepLoop({
      owner: "alice@test",
      env: { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
      lease,
      leaseStub,
      requestBody: { text: "hello rpc stub", sessionId: lease.sessionId },
      nowMs,
    });
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).toContain("Final after batch");

    expect(batches).toHaveLength(1);
    expect(batches[0]?.calls).toEqual([
      { id: "call_http", name: "http_request", arguments: '{"url":"https://example.com/data"}' },
    ]);
    expect(llmRequestBodies).toHaveLength(2);
    const hop2 = JSON.parse(llmRequestBodies[1]!) as {
      messages: Array<{ role: string; content?: string; tool_call_id?: string }>;
    };
    expect(hop2.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(hop2.messages[2]).toMatchObject({
      role: "tool",
      tool_call_id: "call_http",
      content: "batch:http_request",
    });
    const hopEvent = parseSseEvents(bodyText).find((event) => event.type === "edge_hop");
    expect(hopEvent?.toolResults).toEqual([
      { id: "call_http", name: "http_request", ok: true, output: "batch:http_request" },
    ]);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.entries).toContainEqual({
      role: "tool",
      content: "batch:http_request",
      toolCallId: "call_http",
      toolName: "http_request",
      at: expect.any(Number),
    });
    // Each slice entry keeps when it happened, so a committed turn's work spans its hops instead of one instant.
    const times = commits[0]?.entries.map((entry) => entry.at) ?? [];
    expect(times.every((time) => typeof time === "number")).toBe(true);
    expect(times).toEqual([...times].sort((a, b) => (a ?? 0) - (b ?? 0)));
  });

  it("runs webfetch at the edge without calling the batch executor", async () => {
    const nowMs = 1_780_001_100_000;
    const lease = await makeLease(nowMs);
    const batches: EdgeToolBatchRequest[] = [];
    const llmRequestBodies: string[] = [];

    const leaseStub = {
      prepareTurnLease: async () => lease,
      commitTurnSlice: async (commit: TurnSliceCommit) => makeCommitResult(commit),
      executeEdgeToolBatch: async (request: EdgeToolBatchRequest) => {
        batches.push(request);
        return { ok: true as const, results: [], durationMs: 0 };
      },
    } as unknown as EdgeLoopStub;

    const hopResponses = [
      toolHopSse([{ id: "call_fetch", name: "webfetch", args: { url: "https://example.com/page" } }]),
      textHopSse("Final after edge fetch"),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) {
        llmRequestBodies.push(typeof init?.body === "string" ? init.body : "");
        return hopResponses.shift() ?? new Response("unexpected hop", { status: 500 });
      }
      if (url === "https://example.com/page") {
        return new Response("edge webfetch body", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      return new Response("unexpected url", { status: 404 });
    });

    const response = await runStatelessMultiStepLoop({
      owner: "alice@test",
      env: { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
      lease,
      leaseStub,
      requestBody: { text: "hello rpc stub", sessionId: lease.sessionId },
      nowMs,
    });
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).toContain("Final after edge fetch");

    expect(batches).toEqual([]);
    expect(llmRequestBodies).toHaveLength(2);
    const hop2 = JSON.parse(llmRequestBodies[1]!) as {
      messages: Array<{ role: string; content?: string }>;
    };
    expect(hop2.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(hop2.messages[2]?.content).toBe("edge webfetch body");
  });

  it("routes http_request to a custom executeStatelessTool instead of the batch executor", async () => {
    const nowMs = 1_780_001_200_000;
    const lease = await makeLease(nowMs);
    const batches: EdgeToolBatchRequest[] = [];
    const statelessCalls: Array<{ readonly name: string; readonly arguments: string }> = [];
    const llmRequestBodies: string[] = [];

    const leaseStub = {
      prepareTurnLease: async () => lease,
      commitTurnSlice: async (commit: TurnSliceCommit) => makeCommitResult(commit),
      executeEdgeToolBatch: async (request: EdgeToolBatchRequest) => {
        batches.push(request);
        return { ok: true as const, results: [], durationMs: 0 };
      },
    } as unknown as EdgeLoopStub;

    const hopResponses = [
      toolHopSse([
        {
          id: "call_http",
          name: "http_request",
          args: { url: "https://example.com/custom" },
        },
      ]),
      textHopSse("Final after custom executor"),
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) {
        llmRequestBodies.push(typeof init?.body === "string" ? init.body : "");
        return hopResponses.shift() ?? new Response("unexpected hop", { status: 500 });
      }
      return new Response("unexpected url", { status: 404 });
    });

    const response = await runStatelessMultiStepLoop({
      owner: "alice@test",
      env: { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
      lease,
      leaseStub,
      requestBody: { text: "hello rpc stub", sessionId: lease.sessionId },
      nowMs,
      executeStatelessTool: async (call) => {
        statelessCalls.push({ name: call.name, arguments: call.arguments });
        return { ok: true, output: `custom:${call.name}` };
      },
    });
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).toContain("Final after custom executor");

    expect(statelessCalls).toEqual([
      { name: "http_request", arguments: '{"url":"https://example.com/custom"}' },
    ]);
    expect(batches).toEqual([]);
    expect(llmRequestBodies).toHaveLength(2);
    const hop2 = JSON.parse(llmRequestBodies[1]!) as {
      messages: Array<{ role: string; content?: string }>;
    };
    expect(hop2.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(hop2.messages[2]?.content).toBe("custom:http_request");
  });
});

describe("handleEdgeChatStreamRequest with an RPC-like stub", () => {
  it("does not call the proxy's executeStatelessTool or buildNextRequest and continues to hop 2", async () => {
    const nowMs = 1_780_001_300_000;
    const lease = await makeLease(nowMs);
    const rpcCalls: Array<{ readonly method: string; readonly args: readonly unknown[] }> = [];
    const batches: EdgeToolBatchRequest[] = [];
    const commits: TurnSliceCommit[] = [];
    const llmRequestBodies: string[] = [];

    const handleRpcMethod = async (method: string, args: readonly unknown[]): Promise<unknown> => {
      rpcCalls.push({ method, args });
      switch (method) {
        case "prepareTurnLease":
          return lease;
        case "commitTurnSlice": {
          const commit = args[0] as TurnSliceCommit;
          commits.push(commit);
          return makeCommitResult(commit);
        }
        case "executeEdgeToolBatch": {
          const request = args[0] as EdgeToolBatchRequest;
          batches.push(request);
          return {
            ok: true as const,
            results: request.calls.map((tool) => ({
              id: tool.id,
              name: tool.name,
              ok: true,
              output: `rpc-batch:${tool.name}`,
            })),
            durationMs: 1,
          };
        }
        case "takeMidRunInbox":
          return { items: [], stop: false };
        case "releaseTurnLease":
          return undefined;
        default:
          return undefined;
      }
    };
    const rpcProxy = new Proxy(
      {},
      {
        get(_target, prop) {
          if (typeof prop !== "string") return undefined;
          return (...args: unknown[]) => handleRpcMethod(prop, args);
        },
      },
    ) as unknown as DurableObjectStub<TockDO>;

    // A raw DO RPC stub answers every property with a function.
    expect(
      typeof (rpcProxy as unknown as Record<string, unknown>).executeStatelessTool,
    ).toBe("function");
    expect(typeof (rpcProxy as unknown as Record<string, unknown>).buildNextRequest).toBe(
      "function",
    );

    const hopResponses = [
      toolHopSse([
        {
          id: "call_http",
          name: "http_request",
          args: { url: "https://example.com/rpc" },
        },
      ]),
      textHopSse("Final from rpc stream"),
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
          body: JSON.stringify({ text: "hello rpc stub", sessionId: lease.sessionId }),
        }),
        { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY },
        "alice@test",
        rpcProxy,
        nowMs,
        ctx,
      ),
    );
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).toContain("Final from rpc stream");
    await Promise.all(tasks);

    const methodNames = rpcCalls.map((call) => call.method);
    expect(methodNames).not.toContain("executeStatelessTool");
    expect(methodNames).not.toContain("buildNextRequest");
    expect(batches).toHaveLength(1);
    expect(batches[0]?.calls).toEqual([
      { id: "call_http", name: "http_request", arguments: '{"url":"https://example.com/rpc"}' },
    ]);
    expect(llmRequestBodies).toHaveLength(2);
    const hop2 = JSON.parse(llmRequestBodies[1]!) as {
      messages: Array<{ role: string; content?: string }>;
    };
    expect(hop2.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(hop2.messages[2]?.content).toBe("rpc-batch:http_request");
    expect(commits).toHaveLength(1);
    const hopEvent = parseSseEvents(bodyText).find((event) => event.type === "edge_hop");
    expect(hopEvent?.toolResults).toEqual([
      { id: "call_http", name: "http_request", ok: true, output: "rpc-batch:http_request" },
    ]);
  });
});
