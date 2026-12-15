import { classifyAgentRpc, decodeAgentRpcPayload, isAgentBlockedRpc, type UnaryTag } from "@kiko/protocol";
import type { ArtifactManifest } from "@kiko/protocol/artifacts";
import { normalizeAgentRpcPayload } from "../lib/api-key.js";
import { auditHtmlRender } from "@kiko/protocol/html-render";
import { sha256Hex } from "../lib/crypto.js";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import { Followups } from "../automation/Followups.js";
import { toStoredFileSummary } from "../files/file-model.js";
import { Files } from "../files/Files.js";
import { Workspace } from "../files/Workspace.js";
import type { Writers } from "../files/Writers.js";
import { Mcp } from "../mcp/Mcp.js";
import {
  extractMcpMedia,
  type BinaryAttachment,
  type NormalizedImage,
} from "../mcp/mcp-result.js";
import { Memory } from "../memory/Memory.js";
import { Reports } from "../memory/Reports.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoSessions } from "../platform/DoSessions.js";
import { DoStorage } from "../platform/DoStorage.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import { Artifacts } from "../storage/Artifacts.js";
import { Deliverables } from "../storage/Deliverables.js";
import type { Settings } from "../storage/Settings.js";
import { Vault } from "../storage/Vault.js";
import { buildArtifactHostFunctions, createArtifactLockManager } from "./artifact-host-fns.js";
import type { Guards } from "./Guards.js";
import {
  createArtifacts,
  isMemoryItemKind,
  resolveHtmlSource,
  saveRedactedMemory,
  shareFile,
  vaultFetch,
} from "./HostActions.js";
import type { Sandbox, SandboxOptions } from "./djs-wasm.js";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const KIKO_CODEMODE_METHODS = `
  function fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; ok: boolean; body: string }>;
  function callMcp(server: string, tool: string, args?: Record<string, unknown>): Promise<unknown>;
  function rpc(method: string, payload?: Record<string, unknown>): Promise<unknown>;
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

const DEFAULT_MEMORY_LIMIT = 32 << 20;
const DEFAULT_MAX_FUEL = 2_000_000;
const SYNTAX_MEMORY_LIMIT = 8 << 20;
const SYNTAX_FUEL_PER_SCRIPT = 400_000;
const utf8Encoder = new TextEncoder();

const EMPTY_HTML_STATS: ReturnType<typeof auditHtmlRender>["stats"] = {
  bytes: 0,
  scripts: 0,
  svgs: 0,
  canvases: 0,
  externalLinks: 0,
  fileRefs: [],
};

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

type DjsRequirements =
  | Vault
  | Memory
  | Guards
  | Files
  | Workspace
  | Writers
  | Reports
  | Deliverables
  | DomainEvents
  | DoSessions
  | Followups
  | Mcp
  | Settings
  | Artifacts
  | ArtifactLiveStore
  | DoStorage
  | DoEnv
  | HttpClient.HttpClient;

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
 * The djs sandbox (QuickJS in WASM, loaded on first run) for codemode scripts, routine checks and webhook filters.
 * Scripts call the `kiko.*` host functions, which run domain effects: the sandbox boundary is where they execute.
 */
export class Djs extends Context.Service<
  Djs,
  {
    readonly runCode: (
      tsSource: string,
      params?: Record<string, unknown>,
      opts?: DjsRunOptions,
    ) => Effect.Effect<DjsRunResult>;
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
  const reports = yield* Reports;
  const deliverables = yield* Deliverables;
  const events = yield* DomainEvents;
  const sessions = yield* DoSessions;
  const followups = yield* Followups;
  const mcp = yield* Mcp;
  const artifacts = yield* Artifacts;
  const artifactLive = yield* ArtifactLiveStore;
  const { sql } = yield* DoStorage;
  const env = yield* DoEnv;
  const artifactLocks = createArtifactLockManager();
  const scriptAuditCache = new Map<string, readonly string[]>();

  const auditInlineScripts = async (scripts: ReturnType<typeof auditHtmlRender>["inlineScripts"]): Promise<readonly string[]> => {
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
    const collectedImages: NormalizedImage[] = [];
    const collectedBinaries: BinaryAttachment[] = [];
    const heldLocks = new Set<string>();
    let fetchCount = 0;
    const maxFetches = opts?.maxFetches;
    const pushLog = (...args: unknown[]) => {
      if (logs.length >= 100) return;
      logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };

    const { createDjsSandbox } = await import("./djs-wasm.js");
    const hostFunctions: NonNullable<SandboxOptions["asyncFunctions"]> = {
      "kiko.fetch": async (url: unknown, init?: unknown) => {
        if (maxFetches !== undefined && ++fetchCount > maxFetches) {
          throw new Error(`fetch_budget_exceeded:max_${maxFetches}`);
        }
        const reqInit = (init && typeof init === "object" ? init : {}) as {
          method?: string;
          headers?: Record<string, string>;
          body?: string;
        };
        const attempt = () =>
          run(
            vaultFetch({
              url: String(url),
              method: reqInit.method,
              headers: reqInit.headers,
              body: typeof reqInit.body === "string" ? reqInit.body : undefined,
              readOnly: opts?.readOnly,
            }),
          );
        const first = await attempt();
        if (
          maxFetches !== undefined &&
          (first.status === 429 || first.status === 502 || first.status === 503 || first.status === 504) &&
          (reqInit.method ?? "GET").toUpperCase() === "GET"
        ) {
          await new Promise((r) => setTimeout(r, 250));
          return attempt();
        }
        return first;
      },
      "kiko.memorySearch": (query: unknown, limit?: unknown) => {
        const rawLimit = typeof limit === "number" && Number.isFinite(limit) ? limit : 6;
        return run(
          memory.searchHybrid(String(query), Math.min(50, Math.max(1, Math.floor(rawLimit)))),
        );
      },
      "kiko.memorySave": (kind: unknown, content: unknown) => {
        const rawKind = String(kind);
        if (!isMemoryItemKind(rawKind)) {
          throw new Error(`invalid_memory_kind:${rawKind}`);
        }
        return run(
          saveRedactedMemory({
            kind: rawKind,
            content: String(content),
            channelId: opts?.channelId ?? null,
            readOnly: opts?.readOnly,
          }),
        );
      },
      "kiko.readFile": async (id: unknown) => {
        const found = await run(files.readText(String(id)));
        if (!found) return null;
        return { name: found.meta.name, mime: found.meta.mime, text: found.text };
      },
      "kiko.writeFile": async (name: unknown, content: unknown, mime?: unknown) => {
        if (opts?.readOnly) throw new Error("background_read_only: writeFile blocked");
        const bytes = utf8Encoder.encode(String(content));
        const meta = await run(files.put(String(name), String(mime ?? "text/plain"), bytes));
        return { id: meta.id, name: meta.name, size: meta.size };
      },
      "kiko.listFiles": async () => {
        return (await run(files.list())).map((f) => toStoredFileSummary(f));
      },
      "kiko.searchFiles": (query: unknown, limit?: unknown) => {
        return run(files.searchStored(String(query), typeof limit === "number" ? limit : 20));
      },
      "kiko.createFile": async (spec: unknown) => {
        const [created] = await run(createArtifacts([spec], { readOnly: opts?.readOnly }));
        return created!;
      },
      "kiko.createFiles": async (specs: unknown) => {
        if (opts?.readOnly) throw new Error("background_read_only: createFiles blocked");
        if (!Array.isArray(specs)) throw new Error("files_array_required");
        return run(createArtifacts(specs, { readOnly: opts?.readOnly }));
      },
      "kiko.shareFile": async (idOrWorkspacePath: unknown) => {
        const shared = await run(
          shareFile({
            kind: "auto",
            target: String(idOrWorkspacePath),
            readOnly: opts?.readOnly,
          }),
        );
        if (!shared.ok) throw new Error(shared.message);
        return shared.file;
      },
      "kiko.fsRead": (path: unknown) => {
        return run(workspace.read(String(path)));
      },
      "kiko.fsWrite": (path: unknown, content: unknown) => {
        if (opts?.readOnly) throw new Error("background_read_only: fsWrite blocked");
        return run(workspace.write(String(path), String(content)));
      },
      "kiko.fsEdit": (path: unknown, oldStr: unknown, newStr: unknown, replaceAll?: unknown) => {
        if (opts?.readOnly) throw new Error("background_read_only: fsEdit blocked");
        return run(
          workspace.edit(String(path), String(oldStr), String(newStr), Boolean(replaceAll)),
        );
      },
      "kiko.fsDelete": (path: unknown) => {
        if (opts?.readOnly) throw new Error("background_read_only: fsDelete blocked");
        return run(workspace.delete(String(path)));
      },
      "kiko.fsList": (prefix?: unknown) => {
        return run(workspace.list(prefix ? String(prefix) : undefined));
      },
      "kiko.fsGlob": (pattern: unknown) => {
        return run(workspace.glob(String(pattern)));
      },
      "kiko.htmlPreview": async (input: unknown) => {
        const obj =
          input && typeof input === "object" ? (input as { html?: unknown; path?: unknown }) : {};
        const source = await run(resolveHtmlSource(obj));
        if (!source.ok) {
          return {
            ok: false,
            problems: [source.error],
            warnings: [],
            stats: EMPTY_HTML_STATS,
          };
        }
        return run(previewHtml(source.html));
      },
      "kiko.notify": async (title: unknown, body: unknown, urgency?: unknown) => {
        if (opts?.readOnly) throw new Error("background_read_only: notify blocked");
        const u = urgency === "low" || urgency === "urgent" ? urgency : "normal";
        return run(sessions.notifyOwner(String(title), String(body), u));
      },
      "kiko.wasReported": async (key: unknown) => {
        const item = await run(reports.wasReported(String(key)));
        return { reported: Boolean(item), item };
      },
      "kiko.markReported": (key: unknown, summary?: unknown, ttlSeconds?: unknown) => {
        if (opts?.readOnly) throw new Error("background_read_only: markReported blocked");
        return run(
          reports.markReported({
            key: String(key),
            summary: typeof summary === "string" ? summary : undefined,
            channelId: opts?.channelId ?? null,
            ttlSeconds: typeof ttlSeconds === "number" ? ttlSeconds : undefined,
          }),
        );
      },
      "kiko.publishDeliverable": async (input: unknown) => {
        if (opts?.readOnly) throw new Error("background_read_only: publishDeliverable blocked");
        if (!input || typeof input !== "object") throw new Error("deliverable_input_required");
        const raw = input as Record<string, unknown>;
        const kind =
          raw.kind === "workspace" || raw.kind === "file" || raw.kind === "surface"
            ? raw.kind
            : null;
        if (!kind) throw new Error("deliverable_invalid_kind");
        const deliverable = await run(
          deliverables.publish({
            id: typeof raw.id === "string" ? raw.id : undefined,
            taskId: typeof raw.taskId === "string" ? raw.taskId : null,
            channelId:
              typeof raw.channelId === "string" ? raw.channelId : (opts?.channelId ?? null),
            kind,
            refId: String(raw.refId ?? ""),
            title: String(raw.title ?? ""),
            summary: typeof raw.summary === "string" ? raw.summary : undefined,
            sources: Array.isArray(raw.sources) ? raw.sources.map(String) : undefined,
          }),
        );
        await run(events.announce("deliverable.published", deliverable));
        return deliverable;
      },
      "kiko.listDeliverables": (filter?: unknown) => {
        const raw = filter && typeof filter === "object" ? (filter as Record<string, unknown>) : {};
        return run(
          deliverables.list({
            channelId: typeof raw.channelId === "string" ? raw.channelId : undefined,
            taskId: typeof raw.taskId === "string" ? raw.taskId : undefined,
          }),
        );
      },
      "kiko.scheduleFollowup": async (delaySeconds: unknown, note: unknown) => {
        if (opts?.readOnly) throw new Error("background_read_only: scheduleFollowup blocked");
        const id = await run(
          followups.schedule({ delaySeconds: Number(delaySeconds) }, String(note)),
        );
        return { scheduleId: id };
      },
      "kiko.callMcp": async (server: unknown, tool: unknown, args?: unknown) => {
        const serverName = String(server);
        if (opts?.allowedMcp && !opts.allowedMcp.includes(serverName)) {
          throw new Error(`channel_mcp_not_allowed:${serverName}`);
        }
        if (opts?.readOnly && !(await run(mcp.isToolReadOnly(serverName, String(tool))))) {
          throw new Error(
            `background_read_only: MCP tool "${String(tool)}" lacks readOnlyHint=true and is blocked during background turns`,
          );
        }
        const rawResult = await run(
          mcp.callTool(
            serverName,
            String(tool),
            (args && typeof args === "object" ? args : {}) as Record<string, unknown>,
          ),
        );
        const extracted = extractMcpMedia(rawResult);
        if (extracted.images.length > 0 || extracted.binaries.length > 0) {
          collectedImages.push(...extracted.images);
          collectedBinaries.push(...extracted.binaries);
          return extracted.value;
        }
        return rawResult;
      },
      "kiko.rpc": async (method: unknown, payload?: unknown) => {
        const tag = String(method ?? "").trim();
        if (isAgentBlockedRpc(tag)) {
          throw new Error(`backend_rpc_not_allowed:${tag}`);
        }
        const rawPayload =
          payload && typeof payload === "object" && !Array.isArray(payload)
            ? (payload as Record<string, unknown>)
            : {};
        const callbackHost = opts?.getAppOrigin?.().trim();
        const withCallback =
          (tag === "mcp.connectOAuth" || tag === "mcp.freshSignIn" || tag === "mcp.reconnect") &&
          callbackHost &&
          !(typeof rawPayload.callbackHost === "string" && rawPayload.callbackHost.trim())
            ? { ...rawPayload, callbackHost }
            : rawPayload;
        let validatedPayload: Record<string, unknown>;
        try {
          validatedPayload = await run(
            decodeAgentRpcPayload(tag as UnaryTag, normalizeAgentRpcPayload(tag, withCallback)),
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`invalid_rpc_payload:${tag}:${msg}`);
        }
        const access = classifyAgentRpc(tag, validatedPayload);
        if (access === "destructive") {
          throw new Error(
            `approval_required:${tag} is destructive; call the backend_call tool directly so the owner can approve it`,
          );
        }
        if (opts?.readOnly && access !== "read") {
          throw new Error(
            `background_read_only: kiko.rpc("${tag}") is blocked during background turns`,
          );
        }
        if (!opts?.callBackendRpc) {
          throw new Error("backend_rpc_unavailable");
        }
        const res = await run(opts.callBackendRpc(tag as UnaryTag, validatedPayload));
        const serialized = typeof res === "string" ? res : (JSON.stringify(res) ?? "null");
        const safe = await run(vault.redact(serialized));
        try {
          return JSON.parse(safe);
        } catch {
          return safe;
        }
      },
      ...buildArtifactHostFunctions({
        artifacts,
        live: artifactLive,
        events,
        mcp,
        sql,
        blobsBucket: env.FILES,
        locks: artifactLocks,
        heldLocks,
        defaultArtifactId: opts?.artifactId,
        artifactManifest: opts?.artifactManifest,
        trusted: opts?.artifactTrusted !== false && !opts?.readOnly,
        readOnly: opts?.readOnly,
        run,
      }),
    };
    const sb = await createDjsSandbox({
      memoryLimit: opts?.memoryLimit ?? DEFAULT_MEMORY_LIMIT,
      maxFuel: opts?.maxFuel ?? DEFAULT_MAX_FUEL,
      jsonBoundary: true,
      typescript: true,
      console: {
        log: pushLog,
        info: pushLog,
        warn: pushLog,
        error: pushLog,
        debug: pushLog,
      },
      asyncFunctions: hostFunctions,
    });

    try {
      const value = await sb.runAsync(tsSource, params);
      const safeLogs = await Promise.all(logs.map((l) => run(vault.redact(l))));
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
      const safeLogs = await Promise.all(logs.map((l) => run(vault.redact(l))));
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

  return Djs.of({
    runCode: Effect.fn("Djs.runCode")(
      (tsSource: string, params?: Record<string, unknown>, opts?: DjsRunOptions) =>
        Effect.promise(() => runCode(tsSource, params, opts)),
    ),
    runWebhookFilter: Effect.fn("Djs.runWebhookFilter")(runWebhookFilter),
    previewHtml: Effect.fn("Djs.previewHtml")(previewHtml),
  });
});

export const layer = Layer.effect(Djs, make);
