import { env, runInDurableObject } from "cloudflare:test";
import type { PackageId } from "@kiko/protocol/packages";
import * as Bytes from "effect/Bytes";
import * as Effect from "effect/Effect";
import * as Tar from "effect/encoding/Tar";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vitest";
import worker from "../src/index.js";
import type { TockDO } from "../src/do/index.js";
import type { TockActorDO } from "../src/do/TockActorDO.js";
import { PackageManager } from "../src/packages/Manager.js";
import { PackageRegistry } from "../src/packages/Registry.js";
import type { WorkerEnv } from "../src/worker-env.js";

declare global {
  interface ImportMeta {
    readonly glob: (
      pattern: string,
      options: { readonly query: "?raw"; readonly import: "default"; readonly eager: true },
    ) => Readonly<Record<string, string>>;
  }
}

const testEnv = env as unknown as WorkerEnv;
const REGISTRY_RAW = import.meta.glob("../../../registry/*/{package.json,shared.ts,server.ts,ui.tsx}", {
  query: "?raw",
  import: "default",
  eager: true,
});

function readRegistryFile(pkgDir: string, filename: string): string | undefined {
  const suffix = `/registry/${pkgDir}/${filename}`;
  for (const [key, value] of Object.entries(REGISTRY_RAW)) {
    if (key.endsWith(suffix)) return value;
  }
  return undefined;
}

function skipQuoted(src: string, start: number): number {
  const quote = src[start];
  for (let i = start + 1; i < src.length; i++) {
    if (src[i] === "\\") {
      i++;
      continue;
    }
    if (src[i] === quote) return i + 1;
  }
  return src.length;
}

function findMatching(src: string, openIdx: number, openCh: string, closeCh: string): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\"" || ch === "'" || ch === "`") {
      i = skipQuoted(src, i) - 1;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh && --depth === 0) return i;
  }
  return src.length - 1;
}

function stripInterfacesAndTypes(src: string): string {
  let out = "";
  for (let i = 0; i < src.length; ) {
    const atLineStart = i === 0 || src[i - 1] === "\n";
    if (atLineStart) {
      const slice = src.slice(i);
      const iface = /^(?:export\s+)?interface\s+\w+(?:\s*<[^>]*>)?\s*\{/.exec(slice);
      if (iface) {
        i = findMatching(src, i + iface[0].length - 1, "{", "}") + 1;
        continue;
      }
      const alias = /^(?:export\s+)?type\s+\w+(?:\s*<[^>]*>)?\s*=\s*[^\n]+/.exec(slice);
      if (alias) {
        i += alias[0].length;
        continue;
      }
    }
    out += src[i++]!;
  }
  return out;
}

interface DelimDepth {
  p: number;
  b: number;
  k: number;
  a: number;
}

function stepDepth(d: DelimDepth, ch: string): void {
  if (ch === "(") d.p++;
  else if (ch === ")") d.p--;
  else if (ch === "{") d.b++;
  else if (ch === "}") d.b--;
  else if (ch === "[") d.k++;
  else if (ch === "]") d.k--;
  else if (ch === "<") d.a++;
  else if (ch === ">") d.a--;
}

function stripParamTypes(paramList: string): string {
  const parts: string[] = [];
  let cur = "";
  const d: DelimDepth = { p: 0, b: 0, k: 0, a: 0 };
  for (const ch of paramList) {
    stepDepth(d, ch);
    if (ch === "," && !d.p && !d.b && !d.k && !d.a) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);

  return parts
    .map((raw) => {
      const trimmed = raw.trim();
      const nameMatch = /^(\.\.\.)?(\w+)\??/.exec(trimmed);
      if (!nameMatch) return trimmed;
      const prefix = `${nameMatch[1] ?? ""}${nameMatch[2]!}`;
      const pd: DelimDepth = { p: 0, b: 0, k: 0, a: 0 };
      for (let i = nameMatch[0].length; i < trimmed.length; i++) {
        const ch = trimmed[i]!;
        if (ch === "=" && trimmed[i + 1] !== ">" && !pd.p && !pd.b && !pd.a) {
          return `${prefix} ${trimmed.slice(i)}`;
        }
        stepDepth(pd, ch);
      }
      return prefix;
    })
    .filter(Boolean)
    .join(", ");
}

function stripFunctionSignatures(src: string): string {
  let out = "";
  let lastIdx = 0;
  for (const match of src.matchAll(/(export\s+)?(async\s+)?function\s+(\w+)\s*\(/g)) {
    const openParen = match.index! + match[0].length - 1;
    const closeParen = findMatching(src, openParen, "(", ")");
    const params = stripParamTypes(src.slice(openParen + 1, closeParen));

    let bodyStart = closeParen + 1;
    while (bodyStart < src.length && /\s/.test(src[bodyStart]!)) bodyStart++;
    if (src[bodyStart] === ":") {
      const d: DelimDepth = { p: 0, b: 0, k: 0, a: 0 };
      for (let i = bodyStart + 1; i < src.length; i++) {
        const ch = src[i]!;
        if (ch === "{" && !d.a && !d.p && !d.b) {
          bodyStart = i;
          break;
        }
        stepDepth(d, ch);
      }
    }
    out += `${src.slice(lastIdx, openParen + 1)}${params}) `;
    lastIdx = bodyStart;
  }
  return out + src.slice(lastIdx);
}

function stripTypeScript(src: string): string {
  const cleaned = src
    .replace(/\/\*\*\s*@jsx\s+\w+\s*\*\//g, "")
    .replace(/^import\s+type\s+\{[^}]*\}\s+from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^import\s+\{[^}]*\}\s+from\s+["']\.\/shared["'];?\s*$/gm, "");
  return stripFunctionSignatures(stripInterfacesAndTypes(cleaned))
    .replace(/^(\s*(?:export\s+)?(?:const|let)\s+\w+)\s*:\s*[^=\n]+=/gm, "$1 =")
    .replace(/\((\w+)\)\s*:\s*\w+\s+is\s+\w+\s*=>/g, "($1) =>")
    .replace(/\bnew\s+(Set|Map)<[^>()]+>\(/g, "new $1(")
    .replace(/\.(usePackageState|callServer)<[^>()]+>\(/g, ".$1(")
    .replace(/\s+as\s+Record<[^>]+>/g, "")
    .replace(/(\b\w+\[\d+\])!/g, "$1")
    .replace(/\(globalThis\s+as\s+\{[^}]+\}\)/g, "globalThis");
}

function parseJsxElement(src: string, start: number): { readonly code: string; readonly end: number } {
  let i = start + 1;
  while (i < src.length && /[A-Za-z0-9_-]/.test(src[i]!)) i++;
  const tag = src.slice(start + 1, i);
  const attrs: string[] = [];
  let selfClosing = false;

  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i]!)) i++;
    if (src[i] === "/" && src[i + 1] === ">") {
      selfClosing = true;
      i += 2;
      break;
    }
    if (src[i] === ">") {
      i++;
      break;
    }
    const nameStart = i;
    while (i < src.length && /[A-Za-z0-9_-]/.test(src[i]!)) i++;
    const name = src.slice(nameStart, i);
    while (i < src.length && /\s/.test(src[i]!)) i++;
    let valueCode = "true";
    if (src[i] === "=") {
      i++;
      while (i < src.length && /\s/.test(src[i]!)) i++;
      if (src[i] === "\"" || src[i] === "'") {
        const endStr = skipQuoted(src, i);
        valueCode = src.slice(i, endStr);
        i = endStr;
      } else if (src[i] === "{") {
        const closeBrace = findMatching(src, i, "{", "}");
        valueCode = compileJsx(src.slice(i + 1, closeBrace));
        i = closeBrace + 1;
      }
    }
    attrs.push(`${JSON.stringify(name)}: ${valueCode}`);
  }

  const propsCode = attrs.length > 0 ? `{ ${attrs.join(", ")} }` : "null";
  if (selfClosing) return { code: `_h(${JSON.stringify(tag)}, ${propsCode})`, end: i };

  const children: string[] = [];
  const closeToken = `</${tag}>`;
  while (i < src.length) {
    if (src.startsWith(closeToken, i)) {
      i += closeToken.length;
      break;
    }
    if (src[i] === "{") {
      const closeBrace = findMatching(src, i, "{", "}");
      const inner = compileJsx(src.slice(i + 1, closeBrace)).trim();
      if (inner) children.push(inner);
      i = closeBrace + 1;
    } else if (src[i] === "<" && /[a-z]/.test(src[i + 1] ?? "")) {
      const nested = parseJsxElement(src, i);
      children.push(nested.code);
      i = nested.end;
    } else {
      const textStart = i;
      while (i < src.length && src[i] !== "<" && src[i] !== "{") i++;
      const text = src.slice(textStart, i).replace(/\s+/g, " ").trim();
      if (text) children.push(JSON.stringify(text));
    }
  }
  return { code: `_h(${[JSON.stringify(tag), propsCode, ...children].join(", ")})`, end: i };
}

function compileJsx(src: string): string {
  let out = "";
  for (let i = 0; i < src.length; ) {
    const ch = src[i]!;
    if (ch === "\"" || ch === "'" || ch === "`") {
      const end = skipQuoted(src, i);
      out += src.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "<" && /[a-z]/.test(src[i + 1] ?? "")) {
      const prev = out.trimEnd().slice(-1);
      if (!prev || "(=?:,[!&|;>".includes(prev) || /\breturn$/.test(out.trimEnd())) {
        const parsed = parseJsxElement(src, i);
        out += parsed.code;
        i = parsed.end;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function bundleRegistryModule(sharedTs: string, entrySrc: string, isJsx: boolean): string {
  const sharedJs = stripTypeScript(sharedTs).replace(/^export\s+/gm, "");
  const entryJs = stripTypeScript(entrySrc);
  const compiledEntry = isJsx ? compileJsx(entryJs) : entryJs;
  const imports: string[] = [];
  const body: string[] = [];
  for (const line of compiledEntry.split("\n")) {
    if (/^\s*import\s+/.test(line)) imports.push(line);
    else body.push(line);
  }
  return [...imports, "", sharedJs, "", ...body].join("\n");
}

async function packRegistryTgz(pkgDir: string): Promise<Uint8Array<ArrayBuffer>> {
  const manifestRaw = readRegistryFile(pkgDir, "package.json");
  const sharedRaw = readRegistryFile(pkgDir, "shared.ts");
  if (!manifestRaw || !sharedRaw) throw new Error(`Missing registry/${pkgDir}/package.json or shared.ts`);

  const files: Record<string, string> = { "package.json": manifestRaw };
  const serverRaw = readRegistryFile(pkgDir, "server.ts");
  if (serverRaw) files["dist/server.js"] = bundleRegistryModule(sharedRaw, serverRaw, false);
  const uiRaw = readRegistryFile(pkgDir, "ui.tsx");
  if (uiRaw) files["dist/ui.js"] = bundleRegistryModule(sharedRaw, uiRaw, true);

  const entries = Object.entries(files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, content]) => Tar.file(`package/${path}`, content));
  const tarBytes = await Effect.runPromise(
    Stream.fromIterable(entries).pipe(
      Stream.pipeThroughChannel(Tar.encode()),
      Stream.runCollect,
      Effect.map((chunks) => Bytes.concat(chunks)),
    ),
  );
  const gzStream = new Blob([tarBytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(gzStream).arrayBuffer());
}

function tockStub(owner: string): DurableObjectStub<TockDO> {
  return testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as unknown as DurableObjectStub<TockDO>;
}

describe("Registry Reference Packages Dogfood (Real Cloudflare DO + djs WASM + TockActorDO)", () => {
  it("enforces zero apps/* imports and installs all 3 registry packages through full 4-stage PackageValidator", async () => {
    const rawEntries = Object.entries(REGISTRY_RAW);
    expect(rawEntries.length).toBe(11);
    for (const [path, source] of rawEntries) {
      expect(source, `${path} must never import from apps/`).not.toMatch(
        /(?:from|import\s*\(|require\s*\()\s*["'][^"']*(?:(?:^|\/)apps\/|@kiko\/(?:server|web))/,
      );
    }

    const [pomoBytes, proseBytes, coworkersBytes] = await Promise.all([
      packRegistryTgz("tock-pomodoro"),
      packRegistryTgz("tock-streamed-prose"),
      packRegistryTgz("tock-coworkers"),
    ]);

    const installed = await runInDurableObject(tockStub("dogfood-install-all@test"), (instance) =>
      instance.domain.runPromise(
        PackageManager.use((manager) =>
          Effect.all([
            manager.installFromBytes({ bytes: pomoBytes, sourceRef: "registry:tock-pomodoro", approvePermissions: true }),
            manager.installFromBytes({ bytes: proseBytes, sourceRef: "registry:tock-streamed-prose", approvePermissions: true }),
            manager.installFromBytes({ bytes: coworkersBytes, sourceRef: "registry:tock-coworkers", approvePermissions: true }),
          ]),
        ),
      ),
    );

    expect(installed.map((item) => item.record.id)).toEqual(["@tock/pomodoro", "@tock/streamed-prose", "@tock/coworkers"]);
    for (const item of installed) {
      expect(item.validation.ok).toBe(true);
      expect(item.validation.issues).toEqual([]);
    }
    expect(installed[0]!.validation.exports).toEqual(
      expect.arrayContaining([
        "pomodoro_start", "pomodoro_stop", "pomodoro_status", "renderPromptContext", "pomodoro_tick",
        "PomodoroOverlay", "PomodoroHeaderPill",
      ]),
    );
    expect(installed[1]!.validation.exports).toContain("StreamedProseMessage");
    expect(installed[1]!.validation.imports).toContain("@tock/sdk");
    expect(installed[2]!.validation.exports).toEqual(
      expect.arrayContaining([
        "runCoworkersLoop", "onMessage", "coworkerAction", "coworker_assign", "coworker_list", "CoworkersNav",
      ]),
    );
  });

  it("runs @tock/pomodoro pomodoro_start -> renderPromptContext -> pomodoro_tick completion and stop", async () => {
    const owner = "dogfood-pomodoro@test";
    const pomoBytes = await packRegistryTgz("tock-pomodoro");
    const pkgId = "@tock/pomodoro" as PackageId;

    const result = await runInDurableObject(tockStub(owner), (instance) =>
      instance.domain.runPromise(
        Effect.gen(function* () {
          const manager = yield* PackageManager;
          const registry = yield* PackageRegistry;
          const install = yield* manager.installFromBytes({ bytes: pomoBytes, sourceRef: "registry:tock-pomodoro", approvePermissions: true });
          const startRes = yield* manager.invokeTool({ packageId: pkgId, toolName: "pomodoro_start", args: { minutes: 25, label: "Dogfood registry pipeline" }, bridge: { owner } });
          const statusRes = yield* manager.invokeTool({ packageId: pkgId, toolName: "pomodoro_status", args: {}, bridge: { owner } });
          const promptWhileRunning = yield* manager.renderActivePromptContexts({ channelId: null, bridge: { owner } });
          const startedAt = (startRes.value as { readonly state: { readonly startedAt: number } }).state.startedAt;
          const tickRes = yield* manager.dispatchAlarm({ packageId: pkgId, alarmName: "pomodoro_tick", payload: { label: "Dogfood registry pipeline", startedAt }, owner });
          const promptAfterTick = yield* manager.renderActivePromptContexts({ channelId: null, bridge: { owner } });
          const stateAfterTick = yield* registry.getState(pkgId);
          yield* manager.invokeTool({ packageId: pkgId, toolName: "pomodoro_start", args: { minutes: 10, label: "Short sprint" }, bridge: { owner } });
          const stopRes = yield* manager.invokeTool({ packageId: pkgId, toolName: "pomodoro_stop", args: {}, bridge: { owner } });
          return { install, startRes, statusRes, promptWhileRunning, tickRes, promptAfterTick, stateAfterTick, stopRes };
        }),
      ),
    );

    expect(result.install.validation.ok).toBe(true);
    const startedVal = result.startRes.value as { readonly ok: boolean; readonly scheduleId: string; readonly state: { readonly status: string; readonly durationMinutes: number } };
    expect(startedVal.ok).toBe(true);
    expect(startedVal.scheduleId.length).toBeGreaterThan(0);
    expect(startedVal.state).toMatchObject({ status: "running", durationMinutes: 25 });
    expect((result.statusRes.value as { readonly formattedRemaining: string }).formattedRemaining).toMatch(/^\d{2}:\d{2}$/);
    expect(result.promptWhileRunning).toContain('Active Pomodoro timer:');
    expect(result.promptWhileRunning).toContain('25m session on "Dogfood registry pipeline"');
    expect(result.tickRes.handled).toBe(true);
    expect(result.tickRes.value).toMatchObject({ completed: true, notified: true, state: { status: "completed", completedCount: 1 } });
    expect(result.promptAfterTick).toBe("");
    expect(result.stateAfterTick.value).toMatchObject({ status: "completed", completedCount: 1 });
    expect(result.stopRes.value).toMatchObject({ ok: true, cancelled: true, state: { status: "idle" } });
  });

  it("runs @tock/coworkers runCoworkersLoop with isolated TockActorDO instances, streams output, and leaves zero leaked actors on uninstall", async () => {
    const owner = "dogfood-coworkers@test";
    const coworkersBytes = await packRegistryTgz("tock-coworkers");
    const pkgId = "@tock/coworkers" as PackageId;
    const textDeltas: string[] = [];
    const donePayloads: unknown[] = [];

    const run = await runInDurableObject(tockStub(owner), (instance) =>
      instance.domain.runPromise(
        Effect.gen(function* () {
          const manager = yield* PackageManager;
          const registry = yield* PackageRegistry;

          const beforeWinner = yield* registry.getExclusiveWinner("agent.loop", "global");
          const install = yield* manager.installFromBytes({ bytes: coworkersBytes, sourceRef: "registry:tock-coworkers", approvePermissions: true });
          const activeWinner = yield* registry.getExclusiveWinner("agent.loop", "global");

          const loopOut = yield* manager.runAgentLoop({
            channelId: "chat-dogfood",
            scope: "global",
            loopInput: { text: "Design and verify the registry dogfood pipeline" },
            bridge: {
              owner,
              llm: {
                complete: () => Effect.succeed({ text: "unused", model: "faux", stopReason: "stop" as const }),
                stream: () =>
                  Effect.sync(() => {
                    const synth = "Synthesis: Maya and Kai aligned on the build and test plan.";
                    textDeltas.push(synth);
                    return { text: synth, model: "faux", stopReason: "stop" as const };
                  }),
              },
              stream: {
                emitText: (delta) => Effect.sync(() => { textDeltas.push(delta); }),
                emitTextDelta: (delta) => Effect.sync(() => { textDeltas.push(delta); }),
                emitDone: (meta) => Effect.sync(() => { donePayloads.push(meta); }),
                emitEvent: () => Effect.void,
              },
            },
          });

          const listAfterLoop = yield* manager.invokeTool({ packageId: pkgId, toolName: "coworker_list", args: {}, bridge: { owner } });
          const assignMaya = yield* manager.invokeTool({ packageId: pkgId, toolName: "coworker_assign", args: { coworkerId: "maya", task: "Review manifest schema constraints" }, bridge: { owner } });
          const actorsBeforeUninstall = yield* manager.listActors(pkgId);
          const uninstall = yield* manager.uninstall(pkgId, owner);
          const actorsAfterUninstall = yield* manager.listActors(pkgId);
          const afterWinner = yield* registry.getExclusiveWinner("agent.loop", "global");
          const recordAfterUninstall = yield* registry.get(pkgId);

          return {
            beforeWinner, install, activeWinner, loopOut, listAfterLoop, assignMaya,
            actorsBeforeUninstall, uninstall, actorsAfterUninstall, afterWinner, recordAfterUninstall,
          };
        }),
      ),
    );

    expect(run.beforeWinner).toBe("@tock/agent-pi");
    expect(run.install.validation.ok).toBe(true);
    expect(run.activeWinner).toBe("@tock/coworkers");
    expect(run.loopOut.kind).toBe("handled");
    if (run.loopOut.kind !== "handled") throw new Error("expected handled agent loop");
    expect(run.loopOut.packageId).toBe("@tock/coworkers");

    const loopVal = run.loopOut.result.value as {
      readonly text: string;
      readonly synthesized: boolean;
      readonly coworkers: readonly { readonly actorId: string; readonly taskCount: number }[];
    };
    expect(loopVal.synthesized).toBe(true);
    expect(loopVal.coworkers.map((c) => c.actorId)).toEqual(["coworker:maya", "coworker:kai"]);
    expect(loopVal.text).toContain("[Maya/research #1] Maya (research) processed: Design and verify the registry dogfood pipeline");
    expect(loopVal.text).toContain("[Kai/engineering #1] Kai (engineering) processed: Design and verify the registry dogfood pipeline");
    expect(loopVal.text).toContain("Synthesis: Maya and Kai aligned");
    expect(textDeltas.join("")).toContain("[Maya/research #1]");
    expect(textDeltas.join("")).toContain("Synthesis: Maya and Kai aligned");
    expect(donePayloads).toHaveLength(1);

    const listVal = run.listAfterLoop.value as {
      readonly activeCount: number;
      readonly coworkers: readonly { readonly status: string; readonly taskCount: number }[];
    };
    expect(listVal.activeCount).toBe(2);
    expect(listVal.coworkers.every((c) => c.status === "active" && c.taskCount === 1)).toBe(true);
    expect(run.assignMaya.value).toMatchObject({ actorId: "coworker:maya", taskCount: 2 });

    expect(run.actorsBeforeUninstall.map((a) => a.actorId).sort()).toEqual(["coworker:kai", "coworker:maya"]);
    expect(run.uninstall.destroyedActors).toBe(2);
    expect(run.actorsAfterUninstall).toEqual([]);
    expect(run.afterWinner).toBe("@tock/agent-pi");
    expect(run.recordAfterUninstall).toBeUndefined();

    const actorNamespace = testEnv.TOCK_ACTOR_DO;
    expect(actorNamespace).toBeDefined();
    for (const actorId of ["coworker:maya", "coworker:kai"]) {
      const actorStub = actorNamespace!.get(
        actorNamespace!.idFromName(`actor:${owner}:@tock/coworkers:${actorId}`),
      ) as unknown as DurableObjectStub<TockActorDO>;
      expect((await actorStub.getStatus()).initialized).toBe(false);
    }
  });

  it("installs @tock/streamed-prose, flips chat.message exclusive slot winner, and reverts cleanly on disable and uninstall", async () => {
    const owner = "dogfood-streamed-prose@test";
    const stub = tockStub(owner);
    const proseBytes = await packRegistryTgz("tock-streamed-prose");
    const pkgId = "@tock/streamed-prose" as PackageId;

    const flow = await runInDurableObject(stub, (instance) =>
      instance.domain.runPromise(
        Effect.gen(function* () {
          const manager = yield* PackageManager;
          const registry = yield* PackageRegistry;
          const beforeInstall = yield* registry.getExclusiveWinner("chat.message", "global");
          const install = yield* manager.installFromBytes({ bytes: proseBytes, sourceRef: "registry:tock-streamed-prose", approvePermissions: true });
          const afterInstall = yield* registry.getExclusiveWinner("chat.message", "global");
          yield* registry.toggle(pkgId, false);
          const afterDisable = yield* registry.getExclusiveWinner("chat.message", "global");
          yield* registry.toggle(pkgId, true);
          const afterReenable = yield* registry.getExclusiveWinner("chat.message", "global");
          return { beforeInstall, install, afterInstall, afterDisable, afterReenable };
        }),
      ),
    );

    expect(flow.beforeInstall).toBe("@tock/chat-bubbles");
    expect(flow.install.validation.ok).toBe(true);
    expect(flow.afterInstall).toBe("@tock/streamed-prose");
    expect(flow.afterDisable).toBe("@tock/chat-bubbles");
    expect(flow.afterReenable).toBe("@tock/streamed-prose");

    const uiAssetRes = await worker.fetch(
      new Request("https://tock.local/api/packages/pkg/%40tock%2Fstreamed-prose/1.0.0/dist/ui.js", {
        headers: { "x-kiko-owner": owner },
      }),
      testEnv,
    );
    expect(uiAssetRes.status).toBe(200);
    const uiAssetText = await uiAssetRes.text();
    expect(uiAssetText).toContain("StreamedProseMessage");
    expect(uiAssetText).toContain("@tock/sdk");

    const afterUninstall = await runInDurableObject(stub, (instance) =>
      instance.domain.runPromise(
        Effect.gen(function* () {
          const manager = yield* PackageManager;
          const registry = yield* PackageRegistry;
          yield* manager.uninstall(pkgId, owner);
          return {
            winner: yield* registry.getExclusiveWinner("chat.message", "global"),
            record: yield* registry.get(pkgId),
          };
        }),
      ),
    );
    expect(afterUninstall.winner).toBe("@tock/chat-bubbles");
    expect(afterUninstall.record).toBeUndefined();
  });
});
