import { DurableObject } from "cloudflare:workers";
import { Lifecycle } from "agents/lifecycle";
import { Scheduler } from "agents/schedules";
import { PiHarness, ROOT_SESSION } from "agents/harness/pi";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import type { CredentialStore, MutableModels } from "@earendil-works/pi-ai";
import { MAIN_THREAD_ID, type UnaryTag } from "@kiko/protocol";
import type { PackageId } from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import * as Pipelines from "../automation/Pipelines.js";
import * as Push from "../automation/Push.js";
import * as Followups from "../automation/Followups.js";
import * as Routines from "../automation/Routines.js";
import type { FollowupWhenInput } from "../automation/schedule.js";
import type { WebhookDeliveryPayload } from "../platform/DoTasks.js";
import * as Webhooks from "../automation/Webhooks.js";
import { Email, type InboundEmailResult } from "../channels/Email.js";
import { Threads } from "../channels/Threads.js";
import { resolveActorMode, type Env } from "../env.js";
import { Backup } from "../files/Backup.js";
import { Files } from "../files/Files.js";
import { Workspace } from "../files/Workspace.js";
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
import { Models } from "../runtime/Models.js";
import { Subagents } from "../runtime/Subagents.js";
import * as Slate from "../slate/index.js";
import { createSlateHelperDeps, dispatchSlatePlatformMcp, ensureSlateIdleArchiveScheduled, handleSlateHttp, runSlateCronJob as runSlateCronJobForHost, runSlateIdleArchiveForHost, slateAuthorizeRealtime as authorizeSlateRealtime, slateHandleWebhook as handleSlateWebhookRequest, type SlateDoHost, type SlateHttpRequestInput, type SlateHttpResult, type SlateRealtimeAuthInput, type SlateRealtimeAuthResult, type SlateWebhookInput } from "./slate-methods.js";
export type { SlateHttpRequestInput, SlateHttpResult, SlateRealtimeAuthInput, SlateRealtimeAuthResult, SlateWebhookInput } from "./slate-methods.js";
import { DEFAULT_LOCAL_OWNER } from "../security/access.js";
import { Vault } from "../storage/Vault.js";
import { Conversations } from "../channels/Conversations.js";
import { Deliverables } from "../storage/Deliverables.js";
import { Settings } from "../storage/Settings.js";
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
import {
  createBackendAccessExtension,
  createKikoExtension,
  createScriptsExtension,
} from "../runtime/tools/index.js";
import { createWebFetchExtension } from "../runtime/tools/webfetch.js";
import { createPackagesExtension } from "../packages/Extension.js";
import { PackageManager } from "../packages/Manager.js";
import { PackageRegistry } from "../packages/Registry.js";
import {
  createVirtualActorDispatcher,
  type VirtualActorDispatcher,
} from "../packages/VirtualActors.js";
import { listChannelsWithMain } from "./context-channels.js";
import { kikoToolsDeps, type KikoContext } from "./context.js";
import * as EdgeLease from "./edge-lease.js";
import { DoRpc } from "./rpc-server.js";
import { RunState } from "./RunState.js";
import { requestedModel, SessionOps } from "./SessionOps.js";
import { persistedAppOrigin } from "./session-meta.js";
import { hasSafeModeSocket } from "./session-package-loop.js";
import { SessionList } from "./SessionList.js";
import { StreamHub } from "./StreamHub.js";
import { makeDoRuntime, type DoRuntime, type DoServices } from "./runtime.js";
import { dispatchWebSocketMessage, readAttachment } from "./ws-codec.js";
import {
  answerRequest,
  buildKikoCtx,
  createWorkflowInternal,
  lazyPhotonImages,
  recoverAfterWake,
  resetSlice,
  seedCredentials,
  UnknownChannel,
} from "./do-helpers.js";
export type { WorkflowTicketRefreshResult } from "./do-helpers.js";

/** Codes a peer reports but no endpoint may send: echoing one back into `close()` throws, so the handshake ends as 1000. */
const RESERVED_CLOSE_CODES = new Set([1005, 1006, 1015]);

/** How long a wake that no request answers waits before it recovers anyway (an alarm, a scheduled task). */
const RECOVERY_WITHOUT_REQUEST_MS = 1_000;
export const DEFAULT_OWNER = DEFAULT_LOCAL_OWNER;

export class TockDO extends DurableObject<Env> {
  readonly domain: DoRuntime;
  private readonly virtualActors: VirtualActorDispatcher | undefined;
  readonly rpc!: DoRpc["Service"];
  private readonly sessionList!: SessionList["Service"];
  readonly settingsStore!: Settings["Service"];
  readonly vault!: Vault["Service"];
  readonly memory!: Memory["Service"];
  readonly guards!: Guards["Service"];
  readonly mcp!: Mcp["Service"];
  readonly conversations!: Conversations["Service"];
  readonly subagents!: Subagents["Service"];
  readonly files!: Files["Service"];
  readonly skills!: Skills["Service"];
  readonly workspace!: Workspace["Service"];
  readonly pipelines!: Pipelines.Pipelines["Service"];
  readonly reports!: Reports["Service"];
  readonly surfaces!: Surfaces["Service"];
  readonly slate!: Slate.SlateStore["Service"];
  readonly visuals!: Visuals["Service"];
  readonly webhooks!: Webhooks.Webhooks["Service"];
  readonly tasks!: Tasks["Service"];
  readonly deliverables!: Deliverables["Service"];
  readonly djs!: Djs["Service"];
  private readonly packageRegistry!: PackageRegistry["Service"];
  private readonly packageManager!: PackageManager["Service"];
  readonly scripts!: Scripts["Service"];
  readonly routines!: Routines.Routines["Service"];
  readonly push!: Push.Push["Service"];
  readonly followups!: Followups.Followups["Service"];
  readonly notes!: Notes["Service"];
  readonly models!: MutableModels;
  readonly credentials!: CredentialStore;
  private readonly modelService!: Models["Service"];
  readonly threads!: Threads["Service"];
  readonly stream!: StreamHub["Service"];
  readonly runState!: RunState["Service"];
  readonly ops!: SessionOps["Service"];
  private cachedCatalog?: Catalog["Service"];
  private cachedPlugins?: Plugins["Service"];
  private cachedEmails?: Email["Service"];
  private cachedKikoCtx?: KikoContext;
  private cachedEdgeTools?: EdgeLease.EdgeToolDispatcher;
  readonly syncedModels = new Map<string, string>();
  private readonly lastOperationId = new Map<string, string>();
  owner: string;
  appOrigin: string = "";
  readonly runningSessions = new Set<string>();
  private readonly queuedSessions = new Set<string>();
  private readonly wakingSessions = new Set<string>();
  /** Sessions whose first post-start !busy reconcile this instance has already settled. */
  private readonly reconciledSessions = new Set<string>();
  readonly backgroundSessions = new Set<string>();
  readonly naming = new Set<string>();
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
      runSlateCronJob: async (p: { appId: string; cronName: string }) => { await this.domain.runPromise(Effect.andThen(resetSlice, Effect.promise(() => runSlateCronJobForHost(this.slateHost(), p)))); },
      runSlateIdleArchive: async () => { await this.domain.runPromise(Effect.andThen(resetSlice, Effect.promise(() => runSlateIdleArchiveForHost(this.slateHost())))); },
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
      registry.install(Slate.createSlateExtension({
        ...createSlateHelperDeps(this.slateHost(), this.getAppOrigin() || undefined),
        domain: { runPromise: (effect, options) => this.domain.runPromise(effect, options) },
        emitArtifactEvent: (event) => deps.onSlateEvent ? deps.onSlateEvent(event) : Effect.void,
      }));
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
  requestSafeModeDepth = 0;
  private isSafeModeActive(): boolean { return this.requestSafeModeDepth > 0 || hasSafeModeSocket(this.ctx); }

  readonly workflowInternal = createWorkflowInternal({
    owner: () => this.owner,
    env: () => this.env,
    stream: () => this.stream,
    vault: () => this.vault,
    runReadOnly: (effect) => this.readOnly(effect),
  });

  get catalog(): Catalog["Service"] {
    return (this.cachedCatalog ??= this.domain.runSync(Catalog.useSync((s) => s)));
  }

  get plugins(): Plugins["Service"] {
    return (this.cachedPlugins ??= this.domain.runSync(Plugins.useSync((s) => s)));
  }
  get emails(): Email["Service"] {
    return (this.cachedEmails ??= this.domain.runSync(Email.useSync((s) => s)));
  }

  private get kikoCtx(): KikoContext {
    return (this.cachedKikoCtx ??= buildKikoCtx(this, {
      ctx: this.ctx,
      env: this.env,
      getAppOrigin: () => this.getAppOrigin(),
      startLifecycle: () => this.lifecycle.start(),
      warn: (k, m, c) => this.warn(k, m, c),
    }));
  }

  private get edgeTools(): EdgeLease.EdgeToolDispatcher {
    if (this.cachedEdgeTools) return this.cachedEdgeTools;
    const deps = {
      ...kikoToolsDeps(this.kikoCtx),
      isInBoxEnabled: (id: PackageId, scope: Parameters<PackageRegistry["Service"]["isEnabled"]>[1]) =>
        this.isSafeModeActive() ? Effect.succeed(true) : this.packageRegistry.isEnabled(id, scope),
    };
    return (this.cachedEdgeTools = EdgeLease.createEdgeToolDispatcher([
      createKikoExtension(deps),
      createBackendAccessExtension(deps),
      createScriptsExtension(deps),
      Slate.createSlateExtension({
        ...createSlateHelperDeps(this.slateHost(), this.getAppOrigin() || undefined),
        domain: { runPromise: (effect, options) => this.domain.runPromise(effect, options) },
        emitArtifactEvent: (event) => deps.onSlateEvent ? deps.onSlateEvent(event) : Effect.void,
      }),
      createWebFetchExtension((effect, signal) => this.domain.runPromise(effect, { signal })),
    ]));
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
        const existingMain = yield* threads.session(MAIN_THREAD_ID);
        const existingRoot = yield* threads.threadOfSession(ROOT_SESSION);
        if (!existingMain && !existingRoot) {
          yield* threads.bind(MAIN_THREAD_ID, ROOT_SESSION);
        } else if (!existingRoot) {
          yield* threads.thread(ROOT_SESSION);
        }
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
          slate: yield* Slate.SlateStore,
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
    Object.assign(this, services, {
      models: services.modelService.registry,
      credentials: services.modelService.credentials,
    });
  }

  /**
   * Runs inside blockConcurrencyWhile on every wake, so it holds only what a request needs before it can be answered
   * (D2): the seeded provider key. Recovery work (busy-session watches, routine reconcile, subscribed watches, built-in
   * routines) runs after the first response instead of in front of it, or shortly after a wake that nothing asks of.
   */
  async onStart(): Promise<void> {
    await seedCredentials(this.env, this.credentials);
    // Housekeeping is fire-and-forget: it never blocks startup or the first request.
    this.ctx.waitUntil(
      ensureSlateIdleArchiveScheduled(this.slateHost()).catch((cause) => this.warn("slate:housekeeping", "Slate idle archive schedule failed", cause)),
    );
    const unasked = new Promise<void>((resolve) => setTimeout(resolve, RECOVERY_WITHOUT_REQUEST_MS));
    this.ctx.waitUntil(
      Promise.race([this.firstAnswer.promise, unasked]).then(() =>
        recoverAfterWake({
          ctx: this.ctx,
          domain: this.domain,
          settingsStore: this.settingsStore,
          stream: this.stream,
          sessionList: this.sessionList,
          routines: this.routines,
          scripts: this.scripts,
          warn: (k, m, c) => this.warn(k, m, c),
        }),
      ),
    );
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
    return this.started(answerRequest(this, request, this.ctx, this.env, () => this.getAppOrigin()));
  }

  async onRequest(request: Request): Promise<Response> {
    return this.started(answerRequest(this, request, this.ctx, this.env, () => this.getAppOrigin()));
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
  async registerR2File(input: { id: string; name: string; mime: string; size: number; r2Key: string; sessionId?: string | null; preExtractedText?: string | null }) { return this.started(this.files.registerR2(input)); }
  async extractFile(id: string) { return this.started(this.files.readExtracted(id)); }
  async listFiles(sessionId?: string) { return this.readOnly(this.files.list(sessionId)); }
  async searchFiles(query: string, limit = 10) { return this.readOnly(this.files.search(query, limit)); }
  renderHtmlVisual(visualId: string, origin?: string) { return this.readOnly(this.visuals.renderDocument(visualId, origin)); }
  renderSharedHtmlVisual(visualId: string, nonce: string, origin?: string) { return this.readOnly(this.visuals.renderDocument(visualId, origin, nonce)); }
  async exportBackup(): Promise<Uint8Array> { return this.started(Backup.use((backup) => backup.exportZip())); }
  async importBackup(bytes: Uint8Array) {
    return this.started(
      Backup.use((backup) =>
        Effect.gen({ self: this }, function* () {
          const result = yield* backup.importZip(bytes);
          yield* this.memory.invalidateCaches();
          yield* this.skills.invalidateCache();
          yield* Workspace.use((ws) => ws.invalidateCache());
          yield* this.routines.resyncAll((yield* this.settingsStore.get()).timezone);
          return result;
        }),
      ),
    );
  }
  async upsertSkill(input: { name?: string; description?: string; bodyMd: string; files?: Record<string, string> }): Promise<SkillRecord> { return this.started(this.skills.upsert(input)); }
  async listSkills(): Promise<SkillRecord[]> { return this.readOnly(this.skills.list()); }
  async indexMcpTools(serverName: string, tools: ReadonlyArray<{ name: string; description: string; inputSchemaJson: string; readOnly: boolean }>) { return this.started(this.mcp.indexMcpTools(serverName, tools)); }
  async searchMcpTools(query: string, opts?: { serverName?: string; limit?: number }) { return this.readOnly(this.mcp.searchMcpTools(query, opts)); }
  async triggerRoutineNow(routineId: string) {
    return this.started(Effect.flatMap(this.packageRegistry.isEnabled("@tock/routines", "global"), (on) => on ? this.routines.execute(routineId, false) : Effect.succeed({ ran: false, skippedUnchanged: false, wokeModel: false })));
  }
  async upsertWebhook(input: Webhooks.WebhookUpsertInput) { return this.started(this.webhooks.upsertHook(input)); }
  async listWebhooks() { return this.readOnly(this.webhooks.listHooks()); }
  async deleteWebhook(id: string) { return this.started(this.webhooks.deleteHook(id)); }
  async listWebhookErrors(hookId?: string, limit = 25) { return this.readOnly(this.webhooks.listErrors(hookId, limit)); }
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
  async listFollowups(sessionId?: string) { return this.readOnly(this.followups.list(sessionId)); }
  async cancelFollowup(scheduleId: string) { return this.started(this.followups.cancel(scheduleId)); }
  async oauthRegisterClient(input: { clientName: string; redirectUris: string[] }) { return this.started(McpOAuth.use((oauth) => oauth.registerClient(input))); }
  async oauthGetClient(clientId: string) { return this.readOnly(McpOAuth.use((oauth) => oauth.getClient(clientId))); }
  async oauthIssueCode(input: { clientId: string; owner: string; redirectUri: string; codeChallenge: string; scope: McpScope; label: string }) { return this.started(McpOAuth.use((oauth) => oauth.issueCode(input))); }
  async oauthExchangeCode(input: { code: string; clientId: string; redirectUri: string; codeVerifier: string }) { return this.started(McpOAuth.use((oauth) => oauth.exchangeCode(input))); }
  async oauthVerifyToken(accessToken: string) { return this.readOnly(McpOAuth.use((oauth) => oauth.verifyToken(accessToken))); }
  async oauthListGrants(owner: string) { return this.readOnly(McpOAuth.use((oauth) => oauth.listGrants(owner))); }
  async oauthRevokeGrant(owner: string, idPrefix: string) { return this.started(McpOAuth.use((oauth) => oauth.revokeGrant(owner, idPrefix))); }
  async searchMemory(query: string, limit = 6, channelId?: string) { return this.readOnly(this.memory.searchHybrid(query, limit, channelId)); }
  async listChannelsForMcp() {
    return this.readOnly(
      Effect.map(listChannelsWithMain(this.kikoCtx), (channels) =>
        channels.map((c) => ({ id: c.id, title: c.meta.title ?? c.title, preview: c.preview, unread: c.meta.unread, archived: c.meta.archived, folder: c.meta.folder })),
      ),
    );
  }
  async readWorkspaceFile(path: string) { return this.readOnly(Effect.map(this.workspace.read(path), (content) => ({ path, content }))); }
  async readWorkspaceEntry(path: string) { return this.readOnly(this.workspace.readEntry(path)); }
  async renderAutoContext(query: string, channelId?: string) { return this.readOnly(this.memory.renderAutoContext(query, channelId)); }
  async listMemoryRevisions(limit = 20) { return this.readOnly(this.memory.listCoreRevisions(limit)); }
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
  async chatPrompt(text: string, sessionId = ROOT_SESSION, opts?: { model?: string; thinkingLevel?: ThinkingLevelOption; threadId?: string | null; safeMode?: boolean }) {
    return this.started(Effect.flatMap(requestedModel(opts?.model), (model) => this.ops.prompt(text, sessionId, { ...opts, model, safeMode: opts?.safeMode ?? this.isSafeModeActive() })));
  }
  async getPackageFile(packageId: string, path: string, version?: string): Promise<string | null> {
    return this.readOnly(Effect.map(this.packageRegistry.getFile(packageId, path, version), (content) => content ?? null));
  }
  async dispatchPackageWebhook(input: { readonly packageId: string; readonly hookName: string; readonly method: string; readonly headers: Record<string, string>; readonly body: unknown }) {
    return this.started(this.packageManager.dispatchWebhook({ ...input, owner: this.owner }));
  }
  async mintEdgeIoTicket?(options: EdgeLease.MintEdgeIoTicketOptions): Promise<EdgeLease.MintedEdgeIoTicket> {
    return this.readOnly(EdgeLease.mintEdgeIoTicket({ ...options, owner: options.owner ?? this.owner, masterKey: this.env.VAULT_MASTER_KEY ?? "" }, this.vault));
  }
  async prepareTurnLease?(request: EdgeLease.TurnLeaseRequest): Promise<EdgeLease.TurnLeaseResponse> {
    if (request.owner.trim()) this.owner = request.owner.trim();
    return this.readOnly(EdgeLease.prepareTockTurnLease(request, this.env, this.edgeTools));
  }
  async warmTurnContext?(request: EdgeLease.WarmTurnContextRequest): Promise<EdgeLease.WarmTurnContextResult> {
    if (request.owner.trim()) this.owner = request.owner.trim();
    return this.readOnly(EdgeLease.warmTurnContext(request));
  }
  async executeEdgeToolBatch?(request: EdgeLease.EdgeToolBatchRequest): Promise<EdgeLease.EdgeToolBatchResult> {
    const masterKey = this.env.VAULT_MASTER_KEY ?? "";
    const verified = await EdgeLease.verifyCommitToken(request.commitToken, masterKey);
    const owner = this.env.EMAIL_OWNER?.trim() || verified?.owner || this.owner;
    if (verified?.owner && !this.env.EMAIL_OWNER?.trim()) this.owner = verified.owner;
    const executeTool = (call: EdgeLease.PendingDoToolCall) => this.edgeTools.executeTool(call, { sessionId: request.sessionId });
    return this.started(EdgeLease.executeEdgeToolBatch(request, { owner, masterKey, executeTool }));
  }
  async takeMidRunInbox?(request: EdgeLease.MidRunInboxRequest): Promise<EdgeLease.MidRunInboxResult> {
    return this.started(EdgeLease.takeTockMidRunInbox(request, this.env));
  }
  async releaseTurnLease?(request: EdgeLease.ReleaseTurnLeaseRequest): Promise<void> {
    return this.started(EdgeLease.releaseTockTurnLease(request, this.env));
  }
  async commitTurnSlice?(commit: EdgeLease.TurnSliceCommit): Promise<EdgeLease.TurnSliceCommitResult> {
    return this.started(EdgeLease.commitTockTurnSlice(commit, this.env));
  }
  async commitLivingDelta?(delta: EdgeLease.LivingDeltaCommit): Promise<EdgeLease.LivingDeltaCommitResult> {
    return this.started(EdgeLease.commitTockLivingDelta(delta));
  }
  async compactColdArchive?(options?: EdgeLease.CompactColdArchiveOptions): Promise<EdgeLease.CompactColdArchiveResult> {
    return this.started(EdgeLease.compactColdArchive(options));
  }

  private slateHost(): SlateDoHost {
    return {
      ctx: this.ctx, env: this.env, domain: this.domain, slate: this.slate, vault: this.vault, stream: this.stream,
      modelService: this.modelService, models: this.models, push: this.push, mcp: this.mcp, scheduler: this.scheduler, routines: this.routines,
      getOwner: () => this.owner, getAppOrigin: () => this.getAppOrigin(), warn: (key, message, cause) => this.warn(key, message, cause),
    };
  }
  async slateHandlePublicOrAuthed(input: SlateHttpRequestInput): Promise<SlateHttpResult> {
    return this.started(Effect.promise(() => handleSlateHttp(this.slateHost(), input, "public")));
  }

  async slateHandleManagement(input: SlateHttpRequestInput): Promise<SlateHttpResult> {
    return this.started(Effect.promise(() => handleSlateHttp(this.slateHost(), input, "management")));
  }

  async slatePlatformMcpCall(toolName: string, args: Record<string, unknown>, readOnlyOnly: boolean): Promise<unknown> {
    return this.started(Effect.promise(() => dispatchSlatePlatformMcp(this.slateHost(), toolName, args, readOnlyOnly)));
  }

  async slateHandleWebhook(input: SlateWebhookInput): Promise<SlateHttpResult> {
    return this.started(Effect.promise(() => handleSlateWebhookRequest(this.slateHost(), input)));
  }

  async runSlateCronJob(payload: { appId: string; cronName: string }) {
    return this.started(Effect.promise(() => runSlateCronJobForHost(this.slateHost(), payload)));
  }

  async slateAuthorizeRealtime(input: SlateRealtimeAuthInput): Promise<SlateRealtimeAuthResult> {
    return this.started(Effect.promise(() => authorizeSlateRealtime(this.slateHost(), input)));
  }

  async runSlateIdleArchive(): Promise<{ readonly archivedCount: number }> {
    return this.started(Effect.promise(() => runSlateIdleArchiveForHost(this.slateHost())));
  }
}
