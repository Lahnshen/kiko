import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import type { CredentialStore } from "@earendil-works/pi-ai";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HEARTBEAT_TRIAGE_SESSION } from "../automation/routine-records.js";
import * as Routines from "../automation/Routines.js";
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
import type { DoRuntime, DoServices } from "./runtime.js";
import type { SessionList } from "./SessionList.js";
import { SAFE_MODE_WS_TAG } from "./session-package-loop.js";
import type { StreamHub } from "./StreamHub.js";
import {
  builtinsSyncHash,
  heartbeatSessionId,
  persistAppOrigin,
  persistSyncedBuiltinsHash,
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
}

export const createWorkflowInternal = (host: WorkflowInternalHost) => ({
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
