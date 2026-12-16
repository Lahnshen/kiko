import { kikoToolsDeps, type KikoContext } from "../src/do/context.js";
import * as Effect from "effect/Effect";
import type { Plugins } from "../src/mcp/Plugins.js";
import { env, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Extension } from "@earendil-works/pi-durable";
import { compile, type JsonSchema } from "@earendil-works/pi-schema";
import { MAIN_THREAD_ID } from "@kiko/protocol";
import { describe, expect, it } from "vitest";
import type { Pipelines } from "../src/automation/Pipelines.js";
import type { Routines } from "../src/automation/Routines.js";
import type { Webhooks } from "../src/automation/Webhooks.js";
import type { Threads } from "../src/channels/Threads.js";
import type { TockDO } from "../src/do/index.js";
import type { Files } from "../src/files/Files.js";
import type { Workspace } from "../src/files/Workspace.js";
import { resolveWorkspacePath } from "../src/files/workspace-tree.js";
import type { Guards } from "../src/runtime/Guards.js";
import type { Mcp } from "../src/mcp/Mcp.js";
import type { Skills } from "../src/memory/Skills.js";
import type { Memory } from "../src/memory/Memory.js";
import type { Djs } from "../src/runtime/Djs.js";
import type { Subagents } from "../src/runtime/Subagents.js";
import { createKikoExtension, type KikoToolsDeps } from "../src/runtime/tools/index.js";
import type { WorkspaceUpdatedEvent } from "../src/runtime/tools/helpers.js";
import type { Vault } from "../src/storage/Vault.js";
import type { Settings } from "../src/storage/Settings.js";
import type { DomainRuntime } from "./support/domain.js";
import type { Surfaces } from "../src/storage/Surfaces.js";
import type { Tasks } from "../src/storage/Tasks.js";
import type { Visuals } from "../src/storage/Visuals.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { connect } from "./support/rpc.js";
import { workspaceOf, filesOf } from "./support/domain.js";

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

function makeDeps(instance: TockDO, overrides: Partial<KikoToolsDeps> = {}): KikoToolsDeps {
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

describe("Structured workspace tree filesystem", () => {
  it("resolves channel-scoped relative paths, explicit zones, and cross-channel paths cleanly", () => {
    expect(resolveWorkspacePath("hominin.html", "ch-test")).toBe("/workspace/channels/ch-test/hominin.html");
    expect(resolveWorkspacePath("drafts/v2.html", "ch-test")).toBe("/workspace/channels/ch-test/drafts/v2.html");
    expect(resolveWorkspacePath("notes.md", MAIN_THREAD_ID)).toBe("/workspace/channels/main/notes.md");
    expect(resolveWorkspacePath("notes.md", "main")).toBe("/workspace/channels/main/notes.md");
    expect(resolveWorkspacePath("notes.md")).toBe("/workspace/notes.md");

    expect(resolveWorkspacePath("/workspace/shared/brand.md", "ch-test")).toBe("/workspace/shared/brand.md");
    expect(resolveWorkspacePath("shared/brand.md", "ch-test")).toBe("/workspace/shared/brand.md");
    expect(resolveWorkspacePath("channels/ch-other/spec.md", "ch-test")).toBe("/workspace/channels/ch-other/spec.md");
    expect(resolveWorkspacePath(".scratch/tmp.json", "ch-test")).toBe("/workspace/.scratch/tmp.json");
    expect(resolveWorkspacePath("workspace/legacy.txt", "ch-test")).toBe("/workspace/legacy.txt");

    expect(() => resolveWorkspacePath("../escape.txt", "ch-test")).toThrow("workspace_path_invalid");
  });

  it("renders compact ASCII tree, hides .scratch unless prefixed, and supports atomic single-file & folder move", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("ws-tree-store@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const ws = workspaceOf(instance);
      ws.write("/workspace/channels/test/drafts/hominin.html", "x".repeat(28 * 1024));
      ws.write("/workspace/channels/test/drafts/notes.md", "v1\nline");
      ws.write("/workspace/channels/test/drafts/notes.md", "v2\nline");
      ws.write("/workspace/shared/brand.md", "# Brand\n");
      ws.writeScratch("/workspace/.scratch/spill-1.json", "{}");

      const fullTree = ws.tree();
      expect(fullTree).toContain("channels/");
      expect(fullTree).toContain("hominin.html (28 KB)");
      expect(fullTree).toContain("shared/");
      expect(fullTree).toContain("brand.md");
      expect(fullTree).not.toContain(".scratch");

      const channelTree = ws.tree("/workspace/channels/test");
      expect(channelTree).toBe(
        ["channels/test/", "  drafts/", "    hominin.html (28 KB)", "    notes.md (7 B)"].join("\n"),
      );

      const shallow = ws.tree("/workspace/channels/test", 1);
      expect(shallow).toContain("drafts/ (2 files)");

      const scratchTree = ws.tree("/workspace/.scratch");
      expect(scratchTree).toContain("spill-1.json");

      // Single file move preserves content and revision history
      const revBefore = ws.history("/workspace/channels/test/drafts/notes.md");
      expect(revBefore).toHaveLength(1);
      const singleMove = ws.move(
        "/workspace/channels/test/drafts/notes.md",
        "/workspace/channels/test/drafts/notes-renamed.md",
      );
      expect(singleMove.moved).toHaveLength(1);
      expect(ws.read("/workspace/channels/test/drafts/notes.md")).toBeNull();
      expect(ws.read("/workspace/channels/test/drafts/notes-renamed.md")).toBe("v2\nline");
      const revAfter = ws.history("/workspace/channels/test/drafts/notes-renamed.md");
      expect(revAfter).toHaveLength(1);
      ws.rollback("/workspace/channels/test/drafts/notes-renamed.md", revAfter[0]!.id);
      expect(ws.read("/workspace/channels/test/drafts/notes-renamed.md")).toBe("v1\nline");

      // Folder prefix move moves all files + revisions atomically
      const folderMove = ws.move("/workspace/channels/test/drafts", "/workspace/channels/test/published");
      expect(folderMove.moved).toHaveLength(2);
      expect(ws.list("/workspace/channels/test/drafts")).toHaveLength(0);
      expect(ws.read("/workspace/channels/test/published/hominin.html")).toHaveLength(28 * 1024);
      expect(ws.history("/workspace/channels/test/published/notes-renamed.md").length).toBeGreaterThanOrEqual(2);

      // Prevent moving folder into itself
      expect(() =>
        ws.move("/workspace/channels/test/published", "/workspace/channels/test/published/sub"),
      ).toThrow("workspace_move_into_self");
    });
  });

  it("supports channel-scoped file_read/file_write tools, cross-channel reads, workspace.updated events, and prompt mini-tree", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("ws-tree-tools@test")) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (instance) => {
      const updatedEvents: WorkspaceUpdatedEvent[] = [];
      const channels = new Map<string, string>([
        ["sess-a", "ch-alpha"],
        ["sess-b", "ch-beta"],
      ]);
      const ext = createKikoExtension(
        makeDeps(instance, {
          getChannelForSession: (cid) => Effect.sync(() => {
            const threadId = channels.get(cid);
            if (!threadId) return undefined;
            return {
              threadId,
              config: {
                brief: null,
                model: null,
                thinkingLevel: null,
                allowedMcp: null,
                allowedSkills: null,
                emailAlias: null,
              },
            };
          }),
          onWorkspaceUpdated: (ev) => Effect.sync(() => updatedEvents.push(ev)),
        }),
      );

      // Write bare relative file in channel alpha
      const writeRes = await callTool(
        ext,
        "file_write",
        { path: "drafts/report.md", content: "# Alpha Report\nhello" },
        "sess-a",
      );
      expect(JSON.parse(firstText(writeRes)).path).toBe("/workspace/channels/ch-alpha/drafts/report.md");

      // Cross-channel read from channel beta works
      const crossRead = await callTool(
        ext,
        "file_read",
        { path: "channels/ch-alpha/drafts/report.md" },
        "sess-b",
      );
      expect(firstText(crossRead)).toContain("# Alpha Report");

      // file_read tree mode
      const treeRes = await callTool(ext, "file_read", { tree: true }, "sess-a");
      expect(firstText(treeRes)).toContain("ch-alpha/");
      expect(firstText(treeRes)).toContain("report.md");

      // Move and delete via file_write
      await callTool(
        ext,
        "file_write",
        { path: "drafts/report.md", moveTo: "final/report.md" },
        "sess-a",
      );
      expect(firstText(await callTool(ext, "file_read", { path: "final/report.md" }, "sess-a"))).toContain(
        "# Alpha Report",
      );

      // Prompt active state section injects current channel mini-tree + layout note
      const activeSection = ext.sections?.find((s) => s.key === "kiko_active_state");
      expect(activeSection).toBeDefined();
      const promptText = await activeSection!.render(
        { conversationId: "sess-a" } as unknown as Parameters<NonNullable<typeof activeSection>["render"]>[0],
        BACKGROUND_CONTEXT,
      );
      expect(promptText).toContain("## Channel Workspace");
      expect(promptText).toContain("/workspace/channels/ch-alpha/");
      expect(promptText).toContain("/workspace/shared/");
      expect(promptText).toContain("report.md");

      await callTool(ext, "file_write", { path: "final/report.md", delete: true }, "sess-a");
      expect(JSON.parse(firstText(await callTool(ext, "file_read", { path: "final/report.md" }, "sess-a")))).toEqual({
        error: "not_found",
        path: "/workspace/channels/ch-alpha/final/report.md",
      });

      expect(updatedEvents.map((e) => e.action)).toEqual(["write", "move", "delete"]);
      expect(updatedEvents[1]).toMatchObject({
        path: "/workspace/channels/ch-alpha/drafts/report.md",
        toPath: "/workspace/channels/ch-alpha/final/report.md",
        channelId: "ch-alpha",
      });
    });
  });

  it("handles workspace.list, workspace.read, workspace.rollback, workspace.delete, workspace.search, and workspace.updated over RPC", async () => {
    const kiko = await connect("ws-tree-rpc@test");
    try {
      const created = await kiko.call("session.create", { title: "Research" });
      const channelId = created.id;

      // Write two revisions via workspace.write RPC
      await kiko.call("workspace.write", {
        path: `/workspace/channels/${channelId}/notes/spec.md`,
        content: "# Spec v1\nQuantum telescope design",
      });
      await kiko.call("workspace.write", {
        path: `/workspace/channels/${channelId}/notes/spec.md`,
        content: "# Spec v2\nQuantum telescope design updated",
      });
      await kiko.call("workspace.write", {
        path: "/workspace/shared/glossary.md",
        content: "Glossary: photonics and interferometry",
      });

      // Seed a scratch file and stored files (one duplicate name in same channel, one unique PDF/text)
      await runInDurableObject(kiko.stub, async (instance) => {
        const doInst = instance as unknown as DOInternals;
        workspaceOf(doInst).writeScratch("/workspace/.scratch/temp.json", '{"quantum": true}');
        await filesOf(doInst).put(
          "spec.md",
          "text/markdown",
          new TextEncoder().encode("# Spec v2\nQuantum telescope design updated"),
          channelId,
        );
        await filesOf(doInst).put(
          "telemetry.txt",
          "text/plain",
          new TextEncoder().encode("Quantum sensor calibration log"),
          channelId,
        );
      });

      // workspace.list hides .scratch by default, includes with includeScratch: true
      const listed = await kiko.call("workspace.list", {});
      expect(listed.files.map((f) => f.path)).toEqual([
        `/workspace/channels/${channelId}/notes/spec.md`,
        "/workspace/shared/glossary.md",
      ]);
      const withScratch = await kiko.call("workspace.list", { includeScratch: true });
      expect(withScratch.files.some((f) => f.path === "/workspace/.scratch/temp.json")).toBe(true);

      // workspace.read with includeHistory returns metadata + revisions
      const readRes = await kiko.call("workspace.read", {
        path: `/workspace/channels/${channelId}/notes/spec.md`,
        includeHistory: true,
      });
      expect(readRes.content).toContain("Spec v2");
      expect(readRes.size).toBeGreaterThan(0);
      expect(readRes.updatedAt).toBeGreaterThan(0);
      expect(readRes.revisions).toHaveLength(1);

      // workspace.search returns deduplicated hits across BOTH workspace & tock_files_fts
      const searched = await kiko.call("workspace.search", { query: "Quantum", limit: 20 });
      const specHits = searched.hits.filter((h) => h.name === "spec.md");
      expect(specHits).toHaveLength(1);
      expect(specHits[0]?.source).toBe("workspace");
      expect(specHits[0]?.channelId).toBe(channelId);
      expect(specHits[0]?.folder).toBe(`channels/${channelId}/notes`);

      const fileHit = searched.hits.find((h) => h.name === "telemetry.txt");
      expect(fileHit).toBeDefined();
      expect(fileHit?.source).toBe("file");
      expect(fileHit?.channelId).toBe(channelId);

      // workspace.rollback restores v1 and emits workspace.updated
      const rolled = await kiko.call("workspace.rollback", {
        path: `/workspace/channels/${channelId}/notes/spec.md`,
        revisionId: readRes.revisions![0]!.id,
      });
      expect(rolled.content).toContain("Spec v1");

      // workspace.delete removes file and emits workspace.updated
      const del = await kiko.call("workspace.delete", { path: "/workspace/shared/glossary.md" });
      expect(del.deleted).toBe(true);

      const deleteEvent = await kiko.until(
        () =>
          kiko.events.find(
            (ev) =>
              ev.event === "workspace.updated" &&
              ev.payload.action === "delete" &&
              ev.payload.path === "/workspace/shared/glossary.md",
          ),
        "workspace.updated delete event",
      );
      expect(deleteEvent.event).toBe("workspace.updated");
    } finally {
      kiko.close();
    }
  });
});
