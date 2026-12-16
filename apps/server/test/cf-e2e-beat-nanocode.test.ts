import { env, runInDurableObject } from "cloudflare:test";
import { ROOT_SESSION } from "agents/harness/pi";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, type ConversationId, type Cursor, type EntryId, type EntryQuery, type EntryRecord } from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as EdgeLease from "../src/do/edge-lease.js";
import type { TockDO } from "../src/do/index.js";
import type { EdgeToolBatchRequest } from "../src/edge/edge-loop.js";
import { handleEdgeChatStreamRequest } from "../src/edge/edge-lease-handlers.js";
import { Workspace } from "../src/files/Workspace.js";
import { WORKSPACE_CAS_PREFIX } from "../src/files/workspace-revisions.js";
import { ConversationSqliteStorage } from "../src/storage/conversation-storage.js";
import { ensureConversationBlocksSchema } from "../src/storage/conversation-blocks.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { billedRowsForBytes, estimateMonthlyCostUsd, type SqlBillingMeter, wrapSqlWithBillingMeter } from "./helpers/cf-billing-meter.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";
const testEnv = env as unknown as Env;
const MODEL = "opencode-go/deepseek-v4.1-flash";
const encoder = new TextEncoder();
const LARGE_BYTES = 128 * 1024;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
afterEach(() => vi.restoreAllMocks());
function freshDoStub(prefix: string): DurableObjectStub<TockDO> {
  return testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(`${prefix}-${crypto.randomUUID()}@test`)) as DurableObjectStub<TockDO>;
}
function makeStream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}
function sseResponse(frames: readonly Record<string, unknown>[]): Response {
  const chunks = frames.map((frame) => `data: ${JSON.stringify(frame)}\n`).concat("data: [DONE]\n\n");
  return new Response(makeStream(chunks), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } });
}
function textHopSse(text: string): Response {
  return sseResponse([{ choices: [{ delta: { content: text } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]);
}
function toolHopSse(calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly args: Record<string, unknown> }>): Response {
  const delta = { tool_calls: calls.map((call, index) => ({ index, id: call.id, function: { name: call.name, arguments: JSON.stringify(call.args) } })) };
  return sseResponse([{ choices: [{ delta }] }, { choices: [{ delta: {}, finish_reason: "tool_calls" }] }]);
}
function makeWaitUntilCtx() {
  const tasks: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => tasks.push(promise), passThroughOnException: () => {} } as unknown as ExecutionContext;
  return { ctx, tasks };
}
function makeBucket() {
  const objects = new Map<string, Uint8Array>();
  const putKeys: string[] = [];
  const getKeys: string[] = [];
  const bucket = {
    async put(key: string, value: Uint8Array | ArrayBuffer | string) {
      putKeys.push(key);
      objects.set(key, typeof value === "string" ? encoder.encode(value) : value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value));
      return null;
    },
    async get(key: string) {
      getKeys.push(key);
      const stored = objects.get(key);
      if (!stored) return null;
      const copy = stored.slice();
      return { arrayBuffer: async () => copy.buffer };
    },
  };
  return { bucket: bucket as unknown as R2Bucket, putKeys, getKeys };
}
interface SqlRpc {
  prepareTurnLease: (request: EdgeLease.TurnLeaseRequest) => Promise<EdgeLease.TurnLeaseResponse>;
  executeEdgeToolBatch: (request: EdgeLease.EdgeToolBatchRequest) => Promise<EdgeLease.EdgeToolBatchResult>;
  commitTurnSlice: (commit: EdgeLease.TurnSliceCommit) => Promise<EdgeLease.TurnSliceCommitResult>;
}
interface MeterHost {
  __cfSqlMeter?: SqlBillingMeter;
}
interface Scoreboard {
  doAwakeMs?: number;
  turnWallMs?: number;
  doRequestsPerTurn?: number;
  billedRowsWrittenPerTurn?: number;
  billedRowsReadPerTurn?: number;
  compactedBeforeBytes?: number;
  compactedAfterBytes?: number;
  compactedBlockBytes?: number;
  compactedRawBytes?: number;
  workspaceBilledWriteRows?: number;
  workspaceBoundWriteBytes?: number;
}
const scoreboard: Scoreboard = {};
function makeTurnEntry(conversationId: ConversationId, id: EntryId, turn: number, head?: EntryId): EntryRecord {
  const timestamp = 1_700_000_000_000 + turn * 1_000;
  const path = `m${turn % 12}.ts`;
  return {
    id,
    conversationId,
    kind: turn % 4 === 0 ? "pi.user" : "pi.assistant",
    ...(head !== undefined ? { head } : {}),
    model: [
      { role: "user", content: [{ type: "text", text: `Turn ${turn}: check ${path} budget.` }], timestamp },
      {
        role: "assistant",
        content: [{ type: "text", text: `Checked ${path} turn ${turn}: budget OK.` }],
        api: "openai-responses",
        provider: "faux",
        model: "faux",
        usage: { input: 128, output: 64, cacheRead: 32, cacheWrite: 0, totalTokens: 224, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "stop",
        timestamp: timestamp + 750,
      },
    ],
  };
}
async function collectScanPages(storage: ConversationSqliteStorage, query: EntryQuery, limit: number): Promise<EntryRecord[]> {
  const items: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  for (;;) {
    const page = await storage.scanEntries(query, limit, cursor, BACKGROUND_CONTEXT);
    items.push(...page.items);
    if (page.next === undefined) break;
    cursor = page.next;
  }
  return items;
}
function requireScoreboard(): Required<Scoreboard> {
  if (Object.keys(scoreboard).length < 11) throw new Error("live scoreboard metrics missing");
  return scoreboard as Required<Scoreboard>;
}
describe("W2-7 integrated end-to-end beat-nanocode cost and hibernation proofs", () => {
  it("Proof 1: runs a real 3-hop stateless edge turn against real TockDO with hibernated LLM/webfetch waits", async () => {
    const nowMs = Date.now();
    const owner = "owner@local";
    const realStub = freshDoStub("w2-7-e2e-turn");
    const realRpc = realStub as unknown as SqlRpc;
    await runInDurableObject(realStub, async (instance, state) => {
      await instance.prepareTurnLease?.({
        owner,
        sessionId: ROOT_SESSION,
        text: "warm model registry and DO schema before measured turn",
        model: MODEL,
      });
      ensureConversationBlocksSchema(state.storage.sql);
      const meter = wrapSqlWithBillingMeter(state.storage.sql);
      meter.reset();
      (instance as unknown as MeterHost).__cfSqlMeter = meter;
    });
    const rpcEvents: Array<{ name: string; ms: number }> = [];
    const rpcTimings: Record<string, { count: number; ms: number }> = {};
    const waits: Array<{ kind: string; rpcCountBefore: number; rpcCountAfter: number; ms: number }> = [];
    const batches: EdgeToolBatchRequest[] = [];
    const commits: EdgeLease.TurnSliceCommit[] = [];
    let totalDoAwakeMs = 0;
    let prepareCount = 0;
    const track = async <T,>(name: string, fn: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      try {
        return await fn();
      } finally {
        const ms = performance.now() - started;
        totalDoAwakeMs += ms;
        rpcEvents.push({ name, ms });
        const timing = rpcTimings[name] ?? { count: 0, ms: 0 };
        rpcTimings[name] = { count: timing.count + 1, ms: timing.ms + ms };
      }
    };
    const simulateWait = async (kind: string, ms: number) => {
      const rpcCountBefore = rpcEvents.length;
      const started = performance.now();
      await delay(ms);
      waits.push({ kind, rpcCountBefore, rpcCountAfter: rpcEvents.length, ms: performance.now() - started });
    };
    const wrappedStub = {
      prepareTurnLease: async (request: EdgeLease.TurnLeaseRequest) => {
        prepareCount += 1;
        return track("prepareTurnLease", () => realRpc.prepareTurnLease(request));
      },
      executeEdgeToolBatch: async (request: EdgeToolBatchRequest) => {
        batches.push(request);
        return track("executeEdgeToolBatch", () => realRpc.executeEdgeToolBatch(request));
      },
      commitTurnSlice: async (commit: EdgeLease.TurnSliceCommit) => {
        commits.push(commit);
        return track("commitTurnSlice", () => realRpc.commitTurnSlice(commit));
      },
    } as unknown as DurableObjectStub<TockDO>;
    const finalText = "W2-7 final integrated answer after stateless and stateful tools.";
    let llmHops = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("example.com/data.txt")) {
        await simulateWait("web_fetch", 150);
        return new Response("worker fetched payload from example.com", { status: 200, headers: { "content-type": "text/plain" } });
      }
      const hop = llmHops;
      llmHops += 1;
      if (hop === 0) {
        await simulateWait("llm-hop-0", 150);
        return toolHopSse([{ id: "call_webfetch", name: "web_fetch", args: { url: "https://example.com/data.txt" } }]);
      }
      if (hop === 1) {
        return toolHopSse([{ id: "call_taskstate", name: "task_write", args: { action: "propose", title: "W2-7 integrated stateful proof task", description: "Created by the real TockDO executeEdgeToolBatch RPC." } }]);
      }
      if (hop === 2) {
        await simulateWait("llm-hop-2", 150);
        return textHopSse(finalText);
      }
      return new Response("unexpected LLM hop", { status: 500 });
    });
    const { ctx, tasks } = makeWaitUntilCtx();
    const turnStarted = performance.now();
    const response = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "Fetch the doc, write a task, then summarize.", sessionId: ROOT_SESSION, model: MODEL }),
        }),
        testEnv,
        owner,
        wrappedStub,
        nowMs,
        ctx,
      ),
    );
    const responseBody = await response.text();
    await Promise.all(tasks);
    const turnWallMs = performance.now() - turnStarted;
    expect(response.status).toBe(200);
    expect(responseBody).toContain(finalText);
    expect(llmHops).toBe(3);
    expect(waits).toHaveLength(3);
    for (const wait of waits) {
      expect(wait.rpcCountBefore).toBe(wait.rpcCountAfter);
      expect(wait.ms).toBeGreaterThanOrEqual(130);
    }
    expect(waits.map((wait) => wait.kind)).toEqual(["llm-hop-0", "web_fetch", "llm-hop-2"]);
    expect(prepareCount).toBe(1);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({
      commitToken: expect.any(String),
      batchSeq: 2,
    });
    expect(batches[0]?.calls.map((tool) => tool.name)).toEqual(["task_write"]);
    expect(commits).toHaveLength(1);
    expect(rpcEvents.map((event) => event.name)).toEqual(["prepareTurnLease", "executeEdgeToolBatch", "commitTurnSlice"]);
    expect(rpcTimings.prepareTurnLease?.count).toBe(1);
    expect(rpcTimings.executeEdgeToolBatch?.count).toBe(1);
    expect(rpcTimings.commitTurnSlice?.count).toBe(1);
    expect(commits[0]?.entries.map((entry) => entry.role)).toEqual(["user", "assistant", "tool", "assistant", "tool", "assistant"]);
    expect(commits[0]?.entries[2]).toMatchObject({ role: "tool", content: "worker fetched payload from example.com", toolCallId: "call_webfetch" });
    expect(String(commits[0]?.entries[4]?.content)).toContain("W2-7 integrated stateful proof task");
    expect(commits[0]?.entries[5]).toMatchObject({ role: "assistant", content: finalText });
    const sqlStats = await runInDurableObject(realStub, async (instance, state) => {
      const meter = (instance as unknown as MeterHost).__cfSqlMeter;
      if (!meter) throw new Error("missing SQL billing meter");
      const stats = {
        statements: meter.statements(),
        rowsRead: meter.rowsRead(),
        rowsWritten: meter.rowsWritten(),
        billedWriteRows: meter.billedWriteRows(),
        boundWriteBytes: meter.totalBoundWriteBytes(),
        blockRows: Number(
          state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pi_entry_blocks").one().n,
        ),
        piEntryRows: Number(
          state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pi_entries").one().n,
        ),
      };
      meter.restore();
      return stats;
    });
    expect(sqlStats.rowsWritten).toBeGreaterThan(0);
    expect(sqlStats.billedWriteRows).toBeGreaterThan(0);
    expect(sqlStats.blockRows).toBe(1);
    expect(sqlStats.piEntryRows).toBe(0);
    const transcript = await runInDurableObject(realStub, async (instance) => {
      await instance.lifecycle.start();
      return instance.harness.messages({ session: ROOT_SESSION });
    });
    const persisted = JSON.stringify(transcript);
    expect(persisted).toContain(finalText);
    expect(persisted).toContain("W2-7 integrated stateful proof task");
    const totalWaitMs = waits.reduce((sum, wait) => sum + wait.ms, 0);
    expect(totalWaitMs).toBeGreaterThanOrEqual(430);
    expect(totalDoAwakeMs).toBeLessThan(turnWallMs / 2);
    expect(turnWallMs).toBeGreaterThan(totalDoAwakeMs + 350);
    scoreboard.doAwakeMs = totalDoAwakeMs;
    scoreboard.turnWallMs = turnWallMs;
    scoreboard.doRequestsPerTurn = rpcEvents.length;
    scoreboard.billedRowsWrittenPerTurn = sqlStats.billedWriteRows;
    scoreboard.billedRowsReadPerTurn = sqlStats.rowsRead;
  }, 20_000);
  it("Proof 2: compacts 200 live turns with Deflate cold blocks and reads back byte-identical transcript", async () => {
    const stub = freshDoStub("w2-7-blocks");
    const totalTurns = 200;
    const result = await runInDurableObject(stub, async (_instance, state) => {
      const storage = ConversationSqliteStorage.open(state.storage);
      const conversationId = ROOT_CONVERSATION_ID;
      await commitWrites(storage, [{ type: "conversation", value: { id: conversationId } }], BACKGROUND_CONTEXT);
      const entries: EntryRecord[] = [];
      let turn = 1;
      while (entries.length < totalTurns) {
        const batchSize = Math.min(10, totalTurns - entries.length);
        const ids = await Promise.all(Array.from({ length: batchSize }, () => storage.mintId<EntryId>()));
        const batch: EntryRecord[] = [];
        for (let offset = 0; offset < batchSize; offset++) {
          const id = ids[offset]!;
          const head = turn === 7 || turn === 150 ? id : undefined;
          batch.push(makeTurnEntry(conversationId, id, turn, head));
          turn++;
        }
        await commitWrites(storage, batch.map((entry) => ({ type: "entry" as const, value: entry })), BACKGROUND_CONTEXT);
        entries.push(...batch);
      }
      const entryBytes = () => Number(state.storage.sql.exec<{ bytes: number }>("SELECT COALESCE(SUM(LENGTH(record)), 0) AS bytes FROM pi_entries").one().bytes);
      const blockBytes = () => Number(state.storage.sql.exec<{ bytes: number }>("SELECT COALESCE(SUM(LENGTH(block)), 0) AS bytes FROM pi_entry_blocks").one().bytes);
      const ascending: EntryQuery = { conversationId, order: "ascending" };
      const descending: EntryQuery = { conversationId, order: "descending" };
      const beforeAscending = await collectScanPages(storage, ascending, 17);
      const beforeDescending = await collectScanPages(storage, descending, 17);
      const beforeFootprint = entryBytes();
      const compacted = storage.compactColdBlocks({ keepHotTail: 8 });
      const afterBlockBytes = blockBytes();
      const afterFootprint = entryBytes() + afterBlockBytes;
      const afterAscending = await collectScanPages(storage, ascending, 17);
      const afterDescending = await collectScanPages(storage, descending, 17);
      const probeIndices = [0, 6, 31, 149, 191, 192, 199];
      const probesBefore = await Promise.all(probeIndices.map((index) => storage.entry(conversationId, entries[index]!.id, BACKGROUND_CONTEXT)));
      const probesAfter = await Promise.all(probeIndices.map((index) => storage.entry(conversationId, entries[index]!.id, BACKGROUND_CONTEXT)));
      const hotRows = Number(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pi_entries WHERE conversation_id = ?", conversationId).one().n);
      const blockRows = Number(state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM pi_entry_blocks WHERE conversation_id = ?", conversationId).one().n);
      await storage.close(BACKGROUND_CONTEXT);
      return { compacted, beforeAscending, afterAscending, beforeDescending, afterDescending, probesBefore, probesAfter, beforeFootprint, afterFootprint, afterBlockBytes, hotRows, blockRows };
    });
    expect(result.beforeAscending).toHaveLength(totalTurns);
    expect(JSON.stringify(result.afterAscending)).toBe(JSON.stringify(result.beforeAscending));
    expect(JSON.stringify(result.afterDescending)).toBe(JSON.stringify(result.beforeDescending));
    expect(JSON.stringify(result.probesAfter)).toBe(JSON.stringify(result.probesBefore));
    expect(result.compacted.conversationsCompacted).toBe(1);
    expect(result.compacted.blocksCreated).toBe(6);
    expect(result.compacted.entriesPacked).toBe(190);
    expect(result.compacted.rawBytes / result.compacted.compressedBytes).toBeGreaterThanOrEqual(5);
    expect(result.beforeFootprint / result.afterFootprint).toBeGreaterThan(5);
    expect(result.afterFootprint / result.beforeFootprint).toBeLessThan(0.2);
    expect(result.blockRows).toBe(6);
    expect(result.hotRows).toBe(10);
    expect(result.afterBlockBytes).toBe(result.compacted.compressedBytes);
    scoreboard.compactedBeforeBytes = result.beforeFootprint;
    scoreboard.compactedAfterBytes = result.afterFootprint;
    scoreboard.compactedBlockBytes = result.afterBlockBytes;
    scoreboard.compactedRawBytes = result.compacted.rawBytes;
  }, 20_000);
  it("Proof 3: offloads a 128 KiB Workspace file through live CasR2 within <=2 billed SQLite write rows", async () => {
    const fake = makeBucket();
    const stub = freshDoStub("w2-7-cas");
    const path = "/workspace/w2-7-large.txt";
    const head = "line with W2_7_NEEDLE payload\n0123456789abcdefghijklmnopqrstuvwxyz\n";
    let content = head;
    while (content.length < LARGE_BYTES) content += head;
    content = content.slice(0, LARGE_BYTES);
    expect(encoder.encode(content).byteLength).toBe(LARGE_BYTES);
    const result = await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: { ...testEnv, FILES: fake.bucket } }));
      const ws = domain.runSync(Workspace);
      const meter = wrapSqlWithBillingMeter(state.storage.sql);
      meter.reset();
      try {
        const written = await domain.runPromise(ws.write(path, content, { now: 1_000 }));
        const writeStats = {
          written,
          statements: meter.statements(),
          rowsWritten: meter.rowsWritten(),
          billedWriteRows: meter.billedWriteRows(),
          boundWriteBytes: meter.totalBoundWriteBytes(),
          r2Puts: fake.putKeys.length,
        };
        await domain.runPromise(ws.evictCache(Number.MAX_SAFE_INTEGER));
        fake.getKeys.length = 0;
        const readBack = await domain.runPromise(ws.read(path));
        const stored = state.storage.sql
          .exec<{ content: string; size: number }>("SELECT content, size FROM tock_workspace_files WHERE path = ?", path)
          .one();
        return { ...writeStats, readBack, storedContent: String(stored.content), storedSize: Number(stored.size), r2Gets: fake.getKeys.length };
      } finally {
        meter.restore();
      }
    });
    const inlineBillingRows = billedRowsForBytes(LARGE_BYTES);
    expect(result.written).toEqual({ path, size: LARGE_BYTES, updatedAt: 1_000 });
    expect(result.billedWriteRows).toBeLessThanOrEqual(2);
    expect(result.billedWriteRows).toBeLessThan(inlineBillingRows);
    expect(inlineBillingRows).toBe(32);
    expect(result.storedContent.startsWith(WORKSPACE_CAS_PREFIX)).toBe(true);
    expect(encoder.encode(result.storedContent).byteLength).toBeLessThan(400);
    expect(result.storedSize).toBe(LARGE_BYTES);
    expect(result.r2Puts).toBe(1);
    expect(result.r2Gets).toBe(1);
    expect(result.readBack).toBe(content);
    scoreboard.workspaceBilledWriteRows = result.billedWriteRows;
    scoreboard.workspaceBoundWriteBytes = result.boundWriteBytes;
  }, 20_000);
  it("Proof 4: logs the live beat-nanocode scoreboard and estimates Free-tier ceiling and Workers Paid cost", () => {
    const metrics = requireScoreboard();
    const turnsPerMonth = 30_000;
    const storageGb = (metrics.compactedAfterBytes / 200) * turnsPerMonth / 1024 ** 3;
    const estimate = estimateMonthlyCostUsd({
      turnsPerMonth,
      doAwakeMsPerTurn: metrics.doAwakeMs,
      billedRowsWrittenPerTurn: metrics.billedRowsWrittenPerTurn,
      billedRowsReadPerTurn: metrics.billedRowsReadPerTurn,
      doRequestsPerTurn: metrics.doRequestsPerTurn,
      storageGb,
    });
    console.log(
      `[cf-e2e-beat-nanocode] doAwakeMs=${metrics.doAwakeMs.toFixed(2)} ` +
        `turnWallMs=${metrics.turnWallMs.toFixed(2)} doRequestsPerTurn=${metrics.doRequestsPerTurn} ` +
        `billedRowsPerTurn=${metrics.billedRowsWrittenPerTurn} ` +
        `billedRowsReadPerTurn=${metrics.billedRowsReadPerTurn} ` +
        `compactedBeforeBytes=${metrics.compactedBeforeBytes} ` +
        `compactedAfterBytes=${metrics.compactedAfterBytes} ` +
        `compactedBlockBytes=${metrics.compactedBlockBytes} ` +
        `compactedRawBytes=${metrics.compactedRawBytes} ` +
        `compactionRatio=${(metrics.compactedBeforeBytes / metrics.compactedAfterBytes).toFixed(2)}x ` +
        `workspaceBilledWriteRows=${metrics.workspaceBilledWriteRows} ` +
        `workspaceBoundWriteBytes=${metrics.workspaceBoundWriteBytes} ` +
        `freeTierTurnsPerDay=${estimate.freeTierMaxTurnsPerDay} ` +
        `bottleneck=${estimate.bottleneck} ` +
        `paidMonthlyUsdAt30000=${estimate.monthlyUsd.toFixed(6)}`,
    );
    expect(metrics.doAwakeMs).toBeLessThan(metrics.turnWallMs / 2);
    // Single-row TurnPack: 1 compressed block row + task_write's 4 billed tock_tasks rows + 1 tock_threads fold row.
    expect(metrics.billedRowsWrittenPerTurn).toBeLessThanOrEqual(6);
    expect(metrics.billedRowsWrittenPerTurn).toBeLessThan(8);
    expect(metrics.compactedBeforeBytes / metrics.compactedAfterBytes).toBeGreaterThan(5);
    expect(metrics.workspaceBilledWriteRows).toBeLessThanOrEqual(2);
    expect(estimate.freeTierMaxTurnsPerDay).toBeGreaterThan(0);
    expect(estimate.bottleneck).not.toBe("none");
    expect(estimate.monthlyUsd).toBeGreaterThan(0);
  });
});
