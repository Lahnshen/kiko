import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { AssistantEntry, UserEntry, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { CredentialStore } from "@earendil-works/pi-ai";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HEARTBEAT_TRIAGE_SESSION } from "../automation/routine-records.js";
import * as Routines from "../automation/Routines.js";
import { Memory } from "../memory/Memory.js";
import { Skills } from "../memory/Skills.js";
import { Workspace } from "../files/Workspace.js";
import { DoStorage } from "../platform/DoStorage.js";
import { decodeJsonOr, encodeJson } from "../platform/Json.js";
import { Subagents } from "../runtime/Subagents.js";
import { ArchiveD1 } from "../storage/ArchiveD1.js";
import { Tasks } from "../storage/Tasks.js";
import type { DoToolOpResult, PendingDoToolOp } from "../workflows/checkpoint.js";
import type { WorkflowCommitPayload, WorkflowDlqPayload } from "../workflows/TockAgentWorkflow.js";
import { allowedOrigin, defaultAppOrigin } from "../security/cors.js";
import type { Env } from "../env.js";
import {
  EDGE_IO_TICKET_VERSION,
  EdgeIoTicketError,
  MAX_EDGE_IO_SUBREQUESTS,
  MAX_EDGE_IO_TICKET_TTL_MS,
  sealEdgeIoTicket,
} from "../edge/io-ticket.js";
import { Guards } from "../runtime/Guards.js";
import { OPENCODE_PROVIDER } from "../runtime/model-spec.js";
import type { Scripts } from "../runtime/Scripts.js";
import { isSafeModeRequest } from "../packages/edge.js";
import type { ArtifactDoCommand } from "./artifact-ops.js";
import type { KikoContext } from "./context.js";
import { DoInstance } from "./DoInstance.js";
import type { DoRuntime, DoServices } from "./runtime.js";
import type { SessionList } from "./SessionList.js";
import { SAFE_MODE_WS_TAG } from "./session-package-loop.js";
import type { StreamHub } from "./StreamHub.js";
import {
  builtinsSyncHash,
  heartbeatSessionId,
  persistAppOrigin,
  persistSyncedBuiltinsHash,
  setMetaValue,
  syncedBuiltinsHash,
} from "./session-meta.js";
import { OWNER_WS_TAG, writeAttachment } from "./ws-codec.js";
import { DoWork } from "./DoWork.js";

type PhotonProcessor = Parameters<typeof createFitImagesExtension>[0];
let photonImagesPromise: Promise<PhotonProcessor> | undefined;
/** Loads Photon (and its wasm module) only when an image actually needs fitting, not on every DO cold wake. */
const loadPhotonImages = async (): Promise<PhotonProcessor> => {
  if (!photonImagesPromise) {
    photonImagesPromise = import("@earendil-works/pi-durable/images/cloudflare").then(({ createCloudflarePhotonImages }) =>
      createCloudflarePhotonImages(),
    );
  }
  try {
    return await photonImagesPromise;
  } catch (cause) {
    photonImagesPromise = undefined;
    throw cause;
  }
};
export const lazyPhotonImages: PhotonProcessor = {
  prepare: async (bytes, mimeType, limits) => (await loadPhotonImages()).prepare(bytes, mimeType, limits),
};

/** An MCP client posted to a channel this DO does not have. */
export class UnknownChannel extends Schema.TaggedError<UnknownChannel>()("UnknownChannel", { message: Schema.String }) {}

/** Every entry point opens a fresh guard slice before it does work. */
export const resetSlice = Guards.use((guards) => guards.resetSlice());

const originOfUrl = (raw: string): string => {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : "";
  } catch {
    return "";
  }
};

/** Artifact ops that only read state (no rows written, no events announced). */
export const READ_ONLY_ARTIFACT_OPS: ReadonlySet<ArtifactDoCommand["op"]> = new Set<ArtifactDoCommand["op"]>([
  "list",
  "get",
  "listRevisions",
  "getRevision",
  "getState",
  "listDatasets",
  "listBindings",
  "listPublications",
  "listEventsAfter",
  "dbListCollections",
  "dbQuery",
  "dbGet",
  "listActionReceipts",
  "listTools",
  "exportBundle",
  "resolvePublication",
  "listErrors",
  "publicDbList",
  "publicDbGetByReceipt",
  "listMcpGrants",
]);

export const isReadOnlyArtifactCommand = (cmd: ArtifactDoCommand): boolean => READ_ONLY_ARTIFACT_OPS.has(cmd.op);

export type KikoCtxHost = Omit<KikoContext, "ctx" | "env" | "getOwner" | "getAppOrigin" | "startLifecycle" | "warn"> & {
  readonly owner: string;
};

export interface KikoCtxCallbacks {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  readonly getAppOrigin: () => string;
  readonly startLifecycle: () => Promise<void>;
  readonly warn: KikoContext["warn"];
}

export const buildKikoCtx = (host: KikoCtxHost, callbacks: KikoCtxCallbacks): KikoContext => ({
  ctx: callbacks.ctx,
  env: callbacks.env,
  domain: host.domain,
  harness: host.harness,
  settingsStore: host.settingsStore,
  vault: host.vault,
  memory: host.memory,
  guards: host.guards,
  mcp: host.mcp,
  get catalog() {
    return host.catalog;
  },
  get plugins() {
    return host.plugins;
  },
  subagents: host.subagents,
  files: host.files,
  skills: host.skills,
  workspace: host.workspace,
  routines: host.routines,
  pipelines: host.pipelines,
  reports: host.reports,
  surfaces: host.surfaces,
  artifacts: host.artifacts,
  artifactLive: host.artifactLive,
  visuals: host.visuals,
  get emails() {
    return host.emails;
  },
  webhooks: host.webhooks,
  tasks: host.tasks,
  deliverables: host.deliverables,
  push: host.push,
  followups: host.followups,
  notes: host.notes,
  djs: host.djs,
  scripts: host.scripts,
  models: host.models,
  credentials: host.credentials,
  threads: host.threads,
  stream: host.stream,
  runState: host.runState,
  runningSessions: host.runningSessions,
  backgroundSessions: host.backgroundSessions,
  syncedModels: host.syncedModels,
  naming: host.naming,
  getOwner: () => host.owner,
  getAppOrigin: callbacks.getAppOrigin,
  rpc: host.rpc,
  conversations: host.conversations,
  startLifecycle: callbacks.startLifecycle,
  ops: host.ops,
  warn: callbacks.warn,
});

export interface WorkflowTicketRefreshResult {
  readonly ticket: string;
  readonly exp: number;
  readonly missing: readonly string[];
}

export interface WorkflowInternalHost {
  readonly owner: () => string;
  readonly env: () => Env;
  readonly stream: () => StreamHub["Service"];
  readonly vault: () => KikoContext["vault"];
  readonly runReadOnly: <A, E>(effect: Effect.Effect<A, E, DoServices>) => Promise<A>;
  readonly instance?: { readonly harness?: unknown };
}

type WorkflowHarness = { readonly conversation?: (session: string) => Promise<{ readonly id: ConversationId; readonly commit: (change: (tx: Tx) => Promise<void>, context: typeof BACKGROUND_CONTEXT) => Promise<unknown> }> };
const appendWorkflowResult = async (harness: unknown, payload: WorkflowCommitPayload): Promise<void> => {
  const conversation = (harness as WorkflowHarness | undefined)?.conversation;
  if (typeof conversation !== "function" || !payload.conversationId || !payload.finalOutput) return; // nothing to append
  try {
    const conv = await conversation.call(harness, payload.conversationId); const at = payload.committedAt;
    await conv.commit(async (tx) => {
      if (payload.prompt) await tx.appendEntry(UserEntry, conv.id, { model: [{ role: "user", content: payload.prompt, timestamp: at }] });
      await tx.appendEntry(AssistantEntry, conv.id, { model: [{ role: "assistant", content: [{ type: "text", text: payload.finalOutput ?? "" }], api: "openai-completions", provider: "kiko", model: "workflow", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: at }] });
    }, BACKGROUND_CONTEXT);
  } catch { /* Best-effort: the workflow commit stays durable when the harness is unavailable. */ }
};

const errorMessageOf = (cause: Cause.Cause<unknown>): string => {
  const err = Cause.squash(cause);
  return err instanceof Error ? err.message : String(err);
};

class WorkflowToolFailed extends Schema.TaggedError<WorkflowToolFailed>()("WorkflowToolFailed", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const decodeStoredJson = decodeJsonOr(Schema.Unknown, undefined);

const runWorkflowTool = (
  toolName: string,
  args: Readonly<Record<string, unknown>>,
): Effect.Effect<
  { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly error: string },
  never,
  Memory | Skills | Workspace | Tasks
> =>
  Effect.gen(function* () {
    const memory = yield* Memory;
    const skills = yield* Skills;
    const workspace = yield* Workspace;
    const tasks = yield* Tasks;
    const str = (value: unknown): string | undefined =>
      typeof value === "string" && value.trim() ? value : undefined;
    const fail = (detail: string) => new WorkflowToolFailed({ detail });
    switch (toolName) {
      case "memory_manage": {
        const action = str(args.action);
        if (action === "save") {
          const kind = str(args.kind);
          const content = str(args.content);
          if (!kind || !content) return yield* fail("kind_and_content_required");
          return yield* memory.applyBatchWithEmbeddings({
            addItems: [{
              kind: kind as "fact" | "decision" | "summary" | "preference",
              topic: (str(args.topic) ?? "other") as never,
              content,
              ...(str(args.supersedesId) ? { supersedesId: str(args.supersedesId) } : {}),
            }],
          });
        }
        if (action === "save_skill") {
          const name = str(args.name);
          const description = str(args.description);
          const bodyMd = str(args.bodyMd);
          if (!name || !description || !bodyMd) {
            return yield* fail("name_description_and_body_required");
          }
          const saved = yield* skills.upsert({
            name,
            description,
            source: "learned",
            bodyMd,
            channels: Array.isArray(args.channels) ? args.channels.map(String) : null,
          });
          return { saved: true, name: saved.name, channels: saved.channels };
        }
        if (action === "topics") return { topics: yield* memory.listTopics(str(args.channelId) ?? null) };
        if (action === "delete_topic") {
          const topic = str(args.topic);
          if (!topic) return yield* fail("topic_required");
          return { deleted: yield* memory.deleteTopic(topic as never) };
        }
        if (action === "reset") return yield* memory.reset(str(args.channelId) ?? null);
        return yield* fail(`unsupported_memory_action:${action ?? ""}`);
      }
      case "memory_save": {
        const content = str(args.content);
        if (!content) return yield* fail("content_required");
        return yield* memory.applyBatchWithEmbeddings({
          addItems: [{
            kind: (str(args.kind) ?? "fact") as "fact" | "decision" | "summary" | "preference",
            topic: (str(args.topic) ?? "other") as never,
            content,
            ...(str(args.supersedesId) ? { supersedesId: str(args.supersedesId) } : {}),
          }],
        });
      }
      case "memory_search":
        return yield* memory.searchHybrid(
          str(args.query) ?? "",
          typeof args.limit === "number" ? args.limit : 8,
          str(args.channelId) ?? null,
        );
      case "task_write": {
        const action = str(args.action);
        if (action === "propose") {
          const title = str(args.title);
          if (!title) return yield* fail("title_required");
          return yield* tasks.propose({
            title,
            description: str(args.description),
            channelId: str(args.channelId) ?? null,
            status: (str(args.status) ?? "proposed") as "proposed" | "working" | "to_do",
            dueAt: typeof args.dueAt === "number" ? args.dueAt : null,
          });
        }
        if (action === "update") {
          const taskId = str(args.taskId);
          if (!taskId) return yield* fail("task_id_required");
          return yield* tasks.updateByAgent(taskId, {
            status: str(args.status) as never,
            summary: str(args.summary),
            description: str(args.description),
          });
        }
        if (action === "suggest_done") {
          const taskId = str(args.taskId);
          const summary = str(args.summary);
          if (!taskId || !summary) return yield* fail("task_id_and_summary_required");
          return yield* tasks.suggestDone(taskId, summary);
        }
        if (action === "move") {
          const taskId = str(args.taskId);
          const channelId = str(args.channelId);
          if (!taskId || !channelId) return yield* fail("task_id_and_channel_id_required");
          return yield* tasks.move(taskId, channelId);
        }
        return yield* fail(`unsupported_task_action:${action ?? ""}`);
      }
      case "task_list":
        return yield* tasks.list({
          channelId: str(args.channelId) ?? null,
          status: (str(args.status) ?? "active") as never,
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        });
      case "file_write": {
        const path = str(args.path) ?? str(args.file_path);
        const content = typeof args.content === "string" ? args.content : str(args.text);
        if (!path || content === undefined) return yield* fail("path_and_content_required");
        return yield* workspace.write(path, content);
      }
      case "file_read": {
        const path = str(args.path) ?? str(args.file_path);
        if (!path) return yield* fail("path_required");
        return { path, content: yield* workspace.read(path) };
      }
      case "skill_read": {
        const name = str(args.name);
        if (!name) return yield* fail("name_required");
        return { content: yield* skills.readFile(name, str(args.file)) };
      }
      default:
        return yield* fail(`unknown_tool:${toolName}`);
    }
  }).pipe(
    Effect.map((output) => ({ ok: true as const, output })),
    Effect.catchCause((cause) =>
      Effect.succeed({ ok: false as const, error: errorMessageOf(cause) }),
    ),
  );

export const createWorkflowInternal = (host: WorkflowInternalHost) => ({
  execWorkflowToolBatch: async (
    runId: string,
    _burstSeq: number,
    _turnIdx: number,
    ops: readonly PendingDoToolOp[],
  ): Promise<readonly DoToolOpResult[]> =>
    host.runReadOnly(
      Effect.gen(function* () {
        const { sql } = yield* DoStorage;
        const results: DoToolOpResult[] = [];
        for (const op of ops) {
          const key = `workflow_tool:${runId}:${op.idempotencyKey}`;
          const cached = sql
            .exec<{ value: string }>("SELECT value FROM tock_meta WHERE key = ?", key)
            .toArray()[0];
          const parsed = cached ? decodeStoredJson(cached.value) : undefined;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            results.push(parsed as DoToolOpResult);
            continue;
          }
          const outcome = yield* runWorkflowTool(op.toolName, op.args ?? {});
          const result: DoToolOpResult = {
            opId: op.opId,
            idempotencyKey: op.idempotencyKey,
            ...outcome,
          };
          setMetaValue(sql, key, yield* encodeJson(result));
          results.push(result);
        }
        return results;
      }),
    ),
  commitWorkflowRun: async (payload: WorkflowCommitPayload): Promise<void> => {
    await host.runReadOnly(
      Effect.gen(function* () {
        const { sql } = yield* DoStorage;
        const subagents = yield* Subagents;
        setMetaValue(
          sql,
          `workflow_run:${payload.runId}`,
          yield* encodeJson({ ...payload, persistedAt: yield* Clock.currentTimeMillis }),
        );
        if (payload.kind === "subagent") {
          yield* subagents.listActive();
          const status = payload.status === "completed" ? "completed" : payload.status === "cancelled" ? "cancelled" : "failed";
          const summary = payload.finalOutput ?? payload.error ?? undefined;
          yield* subagents.release(payload.runId, {
            status,
            ...(summary !== undefined ? { summary } : {}),
          });
        } else if (payload.kind === "routine") {
          const routines = yield* Routines.Routines;
          yield* routines.finishRun(payload.runId, {
            status: payload.status === "completed" ? "done" : payload.status === "cancelled" ? "skipped" : "failed",
            changed: payload.status === "completed",
            wokeModel: true,
            error: payload.error,
            summary: payload.finalOutput,
          });
        }
        if (payload.status === "completed" && payload.kind !== "subagent" && payload.conversationId && payload.finalOutput) {
          const harness = host.instance?.harness ?? (yield* Effect.map(Effect.serviceOption(DoInstance), (o) => ("value" in o ? o.value.harness : undefined)));
          yield* Effect.promise(() => appendWorkflowResult(harness, payload));
        }
        yield* host.stream().announce("workflow.committed", payload);
      }),
    );
  },
  recordWorkflowDlq: async (payload: WorkflowDlqPayload): Promise<void> => {
    await host.runReadOnly(
      Effect.gen(function* () {
        const { sql } = yield* DoStorage;
        const subagents = yield* Subagents;
        setMetaValue(
          sql,
          `workflow_dlq:${payload.runId}`,
          yield* encodeJson({ ...payload, persistedAt: yield* Clock.currentTimeMillis }),
        );
        if (payload.kind === "subagent") {
          yield* subagents.listActive();
          yield* subagents.release(payload.runId, {
            status: payload.reason === "cancel" ? "cancelled" : "failed",
            summary: `${payload.reason}:${payload.error}`.slice(0, 500),
          });
        } else if (payload.kind === "routine") {
          const routines = yield* Routines.Routines;
          yield* routines.finishRun(payload.runId, {
            status: "failed",
            error: payload.error,
            summary: payload.reason,
          });
        }
        const archive = yield* ArchiveD1;
        if (yield* archive.isAvailable()) {
          yield* archive
            .recordWorkflowDlq(payload.ownerHash, {
              id: `dlq_${payload.runId}_${payload.burstSeq}_${payload.failedAt}`,
              workflowId: `tock-agent-workflow:${payload.kind}`,
              runId: payload.runId,
              stepId: `burst-${payload.burstSeq}`,
              error: payload.error,
              payload,
              status: "open",
              createdAt: payload.failedAt,
              updatedAt: payload.failedAt,
            })
            .pipe(Effect.catchCause(() => Effect.void));
        }
        yield* host.stream().announce("workflow.dlq", payload);
      }),
    );
  },
  pushEphemeralProgress: async (threadId: string, payload: unknown): Promise<void> => {
    const eventPayload =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? { ...(payload as Record<string, unknown>), threadId }
        : { threadId, payload };
    await host.runReadOnly(host.stream().announce("workflow.progress", eventPayload));
  },
  refreshWorkflowTicket: async (
    sessionId: string,
    turnId: string,
    secretNames: readonly string[],
  ): Promise<WorkflowTicketRefreshResult> => {
    const isEdgeIoTicketError = Schema.is(EdgeIoTicketError);
    return host.runReadOnly(
      Effect.gen(function* () {
        const exported = yield* host.vault().exportGrantsForEdge(secretNames, { requireOrigin: true });
        const random = yield* SecureRandom.SecureRandom;
        const jti = yield* random.uuidV4();
        const now = yield* Clock.currentTimeMillis;
        const exp = now + MAX_EDGE_IO_TICKET_TTL_MS;
        const ticket = yield* Effect.tryPromise({
          try: () =>
            sealEdgeIoTicket(
              {
                v: EDGE_IO_TICKET_VERSION,
                jti,
                owner: host.owner(),
                sessionId,
                turnId,
                exp,
                maxSubrequests: MAX_EDGE_IO_SUBREQUESTS,
                secrets: exported.grants,
              },
              host.env().VAULT_MASTER_KEY ?? "",
              { now },
            ),
          catch: (cause) =>
            isEdgeIoTicketError(cause)
              ? cause
              : new EdgeIoTicketError({
                  reason: "invalid_payload",
                  detail: cause instanceof Error ? cause.message : String(cause),
                }),
        });
        return { ticket, exp, missing: exported.missing };
      }),
    );
  },
});

export interface RecoveryHost {
  readonly ctx: DurableObjectState;
  readonly domain: DoRuntime;
  readonly settingsStore: KikoContext["settingsStore"];
  readonly stream: StreamHub["Service"];
  readonly sessionList: SessionList["Service"];
  readonly routines: Routines.Routines["Service"];
  readonly scripts: Scripts["Service"];
  readonly warn: KikoContext["warn"];
}

export const recoverAfterWake = async (host: RecoveryHost): Promise<void> => {
  await host.domain.runPromise(
    Effect.gen(function* () {
      const settings = yield* host.settingsStore.get();
      const builtinsHash = builtinsSyncHash(settings);
      // Read-only wakes have nothing to recover: no live sockets, no running routine runs, no active script runs, and
      // the built-in routines already match the current settings. Skip the expensive watch/builtin work entirely.
      const hasSockets = (yield* host.stream.watchers) > 0;
      const hasActiveRoutineRuns = yield* Effect.sync(
        () =>
          host.ctx.storage.sql
            .exec("SELECT 1 AS active FROM tock_routine_runs WHERE status = 'running' LIMIT 1")
            .toArray().length > 0,
      );
      const hasActiveScriptRuns = yield* Effect.sync(
        () =>
          host.ctx.storage.sql
            .exec("SELECT 1 AS active FROM tock_script_runs WHERE status IN ('running', 'yielded') LIMIT 1")
            .toArray().length > 0,
      );
      const builtinsSynced = yield* Effect.sync(() => syncedBuiltinsHash(host.ctx.storage.sql) === builtinsHash);
      if (!hasSockets && !hasActiveRoutineRuns && !hasActiveScriptRuns && builtinsSynced) return;
      yield* host.sessionList.busySessions;
      const sessionIds = new Set<string>();
      for (const run of yield* host.routines.listRuns(undefined, 200)) {
        if (run.status !== "running" || !run.sessionId) continue;
        const sid = run.sessionId === HEARTBEAT_TRIAGE_SESSION ? heartbeatSessionId(host.ctx.storage.sql) : run.sessionId;
        if (sid) sessionIds.add(sid);
      }
      yield* Effect.forEach(
        sessionIds,
        (sid) =>
          host.stream.ensureSessionWatch(sid, { reconcileInitial: true }).pipe(
            Effect.catch((cause) =>
              Effect.sync(() => host.warn(`routine-reconcile:${sid}`, `failed to reconcile routine session ${sid}`, cause)),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      );
      yield* host.stream.restoreSubscribedWatches;
      yield* host.routines.syncBuiltins(settings);
      yield* Effect.sync(() => persistSyncedBuiltinsHash(host.ctx.storage.sql, builtinsHash));
      yield* host.scripts.recoverStrandedRuns();
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => host.warn("wake-recovery", "recovery after wake failed", Cause.squash(cause))),
      ),
    ),
  );
};

export const seedCredentials = async (env: Env, credentials: CredentialStore): Promise<void> => {
  const key = env.OPENCODE_API_KEY?.trim();
  if (!key) return;
  if (await credentials.read(OPENCODE_PROVIDER)) return;
  await credentials.modify(OPENCODE_PROVIDER, async () => ({ type: "api_key", key }));
};

export interface RequestHost {
  owner: string;
  appOrigin: string;
  requestSafeModeDepth: number;
  readonly mcp: KikoContext["mcp"];
  readonly stream: KikoContext["stream"];
  readonly runState: KikoContext["runState"];
  readonly vault: KikoContext["vault"];
}

export const answerRequest = (
  host: RequestHost,
  request: Request,
  ctx: DurableObjectState,
  env: Env,
  getAppOrigin: () => string,
) => {
  const reqUrl = new URL(request.url);
  const safeMode = isSafeModeRequest(request, reqUrl);
  let enteredSafeMode = false;
  return Effect.gen(function* () {
    if (safeMode) {
      host.requestSafeModeDepth += 1;
      enteredSafeMode = true;
    }
    yield* resetSlice;
    const browserOrigin = allowedOrigin(request, env);
    const currentOrigin = getAppOrigin();
    const nextOrigin =
      browserOrigin ||
      (env.ASSETS ? originOfUrl(request.url) : "") ||
      (!currentOrigin ? defaultAppOrigin(env) : "");
    if (nextOrigin && nextOrigin !== currentOrigin) {
      host.appOrigin = nextOrigin;
      persistAppOrigin(ctx.storage.sql, nextOrigin);
    }
    if (yield* host.mcp.isOAuthCallback(request)) {
      const callbackState = reqUrl.searchParams.get("state") ?? "";
      const stateParts = callbackState.split(".");
      const callbackServerId = stateParts.length === 2 ? stateParts[1]! : "";
      const response = yield* host.mcp.handleOAuthCallback(request);
      yield* host.stream.announce("domain.changed", { domain: "mcp", action: "refresh" });
      if (callbackServerId) {
        const location = response.headers.get("location") ?? "";
        const contentType = response.headers.get("content-type") ?? "";
        let succeeded = response.status === 302 && location.includes("mcp=connected");
        if (contentType.includes("application/json")) {
          const parsed = yield* Effect.promise(() =>
            response
              .clone()
              .json()
              .catch(() => null),
          );
          if (parsed && typeof parsed === "object" && "ok" in parsed) {
            succeeded = (parsed as Record<string, unknown>).ok === true;
          }
        }
        // Only wake waiting chats on a verified successful callback so an unauthenticated caller
        // with a guessed connector ID cannot cancel or disrupt an in-flight OAuth sign-in.
        if (succeeded) {
          const matched = (yield* host.mcp.listServers()).find(
            (s) => (s.managerServerId ?? s.id) === callbackServerId || s.id === callbackServerId,
          );
          yield* host.runState.resumeOAuthWaiters(callbackServerId, "connected", matched?.name);
        }
      }
      if (response.status === 302 && !env.ASSETS && host.appOrigin) {
        const loc = response.headers.get("location");
        if (loc?.startsWith("/")) {
          const headers = new Headers(response.headers);
          headers.set("location", `${host.appOrigin.replace(/\/$/, "")}${loc}`);
          return new Response(null, { status: 302, headers });
        }
      }
      return response;
    }
    if (reqUrl.pathname === "/mcp/oauth/callback" || reqUrl.pathname === "/api/mcp/oauth/callback") {
      return Response.json({ ok: false, error: "invalid_oauth_state" }, { status: 400, headers: { "cache-control": "no-store" } });
    }
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const owner = request.headers.get("x-kiko-owner") ?? host.owner;
      host.owner = owner;
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      ctx.acceptWebSocket(server, safeMode ? [OWNER_WS_TAG, SAFE_MODE_WS_TAG] : [OWNER_WS_TAG]);
      writeAttachment(server, { owner, chatSubs: [], appSubIds: [] });
      // Warms the provider key for the first turn, without holding the upgrade for it.
      yield* (yield* DoWork).start(host.vault.resolve(`llm:${OPENCODE_PROVIDER}`));
      return new Response(null, { status: 101, webSocket: client });
    }
    return Response.json({ ok: true, service: "kiko" });
  }).pipe(Effect.ensuring(Effect.sync(() => {
    if (enteredSafeMode) host.requestSafeModeDepth = Math.max(0, host.requestSafeModeDepth - 1);
  })));
};
