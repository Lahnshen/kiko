import { classifyAgentRpc, decodeAgentRpcPayload, isAgentBlockedRpc, type UnaryTag } from "@kiko/protocol";
import type { ArtifactManifest } from "@kiko/protocol/artifacts";
import type { auditHtmlRender } from "@kiko/protocol/html-render";
import type * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import type { Followups } from "../automation/Followups.js";
import { toStoredFileSummary } from "../files/file-model.js";
import type { Files } from "../files/Files.js";
import type { Workspace } from "../files/Workspace.js";
import type { Writers } from "../files/Writers.js";
import { normalizeAgentRpcPayload } from "../lib/api-key.js";
import type { Mcp } from "../mcp/Mcp.js";
import {
  extractMcpMedia,
  type BinaryAttachment,
  type NormalizedImage,
} from "../mcp/mcp-result.js";
import type { Memory } from "../memory/Memory.js";
import type { Reports } from "../memory/Reports.js";
import type { DoEnv } from "../platform/DoEnv.js";
import type { DoSessions } from "../platform/DoSessions.js";
import type { DoStorage } from "../platform/DoStorage.js";
import type { DomainEvents } from "../platform/DomainEvents.js";
import type { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import type { Artifacts } from "../storage/Artifacts.js";
import type { Deliverables } from "../storage/Deliverables.js";
import type { Settings } from "../storage/Settings.js";
import type { Vault } from "../storage/Vault.js";
import {
  buildArtifactHostFunctions,
  type ArtifactLockManager,
} from "./artifact-host-fns.js";
import type { SandboxOptions } from "./djs-wasm.js";
import type { Guards } from "./Guards.js";
import {
  createArtifacts,
  isMemoryItemKind,
  resolveHtmlSource,
  saveRedactedMemory,
  shareFile,
  vaultFetch,
} from "./HostActions.js";

const utf8Encoder = new TextEncoder();

const EMPTY_HTML_STATS: ReturnType<typeof auditHtmlRender>["stats"] = {
  bytes: 0,
  scripts: 0,
  svgs: 0,
  canvases: 0,
  externalLinks: 0,
  fileRefs: [],
};

export type DjsHostRequirements =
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

export interface BuildBaseHostFunctionsInput {
  readonly run: <A, E>(effect: Effect.Effect<A, E, DjsHostRequirements>) => Promise<A>;
  readonly files: Files["Service"];
  readonly workspace: Workspace["Service"];
  readonly memory: Memory["Service"];
  readonly vault: Vault["Service"];
  readonly reports: Reports["Service"];
  readonly deliverables: Deliverables["Service"];
  readonly events: DomainEvents["Service"];
  readonly sessions: DoSessions["Service"];
  readonly followups: Followups["Service"];
  readonly mcp: Mcp["Service"];
  readonly artifacts: Artifacts["Service"];
  readonly artifactLive: ArtifactLiveStore["Service"];
  readonly sql: SqlStorage;
  readonly blobsBucket: R2Bucket | undefined;
  readonly artifactLocks: ArtifactLockManager;
  readonly heldLocks: Set<string>;
  readonly previewHtml: (source: string) => Effect.Effect<unknown, never, DjsHostRequirements>;
  readonly collectedImages: NormalizedImage[];
  readonly collectedBinaries: BinaryAttachment[];
  readonly opts?: {
    readonly maxFetches?: number;
    readonly readOnly?: boolean;
    readonly allowedMcp?: readonly string[] | null;
    readonly channelId?: string | null;
    readonly artifactId?: string | null;
    readonly artifactManifest?: ArtifactManifest;
    readonly artifactTrusted?: boolean;
    readonly getAppOrigin?: () => string;
    readonly callBackendRpc?: (tag: UnaryTag, payload: Record<string, unknown>) => Effect.Effect<unknown>;
    readonly allowApprovedDestructiveRpc?: boolean;
  };
}

export function buildBaseHostFunctions(
  input: BuildBaseHostFunctionsInput,
): NonNullable<SandboxOptions["asyncFunctions"]> {
  const {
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
    blobsBucket,
    artifactLocks,
    heldLocks,
    previewHtml,
    collectedImages,
    collectedBinaries,
    opts,
  } = input;

  let fetchCount = 0;
  const maxFetches = opts?.maxFetches;

  return {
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
    "kiko.fsRead": (path: unknown) => run(workspace.read(String(path))),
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
    "kiko.fsList": (prefix?: unknown) => run(workspace.list(prefix ? String(prefix) : undefined)),
    "kiko.fsGlob": (pattern: unknown) => run(workspace.glob(String(pattern))),
    "kiko.htmlPreview": async (htmlInput: unknown) => {
      const obj =
        htmlInput && typeof htmlInput === "object"
          ? (htmlInput as { html?: unknown; path?: unknown })
          : {};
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
    "kiko.publishDeliverable": async (deliverableInput: unknown) => {
      if (opts?.readOnly) throw new Error("background_read_only: publishDeliverable blocked");
      if (!deliverableInput || typeof deliverableInput !== "object") {
        throw new Error("deliverable_input_required");
      }
      const raw = deliverableInput as Record<string, unknown>;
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
      if (access === "destructive" && !opts?.allowApprovedDestructiveRpc) {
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
      blobsBucket,
      locks: artifactLocks,
      heldLocks,
      defaultArtifactId: opts?.artifactId,
      artifactManifest: opts?.artifactManifest,
      trusted: opts?.artifactTrusted !== false && !opts?.readOnly,
      readOnly: opts?.readOnly,
      run,
    }),
  };
}
