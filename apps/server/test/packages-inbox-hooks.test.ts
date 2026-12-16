import { env, runInDurableObject } from "cloudflare:test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxResponseStep,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { CompactionTask, GenerationTask, ToolTask, type HookApi } from "@earendil-works/pi-durable";
import { newChatId } from "@kiko/protocol";
import type { PackageId } from "@kiko/protocol/packages";
import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Tar from "effect/encoding/Tar";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import { Routines } from "../src/automation/Routines.js";
import { Email } from "../src/channels/Email.js";
import { Threads } from "../src/channels/Threads.js";
import type { TockDO } from "../src/do/index.js";
import { Mcp } from "../src/mcp/Mcp.js";
import { Memory } from "../src/memory/Memory.js";
import {
  BUILTIN_TOOL_TO_INBOX_PACKAGE,
  createPackagesExtension,
  inBoxPackageForTool,
} from "../src/packages/Extension.js";
import { PackageManager } from "../src/packages/Manager.js";
import { PackageRegistry } from "../src/packages/Registry.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { connect, toolResult } from "./support/rpc.js";

const testEnv = env as unknown as WorkerEnv;

async function buildTgzBase64(files: Record<string, string>): Promise<string> {
  const entries = Object.entries(files).map(([path, content]) => Tar.file(`package/${path}`, content));
  const tarBytes = await Effect.runPromise(
    Stream.fromIterable(entries).pipe(
      Stream.pipeThroughChannel(Tar.encode()),
      Stream.runCollect,
      Effect.map((chunks) => Bytes.concat(chunks)),
    ),
  );
  const gzStream = new Blob([tarBytes]).stream().pipeThrough(new CompressionStream("gzip"));
  const gzBytes = new Uint8Array(await new Response(gzStream).arrayBuffer());
  return Base64.encode(gzBytes);
}

const EXPECTED_INBOX_TOOLS: Readonly<Record<PackageId, readonly string[]>> = {
  "@tock/memory": ["memory_search", "memory_manage"],
  "@tock/routines": ["routine_upsert", "schedule_followup", "pipeline", "webhook"],
  "@tock/artifacts": ["slate_discover", "slate_publish", "slate_read", "slate_manage", "slate_verify", "slate_logs"],
  "@tock/files": ["file_read", "file_write", "download_url", "skill_read"],
  "@tock/mcp": ["mcp_discover", "mcp_call", "connect_mcp"],
  "@tock/email": ["send_email"],
  "@tock/webfetch": ["web_fetch", "http_request"],
  "@tock/subagents": ["spawn_subagent", "cancel_subagent"],
  "@tock/visuals": [
    "show_visual",
    "update_visual",
    "show_surface",
    "update_surface",
    "html_render",
    "propose_plan",
    "draft_message",
  ],
};

const HOOK_GUARD_MANIFEST = {
  name: "@test/hook-guard",
  version: "1.0.0",
  description: "External hook lifecycle test package",
  tock: {
    apiVersion: "^1.0.0",
    kind: "package",
    trust: "sandboxed",
    entries: { server: "./dist/server.js" },
    backend: {
      tools: [
        {
          name: "guard_ping",
          description: "Ping the hook guard",
          export: "ping",
          readOnly: true,
          parameters: { type: "object", properties: {} },
        },
      ],
      promptContext: { export: "renderPromptContext", maxChars: 200 },
      hooks: [
        { id: "block-forbidden-write", event: "beforeTool", export: "onBeforeWrite", when: { tools: ["file_write"] }, priority: 10 },
        { id: "allow-file-read", event: "beforeTool", export: "onBeforeRead", when: { tools: ["file_read"] }, priority: 20 },
        { id: "audit-file-read", event: "afterTool", export: "onAfterRead", when: { tools: ["file_read"] }, priority: 10 },
        { id: "compact-hook", event: "beforeCompact", export: "onBeforeCompact", priority: 10 },
        { id: "before-turn-hook", event: "beforeTurn", export: "onBeforeTurn", priority: 10 },
        { id: "on-message-hook", event: "onMessage", export: "onMessageHook", priority: 10 },
        { id: "after-turn-hook", event: "afterTurn", export: "onAfterTurn", priority: 10 },
      ],
    },
    state: { schemaVersion: 1, default: { events: [] } },
    permissions: { storage: "own" },
  },
};

const HOOK_GUARD_SERVER_JS = `
async function record(label) {
  const cur = await kernel.state.get();
  const prev = (cur.value && Array.isArray(cur.value.events)) ? cur.value.events : [];
  await kernel.state.patch({ events: [...prev, label] });
}
export async function ping() { return { pong: true }; }
export async function renderPromptContext() { return "HookGuard active"; }
export async function onBeforeWrite(payload) {
  const p = String((payload && payload.arguments && payload.arguments.path) || "");
  if (p.includes("forbidden")) {
    await record("beforeTool:block:" + p);
    return { block: "blocked_forbidden_path" };
  }
  await record("beforeTool:allow:" + p);
  return { ok: true };
}
export async function onBeforeRead(payload) {
  await record("beforeTool:read:" + String((payload && payload.tool) || ""));
  return { ok: true };
}
export async function onAfterRead(payload) {
  await record("afterTool:read:" + String((payload && payload.tool) || ""));
  return { note: "audited-by-hook-guard" };
}
export async function onBeforeCompact(payload) {
  await record("beforeCompact:" + String((payload && payload.reason) || "manual"));
  return { kind: "summary", summary: "custom-hook-summary" };
}
export async function onBeforeTurn() { await record("beforeTurn"); return { ok: true }; }
export async function onMessageHook() { await record("onMessage"); return { ok: true }; }
export async function onAfterTurn() { await record("afterTurn"); return { ok: true }; }
`;

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return JSON.stringify(content ?? "");
  return content
    .map((b: { type?: string; text?: string }) => (b?.type === "text" ? (b.text ?? "") : ""))
    .join("");
}

describe("W5: In-Box Capability Gating & Full dsh Hook Lifecycle", () => {
  it("blocks every real built-in tool for all 9 In-Box packages with package_disabled:<id> in <50ms", async () => {
    const owner = "w5-inbox-all-tools@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

    // Verify exported map covers every expected real tool name
    for (const [pkgId, tools] of Object.entries(EXPECTED_INBOX_TOOLS)) {
      for (const toolName of tools) {
        expect(BUILTIN_TOOL_TO_INBOX_PACKAGE[toolName]).toBe(pkgId);
        expect(inBoxPackageForTool(toolName)).toBe(pkgId);
      }
    }

    await runInDurableObject(stub, async (instance) => {
      const { registry, manager } = instance.domain.runSync(
        Effect.all({ registry: PackageRegistry, manager: PackageManager }),
      );
      const ext = createPackagesExtension({
        run: (effect) => instance.domain.runPromise(effect),
        registry,
        manager,
        getOwner: () => owner,
        getChannelIdForSession: () => Effect.succeed(null),
      });
      const toolHook = ext.hooks?.find((h) => h.task === ToolTask.definition.name);
      expect(toolHook).toBeDefined();
      const beforeTool = (
        toolHook!.handlers as {
          beforeTool: (
            call: { id: string; name: string; arguments: Record<string, unknown> },
            api: HookApi,
          ) => Promise<{ block?: string } | undefined>;
        }
      ).beforeTool;
      const fakeApi = { conversationId: "main" } as unknown as HookApi;

      for (const [pkgId, tools] of Object.entries(EXPECTED_INBOX_TOOLS)) {
        // Warm + disable this In-Box package
        await instance.domain.runPromise(registry.toggle(pkgId, false, "global"));

        for (const toolName of tools) {
          const t0 = performance.now();
          const decision = await beforeTool({ id: "c1", name: toolName, arguments: {} }, fakeApi);
          const elapsedMs = performance.now() - t0;
          expect(decision, `expected ${toolName} to be blocked when ${pkgId} is disabled`).toEqual({
            block: `package_disabled:${pkgId}`,
          });
          expect(elapsedMs).toBeLessThan(50);
        }

        // Re-enable and verify immediate restoration
        await instance.domain.runPromise(registry.toggle(pkgId, true, "global"));
        for (const toolName of tools) {
          const decision = await beforeTool({ id: "c2", name: toolName, arguments: {} }, fakeApi);
          expect(decision).toBeUndefined();
        }
      }
    });
  });

  it("enforces In-Box tool blocking end-to-end inside real PiHarness turns", async () => {
    const kiko = await connect("w5-inbox-harness-block@test", [
      fauxAssistantMessage([fauxToolCall("memory_search", { query: "test" }, { id: "tc-mem" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(fauxText("memory blocked handled")),
      fauxAssistantMessage([fauxToolCall("file_read", { tree: true }, { id: "tc-file" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(fauxText("file blocked handled")),
    ]);

    try {
      await kiko.call("package.toggle", { id: "@tock/memory", enabled: false });
      await kiko.call("chat.send", { text: "search memory" });
      const msgs1 = await kiko.reply(undefined, "memory blocked handled");
      const memRes = toolResult(msgs1, "memory_search");
      expect(memRes).toBeDefined();
      expect(extractText(memRes!.content)).toContain("package_disabled:@tock/memory");

      await kiko.call("package.toggle", { id: "@tock/files", enabled: false });
      await kiko.call("chat.send", { text: "read files" });
      const msgs2 = await kiko.reply(undefined, "file blocked handled");
      const fileRes = toolResult(msgs2, "file_read");
      expect(fileRes).toBeDefined();
      expect(extractText(fileRes!.content)).toContain("package_disabled:@tock/files");
    } finally {
      kiko.close();
    }
  });

  it("gates memory, MCP servers, and skills prompt sections without deleting SQLite data and restores immediately", async () => {
    const capturedOwnerContexts: string[] = [];
    const captureStep: FauxResponseStep = (context) => {
      const msgs = (
        context as unknown as {
          messages?: ReadonlyArray<{
            role?: string;
            content?: unknown;
            sections?: Record<string, string | null>;
          }>;
        }
      ).messages ?? [];
      let ownerCtx: string | undefined;
      let lastUser = "";
      for (const msg of msgs) {
        if (msg.role === "system" && msg.sections && "kiko_owner_context" in msg.sections) {
          ownerCtx = msg.sections.kiko_owner_context ?? "";
        }
        if (msg.role === "user") {
          lastUser = extractText(msg.content);
        }
      }
      if (ownerCtx !== undefined) {
        capturedOwnerContexts.push(ownerCtx);
      }
      return fauxAssistantMessage(fauxText(`reply:${lastUser.trim()}`));
    };

    const kiko = await connect(
      "w5-prompt-gating@test",
      Array.from({ length: 16 }, () => captureStep),
    );

    try {
      // Seed real memory, MCP server, and skill in DO SQLite
      await runInDurableObject(kiko.stub, async (instance) => {
        await instance.domain.runPromise(
          Effect.gen(function* () {
            const memory = yield* Memory;
            const mcp = yield* Mcp;
            yield* memory.applyBatch({ coreContent: "SECRET_CORE_MEMORY_MARKER" });
            yield* mcp.upsertServer("linear-test", "https://linear.example/mcp", {}, "headers");
          }),
        );
      });
      await kiko.stub.upsertSkill({
        name: "deploy-guide",
        description: "How to deploy cleanly",
        bodyMd: "# Deploy Guide",
      });

      // Turn 1: all enabled -> all three sections present
      await kiko.call("chat.send", { text: "turn-1" });
      await kiko.reply(undefined, "reply:turn-1");
      const p1 = capturedOwnerContexts.at(-1)!;
      expect(p1).toContain("SECRET_CORE_MEMORY_MARKER");
      expect(p1).toContain("## Connected MCP Servers");
      expect(p1).toContain("linear-test");
      expect(p1).toContain("## Installed Skills");
      expect(p1).toContain("deploy-guide");

      // Turn 2: disable @tock/memory -> memory context vanishes while SQLite rows stay intact
      await kiko.call("package.toggle", { id: "@tock/memory", enabled: false });
      await kiko.call("chat.send", { text: "turn-2" });
      await kiko.reply(undefined, "reply:turn-2");
      const p2 = capturedOwnerContexts.at(-1)!;
      expect(p2).not.toContain("SECRET_CORE_MEMORY_MARKER");

      const coreStillPresent = await runInDurableObject(kiko.stub, async (instance) =>
        instance.domain.runPromise(Memory.use((m) => m.getCore())),
      );
      expect(coreStillPresent.content).toContain("SECRET_CORE_MEMORY_MARKER");

      // Turn 3: re-enable @tock/memory -> restored immediately
      await kiko.call("package.toggle", { id: "@tock/memory", enabled: true });
      await kiko.call("chat.send", { text: "turn-3" });
      await kiko.reply(undefined, "reply:turn-3");
      expect(capturedOwnerContexts.at(-1)!).toContain("SECRET_CORE_MEMORY_MARKER");

      // Turn 4: disable @tock/mcp -> Connected MCP Servers suppressed
      await kiko.call("package.toggle", { id: "@tock/mcp", enabled: false });
      await kiko.call("chat.send", { text: "turn-4" });
      await kiko.reply(undefined, "reply:turn-4");
      const p4 = capturedOwnerContexts.at(-1)!;
      expect(p4).not.toContain("## Connected MCP Servers");
      expect(p4).not.toContain("linear-test");

      // Turn 5: disable @tock/files -> Installed Skills index suppressed
      await kiko.call("package.toggle", { id: "@tock/files", enabled: false });
      await kiko.call("chat.send", { text: "turn-5" });
      await kiko.reply(undefined, "reply:turn-5");
      const p5 = capturedOwnerContexts.at(-1)!;
      expect(p5).not.toContain("## Installed Skills");
      expect(p5).not.toContain("deploy-guide");

      // Turn 6: re-enable both @tock/mcp and @tock/files -> both restored
      await kiko.call("package.toggle", { id: "@tock/mcp", enabled: true });
      await kiko.call("package.toggle", { id: "@tock/files", enabled: true });
      await kiko.call("chat.send", { text: "turn-6" });
      await kiko.reply(undefined, "reply:turn-6");
      const p6 = capturedOwnerContexts.at(-1)!;
      expect(p6).toContain("## Connected MCP Servers");
      expect(p6).toContain("linear-test");
      expect(p6).toContain("## Installed Skills");
      expect(p6).toContain("deploy-guide");
    } finally {
      kiko.close();
    }
  });

  it("gates @tock/routines background callbacks and @tock/email inbound handling without deleting user rows", async () => {
    const owner = "w5-bg-callbacks@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

    // Seed a real routine
    const routineId = await runInDurableObject(stub, async (instance) => {
      const faux = fauxProvider();
      (instance as unknown as { models: MutableModels }).models.setProvider(faux.provider);
      faux.setResponses([fauxAssistantMessage(fauxText("routine woke"))]);
      const model = faux.getModel();
      await instance.updateSettings({ model: `${model.provider}/${model.id}` });
      const created = await instance.domain.runPromise(
        Routines.use((r) =>
          r.upsert({
            name: "Daily Status",
            prompt: "Summarize daily status",
            scheduleType: "interval",
            schedule: "3600",
            checkScript: null,
            quietIfUnchanged: false,
            enabled: true,
          }),
        ),
      );
      return created.id;
    });

    // Disable @tock/routines globally
    await stub.request("package.toggle", { id: "@tock/routines", enabled: false });

    // 1. Direct triggerRoutineNow skips execution cleanly
    const skippedRun = await stub.triggerRoutineNow(routineId);
    expect(skippedRun).toEqual({ ran: false, skippedUnchanged: false, wokeModel: false });

    // 2. Scheduler callbacks skip cleanly while preserving the routine row in SQLite
    const stateAfterDisabled = await runInDurableObject(stub, async (instance) => {
      const cbs = (
        instance.scheduler as unknown as {
          callbacks?: Record<string, (payload: unknown) => Promise<void>>;
        }
      ).callbacks;
      if (cbs) {
        await cbs.runRoutine?.({ routineId });
        await cbs.retryRoutine?.({ routineId });
        await cbs.runFollowup?.({ sessionId: "main", note: "should not run" });
      }
      const routine = await instance.domain.runPromise(Routines.use((r) => r.get(routineId)));
      const runs = await instance.domain.runPromise(Routines.use((r) => r.listRuns(routineId, 10)));
      return { routineExists: Boolean(routine), runCount: runs.length };
    });
    expect(stateAfterDisabled.routineExists).toBe(true);
    expect(stateAfterDisabled.runCount).toBe(0);

    // 3. Disable @tock/email globally -> handleEmail rejects cleanly without recording SQLite rows
    await stub.request("package.toggle", { id: "@tock/email", enabled: false });
    const rejectedEmail = await stub.handleEmail(
      "alice@example.test",
      "owner@kiko.local",
      "Blocked mail",
      "From: alice@example.test\r\nSubject: Blocked mail\r\n\r\nHello",
      "<blocked-1@example.test>",
    );
    expect(rejectedEmail).toEqual({ accepted: false, emailId: "" });

    const emailsWhileDisabled = await runInDurableObject(stub, async (instance) =>
      instance.domain.runPromise(Email.use((e) => e.listRecent(0, 10))),
    );
    expect(emailsWhileDisabled).toHaveLength(0);

    // 4. Re-enable @tock/email -> inbound email succeeds
    await stub.request("package.toggle", { id: "@tock/email", enabled: true });
    const acceptedEmail = await stub.handleEmail(
      "alice@example.test",
      "owner@kiko.local",
      "Allowed mail",
      "From: alice@example.test\r\nSubject: Allowed mail\r\n\r\nHello again",
      "<allowed-1@example.test>",
    );
    expect(acceptedEmail.accepted).toBe(true);
    expect(acceptedEmail.emailId.length).toBeGreaterThan(0);
  });

  it("isolates channel-scoped toggles (channel:focus) without affecting global or other channels", async () => {
    const owner = "w5-channel-scope@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

    const result = await runInDurableObject(stub, async (instance) => {
      const { registry, manager, threads } = instance.domain.runSync(
        Effect.all({ registry: PackageRegistry, manager: PackageManager, threads: Threads }),
      );
      const focusSession = newChatId();
      const otherSession = newChatId();
      const focusThread = await instance.domain.runPromise(threads.thread(focusSession));
      const otherThread = await instance.domain.runPromise(threads.thread(otherSession));

      // Disable @tock/files ONLY in channel:focus
      await instance.domain.runPromise(registry.toggle("@tock/files", false, `channel:${focusThread}`));

      const ext = createPackagesExtension({
        run: (effect) => instance.domain.runPromise(effect),
        registry,
        manager,
        getOwner: () => owner,
        getChannelIdForSession: (sid) => threads.threadOfSession(sid).pipe(Effect.map((id) => id ?? null)),
      });
      const beforeTool = (
        ext.hooks!.find((h) => h.task === ToolTask.definition.name)!.handlers as {
          beforeTool: (
            call: { id: string; name: string; arguments: Record<string, unknown> },
            api: HookApi,
          ) => Promise<{ block?: string } | undefined>;
        }
      ).beforeTool;

      const inFocus = await beforeTool(
        { id: "c1", name: "file_read", arguments: { tree: true } },
        { conversationId: focusSession } as unknown as HookApi,
      );
      const inOther = await beforeTool(
        { id: "c2", name: "file_read", arguments: { tree: true } },
        { conversationId: otherSession } as unknown as HookApi,
      );
      const inGlobal = await beforeTool(
        { id: "c3", name: "file_read", arguments: { tree: true } },
        { conversationId: "main" } as unknown as HookApi,
      );
      const focusMemory = await beforeTool(
        { id: "c4", name: "memory_search", arguments: { query: "hi" } },
        { conversationId: focusSession } as unknown as HookApi,
      );
      return { inFocus, inOther, inGlobal, focusMemory, focusThread, otherThread };
    });

    expect(result.inFocus).toEqual({ block: "package_disabled:@tock/files" });
    expect(result.inOther).toBeUndefined();
    expect(result.inGlobal).toBeUndefined();
    expect(result.focusMemory).toBeUndefined();
  });

  it("runs external beforeTool (blocking + non-blocking), afterTool, beforeCompact, generation hooks, and safe-mode bypass", async () => {
    const kiko = await connect("w5-external-hooks@test", [
      fauxAssistantMessage(
        [fauxToolCall("file_write", { path: "forbidden.txt", content: "secret" }, { id: "tc-block" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxText("blocked write done")),
      fauxAssistantMessage([fauxToolCall("file_read", { tree: true }, { id: "tc-read" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(fauxText("read audited done")),
    ]);

    try {
      const archiveB64 = await buildTgzBase64({
        "package.json": JSON.stringify(HOOK_GUARD_MANIFEST),
        "dist/server.js": HOOK_GUARD_SERVER_JS,
      });
      const uploaded = (await kiko.call("package.upload", {
        filename: "hook-guard-1.0.0.tgz",
        contentBase64: archiveB64,
        approvePermissions: true,
      })) as { readonly validation: { readonly ok: boolean } };
      expect(uploaded.validation.ok).toBe(true);

      // 1. Blocking beforeTool hook blocks forbidden file_write inside real PiHarness turn
      await kiko.call("chat.send", { text: "write forbidden file" });
      const msgs1 = await kiko.reply(undefined, "blocked write done");
      const writeRes = toolResult(msgs1, "file_write");
      expect(writeRes).toBeDefined();
      expect(extractText(writeRes!.content)).toContain("@test/hook-guard:blocked_forbidden_path");

      // 2. Non-blocking beforeTool + afterTool note on file_read inside real PiHarness turn
      await kiko.call("chat.send", { text: "list files" });
      const msgs2 = await kiko.reply(undefined, "read audited done");
      const readRes = toolResult(msgs2, "file_read");
      expect(readRes).toBeDefined();
      expect(extractText(readRes!.content)).toContain("[@test/hook-guard] audited-by-hook-guard");

      // 3. Verify GenerationTask hooks (beforeTurn, onMessage, afterTurn) fired
      const stateAfterTurns = (await kiko.call("package.stateGet", { id: "@test/hook-guard" })) as {
        readonly value: { readonly events: readonly string[] };
      };
      expect(stateAfterTurns.value.events).toContain("beforeTool:block:forbidden.txt");
      expect(stateAfterTurns.value.events).toContain("beforeTool:read:file_read");
      expect(stateAfterTurns.value.events).toContain("afterTool:read:file_read");
      expect(stateAfterTurns.value.events).toContain("beforeTurn");
      expect(stateAfterTurns.value.events).toContain("onMessage");
      expect(stateAfterTurns.value.events).toContain("afterTurn");

      // 4. Verify beforeCompact hook and Safe-Mode bypass
      const hookAndSafeResults = await runInDurableObject(kiko.stub, async (instance) => {
        const { registry, manager } = instance.domain.runSync(
          Effect.all({ registry: PackageRegistry, manager: PackageManager }),
        );
        const fakeApi = { conversationId: "main" } as unknown as HookApi;

        // Normal mode: beforeCompact runs external hook and returns summary decision
        const normalExt = createPackagesExtension({
          run: (effect) => instance.domain.runPromise(effect),
          registry,
          manager,
          getOwner: () => "w5-external-hooks@test",
          getChannelIdForSession: () => Effect.succeed(null),
          isSafeMode: () => false,
        });
        const normalCompact = (
          normalExt.hooks!.find((h) => h.task === CompactionTask.definition.name)!.handlers as {
            beforeCompact: (
              compaction: { reason: "manual"; entries: readonly unknown[]; messages: readonly unknown[]; firstKept: string },
              api: HookApi,
            ) => Promise<unknown>;
          }
        ).beforeCompact;
        const compactDecision = await normalCompact(
          { reason: "manual", entries: [], messages: [], firstKept: "e1" },
          fakeApi,
        );

        // Disable an In-Box package to prove safe mode allows all In-Box defaults
        await instance.domain.runPromise(registry.toggle("@tock/memory", false, "global"));

        // Safe mode: skips external tools, external promptContext, external hooks, AND allows In-Box defaults
        const safeExt = createPackagesExtension({
          run: (effect) => instance.domain.runPromise(effect),
          registry,
          manager,
          getOwner: () => "w5-external-hooks@test",
          getChannelIdForSession: () => Effect.succeed(null),
          isSafeMode: () => true,
        });
        const safeToolHandlers = safeExt.hooks!.find((h) => h.task === ToolTask.definition.name)!.handlers as {
          beforeTool: (
            call: { id: string; name: string; arguments: Record<string, unknown> },
            api: HookApi,
          ) => Promise<unknown>;
          afterTool: (
            call: { id: string; name: string; arguments: Record<string, unknown> },
            result: { output: { type: "text"; text: string }[] },
            api: HookApi,
          ) => Promise<unknown>;
        };
        const safeCompact = (
          safeExt.hooks!.find((h) => h.task === CompactionTask.definition.name)!.handlers as {
            beforeCompact: (
              compaction: { reason: "manual"; entries: readonly unknown[]; messages: readonly unknown[]; firstKept: string },
              api: HookApi,
            ) => Promise<unknown>;
          }
        ).beforeCompact;
        const safeGenHandlers = safeExt.hooks!.find((h) => h.task === GenerationTask.definition.name)!.handlers as {
          beforeRequest: (req: { messages: readonly unknown[] }, api: HookApi) => Promise<unknown>;
          afterResponse: (msg: { role: string; stopReason: string }, api: HookApi) => Promise<void>;
          onYield: (msg: { role: string; stopReason: string }, api: HookApi) => Promise<unknown>;
        };
        const listTool = safeExt.tools!.find((t) => t.name === "package_tools_list")!;
        const callTool = safeExt.tools!.find((t) => t.name === "package_tool_call")!;
        const ctxSection = safeExt.sections!.find((s) => s.key === "kiko_packages_context")!;

        const safeInBoxAllowed = await safeToolHandlers.beforeTool(
          { id: "s1", name: "memory_search", arguments: { query: "test" } },
          fakeApi,
        );
        const safeExtHookSkipped = await safeToolHandlers.beforeTool(
          { id: "s2", name: "file_write", arguments: { path: "forbidden.txt" } },
          fakeApi,
        );
        const safeAfterSkipped = await safeToolHandlers.afterTool(
          { id: "s3", name: "file_read", arguments: { tree: true } },
          { output: [{ type: "text", text: "ok" }] },
          fakeApi,
        );
        const safeCompactSkipped = await safeCompact(
          { reason: "manual", entries: [], messages: [], firstKept: "e1" },
          fakeApi,
        );
        const safeBeforeReq = await safeGenHandlers.beforeRequest({ messages: [] }, fakeApi);
        await safeGenHandlers.afterResponse({ role: "assistant", stopReason: "stop" }, fakeApi);
        const safeOnYield = await safeGenHandlers.onYield({ role: "assistant", stopReason: "stop" }, fakeApi);
        const safeListRes = await listTool.execute({}, fakeApi as never, undefined as never);
        const safeCallRes = await callTool.execute(
          { packageId: "@test/hook-guard", tool: "guard_ping" },
          fakeApi as never,
          undefined as never,
        );
        const safePromptRes = await ctxSection.render(fakeApi as never, undefined as never);

        return {
          compactDecision,
          safeInBoxAllowed,
          safeExtHookSkipped,
          safeAfterSkipped,
          safeCompactSkipped,
          safeBeforeReq,
          safeOnYield,
          safeListText: extractText((safeListRes as { output?: unknown }).output),
          safeCallText: extractText((safeCallRes as { output?: unknown }).output),
          safePromptRes,
        };
      });

      expect(hookAndSafeResults.compactDecision).toEqual({ kind: "summary", summary: "custom-hook-summary" });
      expect(hookAndSafeResults.safeInBoxAllowed).toBeUndefined();
      expect(hookAndSafeResults.safeExtHookSkipped).toBeUndefined();
      expect(hookAndSafeResults.safeAfterSkipped).toBeUndefined();
      expect(hookAndSafeResults.safeCompactSkipped).toBeUndefined();
      expect(hookAndSafeResults.safeBeforeReq).toBeUndefined();
      expect(hookAndSafeResults.safeOnYield).toBeUndefined();
      expect(hookAndSafeResults.safeListText).toBe("[]");
      expect(JSON.parse(hookAndSafeResults.safeCallText)).toEqual({ ok: false, error: "safe_mode_active" });
      expect(hookAndSafeResults.safePromptRes).toBe("");
    } finally {
      kiko.close();
    }
  });
});
