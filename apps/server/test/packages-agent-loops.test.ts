import { runInDurableObject } from "cloudflare:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { newChatId, type AppEvent } from "@kiko/protocol";
import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Tar from "effect/encoding/Tar";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { SessionOps } from "../src/do/SessionOps.js";
import { Memory } from "../src/memory/Memory.js";
import { PackageRegistry } from "../src/packages/Registry.js";
import { PackageRuntime } from "../src/packages/Runtime.js";
import { connect, until } from "./support/rpc.js";

const appEventName = (event: AppEvent): string =>
  event.event === "unknown" ? event.name : event.event;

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

const PLANNER_CRITIC_MANIFEST = {
  name: "@community/planner-critic-loop",
  version: "1.0.0",
  description: "Planner-critic swappable agent loop with turn hooks and streaming LLM",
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
      hooks: [
        { id: "on-message", event: "onMessage", export: "onMessageHook" },
        { id: "before-turn", event: "beforeTurn", export: "beforeTurnHook" },
        { id: "after-turn", event: "afterTurn", export: "afterTurnHook" },
      ],
    },
    state: {
      schemaVersion: 1,
      default: { hooks: [] },
    },
    permissions: {
      storage: "own",
      llm: true,
    },
  },
};

const PLANNER_CRITIC_SERVER_JS = `
async function recordHook(event, payload) {
  const cur = await kernel.state.get();
  const prev = (cur.value && Array.isArray(cur.value.hooks)) ? cur.value.hooks : [];
  const next = prev.concat([{ event, text: String(payload.text || ""), reply: String(payload.reply || "") }]);
  await kernel.state.patch({ hooks: next });
  return { recorded: event };
}

export async function onMessageHook(payload) {
  return recordHook("onMessage", payload);
}

export async function beforeTurnHook(payload) {
  return recordHook("beforeTurn", payload);
}

export async function afterTurnHook(payload) {
  return recordHook("afterTurn", payload);
}

export async function getHookLog() {
  const cur = await kernel.state.get();
  return (cur.value && cur.value.hooks) || [];
}

export async function runLoop(input) {
  const prompt = String(input.text || input.prompt || "");
  const plan = await kernel.llm.complete({
    messages: [{ role: "user", content: "Create plan for: " + prompt }],
    system: "You are a concise planner.",
  });
  await kernel.stream.emitTextDelta("[PLAN] " + plan.text + "\\n");
  const draft = await kernel.llm.stream({
    messages: [
      { role: "user", content: prompt },
      { role: "assistant", content: plan.text },
      { role: "user", content: "Write the final streamed draft." },
    ],
    system: "You are a concise critic and drafter.",
  });
  await kernel.stream.emitDone({ planChars: plan.text.length, draftChars: draft.text.length });
  return { text: "[PLAN] " + plan.text + "\\n" + draft.text };
}
`;

const MULTI_COWORKERS_MANIFEST = {
  name: "@community/multi-coworkers-loop",
  version: "1.0.0",
  description: "Two-actor coworkers loop backed by real isolated TockActorDO instances",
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
    },
  },
};

const MULTI_COWORKERS_SERVER_JS = `
export async function onInit(init, actor) {
  await actor.kv.set("role", String((init && init.role) || "generalist"));
  await actor.kv.set("tasks", 0);
  await actor.log.append("init", "booted:" + actor.label);
  return { ready: true, role: init && init.role };
}

export async function handleTask(args, actor) {
  const role = String((await actor.kv.get("role")) || "generalist");
  const nextCount = Number((await actor.kv.get("tasks")) || 0) + 1;
  await actor.kv.set("tasks", nextCount);
  await actor.log.append("task", String((args && args.text) || ""), { count: nextCount });
  const recent = await actor.log.recent(10);
  return {
    actorId: actor.actorId,
    label: actor.label,
    role,
    count: nextCount,
    logCount: recent.length,
    summary: actor.label + "(" + role + ",#" + nextCount + ",logs=" + recent.length + "): " + String((args && args.text) || ""),
  };
}

export async function runLoop(input) {
  const prompt = String(input.text || input.prompt || "");
  await Promise.all([
    kernel.actors.spawn("coworker:maya", { label: "Maya", init: { role: "research" } }),
    kernel.actors.spawn("coworker:kai", { label: "Kai", init: { role: "engineering" } }),
  ]);
  const [maya, kai] = await Promise.all([
    kernel.actors.call("coworker:maya", "handleTask", { text: prompt }),
    kernel.actors.call("coworker:kai", "handleTask", { text: prompt }),
  ]);
  await kernel.stream.emitTextDelta(maya.summary + " | ");
  await kernel.stream.emitTextDelta(kai.summary);
  await kernel.stream.emitDone({ actors: [maya.actorId, kai.actorId] });
  return { text: maya.summary + " | " + kai.summary };
}
`;

const BROKEN_LOOP_MANIFEST = {
  name: "@community/broken-loop",
  version: "1.0.0",
  description: "Infinite-loop custom agent.loop that trips CircuitBreaker",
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
    },
  },
};

const BROKEN_LOOP_SERVER_JS = `
export async function runLoop() {
  let n = 0;
  while (true) {
    n += 1;
  }
}
`;

async function installAndActivateLoop(
  kiko: Awaited<ReturnType<typeof connect>>,
  filename: string,
  manifest: Record<string, unknown>,
  serverJs: string,
): Promise<void> {
  const b64 = await buildTgzBase64({
    "package.json": JSON.stringify(manifest),
    "dist/server.js": serverJs,
  });
  const uploaded = (await kiko.call("package.upload", {
    filename,
    contentBase64: b64,
    approvePermissions: true,
  })) as { readonly validation: { readonly ok: boolean } };
  expect(uploaded.validation.ok).toBe(true);
  await kiko.call("package.patch", {
    scope: "global",
    targetId: "slot:agent.loop",
    patch: { slotWinner: String(manifest.name) },
  });
}

describe("Swappable agent.loop on primary chat.send WS & chatPrompt paths", () => {
  it("runs Planner-Critic loop with kernel.llm.complete, kernel.llm.stream, StreamHub deltas, and turn hooks", async () => {
    const kiko = await connect("agent-loop-planner@test", [
      fauxAssistantMessage(fauxText("PLAN-WS: gather requirements and verify")),
      fauxAssistantMessage(fauxText("DRAFT-WS: rollout verified and ready")),
      fauxAssistantMessage(fauxText("PLAN-PROMPT: check rollback path")),
      fauxAssistantMessage(fauxText("DRAFT-PROMPT: rollback path confirmed")),
    ]);
    try {
      await installAndActivateLoop(
        kiko,
        "planner-critic-loop-1.0.0.tgz",
        PLANNER_CRITIC_MANIFEST,
        PLANNER_CRITIC_SERVER_JS,
      );

      const chat = newChatId();
      const feed = await kiko.chat(chat);

      const receipt = (await kiko.call("chat.send", {
        sessionId: chat,
        text: "Design production rollout",
        operationId: "op-planner-ws-1",
      })) as { readonly accepted?: boolean; readonly operationId?: string };
      expect(receipt.accepted).toBe(true);
      expect(receipt.operationId).toBe("op-planner-ws-1");

      const transcript = await kiko.reply(chat, "DRAFT-WS: rollout verified and ready");
      const assistantText = transcript
        .filter((m) => m.role === "assistant")
        .map((m) => JSON.stringify(m.content))
        .join("\n");
      expect(assistantText).toContain("[PLAN] PLAN-WS: gather requirements and verify");
      expect(assistantText).toContain("DRAFT-WS: rollout verified and ready");
      expect(transcript.some((m) => m.role === "user" && JSON.stringify(m.content).includes("Design production rollout"))).toBe(true);

      await feed.until(
        () => (feed.events.some((e) => e.type === "streaming") ? true : undefined),
        "StreamHub streaming events from planner-critic loop",
      );
      await until(
        () =>
          kiko.events.some((e) => appEventName(e) === "package.loop.delta") &&
          kiko.events.some((e) => appEventName(e) === "package.loop.done")
            ? true
            : undefined,
        "package.loop delta and done app events",
      );

      const deltaEvents = kiko.events.filter((e) => appEventName(e) === "package.loop.delta");
      const combinedDeltas = deltaEvents
        .map((e) => String((e.payload as { readonly delta?: unknown })?.delta ?? ""))
        .join("");
      expect(combinedDeltas).toContain("[PLAN] PLAN-WS: gather requirements and verify");
      expect(combinedDeltas).toContain("DRAFT-WS: rollout verified and ready");

      const promptRes = await kiko.stub.chatPrompt("Audit rollback plan");
      expect(promptRes.status).toBe("completed");
      expect(promptRes.text).toContain("[PLAN] PLAN-PROMPT: check rollback path");
      expect(promptRes.text).toContain("DRAFT-PROMPT: rollback path confirmed");

      const hookLog = (await kiko.call("package.call", {
        id: "@community/planner-critic-loop",
        action: "getHookLog",
      })) as { readonly value: readonly { readonly event: string; readonly text: string; readonly reply: string }[] };
      const hookNames = hookLog.value.map((h) => h.event);
      expect(hookNames.filter((n) => n === "onMessage").length).toBeGreaterThanOrEqual(2);
      expect(hookNames.filter((n) => n === "beforeTurn").length).toBeGreaterThanOrEqual(2);
      expect(hookNames.filter((n) => n === "afterTurn").length).toBeGreaterThanOrEqual(2);
      expect(
        hookLog.value.some(
          (h) => h.event === "afterTurn" && h.reply.includes("DRAFT-WS: rollout verified and ready"),
        ),
      ).toBe(true);
    } finally {
      kiko.close();
    }
  });

  it("spawns two isolated real TockActorDO coworkers (maya & kai) via chat.send & chatPrompt and cleans up on uninstall", async () => {
    const kiko = await connect("agent-loop-multi-actors@test", [
      fauxAssistantMessage(fauxText("unused-builtin-reply")),
    ]);
    try {
      await installAndActivateLoop(
        kiko,
        "multi-coworkers-loop-1.0.0.tgz",
        MULTI_COWORKERS_MANIFEST,
        MULTI_COWORKERS_SERVER_JS,
      );

      const chat = newChatId();
      const feed = await kiko.chat(chat);
      const sendRes = (await kiko.call("chat.send", {
        sessionId: chat,
        text: "Evaluate edge storage",
        operationId: "op-coworkers-1",
      })) as { readonly accepted?: boolean };
      expect(sendRes.accepted).toBe(true);

      const messages = await kiko.reply(chat, "Kai(engineering,#1,logs=2): Evaluate edge storage");
      const assistantJoined = messages
        .filter((m) => m.role === "assistant")
        .map((m) => JSON.stringify(m.content))
        .join("\n");
      expect(assistantJoined).toContain("Maya(research,#1,logs=2): Evaluate edge storage");
      expect(assistantJoined).toContain("Kai(engineering,#1,logs=2): Evaluate edge storage");

      await feed.until(
        () => (feed.events.some((e) => e.type === "streaming") ? true : undefined),
        "StreamHub streaming events from multi-actor coworkers loop",
      );

      const second = await kiko.stub.chatPrompt("Ship worker actors");
      expect(second.status).toBe("completed");
      expect(second.text).toContain("Maya(research,#2,logs=3): Ship worker actors");
      expect(second.text).toContain("Kai(engineering,#2,logs=3): Ship worker actors");

      const actors = (await kiko.call("package.actors", {
        id: "@community/multi-coworkers-loop",
      })) as readonly { readonly actorId: string; readonly label: string }[];
      expect(actors.some((a) => a.actorId === "coworker:maya" && a.label === "Maya")).toBe(true);
      expect(actors.some((a) => a.actorId === "coworker:kai" && a.label === "Kai")).toBe(true);

      const removed = (await kiko.call("package.uninstall", {
        id: "@community/multi-coworkers-loop",
      })) as { readonly destroyedActors: number; readonly removedIds: readonly string[] };
      expect(removed.removedIds).toContain("@community/multi-coworkers-loop");
      expect(removed.destroyedActors).toBe(2);

      const remainingActors = (await kiko.call("package.actors", {
        id: "@community/multi-coworkers-loop",
      })) as readonly unknown[];
      expect(remainingActors.length).toBe(0);
    } finally {
      kiko.close();
    }
  });

  it("trips CircuitBreaker after 3 custom agent.loop failures and auto-falls back to @tock/agent-pi without breaking chat", async () => {
    const kiko = await connect("agent-loop-breaker@test", [
      fauxAssistantMessage(fauxText("Pi fallback turn 1")),
      fauxAssistantMessage(fauxText("Pi fallback turn 2")),
      fauxAssistantMessage(fauxText("Pi fallback turn 3")),
      fauxAssistantMessage(fauxText("Pi fast fallback turn 4")),
    ]);
    try {
      await installAndActivateLoop(
        kiko,
        "broken-loop-1.0.0.tgz",
        BROKEN_LOOP_MANIFEST,
        BROKEN_LOOP_SERVER_JS,
      );

      const chat = newChatId();
      for (let i = 1; i <= 3; i++) {
        await kiko.call("chat.send", { sessionId: chat, text: `broken turn ${i}` });
        await kiko.reply(chat, `Pi fallback turn ${i}`);
      }

      const breakerState = await runInDurableObject(kiko.stub as DurableObjectStub<TockDO>, async (instance) =>
        instance.domain.runPromise(PackageRuntime.use((rt) => rt.getCircuitState("@community/broken-loop"))),
      );
      expect(breakerState.status).toBe("open");

      const winnerAfterTrip = await runInDurableObject(kiko.stub as DurableObjectStub<TockDO>, async (instance) =>
        instance.domain.runPromise(PackageRegistry.use((reg) => reg.getExclusiveWinner("agent.loop", "global"))),
      );
      expect(winnerAfterTrip).toBe("@tock/agent-pi");

      const t0 = performance.now();
      await kiko.call("chat.send", { sessionId: chat, text: "turn 4 after circuit open" });
      await kiko.reply(chat, "Pi fast fallback turn 4");
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(5_000);

      await until(
        () =>
          kiko.events.filter((e) => appEventName(e) === "package.loop.fallback").length >= 3
            ? true
            : undefined,
        "package.loop.fallback events for the 3 failed custom loop turns",
      );
    } finally {
      kiko.close();
    }
  });

  it("skips SessionOps.consolidateMemory when @tock/memory is disabled while preserving existing memory", async () => {
    const kiko = await connect("agent-loop-memory-toggle@test", [
      fauxAssistantMessage(
        JSON.stringify({
          coreContent: "Consolidated after re-enable.",
          addItems: [{ kind: "fact", topic: "projects", content: "Memory re-enabled", scope: "global" }],
        }),
      ),
    ]);
    try {
      await runInDurableObject(kiko.stub as DurableObjectStub<TockDO>, async (instance) =>
        instance.domain.runPromise(
          Memory.use((m) =>
            m.applyBatch({
              coreContent: "Preserved core preference: concise answers.",
              addItems: [
                {
                  kind: "fact",
                  topic: "preferences",
                  content: "Keep existing memory intact",
                },
              ],
            }),
          ),
        ),
      );

      await kiko.call("package.toggle", { id: "@tock/memory", enabled: false });
      const enabledOff = await runInDurableObject(kiko.stub as DurableObjectStub<TockDO>, async (instance) =>
        instance.domain.runPromise(PackageRegistry.use((reg) => reg.isEnabled("@tock/memory", "global"))),
      );
      expect(enabledOff).toBe(false);

      const sampleEntries = [
        {
          id: 1,
          conversationId: 1,
          kind: "pi.user",
          model: [{ role: "user", content: "Please remember new facts", timestamp: 1 }],
        },
        {
          id: 2,
          conversationId: 1,
          kind: "pi.assistant",
          model: [{ role: "assistant", content: [{ type: "text", text: "Noted!" }], timestamp: 2 }],
        },
      ] as unknown as Parameters<SessionOps["Service"]["consolidateMemory"]>[1];

      await runInDurableObject(kiko.stub as DurableObjectStub<TockDO>, async (instance) =>
        instance.domain.runPromise(SessionOps.use((ops) => ops.consolidateMemory("main", sampleEntries))),
      );

      await expect(kiko.call("memory.get", {})).rejects.toThrow("package_disabled:@tock/memory");

      const whileDisabled = await runInDurableObject(kiko.stub as DurableObjectStub<TockDO>, async (instance) =>
        instance.domain.runPromise(
          Memory.use((m) =>
            Effect.all({
              core: m.getCore(),
              recent: m.recent(20),
            }),
          ),
        ),
      );
      expect(whileDisabled.core.content).toBe("Preserved core preference: concise answers.");
      expect(whileDisabled.recent.some((i) => i.content === "Keep existing memory intact")).toBe(true);

      // Re-enable @tock/memory -> consolidation now runs and updates memory cleanly
      await kiko.call("package.toggle", { id: "@tock/memory", enabled: true });
      await runInDurableObject(kiko.stub as DurableObjectStub<TockDO>, async (instance) =>
        instance.domain.runPromise(SessionOps.use((ops) => ops.consolidateMemory("main", sampleEntries))),
      );

      const afterReenable = (await kiko.call("memory.get", {})) as {
        readonly core: { readonly content: string };
        readonly recent: readonly { readonly content: string }[];
      };
      expect(afterReenable.core.content).toBe("Consolidated after re-enable.");
      expect(afterReenable.recent.some((i) => i.content === "Keep existing memory intact")).toBe(true);
      expect(afterReenable.recent.some((i) => i.content === "Memory re-enabled")).toBe(true);
    } finally {
      kiko.close();
    }
  });
});
