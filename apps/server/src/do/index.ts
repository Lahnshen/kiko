import { DurableObject } from "cloudflare:workers";
import { Lifecycle } from "agents/lifecycle";
import { Scheduler } from "agents/schedules";
import { PiHarness, ROOT_SESSION } from "agents/harness/pi";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import type { CredentialStore, MutableModels } from "@earendil-works/pi-ai";
import type { UnaryTag } from "@kiko/protocol";
import type { PackageId } from "@kiko/protocol/packages";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Pipelines from "../automation/Pipelines.js";
import * as Push from "../automation/Push.js";
import * as Followups from "../automation/Followups.js";
import { HEARTBEAT_TRIAGE_SESSION } from "../automation/routine-records.js";
import * as Routines from "../automation/Routines.js";
import type { FollowupWhenInput } from "../automation/schedule.js";
import type { WebhookDeliveryPayload } from "../platform/DoTasks.js";
import * as Webhooks from "../automation/Webhooks.js";
import { Email, type InboundEmailResult } from "../channels/Email.js";
import { allowedOrigin, defaultAppOrigin } from "../security/cors.js";
import { Threads } from "../channels/Threads.js";
import { resolveActorMode, type Env } from "../env.js";
import {
  EDGE_IO_TICKET_VERSION,
  EdgeIoTicketError,
  MAX_EDGE_IO_SUBREQUESTS,
  MAX_EDGE_IO_TICKET_TTL_MS,
  sealEdgeIoTicket,
} from "../edge/io-ticket.js";
import {
  exportArtifactBundle,
  importArtifactBundle,
  type ExportArtifactBundleOptions,
  type ImportArtifactBundleOptions,
} from "../files/artifact-bundle.js";
import { Backup } from "../files/Backup.js";
import { Files } from "../files/Files.js";
import { Workspace } from "../files/Workspace.js";
import {
  buildArtifactToolCatalog,
  runArtifactServerAction,
  type ArtifactToolEntry,
  type ListArtifactToolsOptions,
  type RunArtifactServerActionInput,
  type RunArtifactServerActionResult,
} from "../runtime/artifact-tool-registry.js";
import { Guards } from "../runtime/Guards.js";
import { Catalog } from "../mcp/Catalog.js";
import { Mcp } from "../mcp/Mcp.js";
import { McpOAuth, type McpScope } from "../mcp/McpOAuth.js";
import { Plugins } from "../mcp/Plugins.js";
import { Notes } from "../memory/Notes.js";
import { Reports } from "../memory/Reports.js";
import { Skills } from "../memory/Skills.js";
import { Memory } from "../memory/Memory.js";
import { Djs } from "../runtime/Djs.js";
import { Scripts } from "../runtime/Scripts.js";
import { OPENCODE_PROVIDER } from "../runtime/model-spec.js";
import { Models } from "../runtime/Models.js";
import { Subagents } from "../runtime/Subagents.js";
import { DEFAULT_LOCAL_OWNER } from "../security/access.js";
import { Vault } from "../storage/Vault.js";
import { Conversations } from "../channels/Conversations.js";
import { Artifacts } from "../storage/Artifacts.js";
import { ArtifactLiveStore } from "../storage/ArtifactLiveStore.js";
import { Deliverables } from "../storage/Deliverables.js";
import { Settings } from "../storage/Settings.js";
import { DomainEvents } from "../platform/DomainEvents.js";
import { McpClientCapability } from "../platform/DoMcpClient.js";
import { Surfaces } from "../storage/Surfaces.js";
import { Tasks } from "../storage/Tasks.js";
import { Visuals } from "../storage/Visuals.js";
import type {
  FileMeta,
  OwnerSettings,
  SkillRecord,
  ThinkingLevelOption,
} from "../types.js";
import { createArtifactsExtension } from "../runtime/tools/artifacts.js";
import {
  createBackendAccessExtension,
  createKikoExtension,
  createScriptsExtension,
} from "../runtime/tools/index.js";
import { createWebFetchExtension } from "../runtime/tools/webfetch.js";
import { isSafeModeRequest } from "../packages/edge.js";
import { createPackagesExtension } from "../packages/Extension.js";
import { PackageManager } from "../packages/Manager.js";
import { PackageRegistry } from "../packages/Registry.js";
import {
  createVirtualActorDispatcher,
  type VirtualActorDispatcher,
} from "../packages/VirtualActors.js";
import { executeArtifactCommand, type ArtifactDoCommand } from "./artifact-ops.js";
import { kikoToolsDeps, type KikoContext } from "./context.js";
import { DoRpc } from "./rpc-server.js";
import { RunState } from "./RunState.js";
import { requestedModel, SessionOps } from "./SessionOps.js";
import {
  builtinsSyncHash,
  heartbeatSessionId,
  persistAppOrigin,
  persistedAppOrigin,
  persistSyncedBuiltinsHash,
  syncedBuiltinsHash,
} from "./session-meta.js";
import { hasSafeModeSocket, SAFE_MODE_WS_TAG } from "./session-package-loop.js";
import { SessionList } from "./SessionList.js";
import { StreamHub } from "./StreamHub.js";
import { makeDoRuntime, type DoRuntime, type DoServices } from "./runtime.js";
import { DoWork } from "./DoWork.js";
import { dispatchWebSocketMessage, OWNER_WS_TAG, readAttachment, writeAttachment } from "./ws-codec.js";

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
const lazyPhotonImages: PhotonProcessor = {
  prepare: async (bytes, mimeType, limits) => (await loadPhotonImages()).prepare(bytes, mimeType, limits),
};
/** Codes a peer reports but no endpoint may send: echoing one back into `close()` throws, so the handshake ends as 1000. */
const RESERVED_CLOSE_CODES = new Set([1005, 1006, 1015]);

/** How long a wake that no request answers waits before it recovers anyway (an alarm, a scheduled task). */
const RECOVERY_WITHOUT_REQUEST_MS = 1_000;
/** An MCP client posted to a channel this DO does not have. */
class UnknownChannel extends Schema.TaggedError<UnknownChannel>()("UnknownChannel", { message: Schema.String }) {}

/** Every entry point opens a fresh guard slice before it does work. */
const resetSlice = Guards.use((guards) => guards.resetSlice());
const isEdgeIoTicketError = Schema.is(EdgeIoTicketError);

const originOfUrl = (raw: string): string => {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : "";
  } catch {
    return "";
  }
};

export const DEFAULT_OWNER = DEFAULT_LOCAL_OWNER;

export interface WorkflowTicketRefreshResult {
  readonly ticket: string;
  readonly exp: number;
  readonly missing: readonly string[];
}

export class TockDO extends DurableObject<Env> {
  readonly domain: DoRuntime;
  private readonly virtualActors: VirtualActorDispatcher | undefined;
  private readonly rpc: DoRpc["Service"];
  private readonly sessionList: SessionList["Service"];
  private readonly settingsStore: Settings["Service"];
  private readonly vault: Vault["Service"];
  private readonly memory: Memory["Service"];
  private readonly guards: Guards["Service"];
  private readonly mcp: Mcp["Service"];
  private readonly conversations: Conversations["Service"];
  private readonly subagents: Subagents["Service"];
  private readonly files: Files["Service"];
  private readonly skills: Skills["Service"];
  private readonly workspace: Workspace["Service"];
  private readonly pipelines: Pipelines.Pipelines["Service"];
  private readonly reports: Reports["Service"];
  private readonly surfaces: Surfaces["Service"];
  private readonly artifacts: Artifacts["Service"];
  private readonly artifactLive: ArtifactLiveStore["Service"];
  private readonly visuals: Visuals["Service"];
  private readonly webhooks: Webhooks.Webhooks["Service"];
  private readonly tasks: Tasks["Service"];
  private readonly deliverables: Deliverables["Service"];
  private readonly djs: Djs["Service"];
  private readonly packageRegistry: PackageRegistry["Service"];
  private readonly packageManager: PackageManager["Service"];
  private readonly scripts: Scripts["Service"];
  private readonly routines: Routines.Routines["Service"];
  private readonly push: Push.Push["Service"];
  private readonly followups: Followups.Followups["Service"];
  private readonly notes: Notes["Service"];
  private readonly models: MutableModels;
  private readonly credentials: CredentialStore;
  private readonly modelService: Models["Service"];
  private readonly threads: Threads["Service"];
  private readonly stream: StreamHub["Service"];
  private readonly runState: RunState["Service"];
  private readonly ops: SessionOps["Service"];
  private cachedCatalog?: Catalog["Service"];
  private cachedPlugins?: Plugins["Service"];
  private cachedEmails?: Email["Service"];
  private cachedKikoCtx?: KikoContext;
  private readonly syncedModels = new Map<string, string>();
  private readonly lastOperationId = new Map<string, string>();
  private owner: string;
  private appOrigin: string = "";
  private readonly runningSessions = new Set<string>();
  private readonly queuedSessions = new Set<string>();
  private readonly wakingSessions = new Set<string>();
  /** Sessions whose first post-start !busy reconcile this instance has already settled. */
  private readonly reconciledSessions = new Set<string>();
  private readonly backgroundSessions = new Set<string>();
  private readonly naming = new Set<string>();
  private readonly warned = new Set<string>();

  readonly mcpClient = new McpClientCapability();

  private whenInBox<E>(id: PackageId, effect: Effect.Effect<unknown, E, DoServices>): Promise<void> {
    return this.domain.runPromise(
      Effect.flatMap(this.packageRegistry.isEnabled(id, "global"), (on) => (on ? Effect.asVoid(effect) : Effect.void)),
    );
  }

  readonly scheduler = new Scheduler({
    callbacks: {
      runRoutine: async (p: { routineId: string }) => { await this.whenInBox("@tock/routines", Routines.Routines.use((routines) => routines.execute(p.routineId, false))); },
      retryRoutine: async (p: { routineId: string }) => { await this.whenInBox("@tock/routines", Routines.Routines.use((routines) => routines.execute(p.routineId, true))); },
      runPipeline: async (p: { pipelineId: string; input?: string }) => { await this.whenInBox("@tock/routines", Effect.andThen(resetSlice, Pipelines.Pipelines.use((pipelines) => pipelines.run(p.pipelineId, p.input ?? "")))); },
      sweepStuck: async () => { await this.domain.runPromise(Effect.andThen(resetSlice, RunState.use((runs) => runs.sweepStuck))); },
      sweepAnswered: async () => { await this.domain.runPromise(Effect.andThen(resetSlice, RunState.use((runs) => runs.sweepStuck))); },
      runFollowup: async (p: { sessionId: string; note: string }) => { await this.whenInBox("@tock/routines", SessionOps.use((ops) => ops.followup(p.sessionId, p.note))); },
      runPackageAlarm: async (p: { packageId: string; alarmName: string; payload?: Record<string, unknown> }) => {
        await this.domain.runPromise(Effect.andThen(resetSlice, PackageManager.use((m) => m.dispatchAlarm({ ...p, owner: this.owner }))).pipe(Effect.catch(() => Effect.void)));
      },
      runVirtualActorAlarm: async (p: { actorKey: string; alarmId: string }) => {
        if (!this.virtualActors || resolveActorMode(this.env) !== "virtual") return;
        const dispatcher = this.virtualActors;
        await this.domain.runPromise(
          Effect.andThen(
            resetSlice,
            Effect.promise(() => dispatcher.runVirtualActorAlarm(p.actorKey, p.alarmId).catch(() => undefined)),
          ),
        );
      },
      processWebhook: async (payload: WebhookDeliveryPayload) => { await this.whenInBox("@tock/routines", Effect.andThen(resetSlice, Webhooks.Webhooks.use((webhooks) => webhooks.processQueued(payload)))); },
      resumeScript: async (p: { runId: string }) => {
        await this.domain.runPromise(Effect.andThen(resetSlice, Scripts.use((s) => s.resumeRun(p.runId, { callBackendRpc: (tag, payload) => this.rpc.call(tag, payload), getAppOrigin: () => this.getAppOrigin() }))));
      },
    },
  });

  readonly harness = new PiHarness({
    storage: async () => this.domain.runPromise(this.conversations.storage()),
    harness: async ({ storage, context, onWake }) => {
      const registry = createRegistry();
      const deps = {
        ...kikoToolsDeps(this.kikoCtx),
        isInBoxEnabled: (id: PackageId, scope: Parameters<PackageRegistry["Service"]["isEnabled"]>[1]) =>
          this.isSafeModeActive() ? Effect.succeed(true) : this.packageRegistry.isEnabled(id, scope),
      };
      registry.install(createKikoExtension(deps));
      registry.install(createBackendAccessExtension(deps));
      registry.install(createScriptsExtension(deps));
      registry.install(createArtifactsExtension(deps));
      registry.install(createFitImagesExtension(lazyPhotonImages));
      registry.install(createWebFetchExtension((effect, signal) => this.domain.runPromise(effect, { signal })));
      registry.install(
        createPackagesExtension({
          run: (effect) => this.domain.runPromise(effect),
          registry: this.packageRegistry,
          manager: this.packageManager,
          getOwner: () => this.owner,
          isSafeMode: () => this.isSafeModeActive(),
          getChannelIdForSession: (sessionId) =>
            this.threads.threadOfSession(sessionId).pipe(Effect.map((id) => id ?? null)),
        }),
      );
      await this.domain.runPromise(this.modelService.ready());
      return Harness.open(storage, { models: this.models, registry, onWake, settings: { compaction: { enabled: true } } }, context);
    },
  });

  readonly lifecycle = Lifecycle.install(this).use(this.scheduler).use(this.harness).use(this.mcpClient);
  private readonly firstAnswer = Promise.withResolvers<void>();
  private requestSafeModeDepth = 0;
  private isSafeModeActive(): boolean { return this.requestSafeModeDepth > 0 || hasSafeModeSocket(this.ctx); }

  readonly workflowInternal = {
    pushEphemeralProgress: (threadId: string, payload: unknown): Promise<void> =>
      this.pushEphemeralProgress(threadId, payload),
    refreshWorkflowTicket: (
      sessionId: string,
      turnId: string,
      secretNames: readonly string[],
    ): Promise<WorkflowTicketRefreshResult> =>
      this.refreshWorkflowTicket(sessionId, turnId, secretNames),
  };

  private get catalog(): Catalog["Service"] {
    return (this.cachedCatalog ??= this.domain.runSync(Catalog.useSync((s) => s)));
  }

  private get plugins(): Plugins["Service"] {
    return (this.cachedPlugins ??= this.domain.runSync(Plugins.useSync((s) => s)));
  }

  private get emails(): Email["Service"] {
    return (this.cachedEmails ??= this.domain.runSync(Email.useSync((s) => s)));
  }

  private get kikoCtx(): KikoContext {
    if (!this.cachedKikoCtx) {
      const getCatalog = () => this.catalog;
      const getPlugins = () => this.plugins;
      const getEmails = () => this.emails;
      this.cachedKikoCtx = {
        ctx: this.ctx, env: this.env, domain: this.domain, harness: this.harness,
        settingsStore: this.settingsStore, vault: this.vault, memory: this.memory, guards: this.guards,
        mcp: this.mcp,
        get catalog() { return getCatalog(); },
        get plugins() { return getPlugins(); },
        subagents: this.subagents, files: this.files, skills: this.skills,
        workspace: this.workspace, routines: this.routines, pipelines: this.pipelines, reports: this.reports,
        surfaces: this.surfaces, artifacts: this.artifacts, artifactLive: this.artifactLive, visuals: this.visuals,
        get emails() { return getEmails(); },
        webhooks: this.webhooks,
        tasks: this.tasks, deliverables: this.deliverables, push: this.push, followups: this.followups, notes: this.notes,
        djs: this.djs, scripts: this.scripts, models: this.models, credentials: this.credentials, threads: this.threads,
        stream: this.stream, runState: this.runState, runningSessions: this.runningSessions,
        backgroundSessions: this.backgroundSessions, syncedModels: this.syncedModels, naming: this.naming,
        getOwner: () => this.owner,
        getAppOrigin: () => this.getAppOrigin(),
        rpc: this.rpc,
        conversations: this.conversations,
        startLifecycle: () => this.lifecycle.start(),
        ops: this.ops,
        warn: (k, m, c) => this.warn(k, m, c),
      };
    }
    return this.cachedKikoCtx;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"_tag":"Ping"}', '{"_tag":"Pong"}'));
    this.owner = env.EMAIL_OWNER?.trim() || DEFAULT_LOCAL_OWNER;
    this.virtualActors = resolveActorMode(env) === "virtual"
      ? createVirtualActorDispatcher({
          sql: ctx.storage.sql,
          scheduleAlarm: async (actorKey, delaySeconds, payload) => {
            const alarmId =
              payload &&
              typeof payload === "object" &&
              "alarmId" in payload &&
              typeof (payload as { alarmId: unknown }).alarmId === "string"
                ? (payload as { alarmId: string }).alarmId
                : "";
            if (!alarmId) return;
            await this.scheduler.set(Math.max(1, Math.ceil(delaySeconds)), "runVirtualActorAlarm", {
              actorKey,
              alarmId,
            });
          },
        })
      : undefined;
    this.domain = makeDoRuntime({
      ctx, env, scheduler: this.scheduler, mcpClient: this.mcpClient, harness: this.harness, lifecycle: this.lifecycle,
      owner: () => this.owner,
      virtualActors: this.virtualActors,
      state: {
        runningSessions: this.runningSessions, queuedSessions: this.queuedSessions, wakingSessions: this.wakingSessions,
        backgroundSessions: this.backgroundSessions, reconciledSessions: this.reconciledSessions,
        lastOperationId: this.lastOperationId, sendLocks: new Map(), foldedInto: new Map(), syncedModels: this.syncedModels, naming: this.naming,
        warn: (k, m, c) => Effect.sync(() => this.warn(k, m, c)),
      },
    });
    // The runtime is built here, once, and hands its services to the handles below (the DO's extension, its RPC
    // context and tests read them). The main chat's thread row exists from the start.
    const services = this.domain.runSync(
      Effect.gen(function* () {
        const threads = yield* Threads;
        yield* threads.thread(ROOT_SESSION);
        return {
          threads,
          settingsStore: yield* Settings,
          conversations: yield* Conversations,
          vault: yield* Vault,
          modelService: yield* Models,
          memory: yield* Memory,
          guards: yield* Guards,
          stream: yield* StreamHub,
          sessionList: yield* SessionList,
          runState: yield* RunState,
          ops: yield* SessionOps,
          mcp: yield* Mcp,
          subagents: yield* Subagents,
          files: yield* Files,
          skills: yield* Skills,
          workspace: yield* Workspace,
          routines: yield* Routines.Routines,
          pipelines: yield* Pipelines.Pipelines,
          reports: yield* Reports,
          surfaces: yield* Surfaces,
          artifacts: yield* Artifacts,
          artifactLive: yield* ArtifactLiveStore,
          visuals: yield* Visuals,
          webhooks: yield* Webhooks.Webhooks,
          tasks: yield* Tasks,
          deliverables: yield* Deliverables,
          notes: yield* Notes,
          push: yield* Push.Push,
          followups: yield* Followups.Followups,
          djs: yield* Djs,
          packageRegistry: yield* PackageRegistry,
          packageManager: yield* PackageManager,
          scripts: yield* Scripts,
          rpc: yield* DoRpc,
        };
      }),
    );
    this.settingsStore = services.settingsStore;
    this.threads = services.threads;
    this.conversations = services.conversations;
    this.vault = services.vault;
    this.modelService = services.modelService;
    this.memory = services.memory;
    this.guards = services.guards;
    this.stream = services.stream;
    this.sessionList = services.sessionList;
    this.runState = services.runState;
    this.ops = services.ops;
    this.mcp = services.mcp;
    this.subagents = services.subagents;
    this.files = services.files;
    this.skills = services.skills;
    this.workspace = services.workspace;
    this.routines = services.routines;
    this.pipelines = services.pipelines;
    this.reports = services.reports;
    this.surfaces = services.surfaces;
    this.artifacts = services.artifacts;
    this.artifactLive = services.artifactLive;
    this.visuals = services.visuals;
    this.webhooks = services.webhooks;
    this.tasks = services.tasks;
    this.deliverables = services.deliverables;
    this.notes = services.notes;
    this.push = services.push;
    this.followups = services.followups;
    this.djs = services.djs;
    this.packageRegistry = services.packageRegistry;
    this.packageManager = services.packageManager;
    this.scripts = services.scripts;
    this.rpc = services.rpc;
    this.models = this.modelService.registry;
    this.credentials = this.modelService.credentials;
  }

  /**
   * Runs inside blockConcurrencyWhile on every wake, so it holds only what a request needs before it can be answered
   * (D2): the seeded provider key. Recovery work (busy-session watches, routine reconcile, subscribed watches, built-in
   * routines) runs after the first response instead of in front of it, or shortly after a wake that nothing asks of.
   */
  async onStart(): Promise<void> {
    await this.seedCredentials();
    const unasked = new Promise<void>((resolve) => setTimeout(resolve, RECOVERY_WITHOUT_REQUEST_MS));
    this.ctx.waitUntil(Promise.race([this.firstAnswer.promise, unasked]).then(() => this.recoverAfterWake()));
  }

  /**
   * What a wake reconciles after the first response: busy sessions and their watches, sessions with routine runs still
   * marked running (so a run that finished while the DO slept gets its first idle reconcile and settles instead of
   * wedging the routine), subscribed chats, and the built-in routines.
   */
  private async recoverAfterWake(): Promise<void> {
    await this.domain.runPromise(
      Effect.gen({ self: this }, function* () {
        const settings = yield* this.settingsStore.get();
        const builtinsHash = builtinsSyncHash(settings);
        // Read-only wakes have nothing to recover: no live sockets, no running routine runs, no active script runs, and
        // the built-in routines already match the current settings. Skip the expensive watch/builtin work entirely.
        const hasSockets = (yield* this.stream.watchers) > 0;
        const hasActiveRoutineRuns = yield* Effect.sync(
          () =>
            this.ctx.storage.sql
              .exec("SELECT 1 AS active FROM tock_routine_runs WHERE status = 'running' LIMIT 1")
              .toArray().length > 0,
        );
        const hasActiveScriptRuns = yield* Effect.sync(
          () =>
            this.ctx.storage.sql
              .exec("SELECT 1 AS active FROM tock_script_runs WHERE status IN ('running', 'yielded') LIMIT 1")
              .toArray().length > 0,
        );
        const builtinsSynced = yield* Effect.sync(() => syncedBuiltinsHash(this.ctx.storage.sql) === builtinsHash);
        if (!hasSockets && !hasActiveRoutineRuns && !hasActiveScriptRuns && builtinsSynced) return;
        yield* this.sessionList.busySessions;
        const sessionIds = new Set<string>();
        for (const run of yield* this.routines.listRuns(undefined, 200)) {
          if (run.status !== "running" || !run.sessionId) continue;
          const sid = run.sessionId === HEARTBEAT_TRIAGE_SESSION ? heartbeatSessionId(this.ctx.storage.sql) : run.sessionId;
          if (sid) sessionIds.add(sid);
        }
        yield* Effect.forEach(
          sessionIds,
          (sid) =>
            this.stream.ensureSessionWatch(sid, { reconcileInitial: true }).pipe(
              Effect.catch((cause) => Effect.sync(() => this.warn(`routine-reconcile:${sid}`, `failed to reconcile routine session ${sid}`, cause))),
            ),
          { concurrency: "unbounded", discard: true },
        );
        yield* this.stream.restoreSubscribedWatches;
        yield* this.routines.syncBuiltins(settings);
        yield* Effect.sync(() => persistSyncedBuiltinsHash(this.ctx.storage.sql, builtinsHash));
        yield* this.scripts.recoverStrandedRuns();
      }).pipe(Effect.catchCause((cause) => Effect.sync(() => this.warn("wake-recovery", "recovery after wake failed", Cause.squash(cause))))),
    );
  }

  private async seedCredentials(): Promise<void> {
    const key = this.env.OPENCODE_API_KEY?.trim();
    if (!key) return;
    if (await this.credentials.read(OPENCODE_PROVIDER)) return;
    await this.credentials.modify(OPENCODE_PROVIDER, async () => ({ type: "api_key", key }));
  }

  /** Runs an entry point's effect once the DO's lifecycle (scheduler, harness, MCP client) has started. */
  private started<A, E>(effect: Effect.Effect<A, E, DoServices>): Promise<A> {
    return this.domain.runPromise(Effect.andThen(Effect.promise(() => this.lifecycle.start()), effect)).finally(() => this.firstAnswer.resolve());
  }

  /** Runs a pure read RPC without starting the lifecycle, so a read-only wake stays cheap. */
  private readOnly<A, E>(effect: Effect.Effect<A, E, DoServices>): Promise<A> {
    return this.domain.runPromise(effect).finally(() => this.firstAnswer.resolve());
  }

  override async fetch(request: Request): Promise<Response> {
    return this.started(this.answer(request));
  }

  async onRequest(request: Request): Promise<Response> {
    return this.started(this.answer(request));
  }

  private answer(request: Request) {
    const reqUrl = new URL(request.url);
    const safeMode = isSafeModeRequest(request, reqUrl);
    let enteredSafeMode = false;
    return Effect.gen({ self: this }, function* () {
        if (safeMode) { this.requestSafeModeDepth += 1; enteredSafeMode = true; }
        yield* resetSlice;
        const browserOrigin = allowedOrigin(request, this.env);
        const currentOrigin = this.getAppOrigin();
        const nextOrigin =
          browserOrigin ||
          (this.env.ASSETS ? originOfUrl(request.url) : "") ||
          (!currentOrigin ? defaultAppOrigin(this.env) : "");
        if (nextOrigin && nextOrigin !== currentOrigin) {
          this.appOrigin = nextOrigin;
          persistAppOrigin(this.ctx.storage.sql, nextOrigin);
        }
        if (yield* this.mcp.isOAuthCallback(request)) {
          const callbackState = reqUrl.searchParams.get("state") ?? "";
          const stateParts = callbackState.split(".");
          const callbackServerId = stateParts.length === 2 ? stateParts[1]! : "";
          const response = yield* this.mcp.handleOAuthCallback(request);
          yield* this.stream.announce("domain.changed", { domain: "mcp", action: "refresh" });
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
              const matched = (yield* this.mcp.listServers()).find(
                (s) => (s.managerServerId ?? s.id) === callbackServerId || s.id === callbackServerId,
              );
              yield* this.runState.resumeOAuthWaiters(callbackServerId, "connected", matched?.name);
            }
          }
          if (response.status === 302 && !this.env.ASSETS && this.appOrigin) {
            const loc = response.headers.get("location");
            if (loc?.startsWith("/")) {
              const headers = new Headers(response.headers);
              headers.set("location", `${this.appOrigin.replace(/\/$/, "")}${loc}`);
              return new Response(null, { status: 302, headers });
            }
          }
          return response;
        }
        if (reqUrl.pathname === "/mcp/oauth/callback" || reqUrl.pathname === "/api/mcp/oauth/callback") {
          return Response.json({ ok: false, error: "invalid_oauth_state" }, { status: 400, headers: { "cache-control": "no-store" } });
        }
        if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const owner = request.headers.get("x-kiko-owner") ?? this.owner;
          this.owner = owner;
          const pair = new WebSocketPair();
          const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
          this.ctx.acceptWebSocket(server, safeMode ? [OWNER_WS_TAG, SAFE_MODE_WS_TAG] : [OWNER_WS_TAG]);
          writeAttachment(server, { owner, chatSubs: [], appSubIds: [] });
          // Warms the provider key for the first turn, without holding the upgrade for it.
          yield* (yield* DoWork).start(this.vault.resolve(`llm:${OPENCODE_PROVIDER}`));
          return new Response(null, { status: 101, webSocket: client });
        }
        return Response.json({ ok: true, service: "kiko" });
    }).pipe(Effect.ensuring(Effect.sync(() => { if (enteredSafeMode) this.requestSafeModeDepth = Math.max(0, this.requestSafeModeDepth - 1); })));
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.started(
      Effect.andThen(
        Effect.andThen(
          Effect.sync(() => {
            const attachment = readAttachment(ws);
            if (attachment.owner) this.owner = attachment.owner;
          }),
          resetSlice,
        ),
        dispatchWebSocketMessage(ws, message, {
          request: (tag, payload) => this.rpc.call(tag, payload),
          subscribeChat: (s, id, p) => this.stream.subscribeChat(s, id, p),
          subscribeEvents: (s, id) => this.stream.subscribeEvents(s, id),
          unsubscribe: (s, id) => Effect.flatMap(this.stream.unsubscribeSocket(s, id), (threads) => this.stopIdleWatches(threads)),
        }),
      ),
    );
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    const attachment = readAttachment(ws);
    if (ws.readyState === 1 || ws.readyState === 2) {
      try { ws.close(RESERVED_CLOSE_CODES.has(code) ? 1000 : code, reason); } catch (cause) { this.warn("ws:close", "webSocketClose failed", cause); }
    }
    await this.domain.runPromise(this.stopIdleWatches(attachment.chatSubs.map((sub) => sub.threadId)));
  }

  /** Stops the watches of the threads a socket no longer reads, where nothing else needs them. */
  private stopIdleWatches(threadIds: readonly string[]) {
    return Effect.forEach(
      threadIds,
      (threadId) => Effect.flatMap(this.threads.session(threadId), (sid) => (sid ? this.stream.stopIdleWatch(sid) : Effect.void)),
      { discard: true },
    );
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    this.warn("ws:error", "webSocketError triggered", error);
    if (ws.readyState === 1 || ws.readyState === 2) {
      try { ws.close(1011); } catch (cause) { this.warn("ws:error-close", "webSocketError close failed", cause); }
    }
  }

  private getAppOrigin(): string {
    if (this.appOrigin) return this.appOrigin;
    const persisted = persistedAppOrigin(this.ctx.storage.sql);
    if (persisted) this.appOrigin = persisted;
    return this.appOrigin;
  }

  private warn(key: string, message: string, cause: unknown): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(`${message}:`, cause instanceof Error ? cause.message : cause);
  }

  private async pushEphemeralProgress(threadId: string, payload: unknown): Promise<void> {
    const eventPayload =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? { ...(payload as Record<string, unknown>), threadId }
        : { threadId, payload };
    await this.readOnly(this.stream.announce("workflow.progress", eventPayload));
  }

  private async refreshWorkflowTicket(
    sessionId: string,
    turnId: string,
    secretNames: readonly string[],
  ): Promise<WorkflowTicketRefreshResult> {
    return this.readOnly(
      Effect.gen({ self: this }, function* () {
        const exported = yield* this.vault.exportGrantsForEdge(secretNames, { requireOrigin: true });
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
                owner: this.owner,
                sessionId,
                turnId,
                exp,
                maxSubrequests: MAX_EDGE_IO_SUBREQUESTS,
                secrets: exported.grants,
              },
              this.env.VAULT_MASTER_KEY ?? "",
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
  }

  // --- Public DO RPC surface ---

  /** Unary socket methods, answered by the RpcProtocol handlers (do/handlers) through the DO's RpcServer. */
  async request(tag: UnaryTag, body: Record<string, unknown>): Promise<unknown> { return this.started(this.rpc.call(tag, body)); }
  async answerAsk(sessionId: string, answer: string) { return this.started(this.runState.answerAsk(sessionId, answer)); }
  async listSessions() { return this.started(this.sessionList.list); }
  async listAvailableModels(provider?: string) { return this.started(this.ops.listModels(provider)); }
  async refreshModels(providers?: readonly string[]) { return this.started(this.ops.refreshModels(providers)); }
  async listProviders() {
    return this.started(
      Effect.gen({ self: this }, function* () {
        yield* this.modelService.ready();
        const creds = new Set((yield* Effect.promise(() => this.credentials.list())).map((c) => c.providerId));
        return this.models.getProviders().map((p) => ({ id: p.id, name: p.name, configured: creds.has(p.id) }));
      }),
    );
  }
  async setProviderCredential(providerId: string, apiKey: string) { return this.started(Effect.as(Effect.promise(() => this.credentials.modify(providerId, async () => ({ type: "api_key", key: apiKey }))), { saved: true as const, providerId })); }
  async deleteProviderCredential(providerId: string) { return this.started(Effect.as(Effect.promise(() => this.credentials.delete(providerId)), { deleted: true as const, providerId })); }
  async configureSession(sessionId: string, opts: { model?: string; thinkingLevel?: ThinkingLevelOption }) { return this.started(Effect.flatMap(requestedModel(opts.model), (model) => this.ops.configure(sessionId, { ...opts, model }))); }
  async getHealth() {
    return this.readOnly(
      Effect.gen({ self: this }, function* () {
        return {
          ok: true as const, settings: yield* this.settingsStore.get(), activeSubagents: yield* this.subagents.runningCount(),
          mcpServers: (yield* this.mcp.listServers()).length, skills: (yield* this.skills.list()).length,
          files: (yield* this.files.list()).length, pushPublicKey: this.env.VAPID_PUBLIC_KEY ?? null,
        };
      }),
    );
  }
  async updateSettings(patch: Partial<Omit<OwnerSettings, "updatedAt">>): Promise<OwnerSettings> { return this.started(this.ops.updateSettings(patch)); }
  async setSecret(name: string, value: string, description = "", scopes = "", origin = "") { return this.started(Effect.as(Effect.andThen(this.vault.set(name, value, description, scopes, origin), this.mcp.invalidateSecret(name)), { saved: true as const })); }
  async listSecrets() { return this.readOnly(this.vault.listMeta()); }
  async uploadFile(name: string, mime: string, bytes: Uint8Array, sessionId?: string): Promise<FileMeta> { return this.started(this.files.put(name, mime, bytes, sessionId ?? null)); }
  async getFile(id: string) { return this.readOnly(this.files.get(id)); }
  async getFileMetaOrInline(id: string): Promise<{ readonly kind: "r2"; readonly meta: FileMeta; readonly r2Key: string } | { readonly kind: "inline"; readonly meta: FileMeta; readonly bytes: Uint8Array } | null> {
    return this.readOnly(
      Effect.gen({ self: this }, function* () {
        const located = yield* this.files.getMetaWithLocator(id);
        if (!located) return null;
        if (located.meta.storageKind === "r2" && located.r2Key) return { kind: "r2" as const, meta: located.meta, r2Key: located.r2Key };
        const bytes = yield* this.files.getSqliteBytes(id);
        return bytes ? { kind: "inline" as const, meta: located.meta, bytes } : null;
      }),
    );
  }
  async registerR2File(input: { id: string; name: string; mime: string; size: number; r2Key: string; sessionId?: string | null }) { return this.started(this.files.registerR2(input)); }
  async listFiles(sessionId?: string) { return this.readOnly(this.files.list(sessionId)); }
  async searchFiles(query: string, limit = 10) { return this.started(this.files.search(query, limit)); }
  renderHtmlVisual(visualId: string, origin?: string) { return this.started(this.visuals.renderDocument(visualId, origin)); }
  renderSharedHtmlVisual(visualId: string, nonce: string, origin?: string) { return this.started(this.visuals.renderDocument(visualId, origin, nonce)); }
  async exportBackup(): Promise<Uint8Array> { return this.started(Backup.use((backup) => backup.exportZip())); }
  async importBackup(bytes: Uint8Array) {
    return this.started(
      Backup.use((backup) =>
        Effect.gen({ self: this }, function* () {
          const result = yield* backup.importZip(bytes);
          yield* this.memory.invalidateCaches();
          yield* this.routines.resyncAll((yield* this.settingsStore.get()).timezone);
          return result;
        }),
      ),
    );
  }
  async upsertSkill(input: { name?: string; description?: string; bodyMd: string; files?: Record<string, string> }): Promise<SkillRecord> { return this.started(this.skills.upsert(input)); }
  async listSkills(): Promise<SkillRecord[]> { return this.readOnly(this.skills.list()); }
  async indexMcpTools(serverName: string, tools: ReadonlyArray<{ name: string; description: string; inputSchemaJson: string; readOnly: boolean }>) { return this.started(this.mcp.indexMcpTools(serverName, tools)); }
  async searchMcpTools(query: string, opts?: { serverName?: string; limit?: number }) { return this.started(this.mcp.searchMcpTools(query, opts)); }
  async triggerRoutineNow(routineId: string) {
    return this.started(Effect.flatMap(this.packageRegistry.isEnabled("@tock/routines", "global"), (on) => on ? this.routines.execute(routineId, false) : Effect.succeed({ ran: false, skippedUnchanged: false, wokeModel: false })));
  }
  async upsertWebhook(input: Webhooks.WebhookUpsertInput) { return this.started(this.webhooks.upsertHook(input)); }
  async listWebhooks() { return this.started(this.webhooks.listHooks()); }
  async deleteWebhook(id: string) { return this.started(this.webhooks.deleteHook(id)); }
  async listWebhookErrors(hookId?: string, limit = 25) { return this.started(this.webhooks.listErrors(hookId, limit)); }
  async enqueueWebhook(input: { hookId: string; deliveryId: string; token: string; headers: Record<string, string>; rawBody: string; payload: unknown; verifiedAtEdge: boolean; filterPlugin?: string; channelId?: string }) { return this.started(this.webhooks.enqueue({ ...input, rawBody: new TextEncoder().encode(input.rawBody) })); }
  async handleEmail(from: string, to: string, subject: string, rawBody: string, messageId?: string | null): Promise<InboundEmailResult> {
    return this.started(
      Effect.flatMap(this.packageRegistry.isEnabled("@tock/email", "global"), (on) =>
        on ? Email.use((emails) => emails.handleInbound(from, to, subject, rawBody, messageId)) : Effect.succeed<InboundEmailResult>({ accepted: false, emailId: "" }),
      ),
    );
  }
  async resumePipeline(runId: string, approved = true, note?: string): Promise<Pipelines.PipelineRunRecord> { return this.started(this.pipelines.resume(runId, approved, note)); }
  async scheduleFollowup(when: FollowupWhenInput, note: string, sessionId = ROOT_SESSION) { return this.started(this.followups.schedule(when, note, sessionId)); }
  async listFollowups(sessionId?: string) { return this.started(this.followups.list(sessionId)); }
  async cancelFollowup(scheduleId: string) { return this.started(this.followups.cancel(scheduleId)); }
  async oauthRegisterClient(input: { clientName: string; redirectUris: string[] }) { return this.started(McpOAuth.use((oauth) => oauth.registerClient(input))); }
  async oauthGetClient(clientId: string) { return this.started(McpOAuth.use((oauth) => oauth.getClient(clientId))); }
  async oauthIssueCode(input: { clientId: string; owner: string; redirectUri: string; codeChallenge: string; scope: McpScope; label: string }) { return this.started(McpOAuth.use((oauth) => oauth.issueCode(input))); }
  async oauthExchangeCode(input: { code: string; clientId: string; redirectUri: string; codeVerifier: string }) { return this.started(McpOAuth.use((oauth) => oauth.exchangeCode(input))); }
  async oauthVerifyToken(accessToken: string) { return this.started(McpOAuth.use((oauth) => oauth.verifyToken(accessToken))); }
  async oauthListGrants(owner: string) { return this.started(McpOAuth.use((oauth) => oauth.listGrants(owner))); }
  async oauthRevokeGrant(owner: string, idPrefix: string) { return this.started(McpOAuth.use((oauth) => oauth.revokeGrant(owner, idPrefix))); }
  async searchMemory(query: string, limit = 6, channelId?: string) { return this.started(this.memory.searchHybrid(query, limit, channelId)); }
  async listChannelsForMcp() {
    return this.started(Effect.map(this.threads.list(), (channels) => channels.map((c) => ({ id: c.id, title: c.meta.title ?? c.title, preview: c.preview, unread: c.meta.unread, archived: c.meta.archived, folder: c.meta.folder }))));
  }
  async readWorkspaceFile(path: string) { return this.readOnly(Effect.map(this.workspace.read(path), (content) => ({ path, content }))); }
  async readWorkspaceEntry(path: string) { return this.readOnly(this.workspace.readEntry(path)); }
  async renderAutoContext(query: string, channelId?: string) { return this.started(this.memory.renderAutoContext(query, channelId)); }
  async listMemoryRevisions(limit = 20) { return this.started(this.memory.listCoreRevisions(limit)); }
  async restoreMemoryRevision(revisionId: number) { return this.started(this.memory.restoreCoreRevision(revisionId)); }
  async sendChannelMessageForMcp(text: string, channelId?: string) {
    return this.started(
      Effect.gen({ self: this }, function* () {
        if (channelId === undefined || channelId === "") return yield* this.ops.prompt(text, ROOT_SESSION);
        const targetSession = yield* this.threads.session(channelId);
        if (!targetSession) return yield* new UnknownChannel({ message: `unknown_channel:${channelId}` });
        return { ...(yield* this.ops.prompt(text, targetSession, { threadId: channelId })), channelId };
      }),
    );
  }
  async artifactCommand(cmd: ArtifactDoCommand): Promise<unknown> {
    return this.started(executeArtifactCommand(cmd, { callBackendRpc: (tag, payload) => this.rpc.call(tag, payload), getAppOrigin: () => this.getAppOrigin() }));
  }
  async exportArtifactZip(artifactId: string, opts?: ExportArtifactBundleOptions): Promise<{ readonly bytes: Uint8Array; readonly filename: string } | null> {
    return this.started(Effect.map(exportArtifactBundle(artifactId, opts), (res) => (res ? { bytes: res.bytes, filename: res.filename } : null)));
  }
  async importArtifactZip(zipBytes: Uint8Array, opts?: ImportArtifactBundleOptions) { return this.started(importArtifactBundle(zipBytes, opts)); }
  async listArtifactToolsForMcp(opts?: ListArtifactToolsOptions): Promise<ArtifactToolEntry[]> {
    return this.started(Effect.map(buildArtifactToolCatalog({ artifacts: this.artifacts }, opts), (tools) => [...tools]));
  }
  async callArtifactToolForMcp(input: RunArtifactServerActionInput): Promise<RunArtifactServerActionResult> {
    return this.started(
      DomainEvents.use((events) =>
        runArtifactServerAction(
          { artifacts: this.artifacts, artifactLive: this.artifactLive, djs: this.djs, vault: this.vault, emitEvent: (e) => events.announce("artifact.event", e), callBackendRpc: (t, p) => this.rpc.call(t, p), getAppOrigin: () => this.getAppOrigin() },
          input,
        ),
      ),
    );
  }
  async chatPrompt(text: string, sessionId = ROOT_SESSION, opts?: { model?: string; thinkingLevel?: ThinkingLevelOption; threadId?: string | null; safeMode?: boolean }) {
    return this.started(Effect.flatMap(requestedModel(opts?.model), (model) => this.ops.prompt(text, sessionId, { ...opts, model, safeMode: opts?.safeMode ?? this.isSafeModeActive() })));
  }
  async getPackageFile(packageId: string, path: string, version?: string): Promise<string | null> {
    return this.readOnly(Effect.map(this.packageRegistry.getFile(packageId, path, version), (content) => content ?? null));
  }
  async dispatchPackageWebhook(input: { readonly packageId: string; readonly hookName: string; readonly method: string; readonly headers: Record<string, string>; readonly body: unknown }) {
    return this.started(this.packageManager.dispatchWebhook({ ...input, owner: this.owner }));
  }
}
