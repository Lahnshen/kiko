import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { fileParts, MAIN_THREAD_ID, splitMentions } from "@kiko/protocol";
import type { PackageScope } from "@kiko/protocol/packages";
import { ROOT_SESSION, type PiReceipt } from "agents/harness/pi";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { Push } from "../automation/Push.js";
import { Routines } from "../automation/Routines.js";
import { isWithinQuietHours } from "../automation/schedule.js";
import { nameChannel } from "../channels/namer.js";
import { Threads } from "../channels/Threads.js";
import { Backup } from "../files/Backup.js";
import { Files } from "../files/Files.js";
import { Workspace } from "../files/Workspace.js";
import type { InvalidBackup } from "../files/backup-shared.js";
import { Memory } from "../memory/Memory.js";
import { Skills } from "../memory/Skills.js";
import { Notes } from "../memory/Notes.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { encodeJson } from "../platform/Json.js";
import { Guards } from "../runtime/Guards.js";
import { allowedSpec, chatModelSpec, defaultModelSpec, parseModelSpec, resolveModel, usesDemo } from "../runtime/model-spec.js";
import { Models } from "../runtime/Models.js";
import { PackageManager } from "../packages/Manager.js";
import { PackageRegistry } from "../packages/Registry.js";
import { Settings, type InvalidSetting } from "../storage/Settings.js";
import { Vault } from "../storage/Vault.js";
import type { WorkflowRunKind } from "../workflows/checkpoint.js";
import { makeWorkflowBridgeService, WorkflowBridge, type WorkflowBinding } from "../workflows/WorkflowBridge.js";
import type { ModelSpec, NotificationUrgency, NotifyResult, OwnerSettings, ThinkingLevelOption, WakeSessionOptions } from "../types.js";
import { DoSessions } from "../platform/DoSessions.js";
import { DoInstance, pi, PiError } from "./DoInstance.js";
import { DoState } from "./DoState.js";
import { McpIdle } from "./McpIdle.js";
import { ensureLiveSession } from "./live-session.js";
import { RunState } from "./RunState.js";
import { hasSafeModeSocket, runSessionPackageLoop } from "./session-package-loop.js";
import { StreamHub } from "./StreamHub.js";
import { buildUserInput } from "./user-input.js";

const VALID_THINKING_LEVELS = new Set<ThinkingLevelOption>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** A model spec this deployment cannot parse or does not allow. */
export class InvalidModelSpec extends Schema.TaggedError<InvalidModelSpec>()("InvalidModelSpec", {
  message: Schema.String,
}) {}

/** A chat sent while no provider is connected: nothing could answer it. */
export class ModelNotConnected extends Schema.TaggedError<ModelNotConnected>()("ModelNotConnected", {
  code: Schema.Literal("model_not_connected"),
  message: Schema.String,
}) {}

/** The model a request names, parsed and allowed for this deployment; no name is no model. */
export const requestedModel = Effect.fn("SessionOps.requestedModel")(function* (spec: string | undefined) {
  if (!spec) return undefined;
  const parsed = parseModelSpec(allowedSpec(yield* DoEnv, spec));
  if (!parsed) return yield* new InvalidModelSpec({ message: "invalid_model_spec" });
  return parsed;
});

type ScheduleError = Effect.Error<ReturnType<Routines["Service"]["resyncAll"]>>;

export interface ModelChoice {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
  readonly reasoning: boolean;
  readonly thinkingLevels: ModelThinkingLevel[];
  readonly contextWindow: number;
  readonly cost: { readonly input: number; readonly output: number };
}

/**
 * How a turn reaches pi: waking a session with a message, prompting it inline, ending its run, and the model and settings
 * a turn runs on, plus what a finished turn leaves behind (a name, a notification, consolidated memory).
 */
export class SessionOps extends Context.Service<
  SessionOps,
  {
    readonly wake: (opts: WakeSessionOptions & { readonly safeMode?: boolean }) => Effect.Effect<PiReceipt & { readonly sessionId?: string }, PiError>;
    readonly prompt: (
      text: string,
      sessionId: string,
      opts?: {
        readonly model?: ModelSpec;
        readonly thinkingLevel?: ThinkingLevelOption;
        readonly threadId?: string | null;
        readonly safeMode?: boolean;
        readonly background?: boolean;
        readonly handoff?: WakeSessionOptions["handoff"];
        readonly runContextQuery?: string;
        readonly entry?: WakeSessionOptions["entry"];
      },
    ) => Effect.Effect<{ status: string; text?: string; reason?: string }, PiError>;
    /** A scheduled follow-up wakes its session in the background with the note. */
    readonly followup: (sessionId: string, note: string) => Effect.Effect<void, PiError>;
    readonly endRun: (sessionId: string) => Effect.Effect<void, PiError>;
    /** Points a session at the model its chat (or the owner's settings) chose, if pi does not run it already. */
    readonly syncModel: (sessionId: string) => Effect.Effect<void, PiError>;
    readonly configure: (
      sessionId: string,
      opts: { readonly model?: ModelSpec; readonly thinkingLevel?: ThinkingLevelOption },
    ) => Effect.Effect<{ sessionId: string; model?: ModelSpec; thinkingLevel?: ThinkingLevelOption }, InvalidModelSpec | PiError>;
    readonly updateSettings: (
      patch: Partial<Omit<OwnerSettings, "updatedAt">>,
    ) => Effect.Effect<OwnerSettings, InvalidModelSpec | InvalidSetting | PiError>;
    readonly listModels: (provider?: string) => Effect.Effect<ModelChoice[], PiError>;
    /** Refuses a chat no connected provider can answer, before it is accepted (the demo model needs none). */
    readonly requireConnectedModel: (requested: ModelSpec | undefined) => Effect.Effect<void, ModelNotConnected | PiError>;
    readonly refreshModels: (providers?: readonly string[]) => Effect.Effect<{ refreshed: boolean; errorCount: number }, PiError>;
    /** A newly connected provider becomes the default model when the current one is unset or not connected. */
    readonly adoptConnectedProvider: (providerId: string) => Effect.Effect<void, PiError>;
    readonly nameThread: (sessionId: string, text: string, preferredModel?: string) => Effect.Effect<void>;
    readonly notifyOwner: (title: string, body: string, urgency?: NotificationUrgency, sessionId?: string) => Effect.Effect<NotifyResult>;
    readonly consolidateMemory: (sessionId: string, preloaded?: readonly EntryRecord[]) => Effect.Effect<void, PiError>;
    readonly importBackup: (bytes: Uint8Array) => Effect.Effect<{ restored: Record<string, number> }, InvalidBackup | ScheduleError | PiError>;
  }
>()("@kiko/server/do/SessionOps") {}

export const layer = Layer.effect(
    SessionOps,
    Effect.gen(function* () {
      const { ctx, harness, lifecycle, owner } = yield* DoInstance;
      const env = yield* DoEnv;
      const state = yield* DoState;
      const hub = yield* StreamHub;
      const runs = yield* RunState;
      const threads = yield* Threads;
      const settings = yield* Settings;
      const guards = yield* Guards;
      const packageRegistry = yield* PackageRegistry;
      const models = yield* Models;
      const routines = yield* Routines;
      const memory = yield* Memory;
      const skills = yield* Skills;
      const workspace = yield* Workspace;
      const vault = yield* Vault;
      const notes = yield* Notes;
      const push = yield* Push;
      const backup = yield* Backup;
      const mcpIdle = yield* McpIdle;
      const random = yield* SecureRandom.SecureRandom;

      // What resolving a session and reading its attached files need, for the helpers outside this layer.
      const turnContext = yield* Effect.context<DoInstance | DoStorage | Threads | Files>();
      const loopContext = yield* Effect.context<
        DoInstance | DoEnv | DoState | StreamHub | Settings | Guards | PackageManager | PackageRegistry | Models
      >();
      const ready = Effect.asVoid(models.ready());
      const connectedProviders = pi(() => models.credentials.list()).pipe(Effect.map((creds) => new Set(creds.map((c) => c.providerId))));

      const syncModel = Effect.fn("SessionOps.syncModel")(function* (sessionId: string) {
        yield* ready;
        const chCfg = (yield* threads.channelConfigBySession(sessionId))?.config;
        const configuredProviders = yield* connectedProviders.pipe(Effect.orElseSucceed(() => new Set<string>()));
        const configuredSpec = chCfg?.model ?? (yield* settings.get()).model;
        let spec: string | null = null;
        if (configuredSpec) {
          const parsedCandidate = parseModelSpec(configuredSpec);
          if (
            parsedCandidate &&
            resolveModel(models.registry, configuredSpec, env) &&
            (configuredProviders.size === 0 || configuredProviders.has(parsedCandidate.provider))
          ) {
            spec = configuredSpec;
          }
        }
        if (!spec && configuredProviders.size > 0) {
          for (const providerId of configuredProviders) {
            const first = models.registry.getModels(providerId)?.[0];
            if (first) {
              spec = `${providerId}/${first.id}`;
              break;
            }
          }
        }
        if (!spec) {
          const fallback = chatModelSpec(env, configuredSpec);
          spec = resolveModel(models.registry, fallback, env) ? fallback : defaultModelSpec(env);
        }
        const parsed = parseModelSpec(spec);
        const thinking =
          chCfg?.thinkingLevel && VALID_THINKING_LEVELS.has(chCfg.thinkingLevel as ThinkingLevelOption)
            ? (chCfg.thinkingLevel as ThinkingLevelOption)
            : undefined;
        if (!parsed && !thinking) return;
        const key = `${parsed?.provider ?? ""}/${parsed?.id ?? ""}|${thinking ?? ""}`;
        if (state.syncedModels.get(sessionId) === key) return;
        if (thinking) {
          const conv = yield* pi(() => harness.conversation(sessionId));
          yield* pi(() =>
            conv.configure(
              { ...(parsed ? { model: { provider: parsed.provider, modelId: parsed.id } } : {}), thinkingLevel: thinking },
              BACKGROUND_CONTEXT,
            ),
          );
        } else if (parsed) {
          yield* pi(() => harness.session(sessionId).setModel(parsed));
        }
        state.syncedModels.set(sessionId, key);
      });

      const configure = Effect.fn("SessionOps.configure")(function* (
        sessionId: string,
        opts: { readonly model?: ModelSpec; readonly thinkingLevel?: ThinkingLevelOption },
      ) {
        yield* pi(() => lifecycle.start());
        const model = opts.model && `${opts.model.provider}/${opts.model.id}`;
        if (opts.model && model && !usesDemo(model)) {
          yield* ready;
          const allProviders = models.registry.getProviders();
          if (allProviders.length > 0 && !resolveModel(models.registry, model, env)) {
            const providerModels = models.registry.getModels(opts.model.provider);
            const sample = providerModels
              .slice(0, 6)
              .map((m) => `${m.provider}/${m.id}`)
              .join(", ");
            const hint = sample
              ? ` (available for ${opts.model.provider}: ${sample})`
              : ` (unknown provider or no models registered for ${opts.model.provider})`;
            return yield* new InvalidModelSpec({ message: `unknown_model:${model}${hint}` });
          }
        }
        const conv = yield* pi(() => harness.conversation(sessionId));
        yield* pi(() =>
          conv.configure(
            {
              ...(opts.model ? { model: { provider: opts.model.provider, modelId: opts.model.id } } : {}),
              ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
            },
            BACKGROUND_CONTEXT,
          ),
        );
        state.syncedModels.delete(sessionId);
        // Persist onto the thread row so reloads (syncModel reads the channel
        // config) keep the choice, and broadcast thread.meta so other tabs follow.
        const threadId = (yield* threads.threadOfSession(sessionId)) ?? (sessionId === ROOT_SESSION ? MAIN_THREAD_ID : undefined);
        if (threadId) {
          const prev = yield* threads.channelConfig(threadId);
          const modelChanged = model !== undefined && prev?.model !== model;
          const thinkingChanged = opts.thinkingLevel !== undefined && prev?.thinkingLevel !== opts.thinkingLevel;
          if (prev && (modelChanged || thinkingChanged)) {
            yield* threads.configureChannel(threadId, {
              ...(model !== undefined ? { model } : {}),
              ...(opts.thinkingLevel !== undefined ? { thinkingLevel: opts.thinkingLevel } : {}),
            });
            const meta = yield* threads.meta(threadId);
            if (meta) yield* hub.announce("thread.meta", { threadId, meta });
          }
        }
        return { sessionId, model: opts.model, thinkingLevel: opts.thinkingLevel };
      });

      const prepareWake = Effect.fn("SessionOps.prepareWake")(function* (
        opts: WakeSessionOptions,
        watch: boolean,
        alreadyBusy = false,
      ) {
        // A new turn is starting: its eventual !busy view must settle again even
        // if this instance already reconciled the previous idle view.
        state.reconciledSessions.delete(opts.sessionId);
        yield* mcpIdle.cancel;
        // When a turn is already running in this session, harness.submit will queue this input in pi.inbox.
        // Do NOT overwrite the running turn's background flag or verified handoff/query context.
        if (!alreadyBusy) {
          if (opts.background) state.backgroundSessions.add(opts.sessionId);
          else state.backgroundSessions.delete(opts.sessionId);
          yield* runs.writeRunContext(
            opts.sessionId,
            opts.runContextQuery ?? opts.text,
            opts.visualContext ?? "",
            opts.handoff ?? null,
          );
        }
        if (opts.model || opts.thinkingLevel) {
          yield* configure(opts.sessionId, { model: opts.model, thinkingLevel: opts.thinkingLevel }).pipe(
            Effect.catchTag("InvalidModelSpec", (err) => Effect.fail(new PiError({ message: err.message }))),
          );
        } else if (opts.useBackgroundModel) {
          const cfg = yield* settings.get();
          const bg = parseModelSpec(chatModelSpec(env, cfg.backgroundModel || env.BACKGROUND_MODEL || cfg.model));
          if (bg) yield* pi(() => harness.session(opts.sessionId).setModel(bg));
          else yield* syncModel(opts.sessionId);
        } else if (!opts.skipModelSync) {
          yield* syncModel(opts.sessionId);
        }
        if (watch) yield* hub.ensureSessionWatch(opts.sessionId);
        yield* guards.startTurn(opts.sessionId);
      });

      const wake = Effect.fn("SessionOps.wake")(function* (opts: WakeSessionOptions & { readonly safeMode?: boolean }) {
        const live = yield* ensureLiveSession(opts.sessionId, opts.threadId ?? (yield* threads.threadOfSession(opts.sessionId))).pipe(
          Effect.provideContext(turnContext),
        );
        state.wakingSessions.add(live);
        return yield* Effect.gen(function* () {
          if (opts.background && !opts.handoff) {
            const kind: WorkflowRunKind =
              opts.entry?.kind === "kiko.routine"
                ? "routine"
                : opts.entry?.kind === "kiko.webhook"
                  ? "webhook"
                  : opts.entry?.kind === "kiko.email"
                    ? "email"
                    : opts.entry?.kind === "kiko.script"
                      ? "script"
                      : "followup";
            const provided = yield* Effect.serviceOption(WorkflowBridge);
            const bridge = Option.isSome(provided)
              ? provided.value
              : env.AGENT_WORKFLOW
                ? makeWorkflowBridgeService({
                    AGENT_WORKFLOW: env.AGENT_WORKFLOW as unknown as WorkflowBinding,
                    WORKFLOW_MODES: env.WORKFLOW_MODES,
                  })
                : undefined;
            if (bridge && (yield* bridge.isEnabled(kind))) {
              const entryData =
                opts.entry?.data && typeof opts.entry.data === "object" && !Array.isArray(opts.entry.data)
                  ? (opts.entry.data as Record<string, unknown>)
                  : undefined;
              const routineRunId =
                kind === "routine" && typeof entryData?.runId === "string" && entryData.runId.trim().length > 0
                  ? entryData.runId
                  : undefined;
              const runId = routineRunId ?? opts.operationId ?? (yield* random.uuidV4());
              let modelSpec = opts.model ? `${opts.model.provider}/${opts.model.id}` : undefined;
              if (!modelSpec && opts.useBackgroundModel) {
                const cfg = yield* settings.get();
                modelSpec = chatModelSpec(env, cfg.backgroundModel || env.BACKGROUND_MODEL || cfg.model);
              }
              const threadId = opts.threadId ?? (yield* threads.threadOfSession(live));
              const started = yield* bridge.startRun({
                runId,
                ownerHash: owner(),
                kind,
                prompt: opts.text,
                conversationId: live,
                ...(threadId ? { threadId } : {}),
                ...(modelSpec ? { model: modelSpec } : {}),
                ...(opts.entry ? { metadata: { entryKind: opts.entry.kind, ...entryData } } : {}),
              });
              if (started.ok && started.started) {
                state.backgroundSessions.add(live);
                state.lastOperationId.set(live, runId);
                return { operationId: runId, session: live, accepted: true, sessionId: live };
              }
            }
          }
          const alreadyBusy = state.runningSessions.has(live);
          yield* prepareWake({ ...opts, sessionId: live }, true, alreadyBusy);
          // A steer must reach pi's running work, never a package loop that would answer it as a separate turn.
          if (!opts.background && opts.whenBusy === undefined) {
            const channelId = opts.threadId ?? (yield* threads.threadOfSession(live)) ?? null;
            const threadId = channelId ?? live;
            const loopOutcome = yield* runSessionPackageLoop({
              sessionId: live,
              threadId,
              channelId,
              text: opts.text,
              model: opts.model,
              operationId: opts.operationId,
              safeMode: opts.safeMode ?? hasSafeModeSocket(ctx),
            }).pipe(Effect.provideContext(loopContext));
            if (loopOutcome.kind === "handled") {
              return {
                operationId: loopOutcome.operationId,
                session: live,
                accepted: true,
                sessionId: live,
              };
            }
          }
          const input = yield* buildUserInput(opts.text).pipe(Effect.provideContext(turnContext));
          const receipt = yield* pi(() =>
            harness.submit(input, {
              session: live,
              ...(opts.operationId ? { operationId: opts.operationId } : {}),
              ...(opts.onAbort ? { onAbort: opts.onAbort } : {}),
              ...(opts.whenBusy ? { whenBusy: opts.whenBusy } : {}),
              ...(opts.entry ? { entry: opts.entry } : {}),
            }),
          );
          state.lastOperationId.set(live, String(receipt.operationId));
          yield* hub.ensureSessionWatch(live);
          return { ...receipt, sessionId: live };
        }).pipe(Effect.ensuring(Effect.sync(() => state.wakingSessions.delete(live))));
      });

      const prompt = Effect.fn("SessionOps.prompt")(function* (
        text: string,
        sessionId: string,
        opts?: {
          readonly model?: ModelSpec;
          readonly thinkingLevel?: ThinkingLevelOption;
          readonly threadId?: string | null;
          readonly safeMode?: boolean;
          readonly background?: boolean;
          readonly handoff?: WakeSessionOptions["handoff"];
          readonly runContextQuery?: string;
          readonly entry?: WakeSessionOptions["entry"];
        },
      ) {
        yield* pi(() => lifecycle.start());
        const live = yield* ensureLiveSession(sessionId, opts?.threadId ?? (yield* threads.threadOfSession(sessionId))).pipe(
          Effect.provideContext(turnContext),
        );
        const alreadyBusy = state.runningSessions.has(live);
        yield* prepareWake(
          {
            sessionId: live,
            threadId: opts?.threadId ?? null,
            text,
            model: opts?.model,
            thinkingLevel: opts?.thinkingLevel,
            ...(opts?.background !== undefined ? { background: opts.background } : {}),
            ...(opts?.handoff !== undefined ? { handoff: opts.handoff } : {}),
            ...(opts?.runContextQuery !== undefined ? { runContextQuery: opts.runContextQuery } : {}),
            ...(opts?.entry !== undefined ? { entry: opts.entry } : {}),
          },
          yield* hub.viewed(live),
          alreadyBusy,
        );
        if (!opts?.background) {
          const channelId = opts?.threadId ?? (yield* threads.threadOfSession(live)) ?? null;
          const threadId = channelId ?? live;
          const loopOutcome = yield* runSessionPackageLoop({
            sessionId: live,
            threadId,
            channelId,
            text,
            model: opts?.model,
            safeMode: opts?.safeMode ?? hasSafeModeSocket(ctx),
          }).pipe(Effect.provideContext(loopContext));
          if (loopOutcome.kind === "handled") {
            return { status: "completed", text: loopOutcome.text };
          }
        }
        const res = yield* pi(() =>
          harness.prompt(text, {
            session: live,
            ...(opts?.entry ? { entry: opts.entry } : {}),
          }),
        );
        if (res.text) yield* guards.noteSpoke(live);
        return { status: res.status, text: res.text, reason: res.reason };
      });

      const endRun = Effect.fn("SessionOps.endRun")(function* (sessionId: string) {
        yield* pi(() => harness.abort({ session: sessionId }));
        yield* runs.clearSessionAsks(sessionId);
        if (state.runningSessions.delete(sessionId)) yield* hub.announce("session.status", { sessionId, busy: false });
      });

      const notifyOwner = Effect.fn("SessionOps.notifyOwner")(function* (
        title: string,
        body: string,
        urgency: NotificationUrgency = "normal",
        sessionId?: string,
      ) {
        const cfg = yield* settings.get();
        const today = DateTime.toDateUtc(yield* DateTime.now);
        const now = today.getTime();
        if (isWithinQuietHours(today, cfg.timezone, cfg.quietHoursStart, cfg.quietHoursEnd) && urgency !== "urgent") {
          const queued = yield* push.enqueue(title, body, urgency);
          yield* hub.announce("notification.queued", queued);
          return { delivered: false, queued: true, urgency } satisfies NotifyResult;
        }
        yield* notes.put([{ id: `push:${now}`, chat: sessionId ?? null, tone: urgency === "urgent" ? "needs" : "done", title, body, at: now }]);
        yield* hub.announce("notification.push", { title, body, urgency, ts: now, ...(sessionId ? { sessionId } : {}) });
        if ((yield* hub.watchers) === 0) yield* push.deliverOffline(title, body, urgency, sessionId);
        return { delivered: true, queued: false, urgency } satisfies NotifyResult;
      });

      const consolidateMemory = Effect.fn("SessionOps.consolidateMemory")(function* (sessionId: string, preloaded?: readonly EntryRecord[]) {
        const cfg = yield* settings.get();
        if (cfg.memoryPaused) return;
        const channelId = (yield* threads.channelConfigBySession(sessionId))?.threadId ?? null;
        const memoryScope: PackageScope = channelId ? (`channel:${channelId}` as PackageScope) : "global";
        const memoryEnabled = yield* packageRegistry
          .isEnabled("@tock/memory", memoryScope)
          .pipe(Effect.orElseSucceed(() => true));
        if (!memoryEnabled) return;
        yield* ready;
        const entries = preloaded
          ? preloaded.slice(-20)
          : [...(yield* pi(() => harness.session(sessionId).entries({ order: "descending" }, 20))).items].reverse();
        if (entries.length === 0) return;
        const spec = chatModelSpec(env, cfg.backgroundModel || cfg.model);
        const model = usesDemo(spec) ? undefined : resolveModel(models.registry, spec, env);
        if (!model) return;
        const transcript = (yield* Effect.forEach(entries, encodeJson)).join("\n");
        yield* memory.consolidateWithModel(models.registry, model, sessionId, transcript, (text) => vault.redact(text), channelId).pipe(
          Effect.catch((failure) =>
            Effect.gen(function* () {
              yield* memory.recordConsolidationFailure(sessionId, failure.message);
              yield* Effect.logWarning(`consolidateSessionMemory failed for ${sessionId}`, failure.message);
            }),
          ),
        );
      });

      const nameThread = Effect.fn("SessionOps.nameThread")(function* (sessionId: string, text: string, preferredModel?: string) {
        const threadId = yield* threads.thread(sessionId);
        if (threadId === MAIN_THREAD_ID || (yield* threads.named(threadId)) || state.naming.has(threadId)) return;
        state.naming.add(threadId);
        yield* Effect.gen(function* () {
          yield* ready;
          const cfg = yield* settings.get();
          const spec = chatModelSpec(env, cfg.backgroundModel || env.BACKGROUND_MODEL || preferredModel || cfg.model);
          const resolved = resolveModel(models.registry, spec, env);
          const model = resolved && !String(resolved.api).startsWith("faux") ? resolved : undefined;
          const plain = splitMentions(text)
            .map((p) => (typeof p === "string" ? p : p.kind === "file" ? fileParts(p.value).name : p.kind === "channel" ? "" : p.value))
            .join("");
          const named = yield* nameChannel(
            plain,
            model
              ? async (systemPrompt, prompt, signal) => {
                  const reply = await models.registry.completeSimple(
                    model,
                    { systemPrompt, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
                    { sessionId: `kiko-name-${sessionId}`, signal },
                  );
                  return reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
                }
              : null,
          );
          const meta = yield* threads.name(threadId, named);
          if (meta) yield* hub.announce("thread.meta", { threadId, meta });
        }).pipe(Effect.ensuring(Effect.sync(() => state.naming.delete(threadId))));
      });

      const listModels = Effect.fn("SessionOps.listModels")(function* (provider?: string) {
        yield* ready;
        const providers = provider
          ? [provider]
          : yield* Effect.map(connectedProviders, (connected) => models.registry.getProviders().map((p) => p.id).filter((id) => connected.has(id)));
        return providers.flatMap((pid) =>
          models.registry.getModels(pid).map(
            (m): ModelChoice => ({
              provider: m.provider,
              id: m.id,
              name: m.name,
              reasoning: m.reasoning,
              thinkingLevels: getSupportedThinkingLevels(m),
              contextWindow: m.contextWindow,
              cost: { input: m.cost.input, output: m.cost.output },
            }),
          ),
        );
      });

      const requireConnectedModel = Effect.fn("SessionOps.requireConnectedModel")(function* (requested: ModelSpec | undefined) {
        const spec = requested ? `${requested.provider}/${requested.id}` : defaultModelSpec(env);
        if (usesDemo(spec)) return;
        yield* ready;
        const connected = yield* connectedProviders;
        // Without a pick, the chat runs on a connected provider's model (syncModel), so any one will do. A provider can
        // also authenticate without a stored credential (pi's checkAuth), as the Settings list counts it.
        if (requested ? connected.has(requested.provider) : connected.size > 0) return;
        const provider = requested?.provider ?? parseModelSpec(spec)?.provider;
        if (provider && (yield* pi(() => models.registry.checkAuth(provider)))) return;
        return yield* new ModelNotConnected({
          code: "model_not_connected",
          message: requested
            ? `${requested.provider} is not connected. Connect it in Settings, under Models and providers, or pick a connected model.`
            : "No model is connected yet. Connect one in Settings, under Models and providers, to chat.",
        });
      });

      const ops = SessionOps.of({
        wake,
        requireConnectedModel,
        prompt,
        followup: Effect.fn("SessionOps.followup")(function* (sessionId: string, note: string) {
          yield* guards.resetSlice();
          yield* wake({
            sessionId,
            threadId: (yield* threads.threadOfSession(sessionId)) ?? null,
            text: `[scheduled-followup] ${note}`,
            runContextQuery: note,
            background: true,
            entry: { kind: "kiko.followup", data: { note } },
          });
        }),
        endRun,
        syncModel,
        configure,
        updateSettings: Effect.fn("SessionOps.updateSettings")(function* (patch: Partial<Omit<OwnerSettings, "updatedAt">>) {
          yield* pi(() => lifecycle.start());
          for (const k of ["model", "backgroundModel"] as const) {
            if (patch[k] && !allowedSpec(env, patch[k])) return yield* new InvalidModelSpec({ message: "invalid_model_spec" });
          }
          const updated = yield* settings.update(patch);
          const parsed = patch.model ? parseModelSpec(patch.model) : undefined;
          if (patch.model !== undefined) {
            state.syncedModels.clear();
            const mainCfg = yield* threads.channelConfig(MAIN_THREAD_ID);
            if (mainCfg?.model) {
              yield* threads.configureChannel(MAIN_THREAD_ID, { model: null });
              const mainMeta = yield* threads.meta(MAIN_THREAD_ID);
              if (mainMeta) yield* hub.announce("thread.meta", { threadId: MAIN_THREAD_ID, meta: mainMeta });
            }
          }
          if (parsed) {
            const mainSession = (yield* threads.session(MAIN_THREAD_ID)) ?? ROOT_SESSION;
            yield* pi(() => harness.session(mainSession).setModel(parsed));
          }
          if (patch.proactiveHeartbeat !== undefined || patch.morningBriefTime !== undefined || patch.timezone !== undefined) {
            yield* routines.syncBuiltins(updated, patch.timezone !== undefined);
          }
          return updated;
        }),
        listModels,
        refreshModels: Effect.fn("SessionOps.refreshModels")(function* (providers?: readonly string[]) {
          yield* pi(() => lifecycle.start());
          yield* ready;
          const res = yield* pi(() => models.registry.refresh({ providers: providers ? [...providers] : undefined, force: true }));
          return { refreshed: !res.aborted, errorCount: res.errors.size };
        }),
        adoptConnectedProvider: Effect.fn("SessionOps.adoptConnectedProvider")(function* (providerId: string) {
          yield* ready;
          const providerModels = models.registry.getModels(providerId);
          if (providerModels.length === 0) return;
          const connected = yield* connectedProviders;
          const current = (yield* settings.get()).model;
          const currentProvider = current ? parseModelSpec(current)?.provider : undefined;
          if (currentProvider && connected.has(currentProvider)) return;
          const preferred = providerModels.find((m) => m.reasoning) ?? providerModels[0]!;
          yield* settings.update({ model: `${preferred.provider}/${preferred.id}` }).pipe(Effect.orDie);
          yield* hub.announce("domain.changed", { domain: "settings", action: "upsert", id: "default" });
        }),
        nameThread,
        notifyOwner,
        consolidateMemory,
        importBackup: Effect.fn("SessionOps.importBackup")(function* (bytes: Uint8Array) {
          yield* pi(() => lifecycle.start());
          const result = yield* backup.importZip(bytes);
          yield* memory.invalidateCaches();
          yield* skills.invalidateCache();
          yield* workspace.invalidateCache();
          yield* routines.resyncAll((yield* settings.get()).timezone);
          return result;
        }),
      });
      yield* (yield* DoSessions).serve({
        owner: Effect.sync(() => owner()),
        wake: (opts) => Effect.orDie(ops.wake(opts)),
        prompt: (text, sessionId) => Effect.orDie(ops.prompt(text, sessionId)),
        endRun: (sessionId) => Effect.orDie(ops.endRun(sessionId)),
        syncModel: (sessionId) => Effect.orDie(ops.syncModel(sessionId)),
        notifyOwner: ops.notifyOwner,
      });
      return ops;
    }),
  );
