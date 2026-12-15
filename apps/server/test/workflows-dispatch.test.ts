import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { ScriptJournal } from "../src/runtime/script-journal.js";
import * as Scripts from "../src/runtime/Scripts.js";
import * as Subagents from "../src/runtime/Subagents.js";
import type { AgentWorkflowParams } from "../src/workflows/checkpoint.js";
import {
  WorkflowBridge,
  type WorkflowBinding,
  type WorkflowInstanceHandle,
} from "../src/workflows/WorkflowBridge.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { makeDomainRuntime, memoryScheduler, promised, testSeed } from "./support/domain.js";

const testEnv = env as unknown as Env;

const inDO = <T>(
  name: string,
  run: (state: DurableObjectState) => Promise<T> | T,
): Promise<T> =>
  runInDurableObject(
    testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)),
    (_instance, state) => Promise.resolve(run(state)),
  );

interface MockWorkflow {
  readonly binding: WorkflowBinding;
  readonly created: Array<{
    readonly id?: string;
    readonly params?: AgentWorkflowParams;
  }>;
  readonly getCalls: string[];
  readonly events: Array<{
    readonly id: string;
    readonly type: string;
    readonly payload: unknown;
  }>;
}

function makeMockWorkflow(options?: {
  readonly throwOnCreate?: boolean;
  readonly throwOnGet?: boolean;
}): MockWorkflow {
  const created: MockWorkflow["created"] = [];
  const getCalls: string[] = [];
  const events: MockWorkflow["events"] = [];
  const handles = new Map<string, WorkflowInstanceHandle>();

  const handleFor = (id: string): WorkflowInstanceHandle => {
    const existing = handles.get(id);
    if (existing) return existing;
    const handle: WorkflowInstanceHandle = {
      id,
      status: async () => ({ status: "running" }),
      sendEvent: async (event) => {
        events.push({ id, type: event.type, payload: event.payload });
      },
    };
    handles.set(id, handle);
    return handle;
  };

  const binding: WorkflowBinding = {
    create: async (opts) => {
      if (options?.throwOnCreate) throw new Error("workflow create failed");
      const id = opts?.id ?? "generated-id";
      created.push({
        ...(opts?.id !== undefined ? { id: opts.id } : {}),
        ...(opts?.params !== undefined ? { params: opts.params } : {}),
      });
      return handleFor(id);
    },
    get: async (id) => {
      getCalls.push(id);
      if (options?.throwOnGet) throw new Error(`instance ${id} not found`);
      return handleFor(id);
    },
  };

  return { binding, created, getCalls, events };
}

function envWith(overrides: Partial<Env>): Env {
  return { ...testEnv, ...overrides };
}

function makeSubagentsHarness(
  state: DurableObjectState,
  overrides: Partial<Env> = {},
) {
  const events: Array<[string, unknown]> = [];
  const domain = makeDomainRuntime(
    testSeed({
      ctx: state,
      env: envWith(overrides),
      events,
    }),
  );
  const subagents = domain.runSync(Subagents.Subagents);
  return { domain, subagents, events };
}

function makeScriptsHarness(state: DurableObjectState, overrides: Partial<Env> = {}) {
  const scheduler = memoryScheduler();
  const events: Array<[string, unknown]> = [];
  const wakes: Array<{ readonly sessionId: string; readonly text: string }> = [];
  const domain = makeDomainRuntime(
    testSeed({
      ctx: state,
      env: envWith(overrides),
      scheduler,
      events,
      sessions: {
        wake: async (wakeOpts) => {
          wakes.push({ sessionId: wakeOpts.sessionId, text: wakeOpts.text });
          return {
            session: wakeOpts.sessionId,
            accepted: true,
            operationId: `op-${wakes.length}`,
          };
        },
      },
    }),
  );
  const scripts = promised(domain, domain.runSync(Scripts.Scripts));
  const journal = promised(domain, domain.runSync(ScriptJournal));
  return { domain, scripts, journal, scheduler, events, wakes };
}

describe("WorkflowBridge dispatch for subagents and scripts", () => {
  it("dispatches a subagent workflow instance id = taskId with status tracking in tock_subagents", async () => {
    await inDO("workflows-dispatch-subagent-bound@test", async (state) => {
      const mock = makeMockWorkflow();
      const { domain, subagents, events } = makeSubagentsHarness(state, {
        AGENT_WORKFLOW: mock.binding as unknown as Env["AGENT_WORKFLOW"],
        WORKFLOW_MODES: "subagent",
      });

      const result = await domain.runPromise(
        subagents.dispatchWorkflowSubagent(
          {
            taskId: "task-wf-1",
            conversationId: "conv-child-1",
            parentThreadId: "parent-1",
            childThreadId: "child-thread-1",
            title: "Research hotels",
            prompt: "Compare hotels in Lisbon",
            model: "faux/faux-1",
          },
          {
            seed: {
              ownerHash: "owner_hash_99",
              systemPrompt: "Be concise",
              maxBursts: 4,
              trustedTools: ["web_search"],
              metadata: { source: "parent" },
            },
          },
        ),
      );

      expect(result).toMatchObject({
        ok: true,
        dispatched: true,
        mode: "workflow",
        taskId: "task-wf-1",
        runId: "task-wf-1",
        instanceId: "task-wf-1",
        record: {
          taskId: "task-wf-1",
          status: "running",
          prompt: "Compare hotels in Lisbon",
        },
      });
      expect(mock.created).toEqual([
        {
          id: "task-wf-1",
          params: expect.objectContaining({
            runId: "task-wf-1",
            taskId: "task-wf-1",
            kind: "subagent",
            ownerHash: "owner_hash_99",
            prompt: "Compare hotels in Lisbon",
            conversationId: "conv-child-1",
            threadId: "child-thread-1",
            parentThreadId: "parent-1",
            model: "faux/faux-1",
            systemPrompt: "Be concise",
            maxBursts: 4,
            trustedTools: ["web_search"],
            metadata: { source: "parent" },
          }),
        },
      ]);

      const row = await domain.runPromise(subagents.getByTaskId("task-wf-1"));
      expect(row).toMatchObject({
        taskId: "task-wf-1",
        status: "running",
        title: "Research hotels",
      });
      expect(
        events.some(
          ([event, payload]) =>
            event === "subagent.status" &&
            (payload as { taskId?: string; status?: string }).taskId === "task-wf-1" &&
            (payload as { status?: string }).status === "started",
        ),
      ).toBe(true);

      await domain.runPromise(
        subagents.release("task-wf-1", { status: "completed", summary: "Hotels compared" }),
      );
      expect((await domain.runPromise(subagents.getByTaskId("task-wf-1")))?.status).toBe(
        "completed",
      );
    });
  });

  it("supports a custom workflow launcher and a provided WorkflowBridge service", async () => {
    await inDO("workflows-dispatch-subagent-launcher@test", async (state) => {
      const mock = makeMockWorkflow();
      const { domain, subagents } = makeSubagentsHarness(state, {
        AGENT_WORKFLOW: mock.binding as unknown as Env["AGENT_WORKFLOW"],
        WORKFLOW_MODES: "subagent",
      });
      const seen: AgentWorkflowParams[] = [];

      const launcherResult = await domain.runPromise(
        subagents.dispatchWorkflowSubagent(
          {
            taskId: "task-launcher-1",
            conversationId: "conv-launcher",
            prompt: "Use custom launcher",
          },
          {
            launcher: (params) =>
              Effect.sync(() => {
                seen.push(params);
                return {
                  ok: true as const,
                  started: true as const,
                  runId: params.runId,
                  instanceId: `instance:${params.runId}`,
                };
              }),
            seed: { ownerHash: "owner-launch" },
          },
        ),
      );
      expect(launcherResult).toMatchObject({
        ok: true,
        mode: "workflow",
        taskId: "task-launcher-1",
        runId: "task-launcher-1",
        instanceId: "instance:task-launcher-1",
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        runId: "task-launcher-1",
        kind: "subagent",
        ownerHash: "owner-launch",
        prompt: "Use custom launcher",
      });

      const bridgeStarted: AgentWorkflowParams[] = [];
      const providedBridge = WorkflowBridge.of({
        isEnabled: (kind) => Effect.succeed(kind === "subagent"),
        startRun: (params) =>
          Effect.sync(() => {
            bridgeStarted.push(params);
            return {
              ok: true as const,
              started: true as const,
              runId: params.runId,
              instanceId: params.runId,
            };
          }),
        resolveInterrupt: (runId) =>
          Effect.succeed({ ok: true as const, delivered: true as const, runId }),
        getStatus: (runId) =>
          Effect.succeed({
            available: true as const,
            runId,
            status: "running" as const,
          }),
      });
      const serviceResult = await domain.runPromise(
        subagents
          .dispatchWorkflowSubagent(
            {
              taskId: "task-service-1",
              conversationId: "conv-service",
              prompt: "Use provided bridge service",
            },
            { seed: { ownerHash: "owner-service" } },
          )
          .pipe(Effect.provideService(WorkflowBridge, providedBridge)),
      );
      expect(serviceResult).toMatchObject({
        ok: true,
        mode: "workflow",
        taskId: "task-service-1",
      });
      expect(bridgeStarted).toHaveLength(1);
      expect(bridgeStarted[0]).toMatchObject({
        runId: "task-service-1",
        ownerHash: "owner-service",
      });
    });
  });

  it("falls back to in-DO execution when AGENT_WORKFLOW is unbound or the subagent mode is disabled", async () => {
    await inDO("workflows-dispatch-subagent-unbound@test", async (state) => {
      const unbound = makeSubagentsHarness(state, { WORKFLOW_MODES: "subagent" });
      const unboundResult = await unbound.domain.runPromise(
        unbound.subagents.dispatchWorkflowSubagent(
          {
            taskId: "task-in-do-1",
            conversationId: "conv-in-do",
            parentThreadId: "parent-in-do",
            childThreadId: "child-in-do",
            title: "In DO",
            prompt: "Run locally",
          },
          { seed: { ownerHash: "owner-in-do" } },
        ),
      );
      expect(unboundResult).toEqual({
        ok: false,
        dispatched: false,
        mode: "in_do",
        taskId: "task-in-do-1",
        reason: "unbound",
      });
      expect(await unbound.domain.runPromise(unbound.subagents.getByTaskId("task-in-do-1"))).toBeUndefined();

      // Existing in-DO acquire/release path remains fully usable as the fallback.
      const acquired = await unbound.domain.runPromise(
        unbound.subagents.acquire({
          taskId: "task-in-do-1",
          conversationId: "conv-in-do",
          parentThreadId: "parent-in-do",
          childThreadId: "child-in-do",
          title: "In DO",
          prompt: "Run locally",
        }),
      );
      expect(acquired.status).toBe("running");
      await unbound.domain.runPromise(
        unbound.subagents.release("task-in-do-1", { status: "completed", summary: "done in do" }),
      );
      expect((await unbound.domain.runPromise(unbound.subagents.getByTaskId("task-in-do-1")))?.status).toBe(
        "completed",
      );
    });

    await inDO("workflows-dispatch-subagent-disabled@test", async (state) => {
      const mock = makeMockWorkflow();
      const { domain, subagents } = makeSubagentsHarness(state, {
        AGENT_WORKFLOW: mock.binding as unknown as Env["AGENT_WORKFLOW"],
        WORKFLOW_MODES: "script",
      });
      const result = await domain.runPromise(
        subagents.dispatchWorkflowSubagent(
          {
            taskId: "task-disabled-1",
            conversationId: "conv-disabled",
            prompt: "Should not offload",
          },
          { seed: { ownerHash: "owner-disabled" } },
        ),
      );
      expect(result).toEqual({
        ok: false,
        dispatched: false,
        mode: "in_do",
        taskId: "task-disabled-1",
        reason: "disabled",
      });
      expect(mock.created).toHaveLength(0);
      expect(await domain.runPromise(subagents.getByTaskId("task-disabled-1"))).toBeUndefined();
    });
  });

  it("requires a workflow seed or launcher and falls back cleanly when launch fails", async () => {
    await inDO("workflows-dispatch-subagent-seed-error@test", async (state) => {
      const mock = makeMockWorkflow();
      const { domain, subagents } = makeSubagentsHarness(state, {
        AGENT_WORKFLOW: mock.binding as unknown as Env["AGENT_WORKFLOW"],
        WORKFLOW_MODES: "subagent",
      });

      const noSeed = await domain.runPromise(
        subagents.dispatchWorkflowSubagent({
          taskId: "task-no-seed",
          conversationId: "conv-no-seed",
          prompt: "No seed",
        }),
      );
      expect(noSeed).toEqual({
        ok: false,
        dispatched: false,
        mode: "in_do",
        taskId: "task-no-seed",
        reason: "not_provided",
      });
      expect(mock.created).toHaveLength(0);

      const missingPrompt = await domain.runPromise(
        subagents.dispatchWorkflowSubagent(
          { taskId: "task-no-prompt", conversationId: "conv-no-prompt" },
          { seed: { ownerHash: "owner-no-prompt" } },
        ),
      );
      expect(missingPrompt).toEqual({
        ok: false,
        dispatched: false,
        mode: "in_do",
        taskId: "task-no-prompt",
        reason: "missing_prompt",
      });

      const failing = makeMockWorkflow({ throwOnCreate: true });
      const failingHarness = makeSubagentsHarness(state, {
        AGENT_WORKFLOW: failing.binding as unknown as Env["AGENT_WORKFLOW"],
        WORKFLOW_MODES: "subagent",
      });
      const failed = await failingHarness.domain.runPromise(
        failingHarness.subagents.dispatchWorkflowSubagent(
          {
            taskId: "task-start-error",
            conversationId: "conv-start-error",
            prompt: "Fail launch",
          },
          { seed: { ownerHash: "owner-error" } },
        ),
      );
      expect(failed).toMatchObject({
        ok: false,
        dispatched: false,
        mode: "in_do",
        taskId: "task-start-error",
        reason: "error",
        error: expect.stringContaining("workflow create failed"),
        record: { taskId: "task-start-error", status: "failed" },
      });
      expect(
        (await failingHarness.domain.runPromise(
          failingHarness.subagents.getByTaskId("task-start-error"),
        ))?.status,
      ).toBe("failed");

      // A failed workflow launch can still be followed by the in-DO acquire path.
      const acquired = await failingHarness.domain.runPromise(
        failingHarness.subagents.acquire({
          taskId: "task-start-error",
          conversationId: "conv-start-error",
          prompt: "Run in DO instead",
        }),
      );
      expect(acquired.status).toBe("running");
      await failingHarness.domain.runPromise(
        failingHarness.subagents.release("task-start-error", { status: "completed" }),
      );
    });
  });

  it("sends interrupt_resolved to the bound workflow while preserving the DO alarm resume path", async () => {
    await inDO("workflows-dispatch-scripts-bound@test", async (state) => {
      const mock = makeMockWorkflow();
      const { scripts, scheduler } = makeScriptsHarness(state, {
        AGENT_WORKFLOW: mock.binding as unknown as Env["AGENT_WORKFLOW"],
        WORKFLOW_MODES: "script",
      });

      const approval = await scripts.startRun({
        channelId: "main",
        purpose: "Approve workflow dispatch",
        code: `
          const approved = await kiko.askApproval("Proceed with deploy?", { env: "prod" });
          return { approved };
        `,
      });
      expect(approval.run.status).toBe("waiting_approval");
      const approvalRunId = approval.run.id;

      const resolved = await scripts.resolveInterrupt({
        runId: approvalRunId,
        decision: "approve_all",
      });
      expect(resolved.status).toBe("running");
      expect(mock.getCalls).toEqual([approvalRunId]);
      expect(mock.events).toEqual([
        {
          id: approvalRunId,
          type: "interrupt_resolved",
          payload: { approved: true, trustTool: true },
        },
      ]);
      expect(
        [...scheduler.jobs.values()].some(
          (job) =>
            job.callback === "resumeScript" &&
            (job.payload as { runId?: string }).runId === approvalRunId,
        ),
      ).toBe(true);

      const input = await scripts.startRun({
        channelId: "main",
        purpose: "Submit workflow input",
        code: `
          const cfg = await kiko.askInput("Deploy target", {
            type: "object",
            properties: { env: { type: "string" }, retries: { type: "integer" } },
          });
          return cfg;
        `,
      });
      expect(input.run.status).toBe("waiting_input");
      await scripts.resolveInterrupt({
        runId: input.run.id,
        decision: "submit",
        values: { env: "staging", retries: 2 },
      });
      expect(mock.events.at(-1)).toEqual({
        id: input.run.id,
        type: "interrupt_resolved",
        payload: { input: { env: "staging", retries: 2 } },
      });

      const deniedInput = await scripts.startRun({
        channelId: "main",
        purpose: "Deny workflow input",
        code: `return await kiko.askInput("Confirm", { type: "object" });`,
      });
      await scripts.resolveInterrupt({
        runId: deniedInput.run.id,
        decision: "deny",
      });
      expect(mock.events.at(-1)).toEqual({
        id: deniedInput.run.id,
        type: "interrupt_resolved",
        payload: { cancelled: true },
      });
    });
  });

  it("falls back to the DO alarm resume path when AGENT_WORKFLOW is unbound or script mode is disabled", async () => {
    await inDO("workflows-dispatch-scripts-unbound@test", async (state) => {
      const { scripts, scheduler } = makeScriptsHarness(state, { WORKFLOW_MODES: "script" });
      const started = await scripts.startRun({
        channelId: "main",
        purpose: "Unbound script interrupt",
        code: `
          const ok = await kiko.askApproval("Continue offline?", {});
          return { ok };
        `,
      });
      expect(started.run.status).toBe("waiting_approval");

      const resolved = await scripts.resolveInterrupt({
        runId: started.run.id,
        decision: "approve",
      });
      expect(resolved.status).toBe("running");
      expect(
        [...scheduler.jobs.values()].some(
          (job) =>
            job.callback === "resumeScript" &&
            (job.payload as { runId?: string }).runId === started.run.id,
        ),
      ).toBe(true);

      const resumed = await scripts.resumeRun(started.run.id);
      expect(resumed?.run.status).toBe("completed");
      expect(JSON.parse(resumed!.run.resultJson!)).toEqual({ ok: true });
    });

    await inDO("workflows-dispatch-scripts-disabled@test", async (state) => {
      const mock = makeMockWorkflow();
      const { scripts, scheduler } = makeScriptsHarness(state, {
        AGENT_WORKFLOW: mock.binding as unknown as Env["AGENT_WORKFLOW"],
        WORKFLOW_MODES: "subagent",
      });
      const started = await scripts.startRun({
        channelId: "main",
        purpose: "Disabled script mode",
        code: `return await kiko.askApproval("Continue?", {});`,
      });
      const resolved = await scripts.resolveInterrupt({
        runId: started.run.id,
        decision: "approve",
      });
      expect(resolved.status).toBe("running");
      expect(mock.getCalls).toEqual([]);
      expect(mock.events).toEqual([]);
      expect(
        [...scheduler.jobs.values()].some(
          (job) =>
            job.callback === "resumeScript" &&
            (job.payload as { runId?: string }).runId === started.run.id,
        ),
      ).toBe(true);
    });
  });

  it("ignores workflow interrupt delivery failures and still schedules DO resume", async () => {
    await inDO("workflows-dispatch-scripts-missing-instance@test", async (state) => {
      const mock = makeMockWorkflow({ throwOnGet: true });
      const { scripts, scheduler } = makeScriptsHarness(state, {
        AGENT_WORKFLOW: mock.binding as unknown as Env["AGENT_WORKFLOW"],
        WORKFLOW_MODES: "script",
      });
      const started = await scripts.startRun({
        channelId: "main",
        purpose: "Workflow instance missing",
        code: `return await kiko.askApproval("Still resume?", {});`,
      });
      const resolved = await scripts.resolveInterrupt({
        runId: started.run.id,
        decision: "deny",
      });
      expect(resolved.status).toBe("running");
      expect(mock.getCalls).toEqual([started.run.id]);
      expect(mock.events).toEqual([]);
      expect(
        [...scheduler.jobs.values()].some(
          (job) =>
            job.callback === "resumeScript" &&
            (job.payload as { runId?: string }).runId === started.run.id,
        ),
      ).toBe(true);
    });
  });

  it("maps script interrupt decisions to workflow interrupt resolutions", () => {
    expect(
      Scripts.toWorkflowInterruptResolution(
        "approve",
        { kind: "approval", seq: 0, title: "Proceed?" },
      ),
    ).toEqual({ approved: true });
    expect(
      Scripts.toWorkflowInterruptResolution(
        "approve_all",
        { kind: "approval", seq: 1, title: "Proceed?" },
      ),
    ).toEqual({ approved: true, trustTool: true });
    expect(
      Scripts.toWorkflowInterruptResolution(
        "deny",
        { kind: "approval", seq: 2, title: "Proceed?" },
      ),
    ).toEqual({ approved: false });
    expect(
      Scripts.toWorkflowInterruptResolution(
        "submit",
        { kind: "input", seq: 3, prompt: "Target?" },
        { env: "staging", retries: 1 },
      ),
    ).toEqual({ input: { env: "staging", retries: 1 } });
    expect(
      Scripts.toWorkflowInterruptResolution(
        "deny",
        { kind: "input", seq: 4, prompt: "Target?" },
      ),
    ).toEqual({ cancelled: true });
  });
});
