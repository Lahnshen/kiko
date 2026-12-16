import { env, runInDurableObject } from "cloudflare:test";
import { ROOT_SESSION } from "agents/harness/pi";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type * as EdgeLease from "../src/do/edge-lease.js";
import { createEdgeToolDispatcher } from "../src/do/edge-lease.js";
import type { TockDO } from "../src/do/index.js";
import { Memory } from "../src/memory/Memory.js";
import { Settings } from "../src/storage/Settings.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;
const MODEL = "opencode-go/deepseek-v4.1-flash";

interface LiveEdgeRpc {
  prepareTurnLease: (request: EdgeLease.TurnLeaseRequest) => Promise<EdgeLease.TurnLeaseResponse>;
  commitTurnSlice: (commit: EdgeLease.TurnSliceCommit) => Promise<EdgeLease.TurnSliceCommitResult>;
  executeEdgeToolBatch: (request: EdgeLease.EdgeToolBatchRequest) => Promise<EdgeLease.EdgeToolBatchResult>;
  compactColdArchive: (options?: EdgeLease.CompactColdArchiveOptions) => Promise<EdgeLease.CompactColdArchiveResult>;
}

const tockStub = (prefix: string): DurableObjectStub<TockDO> =>
  testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(`${prefix}-${crypto.randomUUID()}@test`)) as DurableObjectStub<TockDO>;

const rpcOf = (stub: DurableObjectStub<TockDO>): LiveEdgeRpc => stub as unknown as LiveEdgeRpc;

type WireBody = {
  readonly messages?: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
  readonly tools?: ReadonlyArray<{ readonly type?: string; readonly function?: { readonly name?: string; readonly description?: string; readonly parameters?: unknown } }>;
};

describe("TockDO live edge tools, transcript history, and prompt context", () => {
  it("returns real tool definitions, stateless tool policy, hop budget, core memory/settings, and prior history", async () => {
    const stub = tockStub("edge-live-lease");
    const rpc = rpcOf(stub);
    const owner = "alice@test";

    await runInDurableObject(stub, async (instance) => {
      await instance.domain.runPromise(Memory.use((memory) => memory.applyBatch({ coreContent: "Owner prefers concise engineering updates." })));
      await instance.domain.runPromise(Settings.use((settings) => settings.update({ timezone: "America/New_York", maxSubagents: 4 })));
    });

    const firstLease = await rpc.prepareTurnLease({
      owner,
      sessionId: ROOT_SESSION,
      text: "first question",
      model: MODEL,
    });
    expect(firstLease.edgeStatelessTools).toEqual(["web_fetch", "webfetch"]);
    expect(firstLease.maxToolHops).toBe(12);

    const firstBody = JSON.parse(firstLease.providerRequest.body) as WireBody;
    const tools = firstBody.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);
    const toolNames = tools.map((tool) => tool.function?.name).filter((name): name is string => typeof name === "string");
    expect(toolNames).toEqual(expect.arrayContaining(["task_list", "task_write", "memory_search", "file_read", "file_write", "artifact", "web_fetch"]));
    expect(tools[0]).toMatchObject({
      type: "function",
      function: { name: expect.any(String), description: expect.any(String), parameters: { type: "object" } },
    });

    const firstMessages = firstBody.messages ?? [];
    expect(firstMessages).toHaveLength(2);
    expect(firstMessages[0]).toMatchObject({ role: "system" });
    expect(String(firstMessages[0]?.content)).toContain("## Core Memory");
    expect(String(firstMessages[0]?.content)).toContain("Owner prefers concise engineering updates.");
    expect(String(firstMessages[0]?.content)).toContain("timezone: America/New_York");
    expect(firstMessages[1]).toEqual({ role: "user", content: "first question" });

    const committed = await rpc.commitTurnSlice({
      leaseId: firstLease.leaseId,
      turnId: firstLease.turnId,
      sessionId: firstLease.sessionId,
      seq: 0,
      entries: [
        { role: "user", content: "earlier user message" },
        { role: "assistant", content: "earlier assistant reply" },
      ],
      commitToken: firstLease.commitToken,
    });
    expect(committed).toMatchObject({ ok: true, committedEntries: 2 });

    const secondLease = await rpc.prepareTurnLease({
      owner,
      sessionId: ROOT_SESSION,
      text: "second question",
      model: MODEL,
    });
    const secondBody = JSON.parse(secondLease.providerRequest.body) as WireBody;
    expect(secondBody.messages?.slice(1)).toEqual([
      { role: "user", content: "earlier user message" },
      { role: "assistant", content: "earlier assistant reply" },
      { role: "user", content: "second question" },
    ]);
  });

  it("executes real installed Tock tools against TockDO SQLite through executeEdgeToolBatch", async () => {
    const stub = tockStub("edge-live-tools");
    const rpc = rpcOf(stub);
    const owner = "owner@local";
    const lease = await rpc.prepareTurnLease({
      owner,
      sessionId: ROOT_SESSION,
      text: "remember this through the edge tool dispatcher",
      model: MODEL,
    });

    const result = await rpc.executeEdgeToolBatch({
      leaseId: lease.leaseId,
      turnId: lease.turnId,
      sessionId: lease.sessionId,
      commitToken: lease.commitToken,
      batchSeq: 1,
      calls: [
        {
          id: "call-memory",
          name: "memory_manage",
          arguments: JSON.stringify({ action: "save", kind: "fact", content: "Edge tool dispatcher persisted this fact." }),
        },
        { id: "call-tasks", name: "task_list", arguments: "{}" },
      ],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.results).toHaveLength(2);
      expect(result.results[0]).toMatchObject({ id: "call-memory", name: "memory_manage", ok: true });
      expect(result.results[1]).toMatchObject({ id: "call-tasks", name: "task_list", ok: true });
      expect(String(result.results[1]?.output)).toContain("tasks");
    }

    const rows = await runInDurableObject(stub, async (_instance, state) =>
      state.storage.sql
        .exec<{ content: string }>("SELECT content FROM tock_memory_items")
        .toArray()
        .map((row) => row.content),
    );
    expect(rows).toContain("Edge tool dispatcher persisted this fact.");
  });

  it("returns typed failures for unknown tools and malformed arguments without throwing", async () => {
    const stub = tockStub("edge-live-tools-invalid");
    const rpc = rpcOf(stub);
    const lease = await rpc.prepareTurnLease({
      owner: "owner@local",
      sessionId: ROOT_SESSION,
      text: "invalid tool calls",
      model: MODEL,
    });

    const result = await rpc.executeEdgeToolBatch({
      leaseId: lease.leaseId,
      turnId: lease.turnId,
      sessionId: lease.sessionId,
      commitToken: lease.commitToken,
      batchSeq: 1,
      calls: [
        { id: "call-missing", name: "tool_that_does_not_exist", arguments: "{}" },
        { id: "call-bad-args", name: "task_list", arguments: "{not-json" },
      ],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.results).toHaveLength(2);
      expect(result.results[0]).toMatchObject({
        id: "call-missing",
        name: "tool_that_does_not_exist",
        ok: false,
        error: expect.stringContaining("tool_unavailable"),
      });
      expect(result.results[1]).toMatchObject({
        id: "call-bad-args",
        name: "task_list",
        ok: false,
        error: expect.stringContaining("invalid_tool_arguments"),
      });
    }
  });
});

describe("createEdgeToolDispatcher wire schemas and execution", () => {
  const echoExtension = defineExtension({
    name: "test.echo",
    tools: [
      defineTool({
        name: "echo_text",
        description: "Echo text back.",
        parameters: obj({ text: str() }),
        execute: async (args) => ({ output: [{ type: "text" as const, text: `echo:${args.text}` }] }),
      }),
      defineTool({
        name: "echo_error",
        description: "Return an error result.",
        parameters: obj({}),
        execute: async () => ({ output: [{ type: "text" as const, text: "boom" }], isError: true as const }),
      }),
    ],
  });

  it("formats tool definitions for every supported provider wire API", () => {
    const dispatcher = createEdgeToolDispatcher([echoExtension]);
    expect(dispatcher.toolSchemas("openai-completions")).toEqual([
      expect.objectContaining({
        type: "function",
        function: expect.objectContaining({ name: "echo_text", description: "Echo text back." }),
      }),
      expect.objectContaining({ type: "function", function: expect.objectContaining({ name: "echo_error" }) }),
    ]);
    expect(dispatcher.toolSchemas("openai-responses")).toEqual([
      expect.objectContaining({ type: "function", name: "echo_text", description: "Echo text back." }),
      expect.objectContaining({ type: "function", name: "echo_error" }),
    ]);
    expect(dispatcher.toolSchemas("anthropic-messages")).toEqual([
      expect.objectContaining({ name: "echo_text", description: "Echo text back.", input_schema: expect.any(Object) }),
      expect.objectContaining({ name: "echo_error", input_schema: expect.any(Object) }),
    ]);
    expect(dispatcher.toolSchemas("google-generative-ai")).toEqual([
      {
        functionDeclarations: [
          expect.objectContaining({ name: "echo_text", description: "Echo text back.", parametersJsonSchema: expect.any(Object) }),
          expect.objectContaining({ name: "echo_error", parametersJsonSchema: expect.any(Object) }),
        ],
      },
    ]);
  });

  it("executes tools safely into typed TurnSliceToolResult values", async () => {
    const dispatcher = createEdgeToolDispatcher([echoExtension]);
    const ok = await Effect.runPromise(
      dispatcher.executeTool({ id: "call-1", name: "echo_text", arguments: '{"text":"hello"}' }, { sessionId: ROOT_SESSION }),
    );
    expect(ok).toEqual({ id: "call-1", name: "echo_text", ok: true, output: "echo:hello" });

    const error = await Effect.runPromise(
      dispatcher.executeTool({ id: "call-2", name: "echo_error", arguments: "{}" }),
    );
    expect(error).toMatchObject({ id: "call-2", name: "echo_error", ok: false, error: "boom" });

    const missing = await Effect.runPromise(
      dispatcher.executeTool({ id: "call-3", name: "missing", arguments: "{}" }),
    );
    expect(missing).toMatchObject({ id: "call-3", name: "missing", ok: false });
    expect(missing.ok === false ? missing.error : "").toContain("tool_unavailable");
  });
});

describe("compactColdArchive transcript-block hook", () => {
  it("includes transcript block counts when explicitly requested and stays best-effort before W2-3", async () => {
    const stub = tockStub("edge-live-compact");
    const rpc = rpcOf(stub);
    const result = await rpc.compactColdArchive({ compactTranscriptBlocks: true });
    expect(result).toMatchObject({ archived: 0, deleted: 0, skipped: true, blocksCreated: 0, entriesPacked: 0 });
  });
});
