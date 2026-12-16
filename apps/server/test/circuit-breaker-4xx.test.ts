import { env, runInDurableObject } from "cloudflare:test";
import type { WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";
import {
  ROUTINE_BACKOFF_BASE_MS,
  ROUTINE_MAX_BACKOFF_MS,
  ROUTINE_MAX_CONSECUTIVE_FAILURES,
  Routines,
} from "../src/automation/Routines.js";
import type { TockDO } from "../src/do/index.js";
import type { WorkerEnv } from "../src/worker-env.js";
import {
  classifyNonRetryableFailure,
  createInitialBurstState,
  DEFAULT_BURST_RETRY_CONFIG,
  isNonRetryableProviderStatus,
  MAX_CRASH_RECOVERIES,
  MAX_CONSECUTIVE_ZERO_OUTPUT_STEPS,
  runAgentWorkflowOrchestration,
  TockAgentWorkflow,
  type AgentWorkflowOrchestratorRuntime,
  type WorkflowDlqPayload,
} from "../src/workflows/TockAgentWorkflow.js";
import type { AgentWorkflowParams, CheckpointBucket } from "../src/workflows/checkpoint.js";
import { makeDomainRuntime, manualClock, memoryScheduler, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

class MemoryCheckpointBucket implements CheckpointBucket {
  readonly store = new Map<string, Uint8Array<ArrayBuffer>>();
  async put(key: string, value: Uint8Array | ArrayBuffer): Promise<void> {
    const src = value instanceof Uint8Array ? value : new Uint8Array(value);
    const copy = new Uint8Array(new ArrayBuffer(src.byteLength));
    copy.set(src);
    this.store.set(key, copy);
  }
  async get(key: string) {
    const bytes = this.store.get(key);
    if (!bytes) return null;
    return { arrayBuffer: async (): Promise<ArrayBuffer> => bytes.buffer.slice(0) };
  }
  async list(options?: { readonly prefix?: string; readonly cursor?: string; readonly limit?: number }) {
    const prefix = options?.prefix ?? "";
    const keys = [...this.store.keys()].filter((key) => key.startsWith(prefix)).sort();
    const start = options?.cursor ? Number(options.cursor) : 0;
    const limit = options?.limit ?? 1000;
    const slice = keys.slice(start, start + limit);
    const next = start + slice.length;
    const truncated = next < keys.length;
    return {
      objects: slice.map((key) => ({ key })),
      truncated,
      ...(truncated ? { cursor: String(next) } : {}),
    };
  }
  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.store.delete(key);
  }
}

function makeWorkflowEvent(params: AgentWorkflowParams) {
  return {
    payload: params,
    timestamp: new Date(1_700_000_000_000),
    instanceId: params.runId,
    workflowName: "tock-agent-workflow",
  } as const;
}

/** Simulates Cloudflare's step retry loop: retries thrown errors unless they are NonRetryableError. */
function makeRetryAwareStepHarness() {
  const cache = new Map<string, unknown>();
  const attempts = new Map<string, number>();
  const history: string[] = [];
  const step = {
    do: async (name: string, configOrCb: unknown, maybeCb?: unknown) => {
      if (cache.has(name)) return cache.get(name);
      const config = typeof configOrCb === "function" ? {} : (configOrCb as typeof DEFAULT_BURST_RETRY_CONFIG);
      const cb = (typeof configOrCb === "function" ? configOrCb : maybeCb) as (ctx: unknown) => Promise<unknown>;
      const limit = config?.retries?.limit ?? 0;
      let lastErr: unknown;
      for (let attempt = 1; attempt <= limit + 1; attempt += 1) {
        history.push(`${name}:${attempt}`);
        attempts.set(name, (attempts.get(name) ?? 0) + 1);
        try {
          const value = await cb({ step: { name, count: attempt }, attempt, config: config ?? {} });
          cache.set(name, value);
          return value;
        } catch (err) {
          lastErr = err;
          if (err instanceof NonRetryableError) throw err;
        }
      }
      throw lastErr;
    },
    sleep: async () => undefined,
    sleepUntil: async () => undefined,
    waitForEvent: async () => {
      throw new Error("unexpected waitForEvent");
    },
  } as unknown as WorkflowStep;
  return { step, attempts, history };
}

class ExposedTockAgentWorkflow extends TockAgentWorkflow {
  createRuntimeFor(params: AgentWorkflowParams): AgentWorkflowOrchestratorRuntime {
    return this.createRuntime(params);
  }
}

function workflowRuntimeFor(params: AgentWorkflowParams, fetchMock: typeof fetch): AgentWorkflowOrchestratorRuntime {
  const bucket = new MemoryCheckpointBucket();
  const stub = {
    execWorkflowToolBatch: async () => [],
    commitWorkflowRun: async () => undefined,
    recordWorkflowDlq: async () => undefined,
  };
  const fakeEnv = {
    TOCK_DO: { idFromName: (name: string) => name, get: () => stub },
    VAULT_MASTER_KEY: "test-master-key",
    WORKFLOW_CHECKPOINTS: bucket,
  };
  const workflow = Object.assign(Object.create(ExposedTockAgentWorkflow.prototype) as ExposedTockAgentWorkflow, {
    env: fakeEnv,
  });
  const runtime = workflow.createRuntimeFor(params);
  vi.stubGlobal("fetch", fetchMock);
  return runtime;
}

function sseResponse(text: string): Response {
  const body =
    text.length > 0
      ? `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`
      : "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function providerParams(runId: string): AgentWorkflowParams {
  return {
    runId,
    ownerHash: "owner-breaker",
    kind: "subagent",
    prompt: "probe",
    conversationId: "sess-breaker",
    metadata: {
      providerRequest: {
        url: "https://provider.example.test/v1/chat/completions",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"model":"demo","stream":true}',
      },
    },
  };
}

async function captureRejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
    return null;
  } catch (err) {
    return err;
  }
}

describe("NC-15 non-4xx retry guard and circuit breakers", () => {
  it("classifies provider 4xx statuses as non-retryable except 408 and 429", () => {
    expect(isNonRetryableProviderStatus(Object.assign(new Error("bad request"), { status: 400 }))).toBe(true);
    expect(isNonRetryableProviderStatus(Object.assign(new Error("unauthorized"), { status: 401 }))).toBe(true);
    expect(isNonRetryableProviderStatus(Object.assign(new Error("forbidden"), { statusCode: 403 }))).toBe(true);
    expect(isNonRetryableProviderStatus(Object.assign(new Error("not found"), { statusCode: 404 }))).toBe(true);
    expect(isNonRetryableProviderStatus(Object.assign(new Error("unprocessable"), { status: 422 }))).toBe(true);
    expect(isNonRetryableProviderStatus(new Error("HTTP 400: invalid payload"))).toBe(true);
    expect(isNonRetryableProviderStatus(new Error('{"error":{"type":"invalid_request_error"}}'))).toBe(true);
    expect(isNonRetryableProviderStatus(new Error("authentication_error: invalid key"))).toBe(true);
    expect(isNonRetryableProviderStatus({ response: { status: 404 } })).toBe(true);

    expect(isNonRetryableProviderStatus(Object.assign(new Error("timeout"), { status: 408 }))).toBe(false);
    expect(isNonRetryableProviderStatus(Object.assign(new Error("rate limit"), { status: 429 }))).toBe(false);
    expect(isNonRetryableProviderStatus(new Error("HTTP 408 Request Timeout"))).toBe(false);
    expect(isNonRetryableProviderStatus(new Error("429 Too Many Requests"))).toBe(false);
    expect(isNonRetryableProviderStatus(new Error("503 Service Unavailable"))).toBe(false);

    expect(classifyNonRetryableFailure(new Error("HTTP 400 invalid_request_error"))).toBe("invalid_params");
    expect(classifyNonRetryableFailure(new Error("authentication_error"))).toBe("auth");
    expect(classifyNonRetryableFailure(new Error("HTTP 429 Too Many Requests"))).toBeNull();
    expect(classifyNonRetryableFailure(new Error("HTTP 503 Service Unavailable"))).toBeNull();
  });

  it("fails immediately on HTTP 400/401/403 without retrying, while still retrying transient 429/503", async () => {
    const runWithStatus = async (status: number) => {
      const harness = makeRetryAwareStepHarness();
      const dlqs: WorkflowDlqPayload[] = [];
      const bucket = new MemoryCheckpointBucket();
      let llmCalls = 0;
      let commits = 0;
      const caught = await captureRejection(() =>
        runAgentWorkflowOrchestration(
          makeWorkflowEvent({
            runId: `run-${status}`,
            ownerHash: "owner-status",
            kind: "subagent",
            prompt: `provider ${status}`,
          }),
          harness.step,
          {
            bucket,
            burstDeps: {
              callLlm: async () => {
                llmCalls += 1;
                throw Object.assign(new Error(`provider rejected HTTP ${status}`), { status });
              },
              execWorkflowToolBatch: async () => [],
            },
            onCommit: async () => {
              commits += 1;
            },
            onDlq: async (payload) => {
              dlqs.push(payload);
            },
          },
        ),
      );
      return {
        caught,
        llmCalls,
        commits,
        dlqs,
        burstAttempts: harness.attempts.get("burst-0") ?? 0,
        history: harness.history,
      };
    };

    for (const [status, reason] of [
      [400, "invalid_params"],
      [401, "auth"],
      [403, "auth"],
    ] as const) {
      const result = await runWithStatus(status);
      expect(result.caught).toBeInstanceOf(NonRetryableError);
      expect(result.llmCalls).toBe(1);
      expect(result.burstAttempts).toBe(1);
      expect(result.commits).toBe(0);
      expect(result.dlqs).toHaveLength(1);
      expect(result.dlqs[0]).toMatchObject({
        runId: `run-${status}`,
        reason,
      });
      expect(result.dlqs[0]!.error).toContain(String(status));
      expect(result.history).toEqual(["burst-0:1", "dlq:1"]);
    }

    expect(DEFAULT_BURST_RETRY_CONFIG.retries?.limit).toBe(3);
    for (const status of [429, 503]) {
      const result = await runWithStatus(status);
      expect(result.caught).not.toBeInstanceOf(NonRetryableError);
      expect(result.llmCalls).toBe(4);
      expect(result.burstAttempts).toBe(4);
      expect(result.commits).toBe(0);
      expect(result.dlqs).toHaveLength(1);
      expect(result.dlqs[0]!.reason).toBe("unrecoverable");
      expect(result.history.filter((entry) => entry.startsWith("burst-0:"))).toEqual([
        "burst-0:1",
        "burst-0:2",
        "burst-0:3",
        "burst-0:4",
      ]);
    }
  });

  it("trips the zero-output circuit breaker after 5 consecutive empty LLM responses and resets on progress", async () => {
    const responses = [false, false, false, false, false, true, false, false, false, false, false];
    let index = 0;
    const fetchMock = vi.fn(async () => {
      const hasText = responses[index] === true;
      index += 1;
      return sseResponse(hasText ? "progress text" : "");
    });
    try {
      const params = providerParams("run-zero-output");
      const runtime = workflowRuntimeFor(params, fetchMock as unknown as typeof fetch);
      const state = createInitialBurstState(params, 1000);
      const call = () => runtime.burstDeps.callLlm({ state, turnIdx: 0, burstSeq: 0 });

      for (let i = 0; i < MAX_CONSECUTIVE_ZERO_OUTPUT_STEPS - 1; i += 1) {
        expect(await call()).toMatchObject({ assistantText: "", done: true });
      }
      const tripped = await captureRejection(call);
      expect(tripped).toBeInstanceOf(NonRetryableError);
      expect((tripped as Error).message).toContain("zero_output_loop");
      expect(classifyNonRetryableFailure(tripped)).not.toBeNull();

      // A non-empty model response resets the empty-response counter.
      const reset = await call();
      expect(reset.assistantText).toBe("progress text");
      for (let i = 0; i < MAX_CONSECUTIVE_ZERO_OUTPUT_STEPS - 1; i += 1) {
        expect((await call()).assistantText).toBe("");
      }
      const trippedAgain = await captureRejection(call);
      expect(trippedAgain).toBeInstanceOf(NonRetryableError);
      expect((trippedAgain as Error).message).toContain("zero_output_loop");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("bounds repeated provider crashes at MAX_CRASH_RECOVERIES while leaving 503 backpressure retryable", async () => {
    try {
      const crashParams = providerParams("run-crash-loop");
      const crashFetch = vi.fn(async () => new Response("server error", { status: 500 }));
      const crashRuntime = workflowRuntimeFor(crashParams, crashFetch as unknown as typeof fetch);
      const state = createInitialBurstState(crashParams, 1000);
      const crashCall = () => crashRuntime.burstDeps.callLlm({ state, turnIdx: 0, burstSeq: 0 });
      for (let i = 0; i < MAX_CRASH_RECOVERIES - 1; i += 1) {
        const err = await captureRejection(crashCall);
        expect(err).toBeInstanceOf(Error);
        expect(err).not.toBeInstanceOf(NonRetryableError);
      }
      const crashLoop = await captureRejection(crashCall);
      expect(crashLoop).toBeInstanceOf(NonRetryableError);
      expect((crashLoop as Error).message).toContain("crash_loop");

      const backpressureParams = providerParams("run-503-backpressure");
      const busyFetch = vi.fn(async () => new Response("busy", { status: 503 }));
      const backpressureRuntime = workflowRuntimeFor(backpressureParams, busyFetch as unknown as typeof fetch);
      const backpressureState = createInitialBurstState(backpressureParams, 1000);
      for (let i = 0; i < MAX_CRASH_RECOVERIES + 2; i += 1) {
        const err = await captureRejection(() =>
          backpressureRuntime.burstDeps.callLlm({ state: backpressureState, turnIdx: 0, burstSeq: 0 }),
        );
        expect(err).toBeInstanceOf(Error);
        expect(err).not.toBeInstanceOf(NonRetryableError);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("applies Routines exponential failure backoff, immediate auth backoff, and resets on success", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`routine-breaker-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const scheduler = memoryScheduler();
      const wakeCalls: unknown[] = [];
      const domain = makeDomainRuntime(
        testSeed({
          ctx: state,
          env: testEnv,
          scheduler,
          sessions: {
            wake: async (opts) => {
              wakeCalls.push(opts);
              return { sessionId: "s", operationId: "op" } as never;
            },
          },
        }),
      );
      const routines = domain.runSync(Routines);
      let now = Date.UTC(2030, 0, 1, 0, 0, 0);
      const clock = manualClock(() => now);
      const run = <A, E>(effect: Effect.Effect<A, E>) =>
        domain.runPromise(effect.pipe(Effect.provideService(Clock.Clock, clock)));
      const upsert = (id: string, name: string) =>
        run(
          routines.upsert(
            {
              id,
              name,
              schedule: "300",
              scheduleType: "interval",
              prompt: "check",
              checkScript: null,
              quietIfUnchanged: false,
              enabled: true,
            },
            "UTC",
            new Date(now),
          ),
        );
      const readRow = (id: string) =>
        state.storage.sql
          .exec<{ consecutive_failures: number; next_run_at: number | null }>(
            "SELECT consecutive_failures, next_run_at FROM tock_routines WHERE id = ?",
            id,
          )
          .toArray()[0]!;

      const routine = await upsert("fast", "Fast");
      const failOnce = async (error = "provider_timeout") => {
        const runId = await run(routines.startRun(routine.id));
        await run(routines.finishRun(runId, { status: "failed", error }));
      };

      for (let i = 1; i < ROUTINE_MAX_CONSECUTIVE_FAILURES; i += 1) await failOnce();
      expect(readRow(routine.id)).toMatchObject({ consecutive_failures: 4, next_run_at: null });

      await failOnce();
      const firstBackoff = readRow(routine.id);
      expect(firstBackoff.consecutive_failures).toBe(5);
      expect(firstBackoff.next_run_at).toBe(now + ROUTINE_BACKOFF_BASE_MS * 2 ** (5 - 1));
      const view = (await run(routines.listViews("UTC", new Date(now)))).find((v) => v.id === routine.id);
      expect(view?.nextRunAt).toBe(firstBackoff.next_run_at);
      expect(
        [...scheduler.jobs.values()].find((job) => job.callback === "runRoutine")?.time,
      ).toBe(firstBackoff.next_run_at);

      now += 10_000;
      await failOnce();
      const secondBackoff = readRow(routine.id);
      expect(secondBackoff.consecutive_failures).toBe(6);
      expect(secondBackoff.next_run_at).toBe(now + ROUTINE_BACKOFF_BASE_MS * 2 ** (6 - 1));

      // Automatic retries/gates are suppressed during backoff and do not wake the model.
      expect(await run(routines.execute(routine.id, true))).toMatchObject({
        ran: false,
        skippedUnchanged: false,
        wokeModel: false,
      });
      expect(wakeCalls).toHaveLength(0);

      for (let i = 7; i <= 15; i += 1) {
        now += 1_000;
        await failOnce();
      }
      const capped = readRow(routine.id);
      expect(capped.consecutive_failures).toBe(15);
      expect(capped.next_run_at).toBe(now + ROUTINE_MAX_BACKOFF_MS);

      const successRun = await run(routines.startRun(routine.id));
      await run(routines.finishRun(successRun, { status: "done", changed: true, wokeModel: true }));
      expect(readRow(routine.id)).toMatchObject({ consecutive_failures: 0, next_run_at: null });
      const intervalJobs = [...scheduler.jobs.values()].filter((job) => job.callback === "runRoutine");
      expect(intervalJobs).toHaveLength(1);
      expect(intervalJobs[0]!.time).toBe(300);

      const authRoutine = await upsert("auth", "Auth");
      const authRun = await run(routines.startRun(authRoutine.id));
      await run(routines.finishRun(authRun, { status: "failed", error: "HTTP 401 Unauthorized" }));
      expect(readRow(authRoutine.id)).toMatchObject({
        consecutive_failures: 1,
        next_run_at: now + ROUTINE_BACKOFF_BASE_MS,
      });
    });
  });
});
