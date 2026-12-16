import type { ScriptInterrupt, UnaryTag } from "@kiko/protocol";
import type { ArtifactManifest } from "@kiko/protocol/artifacts";
import { auditHtmlRender } from "@kiko/protocol/html-render";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Followups } from "../automation/Followups.js";
import { Files } from "../files/Files.js";
import { Workspace } from "../files/Workspace.js";
import { sha256Hex } from "../lib/crypto.js";
import { Mcp } from "../mcp/Mcp.js";
import type { BinaryAttachment, NormalizedImage } from "../mcp/mcp-result.js";
import { Memory } from "../memory/Memory.js";
import { Reports } from "../memory/Reports.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoSessions } from "../platform/DoSessions.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import { Artifacts } from "../storage/Artifacts.js";
import { Deliverables } from "../storage/Deliverables.js";
import { Vault } from "../storage/Vault.js";
import { createArtifactLockManager } from "./artifact-host-fns.js";
import { buildBaseHostFunctions, type DjsHostRequirements } from "./djs-host-fns.js";
import type { Sandbox, SandboxOptions } from "./djs-wasm.js";
import { Guards } from "./Guards.js";
import { ScriptJournal } from "./script-journal.js";
import {
  buildDefaultJournaledOpPolicies,
  DEFAULT_YIELD_SUBREQUEST_THRESHOLD,
  isFuelExhaustedError,
  wrapReplayableHostFunctions,
  type JournaledOpPolicy,
} from "./script-replay.js";

const KIKO_CODEMODE_METHODS = `
  function fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; ok: boolean; body: string }>;
  function callMcp(server: string, tool: string, args?: Record<string, unknown>): Promise<unknown>;
  function rpc(method: string, payload?: Record<string, unknown>): Promise<unknown>;
  function askApproval(title: string, details?: string | { summary?: string; toolKey?: string; [key: string]: unknown }): Promise<boolean>;
  function askInput(prompt: string, schema?: Record<string, unknown>): Promise<Record<string, unknown>>;
  function memorySearch(query: string, limit?: number): Promise<Array<{ id: string; kind: string; content: string }>>;
  function memorySave(kind: "fact" | "decision" | "summary" | "preference", content: string): Promise<{ addedIds: string[] }>;
  function readFile(id: string): Promise<{ name: string; mime: string; text: string } | null>;
  function writeFile(name: string, content: string, mime?: string): Promise<{ id: string; name: string; size: number }>;
  function listFiles(): Promise<Array<{ id: string; name: string; mime: string; size: number; url: string; ref: string }>>;
  function searchFiles(query: string, limit?: number): Promise<Array<{ id: string; name: string; mime: string; size: number; createdAt: number; url: string; ref: string; snippet?: string }>>;
  function createFile(spec: { name: string; format?: "json" | "md" | "text" | "html" | "xml" | "svg" | "ics" | "csv" | "tsv" | "zip" | "xlsx" | "pdf" | "docx" | "binary"; mime?: string; content?: string; markdown?: string; title?: string; data?: unknown; rows?: unknown[]; sheets?: Array<{ name: string; headers?: string[]; rows: Array<Array<string | number | boolean | null>> }>; tables?: Array<{ headers?: string[]; rows: Array<Array<string | number | boolean | null>> }>; entries?: Array<{ name?: string; fileId?: string; workspacePath?: string; content?: string; base64?: string }>; base64?: string }): Promise<{ id: string; name: string; mime: string; size: number; url: string; ref: string }>;
  function createFiles(specs: Array<{ name: string; format?: "json" | "md" | "text" | "html" | "xml" | "svg" | "ics" | "csv" | "tsv" | "zip" | "xlsx" | "pdf" | "docx" | "binary"; mime?: string; content?: string; markdown?: string; title?: string; data?: unknown; rows?: unknown[]; sheets?: Array<{ name: string; headers?: string[]; rows: Array<Array<string | number | boolean | null>> }>; tables?: Array<{ headers?: string[]; rows: Array<Array<string | number | boolean | null>> }>; entries?: Array<{ name?: string; fileId?: string; workspacePath?: string; content?: string; base64?: string }>; base64?: string }>): Promise<Array<{ id: string; name: string; mime: string; size: number; url: string; ref: string }>>;
  function shareFile(idOrWorkspacePath: string): Promise<{ id: string; name: string; mime: string; size: number; url: string; ref: string }>;
  function fsRead(path: string): Promise<string | null>;
  function fsWrite(path: string, content: string): Promise<{ path: string; size: number; updatedAt: number }>;
  function fsEdit(path: string, oldString: string, newString: string, replaceAll?: boolean): Promise<{ path: string; size: number; updatedAt: number }>;
  function fsDelete(path: string): Promise<boolean>;
  function fsList(prefix?: string): Promise<Array<{ path: string; size: number; updatedAt: number }>>;
  function fsGlob(pattern: string): Promise<Array<{ path: string; size: number; updatedAt: number }>>;
  function htmlPreview(htmlOrPath: { html?: string; path?: string }): Promise<{ ok: boolean; problems: string[]; warnings: string[]; stats: { bytes: number; scripts: number; svgs: number; canvases: number; externalLinks: number; fileRefs: string[] } }>;
  function wasReported(key: string): Promise<{ reported: boolean; item: { key: string; summary: string | null; reportedAt: number } | null }>;
  function markReported(key: string, summary?: string, ttlSeconds?: number): Promise<{ key: string; summary: string | null; reportedAt: number }>;
  function publishDeliverable(input: { id?: string; kind: "workspace" | "file" | "surface"; refId: string; title: string; summary?: string; sources?: string[]; taskId?: string }): Promise<{ id: string; title: string; kind: string; refId: string }>;
  function listDeliverables(filter?: { channelId?: string; taskId?: string }): Promise<Array<{ id: string; title: string; kind: string; refId: string; summary: string | null }>>;
  function scheduleFollowup(delaySeconds: number, note: string): Promise<{ scheduleId: string }>;
  function notify(title: string, body: string, urgency?: "low" | "normal" | "urgent"): Promise<{ delivered: boolean; queued: boolean; urgency: string }>;
  function artifactStateGet(scope?: "personal" | "shared" | "draft", artifactId?: string): Promise<{ version: number; value: unknown; updatedAt: number }>;
  function artifactStatePatch(scope: "personal" | "shared" | "draft", value: unknown, expectedVersion?: number, artifactId?: string): Promise<unknown>;
  function artifactDatasetRead(slot: string, artifactId?: string): Promise<unknown>;
  function artifactDatasetUpdate(slot: string, snapshot: unknown, artifactId?: string): Promise<unknown>;
  function artifactDbQuery(collection: string, opts?: { limit?: number; offset?: number; order?: "asc" | "desc"; prefix?: string; filter?: Record<string, unknown> }, artifactId?: string): Promise<unknown>;
  function artifactDbGet(collection: string, id: string, artifactId?: string): Promise<unknown>;
  function artifactDbPut(collection: string, record: { id?: string; data: unknown; sortKey?: string; expectedVersion?: number }, artifactId?: string): Promise<unknown>;
  function artifactDbPatch(collection: string, id: string, patch: Record<string, unknown>, opts?: { sortKey?: string; expectedVersion?: number }, artifactId?: string): Promise<unknown>;
  function artifactDbDelete(collection: string, id: string, artifactId?: string): Promise<unknown>;
  function artifactMcpCall(server: string, tool: string, args?: Record<string, unknown>, artifactId?: string): Promise<unknown>;`;

export const KIKO_CODEMODE_DTS = `declare namespace kiko {${KIKO_CODEMODE_METHODS}}`;

export interface DjsRunResult {
  ok: boolean;
  valueJson?: string;
  logs: string[];
  error?: string;
  images?: readonly NormalizedImage[];
  binaries?: readonly BinaryAttachment[];
}

export type DjsReplayResult =
  | {
      readonly status: "completed";
      readonly valueJson?: string;
      readonly logs: string[];
      readonly images?: readonly NormalizedImage[];
      readonly binaries?: readonly BinaryAttachment[];
    }
  | {
      readonly status: "waiting_approval" | "waiting_input";
      readonly interrupt: ScriptInterrupt;
      readonly logs: string[];
    }
  | {
      readonly status: "yielded";
      readonly reason: "subrequests" | "fuel";
      readonly used: number;
      readonly limit: number;
      readonly logs: string[];
    }
  | {
      readonly status: "failed";
      readonly error: string;
      readonly logs: string[];
    };

const DEFAULT_MEMORY_LIMIT = 32 << 20;
const DEFAULT_MAX_FUEL = 2_000_000;
const SYNTAX_MEMORY_LIMIT = 8 << 20;
const SYNTAX_FUEL_PER_SCRIPT = 400_000;
const MAX_COLLECTED_MEDIA_BYTES = 4 * 1024 * 1024;

type SizedMedia = { readonly bytes: Uint8Array };

function boundedMediaCollection<T extends SizedMedia>(
  target: T[],
  budget: { totalBytes: number },
): T[] {
  Object.defineProperty(target, "push", {
    configurable: true,
    writable: true,
    value: (...items: T[]) => {
      let added = 0;
      for (const item of items) added += item.bytes.byteLength;
      if (budget.totalBytes + added > MAX_COLLECTED_MEDIA_BYTES) {
        throw new Error(`media_budget_exceeded:max_${MAX_COLLECTED_MEDIA_BYTES}`);
      }
      budget.totalBytes += added;
      return Array.prototype.push.apply(target, items);
    },
  });
  return target;
}

async function checkScriptInSandbox(
  sb: Sandbox,
  jsSource: string,
  isModule: boolean,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }> {
  const normalized = isModule
    ? jsSource
        .replace(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?["'][^"']+["']\s*;?/gm, (m) =>
          m.replace(/[^\n]/g, " "),
        )
        .replace(/^\s*export\s+(?:default\s+)?/gm, "")
        .replace(/\bimport\.meta\b/g, "({url:location.href})")
    : jsSource;
  try {
    const wrapper = isModule ? "async function" : "function";
    await sb.runAsync(`${wrapper} __kiko_syntax_check__() {\n${normalized}\n}\nreturn true;`, {});
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

type DjsRequirements = DjsHostRequirements | ScriptJournal;

export interface DjsRunOptions {
  readonly maxFuel?: number;
  readonly memoryLimit?: number;
  readonly maxFetches?: number;
  readonly readOnly?: boolean;
  readonly allowedMcp?: readonly string[] | null;
  readonly channelId?: string | null;
  readonly artifactId?: string | null;
  readonly artifactManifest?: ArtifactManifest;
  readonly artifactTrusted?: boolean;
  readonly getAppOrigin?: () => string;
  readonly callBackendRpc?: (tag: UnaryTag, payload: Record<string, unknown>) => Effect.Effect<unknown>;
}

export interface DjsReplayOptions extends DjsRunOptions {
  readonly runId: string;
  readonly trustedTools?: readonly string[];
  readonly yieldSubrequestThreshold?: number;
  readonly gateWriteMcp?: boolean;
  readonly gateWriteRpc?: boolean;
  readonly extraHostFunctions?: NonNullable<SandboxOptions["asyncFunctions"]>;
  readonly extraPolicies?: Readonly<Record<string, JournaledOpPolicy>>;
}

export type HtmlPreview = {
  readonly ok: boolean;
  readonly problems: readonly string[];
  readonly warnings: readonly string[];
  readonly stats: ReturnType<typeof auditHtmlRender>["stats"];
};

export type WebhookFilterResult =
  | {
      readonly ok: true;
      readonly pass: boolean;
      readonly summary?: string;
      readonly channelId?: string;
    }
  | { readonly ok: false; readonly error: string };

/**
 * The djs sandbox (QuickJS in WASM, loaded on first run) for codemode scripts, durable replayable scripts,
 * routine checks and webhook filters.
 */
export class Djs extends Context.Service<
  Djs,
  {
    readonly runCode: (
      tsSource: string,
      params?: Record<string, unknown>,
      opts?: DjsRunOptions,
    ) => Effect.Effect<DjsRunResult>;
    readonly runReplayableScript: (
      tsSource: string,
      params: Record<string, unknown>,
      opts: DjsReplayOptions,
    ) => Effect.Effect<DjsReplayResult>;
    readonly runWebhookFilter: (
      scriptNameOrPath: string,
      input: { headers: Record<string, string>; payload: unknown },
    ) => Effect.Effect<WebhookFilterResult>;
    readonly previewHtml: (source: string) => Effect.Effect<HtmlPreview>;
  }
>()("@kiko/server/runtime/Djs") {}

const make = Effect.gen(function* () {
  const context = yield* Effect.context<DjsRequirements>();
  /** The sandbox's host functions are promise callbacks (djs `asyncFunctions`), so each runs its effect here. */
  const run = <A, E>(effect: Effect.Effect<A, E, DjsRequirements>): Promise<A> =>
    // oxlint-disable-next-line kiko/effect-run-at-boundary -- djs host functions must return promises
    Effect.runPromiseWith(context)(effect);

  const files = yield* Files;
  const workspace = yield* Workspace;
  const memory = yield* Memory;
  const vault = yield* Vault;
  const guards = yield* Guards;
  const reports = yield* Reports;
  const deliverables = yield* Deliverables;
  const events = yield* DomainEvents;
  const sessions = yield* DoSessions;
  const followups = yield* Followups;
  const mcp = yield* Mcp;
  const artifacts = yield* Artifacts;
  const artifactLive = yield* ArtifactLiveStore;
  const journal = yield* ScriptJournal;
  const { sql } = yield* DoStorage;
  const env = yield* DoEnv;
  const artifactLocks = createArtifactLockManager();
  const scriptAuditCache = new Map<string, readonly string[]>();

  const redactCollectedLogs = async (logs: readonly string[]): Promise<string[]> => {
    if (logs.length === 0) return [];
    if (logs.length === 1) return [await run(vault.redact(logs[0]!))];
    let delimiter = `\u0000${crypto.randomUUID()}\u0000`;
    while (logs.some((log) => log.includes(delimiter))) {
      delimiter = `\u0000${crypto.randomUUID()}\u0000`;
    }
    const safe = await run(vault.redact(logs.join(delimiter)));
    const parts = safe.split(delimiter);
    return parts.length === logs.length
      ? parts
      : await Promise.all(logs.map((log) => run(vault.redact(log))));
  };

  const auditInlineScripts = async (
    scripts: ReturnType<typeof auditHtmlRender>["inlineScripts"],
  ): Promise<readonly string[]> => {
    const cacheKey = await sha256Hex(
      scripts.map((s) => `${s.index}:${s.line}:${s.isModule ? 1 : 0}:${s.code}`).join("\0"),
    );
    const cached = scriptAuditCache.get(cacheKey);
    if (cached) return cached;
    const scriptProblems: string[] = [];
    const { createDjsSandbox } = await import("./djs-wasm.js");
    const sb = await createDjsSandbox({
      memoryLimit: SYNTAX_MEMORY_LIMIT,
      maxFuel: SYNTAX_FUEL_PER_SCRIPT,
      jsonBoundary: true,
      typescript: false,
    });
    try {
      for (const script of scripts) {
        const check = await checkScriptInSandbox(sb, script.code, script.isModule);
        if (!check.ok) {
          scriptProblems.push(`Script #${script.index} (line ${script.line}) syntax error: ${check.error}`);
        }
      }
    } finally {
      sb.dispose();
    }
    if (scriptAuditCache.size >= 16) {
      const oldest = scriptAuditCache.keys().next().value;
      if (oldest !== undefined) scriptAuditCache.delete(oldest);
    }
    scriptAuditCache.set(cacheKey, scriptProblems);
    return scriptProblems;
  };

  const previewHtml = Effect.fnUntraced(function* (source: string) {
    const audit = auditHtmlRender(source);
    const problems = [...audit.problems];
    if (audit.inlineScripts.length > 0) {
      problems.push(...(yield* Effect.promise(() => auditInlineScripts(audit.inlineScripts))));
    }
    for (const fileId of audit.stats.fileRefs) {
      if (!(yield* files.getMeta(fileId))) {
        problems.push(`Referenced attachment /api/files/${fileId} does not exist.`);
      }
    }
    return { ok: problems.length === 0, problems, warnings: [...audit.warnings], stats: audit.stats };
  });

  const runWebhookFilter = Effect.fnUntraced(function* (
    scriptNameOrPath: string,
    input: { headers: Record<string, string>; payload: unknown },
  ): Effect.fn.Return<WebhookFilterResult> {
    const tsSource = yield* Effect.orDie(workspace.readScript(scriptNameOrPath));
    if (!tsSource) {
      return { ok: false, error: `webhook_filter_not_found:${scriptNameOrPath}` };
    }
    const res = yield* Effect.promise(() =>
      runCode(tsSource, { headers: input.headers, payload: input.payload }, { readOnly: true }),
    );
    if (!res.ok) {
      return { ok: false, error: res.error ?? "webhook_filter_execution_failed" };
    }
    if (res.valueJson === undefined) {
      return { ok: false, error: "webhook_filter_empty_return" };
    }
    const decoded = decodeUnknownJson(res.valueJson);
    if (Option.isNone(decoded)) return { ok: false, error: "webhook_filter_invalid_json" };
    const parsed = decoded.value;
    if (typeof parsed === "boolean") {
      return { ok: true, pass: parsed };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "webhook_filter_invalid_return" };
    }
    const obj = parsed as { pass?: unknown; summary?: unknown; channelId?: unknown };
    if (typeof obj.pass !== "boolean") {
      return { ok: false, error: "webhook_filter_missing_pass_boolean" };
    }
    const summary = typeof obj.summary === "string" ? obj.summary : undefined;
    const channelId =
      typeof obj.channelId === "string" && obj.channelId.trim().length > 0
        ? obj.channelId.trim()
        : undefined;
    return {
      ok: true,
      pass: obj.pass,
      ...(summary !== undefined ? { summary } : {}),
      ...(channelId !== undefined ? { channelId } : {}),
    };
  });

  async function runCode(
    tsSource: string,
    params: Record<string, unknown> = {},
    opts?: DjsRunOptions,
  ): Promise<DjsRunResult> {
    const logs: string[] = [];
    const mediaBudget = { totalBytes: 0 };
    const collectedImages = boundedMediaCollection<NormalizedImage>([], mediaBudget);
    const collectedBinaries = boundedMediaCollection<BinaryAttachment>([], mediaBudget);
    const heldLocks = new Set<string>();
    const pushLog = (...args: unknown[]) => {
      if (logs.length >= 100) return;
      logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };

    const { createDjsSandbox } = await import("./djs-wasm.js");
    const hostFunctions = buildBaseHostFunctions({
      run,
      files,
      workspace,
      memory,
      vault,
      reports,
      deliverables,
      events,
      sessions,
      followups,
      mcp,
      artifacts,
      artifactLive,
      sql,
      blobsBucket: env.FILES,
      artifactLocks,
      heldLocks,
      previewHtml,
      collectedImages,
      collectedBinaries,
      opts,
    });
    const sb = await createDjsSandbox({
      memoryLimit: opts?.memoryLimit ?? DEFAULT_MEMORY_LIMIT,
      maxFuel: opts?.maxFuel ?? DEFAULT_MAX_FUEL,
      jsonBoundary: true,
      typescript: true,
      console: { log: pushLog, info: pushLog, warn: pushLog, error: pushLog, debug: pushLog },
      asyncFunctions: hostFunctions,
    });

    try {
      const value = await sb.runAsync(tsSource, params);
      const safeLogs = await redactCollectedLogs(logs);
      return {
        ok: true,
        valueJson: value === undefined ? undefined : JSON.stringify(value),
        logs: safeLogs,
        ...(collectedImages.length > 0 ? { images: collectedImages } : {}),
        ...(collectedBinaries.length > 0 ? { binaries: collectedBinaries } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const safeError = await run(vault.redact(msg));
      const safeLogs = await redactCollectedLogs(logs);
      return {
        ok: false,
        error: safeError,
        logs: safeLogs,
        ...(collectedImages.length > 0 ? { images: collectedImages } : {}),
        ...(collectedBinaries.length > 0 ? { binaries: collectedBinaries } : {}),
      };
    } finally {
      artifactLocks.releaseAllForRun(heldLocks);
      heldLocks.clear();
      sb.dispose();
    }
  }

  async function runReplayableScript(
    tsSource: string,
    params: Record<string, unknown>,
    opts: DjsReplayOptions,
  ): Promise<DjsReplayResult> {
    const logs: string[] = [];
    const mediaBudget = { totalBytes: 0 };
    const collectedImages = boundedMediaCollection<NormalizedImage>([], mediaBudget);
    const collectedBinaries = boundedMediaCollection<BinaryAttachment>([], mediaBudget);
    const heldLocks = new Set<string>();
    const pushLog = (...args: unknown[]) => {
      if (logs.length >= 100) return;
      logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };

    const { createDjsSandbox } = await import("./djs-wasm.js");
    const baseHostFunctions = {
      ...buildBaseHostFunctions({
        run,
        files,
        workspace,
        memory,
        vault,
        reports,
        deliverables,
        events,
        sessions,
        followups,
        mcp,
        artifacts,
        artifactLive,
        sql,
        blobsBucket: env.FILES,
        artifactLocks,
        heldLocks,
        previewHtml,
        collectedImages,
        collectedBinaries,
        opts: { ...opts, allowApprovedDestructiveRpc: true },
      }),
      ...opts.extraHostFunctions,
    };

    const policies: Record<string, JournaledOpPolicy> = {
      ...buildDefaultJournaledOpPolicies({
        isMcpToolReadOnly: (server, tool) => run(mcp.isToolReadOnly(server, tool)),
        gateWriteMcp: opts.gateWriteMcp,
        gateWriteRpc: opts.gateWriteRpc,
      }),
      ...opts.extraPolicies,
    };

    const maxFuel = opts.maxFuel ?? DEFAULT_MAX_FUEL;
    const yieldThreshold = opts.yieldSubrequestThreshold ?? DEFAULT_YIELD_SUBREQUEST_THRESHOLD;

    const { hostFunctions, control } = wrapReplayableHostFunctions(baseHostFunctions, policies, {
      runId: opts.runId,
      trustedTools: new Set(opts.trustedTools ?? []),
      yieldThreshold,
      isCancelled: async () => (await run(journal.getRun(opts.runId)))?.status === "cancelled",
      peekSubrequests: () => run(guards.recordSubrequest(0)),
      getEntry: (runId, seq) => run(journal.getEntry(runId, seq)),
      recordEntry: (entry) => run(journal.recordEntry(entry)),
    });

    const sb = await createDjsSandbox({
      memoryLimit: opts.memoryLimit ?? DEFAULT_MEMORY_LIMIT,
      maxFuel,
      jsonBoundary: true,
      typescript: true,
      console: { log: pushLog, info: pushLog, warn: pushLog, error: pushLog, debug: pushLog },
      asyncFunctions: hostFunctions,
    });

    const redactLogs = () => redactCollectedLogs(logs);

    try {
      const value = await sb.runAsync(tsSource, params);
      const safeLogs = await redactLogs();
      if (control.inFlightError) {
        return {
          status: "failed",
          error: await run(vault.redact(control.inFlightError.message)),
          logs: safeLogs,
        };
      }
      if (control.interrupt) {
        return {
          status: control.interrupt.kind === "approval" ? "waiting_approval" : "waiting_input",
          interrupt: control.interrupt,
          logs: safeLogs,
        };
      }
      if (control.yieldError) {
        return {
          status: "yielded",
          reason: control.yieldError.reason,
          used: control.yieldError.used,
          limit: control.yieldError.limit,
          logs: safeLogs,
        };
      }
      return {
        status: "completed",
        valueJson: value === undefined ? undefined : JSON.stringify(value),
        logs: safeLogs,
        ...(collectedImages.length > 0 ? { images: collectedImages } : {}),
        ...(collectedBinaries.length > 0 ? { binaries: collectedBinaries } : {}),
      };
    } catch (err) {
      const safeLogs = await redactLogs();
      if (control.inFlightError) {
        return {
          status: "failed",
          error: await run(vault.redact(control.inFlightError.message)),
          logs: safeLogs,
        };
      }
      if (control.interrupt) {
        return {
          status: control.interrupt.kind === "approval" ? "waiting_approval" : "waiting_input",
          interrupt: control.interrupt,
          logs: safeLogs,
        };
      }
      if (control.yieldError) {
        return {
          status: "yielded",
          reason: control.yieldError.reason,
          used: control.yieldError.used,
          limit: control.yieldError.limit,
          logs: safeLogs,
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (isFuelExhaustedError(msg) && control.newCompletedSteps > 0) {
        return {
          status: "yielded",
          reason: "fuel",
          used: maxFuel,
          limit: maxFuel,
          logs: safeLogs,
        };
      }
      const safeError = await run(vault.redact(msg));
      return {
        status: "failed",
        error: safeError,
        logs: safeLogs,
      };
    } finally {
      artifactLocks.releaseAllForRun(heldLocks);
      heldLocks.clear();
      sb.dispose();
    }
  }

  return Djs.of({
    runCode: Effect.fn("Djs.runCode")(
      (tsSource: string, params?: Record<string, unknown>, opts?: DjsRunOptions) =>
        Effect.promise(() => runCode(tsSource, params, opts)),
    ),
    runReplayableScript: Effect.fn("Djs.runReplayableScript")(
      (tsSource: string, params: Record<string, unknown>, opts: DjsReplayOptions) =>
        Effect.promise(() => runReplayableScript(tsSource, params, opts)),
    ),
    runWebhookFilter: Effect.fn("Djs.runWebhookFilter")(runWebhookFilter),
    previewHtml: Effect.fn("Djs.previewHtml")(previewHtml),
  });
});

export const layer = Layer.effect(Djs, make);
