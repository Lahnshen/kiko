import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import type { ServerEnv } from "../src/env.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import {
  buildBurstReceipt,
  CHECKPOINT_SCHEMA_VERSION,
  CheckpointCorruptError,
  CheckpointKeyError,
  CheckpointSizeLimitError,
  cleanupWorkflowCheckpoints,
  decodeWorkflowCheckpoint,
  encodeWorkflowCheckpoint,
  loadWorkflowCheckpoint,
  MAX_BURST_RECEIPT_BYTES,
  measureReceiptBytes,
  saveWorkflowCheckpoint,
  workflowCheckpointKey,
  type AgentBurstState,
  type AgentWorkflowParams,
  type BurstReceipt,
  type CheckpointBucket,
  type DoToolOpResult,
  type PendingDoToolOp,
  type WorkflowInterruptResolution,
} from "../src/workflows/checkpoint.js";
import {
  buildWorkflowToolIdempotencyKey,
  classifyNonRetryableFailure,
  createInitialBurstState,
  DEFAULT_BURST_LIMITS,
  runAgentWorkflowOrchestration,
  runPackedAgentBurst,
  TockAgentWorkflow,
  type AgentWorkflowOrchestratorRuntime,
  type BurstLlmResponse,
  type TockAgentWorkflowEnv,
  type WorkflowCommitPayload,
  type WorkflowDlqPayload,
} from "../src/workflows/TockAgentWorkflow.js";
import {
  layer as workflowBridgeLayer,
  makeLayer as makeWorkflowBridgeLayer,
  parseWorkflowModes,
  WorkflowBridge,
  type WorkflowBinding,
  type WorkflowInstanceHandle,
} from "../src/workflows/WorkflowBridge.js";

/** In-memory R2 bucket implementing `CheckpointBucket` with pagination support for tests. */
class MemoryCheckpointBucket implements CheckpointBucket {
  readonly store = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly pageSize: number;

  constructor(pageSize = 1000) {
    this.pageSize = pageSize;
  }

  async put(key: string, value: Uint8Array | ArrayBuffer): Promise<void> {
    const src = value instanceof Uint8Array ? value : new Uint8Array(value);
    const copy = new Uint8Array(new ArrayBuffer(src.byteLength));
    copy.set(src);
    this.store.set(key, copy);
  }

  async get(key: string) {
    const bytes = this.store.get(key);
    if (!bytes) return null;
    return {
      arrayBuffer: async (): Promise<ArrayBuffer> => bytes.buffer.slice(0),
    };
  }

  async list(options?: { readonly prefix?: string; readonly cursor?: string; readonly limit?: number }) {
    const prefix = options?.prefix ?? "";
    const keys = [...this.store.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = options?.cursor ? Number(options.cursor) : 0;
    const limit = Math.min(options?.limit ?? this.pageSize, this.pageSize);
    const slice = keys.slice(start, start + limit);
    const nextStart = start + slice.length;
    const truncated = nextStart < keys.length;
    return {
      objects: slice.map((key) => ({ key })),
      truncated,
      ...(truncated ? { cursor: String(nextStart) } : {}),
    };
  }

  async delete(keys: string | string[]): Promise<void> {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) {
      this.store.delete(key);
    }
  }
}

interface RecordedStep {
  readonly kind: "do" | "waitForEvent";
  readonly name: string;
  readonly config?: WorkflowStepConfig;
  readonly eventType?: string;
  readonly timeout?: unknown;
  readonly value: unknown;
}

/**
 * Deterministic Cloudflare Workflows `WorkflowStep` simulator supporting step memoization
 * and full top-down replay after `waitForEvent` hibernation.
 */
function createWorkflowStepHarness(options?: {
  readonly waitEvents?: Record<string, WorkflowInterruptResolution>;
}) {
  const stepCache = new Map<string, unknown>();
  const history: RecordedStep[] = [];
  const executionCounts = new Map<string, number>();

  const makeStep = (): WorkflowStep => {
    const step = {
      do: async <T>(
        name: string,
        configOrCb: WorkflowStepConfig | ((ctx: unknown) => Promise<T>),
        maybeCb?: (ctx: unknown) => Promise<T>,
      ): Promise<T> => {
        const config = typeof configOrCb === "function" ? undefined : configOrCb;
        const callback = typeof configOrCb === "function" ? configOrCb : maybeCb!;

        if (stepCache.has(`do:${name}`)) {
          return stepCache.get(`do:${name}`) as T;
        }

        executionCounts.set(name, (executionCounts.get(name) ?? 0) + 1);
        const value = await callback({
          step: { name, count: 1 },
          attempt: 1,
          config: config ?? {},
        });
        stepCache.set(`do:${name}`, value);
        history.push({
          kind: "do",
          name,
          ...(config !== undefined ? { config } : {}),
          value,
        });
        return value;
      },
      sleep: async () => undefined,
      sleepUntil: async () => undefined,
      waitForEvent: async <T>(
        name: string,
        opts: { type: string; timeout?: WorkflowStepConfig["timeout"] },
      ) => {
        if (stepCache.has(`event:${name}`)) {
          return stepCache.get(`event:${name}`) as {
            payload: Readonly<T>;
            timestamp: Date;
            type: string;
          };
        }
        const payload = options?.waitEvents?.[name];
        if (payload === undefined) {
          throw new Error(`missing_mock_wait_event:${name}`);
        }
        const ev = {
          payload: payload as Readonly<T>,
          timestamp: new Date(1_700_000_000_000),
          type: opts.type,
        };
        stepCache.set(`event:${name}`, ev);
        history.push({
          kind: "waitForEvent",
          name,
          eventType: opts.type,
          timeout: opts.timeout,
          value: ev,
        });
        return ev;
      },
    };
    return step as unknown as WorkflowStep;
  };

  return { makeStep, history, executionCounts, stepCache };
}

function makeWorkflowEvent(params: AgentWorkflowParams): Readonly<WorkflowEvent<AgentWorkflowParams>> {
  return {
    payload: params,
    timestamp: new Date(1_700_000_000_000),
    instanceId: params.runId,
    workflowName: "tock-agent-workflow",
  };
}

describe("Cloudflare Workflows packed multi-turn agent runner", () => {
  it("packs 14 consecutive turns into 2 burst steps instead of 14 steps and keeps receipts <= 512 B", async () => {
    const bucket = new MemoryCheckpointBucket();
    const commits: WorkflowCommitPayload[] = [];
    const dlqs: WorkflowDlqPayload[] = [];
    let llmCalls = 0;

    const params: AgentWorkflowParams = {
      runId: "run-packed-14",
      ownerHash: "owner-abc123",
      kind: "subagent",
      prompt: "Run a 14-turn multi-step research loop",
      maxBursts: 8,
    };

    const harness = createWorkflowStepHarness();
    const runtime: AgentWorkflowOrchestratorRuntime = {
      bucket,
      burstLimits: {
        maxTurnsPerStep: DEFAULT_BURST_LIMITS.maxTurnsPerStep, // 8 turns/step
        maxSubrequestsPerStep: DEFAULT_BURST_LIMITS.maxSubrequestsPerStep, // 40
        maxWallMsPerStep: DEFAULT_BURST_LIMITS.maxWallMsPerStep, // 240_000
      },
      burstDeps: {
        callLlm: async ({ turnIdx }): Promise<BurstLlmResponse> => {
          llmCalls += 1;
          if (turnIdx < 13) {
            return {
              assistantText: `step ${turnIdx}`,
              toolCalls: [{ id: `tc-${turnIdx}`, name: "web_search", args: { q: `topic-${turnIdx}` } }],
              subrequestsUsed: 1,
            };
          }
          return {
            assistantText: "Final synthesized answer after 14 turns",
            done: true,
            subrequestsUsed: 1,
          };
        },
        classifyTool: () => "stateless",
        execStatelessTool: async (call) => ({
          ok: true,
          output: { snippet: `result for ${call.id}` },
          subrequestsUsed: 1,
        }),
        execWorkflowToolBatch: async () => [],
      },
      onCommit: async (payload) => {
        commits.push(payload);
      },
      onDlq: async (payload) => {
        dlqs.push(payload);
      },
    };

    const outcome = await runAgentWorkflowOrchestration(
      makeWorkflowEvent(params),
      harness.makeStep(),
      runtime,
    );

    expect(outcome.status).toBe("completed");
    expect(outcome.committed).toBe(true);
    expect(outcome.totalBursts).toBe(2);
    expect(outcome.totalTurns).toBe(14);
    expect(llmCalls).toBe(14);
    expect(dlqs).toHaveLength(0);

    const stepNames = harness.history.map((h) => h.name);
    expect(stepNames).toEqual(["burst-0", "burst-1", "commit"]);

    const burst0 = harness.history[0]!.value as BurstReceipt;
    const burst1 = harness.history[1]!.value as BurstReceipt;
    expect(burst0.turnsInBurst).toBe(8);
    expect(burst0.yieldReason).toBe("turns");
    expect(burst0.status).toBe("running");
    expect(burst1.turnsInBurst).toBe(6);
    expect(burst1.yieldReason).toBe("completed");
    expect(burst1.status).toBe("completed");

    expect(measureReceiptBytes(burst0)).toBeLessThanOrEqual(MAX_BURST_RECEIPT_BYTES);
    expect(measureReceiptBytes(burst1)).toBeLessThanOrEqual(MAX_BURST_RECEIPT_BYTES);

    expect(commits).toHaveLength(1);
    expect(commits[0]!.finalOutput).toBe("Final synthesized answer after 14 turns");
    expect(commits[0]!.totalTurns).toBe(14);
    expect(commits[0]!.totalBursts).toBe(2);

    // Checkpoints are cleaned up atomically inside commit.
    expect(outcome.cleanedCheckpoints).toBe(2);
    expect(bucket.store.size).toBe(0);
  });

  it("yields cleanly on subrequest cap and resumes in the next burst without losing work", async () => {
    const bucket = new MemoryCheckpointBucket();
    const commits: WorkflowCommitPayload[] = [];
    const seenTurns: number[] = [];

    const params: AgentWorkflowParams = {
      runId: "run-subreq-cap",
      ownerHash: "owner-subreq",
      kind: "routine",
      prompt: "Fetch several external endpoints within strict subrequest budget",
    };

    const harness = createWorkflowStepHarness();
    const outcome = await runAgentWorkflowOrchestration(
      makeWorkflowEvent(params),
      harness.makeStep(),
      {
        bucket,
        burstLimits: {
          maxTurnsPerStep: 10,
          // Each turn with 2 stateless tools uses 1 (LLM) + 2 (tools) = 3 subrequests.
          // Cap of 5 forces burst-0 to yield after 2 turns (6 >= 5) before starting turn 2.
          maxSubrequestsPerStep: 5,
          maxWallMsPerStep: 240_000,
        },
        burstDeps: {
          callLlm: async ({ turnIdx }) => {
            seenTurns.push(turnIdx);
            if (turnIdx < 3) {
              return {
                assistantText: `fetching batch ${turnIdx}`,
                toolCalls: [
                  { id: `t${turnIdx}-a`, name: "http_get", args: { idx: 0 } },
                  { id: `t${turnIdx}-b`, name: "http_get", args: { idx: 1 } },
                ],
              };
            }
            return {
              assistantText: "all endpoints fetched",
              done: true,
            };
          },
          classifyTool: () => "stateless",
          execStatelessTool: async (call) => ({
            ok: true,
            output: `ok:${call.id}`,
            subrequestsUsed: 1,
          }),
          execWorkflowToolBatch: async () => [],
        },
        onCommit: async (payload) => {
          commits.push(payload);
        },
        onDlq: async () => undefined,
      },
    );

    expect(outcome.status).toBe("completed");
    expect(seenTurns).toEqual([0, 1, 2, 3]);
    expect(harness.history.map((h) => h.name)).toEqual(["burst-0", "burst-1", "commit"]);

    const b0 = harness.history[0]!.value as BurstReceipt;
    const b1 = harness.history[1]!.value as BurstReceipt;
    expect(b0.yieldReason).toBe("subrequests");
    expect(b0.turnsInBurst).toBe(2);
    expect(b1.yieldReason).toBe("completed");
    expect(b1.turnsInBurst).toBe(2);
    expect(commits[0]!.finalOutput).toBe("all endpoints fetched");
  });

  it("defers pending DO tool batch when subrequest cap hits before flush and flushes on next burst with identical idempotency keys", async () => {
    const flushedBatches: Array<{
      readonly runId: string;
      readonly burstSeq: number;
      readonly turnIdx: number;
      readonly ops: readonly PendingDoToolOp[];
    }> = [];

    const initial = createInitialBurstState({
      runId: "run-defer-do",
      ownerHash: "owner-1",
      kind: "script",
      prompt: "Execute stateless then stateful DO write",
    });

    // maxSubrequestsPerStep = 2: LLM uses 1, stateless tool uses 1 => 2/2 used before DO flush!
    const burst0 = await runPackedAgentBurst(
      initial,
      {
        callLlm: async () => ({
          assistantText: "running mixed tools",
          toolCalls: [
            { id: "s-1", name: "fetch_url", args: { url: "https://example.com" } },
            { id: "d-1", name: "memory_save", args: { note: "saved" } },
            { id: "d-2", name: "file_write", args: { path: "out.txt" } },
          ],
        }),
        classifyTool: (name) => (name === "fetch_url" ? "stateless" : "do_stateful"),
        execStatelessTool: async () => ({ ok: true, output: "fetched", subrequestsUsed: 1 }),
        execWorkflowToolBatch: async (runId, burstSeq, turnIdx, ops) => {
          flushedBatches.push({ runId, burstSeq, turnIdx, ops });
          return ops.map((op) => ({
            opId: op.opId,
            idempotencyKey: op.idempotencyKey,
            ok: true,
            output: { applied: op.toolName },
          }));
        },
      },
      { maxTurnsPerStep: 8, maxSubrequestsPerStep: 2 },
    );

    expect(burst0.yieldReason).toBe("subrequests");
    expect(burst0.state.status).toBe("running");
    expect(flushedBatches).toHaveLength(0);
    expect(burst0.state.pendingDoOps).toHaveLength(2);
    expect(burst0.state.pendingDoOps[0]!.idempotencyKey).toBe("run-defer-do:b0:t0:op0:memory_save");
    expect(burst0.state.pendingDoOps[1]!.idempotencyKey).toBe("run-defer-do:b0:t0:op1:file_write");

    const burst1 = await runPackedAgentBurst(
      { ...burst0.state, burstSeq: 1 },
      {
        callLlm: async () => ({
          assistantText: "done after deferred DO flush",
          done: true,
        }),
        execWorkflowToolBatch: async (runId, burstSeq, turnIdx, ops) => {
          flushedBatches.push({ runId, burstSeq, turnIdx, ops });
          return ops.map((op) => ({
            opId: op.opId,
            idempotencyKey: op.idempotencyKey,
            ok: true,
            output: { applied: op.toolName },
          }));
        },
      },
      { maxTurnsPerStep: 8, maxSubrequestsPerStep: 10 },
    );

    expect(burst1.yieldReason).toBe("completed");
    expect(burst1.state.status).toBe("completed");
    expect(burst1.state.pendingDoOps).toHaveLength(0);
    expect(flushedBatches).toHaveLength(1);
    expect(flushedBatches[0]!.ops.map((o) => o.idempotencyKey)).toEqual([
      "run-defer-do:b0:t0:op0:memory_save",
      "run-defer-do:b0:t0:op1:file_write",
    ]);
  });

  it("batches multiple stateful DO tool calls into a single execWorkflowToolBatch call with deterministic idempotency keys", async () => {
    const batchCalls: Array<{
      readonly runId: string;
      readonly burstSeq: number;
      readonly turnIdx: number;
      readonly ops: readonly PendingDoToolOp[];
    }> = [];

    const initial = createInitialBurstState({
      runId: "run-batch-do",
      ownerHash: "owner-do",
      kind: "package_loop",
      prompt: "Batch 4 stateful DO writes in one turn",
    });

    const result = await runPackedAgentBurst(
      initial,
      {
        callLlm: async ({ turnIdx }) => {
          if (turnIdx === 0) {
            return {
              assistantText: "Updating 4 stateful resources",
              toolCalls: [
                { id: "op-a", name: "memory_save", args: { k: 1 } },
                { id: "op-b", name: "artifact_patch", args: { k: 2 } },
                { id: "op-c", name: "task_create", args: { k: 3 } },
                { id: "op-d", name: "notify_owner", args: { k: 4 } },
              ],
            };
          }
          return {
            assistantText: "All 4 DO writes committed",
            done: true,
          };
        },
        classifyTool: () => "do_stateful",
        execWorkflowToolBatch: async (runId, burstSeq, turnIdx, ops): Promise<DoToolOpResult[]> => {
          batchCalls.push({ runId, burstSeq, turnIdx, ops });
          return ops.map((op) => ({
            opId: op.opId,
            idempotencyKey: op.idempotencyKey,
            ok: true,
            output: { saved: op.toolName },
          }));
        },
      },
      { maxTurnsPerStep: 8, maxSubrequestsPerStep: 40 },
    );

    expect(result.state.status).toBe("completed");
    expect(result.turnsInBurst).toBe(2);
    // Turn 0: 1 LLM + 1 batched DO RPC = 2; Turn 1: 1 LLM = 1 => 3 total subrequests (not 6!).
    expect(result.subrequestsInBurst).toBe(3);
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]!.runId).toBe("run-batch-do");
    expect(batchCalls[0]!.burstSeq).toBe(0);
    expect(batchCalls[0]!.turnIdx).toBe(0);
    expect(batchCalls[0]!.ops).toHaveLength(4);
    expect(batchCalls[0]!.ops.map((op) => op.idempotencyKey)).toEqual([
      buildWorkflowToolIdempotencyKey("run-batch-do", 0, 0, 0, "memory_save"),
      buildWorkflowToolIdempotencyKey("run-batch-do", 0, 0, 1, "artifact_patch"),
      buildWorkflowToolIdempotencyKey("run-batch-do", 0, 0, 2, "task_create"),
      buildWorkflowToolIdempotencyKey("run-batch-do", 0, 0, 3, "notify_owner"),
    ]);

    const toolMessages = result.state.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(4);
    expect(toolMessages.map((m) => m.toolCallId)).toEqual(["op-a", "op-b", "op-c", "op-d"]);
  });

  it("yields cleanly on wall-clock guard (maxWallMsPerStep)", async () => {
    let clockMs = 1_000_000;
    const initial = createInitialBurstState(
      {
        runId: "run-wall-guard",
        ownerHash: "owner-wall",
        kind: "subagent",
        prompt: "Long running burst",
      },
      clockMs,
    );

    const result = await runPackedAgentBurst(
      initial,
      {
        now: () => clockMs,
        callLlm: async ({ turnIdx }) => {
          clockMs += 130_000; // Each turn takes 130s; 2 turns = 260s > 240s limit
          return {
            assistantText: `turn ${turnIdx}`,
            toolCalls: [{ id: `c-${turnIdx}`, name: "calc", args: {} }],
          };
        },
        classifyTool: () => "stateless",
        execStatelessTool: async () => ({ ok: true, output: "ok", subrequestsUsed: 0 }),
        execWorkflowToolBatch: async () => [],
      },
      { maxTurnsPerStep: 8, maxSubrequestsPerStep: 40, maxWallMsPerStep: 240_000 },
    );

    expect(result.state.status).toBe("running");
    expect(result.yieldReason).toBe("wall_ms");
    expect(result.turnsInBurst).toBe(2);
  });

  it("pauses on waiting_human via step.waitForEvent('human-k', { type: 'interrupt_resolved' }) and resumes deterministically under replay", async () => {
    const bucket = new MemoryCheckpointBucket();
    const commits: WorkflowCommitPayload[] = [];
    const seenTrustedInBurst1: string[][] = [];

    const params: AgentWorkflowParams = {
      runId: "run-human-approval",
      ownerHash: "owner-human",
      kind: "script",
      prompt: "Send invoice after human approval",
    };

    const resolution: WorkflowInterruptResolution = {
      interruptId: "int-send-invoice",
      approved: true,
      trustTool: true,
      note: "Approved by owner",
    };

    // Simulate real Cloudflare Workflows hibernation & top-down replay:
    // Pass 1 runs burst-0 and hits waitForEvent("human-0") before event arrives (throws pause sentinel),
    // Pass 2 replays from the top with memoized burst-0 + delivered interrupt_resolved event, then runs burst-1 & commit.
    const stepCache = new Map<string, unknown>();
    const executedStepCallbacks: string[] = [];
    let waitEventDelivered = false;
    let recordedWaitOpts: { name: string; type: string; timeout: unknown } | null = null;

    const makeReplayStep = (): WorkflowStep =>
      ({
        do: async <T>(
          name: string,
          configOrCb: WorkflowStepConfig | ((ctx: unknown) => Promise<T>),
          maybeCb?: (ctx: unknown) => Promise<T>,
        ): Promise<T> => {
          const callback = typeof configOrCb === "function" ? configOrCb : maybeCb!;
          if (stepCache.has(`do:${name}`)) {
            return stepCache.get(`do:${name}`) as T;
          }
          executedStepCallbacks.push(name);
          const value = await callback({ step: { name, count: 1 }, attempt: 1, config: {} });
          stepCache.set(`do:${name}`, value);
          return value;
        },
        sleep: async () => undefined,
        sleepUntil: async () => undefined,
        waitForEvent: async <T>(
          name: string,
          opts: { type: string; timeout?: WorkflowStepConfig["timeout"] },
        ) => {
          recordedWaitOpts = { name, type: opts.type, timeout: opts.timeout };
          if (!waitEventDelivered) {
            throw new Error("HIBERNATE_WAIT_FOR_EVENT");
          }
          return {
            payload: resolution as Readonly<T>,
            timestamp: new Date(1_700_000_010_000),
            type: opts.type,
          };
        },
      }) as unknown as WorkflowStep;

    const runtime: AgentWorkflowOrchestratorRuntime = {
      bucket,
      burstDeps: {
        callLlm: async ({ state, burstSeq }) => {
          if (burstSeq === 0) {
            return {
              assistantText: "Need approval to send invoice",
              interrupt: {
                kind: "approval",
                id: "int-send-invoice",
                title: "Approve sending invoice?",
                toolKey: "mcp:stripe/send_invoice",
              },
            };
          }
          seenTrustedInBurst1.push([...state.trustedTools]);
          return {
            assistantText: "Invoice sent after human approval",
            done: true,
          };
        },
        execWorkflowToolBatch: async () => [],
      },
      onCommit: async (payload) => {
        commits.push(payload);
      },
      onDlq: async () => undefined,
    };

    // Pass 1: executes burst-0 and hibernates at waitForEvent("human-0")
    await expect(
      runAgentWorkflowOrchestration(makeWorkflowEvent(params), makeReplayStep(), runtime),
    ).rejects.toThrow("HIBERNATE_WAIT_FOR_EVENT");

    expect(executedStepCallbacks).toEqual(["burst-0"]);
    expect(recordedWaitOpts).toEqual({
      name: "human-0",
      type: "interrupt_resolved",
      timeout: "24 hours",
    });

    // Checkpoint b0.bin is persisted in R2 while hibernating at 0 DO GB-s.
    const pausedState = await loadWorkflowCheckpoint(bucket, params.ownerHash, params.runId, 0);
    expect(pausedState?.status).toBe("waiting_human");
    expect(pausedState?.pendingInterrupt?.id).toBe("int-send-invoice");

    // Pass 2: event arrives; Workflow replays from top (burst-0 memoized, NOT re-executed!)
    waitEventDelivered = true;
    const outcome = await runAgentWorkflowOrchestration(
      makeWorkflowEvent(params),
      makeReplayStep(),
      runtime,
    );

    expect(executedStepCallbacks).toEqual(["burst-0", "burst-1", "commit"]);
    expect(seenTrustedInBurst1).toEqual([["mcp:stripe/send_invoice"]]);
    expect(outcome.status).toBe("completed");
    expect(outcome.totalBursts).toBe(2);
    expect(commits[0]!.finalOutput).toBe("Invoice sent after human approval");
    expect(bucket.store.size).toBe(0);
  });

  it("handles gzipped checkpoint round-trip, compression, size caps, corruption, key safety, and paginated cleanup", async () => {
    const bucket = new MemoryCheckpointBucket(2); // force pagination with pageSize = 2
    const repeatedText = "Cloudflare Workflows packed burst transcript entry. ".repeat(200);

    const makeState = (burstSeq: number): AgentBurstState => ({
      version: CHECKPOINT_SCHEMA_VERSION,
      runId: "run_cp_01",
      ownerHash: "owner_hash_99",
      kind: "subagent",
      burstSeq,
      turnIdx: burstSeq * 8,
      status: "running",
      messages: [
        { role: "user", content: "Analyze dataset" },
        { role: "assistant", content: repeatedText },
      ],
      pendingDoOps: [
        {
          opId: "op-1",
          idempotencyKey: `run_cp_01:b${burstSeq}:t0:op0:memory_save`,
          toolName: "memory_save",
          args: { burstSeq },
        },
      ],
      pendingInterrupt: null,
      trustedTools: ["rpc:notes.write"],
      finalOutput: null,
      error: null,
      totalSubrequests: burstSeq * 10,
      updatedAt: 1_700_000_000_000 + burstSeq,
    });

    const s0 = makeState(0);
    const saved0 = await saveWorkflowCheckpoint(bucket, s0);
    expect(saved0.key).toBe("wf/owner_hash_99/run_cp_01/b0.bin");
    expect(saved0.key).toBe(workflowCheckpointKey("owner_hash_99", "run_cp_01", 0));
    // Gzip should compress repetitive JSON dramatically.
    expect(saved0.compressedBytes).toBeLessThan(saved0.uncompressedBytes / 5);

    const loaded0 = await loadWorkflowCheckpoint(bucket, "owner_hash_99", "run_cp_01", 0);
    expect(loaded0).toEqual(s0);

    // Save 3 more checkpoints plus an unrelated run's checkpoint.
    await saveWorkflowCheckpoint(bucket, makeState(1));
    await saveWorkflowCheckpoint(bucket, makeState(2));
    await saveWorkflowCheckpoint(bucket, makeState(3));
    await saveWorkflowCheckpoint(bucket, { ...makeState(0), runId: "other_run" });

    // Cleanup keeping burst 3 leaves b3.bin and other_run untouched.
    const partial = await cleanupWorkflowCheckpoints(bucket, "owner_hash_99", "run_cp_01", {
      keepBurstSeq: 3,
    });
    expect(partial.deletedCount).toBe(3);
    expect(bucket.store.has("wf/owner_hash_99/run_cp_01/b3.bin")).toBe(true);
    expect(bucket.store.has("wf/owner_hash_99/other_run/b0.bin")).toBe(true);

    // Full cleanup deletes remaining checkpoint for run_cp_01 only.
    const full = await cleanupWorkflowCheckpoints(bucket, "owner_hash_99", "run_cp_01");
    expect(full.deletedCount).toBe(1);
    expect(bucket.store.has("wf/owner_hash_99/run_cp_01/b3.bin")).toBe(false);
    expect(bucket.store.has("wf/owner_hash_99/other_run/b0.bin")).toBe(true);

    // Strict size cap enforcement on encode and decode.
    await expect(
      encodeWorkflowCheckpoint(s0, { maxUncompressedBytes: 64 }),
    ).rejects.toBeInstanceOf(CheckpointSizeLimitError);

    const encoded = await encodeWorkflowCheckpoint(s0);
    await expect(
      decodeWorkflowCheckpoint(encoded.bytes, { maxUncompressedBytes: 128 }),
    ).rejects.toBeInstanceOf(CheckpointSizeLimitError);

    await expect(
      decodeWorkflowCheckpoint(new Uint8Array([0, 1, 2, 3, 4]), undefined, "wf/a/b/b0.bin"),
    ).rejects.toBeInstanceOf(CheckpointCorruptError);

    expect(() => workflowCheckpointKey("../evil", "run-1", 0)).toThrow(CheckpointKeyError);
    expect(() => workflowCheckpointKey("owner", "run/nested", 0)).toThrow(CheckpointKeyError);
    expect(() => workflowCheckpointKey("owner", "run-1", -1)).toThrow(CheckpointKeyError);

    // Receipt clamping stays strictly <= 512 B even with oversized fields.
    const receipt = buildBurstReceipt({
      runId: "r".repeat(200),
      burstSeq: 99,
      turnIdx: 700,
      turnsInBurst: 8,
      subrequestsInBurst: 40,
      status: "failed",
      yieldReason: "failed",
      checkpointKey: `wf/${"o".repeat(120)}/${"r".repeat(120)}/b99.bin`,
      checkpointBytes: 42_000,
      interruptId: "i".repeat(120),
      errorCode: "e".repeat(120),
    });
    expect(measureReceiptBytes(receipt)).toBeLessThanOrEqual(MAX_BURST_RECEIPT_BYTES);
  });

  it("routes fatal auth/cancel/quota failures to step.do('dlq') and throws NonRetryableError, while keeping transient errors retryable", async () => {
    expect(classifyNonRetryableFailure(Object.assign(new Error("Unauthorized"), { status: 401 }))).toBe(
      "auth",
    );
    expect(classifyNonRetryableFailure(new Error("run_cancelled by owner"))).toBe("cancel");
    expect(classifyNonRetryableFailure(new Error("insufficient_quota on provider"))).toBe("quota");
    expect(classifyNonRetryableFailure(new Error("503 Service Unavailable"))).toBeNull();
    expect(classifyNonRetryableFailure(new Error("429 Too Many Requests"))).toBeNull();

    const bucket = new MemoryCheckpointBucket();
    const dlqs: WorkflowDlqPayload[] = [];
    const harness = createWorkflowStepHarness();

    const params: AgentWorkflowParams = {
      runId: "run-auth-fail",
      ownerHash: "owner-fail",
      kind: "subagent",
      prompt: "Attempt call with revoked API key",
    };

    let caught: unknown = null;
    try {
      await runAgentWorkflowOrchestration(makeWorkflowEvent(params), harness.makeStep(), {
        bucket,
        burstDeps: {
          callLlm: async () => {
            throw Object.assign(new Error("invalid_api_key"), { status: 401 });
          },
          execWorkflowToolBatch: async () => [],
        },
        onCommit: async () => undefined,
        onDlq: async (payload) => {
          dlqs.push(payload);
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(NonRetryableError);
    expect(dlqs).toHaveLength(1);
    expect(dlqs[0]!.reason).toBe("auth");
    expect(dlqs[0]!.runId).toBe("run-auth-fail");
    expect(harness.history.map((h) => h.name)).toContain("dlq");
  });

  it("supports TockAgentWorkflow subclassing Cloudflare WorkflowEntrypoint", async () => {
    const bucket = new MemoryCheckpointBucket();
    const commits: WorkflowCommitPayload[] = [];

    expect(Object.getPrototypeOf(TockAgentWorkflow)).toBe(WorkflowEntrypoint);

    class TestAgentWorkflow extends TockAgentWorkflow {
      protected override createRuntime(): AgentWorkflowOrchestratorRuntime {
        return {
          bucket,
          burstDeps: {
            callLlm: async () => ({
              assistantText: "entrypoint completed",
              done: true,
            }),
            execWorkflowToolBatch: async () => [],
          },
          onCommit: async (payload) => {
            commits.push(payload);
          },
          onDlq: async () => undefined,
        };
      }
    }

    const fakeEnv = {
      VAULT_MASTER_KEY: "test-key",
      TOCK_DO: {} as DurableObjectNamespace,
      WORKFLOW_CHECKPOINTS: bucket,
    } as TockAgentWorkflowEnv;

    const workflow = Object.assign(
      Object.create(TestAgentWorkflow.prototype) as TestAgentWorkflow,
      { env: fakeEnv },
    );
    expect(workflow).toBeInstanceOf(TockAgentWorkflow);
    expect(workflow).toBeInstanceOf(WorkflowEntrypoint);

    const harness = createWorkflowStepHarness();
    const outcome = await workflow.run(
      makeWorkflowEvent({
        runId: "run-entrypoint-1",
        ownerHash: "owner-ep",
        kind: "subagent",
        prompt: "Hello workflow entrypoint",
      }),
      harness.makeStep(),
    );

    expect(outcome.status).toBe("completed");
    expect(outcome.committed).toBe(true);
    expect(commits).toHaveLength(1);
    expect(commits[0]!.finalOutput).toBe("entrypoint completed");
  });

  it("handles cancelled human interrupts and maxBursts exhaustion via DLQ", async () => {
    const bucket = new MemoryCheckpointBucket();
    const commits: WorkflowCommitPayload[] = [];

    const cancelHarness = createWorkflowStepHarness({
      waitEvents: {
        "human-0": {
          interruptId: "int-cancel-1",
          cancelled: true,
          note: "Owner declined action",
        },
      },
    });

    const cancelledOutcome = await runAgentWorkflowOrchestration(
      makeWorkflowEvent({
        runId: "run-cancel-interrupt",
        ownerHash: "owner-cancel",
        kind: "script",
        prompt: "Request dangerous action",
      }),
      cancelHarness.makeStep(),
      {
        bucket,
        burstDeps: {
          callLlm: async () => ({
            assistantText: "Need confirmation",
            interrupt: {
              kind: "approval",
              id: "int-cancel-1",
              title: "Delete data?",
              toolKey: "rpc:data.delete",
            },
          }),
          execWorkflowToolBatch: async () => [],
        },
        onCommit: async (payload) => {
          commits.push(payload);
        },
        onDlq: async () => undefined,
      },
    );

    expect(cancelledOutcome.status).toBe("cancelled");
    expect(cancelledOutcome.committed).toBe(true);
    expect(commits[0]!.error).toBe("Owner declined action");
    expect(bucket.store.size).toBe(0);

    // Exhausting maxBursts without completion routes to DLQ and throws NonRetryableError.
    const dlqs: WorkflowDlqPayload[] = [];
    const exhaustHarness = createWorkflowStepHarness();
    let exhaustErr: unknown = null;
    try {
      await runAgentWorkflowOrchestration(
        makeWorkflowEvent({
          runId: "run-exhaust",
          ownerHash: "owner-exhaust",
          kind: "routine",
          prompt: "Never finishes",
          maxBursts: 2,
        }),
        exhaustHarness.makeStep(),
        {
          bucket,
          burstLimits: { maxTurnsPerStep: 1, maxTotalTurns: 100 },
          burstDeps: {
            callLlm: async ({ turnIdx }) => ({
              assistantText: `turn ${turnIdx}`,
              toolCalls: [{ id: `c-${turnIdx}`, name: "noop", args: {} }],
            }),
            classifyTool: () => "stateless",
            execStatelessTool: async () => ({ ok: true, output: "ok", subrequestsUsed: 0 }),
            execWorkflowToolBatch: async () => [],
          },
          onCommit: async () => undefined,
          onDlq: async (payload) => {
            dlqs.push(payload);
          },
        },
      );
    } catch (err) {
      exhaustErr = err;
    }

    expect(exhaustErr).toBeInstanceOf(NonRetryableError);
    expect(dlqs).toHaveLength(1);
    expect(dlqs[0]!.reason).toBe("quota");
    expect(dlqs[0]!.error).toContain("max_bursts_exceeded:2");
  });

  it("degrades gracefully in WorkflowBridge when AGENT_WORKFLOW is unbound", async () => {
    const unboundEnv = {
      TOCK_DO: {} as DurableObjectNamespace,
      VAULT_MASTER_KEY: "test-key",
    } satisfies ServerEnv;

    const program = Effect.gen(function* () {
      const bridge = yield* WorkflowBridge;
      const subagentEnabled = yield* bridge.isEnabled("subagent");
      const routineEnabled = yield* bridge.isEnabled("routine");
      const scriptEnabled = yield* bridge.isEnabled("script");
      const packageLoopEnabled = yield* bridge.isEnabled("package_loop");

      const started = yield* bridge.startRun({
        runId: "run-unbound",
        ownerHash: "owner-1",
        kind: "subagent",
        prompt: "Hello",
      });
      const resolved = yield* bridge.resolveInterrupt("run-unbound", { approved: true });
      const status = yield* bridge.getStatus("run-unbound");

      return {
        subagentEnabled,
        routineEnabled,
        scriptEnabled,
        packageLoopEnabled,
        started,
        resolved,
        status,
      };
    });

    const result = await Effect.runPromise(
      program.pipe(
        Effect.provide(
          workflowBridgeLayer.pipe(Layer.provide(Layer.succeed(DoEnv, DoEnv.of(unboundEnv)))),
        ),
      ),
    );

    expect(result.subagentEnabled).toBe(false);
    expect(result.routineEnabled).toBe(false);
    expect(result.scriptEnabled).toBe(false);
    expect(result.packageLoopEnabled).toBe(false);
    expect(result.started).toEqual({ ok: false, started: false, reason: "unbound" });
    expect(result.resolved).toEqual({ ok: false, delivered: false, reason: "unbound" });
    expect(result.status).toEqual({ available: false, runId: "run-unbound", reason: "unbound" });
  });

  it("routes startRun, resolveInterrupt, getStatus, and WORKFLOW_MODES gating when AGENT_WORKFLOW is bound", async () => {
    expect([...parseWorkflowModes("subagent,routine")].sort()).toEqual(["routine", "subagent"]);
    expect([...parseWorkflowModes("none")]).toEqual([]);
    expect([...parseWorkflowModes("")]).toEqual([]);
    expect([...parseWorkflowModes("all")].sort()).toEqual([
      "package_loop",
      "routine",
      "script",
      "subagent",
    ]);

    const sentEvents: Array<{ readonly id: string; readonly type: string; readonly payload: unknown }> = [];
    const createdRuns = new Map<string, AgentWorkflowParams>();

    const mockWorkflow: WorkflowBinding = {
      create: async (opts) => {
        const id = opts?.id ?? "generated-id";
        if (opts?.params) createdRuns.set(id, opts.params);
        const handle: WorkflowInstanceHandle = {
          id,
          status: async () => ({ status: "running" }),
          sendEvent: async (ev) => {
            sentEvents.push({ id, type: ev.type, payload: ev.payload });
          },
        };
        return handle;
      },
      get: async (id) => {
        if (!createdRuns.has(id)) {
          throw new Error(`instance ${id} not found`);
        }
        return {
          id,
          status: async () => ({ status: "waiting", output: { turnIdx: 3 } }),
          sendEvent: async (ev) => {
            sentEvents.push({ id, type: ev.type, payload: ev.payload });
          },
        };
      },
    };

    const program = Effect.gen(function* () {
      const bridge = yield* WorkflowBridge;
      const subEnabled = yield* bridge.isEnabled("subagent");
      const pkgEnabled = yield* bridge.isEnabled("package_loop");

      const disabledStart = yield* bridge.startRun({
        runId: "run-disabled",
        ownerHash: "owner-1",
        kind: "package_loop",
        prompt: "Should be gated off",
      });
      const okStart = yield* bridge.startRun({
        runId: "run-live-1",
        ownerHash: "owner-1",
        kind: "subagent",
        prompt: "Should start",
      });
      const resolved = yield* bridge.resolveInterrupt("run-live-1", {
        interruptId: "int-1",
        approved: true,
      });
      const status = yield* bridge.getStatus("run-live-1");
      const missingStatus = yield* bridge.getStatus("run-missing");

      return { subEnabled, pkgEnabled, disabledStart, okStart, resolved, status, missingStatus };
    });

    const result = await Effect.runPromise(
      program.pipe(
        Effect.provide(
          makeWorkflowBridgeLayer({
            AGENT_WORKFLOW: mockWorkflow,
            WORKFLOW_MODES: "subagent,routine",
          }),
        ),
      ),
    );

    expect(result.subEnabled).toBe(true);
    expect(result.pkgEnabled).toBe(false);
    expect(result.disabledStart).toEqual({ ok: false, started: false, reason: "disabled" });
    expect(result.okStart).toEqual({
      ok: true,
      started: true,
      runId: "run-live-1",
      instanceId: "run-live-1",
    });
    expect(result.resolved).toEqual({ ok: true, delivered: true, runId: "run-live-1" });
    expect(sentEvents).toEqual([
      {
        id: "run-live-1",
        type: "interrupt_resolved",
        payload: { interruptId: "int-1", approved: true },
      },
    ]);
    expect(result.status).toEqual({
      available: true,
      runId: "run-live-1",
      status: "waiting",
      output: { turnIdx: 3 },
    });
    expect(result.missingStatus.available).toBe(false);
    if (!result.missingStatus.available) {
      expect(result.missingStatus.reason).toBe("not_found");
    }
  });
});
