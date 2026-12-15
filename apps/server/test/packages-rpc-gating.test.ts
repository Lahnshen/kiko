import { runInDurableObject } from "cloudflare:test";
import type { PackageId } from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { Routines } from "../src/automation/Routines.js";
import type { TockDO } from "../src/do/index.js";
import { hasSafeModeSocket } from "../src/do/session-package-loop.js";
import { Workspace } from "../src/files/Workspace.js";
import { Mcp } from "../src/mcp/Mcp.js";
import { Memory } from "../src/memory/Memory.js";
import { Skills } from "../src/memory/Skills.js";
import { Subagents } from "../src/runtime/Subagents.js";
import { Surfaces } from "../src/storage/Surfaces.js";
import { Tasks } from "../src/storage/Tasks.js";
import { connect, until } from "./support/rpc.js";

async function expectPackageDisabled(
  packageId: PackageId,
  run: () => Promise<{ code: string; message: string }>,
): Promise<void> {
  const err = await run();
  expect(err.code).toBe("package_disabled");
  expect(err.message).toBe(`package_disabled:${packageId}`);
}

describe("P3-2: Backend In-Box DO RPC Handler Gating", () => {
  it("allows every non-kernel DO RPC normally with negligible latency when In-Box packages are enabled", async () => {
    const kiko = await connect("p3-2-default-enabled@test");
    try {
      const t0 = performance.now();
      const mem = (await kiko.call("memory.get", {})) as { readonly core: { readonly content: string } };
      expect(mem.core).toBeDefined();
      expect(Array.isArray(await kiko.call("notes.list", {}))).toBe(true);
      expect(Array.isArray(await kiko.call("vault.list", {}))).toBe(true);
      expect(Array.isArray(await kiko.call("file.list", {}))).toBe(true);
      const ws = await kiko.call("workspace.list", {});
      expect(Array.isArray(ws.files)).toBe(true);
      expect(Array.isArray(await kiko.call("skill.list", {}))).toBe(true);
      expect(Array.isArray(await kiko.call("mcp.list", {}))).toBe(true);
      expect(Array.isArray(await kiko.call("catalog.sources.list", {}))).toBe(true);
      expect(Array.isArray(await kiko.call("plugin.list", {}))).toBe(true);
      const subs = await kiko.call("subagent.list", {});
      expect(subs.subagents).toEqual([]);
      expect(Array.isArray(await kiko.call("routine.list", {}))).toBe(true);
      expect(Array.isArray(await kiko.call("pipeline.list", {}))).toBe(true);
      expect(Array.isArray(await kiko.call("notifications.list", {}))).toBe(true);
      const surfaces = (await kiko.call("surface.list", {})) as { readonly surfaces: readonly unknown[] };
      expect(Array.isArray(surfaces.surfaces)).toBe(true);
      const tasks = (await kiko.call("task.list", {})) as { readonly tasks: readonly unknown[] };
      expect(Array.isArray(tasks.tasks)).toBe(true);
      const delivs = (await kiko.call("deliverable.list", {})) as { readonly deliverables: readonly unknown[] };
      expect(Array.isArray(delivs.deliverables)).toBe(true);
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(2000);
    } finally {
      kiko.close();
    }
  });

  it("rejects disabled In-Box RPCs with package_disabled:<id>, preserves SQLite data, and restores immediately on re-enable", async () => {
    const kiko = await connect("p3-2-global-toggle@test");
    try {
      // Seed real SQLite rows across every In-Box domain
      const seeded = await runInDurableObject(kiko.stub as DurableObjectStub<TockDO>, async (instance) =>
        instance.domain.runPromise(
          Effect.gen(function* () {
            const memory = yield* Memory;
            const workspace = yield* Workspace;
            const skills = yield* Skills;
            const mcp = yield* Mcp;
            const subagents = yield* Subagents;
            const routines = yield* Routines;
            const surfaces = yield* Surfaces;
            const tasks = yield* Tasks;

            yield* memory.applyBatch({ coreContent: "PRESERVED_CORE_MEMORY" });
            yield* workspace.write("/workspace/shared/keep.md", "PRESERVED_WORKSPACE_FILE");
            yield* skills.upsert({ name: "preserved-skill", description: "Keep me", bodyMd: "# Keep" });
            yield* mcp.upsertServer("preserved-mcp", "https://mcp.example.test/sse", {}, "headers");
            yield* subagents.acquire({
              taskId: "sub-task-1",
              conversationId: "conv-sub-1",
              parentThreadId: "ch-parent",
              childThreadId: "ch-child",
              title: "Preserved subagent",
              prompt: "Analyze",
            });
            const routine = yield* routines.upsert({
              name: "Preserved Routine",
              prompt: "Check status",
              scheduleType: "interval",
              schedule: "3600",
              checkScript: null,
              quietIfUnchanged: false,
              enabled: true,
            });
            const surfaceRes = yield* surfaces.upsertVisual({
              id: "surf-preserved",
              channelId: "ch-parent",
              title: "Preserved Surface",
              code: `root = AnimatedMetric("Preserved", 1, "", "")`,
            });
            const task = yield* tasks.propose({
              title: "Preserved Task",
              channelId: "ch-parent",
            });
            return {
              routineId: routine.id,
              surfaceId: surfaceRes.ok ? surfaceRes.surface.id : "surf-preserved",
              taskId: task.id,
            };
          }),
        ),
      );
      await kiko.call("vault.set", { name: "preserved_secret", value: "s3cr3t" });

      // 1. @tock/memory -> memory.*, notes.*, vault.*
      await kiko.call("package.toggle", { id: "@tock/memory", enabled: false });
      await expectPackageDisabled("@tock/memory", () => kiko.fails("memory.get", {}));
      await expectPackageDisabled("@tock/memory", () => kiko.fails("memory.topics", {}));
      await expectPackageDisabled("@tock/memory", () => kiko.fails("memory.search", { query: "PRESERVED" }));
      await expectPackageDisabled("@tock/memory", () => kiko.fails("notes.list", {}));
      await expectPackageDisabled("@tock/memory", () => kiko.fails("vault.list", {}));

      const coreWhileOff = await runInDurableObject(kiko.stub as DurableObjectStub<TockDO>, (instance) =>
        instance.domain.runPromise(Memory.use((m) => m.getCore())),
      );
      expect(coreWhileOff.content).toContain("PRESERVED_CORE_MEMORY");

      await kiko.call("package.toggle", { id: "@tock/memory", enabled: true });
      const memBack = (await kiko.call("memory.get", {})) as { readonly core: { readonly content: string } };
      expect(memBack.core.content).toContain("PRESERVED_CORE_MEMORY");
      const vaultBack = (await kiko.call("vault.list", {})) as readonly { readonly name: string }[];
      expect(vaultBack.some((s) => s.name === "preserved_secret")).toBe(true);

      // 2. @tock/files -> file.*, workspace.*, skill.*
      await kiko.call("package.toggle", { id: "@tock/files", enabled: false });
      await expectPackageDisabled("@tock/files", () => kiko.fails("file.list", {}));
      await expectPackageDisabled("@tock/files", () => kiko.fails("workspace.list", {}));
      await expectPackageDisabled("@tock/files", () =>
        kiko.fails("workspace.read", { path: "/workspace/shared/keep.md" }),
      );
      await expectPackageDisabled("@tock/files", () =>
        kiko.fails("workspace.write", { path: "/workspace/shared/new.md", content: "blocked" }),
      );
      await expectPackageDisabled("@tock/files", () => kiko.fails("skill.list", {}));
      await expectPackageDisabled("@tock/files", () =>
        kiko.fails("skill.delete", { name: "preserved-skill" }),
      );

      await kiko.call("package.toggle", { id: "@tock/files", enabled: true });
      const wsRead = await kiko.call("workspace.read", { path: "/workspace/shared/keep.md" });
      expect(wsRead.content).toBe("PRESERVED_WORKSPACE_FILE");
      const skillsBack = await kiko.call("skill.list", {});
      expect(skillsBack.some((s) => s.name === "preserved-skill")).toBe(true);

      // 3. @tock/mcp -> mcp.*, catalog.*, plugin.*
      await kiko.call("package.toggle", { id: "@tock/mcp", enabled: false });
      await expectPackageDisabled("@tock/mcp", () => kiko.fails("mcp.list", {}));
      await expectPackageDisabled("@tock/mcp", () =>
        kiko.fails("mcp.delete", { idOrName: "preserved-mcp" }),
      );
      await expectPackageDisabled("@tock/mcp", () => kiko.fails("catalog.sources.list", {}));
      await expectPackageDisabled("@tock/mcp", () => kiko.fails("plugin.list", {}));

      await kiko.call("package.toggle", { id: "@tock/mcp", enabled: true });
      const mcpBack = await kiko.call("mcp.list", {});
      expect(mcpBack.some((s) => s.name === "preserved-mcp")).toBe(true);

      // 4. @tock/subagents -> subagent.*
      await kiko.call("package.toggle", { id: "@tock/subagents", enabled: false });
      await expectPackageDisabled("@tock/subagents", () =>
        kiko.fails("subagent.list", { parentThreadId: "ch-parent" }),
      );
      await expectPackageDisabled("@tock/subagents", () =>
        kiko.fails("subagent.stop", { taskId: "sub-task-1" }),
      );
      await expectPackageDisabled("@tock/subagents", () =>
        kiko.fails("subagent.stopAll", { parentThreadId: "ch-parent" }),
      );

      await kiko.call("package.toggle", { id: "@tock/subagents", enabled: true });
      const subsBack = await kiko.call("subagent.list", { parentThreadId: "ch-parent" });
      expect(subsBack.subagents.some((s) => s.taskId === "sub-task-1")).toBe(true);

      // 5. @tock/routines -> routine.*, pipeline.*, push.*, notifications.*, proactive.sync
      await kiko.call("package.toggle", { id: "@tock/routines", enabled: false });
      await expectPackageDisabled("@tock/routines", () => kiko.fails("routine.list", {}));
      await expectPackageDisabled("@tock/routines", () =>
        kiko.fails("routine.delete", { routineId: seeded.routineId }),
      );
      await expectPackageDisabled("@tock/routines", () => kiko.fails("pipeline.list", {}));
      await expectPackageDisabled("@tock/routines", () => kiko.fails("push.list", {}));
      await expectPackageDisabled("@tock/routines", () => kiko.fails("notifications.list", {}));
      await expectPackageDisabled("@tock/routines", () => kiko.fails("proactive.sync", {}));

      await kiko.call("package.toggle", { id: "@tock/routines", enabled: true });
      const routinesBack = await kiko.call("routine.list", {});
      expect(routinesBack.some((r) => r.id === seeded.routineId)).toBe(true);

      // 6. @tock/visuals -> surface.*, visual.*
      await kiko.call("package.toggle", { id: "@tock/visuals", enabled: false });
      await expectPackageDisabled("@tock/visuals", () => kiko.fails("surface.list", {}));
      await expectPackageDisabled("@tock/visuals", () =>
        kiko.fails("surface.get", { surfaceId: seeded.surfaceId }),
      );
      await expectPackageDisabled("@tock/visuals", () =>
        kiko.fails("surface.delete", { surfaceId: seeded.surfaceId }),
      );
      await expectPackageDisabled("@tock/visuals", () =>
        kiko.fails("visual.unshare", { visualId: "vis-1" }),
      );

      await kiko.call("package.toggle", { id: "@tock/visuals", enabled: true });
      const surfBack = (await kiko.call("surface.get", { surfaceId: seeded.surfaceId })) as {
        readonly surface: { readonly id: string } | null;
      };
      expect(surfBack.surface?.id).toBe(seeded.surfaceId);

      // 7. @tock/tasks -> task.*, deliverable.*
      await kiko.call("package.toggle", { id: "@tock/tasks", enabled: false });
      await expectPackageDisabled("@tock/tasks", () => kiko.fails("task.list", {}));
      await expectPackageDisabled("@tock/tasks", () =>
        kiko.fails("task.delete", { taskId: seeded.taskId }),
      );
      await expectPackageDisabled("@tock/tasks", () => kiko.fails("deliverable.list", {}));
      await expectPackageDisabled("@tock/tasks", () =>
        kiko.fails("deliverable.delete", { deliverableId: "deliv-1" }),
      );

      await kiko.call("package.toggle", { id: "@tock/tasks", enabled: true });
      const tasksBack = (await kiko.call("task.list", {})) as {
        readonly tasks: readonly { readonly id: string; readonly title: string }[];
      };
      expect(tasksBack.tasks.some((t) => t.id === seeded.taskId && t.title === "Preserved Task")).toBe(true);

      // 8. @tock/artifacts -> artifact.*
      await kiko.call("package.toggle", { id: "@tock/artifacts", enabled: false });
      await expectPackageDisabled("@tock/artifacts", () => kiko.fails("artifact.tools", {}));
      await expectPackageDisabled("@tock/artifacts", () =>
        kiko.fails("artifact.mcpGrants.list", { artifactId: "art-1" }),
      );
      await kiko.call("package.toggle", { id: "@tock/artifacts", enabled: true });
      const artTools = (await kiko.call("artifact.tools", {})) as { readonly tools: readonly unknown[] };
      expect(Array.isArray(artTools.tools)).toBe(true);

      // 9. @tock/codemode -> script.*
      await kiko.call("package.toggle", { id: "@tock/codemode", enabled: false });
      await expectPackageDisabled("@tock/codemode", () => kiko.fails("script.list", {}));
      await expectPackageDisabled("@tock/codemode", () => kiko.fails("script.get", { runId: "run-1" }));
      await kiko.call("package.toggle", { id: "@tock/codemode", enabled: true });
      const scriptsBack = await kiko.call("script.list", {});
      expect(Array.isArray(scriptsBack)).toBe(true);
    } finally {
      kiko.close();
    }
  });

  it("isolates per-channel disable (channel:ch-1) without affecting ch-2 or global scope", async () => {
    const kiko = await connect("p3-2-channel-scope@test");
    try {
      await kiko.call("workspace.write", { path: "/workspace/channels/ch-1/doc.md", content: "CH1" });
      await kiko.call("workspace.write", { path: "/workspace/channels/ch-2/doc.md", content: "CH2" });

      await runInDurableObject(kiko.stub as DurableObjectStub<TockDO>, (instance) =>
        instance.domain.runPromise(
          Effect.gen(function* () {
            const tasks = yield* Tasks;
            const surfaces = yield* Surfaces;
            yield* tasks.propose({ title: "Ch1 Task", channelId: "ch-1" });
            yield* tasks.propose({ title: "Ch2 Task", channelId: "ch-2" });
            yield* surfaces.upsertVisual({
              id: "s-ch1",
              channelId: "ch-1",
              code: `root = AnimatedMetric("Ch1", 1, "", "")`,
            });
            yield* surfaces.upsertVisual({
              id: "s-ch2",
              channelId: "ch-2",
              code: `root = AnimatedMetric("Ch2", 2, "", "")`,
            });
          }),
        ),
      );

      const channelPackages: readonly PackageId[] = [
        "@tock/memory",
        "@tock/files",
        "@tock/tasks",
        "@tock/visuals",
        "@tock/subagents",
        "@tock/routines",
      ];
      for (const id of channelPackages) {
        await kiko.call("package.toggle", { id, enabled: false, scope: "channel:ch-1" });
      }

      // ch-1 RPCs reject cleanly with package_disabled:<id>
      await expectPackageDisabled("@tock/memory", () =>
        kiko.fails("memory.get", { channelId: "ch-1" }),
      );
      await expectPackageDisabled("@tock/memory", () =>
        kiko.fails("memory.topics", { channelId: "ch-1" }),
      );
      await expectPackageDisabled("@tock/files", () =>
        kiko.fails("file.list", { sessionId: "ch-1" }),
      );
      await expectPackageDisabled("@tock/files", () =>
        kiko.fails("workspace.read", { path: "/workspace/channels/ch-1/doc.md" }),
      );
      await expectPackageDisabled("@tock/files", () =>
        kiko.fails("workspace.write", { path: "/workspace/channels/ch-1/new.md", content: "no" }),
      );
      await expectPackageDisabled("@tock/tasks", () =>
        kiko.fails("task.list", { channelId: "ch-1" }),
      );
      await expectPackageDisabled("@tock/tasks", () =>
        kiko.fails("deliverable.list", { channelId: "ch-1" }),
      );
      await expectPackageDisabled("@tock/visuals", () =>
        kiko.fails("surface.list", { channelId: "ch-1" }),
      );
      await expectPackageDisabled("@tock/visuals", () =>
        kiko.fails("surface.action", {
          sessionId: "ch-1",
          surfaceId: "s-ch1",
          version: 1,
          target: "submit",
        }),
      );
      await expectPackageDisabled("@tock/subagents", () =>
        kiko.fails("subagent.list", { parentThreadId: "ch-1" }),
      );
      await expectPackageDisabled("@tock/subagents", () =>
        kiko.fails("subagent.stopAll", { parentThreadId: "ch-1" }),
      );
      await expectPackageDisabled("@tock/routines", () =>
        kiko.fails("routine.upsert", {
          routine: {
            name: "Ch1 Routine",
            prompt: "Ping",
            scheduleType: "interval",
            schedule: "3600",
            checkScript: null,
            quietIfUnchanged: false,
            enabled: true,
            channelId: "ch-1",
          },
        }),
      );

      // ch-2 RPCs remain completely unaffected
      expect(await kiko.call("memory.get", { channelId: "ch-2" })).toBeDefined();
      expect(Array.isArray(await kiko.call("file.list", { sessionId: "ch-2" }))).toBe(true);
      const ch2Doc = await kiko.call("workspace.read", { path: "/workspace/channels/ch-2/doc.md" });
      expect(ch2Doc.content).toBe("CH2");
      const ch2Tasks = (await kiko.call("task.list", { channelId: "ch-2" })) as {
        readonly tasks: readonly { readonly title: string }[];
      };
      expect(ch2Tasks.tasks.some((t) => t.title === "Ch2 Task")).toBe(true);
      const ch2Surfs = (await kiko.call("surface.list", { channelId: "ch-2" })) as {
        readonly surfaces: readonly { readonly id: string }[];
      };
      expect(ch2Surfs.surfaces.some((s) => s.id === "s-ch2")).toBe(true);
      expect((await kiko.call("subagent.list", { parentThreadId: "ch-2" })).subagents).toEqual([]);
      const ch2Routine = await kiko.call("routine.upsert", {
        routine: {
          name: "Ch2 Routine",
          prompt: "Ping ch2",
          scheduleType: "interval",
          schedule: "3600",
          checkScript: null,
          quietIfUnchanged: false,
          enabled: true,
          channelId: "ch-2",
        },
      });
      expect(ch2Routine.name).toBe("Ch2 Routine");

      // Re-enabling ch-1 immediately restores access and preserves ch-1 rows
      for (const id of channelPackages) {
        await kiko.call("package.toggle", { id, enabled: true, scope: "channel:ch-1" });
      }
      const ch1Doc = await kiko.call("workspace.read", { path: "/workspace/channels/ch-1/doc.md" });
      expect(ch1Doc.content).toBe("CH1");
      const ch1Tasks = (await kiko.call("task.list", { channelId: "ch-1" })) as {
        readonly tasks: readonly { readonly title: string }[];
      };
      expect(ch1Tasks.tasks.some((t) => t.title === "Ch1 Task")).toBe(true);
    } finally {
      kiko.close();
    }
  });

  it("bypasses In-Box RPC gating automatically while a Safe Mode WebSocket is attached", async () => {
    const owner = "p3-2-safe-mode-rpc@test";
    const kiko = await connect(owner);
    let safeWs: WebSocket | undefined;
    try {
      await kiko.call("package.toggle", { id: "@tock/memory", enabled: false });
      await expectPackageDisabled("@tock/memory", () => kiko.fails("memory.get", {}));

      const upgrade = await kiko.stub.fetch(
        new Request("https://kiko.local/ws?safe=1", {
          headers: { upgrade: "websocket", "x-kiko-owner": owner },
        }),
      );
      expect(upgrade.status).toBe(101);
      safeWs = upgrade.webSocket ?? undefined;
      expect(safeWs).toBeDefined();
      safeWs!.accept();

      // Safe Mode active -> In-Box RPC succeeds even though @tock/memory is toggled off
      const duringSafe = (await kiko.call("memory.get", {})) as {
        readonly core: { readonly content: string };
      };
      expect(duringSafe.core).toBeDefined();

      // Closing the Safe Mode socket re-enforces gating immediately
      safeWs!.close(1000, "done");
      safeWs = undefined;
      await until(
        async () => {
          const active = await runInDurableObject(
            kiko.stub as DurableObjectStub<TockDO>,
            async (_instance, state) => hasSafeModeSocket(state),
          );
          return active ? undefined : true;
        },
        "Safe Mode socket closure",
      );

      await expectPackageDisabled("@tock/memory", () => kiko.fails("memory.get", {}));
    } finally {
      try {
        safeWs?.close(1000);
      } catch {
        // ignore already closed socket
      }
      kiko.close();
    }
  });
});
