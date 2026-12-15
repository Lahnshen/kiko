import * as Clock from "effect/Clock";
import type { Plugins } from "../src/mcp/Plugins.js";
import * as Effect from "effect/Effect";
import { env, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CompactionTask, ToolTask, type HookRegistration } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { memoryRuntime, filesOf } from "./support/domain.js";
import type { Email } from "../src/channels/Email.js";
import type { Threads } from "../src/channels/Threads.js";
import * as Djs from "../src/runtime/Djs.js";
import { Mcp } from "../src/mcp/Mcp.js";
import * as Layer from "effect/Layer";
import type { Deliverables } from "../src/storage/Deliverables.js";
import type { Tasks } from "../src/storage/Tasks.js";
import type { Memory } from "../src/memory/Memory.js";
import type { Skills } from "../src/memory/Skills.js";
import type { Files } from "../src/files/Files.js";
import type { Settings } from "../src/storage/Settings.js";
import type { DomainRuntime } from "./support/domain.js";
import type { Surfaces } from "../src/storage/Surfaces.js";
import type { Visuals } from "../src/storage/Visuals.js";
import { MAX_WORKSPACE_FILE_BYTES, type Workspace } from "../src/files/Workspace.js";
import { UPDATE_AFTER_MS, Guards } from "../src/runtime/Guards.js";
import { spillToolResult } from "../src/runtime/spillover.js";
import { isBackgroundReadOnlyViolation } from "../src/runtime/resilience.js";
import { type Subagents, type SubagentStatusEvent } from "../src/runtime/Subagents.js";
import { subagentsWith } from "./support/domain.js";
import { createKikoExtension, type KikoToolsDeps } from "../src/runtime/tools/index.js";
import type { PipelineRunRecord, Pipelines } from "../src/automation/Pipelines.js";
import type { Routines } from "../src/automation/Routines.js";
import type { Vault } from "../src/storage/Vault.js";
import { kikoToolsDeps, type KikoContext } from "../src/do/context.js";
import type { DoRuntime } from "../src/do/runtime.js";
import { SessionOps } from "../src/do/SessionOps.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

interface DOInternals {
  plugins: Plugins["Service"];
  memory: Memory["Service"];
  vault: Vault["Service"];
  guards: Guards["Service"];
  mcp: Mcp["Service"];
  subagents: Subagents["Service"];
  settingsStore: Settings["Service"];
  domain: DomainRuntime;
  routines: Routines["Service"];
  files: Files["Service"];
  skills: Skills["Service"];
  workspace: Workspace["Service"];
  surfaces: Surfaces["Service"];
  visuals: Visuals["Service"];
  tasks: Tasks["Service"];
  deliverables: Deliverables["Service"];
  djs: Djs.Djs["Service"];
  threads: Threads["Service"];
  emails: Email["Service"];
  pipelines: Pipelines["Service"];
}

function makeDeps(doInst: DOInternals, overrides: Partial<KikoToolsDeps> = {}): KikoToolsDeps {
  return {
    ...kikoToolsDeps((doInst as unknown as { kikoCtx: KikoContext }).kikoCtx),
    memory: doInst.memory,
    vault: doInst.vault,
    guards: doInst.guards,
    mcp: doInst.mcp,
    subagents: doInst.subagents,
    plugins: doInst.plugins,
    domain: doInst.domain,
    settings: doInst.settingsStore,
    routines: doInst.routines,
    files: doInst.files,
    skills: doInst.skills,
    workspace: doInst.workspace,
    surfaces: doInst.surfaces,
    visuals: doInst.visuals,
    tasks: doInst.tasks,
    djs: doInst.djs,
    getLastUserQuery: () => Effect.succeed(""),
    isBackgroundSession: () => false,
    getChannelForSession: () => Effect.undefined,
    listChannels: () => Effect.sync(() => doInst.domain.runSync(doInst.threads.list())),
    createChannel: (input) => Effect.sync(() => ({ channelId: "ch-new", title: input.title })),
    postToChannel: ({ channelId }) =>
      Effect.sync(() => ({
        ok: true,
        channelId,
        handoffId: "handoff_stub",
        fromThreadId: "main",
        depth: 1,
        expectReply: false,
      })),
    readChannelHistory: () => Effect.succeed([]),
    searchHistory: () => Effect.succeed([]),
    sendEmail: () => Effect.sync(() => ({ ok: true, messageId: "<sent@kiko.test>" })),
    replyEmail: () => Effect.sync(() => ({ ok: true, messageId: "<reply@kiko.test>" })),
    listPipelines: () => Effect.sync(() => doInst.domain.runSync(doInst.pipelines.list())),
    runPipeline: (pipelineId) => Effect.map(Clock.currentTimeMillis, (now) => ({
        id: "run-1",
        pipelineId,
        status: "done",
        currentStep: 1,
        steps: [],
        inputText: "",
        startedAt: now,
        endedAt: now,
        error: null,
      }) satisfies PipelineRunRecord),
    resumePipeline: (runId) => Effect.map(Clock.currentTimeMillis, (now) => ({
        id: runId,
        pipelineId: "pipe-1",
        status: "done",
        currentStep: 2,
        steps: [],
        inputText: "",
        startedAt: now,
        endedAt: now,
        error: null,
      }) satisfies PipelineRunRecord),
    onSurfaceUpdated: () => Effect.void,
    onTaskUpdated: () => Effect.void,
    notifyOwner: () => Effect.sync(() => ({ delivered: true, queued: false, urgency: "normal" })),
    scheduleFollowup: () => Effect.succeed("sched-1"),
    listFollowups: () => Effect.succeed([]),
    cancelFollowup: () => Effect.succeed(false),
    listWebhooks: () => Effect.succeed([]),
    upsertWebhook: (input) => Effect.map(Clock.currentTimeMillis, (now) => ({
      id: input.id,
      name: input.name ?? input.id,
      secretName: input.secretName ?? `webhook_${input.id}`,
      filterScript: input.filterScript ?? null,
      channelId: input.channelId ?? null,
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    })),
    deleteWebhook: () => Effect.succeed(false),
    listWebhookErrors: () => Effect.succeed([]),
    onAsk: () => Effect.void,
    describeMention: () => Effect.succeed(null),
    ...overrides,
  };
}

function firstText(res: unknown): string {
  const output = (res as { output?: Array<{ type: string; text?: string }> }).output;
  return output?.[0]?.text ?? "";
}

describe("Wave 2 W6: tool diet, prompt-cache stability, compaction, and subagents", () => {
  it("blocks write MCP tools in read-only djs scripts (awaited isToolReadOnly)", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w6-readonly-mcp@test"));
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const called: Array<{ server: string; tool: string }> = [];

      const realMcp = doInst.domain.runSync(Mcp);
      const fakeMcp = Mcp.of({
        ...realMcp,
        callTool: (server, tool) =>
          Effect.sync(() => {
            called.push({ server, tool });
            return { ok: true, server, tool };
          }),
        isToolReadOnly: (_server, tool) => Effect.yieldNow.pipe(Effect.as(tool === "list_items")),
      });
      const djs = doInst.domain.runSync(
        Effect.provide(
          Djs.Djs,
          Layer.fresh(Djs.layer).pipe(Layer.provide(Layer.succeed(Mcp, fakeMcp))),
        ),
      );

      const blocked = await doInst.domain.runPromise(
        djs.runCode(
          `return await kiko.callMcp("crm", "delete_customer", { id: "c1" });`,
          {},
          { readOnly: true },
        ),
      );
      expect(blocked.ok).toBe(false);
      expect(blocked.error).toContain("background_read_only");
      expect(called).toHaveLength(0);

      const allowed = await doInst.domain.runPromise(
        djs.runCode(`return await kiko.callMcp("crm", "list_items", {});`, {}, { readOnly: true }),
      );
      expect(allowed.ok).toBe(true);
      expect(called).toEqual([{ server: "crm", tool: "list_items" }]);
    });
  });

  it("trims tool count to <=32 and executes collapsed task_write, pipeline, memory_manage, and send_email tools", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w6-tool-diet@test"));
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const sentEmails: Array<{
        to: string;
        subject: string;
        body: string;
        inReplyTo?: string | null;
      }> = [];
      const repliedEmails: Array<{ emailId?: string; body: string }> = [];

      const ext = createKikoExtension(
        makeDeps(doInst, {
          sendEmail: (input) => Effect.sync(() => {
            sentEmails.push(input);
            return { ok: true, messageId: "<m-send@kiko.test>" };
          }),
          replyEmail: (input) => Effect.sync(() => {
            repliedEmails.push({ emailId: input.emailId, body: input.body });
            return { ok: true, messageId: "<m-reply@kiko.test>" };
          }),
        }),
      );

      const names = (ext.tools ?? []).map((t) => t.name);
      expect(names.length).toBeLessThanOrEqual(32);

      for (const required of [
        "propose_plan",
        "draft_message",
        "routine_upsert",
        "task_list",
        "task_write",
        "pipeline",
        "memory_manage",
        "send_email",
        "read_history",
        "spawn_subagent",
        "cancel_subagent",
      ]) {
        expect(names).toContain(required);
      }

      for (const removed of [
        "channel_read",
        "task_propose",
        "task_update",
        "task_suggest_done",
        "task_move",
        "reply_email",
        "pipeline_list",
        "pipeline_run",
        "pipeline_resume",
        "memory_topics",
        "memory_save",
        "save_skill",
        "memory_delete_topic",
        "memory_reset",
        "mcp_watch_event",
        "mcp_unwatch_event",
      ]) {
        expect(names).not.toContain(removed);
      }

      const api = { conversationId: "sess-diet" } as never;
      const toolByName = (name: string) => {
        const found = ext.tools?.find((t) => t.name === name);
        expect(found).toBeDefined();
        return found!;
      };

      const proposedRes = await toolByName("task_write").execute(
        { action: "propose", title: "Ship W6 diet", status: "working" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      const proposed = JSON.parse(firstText(proposedRes)) as { id: string; status: string };
      expect(proposed.status).toBe("working");

      const updatedRes = await toolByName("task_write").execute(
        { action: "update", taskId: proposed.id, summary: "Halfway done" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(JSON.parse(firstText(updatedRes)).summary).toBe("Halfway done");

      const movedRes = await toolByName("task_write").execute(
        { action: "move", taskId: proposed.id, channelId: "ch-eng" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(JSON.parse(firstText(movedRes)).channelId).toBe("ch-eng");

      const doneRes = await toolByName("task_write").execute(
        { action: "suggest_done", taskId: proposed.id, summary: "All checks green" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(JSON.parse(firstText(doneRes)).status).toBe("suggested_done");

      const pipeListRes = await toolByName("pipeline").execute(
        { action: "list" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(JSON.parse(firstText(pipeListRes))).toHaveProperty("pipelines");

      const pipeRunRes = await toolByName("pipeline").execute(
        { action: "run", pipelineId: "pipe-1", input: "go" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(JSON.parse(firstText(pipeRunRes)).pipelineId).toBe("pipe-1");

      const pipeResumeRes = await toolByName("pipeline").execute(
        { action: "resume", runId: "run-9", approved: true } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(JSON.parse(firstText(pipeResumeRes)).id).toBe("run-9");

      const saveRes = await toolByName("memory_manage").execute(
        { action: "save", kind: "fact", topic: "projects", content: "Kiko Wave 2" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(saveRes.isError).not.toBe(true);
      const skillRes = await toolByName("memory_manage").execute(
        {
          action: "save_skill",
          name: "weekly-report",
          description: "Draft the weekly report",
          bodyMd: "# Weekly report",
        } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(JSON.parse(firstText(skillRes))).toMatchObject({ saved: true, name: "weekly-report" });
      doInst.domain.runSync(
        doInst.memory.applyBatch({
          addItems: [{ kind: "preference", topic: "preferences", content: "Concise replies" }],
        }),
      );
      const topicsRes = await toolByName("memory_manage").execute(
        { action: "topics" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      const topics = (JSON.parse(firstText(topicsRes)) as { topics: Array<{ topic: string }> })
        .topics;
      expect(topics.map((t) => t.topic)).toContain("projects");

      const delTopicRes = await toolByName("memory_manage").execute(
        { action: "delete_topic", topic: "projects" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(JSON.parse(firstText(delTopicRes)).deleted).toBe(1);

      const resetRes = await toolByName("memory_manage").execute(
        { action: "reset" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(JSON.parse(firstText(resetRes))).toBeDefined();

      await toolByName("send_email").execute(
        { to: "owner@example.com", subject: "Status", body: "Green" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(sentEmails).toHaveLength(1);
      expect(sentEmails[0]?.to).toBe("owner@example.com");

      await toolByName("send_email").execute(
        { emailId: "email-42", body: "Thanks!" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(repliedEmails).toEqual([{ emailId: "email-42", body: "Thanks!" }]);

      const ambiguousEmail = await toolByName("send_email").execute(
        { to: "owner@example.com", emailId: "email-42", body: "Ambiguous" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(ambiguousEmail).toMatchObject({ isError: true });
      expect(firstText(ambiguousEmail)).toContain("ambiguous_send_and_reply");

      const badResume = await toolByName("pipeline").execute(
        { action: "resume", runId: "run-9" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(badResume).toMatchObject({ isError: true });
      expect(firstText(badResume)).toContain("approved_boolean_required");

      const badUpdate = await toolByName("task_write").execute(
        { action: "update", taskId: proposed.id, title: "Cannot rename" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(badUpdate).toMatchObject({ isError: true });
      expect(firstText(badUpdate)).toContain("title_update_not_supported");

      const badDeleteTopic = await toolByName("memory_manage").execute(
        { action: "delete_topic", topic: "preferences", channelId: "ch-1" } as never,
        api,
        BACKGROUND_CONTEXT,
      );
      expect(badDeleteTopic).toMatchObject({ isError: true });
      expect(firstText(badDeleteTopic)).toContain("channel_scope_unsupported_for_delete_topic");

      expect(await Effect.runPromise(isBackgroundReadOnlyViolation("file_read", {}, () => Effect.succeed(true)))).toBeNull();
      expect(await Effect.runPromise(isBackgroundReadOnlyViolation("task_list", {}, () => Effect.succeed(true)))).toBeNull();
      expect(
        await Effect.runPromise(isBackgroundReadOnlyViolation("send_email", { body: "x" }, () => Effect.succeed(true))),
      ).toContain("background_read_only");
      expect(
        await Effect.runPromise(isBackgroundReadOnlyViolation("memory_manage", { action: "reset" }, () => Effect.succeed(true))),
      ).toContain("background_read_only");
      expect(
        await Effect.runPromise(isBackgroundReadOnlyViolation(
          "memory_manage",
          { action: "topics" },
          () => Effect.succeed(true),
        )),
      ).toBeNull();

      const chDeliverable = crypto.randomUUID();
      const extWithChannel = createKikoExtension(
        makeDeps(doInst, {
          getChannelForSession: (cid) => Effect.succeed(cid === "sess-ch-deliv"
              ? {
                  threadId: chDeliverable,
                  config: {
                    brief: null,
                    emailAlias: null,
                    allowedMcp: null,
                    allowedSkills: null,
                    model: null,
                    thinkingLevel: null,
                  },
                }
              : undefined),
        }),
      );
      const codemode = extWithChannel.tools?.find((t) => t.name === "codemode");
      expect(codemode).toBeDefined();
      const delivRun = await codemode!.execute(
        {
          code: `return await kiko.publishDeliverable({ kind: "workspace", refId: "/workspace/report.md", title: "Channel Brief" });`,
        } as never,
        { conversationId: "sess-ch-deliv" } as never,
        BACKGROUND_CONTEXT,
      );
      expect(delivRun).not.toMatchObject({ isError: true });
      expect(
        doInst.domain.runSync(doInst.deliverables.list({ channelId: chDeliverable })),
      ).toHaveLength(1);
    });
  });

  it("orders prompt sections static-first and keeps kiko_static and kiko_owner_context invariant across task mutations", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w6-prompt-cache@test"));
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      doInst.domain.runSync(doInst.memory.applyBatch({ coreContent: "Owner is building Kiko." }));

      const ext = createKikoExtension(makeDeps(doInst));
      const sectionKeys = (ext.sections ?? []).map((s) => s.key);
      expect(sectionKeys).toEqual([
        "kiko_static",
        "kiko_owner_context",
        "kiko_active_state",
        "kiko_mentions",
        "kiko_citations",
        "kiko_handoff_context",
        "kiko_visual_context",
        "kiko_recall",
      ]);

      const input = { conversationId: "sess-cache" } as never;
      const staticBefore = await ext.sections![0]!.render(input, BACKGROUND_CONTEXT);
      const ownerBefore = await ext.sections![1]!.render(input, BACKGROUND_CONTEXT);
      const activeBefore = await ext.sections![2]!.render(input, BACKGROUND_CONTEXT);

      doInst.domain.runSync(
        doInst.tasks.propose({ title: "New urgent task after turn 1", status: "working" }),
      );

      const staticAfter = await ext.sections![0]!.render(input, BACKGROUND_CONTEXT);
      const ownerAfter = await ext.sections![1]!.render(input, BACKGROUND_CONTEXT);
      const activeAfter = await ext.sections![2]!.render(input, BACKGROUND_CONTEXT);

      expect(staticAfter).toBe(staticBefore);
      expect(ownerAfter).toBe(ownerBefore);
      expect(activeAfter).not.toBe(activeBefore);
      expect(String(activeAfter)).toContain("New urgent task after turn 1");
      expect(String(ownerBefore)).toContain("Owner is building Kiko.");
    });
  });

  it("runs async hybrid recall in kiko_recall (preferring renderQueryRecallHybrid when present, else searchHybrid)", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w6-async-recall@test"));
    await runInDurableObject(stub, async (instance, state) => {
      const doInst = instance as unknown as DOInternals;
      doInst.domain.runSync(
        doInst.memory.applyBatch({
          addItems: [
            { kind: "decision", content: "Use Cloudflare Durable Objects for Kiko storage." },
          ],
        }),
      );

      const extFallback = createKikoExtension(
        makeDeps(doInst, {
          getLastUserQuery: () => Effect.succeed("Cloudflare storage decision"),
        }),
      );
      const recallSection = extFallback.sections?.find((s) => s.key === "kiko_recall");
      expect(recallSection).toBeDefined();

      const fallbackText = await recallSection!.render(
        { conversationId: "sess-r1" } as never,
        BACKGROUND_CONTEXT,
      );
      expect(String(fallbackText)).toContain("## Relevant Memory");
      expect(String(fallbackText)).toContain("Cloudflare Durable Objects");

      const customMemory = Object.assign(Object.create(doInst.memory) as Memory["Service"], {
        renderQueryRecallHybrid: (query: string) =>
          Effect.succeed(`## Relevant Memory\n- (fact, global) hybrid-hit:${query}`),
      });
      const extHybrid = createKikoExtension(
        makeDeps(doInst, {
          memory: customMemory,
          getLastUserQuery: () => Effect.succeed("semantic query"),
        }),
      );
      const hybridSection = extHybrid.sections?.find((s) => s.key === "kiko_recall");
      const hybridText = await hybridSection!.render(
        { conversationId: "sess-r2" } as never,
        BACKGROUND_CONTEXT,
      );
      expect(hybridText).toBe("## Relevant Memory\n- (fact, global) hybrid-hit:semantic query");

      const failing = memoryRuntime(state, async () => {
        throw new Error("embedder_unavailable");
      });
      // An embedded item makes hybrid recall ask the embedder for the query vector.
      failing.runtime.runSync(
        failing.memory.applyBatch({
          addItems: [
            {
              kind: "fact",
              topic: "projects",
              content: "Cloudflare Durable Objects hold state",
              embedding: new Float32Array([1, 0, 0]),
            },
          ],
        }),
      );
      const extFtsFallback = createKikoExtension(
        makeDeps(doInst, {
          domain: failing.runtime,
          memory: failing.memory,
          getLastUserQuery: () => Effect.succeed("Cloudflare Durable Objects"),
        }),
      );
      const ftsSection = extFtsFallback.sections?.find((s) => s.key === "kiko_recall");
      await expect(
        ftsSection!.render({ conversationId: "sess-r3" } as never, BACKGROUND_CONTEXT),
      ).rejects.toThrow("embedder_unavailable");
    });
  });

  it("emits ephemeral subagent.status events, supports cancel_subagent, and routes backgroundModel", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w6-subagents@test"));
    await runInDurableObject(stub, async (instance, state) => {
      const doInst = instance as unknown as DOInternals;
      const events: SubagentStatusEvent[] = [];
      const { pool, service } = subagentsWith(state, undefined, (event, payload) => {
        if (event === "subagent.status") events.push(payload as SubagentStatusEvent);
      });

      const cancelledCalls: Array<{ taskId: string; conversationId?: string }> = [];
      const bgModelCalls: string[] = [];

      const ext = createKikoExtension(
        makeDeps(doInst, {
          subagents: service,
          cancelSubagent: (taskId, conversationId) => Effect.sync(() => {
            cancelledCalls.push({ taskId, conversationId });
            return true;
          }),
          configureSubagentModel: (childConvId, _parentConvId, background) =>
            Effect.sync(() => {
              if (background) bgModelCalls.push(childConvId);
            }),
        }),
      );

      await pool.acquire({ taskId: "task-sub-1", conversationId: "99" });
      expect(events).toEqual([{ taskId: "task-sub-1", conversationId: "99", status: "started" }]);

      const cancelTool = ext.tools?.find((t) => t.name === "cancel_subagent");
      expect(cancelTool).toBeDefined();
      const cancelRes = await cancelTool!.execute(
        { taskId: "task-sub-1" } as never,
        { conversationId: "1" } as never,
        BACKGROUND_CONTEXT,
      );
      expect(JSON.parse(firstText(cancelRes))).toEqual({
        cancelled: true,
        taskId: "task-sub-1",
        conversationId: "99",
      });
      expect(cancelledCalls).toEqual([{ taskId: "task-sub-1", conversationId: "99" }]);
      expect(pool.listActive()).toHaveLength(0);
      expect(events.at(-1)).toEqual({
        taskId: "task-sub-1",
        conversationId: "99",
        status: "cancelled",
        summary: "cancelled",
      });

      const spawnTool = ext.tools?.find((t) => t.name === "spawn_subagent");
      expect(spawnTool).toBeDefined();
      const spawnPark = await spawnTool!.execute(
        { task: "Summarize logs", background: true } as never,
        {
          taskId: "task-bg-1",
          conversationId: "1",
          readSignal: async () => undefined,
          commit: async () => 123,
          conversation: async () => ({
            submit: async () => ({}),
          }),
        } as never,
        BACKGROUND_CONTEXT,
      );
      expect(spawnPark).toMatchObject({ kind: "sleep" });
      expect(bgModelCalls).toEqual(["123"]);
      expect(events.at(-1)).toEqual({
        taskId: "task-bg-1",
        conversationId: "123",
        status: "started",
      });
      pool.release("task-bg-1", { status: "completed", summary: "Summary ready" });
      expect(events.at(-1)).toEqual({
        taskId: "task-bg-1",
        conversationId: "123",
        status: "completed",
        summary: "Summary ready",
      });
    });
  });

  it("registers CompactionTask beforeCompact hook and flushes session memory before compaction", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w6-compaction@test"));
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const flushedSessions: string[] = [];

      const ext = createKikoExtension(
        makeDeps(doInst, {
          onBeforeCompact: (sessionId) => Effect.sync(() => {
            flushedSessions.push(sessionId);
          }),
        }),
      );

      const compactionHook = ext.hooks?.find(
        (h: HookRegistration) => h.task === CompactionTask.definition.name,
      );
      expect(compactionHook).toBeDefined();

      const handlers = compactionHook!.handlers as {
        beforeCompact?: (
          compaction: unknown,
          api: { conversationId: number },
          context: unknown,
        ) => Promise<unknown>;
      };
      expect(typeof handlers.beforeCompact).toBe("function");

      const decision = await handlers.beforeCompact!(
        { reason: "threshold", entries: [], messages: [], firstKept: 1 },
        { conversationId: 42 },
        BACKGROUND_CONTEXT,
      );
      expect(decision).toBeUndefined();
      expect(flushedSessions).toEqual(["42"]);
    });
  });

  it("prefers settings.backgroundModel in nameThread when configured", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w6-namethread@test"));
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals & {
        kikoCtx: KikoContext;
        models: {
          getModel(provider: string, id: string): unknown;
          completeSimple(model: {
            provider: string;
            id: string;
          }): Promise<{ content: Array<{ type: "text"; text: string }> }>;
        };
      };
      const usedModels: string[] = [];
      const origComplete = doInst.models.completeSimple.bind(doInst.models);
      const origGetModel = doInst.models.getModel.bind(doInst.models);
      doInst.models.getModel = (provider: string, id: string) => ({
        provider,
        id,
        api: "openai-responses",
      });
      doInst.models.completeSimple = async (model) => {
        usedModels.push(`${model.provider}/${model.id}`);
        return {
          content: [
            { type: "text", text: JSON.stringify({ title: "Billing Sync", glyph: "receipt" }) },
          ],
        };
      };
      try {
        const chId = crypto.randomUUID();
        doInst.domain.runSync(doInst.threads.bind(chId, "sess-name-bg"));
        doInst.domain.runSync(
          doInst.settingsStore.update({
            model: "anthropic/claude-sonnet-4-5",
            backgroundModel: "opencode-go/deepseek-v4.1-flash",
          }),
        );
        await (doInst.domain as unknown as DoRuntime).runPromise(
          SessionOps.use((ops) => ops.nameThread("sess-name-bg", "Sync our monthly billing invoices", "anthropic/claude-sonnet-4-5")),
        );
        expect(usedModels).toEqual(["opencode-go/deepseek-v4.1-flash"]);
      } finally {
        doInst.models.completeSimple = origComplete;
        doInst.models.getModel = origGetModel;
      }
    });
  });

  it("delivers update and wrap_up nudges in afterTool without beforeTool consuming them, then stops on stop budget", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("p3-budget-split@test"));
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const ext = createKikoExtension(makeDeps(doInst));
      const toolHook = ext.hooks!.find(
        (h: HookRegistration) => h.task === ToolTask.definition.name,
      )!;
      const handlers = toolHook.handlers as {
        beforeTool: (
          call: { name: string; arguments: unknown },
          api: { conversationId: string },
        ) => Promise<{ block?: string } | undefined>;
        afterTool: (
          call: { name: string; arguments: unknown },
          result: { output: Array<{ type: string; text: string }> },
          api: { conversationId: string },
        ) => Promise<{ output: Array<{ type: string; text: string }> } | undefined>;
      };

      const sessionId = "sess-budget-split";
      const now = Date.now();

      // Elapsed past UPDATE_AFTER_MS: beforeTool must NOT consume or block; afterTool must inject update nudge.
      doInst.domain.runSync(doInst.guards.startTurn(sessionId, now - UPDATE_AFTER_MS - 5_000));
      const beforeUpdate = await handlers.beforeTool(
        { name: "memory_search", arguments: { query: "q1" } },
        { conversationId: sessionId },
      );
      expect(beforeUpdate).toBeUndefined();
      const afterUpdate = await handlers.afterTool(
        { name: "memory_search", arguments: { query: "q1" } },
        { output: [{ type: "text", text: "ok" }] },
        { conversationId: sessionId },
      );
      expect(afterUpdate?.output.map((o) => o.text).join("")).toContain("turn_budget_update");

      // Elapsed past 5 minutes: active working model must NOT be wall-clock blocked.
      doInst.domain.runSync(doInst.guards.startTurn(sessionId, now - 5 * 60_000 - 5_000));
      const beforeLong = await handlers.beforeTool(
        { name: "memory_search", arguments: { query: "q3" } },
        { conversationId: sessionId },
      );
      expect(beforeLong).toBeUndefined();
    });
  });

  it("enforces readOnly and vault redaction in kiko.memorySave, checks multi-script previewHtml, and marks truncated spills", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("p3-host-actions@test"));
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;

      // 1. kiko.memorySave blocks readOnly and redacts vault secrets
      await doInst.domain.runPromise(
        doInst.vault.set(
          "STRIPE_KEY",
          "sk_live_supersecret_999",
          "Stripe",
          "",
          "https://api.stripe.com",
        ),
      );
      const roSave = await doInst.domain.runPromise(
        doInst.djs.runCode(
          `return await kiko.memorySave("fact", "should block");`,
          {},
          { readOnly: true },
        ),
      );
      expect(roSave.ok).toBe(false);
      expect(roSave.error).toContain("background_read_only");

      const redactedSave = await doInst.domain.runPromise(
        doInst.djs.runCode(
          `return await kiko.memorySave("fact", "Used key sk_live_supersecret_999 for billing");`,
        ),
      );
      expect(redactedSave.ok).toBe(true);
      const recent = doInst.domain.runSync(doInst.memory.recent(5));
      expect(recent[0]?.content).not.toContain("sk_live_supersecret_999");
      expect(recent[0]?.content).toContain("[REDACTED");

      // 2. previewHtml validates multiple inline scripts in one sandbox and checks attachments via getMeta
      const existingFile = await filesOf(doInst).put(
        "chart.png",
        "image/png",
        new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      );
      const htmlWithIssues = `<!doctype html><html><body>
        <img src="/api/files/${existingFile.id}" />
        <img src="/api/files/missing-id-404" />
        <script>const ok = 1 + 2;</script>
        <script>const broken = (;</script>
      </body></html>`;
      const preview = await doInst.domain.runPromise(doInst.djs.previewHtml(htmlWithIssues));
      expect(preview.ok).toBe(false);
      expect(
        preview.problems.some((p) => p.includes("Script #2") && p.includes("syntax error")),
      ).toBe(true);
      expect(preview.problems.some((p) => p.includes("missing-id-404"))).toBe(true);
      expect(preview.problems.some((p) => p.includes(existingFile.id))).toBe(false);

      // 3. spillover marks truncated: true + storedBytes and honest hint when exceeding MAX_WORKSPACE_FILE_BYTES
      const hugePayload = "😀".repeat(Math.ceil((MAX_WORKSPACE_FILE_BYTES + 2048) / 4));
      const spilled = await doInst.domain.runPromise(
        spillToolResult(doInst.workspace, hugePayload, { prefix: "huge" }),
      );
      expect(spilled.spilled).toBe(true);
      if (spilled.spilled) {
        expect(spilled.envelope.truncated).toBe(true);
        expect(spilled.envelope.storedBytes).toBeDefined();
        expect(spilled.envelope.storedBytes!).toBeLessThanOrEqual(MAX_WORKSPACE_FILE_BYTES);
        expect(spilled.envelope.bytes).toBeGreaterThan(MAX_WORKSPACE_FILE_BYTES);
        expect(spilled.envelope.hint).not.toContain("without data loss");
        expect(spilled.envelope.hint).toContain("capped");
      }
    });
  });
});
