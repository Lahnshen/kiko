import { kikoToolsDeps, type KikoContext } from "../src/do/context.js";
import type { Plugins } from "../src/mcp/Plugins.js";
import * as Effect from "effect/Effect";
import { env, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ToolTask, type Extension, type HookRegistration } from "@earendil-works/pi-durable";
import { compile, type JsonSchema } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import { TOOL_SENTENCES } from "@kiko/protocol/work-log/sentences";
import type { Threads } from "../src/channels/Threads.js";
import type { Djs } from "../src/runtime/Djs.js";
import type { Tasks } from "../src/storage/Tasks.js";
import type { TockDO } from "../src/do/index.js";
import type { Mcp } from "../src/mcp/Mcp.js";
import type { Memory } from "../src/memory/Memory.js";
import type { Skills } from "../src/memory/Skills.js";
import type { Files } from "../src/files/Files.js";
import type { Settings } from "../src/storage/Settings.js";
import type { DomainRuntime } from "./support/domain.js";
import type { Surfaces } from "../src/storage/Surfaces.js";
import type { Visuals } from "../src/storage/Visuals.js";
import type { Workspace } from "../src/files/Workspace.js";
import type { Guards } from "../src/runtime/Guards.js";
import { isBackgroundReadOnlyViolation } from "../src/runtime/resilience.js";
import {
  SPILLOVER_PRUNE_EVERY,
  SPILLOVER_SCRATCH_TTL_MS,
  spillToolResult,
  type SpilledToolEnvelope,
} from "../src/runtime/spillover.js";
import type { Subagents } from "../src/runtime/Subagents.js";
import { createKikoExtension, type KikoToolsDeps } from "../src/runtime/tools/index.js";
import type { Pipelines } from "../src/automation/Pipelines.js";
import type { Routines } from "../src/automation/Routines.js";
import type { Vault } from "../src/storage/Vault.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import type { Webhooks } from "../src/automation/Webhooks.js";
import { workspaceOf } from "./support/domain.js";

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
  djs: Djs["Service"];
  threads: Threads["Service"];
  pipelines: Pipelines["Service"];
  webhooks: Webhooks["Service"];
}

function makeDeps(
  instance: TockDO,
  overrides: Partial<KikoToolsDeps> = {},
): KikoToolsDeps {
  const doInst = instance as unknown as DOInternals;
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
    runPipeline: () => Effect.sync(() => {
      throw new Error("unused");
    }),
    onSurfaceUpdated: () => Effect.void,
    onTaskUpdated: () => Effect.void,
    notifyOwner: () => Effect.sync(() => ({ delivered: true, queued: false, urgency: "normal" })),
    scheduleFollowup: (when, note, sid) => Effect.promise(() => instance.scheduleFollowup(when, note, sid)),
    listFollowups: (sid) => Effect.promise(() => instance.listFollowups(sid)),
    cancelFollowup: (scheduleId) => Effect.promise(() => instance.cancelFollowup(scheduleId)),
    listWebhooks: () => Effect.promise(() => instance.listWebhooks()),
    upsertWebhook: (input) => Effect.promise(() => instance.upsertWebhook(input)),
    deleteWebhook: (id) => Effect.promise(() => instance.deleteWebhook(id)),
    listWebhookErrors: (hookId, limit) => Effect.promise(() => instance.listWebhookErrors(hookId, limit)),
    onAsk: () => Effect.void,
    describeMention: () => Effect.succeed(null),
    ...overrides,
  };
}

function firstText(res: unknown): string {
  const output = (res as { output?: Array<{ type: string; text?: string }> }).output;
  return output?.[0]?.text ?? "";
}

async function callTool(
  ext: Extension,
  name: string,
  args: Record<string, unknown>,
  conversationId: string,
) {
  const tool = ext.tools?.find((t) => t.name === name);
  if (!tool) throw new Error(`missing_tool:${name}`);
  const validator = compile(tool.parameters as JsonSchema);
  const parsed = validator.validate(args);
  if (!parsed.ok) {
    throw new Error(`schema_rejected:${name}:${JSON.stringify(parsed.errors)}`);
  }
  const api = { conversationId } as unknown as Parameters<typeof tool.execute>[1];
  return tool.execute(parsed.value, api, BACKGROUND_CONTEXT);
}

describe("Wave 3 W11: tool spillover, webhook/followup tools, and workspace upgrade", () => {
  it("passes <=50 KiB tool outputs unchanged and spills >50 KiB JSON arrays with 0-loss djs aggregation", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w11-spillover-mcp@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const smallPayload = { ok: true, count: 2, items: [{ id: 1, amount: 10 }, { id: 2, amount: 20 }] };
      const largeRows = Array.from({ length: 360 }, (_, i) => ({
        id: `row-${i + 1}`,
        category: i % 3 === 0 ? "infra" : i % 3 === 1 ? "billing" : "support",
        amount: (i + 1) * 10,
        notes: `Detailed telemetry payload record #${i + 1} with deterministic padding ${"x".repeat(80)}`,
      }));
      const rawLargeBytes = new TextEncoder().encode(JSON.stringify(largeRows)).byteLength;
      expect(rawLargeBytes).toBeGreaterThan(55_000);

      let mode: "small" | "large-array" | "large-object" | "large-text" = "small";
      const mutableMcp = doInst.mcp as { -readonly [K in keyof typeof doInst.mcp]: (typeof doInst.mcp)[K] };
      const origCallTool = mutableMcp.callTool;
      const fakeCall = async () => {
        if (mode === "small") return smallPayload;
        if (mode === "large-array") return largeRows;
        if (mode === "large-object") {
          return {
            nextCursor: "cur-99",
            items: largeRows,
            messages: Array.from({ length: 12 }, (_, idx) => ({ id: idx, body: "msg" })),
          };
        }
        return Array.from({ length: 2_100 }, (_, idx) => `line-${idx + 1}: ${"a".repeat(20)}`).join("\n");
      };
      mutableMcp.callTool = () => Effect.promise(fakeCall);

      try {
        const ext = createKikoExtension(makeDeps(instance));

        mode = "small";
        const smallRes = await callTool(ext, "mcp_call", { server: "crm", tool: "list_small", args: {} }, "sess-spill");
        expect(JSON.parse(firstText(smallRes))).toEqual(smallPayload);

        mode = "large-array";
        const spilledRes = await callTool(ext, "mcp_call", { server: "crm", tool: "list_rows", args: {} }, "sess-spill");
        const envJson = JSON.parse(firstText(spilledRes)) as SpilledToolEnvelope;
        expect(envJson.spilled).toBe(true);
        expect(envJson.path).toMatch(/^\/workspace\/\.scratch\/mcp-crm-list_rows-[a-f0-9]+\.json$/);
        expect(envJson.bytes).toBe(rawLargeBytes);
        expect(envJson.format).toBe("json");
        expect(envJson.totalItems).toBe(360);
        expect(envJson.shape).toContain("id");
        expect(envJson.shape).toContain("category");
        expect(envJson.shape).toContain("amount");
        expect(Array.isArray(envJson.preview)).toBe(true);
        expect((envJson.preview as unknown[]).length).toBe(8);
        expect(envJson.hint).toContain("kiko.fsRead(path)");

        const djsRun = await callTool(
          ext,
          "codemode",
          {
            code: `
              const raw = await kiko.fsRead(path);
              const rows = JSON.parse(raw);
              const infra = rows.filter((r) => r.category === "infra");
              const total = rows.reduce((sum, r) => sum + r.amount, 0);
              return { count: rows.length, infraCount: infra.length, total };
            `,
            params: { path: envJson.path },
          },
          "sess-spill",
        );
        expect(djsRun).not.toMatchObject({ isError: true });
        const expectedTotal = largeRows.reduce((sum, r) => sum + r.amount, 0);
        expect(JSON.parse(firstText(djsRun))).toEqual({
          count: 360,
          infraCount: 120,
          total: expectedTotal,
        });

        mode = "large-object";
        const objSpillRes = await callTool(
          ext,
          "mcp_call",
          { server: "crm", tool: "list_wrapped", args: {} },
          "sess-spill",
        );
        const objEnv = JSON.parse(firstText(objSpillRes)) as SpilledToolEnvelope;
        expect(objEnv.spilled).toBe(true);
        expect(objEnv.format).toBe("json");
        expect(objEnv.totalItems).toBe(360);
        expect(objEnv.shape).toContain("nextCursor");
        expect(objEnv.shape).toContain("items[360]");
        expect(objEnv.shape).toContain("messages[12]");
        const objPreview = objEnv.preview as { nextCursor: string; items: unknown[]; messages: string };
        expect(objPreview.nextCursor).toBe("cur-99");
        expect(objPreview.items).toHaveLength(8);
        expect(objPreview.messages).toBe("[Array(12)]");

        mode = "large-text";
        const textSpillRes = await callTool(ext, "mcp_call", { server: "logs", tool: "tail", args: {} }, "sess-spill");
        const textEnv = JSON.parse(firstText(textSpillRes)) as SpilledToolEnvelope;
        expect(textEnv.spilled).toBe(true);
        expect(textEnv.format).toBe("text");
        expect(textEnv.path).toMatch(/\.txt$/);
        expect(textEnv.shape).toContain("2100 lines");
        expect(typeof textEnv.preview).toBe("string");
        expect((textEnv.preview as string).length).toBe(2_000);
      } finally {
        mutableMcp.callTool = origCallTool;
      }
    });
  });

  it("spills large http_request responses (>50 KiB) without blind slicing and keeps medium responses inline", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w11-spillover-http@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const bigItems = Array.from({ length: 600 }, (_, idx) => ({
        id: idx + 1,
        title: `Issue #${idx + 1} ${"z".repeat(70)}`,
      }));
      const bigBody = JSON.stringify(bigItems);
      expect(new TextEncoder().encode(bigBody).byteLength).toBeGreaterThan(55_000);

      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/small")) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(bigBody, { status: 200 });
      }) as typeof fetch;

      try {
        const ext = createKikoExtension(makeDeps(instance));

        const smallRes = await callTool(
          ext,
          "http_request",
          { method: "GET", url: "https://api.example.test/small" },
          "sess-http",
        );
        const smallParsed = JSON.parse(firstText(smallRes)) as { status: number; body: string; spilled?: boolean };
        expect(smallParsed.status).toBe(200);
        expect(smallParsed.spilled).toBeUndefined();
        expect(JSON.parse(smallParsed.body)).toEqual({ ok: true });

        const bigRes = await callTool(
          ext,
          "http_request",
          { method: "GET", url: "https://api.example.test/big" },
          "sess-http",
        );
        const bigParsed = JSON.parse(firstText(bigRes)) as SpilledToolEnvelope & { status: number; ok: boolean };
        expect(bigParsed.status).toBe(200);
        expect(bigParsed.ok).toBe(true);
        expect(bigParsed.spilled).toBe(true);
        expect(bigParsed.totalItems).toBe(600);
        const fullRaw = await doInst.domain.runPromise(doInst.workspace.read(bigParsed.path));
        expect(fullRaw).toBe(bigBody);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  it("prunes /workspace/.scratch files older than 24h automatically every 32 spills with zero idle alarms", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w11-scratch-prune@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const now = 1_750_000_000_000;
      const staleTs = now - SPILLOVER_SCRATCH_TTL_MS - 60_000;
      const freshTs = now - 60_000;

      workspaceOf(doInst).write("/workspace/.scratch/stale-old.json", "stale-data", {
        recordRevision: false,
        now: staleTs,
      });
      workspaceOf(doInst).write("/workspace/.scratch/fresh-keep.json", "fresh-data", {
        recordRevision: false,
        now: freshTs,
      });
      workspaceOf(doInst).write("/workspace/notes/permanent.md", "keep me forever", {
        now: staleTs,
      });

      const payload = "x".repeat(55_000);
      for (let i = 1; i < SPILLOVER_PRUNE_EVERY; i++) {
        await doInst.domain.runPromise(spillToolResult(doInst.workspace, payload, { prefix: "batch", now }));
      }
      expect(workspaceOf(doInst).read("/workspace/.scratch/stale-old.json")).toBe("stale-data");

      await doInst.domain.runPromise(spillToolResult(doInst.workspace, payload, { prefix: "batch", now }));

      expect(workspaceOf(doInst).read("/workspace/.scratch/stale-old.json")).toBeNull();
      expect(workspaceOf(doInst).read("/workspace/.scratch/fresh-keep.json")).toBe("fresh-data");
      expect(workspaceOf(doInst).read("/workspace/notes/permanent.md")).toBe("keep me forever");
    });
  });

  it("wires webhook tool end-to-end and enforces background read-only rules", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w11-webhook-tool@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const bgSessions = new Set<string>(["sess-bg"]);
      const ext = createKikoExtension(
        makeDeps(instance, {
          isBackgroundSession: (cid) => bgSessions.has(cid),
        }),
      );
      expect(ext.tools?.some((t) => t.name === "webhook")).toBe(true);
      expect(TOOL_SENTENCES.webhook).toBeDefined();

      const upsertedRes = await callTool(
        ext,
        "webhook",
        {
          action: "upsert",
          id: "github-ci",
          name: "GitHub CI",
          filterScript: "ci-filter",
          enabled: true,
        },
        "sess-interactive",
      );
      const upserted = JSON.parse(firstText(upsertedRes)) as { id: string; secretName: string; filterScript: string };
      expect(upserted.id).toBe("github-ci");
      expect(upserted.secretName).toBe("webhook_github-ci");
      expect(upserted.filterScript).toBe("ci-filter");

      const listRes = await callTool(ext, "webhook", { action: "list" }, "sess-interactive");
      const listed = JSON.parse(firstText(listRes)) as { webhooks: Array<{ id: string }> };
      expect(listed.webhooks.map((h) => h.id)).toContain("github-ci");

      doInst.domain.runSync(
        doInst.webhooks.recordError({
          hookId: "github-ci",
          deliveryId: "deliv-1",
          filterScript: "ci-filter",
          error: "filter_syntax_error",
        }),
      );
      const errRes = await callTool(
        ext,
        "webhook",
        { action: "errors", id: "github-ci", limit: 10 },
        "sess-interactive",
      );
      const errors = JSON.parse(firstText(errRes)) as { errors: Array<{ hookId: string; error: string }> };
      expect(errors.errors).toHaveLength(1);
      expect(errors.errors[0]?.error).toBe("filter_syntax_error");

      expect(await Effect.runPromise(isBackgroundReadOnlyViolation("webhook", { action: "list" }, () => Effect.succeed(true)))).toBeNull();
      expect(await Effect.runPromise(isBackgroundReadOnlyViolation("webhook", { action: "errors" }, () => Effect.succeed(true)))).toBeNull();
      expect(await Effect.runPromise(isBackgroundReadOnlyViolation("webhook", { action: "upsert", id: "x" }, () => Effect.succeed(true)))).toContain(
        "background_read_only",
      );
      expect(await Effect.runPromise(isBackgroundReadOnlyViolation("webhook", { action: "delete", id: "x" }, () => Effect.succeed(true)))).toContain(
        "background_read_only",
      );

      const toolHook = ext.hooks!.find((h: HookRegistration) => h.task === ToolTask.definition.name)!;
      const beforeTool = (
        toolHook.handlers as {
          beforeTool: (call: { name: string; arguments: unknown }, api: { conversationId: string }) => Promise<{ block?: string } | undefined>;
        }
      ).beforeTool;
      const bgBlocked = await beforeTool(
        { name: "webhook", arguments: { action: "delete", id: "github-ci" } },
        { conversationId: "sess-bg" },
      );
      expect(bgBlocked?.block).toContain("background_read_only");
      const bgAllowed = await beforeTool(
        { name: "webhook", arguments: { action: "list" } },
        { conversationId: "sess-bg" },
      );
      expect(bgAllowed).toBeUndefined();

      const delRes = await callTool(ext, "webhook", { action: "delete", id: "github-ci" }, "sess-interactive");
      expect(JSON.parse(firstText(delRes))).toEqual({ deleted: true, id: "github-ci" });
      const listAfter = JSON.parse(
        firstText(await callTool(ext, "webhook", { action: "list" }, "sess-interactive")),
      ) as { webhooks: unknown[] };
      expect(listAfter.webhooks).toHaveLength(0);
    });
  });

  it("supports schedule_followup with runAt, delaySeconds, list, and cancel", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w11-followup-tool@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const ext = createKikoExtension(makeDeps(instance));

      const futureIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      const scheduledByRunAt = await callTool(
        ext,
        "schedule_followup",
        { runAt: futureIso, note: "Check deployment status" },
        "sess-followup",
      );
      const id1 = (JSON.parse(firstText(scheduledByRunAt)) as { scheduleId: string }).scheduleId;
      expect(id1).toBeTruthy();

      const scheduledByDelay = await callTool(
        ext,
        "schedule_followup",
        { action: "schedule", delaySeconds: 600, note: "Ping vendor" },
        "sess-followup",
      );
      const id2 = (JSON.parse(firstText(scheduledByDelay)) as { scheduleId: string }).scheduleId;
      expect(id2).toBeTruthy();

      const listedRes = await callTool(ext, "schedule_followup", { action: "list" }, "sess-followup");
      const listed = JSON.parse(firstText(listedRes)) as {
        followups: Array<{ id: string; note: string; type: string }>;
      };
      expect(listed.followups.map((f) => f.id)).toContain(id1);
      expect(listed.followups.map((f) => f.id)).toContain(id2);
      expect(listed.followups.find((f) => f.id === id1)?.type).toBe("scheduled");
      expect(listed.followups.find((f) => f.id === id2)?.type).toBe("delayed");

      const cancelRes = await callTool(
        ext,
        "schedule_followup",
        { action: "cancel", scheduleId: id1 },
        "sess-followup",
      );
      expect(JSON.parse(firstText(cancelRes))).toEqual({ cancelled: true, scheduleId: id1 });

      const listedAfter = JSON.parse(
        firstText(await callTool(ext, "schedule_followup", { action: "list" }, "sess-followup")),
      ) as { followups: Array<{ id: string }> };
      expect(listedAfter.followups.map((f) => f.id)).not.toContain(id1);
      expect(listedAfter.followups.map((f) => f.id)).toContain(id2);

      await callTool(ext, "schedule_followup", { action: "cancel", scheduleId: id2 }, "sess-followup");
    });
  });

  it("upgrades workspace with whitespace-tolerant edit, grep, find, and diff revision history/rollback", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w11-workspace-upgrade@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const doInst = instance as unknown as DOInternals;
      const ws = workspaceOf(doInst);

      ws.write("/workspace/src/app.ts", "const a = 1;  \r\nconst b = 2;\t\r\nconst c = 3;\r\n");
      ws.edit("/workspace/src/app.ts", "const a = 1;\nconst b = 2;", "const a = 10;\nconst b = 20;");
      expect(ws.read("/workspace/src/app.ts")).toBe("const a = 10;\r\nconst b = 20;\r\nconst c = 3;\r\n");

      ws.write("/workspace/src/dup.ts", "foo  \nbar\nfoo\t\nbar\n");
      expect(() => ws.edit("/workspace/src/dup.ts", "foo\nbar", "baz\nqux")).toThrow("workspace_edit_ambiguous");
      expect(() => ws.edit("/workspace/src/dup.ts", "missing_line", "baz")).toThrow("workspace_edit_not_found");
      ws.edit("/workspace/src/dup.ts", "foo\nbar", "baz\nqux", true);
      expect(ws.read("/workspace/src/dup.ts")).toBe("baz\nqux\nbaz\nqux\n");

      ws.write("/workspace/docs/guide.md", "# Kiko Guide\nNeedle alpha\nNeedle beta\n");
      const grepHits = ws.grep("Needle (alpha|beta)", "/workspace/docs");
      expect(grepHits).toEqual([
        { path: "/workspace/docs/guide.md", line: 2, text: "Needle alpha" },
        { path: "/workspace/docs/guide.md", line: 3, text: "Needle beta" },
      ]);
      expect(ws.find("/workspace/src/*.ts").map((e) => e.path)).toEqual([
        "/workspace/src/app.ts",
        "/workspace/src/dup.ts",
      ]);

      const ext = createKikoExtension(makeDeps(instance));

      await callTool(ext, "file_write", { path: "/workspace/rev.txt", content: "v1\nline-a\n" }, "sess-ws");
      await callTool(ext, "file_write", { path: "/workspace/rev.txt", content: "v2\nline-b\n" }, "sess-ws");
      await callTool(ext, "file_write", { path: "/workspace/rev.txt", content: "v3\nline-c\n" }, "sess-ws");

      const histRes = await callTool(ext, "file_read", { path: "/workspace/rev.txt", history: true }, "sess-ws");
      const hist = JSON.parse(firstText(histRes)) as {
        path: string;
        revisions: Array<{ id: number; patchBytes: number }>;
      };
      expect(hist.path).toBe("/workspace/rev.txt");
      expect(hist.revisions).toHaveLength(2);
      const oldestRevId = hist.revisions[1]!.id;

      const rbRes = await callTool(
        ext,
        "file_write",
        { path: "/workspace/rev.txt", rollbackRevisionId: oldestRevId },
        "sess-ws",
      );
      expect(JSON.parse(firstText(rbRes))).toMatchObject({
        path: "/workspace/rev.txt",
        rolledBackTo: oldestRevId,
      });
      expect(ws.read("/workspace/rev.txt")).toBe("v1\nline-a\n");

      const toolGrepRes = await callTool(
        ext,
        "file_read",
        { grep: "Needle alpha", prefix: "/workspace/docs" },
        "sess-ws",
      );
      expect(JSON.parse(firstText(toolGrepRes)).matches).toHaveLength(1);

      const toolFindRes = await callTool(ext, "file_read", { find: "**/*.md" }, "sess-ws");
      expect((JSON.parse(firstText(toolFindRes)).workspace as Array<{ path: string }>).map((e) => e.path)).toContain(
        "/workspace/docs/guide.md",
      );

      for (let i = 0; i < 15; i++) {
        ws.write("/workspace/capped.txt", `version-${i}\n`);
      }
      expect(ws.history("/workspace/capped.txt")).toHaveLength(10);
    });
  });

  it("keeps total tool count <= 32 while preserving propose_plan, draft_message, and routine_upsert", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w11-tool-budget@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const ext = createKikoExtension(makeDeps(instance));
      const names = (ext.tools ?? []).map((t) => t.name);
      expect(names.length).toBeLessThanOrEqual(32);
      for (const required of [
        "webhook",
        "schedule_followup",
        "propose_plan",
        "draft_message",
        "routine_upsert",
        "file_read",
        "file_write",
        "mcp_call",
        "http_request",
      ]) {
        expect(names).toContain(required);
      }

      const listRes = await callTool(ext, "routine_upsert", { action: "list" }, "sess-routine");
      expect(Array.isArray(JSON.parse(firstText(listRes)))).toBe(true);
    });
  });
});
