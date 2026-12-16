import { env, runInDurableObject } from "cloudflare:test";
import { ROOT_SESSION } from "agents/harness/pi";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as EdgeLease from "../src/do/edge-lease.js";
import type { TockDO } from "../src/do/index.js";
import type { EdgeToolBatchRequest } from "../src/edge/edge-loop.js";
import {
  handleEdgeChatJsonRequest,
  runStatelessEdgeTurn,
} from "../src/edge/edge-lease-handlers.js";
import { sealEdgeIoTicket } from "../src/edge/io-ticket.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;
const MODEL = "opencode-go/deepseek-v4.1-flash";
const MASTER_KEY = "test-w4-2-nonbrowser-turns-master-key-2026";
const LLM_URL = "https://api.openai.com/v1/chat/completions";
const encoder = new TextEncoder();
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

afterEach(() => vi.restoreAllMocks());

function freshDoStub(prefix: string): DurableObjectStub<TockDO> {
  return testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${prefix}-${crypto.randomUUID()}@test`),
  ) as DurableObjectStub<TockDO>;
}

function sseResponse(frames: readonly Record<string, unknown>[], done = true): Response {
  const chunks = frames.map((frame) => `data: ${JSON.stringify(frame)}\n`).concat(done ? "data: [DONE]\n\n" : []);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
  );
}

function textHopSse(text: string): Response {
  return sseResponse([
    { choices: [{ delta: { content: text } }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
  ]);
}

function toolHopSse(
  calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly args: Record<string, unknown> }>,
): Response {
  return sseResponse([
    {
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
    },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
  ]);
}

async function makeLease(nowMs: number, sessionId: string): Promise<EdgeLease.TurnLeaseResponse> {
  const turnId = `turn-${crypto.randomUUID()}`;
  const ticket = await sealEdgeIoTicket(
    {
      v: 1,
      jti: `jti-${crypto.randomUUID()}`,
      owner: "routine-owner@test",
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
        messages: [{ role: "user", content: "background prompt" }],
      }),
      providerId: "openai",
      modelId: "gpt-4.1",
    },
    ticket,
    commitToken: "commit-token",
    expiresAt: nowMs + 60_000,
    missingSecrets: [],
    warmedContext: { modelId: "gpt-4.1", providerId: "openai" },
  };
}

function commitOk(commit: EdgeLease.TurnSliceCommit): EdgeLease.TurnSliceCommitResult {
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

describe("W4-2 non-browser stateless edge turns", () => {
  it("routes POST /api/chat JSON through real TockDO stateless loop with hibernated LLM/web_fetch waits and commit before reply", async () => {
    const nowMs = Date.now();
    const owner = "w4-2-edge@test";
    const realStub = freshDoStub("w4-2-edge-turn");
    const realRpc = realStub as unknown as {
      prepareTurnLease: (request: EdgeLease.TurnLeaseRequest) => Promise<EdgeLease.TurnLeaseResponse>;
      executeEdgeToolBatch: (request: EdgeToolBatchRequest) => Promise<EdgeLease.EdgeToolBatchResult>;
      commitTurnSlice: (commit: EdgeLease.TurnSliceCommit) => Promise<EdgeLease.TurnSliceCommitResult>;
    };
    await runInDurableObject(realStub, async (instance) => {
      await instance.prepareTurnLease?.({
        owner,
        sessionId: ROOT_SESSION,
        text: "warm model registry and DO schema before measured turn",
        model: MODEL,
      });
    });

    const rpcEvents: Array<{ name: string; ms: number }> = [];
    const waits: Array<{ kind: string; before: number; after: number; ms: number }> = [];
    const batches: EdgeToolBatchRequest[] = [];
    const commits: EdgeLease.TurnSliceCommit[] = [];
    let commitsResolved = 0;
    const track = async <T,>(name: string, fn: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      try {
        return await fn();
      } finally {
        rpcEvents.push({ name, ms: performance.now() - started });
      }
    };
    const simulateWait = async (kind: string, ms: number) => {
      const before = rpcEvents.length;
      const started = performance.now();
      await delay(ms);
      waits.push({ kind, before, after: rpcEvents.length, ms: performance.now() - started });
    };
    const wrappedStub = {
      prepareTurnLease: (request: EdgeLease.TurnLeaseRequest) =>
        track("prepareTurnLease", () => realRpc.prepareTurnLease(request)),
      executeEdgeToolBatch: (request: EdgeToolBatchRequest) => {
        batches.push(request);
        return track("executeEdgeToolBatch", () => realRpc.executeEdgeToolBatch(request));
      },
      commitTurnSlice: async (commit: EdgeLease.TurnSliceCommit) => {
        commits.push(commit);
        const result = await track("commitTurnSlice", () => realRpc.commitTurnSlice(commit));
        commitsResolved += 1;
        return result;
      },
    } as unknown as DurableObjectStub<TockDO>;

    const finalText = "W4-2 final answer after stateless web_fetch and stateful DO task_write.";
    const taskTitle = "W4-2 proof task from stateless edge loop";
    let llmHops = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("example.com/data.txt")) {
        await simulateWait("web_fetch", 150);
        return new Response("worker fetched payload", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      const hop = llmHops;
      llmHops += 1;
      if (hop === 0) {
        await simulateWait("llm-hop-0", 150);
        return toolHopSse([{ id: "call_webfetch", name: "web_fetch", args: { url: "https://example.com/data.txt" } }]);
      }
      if (hop === 1) {
        return toolHopSse([
          {
            id: "call_taskstate",
            name: "task_write",
            args: { action: "propose", title: taskTitle, description: "Created via real TockDO." },
          },
        ]);
      }
      if (hop === 2) {
        await simulateWait("llm-hop-2", 150);
        return textHopSse(finalText);
      }
      return new Response("unexpected LLM hop", { status: 500 });
    });

    const response = await Effect.runPromise(
      handleEdgeChatJsonRequest(
        { text: "Fetch the doc, write a task, then summarize.", sessionId: ROOT_SESSION, model: MODEL },
        testEnv,
        owner,
        wrappedStub,
        nowMs,
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-kiko-edge-stream")).toBe("1");
    expect(response.headers.get("x-kiko-turn-id")).toBeTruthy();
    expect(commitsResolved).toBe(1);
    const body = (await response.json()) as {
      reply: string;
      sessionId: string;
      model: string;
      edge: boolean;
    };
    expect(body).toMatchObject({ reply: finalText, sessionId: ROOT_SESSION, edge: true });
    expect(body.model.length).toBeGreaterThan(0);
    expect(llmHops).toBe(3);
    expect(waits.map((wait) => wait.kind)).toEqual(["llm-hop-0", "web_fetch", "llm-hop-2"]);
    for (const wait of waits) {
      expect(wait.before).toBe(wait.after);
      expect(wait.ms).toBeGreaterThanOrEqual(130);
    }
    expect(rpcEvents.map((event) => event.name)).toEqual([
      "prepareTurnLease",
      "executeEdgeToolBatch",
      "commitTurnSlice",
    ]);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.calls.map((call) => call.name)).toEqual(["task_write"]);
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
    expect(String(commits[0]?.entries[4]?.content)).toContain(taskTitle);
    expect(commits[0]?.entries[5]).toMatchObject({ role: "assistant", content: finalText });

    const transcript = await runInDurableObject(realStub, async (instance) => {
      await instance.lifecycle.start();
      return instance.harness.messages({ session: ROOT_SESSION });
    });
    const persisted = JSON.stringify(transcript);
    expect(persisted).toContain(finalText);
    expect(persisted).toContain(taskTitle);
  });

  it("falls back transparently to stub.chatPrompt when edge lease RPCs are missing, throwing, or malformed", async () => {
    const fallbackCalls: Array<{
      text: string;
      sessionId?: string;
      model?: string;
    }> = [];
    const makeFallbackStub = (overrides: Record<string, unknown> = {}) =>
      ({
        ...overrides,
        chatPrompt: async (
          text: string,
          sessionId?: string,
          opts?: { model?: string },
        ) => {
          fallbackCalls.push({ text, sessionId, model: opts?.model });
          return { status: "done", text: `fallback:${text}` };
        },
      }) as unknown as DurableObjectStub<TockDO>;

    const missingStub = makeFallbackStub();
    const direct = await runStatelessEdgeTurn({
      env: testEnv,
      owner: "fallback@test",
      stub: missingStub,
      text: "hello",
      nowMs: Date.now(),
    });
    expect(direct).toEqual({ ok: false, fallback: true, reason: "rpc_unavailable" });

    const missingRes = await Effect.runPromise(
      handleEdgeChatJsonRequest(
        { text: "hello missing", sessionId: "sess-fallback-1", model: "openai/gpt-4.1" },
        testEnv,
        "fallback@test",
        missingStub,
        Date.now(),
      ),
    );
    expect(missingRes.status).toBe(200);
    expect(await missingRes.json()).toEqual({ status: "done", text: "fallback:hello missing" });

    const throwingStub = makeFallbackStub({
      prepareTurnLease: async () => {
        throw new Error("lease unavailable");
      },
      commitTurnSlice: async () => ({ ok: false, reason: "commit_failed", message: "unused" }),
    });
    const throwingRes = await Effect.runPromise(
      handleEdgeChatJsonRequest(
        { text: "hello throwing", sessionId: "sess-fallback-2", model: "openai/gpt-4.1" },
        testEnv,
        "fallback@test",
        throwingStub,
        Date.now(),
      ),
    );
    expect(throwingRes.status).toBe(200);
    expect(await throwingRes.json()).toEqual({ status: "done", text: "fallback:hello throwing" });

    const malformedStub = makeFallbackStub({
      prepareTurnLease: async () => undefined,
      commitTurnSlice: async () => ({ ok: true }),
    });
    const malformedRes = await Effect.runPromise(
      handleEdgeChatJsonRequest(
        { text: "hello malformed", sessionId: "sess-fallback-3", model: "openai/gpt-4.1" },
        testEnv,
        "fallback@test",
        malformedStub,
        Date.now(),
      ),
    );
    expect(malformedRes.status).toBe(200);
    expect(await malformedRes.json()).toEqual({ status: "done", text: "fallback:hello malformed" });

    expect(fallbackCalls).toEqual([
      { text: "hello missing", sessionId: "sess-fallback-1", model: "openai/gpt-4.1" },
      { text: "hello throwing", sessionId: "sess-fallback-2", model: "openai/gpt-4.1" },
      { text: "hello malformed", sessionId: "sess-fallback-3", model: "openai/gpt-4.1" },
    ]);
  });

  it("runs background webhook/email/routine prompts with sessionId and returns edge result", async () => {
    const nowMs = 1_780_000_500_000;
    const sessionId = "routine-watch-session-w4-2";
    const lease = await makeLease(nowMs, sessionId);
    const prepareCalls: EdgeLease.TurnLeaseRequest[] = [];
    const commits: EdgeLease.TurnSliceCommit[] = [];
    const stub = {
      prepareTurnLease: async (request: EdgeLease.TurnLeaseRequest) => {
        prepareCalls.push(request);
        return lease;
      },
      commitTurnSlice: async (commit: EdgeLease.TurnSliceCommit) => {
        commits.push(commit);
        return commitOk(commit);
      },
    } as unknown as DurableObjectStub<TockDO>;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === LLM_URL) return textHopSse("Routine watch found a new release.");
      return new Response("unexpected", { status: 404 });
    });

    const prompt = "Webhook triggered routine: summarize the new release notes.";
    const result = await runStatelessEdgeTurn({
      env: { ...testEnv, VAULT_MASTER_KEY: MASTER_KEY },
      owner: "routine-owner@test",
      stub,
      text: prompt,
      sessionId,
      operationId: "op-routine-w4-2",
      model: "gpt-4.1",
      nowMs,
    });

    expect(result).toMatchObject({
      ok: true,
      reply: "Routine watch found a new release.",
      sessionId,
      turnId: lease.turnId,
      leaseId: lease.leaseId,
      model: "gpt-4.1",
      providerId: "openai",
      edge: true,
      hops: 1,
      aborted: false,
    });
    expect(prepareCalls).toHaveLength(1);
    expect(prepareCalls[0]).toMatchObject({
      owner: "routine-owner@test",
      sessionId,
      text: prompt,
      clientOpId: "op-routine-w4-2",
      model: "gpt-4.1",
    });
    expect(commits).toHaveLength(1);
    expect(commits[0]?.entries.map((entry) => entry.role)).toEqual(["user", "assistant"]);
    expect(commits[0]?.entries[1]?.content).toBe("Routine watch found a new release.");
  });

  it("parses Anthropic, OpenAI Responses, and Gemini SSE streams with edge_hop frames across hops", async () => {
    const nowMs = 1_780_000_600_000;
    const formats: ReadonlyArray<{ readonly name: string; readonly body: string; readonly reply: string }> = [
      {
        name: "anthropic",
        reply: "Anthropic final",
        body: [
          'data: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
          'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Anthropic final"}}\n\n',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
          'data: {"type":"message_stop"}\n\n',
        ].join(""),
      },
      {
        name: "openai-responses",
        reply: "Responses final",
        body: [
          'data: {"type":"response.output_text.delta","delta":"Responses final"}\n\n',
          'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":7,"output_tokens":3}}}\n\n',
        ].join(""),
      },
      {
        name: "gemini",
        reply: "Gemini final",
        body: [
          'data: {"candidates":[{"content":{"parts":[{"text":"Gemini final"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":2}}\n\n',
          'data: {"type":"edge_circuit_breaker","circuitBreaker":"none","hops":1}\n\n',
        ].join(""),
      },
    ];

    for (const format of formats) {
      vi.restoreAllMocks();
      const lease = await makeLease(nowMs, `sess-format-${format.name}`);
      const commits: EdgeLease.TurnSliceCommit[] = [];
      const stub = {
        prepareTurnLease: async () => lease,
        commitTurnSlice: async (commit: EdgeLease.TurnSliceCommit) => {
          commits.push(commit);
          return commitOk(commit);
        },
      } as unknown as DurableObjectStub<TockDO>;
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "edge_hop", hop: 1, toolResults: [] })}\n\n`));
              controller.enqueue(encoder.encode(format.body));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      });
      const result = await runStatelessEdgeTurn({
        env: { ...testEnv, VAULT_MASTER_KEY: MASTER_KEY },
        owner: "routine-owner@test",
        stub,
        text: "format check",
        sessionId: `sess-format-${format.name}`,
        nowMs,
      });
      expect(result, format.name).toMatchObject({
        ok: true,
        reply: format.reply,
        hops: 2,
        edge: true,
        aborted: false,
      });
      expect(commits).toHaveLength(1);
    }
  });
});
