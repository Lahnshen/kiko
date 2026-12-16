import { env, runInDurableObject } from "cloudflare:test";
import type { WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";
import { Routines } from "../src/automation/Routines.js";
import { Backup } from "../src/files/Backup.js";
import { applyBackupRestore } from "../src/files/backup-import.js";
import { Workspace } from "../src/files/Workspace.js";
import { Skills } from "../src/memory/Skills.js";
import { SessionOps } from "../src/do/SessionOps.js";
import { Steps } from "../src/runtime/Steps.js";
import { ArtifactLiveStore } from "../src/storage/ArtifactLiveStore.js";
import {
  putArtifactRecord,
  queryArtifactRecords,
} from "../src/storage/ArtifactRecords.js";
import { ensureArtifactTablesOnce } from "../src/storage/artifact-schema.js";
import { ensurePackedBlobsTable, putPackedBlob } from "../src/storage/PackedBlobStore.js";
import { createSealedSecretGrant, sealEdgeIoTicket } from "../src/edge/io-ticket.js";
import {
  createInitialBurstState,
  runAgentWorkflowOrchestration,
  TockAgentWorkflow,
  WorkflowFatalError,
  type BurstLlmResponse,
  type WorkflowCommitPayload,
  type WorkflowDlqPayload,
} from "../src/workflows/TockAgentWorkflow.js";
import type { AgentWorkflowParams, CheckpointBucket } from "../src/workflows/checkpoint.js";
import type { TockDO } from "../src/do/index.js";
import type { WorkerEnv } from "../src/worker-env.js";
import {
  makeDomainRuntime,
  manualClock,
  memoryRuntime,
  testSeed,
} from "./support/domain.js";

declare global {
  interface ImportMeta {
    readonly glob: (
      pattern: string,
      options: { readonly query: "?raw"; readonly import: "default"; readonly eager: true },
    ) => Readonly<Record<string, string>>;
  }
}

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

function makeTimeoutStepHarness(): { readonly step: WorkflowStep; readonly names: string[] } {
  const cache = new Map<string, unknown>();
  const names: string[] = [];
  const step = {
    do: async (name: string, configOrCb: unknown, maybeCb?: unknown) => {
      if (cache.has(name)) return cache.get(name);
      const cb = (typeof configOrCb === "function" ? configOrCb : maybeCb) as (ctx: unknown) => Promise<unknown>;
      names.push(name);
      const value = await cb({});
      cache.set(name, value);
      return value;
    },
    sleep: async () => undefined,
    sleepUntil: async () => undefined,
    waitForEvent: async () => {
      throw Object.assign(new Error("wait_for_event timed out after 24 hours"), { name: "TimeoutError" });
    },
  } as unknown as WorkflowStep;
  return { step, names };
}

function sseResponse(events: readonly unknown[]): Response {
  const body = `${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

class ExposedTockAgentWorkflow extends TockAgentWorkflow {
  createRuntimeFor(params: AgentWorkflowParams) {
    return this.createRuntime(params);
  }
}

function workflowWithEnv(fakeEnv: Record<string, unknown>): ExposedTockAgentWorkflow {
  return Object.assign(Object.create(ExposedTockAgentWorkflow.prototype) as ExposedTockAgentWorkflow, {
    env: fakeEnv,
  });
}

function fakeDoEnv(stub: unknown, extra: Record<string, unknown> = {}) {
  return {
    TOCK_DO: {
      idFromName: (name: string) => name,
      get: () => stub,
    },
    VAULT_MASTER_KEY: "test-master-key",
    WORKFLOW_CHECKPOINTS: new MemoryCheckpointBucket(),
    ...extra,
  };
}

interface MockStatement {
  readonly query: string;
  readonly values: readonly unknown[];
  bind(...values: unknown[]): MockStatement;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

function makeMockD1(state: DurableObjectState): D1Database {
  const sql = state.storage.sql;
  const execute = <T>(query: string, values: readonly unknown[]): D1Result<T> => {
    const cursor = sql.exec(query, ...(values as SqlStorageValue[]));
    const results = cursor.toArray() as T[];
    const changes = Number(sql.exec<{ n: number }>("SELECT changes() AS n").one()?.n ?? 0);
    return {
      success: true,
      results,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: cursor.rowsRead,
        rows_written: cursor.rowsWritten,
        last_row_id: 0,
        changed_db: changes > 0 || cursor.rowsWritten > 0,
        changes,
      },
    };
  };
  const statement = (query: string, values: readonly unknown[] = []): MockStatement => ({
    query,
    values,
    bind: (...next) => statement(query, next),
    all: async <T = Record<string, unknown>>() => execute<T>(query, values),
    run: async <T = Record<string, unknown>>() => execute<T>(query, values),
  });
  return {
    prepare: (query: string) => statement(query),
    batch: async <T = unknown>(statements: MockStatement[]) =>
      state.storage.transactionSync(() => statements.map((item) => execute<T>(item.query, item.values))),
  } as unknown as D1Database;
}

describe("TockAgentWorkflow waitForEvent timeout + default LLM + DO helpers", () => {
  it("routes step.waitForEvent timeout through DLQ, records last checkpoint, and cleans checkpoints", async () => {
    const bucket = new MemoryCheckpointBucket();
    const dlqs: WorkflowDlqPayload[] = [];
    const params: AgentWorkflowParams = {
      runId: "run-wait-timeout",
      ownerHash: "owner-timeout",
      kind: "subagent",
      prompt: "Ask for approval then time out",
    };
    let caught: unknown;
    try {
      await runAgentWorkflowOrchestration(makeWorkflowEvent(params), makeTimeoutStepHarness().step, {
        bucket,
        burstDeps: {
          callLlm: async (): Promise<BurstLlmResponse> => ({
            assistantText: "Need approval",
            interrupt: {
              kind: "approval",
              id: "int-timeout",
              title: "Proceed?",
              toolKey: "rpc:deploy",
            },
          }),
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
    expect(dlqs[0]).toMatchObject({
      runId: "run-wait-timeout",
      kind: "subagent",
      burstSeq: 0,
      reason: "unrecoverable",
      lastCheckpointKey: "wf/owner-timeout/run-wait-timeout/b0.bin",
    });
    expect(dlqs[0]!.error).toContain("timed out");
    expect(bucket.store.size).toBe(0);
  });

  it("uses a configured ticket/provider request for default callLlm", async () => {
    const secret = "sk-secret-ticket-123456";
    const ticket = await sealEdgeIoTicket(
      {
        v: 1,
        jti: "jti-wf-1",
        owner: "owner-llm",
        sessionId: "sess-llm",
        turnId: "run-llm-ok",
        exp: Date.now() + 60_000,
        maxSubrequests: 8,
        secrets: [
          createSealedSecretGrant({
            name: "LLM_KEY",
            origin: "https://api.example.com",
            value: secret,
          }),
        ],
      },
      "test-master-key",
    );
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${secret}`);
      expect(init?.body).toBe('{"model":"demo","stream":true}');
      return sseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    function: { name: "memory_save", arguments: '{"content":"hello"}' },
                  },
                ],
              },
            },
          ],
        },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const params: AgentWorkflowParams = {
        runId: "run-llm-ok",
        ownerHash: "owner-llm",
        kind: "subagent",
        prompt: "Use configured provider",
        conversationId: "sess-llm",
        metadata: {
          ticket,
          providerRequest: {
            url: "https://api.example.com/v1/chat/completions",
            method: "POST",
            headers: { authorization: "Bearer {{secret:LLM_KEY}}" },
            body: '{"model":"demo","stream":true}',
          },
        },
      };
      const workflow = workflowWithEnv(fakeDoEnv({}));
      const runtime = workflow.createRuntimeFor(params);
      const state = createInitialBurstState(params, 1000);
      const result = await runtime.burstDeps.callLlm({ state, turnIdx: 0, burstSeq: 0 });
      expect(result.assistantText).toBe("");
      expect(result.done).toBe(false);
      expect(result.toolCalls).toEqual([
        { id: "call_1", name: "memory_save", args: { content: "hello" } },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
        "https://api.example.com/v1/chat/completions",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses DO prepareTurnLease provider request when metadata has none", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://provider.example.test/v1/chat/completions");
      const body = JSON.parse(String(init?.body)) as { readonly messages: readonly unknown[] };
      expect(JSON.stringify(body.messages)).toContain("hello via lease");
      return sseResponse([
        { choices: [{ delta: { content: "lease reply" }, finish_reason: "stop" }] },
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const leaseCalls: unknown[] = [];
      const stub = {
        prepareTurnLease: async (request: unknown) => {
          leaseCalls.push(request);
          return {
            leaseId: "lease_1",
            turnId: "turn_lease_1",
            sessionId: "sess-lease",
            providerRequest: {
              url: "https://provider.example.test/v1/chat/completions",
              method: "POST",
              headers: { "content-type": "application/json", authorization: "Bearer lease-key" },
              body: "{}",
            },
            ticket: "",
            commitToken: "ct",
            expiresAt: Date.now() + 60_000,
            missingSecrets: [],
          };
        },
        execWorkflowToolBatch: async () => [],
        commitWorkflowRun: async () => undefined,
        recordWorkflowDlq: async () => undefined,
      };
      const params: AgentWorkflowParams = {
        runId: "run-lease-llm",
        ownerHash: "owner-lease",
        kind: "subagent",
        prompt: "hello via lease",
        conversationId: "sess-lease",
        model: "opencode-go/deepseek-v4.1-flash",
      };
      const runtime = workflowWithEnv(fakeDoEnv(stub)).createRuntimeFor(params);
      const result = await runtime.burstDeps.callLlm({
        state: createInitialBurstState(params, 1000),
        turnIdx: 0,
        burstSeq: 0,
      });
      expect(result).toMatchObject({ assistantText: "lease reply", done: true });
      expect(leaseCalls).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fails with a typed descriptive WorkflowFatalError when no provider request or credentials exist", async () => {
    const params: AgentWorkflowParams = {
      runId: "run-no-llm",
      ownerHash: "owner-none",
      kind: "subagent",
      prompt: "No provider",
    };
    const runtime = workflowWithEnv(fakeDoEnv({})).createRuntimeFor(params);
    let caught: unknown;
    try {
      await runtime.burstDeps.callLlm({
        state: createInitialBurstState(params, 1000),
        turnIdx: 0,
        burstSeq: 0,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WorkflowFatalError);
    expect(caught).toMatchObject({ reason: "auth" });
    expect((caught as Error).message).toContain("workflow_llm_provider_not_configured");
    expect((caught as Error).message).not.toContain("workflow_llm_executor_not_configured");
  });

  it("persists commit/DLQ state, fails/releases subagents, and idempotently batches tools via workflowInternal", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`workflow-internal-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance, state) => {
      const domain = instance.domain;
      await domain.runPromise(
        instance.subagents.acquire({
          taskId: "wf-task-commit",
          conversationId: "conv-commit",
          prompt: "Commit me",
        }),
      );
      const commit: WorkflowCommitPayload = {
        runId: "wf-task-commit",
        ownerHash: "owner-hash",
        kind: "subagent",
        status: "completed",
        totalBursts: 1,
        totalTurns: 2,
        totalSubrequests: 3,
        finalOutput: "finished safely",
        error: null,
        committedAt: Date.now(),
      };
      await instance.workflowInternal.commitWorkflowRun(commit);
      expect((await domain.runPromise(instance.subagents.getByTaskId("wf-task-commit")))?.status).toBe(
        "completed",
      );
      expect(
        (await domain.runPromise(instance.subagents.getByTaskId("wf-task-commit")))?.result,
      ).toBe("finished safely");
      expect(
        state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM tock_meta WHERE key = ?",
            "workflow_run:wf-task-commit",
          )
          .toArray()[0]?.value,
      ).toContain("finished safely");

      await domain.runPromise(
        instance.subagents.acquire({
          taskId: "wf-task-dlq",
          conversationId: "conv-dlq",
          prompt: "Fail me",
        }),
      );
      const dlq: WorkflowDlqPayload = {
        runId: "wf-task-dlq",
        ownerHash: "owner-hash",
        kind: "subagent",
        burstSeq: 1,
        reason: "auth",
        error: "unauthorized",
        lastCheckpointKey: "wf/owner-hash/wf-task-dlq/b1.bin",
        failedAt: Date.now(),
      };
      await instance.workflowInternal.recordWorkflowDlq(dlq);
      const failed = await domain.runPromise(instance.subagents.getByTaskId("wf-task-dlq"));
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("auth:unauthorized");
      expect(
        state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM tock_meta WHERE key = ?",
            "workflow_dlq:wf-task-dlq",
          )
          .toArray()[0]?.value,
      ).toContain("unauthorized");

      const op = {
        opId: "op-1",
        idempotencyKey: "wf-tools:b0:t0:op0:memory_save",
        toolName: "memory_save",
        args: { kind: "fact", topic: "projects", content: "batched workflow fact" },
      };
      const first = await instance.workflowInternal.execWorkflowToolBatch("wf-tools", 0, 0, [op]);
      const second = await instance.workflowInternal.execWorkflowToolBatch("wf-tools", 0, 0, [op]);
      expect(first[0]).toMatchObject({ opId: "op-1", ok: true });
      expect(second[0]).toEqual(first[0]);
      const count = state.storage.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM tock_memory_items WHERE content = ?",
          "batched workflow fact",
        )
        .one().n;
      expect(Number(count)).toBe(1);
      const unknown = await instance.workflowInternal.execWorkflowToolBatch("wf-tools-2", 0, 0, [
        { opId: "op-2", idempotencyKey: "wf-tools-2:b0:t0:op0:nope", toolName: "nope", args: {} },
      ]);
      expect(unknown[0]).toMatchObject({ ok: false, error: "unknown_tool:nope" });
    });
  });
});

describe("backup import and stale cache invalidation", () => {
  it("invalidates Skills and Workspace cached reads when import restores older rows", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`backup-cache-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const skills = domain.runSync(Skills);
      const workspace = domain.runSync(Workspace);
      const live = domain.runSync(ArtifactLiveStore);
      const sql = state.storage.sql;

      await domain.runPromise(skills.upsert({ name: "backup-skill", description: "from-backup", bodyMd: "v1" }));
      await domain.runPromise(workspace.write("/workspace/backup.txt", "from-backup"));
      const zip = await domain.runPromise(Backup.use((backup) => backup.exportZip()));
      // Ensure binding exists and accumulates a live in-memory override after export.
      let now = 1_000;
      const clock = manualClock(() => now);
      const withClock = <A, E>(effect: Effect.Effect<A, E>) =>
        domain.runPromise(effect.pipe(Effect.provideService(Clock.Clock, clock)));
      await withClock(
        live.upsertBinding({
          id: "b-backup",
          artifactId: "art-backup",
          datasetSlot: "releases",
          trigger: { kind: "routine", routineId: "r-1" },
        }),
      );
      await withClock(live.recordBindingResult("b-backup", { ok: true }));
      now = 2_000;
      await withClock(live.recordBindingResult("b-backup", { ok: true }));
      expect((await withClock(live.getBinding("b-backup")))?.lastRunAt).toBe(2_000);

      // Simulate externally mutated rows and warm the service caches with the stale values.
      sql.exec("UPDATE tock_skills SET description = 'stale-v2' WHERE name = ?", "backup-skill");
      sql.exec("UPDATE tock_workspace_files SET content = 'stale-v2' WHERE path = ?", "/workspace/backup.txt");
      expect(
        (await domain.runPromise(skills.list())).find((s) => s.name === "backup-skill")?.description,
      ).toBe("stale-v2");
      expect(await domain.runPromise(workspace.read("/workspace/backup.txt"))).toBe("stale-v2");

      // Seed a packed memory vector shard so import cleanup must remove it.
      ensurePackedBlobsTable(sql);
      await putPackedBlob(sql, "mem_vec", "hot:0", new Uint8Array([1, 2, 3]));

      const ops = domain.runSync(SessionOps);
      await withClock(ops.importBackup(zip));

      expect(
        (await domain.runPromise(skills.list())).find((s) => s.name === "backup-skill")?.description,
      ).toBe("from-backup");
      expect(await domain.runPromise(workspace.read("/workspace/backup.txt"))).toBe("from-backup");
      expect((await withClock(live.getBinding("b-backup")))?.lastRunAt).toBe(1_000);
      expect(
        Number(
          sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_packed_blobs WHERE ns = 'mem_vec'")
            .one().n,
        ),
      ).toBe(0);
    });
  });

  it("clears packed mem_vec shards in Memory.invalidateCaches and in direct applyBackupRestore", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`memory-shard-invalidate-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const dims = 16;
      const queryVec = new Float32Array(dims);
      queryVec[0] = 1;
      const embed = async (texts: readonly string[]) => texts.map(() => queryVec);
      const { runtime, memory } = memoryRuntime(state, embed);
      await runtime.runPromise(
        memory.applyBatchWithEmbeddings({
          addItems: [{ kind: "fact", topic: "projects", content: "packed shard row", embedding: queryVec }],
        }),
      );
      const count = () =>
        Number(
          state.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_packed_blobs WHERE ns = 'mem_vec'")
            .one().n,
        );
      expect(count()).toBe(1);
      await runtime.runPromise(memory.invalidateCaches());
      expect(count()).toBe(0);

      const sql = state.storage.sql;
      ensurePackedBlobsTable(sql);
      await putPackedBlob(sql, "mem_vec", "hot:0", new Uint8Array([4, 5, 6]));
      applyBackupRestore(
        sql,
        {
          coreMemory: null,
          memoryItems: [],
          channelMemories: [],
          skills: [],
          workspaceFiles: [],
          routines: [],
          tasks: [],
          webhooks: [],
          artifacts: [],
        },
        Date.now(),
      );
      expect(count()).toBe(0);
    });
  });

  it("clearOverrides resets dataset/binding overrides and upsert/delete bindings drop binding overrides", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`artifact-overrides-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const live = domain.runSync(ArtifactLiveStore);
      let now = 1_000;
      const clock = manualClock(() => now);
      const withClock = <A, E>(effect: Effect.Effect<A, E>) =>
        domain.runPromise(effect.pipe(Effect.provideService(Clock.Clock, clock)));

      const snapshot = { artifactId: "art-live", slot: "releases", snapshot: [{ id: "r1" }] };
      await withClock(live.upsertDatasetSnapshot(snapshot));
      now = 2_000;
      const noop = await withClock(live.upsertDatasetSnapshot(snapshot));
      expect(noop.ok && noop.dataset.lastCheckedAt).toBe(2_000);
      await withClock(live.clearOverrides());
      expect((await withClock(live.getDataset("art-live", "releases")))?.lastCheckedAt).toBe(1_000);

      await withClock(
        live.upsertBinding({
          id: "b-cache",
          artifactId: "art-live",
          datasetSlot: "releases",
          trigger: { kind: "routine", routineId: "r-live" },
        }),
      );
      await withClock(live.recordBindingResult("b-cache", { ok: true }));
      now = 3_000;
      await withClock(live.recordBindingResult("b-cache", { ok: true }));
      expect((await withClock(live.getBinding("b-cache")))?.lastRunAt).toBe(3_000);
      await withClock(live.clearOverrides());
      expect((await withClock(live.getBinding("b-cache")))?.lastRunAt).toBe(2_000);

      now = 4_000;
      await withClock(live.recordBindingResult("b-cache", { ok: true }));
      expect((await withClock(live.getBinding("b-cache")))?.lastRunAt).toBe(4_000);
      now = 5_000;
      const upserted = await withClock(
        live.upsertBinding({
          id: "b-cache",
          artifactId: "art-live",
          datasetSlot: "other-slot",
          trigger: { kind: "routine", routineId: "r-live" },
        }),
      );
      expect(upserted.lastRunAt).toBe(2_000);
      expect((await withClock(live.getBinding("b-cache")))?.lastRunAt).toBe(2_000);

      now = 6_000;
      await withClock(live.recordBindingResult("b-cache", { ok: true }));
      expect((await withClock(live.getBinding("b-cache")))?.lastRunAt).toBe(6_000);
      await withClock(live.deleteBinding("b-cache"));
      const recreated = await withClock(
        live.upsertBinding({
          id: "b-cache",
          artifactId: "art-live",
          datasetSlot: "releases",
          trigger: { kind: "routine", routineId: "r-live" },
        }),
      );
      expect(recreated.lastRunAt).toBeNull();
    });
  });

  it("syncBuiltins reflects markRun updates immediately after invalidateBuiltins", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`routines-mark-run-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const scheduler = {
        jobs: new Map<string, { id: string; callback: string; payload: unknown; time: number }>(),
        set: async (when: number | Date, callback: string, payload: unknown) => {
          const id = `job-${scheduler.jobs.size + 1}`;
          const time = typeof when === "number" ? when : when.getTime();
          scheduler.jobs.set(id, { id, callback, payload, time });
          return { id };
        },
        every: async (seconds: number, callback: string, payload: unknown) => {
          const id = `job-${scheduler.jobs.size + 1}`;
          scheduler.jobs.set(id, { id, callback, payload, time: seconds * 1000 });
          return { id };
        },
        get: async (id: string) => scheduler.jobs.get(id),
        list: async () => [...scheduler.jobs.values()],
        cancel: async (id: string) => scheduler.jobs.delete(id),
      };
      const domain = makeDomainRuntime(
        testSeed({
          ctx: state,
          env: testEnv,
          scheduler,
          sessions: {
            wake: async () => ({ session: "s", accepted: true, operationId: "op-mark-run" }),
          },
        }),
      );
      const routines = domain.runSync(Routines);
      const settings = {
        maxSubagents: 3,
        model: null,
        backgroundModel: null,
        timezone: "UTC",
        proactiveHeartbeat: true,
        quietHoursStart: null,
        quietHoursEnd: null,
        morningBriefTime: "08:00",
        memoryPaused: false,
        updatedAt: 0,
      };
      const first = await domain.runPromise(routines.syncBuiltins(settings));
      expect(first.heartbeat.lastRunAt).toBeNull();
      // Interval reschedule is a no-op, so only markRun's invalidateBuiltins can refresh the cached builtins view.
      state.storage.sql.exec(
        "UPDATE tock_routines SET schedule_type = 'interval', schedule = '3600' WHERE id = 'builtin:heartbeat'",
      );
      await domain.runPromise(routines.execute("builtin:heartbeat"));
      const second = await domain.runPromise(routines.syncBuiltins(settings));
      expect(second.heartbeat.lastRunAt).not.toBeNull();
      expect(second.heartbeat.lastHash).not.toBeNull();
    });
  });
});

describe("partial D1 spillover keeps failed batches hot", () => {
  it("archives and deletes only successful routine-run batches on partial D1 batch failure", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`partial-routine-spill-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec(`CREATE TABLE IF NOT EXISTS d1_routine_runs (
        owner_hash TEXT NOT NULL, id TEXT NOT NULL, routine_id TEXT NOT NULL, status TEXT NOT NULL,
        started_at INTEGER NOT NULL, ended_at INTEGER, changed INTEGER NOT NULL, woke_model INTEGER NOT NULL,
        error TEXT, summary TEXT, session_id TEXT, operation_id TEXT, archived_at INTEGER NOT NULL,
        PRIMARY KEY (owner_hash, id)
      )`);
      const rawDb = makeMockD1(state);
      let archiveCalls = 0;
      const partialDb = {
        prepare: (query: string) => rawDb.prepare(query),
        batch: async (statements: MockStatement[]) => {
          if (statements.some((s) => s.query.includes("INSERT OR IGNORE INTO d1_routine_runs"))) {
            archiveCalls += 1;
            if (archiveCalls > 1) throw new Error("d1_partial_batch_failure");
          }
          return rawDb.batch(statements as unknown as Parameters<D1Database["batch"]>[0]);
        },
      } as unknown as D1Database;
      const base = Date.now() - 10_000_000;
      for (let routine = 0; routine < 6; routine += 1) {
        sql.exec(
          `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 120)
           INSERT INTO tock_routine_runs (id, routine_id, status, started_at, ended_at, changed, woke_model, error, summary)
           SELECT 'seed-' || ? || '-' || i, ?, 'done', ? + i, ? + i, 1, 0, NULL, NULL FROM n`,
          String(routine),
          `r${routine}`,
          base,
          base,
        );
      }
      const domain = makeDomainRuntime(
        testSeed({ ctx: state, env: { ...testEnv, TOCK_ARCHIVE_DB: partialDb } }),
      );
      await domain.runPromise(Routines.use((routines) => routines.startRun("r0")));
      const archived = Number(
        sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM d1_routine_runs").one().n,
      );
      const hot = Number(
        sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_routine_runs").one().n,
      );
      expect(archived).toBe(21);
      expect(hot).toBe(700);
      const overlap = Number(
        sql.exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM tock_routine_runs run
           JOIN d1_routine_runs archived ON archived.id = run.id`,
        ).one().n,
      );
      expect(overlap).toBe(0);
      const missing = Number(
        sql.exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM (
             SELECT id FROM d1_routine_runs
             UNION
             SELECT id FROM tock_routine_runs
           )`,
        ).one().n,
      );
      expect(missing).toBe(721);
    });
  });

  it("archives and deletes only successful turn-step batches on partial D1 batch failure", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`partial-step-spill-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const rawDb = makeMockD1(state);
      let stepArchiveCalls = 0;
      const partialDb = {
        prepare: (query: string) => rawDb.prepare(query),
        batch: async (statements: MockStatement[]) => {
          if (statements.some((s) => s.query.includes("INSERT OR IGNORE INTO d1_turn_steps"))) {
            stepArchiveCalls += 1;
            if (stepArchiveCalls > 1) throw new Error("d1_partial_step_batch_failure");
          }
          return rawDb.batch(statements as unknown as Parameters<D1Database["batch"]>[0]);
        },
      } as unknown as D1Database;
      for (let i = 1; i <= 190; i += 1) {
        sql.exec(
          "INSERT INTO tock_turn_steps (session, turn_id, steps_json) VALUES (?, ?, ?)",
          "s",
          `${i}:message`,
          JSON.stringify([
            { id: `${i}:message`, kind: "message", startedAt: i, endedAt: i + 1, status: "done" },
          ]),
        );
      }
      const domain = makeDomainRuntime(
        testSeed({ ctx: state, env: { ...testEnv, TOCK_ARCHIVE_DB: partialDb } }),
      );
      let now = 10_000;
      const clock = manualClock(() => now);
      const steps = domain.runSync(Steps);
      const observe = (live: unknown) =>
        domain.runPromise(
          steps.observe("s", live as never).pipe(Effect.provideService(Clock.Clock, clock)),
        );
      await observe({
        run: {},
        generation: { message: { timestamp: 500, content: [{ type: "thinking" }] } },
      });
      now += 50;
      await observe(undefined);

      const archived = Number(
        sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM d1_turn_steps").one().n,
      );
      const hot = Number(
        sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_turn_steps WHERE session = 's'").one().n,
      );
      expect(archived).toBe(75);
      expect(hot).toBe(116);
      const overlap = Number(
        sql.exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM tock_turn_steps hot
           JOIN d1_turn_steps archived ON archived.session_id = hot.session AND archived.turn_id = hot.turn_id`,
        ).one().n,
      );
      expect(overlap).toBe(0);
      const union = Number(
        sql.exec<{ n: number }>(
          `SELECT COUNT(*) AS n FROM (
             SELECT session_id || ':' || turn_id AS key FROM d1_turn_steps
             UNION
             SELECT session || ':' || turn_id AS key FROM tock_turn_steps
           )`,
        ).one().n,
      );
      expect(union).toBe(191);
    });
  });
});

describe("ArtifactRecords filtered total + wrangler free-tier template", () => {
  it("returns exact filtered total without buffering past limit", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`artifact-filter-total-${crypto.randomUUID()}@test`),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      ensureArtifactTablesOnce(sql);
      for (let i = 1; i <= 10; i += 1) {
        putArtifactRecord(
          sql,
          "art_filter_total",
          "items",
          { id: `r${i}`, data: { group: "even", idx: i }, sortKey: `k${String(i).padStart(2, "0")}` },
          1000 + i,
        );
      }
      const page = queryArtifactRecords(sql, "art_filter_total", "items", {
        filter: { group: "even" },
        limit: 2,
        offset: 0,
        order: "asc",
      });
      expect(page.items.map((item) => item.id)).toEqual(["r1", "r2"]);
      expect(page.total).toBe(10);
      expect(page.hasMore).toBe(true);
      const last = queryArtifactRecords(sql, "art_filter_total", "items", {
        filter: { group: "even" },
        limit: 2,
        offset: 8,
        order: "asc",
      });
      expect(last.items.map((item) => item.id)).toEqual(["r9", "r10"]);
      expect(last.total).toBe(10);
      expect(last.hasMore).toBe(false);
      const noTotal = queryArtifactRecords(sql, "art_filter_total", "items", {
        filter: { group: "even" },
        limit: 2,
        offset: 0,
        order: "asc",
        includeTotal: false,
      });
      expect(noTotal.total).toBe(2);
      expect(noTotal.hasMore).toBe(true);
    });
  });

  it("documents an R2 FILES / WORKFLOW_CHECKPOINTS bucket template next to AGENT_WORKFLOW", () => {
    const raw = Object.values(
      import.meta.glob("../wrangler.free.jsonc", {
        query: "?raw",
        import: "default",
        eager: true,
      }) as Record<string, string>,
    )[0] ?? "";
    expect(raw).toContain("r2_buckets");
    expect(raw).toContain("FILES");
    expect(raw).toContain("WORKFLOW_CHECKPOINTS");
    expect(raw).toContain("AGENT_WORKFLOW");
  });
});
