import { runInDurableObject } from "cloudflare:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { newChatId, type AppEvent } from "@kiko/protocol";
import type { PackageId, PackageManifest, PackagePermissions } from "@kiko/protocol/packages";
import { TOCK_KERNEL_DTS as INDEX_KERNEL_DTS } from "@tock/package-sdk";
import { TOCK_KERNEL_DTS as SUBPATH_KERNEL_DTS } from "@tock/package-sdk/kernel";
import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Tar from "effect/encoding/Tar";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { SessionOps } from "../src/do/SessionOps.js";
import {
  hasSafeModeSocket,
  MAX_PACKAGE_LOOP_LLM_CALLS,
} from "../src/do/session-package-loop.js";
import {
  layer as packageRuntimeLayer,
  PackageRuntime,
  type PackageHostCapabilities,
  type PackageLlmRequest,
  type PackageRuntimeDescriptor,
} from "../src/packages/Runtime.js";
import { MAX_FETCH_BODY_BYTES } from "../src/packages/runtime-wrapper.js";
import { Guards } from "../src/runtime/Guards.js";
import { connect, until } from "./support/rpc.js";

const appEventName = (event: AppEvent): string =>
  event.event === "unknown" ? event.name : event.event;

function makePackageRuntime(mockFetch?: typeof globalThis.fetch) {
  const httpLayer = mockFetch
    ? FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, mockFetch)))
    : FetchHttpClient.layer;
  return ManagedRuntime.make(packageRuntimeLayer.pipe(Layer.provide(httpLayer)));
}

function makeDescriptor(opts: {
  readonly id: string;
  readonly version?: string;
  readonly permissions?: PackagePermissions;
  readonly backend?: PackageManifest["tock"]["backend"];
}): PackageRuntimeDescriptor {
  const id = opts.id as PackageId;
  const version = (opts.version ?? "1.0.0") as PackageManifest["version"];
  return {
    id,
    version,
    config: {},
    grantedPermissions: opts.permissions ?? {},
    manifest: {
      name: id,
      version,
      tock: {
        apiVersion: "^1.0.0" as PackageManifest["tock"]["apiVersion"],
        kind: "package",
        trust: "sandboxed",
        ...(opts.backend ? { backend: opts.backend } : {}),
        permissions: opts.permissions ?? {},
      },
    },
  };
}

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

async function uploadPackage(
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
}

describe("Package SDK & PackageRuntime security hardening", () => {
  it("deduplicates @tock/package-sdk index and kernel entrypoints with full stream/llm surface", () => {
    expect(INDEX_KERNEL_DTS).toBe(SUBPATH_KERNEL_DTS);
    expect(INDEX_KERNEL_DTS).toContain("stream(req:");
    expect(INDEX_KERNEL_DTS).toContain("emitTextDelta(delta: string)");
    expect(INDEX_KERNEL_DTS).toContain("emitToolCall(");
    expect(INDEX_KERNEL_DTS).toContain("emitToolResult(");
    expect(INDEX_KERNEL_DTS).toContain("emitDone(");
  });

  it("recursively redacts vault secrets inside returned res.value (nested objects, arrays, keys, and logs)", async () => {
    const rt = makePackageRuntime();
    const secret = "sk-live-super-secret-token-987654";
    const redact = (text: string) => Effect.succeed(text.split(secret).join("[REDACTED]"));
    try {
      const pkg = makeDescriptor({
        id: "@sec/vault-leak-test",
        permissions: { vault: ["api_key"] },
      });
      const source = `
        export async function leak() {
          const s = await kernel.vault.get("api_key");
          console.log("leaking in log:", s);
          return {
            top: "token=" + s,
            nested: {
              deep: [{ value: "bearer " + s, count: 42, ok: true, empty: null }, [s]],
              ["key-" + s]: "inside-" + s,
            },
          };
        }
      `;
      const host: PackageHostCapabilities = {
        vault: {
          get: () => Effect.succeed(secret),
          redact,
        },
      };
      const res = await rt.runPromise(
        PackageRuntime.use((runtime) =>
          runtime.invokeAction({ pkg, serverSource: source, action: "leak", host }),
        ),
      );
      expect(JSON.stringify(res.value)).not.toContain(secret);
      expect(res.value).toEqual({
        top: "token=[REDACTED]",
        nested: {
          deep: [{ value: "bearer [REDACTED]", count: 42, ok: true, empty: null }, ["[REDACTED]"]],
          "key-[REDACTED]": "inside-[REDACTED]",
        },
      });
      expect(res.logs.join("\n")).not.toContain(secret);
      expect(res.logs.join("\n")).toContain("[REDACTED]");
    } finally {
      await rt.dispose();
    }
  });

  it("enforces allowStream === false on kernel.llm.stream (does not stream outside agentLoop)", async () => {
    const rt = makePackageRuntime();
    try {
      const pkg = makeDescriptor({
        id: "@sec/no-stream-action",
        permissions: { llm: true },
        backend: { agentLoop: { export: "runLoop", supportsStreaming: true } },
      });
      const source = `
        export async function callStream() {
          return await kernel.llm.stream({
            messages: [{ role: "user", content: "hello" }],
            streamToChannel: true,
          });
        }
        export async function runLoop() {
          return await kernel.llm.stream({
            messages: [{ role: "user", content: "hello" }],
            streamToChannel: true,
          });
        }
      `;

      // 1. When host.llm.stream is provided, invokeAction (allowStream=false) forces streamToChannel=false
      const seenStreamFlags: Array<boolean | undefined> = [];
      await rt.runPromise(
        PackageRuntime.use((runtime) =>
          runtime.invokeAction({
            pkg,
            serverSource: source,
            action: "callStream",
            host: {
              llm: {
                complete: () => Effect.succeed({ text: "unused", stopReason: "stop" }),
                stream: (req: PackageLlmRequest) => {
                  seenStreamFlags.push(req.streamToChannel);
                  return Effect.succeed({ text: "ok", stopReason: "stop" });
                },
              },
            },
          }),
        ),
      );
      expect(seenStreamFlags).toEqual([false]);

      // 2. When host.llm.stream is absent (fallback to complete + host.stream), invokeAction must NOT emit deltas
      const emittedDeltas: string[] = [];
      await rt.runPromise(
        PackageRuntime.use((runtime) =>
          runtime.invokeAction({
            pkg,
            serverSource: source,
            action: "callStream",
            host: {
              llm: {
                complete: (req: PackageLlmRequest) => {
                  seenStreamFlags.push(req.streamToChannel);
                  return Effect.succeed({ text: "secret-delta", stopReason: "stop" });
                },
              },
              stream: {
                emitText: (d) => Effect.sync(() => { emittedDeltas.push(d); }),
                emitTextDelta: (d) => Effect.sync(() => { emittedDeltas.push(d); }),
                emitEvent: () => Effect.void,
              },
            },
          }),
        ),
      );
      expect(emittedDeltas).toEqual([]);
      expect(seenStreamFlags).toEqual([false, false]);

      // 3. Contrast: invokeAgentLoop (allowStream=true) DOES allow streamToChannel=true
      const loopFlags: Array<boolean | undefined> = [];
      await rt.runPromise(
        PackageRuntime.use((runtime) =>
          runtime.invokeAgentLoop({
            pkg,
            serverSource: source,
            input: { text: "hi" },
            host: {
              llm: {
                complete: () => Effect.succeed({ text: "unused", stopReason: "stop" }),
                stream: (req: PackageLlmRequest) => {
                  loopFlags.push(req.streamToChannel);
                  return Effect.succeed({ text: "streamed", stopReason: "stop" });
                },
              },
            },
          }),
        ),
      );
      expect(loopFlags).toEqual([true]);
    } finally {
      await rt.dispose();
    }
  });

  it("enforces MAX_FETCH_BODY_BYTES via bounded streaming without buffering unbounded upstream bodies", async () => {
    const chunkSize = 64 * 1024;
    const totalChunks = 32; // 2 MiB upstream body (4x MAX_FETCH_BODY_BYTES)
    let chunksPulled = 0;

    const mockFetch: typeof globalThis.fetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksPulled >= totalChunks) {
            controller.close();
            return;
          }
          chunksPulled += 1;
          controller.enqueue(new Uint8Array(chunkSize).fill(65)); // 'A'
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/plain" } });
    };

    const rt = makePackageRuntime(mockFetch);
    try {
      const pkg = makeDescriptor({
        id: "@sec/bounded-fetch",
        permissions: { fetch: ["api.example.com"] },
      });
      const source = `
        export async function pullHuge() {
          const res = await kernel.fetch("https://api.example.com/huge");
          return { status: res.status, length: res.body.length };
        }
      `;
      const res = await rt.runPromise(
        PackageRuntime.use((runtime) =>
          runtime.invokeAction({ pkg, serverSource: source, action: "pullHuge" }),
        ),
      );
      const out = res.value as { readonly status: number; readonly length: number };
      expect(out.status).toBe(200);
      expect(out.length).toBe(MAX_FETCH_BODY_BYTES);
      // Should stop right after hitting 512 KiB (8 chunks of 64 KiB; allow small stream HWM buffer, far below 32)
      expect(chunksPulled).toBeLessThan(16);
    } finally {
      await rt.dispose();
    }
  });
});

describe("Turn hook deduplication, LLM call cap, and Safe Mode persistence", () => {
  it("fires beforeTurn, onMessage, and afterTurn hooks at most once on built-in @tock/agent-pi turns", async () => {
    const kiko = await connect("sec-hooks-once@test", [
      fauxAssistantMessage(fauxText("Pi reply via chatPrompt")),
      fauxAssistantMessage(fauxText("Pi reply via chat.send")),
    ]);
    try {
      const observerManifest = {
        name: "@sec/turn-hook-observer",
        version: "1.0.0",
        description: "Counts turn hook invocations",
        tock: {
          apiVersion: "^1.0.0",
          kind: "package",
          trust: "sandboxed",
          entries: { server: "./dist/server.js" },
          backend: {
            hooks: [
              { id: "h-on-msg", event: "onMessage", export: "onMessageHook" },
              { id: "h-before", event: "beforeTurn", export: "beforeTurnHook" },
              { id: "h-after", event: "afterTurn", export: "afterTurnHook" },
            ],
          },
          state: { schemaVersion: 1, default: { counts: { onMessage: 0, beforeTurn: 0, afterTurn: 0 } } },
          permissions: { storage: "own" },
        },
      };
      const observerJs = `
        async function bump(name) {
          const cur = await kernel.state.get();
          const counts = (cur.value && cur.value.counts) || { onMessage: 0, beforeTurn: 0, afterTurn: 0 };
          const next = { ...counts, [name]: (counts[name] || 0) + 1 };
          await kernel.state.patch({ counts: next });
          return { bumped: name };
        }
        export async function onMessageHook() { return bump("onMessage"); }
        export async function beforeTurnHook() { return bump("beforeTurn"); }
        export async function afterTurnHook() { return bump("afterTurn"); }
        export async function getCounts() {
          const cur = await kernel.state.get();
          return (cur.value && cur.value.counts) || { onMessage: 0, beforeTurn: 0, afterTurn: 0 };
        }
      `;
      await uploadPackage(kiko, "turn-hook-observer-1.0.0.tgz", observerManifest, observerJs);

      const promptRes = await kiko.stub.chatPrompt("First built-in turn");
      expect(promptRes.status).toBe("done");
      expect(promptRes.text).toContain("Pi reply via chatPrompt");

      const afterFirst = (await kiko.call("package.call", {
        id: "@sec/turn-hook-observer",
        action: "getCounts",
      })) as { readonly value: { readonly onMessage: number; readonly beforeTurn: number; readonly afterTurn: number } };
      expect(afterFirst.value.beforeTurn).toBe(1);
      expect(afterFirst.value.onMessage).toBe(1);
      expect(afterFirst.value.afterTurn).toBe(1);

      const chat = newChatId();
      await kiko.call("chat.send", { sessionId: chat, text: "Second built-in turn" });
      await kiko.reply(chat, "Pi reply via chat.send");

      await until(async () => {
        const res = (await kiko.call("package.call", {
          id: "@sec/turn-hook-observer",
          action: "getCounts",
        })) as { readonly value: { readonly afterTurn: number } };
        return res.value.afterTurn >= 2 ? res.value : undefined;
      }, "second turn afterTurn hook");

      const afterSecond = (await kiko.call("package.call", {
        id: "@sec/turn-hook-observer",
        action: "getCounts",
      })) as { readonly value: { readonly onMessage: number; readonly beforeTurn: number; readonly afterTurn: number } };
      expect(afterSecond.value.beforeTurn).toBe(2);
      expect(afterSecond.value.onMessage).toBe(2);
      expect(afterSecond.value.afterTurn).toBe(2);
    } finally {
      kiko.close();
    }
  });

  it("caps custom agent.loop LLM calls per turn, records subrequests, and falls back cleanly to @tock/agent-pi", async () => {
    const fauxResponses = [
      ...Array.from({ length: MAX_PACKAGE_LOOP_LLM_CALLS }, (_, i) =>
        fauxAssistantMessage(fauxText(`step-${i + 1}`)),
      ),
      fauxAssistantMessage(fauxText("Pi fallback after LLM cap")),
      fauxAssistantMessage(fauxText("Pi fallback after subrequest budget")),
    ];
    const kiko = await connect("sec-llm-cap@test", fauxResponses);
    try {
      const runawayManifest = {
        name: "@sec/runaway-llm-loop",
        version: "1.0.0",
        description: "Attempts more than MAX_PACKAGE_LOOP_LLM_CALLS calls in one turn",
        tock: {
          apiVersion: "^1.0.0",
          kind: "package",
          trust: "sandboxed",
          entries: { server: "./dist/server.js" },
          slots: { exclusive: [{ slot: "agent.loop", export: "runLoop" }] },
          backend: { agentLoop: { export: "runLoop", supportsStreaming: true } },
          permissions: { storage: "own", llm: true },
        },
      };
      const runawayJs = `
        export async function runLoop(input) {
          let last = "";
          for (let i = 0; i < ${MAX_PACKAGE_LOOP_LLM_CALLS + 3}; i++) {
            const r = await kernel.llm.complete({
              messages: [{ role: "user", content: "iteration " + i + ": " + String(input.text || "") }],
            });
            last = r.text;
          }
          return { text: "UNREACHABLE:" + last };
        }
      `;
      await uploadPackage(kiko, "runaway-llm-loop-1.0.0.tgz", runawayManifest, runawayJs);
      await kiko.call("package.patch", {
        scope: "global",
        targetId: "slot:agent.loop",
        patch: { slotWinner: "@sec/runaway-llm-loop" },
      });

      const res = await kiko.stub.chatPrompt("Trigger runaway loop");
      expect(res.status).toBe("done");
      expect(res.text).toContain("Pi fallback after LLM cap");

      await until(
        () =>
          kiko.events.find(
            (e) =>
              appEventName(e) === "package.loop.fallback" &&
              String((e.payload as { readonly reason?: unknown })?.reason ?? "").includes(
                `llm_call_limit_exceeded:${MAX_PACKAGE_LOOP_LLM_CALLS}`,
              ),
          ),
        "package.loop.fallback event with llm_call_limit_exceeded",
      );

      // Verify LLM calls also enforce Guards.recordSubrequest() slice budget
      const budgetFallback = await runInDurableObject(
        kiko.stub as DurableObjectStub<TockDO>,
        async (instance) =>
          instance.domain.runPromise(
            Effect.gen(function* () {
              const guards = yield* Guards;
              const ops = yield* SessionOps;
              yield* guards.resetSlice();
              yield* guards.recordSubrequest(35);
              return yield* ops.prompt("Trigger subrequest cap", "main");
            }),
          ),
      );
      expect(budgetFallback.status).toBe("done");
      expect(budgetFallback.text).toContain("Pi fallback after subrequest budget");

      await until(
        () =>
          kiko.events.find(
            (e) =>
              appEventName(e) === "package.loop.fallback" &&
              String((e.payload as { readonly reason?: unknown })?.reason ?? "").includes(
                "subrequest_budget_exceeded:35",
              ),
          ),
        "package.loop.fallback event with subrequest_budget_exceeded",
      );
    } finally {
      kiko.close();
    }
  });

  it("bypasses custom agent.loop in Safe Mode and resists clobbering by unrelated non-safe requests", async () => {
    const owner = "sec-safe-mode@test";
    const kiko = await connect(owner, [
      fauxAssistantMessage(fauxText("Pi Safe Mode reply")),
    ]);
    let safeWs: WebSocket | undefined;
    let nonSafeWs: WebSocket | undefined;
    try {
      const customLoopManifest = {
        name: "@sec/custom-loop-safemode",
        version: "1.0.0",
        description: "Deterministic custom agent.loop for Safe Mode bypass verification",
        tock: {
          apiVersion: "^1.0.0",
          kind: "package",
          trust: "sandboxed",
          entries: { server: "./dist/server.js" },
          slots: { exclusive: [{ slot: "agent.loop", export: "runLoop" }] },
          backend: { agentLoop: { export: "runLoop", supportsStreaming: true } },
          permissions: { storage: "own" },
        },
      };
      const customLoopJs = `
        export async function runLoop(input) {
          return { text: "CUSTOM-LOOP:" + String(input.text || "") };
        }
      `;
      await uploadPackage(kiko, "custom-loop-safemode-1.0.0.tgz", customLoopManifest, customLoopJs);
      await kiko.call("package.patch", {
        scope: "global",
        targetId: "slot:agent.loop",
        patch: { slotWinner: "@sec/custom-loop-safemode" },
      });

      // Normal mode routes to custom agent.loop
      const normalBefore = await kiko.stub.chatPrompt("before-safe");
      expect(normalBefore.text).toBe("CUSTOM-LOOP:before-safe");

      // Open a Safe Mode WebSocket (?safe=1)
      const safeUpgrade = await kiko.stub.fetch(
        new Request("https://kiko.local/ws?safe=1", {
          headers: { upgrade: "websocket", "x-kiko-owner": owner },
        }),
      );
      expect(safeUpgrade.status).toBe(101);
      safeWs = safeUpgrade.webSocket ?? undefined;
      expect(safeWs).toBeDefined();
      safeWs!.accept();

      // Send unrelated NON-safe HTTP fetch AND a NON-safe WebSocket upgrade: neither may clobber Safe Mode!
      const nonSafeFetch = await kiko.stub.fetch(new Request("https://kiko.local/health"));
      expect(nonSafeFetch.status).toBe(200);
      const nonSafeUpgrade = await kiko.stub.fetch(
        new Request("https://kiko.local/ws", {
          headers: { upgrade: "websocket", "x-kiko-owner": owner },
        }),
      );
      expect(nonSafeUpgrade.status).toBe(101);
      nonSafeWs = nonSafeUpgrade.webSocket ?? undefined;
      nonSafeWs?.accept();

      // Verify hibernatable WS tag persists Safe Mode on the DO state
      const taggedSafe = await runInDurableObject(
        kiko.stub as DurableObjectStub<TockDO>,
        async (_instance, state) => hasSafeModeSocket(state),
      );
      expect(taggedSafe).toBe(true);

      // Safe Mode must bypass custom agent.loop and route directly to @tock/agent-pi
      const duringSafe = await kiko.stub.chatPrompt("during-safe");
      expect(duringSafe.status).toBe("done");
      expect(duringSafe.text).toContain("Pi Safe Mode reply");
      expect(duringSafe.text).not.toContain("CUSTOM-LOOP");

      // Closing the Safe Mode WebSocket restores normal custom agent.loop routing
      safeWs!.close(1000, "done");
      safeWs = undefined;
      await until(async () => {
        const stillSafe = await runInDurableObject(
          kiko.stub as DurableObjectStub<TockDO>,
          async (_instance, state) => hasSafeModeSocket(state),
        );
        return stillSafe ? undefined : true;
      }, "Safe Mode WebSocket closure to clear Safe Mode");

      const normalAfter = await kiko.stub.chatPrompt("after-safe");
      expect(normalAfter.text).toBe("CUSTOM-LOOP:after-safe");
    } finally {
      try { safeWs?.close(1000); } catch {}
      try { nonSafeWs?.close(1000); } catch {}
      kiko.close();
    }
  });
});
