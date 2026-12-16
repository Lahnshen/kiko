import { env, runInDurableObject } from "cloudflare:test";
import { AssistantEntry, UserEntry } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import * as Routines from "../src/automation/Routines.js";
import { createWorkflowInternal, type WorkflowInternalHost } from "../src/do/do-helpers.js";
import { DoState } from "../src/do/DoState.js";
import type { TockDO } from "../src/do/index.js";
import { makeDoRuntime, type DoRuntime } from "../src/do/runtime.js";
import { SessionOps } from "../src/do/SessionOps.js";
import type { McpClientCapability } from "../src/platform/DoMcpClient.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import type { AgentWorkflowParams } from "../src/workflows/checkpoint.js";
import type { WorkflowBinding, WorkflowInstanceHandle } from "../src/workflows/WorkflowBridge.js";
import { memoryScheduler } from "./support/domain.js";
import { fakeWatch, view } from "./support/hub-fakes.js";

const baseEnv = env as unknown as Env;
const testEnv = baseEnv;

function makeMockWorkflow(options?: { readonly throwOnCreate?: boolean }) {
  const created: Array<{
    readonly id?: string;
    readonly params?: AgentWorkflowParams;
  }> = [];
  const handle = (id: string): WorkflowInstanceHandle => ({
    id,
    status: async () => ({ status: "running" }),
    sendEvent: async () => undefined,
  });
  const binding: WorkflowBinding = {
    create: async (opts) => {
      if (options?.throwOnCreate) throw new Error("workflow create failed");
      const id = opts?.id ?? "generated-id";
      created.push({
        ...(opts?.id !== undefined ? { id: opts.id } : {}),
        ...(opts?.params !== undefined ? { params: opts.params } : {}),
      });
      return handle(id);
    },
    get: async (id) => handle(id),
  };
  return { binding, created };
}

function makeBackgroundHarness() {
  const calls = {
    submissions: [] as Array<{ readonly input: unknown; readonly opts: unknown }>,
    modelSets: [] as string[],
    watches: [] as Array<ReturnType<typeof fakeWatch>>,
  };
  const known = new Set<string>();
  const harness = {
    conversation: async (id: string) => {
      if (!known.has(id)) throw new Error(`Unknown pi session ${id}`);
      return { id, configure: async () => undefined };
    },
    session: (id: string) => ({
      setModel: async () => {
        calls.modelSets.push(id);
      },
      watch: async () => {
        const watch = fakeWatch(view([]));
        calls.watches.push(watch);
        return watch;
      },
      messages: async () => [],
    }),
    submit: async (input: unknown, opts: unknown) => {
      calls.submissions.push({ input, opts });
      return { operationId: "op-submit", status: "accepted" };
    },
    sessions: {
      create: async () => ({ id: "created-session" }),
    },
  };
  return {
    harness,
    calls,
    known,
    async stopWatches() {
      for (const watch of calls.watches) await watch.stop();
    },
  };
}

function makeBackgroundRuntime(
  state: DurableObjectState,
  overrides: Record<string, unknown>,
  harness: unknown,
): DoRuntime {
  return makeDoRuntime({
    ctx: state,
    env: { ...baseEnv, ...overrides } as Env,
    scheduler: memoryScheduler(),
    mcpClient: {
      load: () => Promise.reject(new Error("mcp client not stubbed")),
      loaded: () => undefined,
    } as unknown as McpClientCapability,
    harness: harness as never,
    lifecycle: { start: async () => undefined },
    owner: () => "owner-wf",
    state: {
      runningSessions: new Set(),
      queuedSessions: new Set(),
      wakingSessions: new Set(),
      backgroundSessions: new Set(),
      reconciledSessions: new Set(),
      lastOperationId: new Map(),
      sendLocks: new Map(),
      foldedInto: new Map(),
      syncedModels: new Map(),
      naming: new Set(),
      warn: () => Effect.void,
    },
  });
}

async function withBackgroundRuntime<T>(
  name: string,
  overrides: Record<string, unknown>,
  setup: (
    fakes: ReturnType<typeof makeBackgroundHarness>,
  ) => Promise<T> | T,
  fn: (
    runtime: DoRuntime,
    fakes: ReturnType<typeof makeBackgroundHarness>,
    state: DurableObjectState,
  ) => Promise<T>,
): Promise<T> {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${name}-${crypto.randomUUID()}@test`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => {
    const fakes = makeBackgroundHarness();
    if (setup) await setup(fakes);
    const runtime = makeBackgroundRuntime(state, overrides, fakes.harness);
    try {
      return await fn(runtime, fakes, state);
    } finally {
      await fakes.stopWatches();
      await runtime.dispose();
    }
  });
}

describe("background workflow wake hibernation", () => {
  it("dispatches routine, webhook, email, followup, and script wakes to AGENT_WORKFLOW with zero harness.submit calls", async () => {
    const mock = makeMockWorkflow();
    await withBackgroundRuntime(
      "bg-wf-dispatch",
      {
        AGENT_WORKFLOW: mock.binding,
        WORKFLOW_MODES: "routine,webhook,email,followup,script",
        BACKGROUND_MODEL: "opencode-go/bg-model",
      },
      (fakes) => {
        for (const id of ["42", "43", "44", "45", "46"]) fakes.known.add(id);
      },
      async (runtime) => {
        const wake = (
          opts: Parameters<SessionOps["Service"]["wake"]>[0],
        ) =>
          runtime.runPromise(
            SessionOps.use((ops) => ops.wake(opts)),
          );

        const routine = await wake({
          sessionId: "42",
          threadId: "chat_1",
          text: "Run daily routine",
          background: true,
          useBackgroundModel: true,
          entry: {
            kind: "kiko.routine",
            data: { routineId: "rt-1", name: "Daily", runId: "run-routine-1" },
          },
        });
        expect(routine).toMatchObject({
          operationId: "run-routine-1",
          session: "42",
          accepted: true,
          sessionId: "42",
        });
        expect(mock.created[0]).toMatchObject({
          id: "run-routine-1",
          params: {
            runId: "run-routine-1",
            ownerHash: "owner-wf",
            kind: "routine",
            prompt: "Run daily routine",
            conversationId: "42",
            threadId: "chat_1",
            model: "opencode-go/bg-model",
            metadata: {
              entryKind: "kiko.routine",
              routineId: "rt-1",
              name: "Daily",
              runId: "run-routine-1",
            },
          },
        });

        const webhook = await wake({
          sessionId: "43",
          text: "Handle webhook",
          background: true,
          useBackgroundModel: true,
          operationId: "op-webhook-1",
          entry: {
            kind: "kiko.webhook",
            data: {
              hookId: "hook-1",
              deliveryId: "delivery-1",
              channelId: "chat_2",
            },
          },
        });
        expect(webhook.operationId).toBe("op-webhook-1");
        expect(mock.created[1]).toMatchObject({
          id: "op-webhook-1",
          params: {
            runId: "op-webhook-1",
            kind: "webhook",
            prompt: "Handle webhook",
            conversationId: "43",
            model: "opencode-go/bg-model",
            metadata: {
              entryKind: "kiko.webhook",
              hookId: "hook-1",
              deliveryId: "delivery-1",
              channelId: "chat_2",
            },
          },
        });

        const email = await wake({
          sessionId: "44",
          text: "Answer inbound email",
          background: true,
          skipModelSync: true,
          entry: {
            kind: "kiko.email",
            data: {
              emailId: "email-1",
              from: "sender@example.test",
              to: "owner@example.test",
              subject: "Hello",
            },
          },
        });
        expect(email.operationId).toBe(mock.created[2]?.id);
        expect(mock.created[2]).toMatchObject({
          params: {
            kind: "email",
            prompt: "Answer inbound email",
            conversationId: "44",
            metadata: {
              entryKind: "kiko.email",
              emailId: "email-1",
              from: "sender@example.test",
              to: "owner@example.test",
              subject: "Hello",
            },
          },
        });
        expect(mock.created[2]?.params?.model).toBeUndefined();

        const followup = await wake({
          sessionId: "45",
          text: "[scheduled-followup] check in",
          background: true,
          entry: { kind: "kiko.followup", data: { note: "check in" } },
        });
        expect(followup.operationId).toBe(mock.created[3]?.id);
        expect(mock.created[3]).toMatchObject({
          params: {
            kind: "followup",
            prompt: "[scheduled-followup] check in",
            conversationId: "45",
            metadata: { entryKind: "kiko.followup", note: "check in" },
          },
        });

        const script = await wake({
          sessionId: "46",
          text: "Script finished",
          background: true,
          operationId: "op-script-1",
          entry: {
            kind: "kiko.script",
            data: { runId: "script-run-9", status: "completed" },
          },
        });
        expect(script.operationId).toBe("op-script-1");
        expect(mock.created[4]).toMatchObject({
          id: "op-script-1",
          params: {
            kind: "script",
            runId: "op-script-1",
            conversationId: "46",
            metadata: {
              entryKind: "kiko.script",
              runId: "script-run-9",
              status: "completed",
            },
          },
        });

        expect(mock.created).toHaveLength(5);
        const doState = runtime.runSync(DoState);
        expect(doState.lastOperationId.get("42")).toBe("run-routine-1");
        expect(doState.lastOperationId.get("43")).toBe("op-webhook-1");
        expect(doState.lastOperationId.get("44")).toBe(email.operationId);
        expect(doState.lastOperationId.get("45")).toBe(followup.operationId);
        expect(doState.lastOperationId.get("46")).toBe("op-script-1");
      },
    );
  });

  it("does not call harness.submit when AGENT_WORKFLOW is bound for any background kind", async () => {
    const mock = makeMockWorkflow();
    const seenSubmissions: Array<{ readonly input: unknown; readonly opts: unknown }> = [];
    await withBackgroundRuntime(
      "bg-wf-zero-submit",
      {
        AGENT_WORKFLOW: mock.binding,
        WORKFLOW_MODES: "webhook,email,followup",
        BACKGROUND_MODEL: "opencode-go/bg-model",
      },
      (fakes) => {
        for (const id of ["71", "72", "73"]) fakes.known.add(id);
        const originalSubmit = fakes.harness.submit;
        fakes.harness.submit = async (input: unknown, opts: unknown) => {
          seenSubmissions.push({ input, opts });
          return originalSubmit(input, opts);
        };
      },
      async (runtime, fakes) => {
        const wake = (opts: Parameters<SessionOps["Service"]["wake"]>[0]) =>
          runtime.runPromise(SessionOps.use((ops) => ops.wake(opts)));
        await wake({
          sessionId: "71",
          text: "webhook",
          background: true,
          useBackgroundModel: true,
          entry: { kind: "kiko.webhook", data: { hookId: "h" } },
        });
        await wake({
          sessionId: "72",
          text: "email",
          background: true,
          skipModelSync: true,
          entry: { kind: "kiko.email", data: { emailId: "e" } },
        });
        await wake({
          sessionId: "73",
          text: "followup",
          background: true,
          entry: { kind: "kiko.followup", data: { note: "n" } },
        });
        expect(seenSubmissions).toHaveLength(0);
        expect(fakes.calls.submissions).toHaveLength(0);
        expect(mock.created).toHaveLength(3);
      },
    );
  });

  it("falls back transparently to harness.submit when AGENT_WORKFLOW is unbound", async () => {
    await withBackgroundRuntime(
      "bg-wf-fallback-unbound",
      {},
      (fakes) => {
        fakes.known.add("51");
      },
      async (runtime, fakes) => {
        const receipt = await runtime.runPromise(
          SessionOps.use((ops) =>
            ops.wake({
              sessionId: "51",
              text: "unbound background turn",
              background: true,
              useBackgroundModel: true,
              entry: { kind: "kiko.webhook", data: { hookId: "h-unbound" } },
            }),
          ),
        );
        expect(receipt).toMatchObject({
          operationId: "op-submit",
          sessionId: "51",
        });
        expect(fakes.calls.submissions).toHaveLength(1);
      },
    );
  });

  it("falls back transparently to harness.submit when WORKFLOW_MODES disables the kind or startRun fails", async () => {
    const disabledMock = makeMockWorkflow();
    await withBackgroundRuntime(
      "bg-wf-fallback-disabled",
      {
        AGENT_WORKFLOW: disabledMock.binding,
        WORKFLOW_MODES: "none",
      },
      (fakes) => {
        fakes.known.add("52");
      },
      async (runtime, fakes) => {
        const receipt = await runtime.runPromise(
          SessionOps.use((ops) =>
            ops.wake({
              sessionId: "52",
              text: "disabled background turn",
              background: true,
              useBackgroundModel: true,
              entry: { kind: "kiko.routine", data: { runId: "run-disabled" } },
            }),
          ),
        );
        expect(receipt.operationId).toBe("op-submit");
        expect(disabledMock.created).toHaveLength(0);
        expect(fakes.calls.submissions).toHaveLength(1);
      },
    );

    const failingMock = makeMockWorkflow({ throwOnCreate: true });
    await withBackgroundRuntime(
      "bg-wf-fallback-error",
      {
        AGENT_WORKFLOW: failingMock.binding,
        WORKFLOW_MODES: "routine,webhook,email,followup",
      },
      (fakes) => {
        fakes.known.add("53");
      },
      async (runtime, fakes) => {
        const receipt = await runtime.runPromise(
          SessionOps.use((ops) =>
            ops.wake({
              sessionId: "53",
              text: "failed workflow start turn",
              background: true,
              useBackgroundModel: true,
              entry: { kind: "kiko.routine", data: { runId: "run-error" } },
            }),
          ),
        );
        expect(receipt.operationId).toBe("op-submit");
        expect(fakes.calls.submissions).toHaveLength(1);
      },
    );
  });

  it("commitWorkflowRun settles routine runs, persists the workflow result, and best-effort appends to the conversation", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`bg-wf-commit-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance, state) => {
      const runId = await instance.domain.runPromise(
        Routines.Routines.use((routines) => routines.startRun("routine-wf")),
      );
      const appends: Array<{
        readonly token: unknown;
        readonly conversationId: unknown;
        readonly draft: Record<string, unknown>;
      }> = [];
      const fakeHarness = {
        conversation: async (conversationId: string) => ({
          id: conversationId,
          commit: async (
            change: (tx: {
              appendEntry: (
                token: unknown,
                id: unknown,
                draft: Record<string, unknown>,
              ) => Promise<{ id: number }>;
            }) => Promise<void>,
          ) => {
            await change({
              appendEntry: async (token, id, draft) => {
                appends.push({ token, conversationId: id, draft });
                return { id: appends.length };
              },
            });
          },
        }),
      };
      const internal = createWorkflowInternal({
        owner: () => "owner-wf",
        env: () => baseEnv,
        stream: () => instance.stream,
        vault: () => instance.vault,
        runReadOnly: (effect) => instance.domain.runPromise(effect),
        instance: { harness: fakeHarness },
      } satisfies WorkflowInternalHost);

      await internal.commitWorkflowRun({
        runId,
        ownerHash: "owner-wf",
        kind: "routine",
        status: "completed",
        totalBursts: 1,
        totalTurns: 1,
        totalSubrequests: 1,
        finalOutput: "Routine completed through workflow",
        error: null,
        committedAt: Date.now(),
        conversationId: "42",
        prompt: "Run the routine",
      });

      const runs = await instance.domain.runPromise(
        Routines.Routines.use((routines) => routines.listRuns("routine-wf", 5)),
      );
      expect(runs.find((run) => run.id === runId)).toMatchObject({
        id: runId,
        status: "done",
        changed: true,
        summary: "Routine completed through workflow",
      });
      const meta = state.storage.sql
        .exec<{ value: string }>(
          "SELECT value FROM tock_meta WHERE key = ?",
          `workflow_run:${runId}`,
        )
        .toArray()[0]?.value;
      expect(meta).toContain("Routine completed through workflow");
      expect(meta).toContain('"conversationId":"42"');
      expect(meta).toContain('"prompt":"Run the routine"');

      expect(appends).toHaveLength(2);
      expect(appends[0]).toMatchObject({
        token: UserEntry,
        conversationId: "42",
        draft: { model: [{ role: "user", content: "Run the routine" }] },
      });
      expect(appends[1]?.token).toBe(AssistantEntry);
      expect(appends[1]?.conversationId).toBe("42");
      expect(appends[1]?.draft).toMatchObject({
        model: [
          {
            role: "assistant",
            content: [{ type: "text", text: "Routine completed through workflow" }],
            stopReason: "stop",
          },
        ],
      });

      // Harness unavailable: commit must still persist without failing.
      const unavailable = createWorkflowInternal({
        owner: () => "owner-wf",
        env: () => baseEnv,
        stream: () => instance.stream,
        vault: () => instance.vault,
        runReadOnly: (effect) => instance.domain.runPromise(effect),
        instance: { harness: {} },
      } satisfies WorkflowInternalHost);
      await expect(
        unavailable.commitWorkflowRun({
          runId: "wf-missing-conversation",
          ownerHash: "owner-wf",
          kind: "webhook",
          status: "completed",
          totalBursts: 1,
          totalTurns: 1,
          totalSubrequests: 1,
          finalOutput: "Still committed",
          error: null,
          committedAt: Date.now(),
          conversationId: "99",
          prompt: "Should not fail",
        }),
      ).resolves.toBeUndefined();
      const missingMeta = state.storage.sql
        .exec<{ value: string }>(
          "SELECT value FROM tock_meta WHERE key = ?",
          "workflow_run:wf-missing-conversation",
        )
        .toArray()[0]?.value;
      expect(missingMeta).toContain("Still committed");
    });
  });
});
