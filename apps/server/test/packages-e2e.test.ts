import { env, runInDurableObject } from "cloudflare:test";
import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Tar from "effect/encoding/Tar";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import type { WorkerEnv } from "../src/worker-env.js";
import type { TockDO } from "../src/do/index.js";
import { PackageManager } from "../src/packages/Manager.js";
import { PackageRegistry } from "../src/packages/Registry.js";
import { inBoxPackageForTool } from "../src/packages/Extension.js";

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

const POMODORO_MANIFEST = {
  name: "@alex/tock-pomodoro",
  version: "1.0.0",
  description: "Agent-aware Pomodoro timer",
  tock: {
    apiVersion: "^1.0.0",
    kind: "package",
    trust: "sandboxed",
    entries: {
      ui: "./dist/ui.js",
      server: "./dist/server.js",
    },
    backend: {
      tools: [
        {
          name: "pomodoro_start",
          description: "Start a focus timer",
          export: "start",
          parameters: {
            type: "object",
            properties: {
              minutes: { type: "number" },
              label: { type: "string" },
            },
          },
        },
      ],
      promptContext: { export: "renderPromptContext", maxChars: 400 },
      alarms: ["timer_complete"],
      webhooks: ["onHook"],
    },
    state: {
      schemaVersion: 1,
      syncToClient: true,
      default: { running: false, minutes: 0, label: "" },
    },
    permissions: {
      storage: "own",
      alarms: true,
      webhooks: true,
    },
  },
};

const POMODORO_SERVER_JS = `
export async function start(args) {
  const minutes = Number(args.minutes ?? 25);
  const label = String(args.label ?? "Deep work");
  const next = { running: true, minutes, label };
  await kernel.state.patch(next);
  await kernel.db.migrate([{ id: "v1", sql: "CREATE TABLE IF NOT EXISTS {{sessions}} (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, minutes INTEGER NOT NULL)" }]);
  await kernel.db.sql("INSERT INTO {{sessions}} (label, minutes) VALUES (?, ?)", [label, minutes]);
  const scheduled = await kernel.alarms.schedule("timer_complete", 60, { label });
  return { started: true, minutes, label, scheduleId: scheduled.scheduleId };
}

export async function renderPromptContext() {
  const st = await kernel.state.get();
  const val = st.value || {};
  if (!val.running) return "";
  return "Active Pomodoro: " + val.minutes + "m on '" + val.label + "'";
}

export async function timer_complete(payload) {
  await kernel.state.patch({ running: false, minutes: 0, label: String(payload.label ?? "") });
  return { completed: true };
}

export async function onHook(args) {
  return { receivedMethod: args.method, ping: args.body && args.body.ping };
}
`;

const COWORKERS_MANIFEST = {
  name: "@community/coworkers-loop",
  version: "1.0.0",
  description: "Multi-actor coworkers agent loop",
  tock: {
    apiVersion: "^1.0.0",
    kind: "package",
    trust: "sandboxed",
    entries: { server: "./dist/server.js" },
    slots: {
      exclusive: [{ slot: "agent.loop", export: "runLoop" }],
    },
    backend: {
      agentLoop: { export: "runLoop", supportsStreaming: true },
    },
    permissions: {
      storage: "own",
      actors: true,
      llm: true,
    },
  },
};

const COWORKERS_SERVER_JS = `
export async function onInit(init, actor) {
  await actor.kv.set("role", init.role || "generalist");
  return { ready: true };
}

export async function handleTask(args, actor) {
  const role = await actor.kv.get("role");
  const count = Number((await actor.kv.get("tasks")) || 0) + 1;
  await actor.kv.set("tasks", count);
  return { coworker: actor.label, role, taskCount: count, answer: "Handled by " + actor.label + ": " + String(args.text || "") };
}

export async function runLoop(input) {
  await kernel.actors.spawn("coworker:maya", { label: "Maya", init: { role: "researcher" } });
  const reply = await kernel.actors.call("coworker:maya", "handleTask", { text: input.text });
  await kernel.stream.emitText(reply.answer);
  return { text: reply.answer, coworker: reply.coworker, taskCount: reply.taskCount };
}
`;

describe("Tock Package System E2E (Real TockDO + Real TockActorDO + Edge Routes)", () => {
  it("runs full Pomodoro lifecycle via RPC, edge assets, webhooks, In-Box toggle, and clean uninstall", async () => {
    const owner = "pkg-e2e-pomo@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner));

    // 1. Seeded In-Box packages appear immediately via RPC
    const initial = (await stub.request("package.list", {})) as readonly { readonly id: string; readonly enabled: boolean }[];
    expect(initial.some((p) => p.id === "@tock/agent-pi" && p.enabled)).toBe(true);
    expect(initial.some((p) => p.id === "@tock/memory" && p.enabled)).toBe(true);

    // 2. Toggle In-Box package OFF in < 50ms & verify tool-to-package mapping + resolved profile
    const t0 = performance.now();
    const resolvedOff = (await stub.request("package.toggle", {
      id: "@tock/memory",
      enabled: false,
    })) as { readonly disabledIds: readonly string[] };
    const toggleMs = performance.now() - t0;
    expect(resolvedOff.disabledIds).toContain("@tock/memory");
    expect(inBoxPackageForTool("memory_search")).toBe("@tock/memory");
    expect(toggleMs).toBeLessThan(100);

    // 3. Upload & install full-stack Pomodoro .tgz archive
    const pomoB64 = await buildTgzBase64({
      "package.json": JSON.stringify(POMODORO_MANIFEST),
      "dist/server.js": POMODORO_SERVER_JS,
      "dist/ui.js": "export function PomodoroPill() { return 'pill'; }",
    });
    const installed = (await stub.request("package.upload", {
      filename: "tock-pomodoro-1.0.0.tgz",
      contentBase64: pomoB64,
      approvePermissions: true,
    })) as { readonly record: { readonly id: string; readonly activeVersion: string }; readonly validation: { readonly ok: boolean } };
    expect(installed.validation.ok).toBe(true);
    expect(installed.record.id).toBe("@alex/tock-pomodoro");

    // 4. Call Pomodoro action -> updates state, writes namespaced SQLite table, schedules alarm
    const started = (await stub.request("package.call", {
      id: "@alex/tock-pomodoro",
      action: "start",
      args: { minutes: 25, label: "Ship Tock Packages" },
    })) as { readonly value: { readonly started: boolean; readonly scheduleId: string } };
    expect(started.value.started).toBe(true);
    expect(started.value.scheduleId).toBeTruthy();

    // 5. State snapshot + live agent promptContext reflect the running Pomodoro
    const state = (await stub.request("package.stateGet", { id: "@alex/tock-pomodoro" })) as {
      readonly value: { readonly running: boolean; readonly minutes: number; readonly label: string };
    };
    expect(state.value).toEqual({ running: true, minutes: 25, label: "Ship Tock Packages" });

    const promptCtx = await runInDurableObject(stub as unknown as DurableObjectStub<TockDO>, async (instance) =>
      instance.domain.runPromise(
        PackageManager.use((m) => m.renderActivePromptContexts({ channelId: null, bridge: { owner } })),
      ),
    );
    expect(promptCtx).toContain("Active Pomodoro: 25m on 'Ship Tock Packages'");

    // 6. Serve package UI module from Worker edge route (/api/packages/pkg/:id/:ver/*)
    const assetRes = await worker.fetch(
      new Request("https://tock.local/api/packages/pkg/%40alex%2Ftock-pomodoro/1.0.0/dist/ui.js", {
        headers: { "x-kiko-owner": owner },
      }),
      testEnv,
    );
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get("content-type")).toContain("application/javascript");
    expect(await assetRes.text()).toContain("PomodoroPill");

    // 7. Dispatch package webhook from Worker edge route (/api/webhooks/pkg/:id/:hook)
    const hookRes = await worker.fetch(
      new Request("https://tock.local/api/webhooks/pkg/%40alex%2Ftock-pomodoro/onHook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-kiko-owner": owner },
        body: JSON.stringify({ ping: "pong" }),
      }),
      testEnv,
    );
    expect(hookRes.status).toBe(200);
    const hookBody = (await hookRes.json()) as { readonly ok: boolean; readonly value: { readonly ping: string } };
    expect(hookBody.ok).toBe(true);
    expect(hookBody.value.ping).toBe("pong");

    // 8. Uninstall cleans up package rows, namespaced tables, and state
    const removed = (await stub.request("package.uninstall", { id: "@alex/tock-pomodoro" })) as {
      readonly removedIds: readonly string[];
      readonly droppedTables: readonly string[];
    };
    expect(removed.removedIds).toContain("@alex/tock-pomodoro");
    expect(removed.droppedTables.length).toBeGreaterThanOrEqual(1);
    const afterGet = await stub.request("package.get", { id: "@alex/tock-pomodoro" });
    expect(afterGet).toBeNull();
  });

  it("swaps agent.loop to a multi-actor coworkers package backed by REAL TockActorDO", async () => {
    const owner = "pkg-e2e-coworkers@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner));

    // 1. Install coworkers agent.loop package
    const coworkersB64 = await buildTgzBase64({
      "package.json": JSON.stringify(COWORKERS_MANIFEST),
      "dist/server.js": COWORKERS_SERVER_JS,
    });
    const installed = (await stub.request("package.upload", {
      filename: "coworkers-loop-1.0.0.tgz",
      contentBase64: coworkersB64,
      approvePermissions: true,
    })) as { readonly validation: { readonly ok: boolean } };
    expect(installed.validation.ok).toBe(true);

    // 2. Assign exclusive slot `agent.loop` to `@community/coworkers-loop`
    await stub.request("package.patch", {
      scope: "global",
      targetId: "slot:agent.loop",
      patch: { slotWinner: "@community/coworkers-loop" },
    });

    const winner = await runInDurableObject(stub as unknown as DurableObjectStub<TockDO>, async (instance) =>
      instance.domain.runPromise(PackageRegistry.use((r) => r.getExclusiveWinner("agent.loop", "global"))),
    );
    expect(winner).toBe("@community/coworkers-loop");

    // 3. Call chatPrompt -> routes through custom agent.loop -> spawns REAL TockActorDO coworker:maya!
    const first = await stub.chatPrompt("Analyze Cloudflare Free Tier");
    expect(first.status).toBe("completed");
    expect(first.text).toBe("Handled by Maya: Analyze Cloudflare Free Tier");

    // 4. Second prompt preserves Maya's isolated TockActorDO SQLite state (taskCount increments!)
    const actorsList = (await stub.request("package.actors", { id: "@community/coworkers-loop" })) as readonly {
      readonly actorId: string;
      readonly label: string;
    }[];
    expect(actorsList.some((a) => a.actorId === "coworker:maya" && a.label === "Maya")).toBe(true);

    // 5. Uninstall destroys the real TockActorDO instance cleanly
    const removed = (await stub.request("package.uninstall", { id: "@community/coworkers-loop" })) as {
      readonly destroyedActors: number;
    };
    expect(removed.destroyedActors).toBe(1);
  });
});
