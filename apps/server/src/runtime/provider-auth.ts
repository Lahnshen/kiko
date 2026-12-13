import type {
  AuthEvent,
  AuthInteraction,
  AuthPrompt,
  CredentialStore,
  MutableModels,
} from "@earendil-works/pi-ai";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { normalizeApiKey } from "../lib/api-key.js";

// Register statically bundled OAuth flows so pi-ai never falls back to dynamic
// `import(new URL(..., import.meta.url))` (which crashes in Cloudflare Workers
// where `import.meta.url` is undefined).
registerBunOAuthFlows();

export interface PiProviderModelView {
  readonly id: string;
  readonly spec: string;
  readonly name: string;
  readonly reasoning: boolean;
  readonly contextWindow: number;
  readonly input: readonly string[];
}

export interface PiProviderView {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string | null;
  readonly supportsApiKey: boolean;
  readonly supportsOAuth: boolean;
  readonly configured: boolean;
  readonly authType: "api_key" | "oauth" | null;
  readonly authSource: string | null;
  readonly modelCount: number;
  readonly models: readonly PiProviderModelView[];
}

export interface OAuthFlowSnapshot {
  readonly flowId: string;
  readonly providerId: string;
  readonly status: "starting" | "awaiting_auth" | "awaiting_input" | "completed" | "failed";
  readonly authUrl: string | null;
  readonly instructions: string | null;
  readonly deviceCode: {
    readonly userCode: string;
    readonly verificationUri: string;
    readonly expiresInSeconds?: number;
  } | null;
  readonly prompt: {
    readonly type: AuthPrompt["type"];
    readonly message: string;
    readonly placeholder?: string;
    readonly options?: ReadonlyArray<{
      readonly id: string;
      readonly label: string;
      readonly description?: string;
    }>;
  } | null;
  readonly progress: string | null;
  readonly error: string | null;
}

interface ActiveOAuthFlow {
  snapshot: OAuthFlowSnapshot;
  abort: AbortController;
  resolvePrompt: ((value: string) => void) | null;
  rejectPrompt: ((reason: Error) => void) | null;
  notifyWaiter: (() => void) | null;
  createdAt: number;
}

/** A provider call pi-ai rejected; the message is pi-ai's, which the client shows. */
export class ProviderAuthFailed extends Schema.TaggedError<ProviderAuthFailed>()("ProviderAuthFailed", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

/** One pi-ai promise call; a rejection becomes ProviderAuthFailed with `describe` applied to pi-ai's message. */
const piCall = <A>(run: (signal: AbortSignal) => Promise<A>, describe: (message: string) => string = (message) => message) =>
  Effect.tryPromise({ try: run, catch: (cause) => new ProviderAuthFailed({ detail: describe(messageOf(cause)) }) });

const refuse = (detail: string) => Effect.fail(new ProviderAuthFailed({ detail }));

const FLOW_TTL_MS = 10 * 60_000;
const activeFlows = new Map<string, ActiveOAuthFlow>();

function pruneStaleFlows(now: number): void {
  const cutoff = now - FLOW_TTL_MS;
  for (const [id, flow] of activeFlows) {
    if (flow.createdAt < cutoff) {
      flow.abort.abort();
      activeFlows.delete(id);
    }
  }
}

function failedOAuthSnapshot(flowId: string, providerId: string, error: string): OAuthFlowSnapshot {
  return {
    flowId,
    providerId,
    status: "failed",
    authUrl: null,
    instructions: null,
    deviceCode: null,
    prompt: null,
    progress: null,
    error,
  };
}

/** A new sign-in flow, registered as active. Its abort controller outlives the call that starts it: pi-ai's login runs on. */
function openFlow(flowId: string, providerId: string, now: number): ActiveOAuthFlow {
  const flow: ActiveOAuthFlow = {
    snapshot: {
      flowId,
      providerId,
      status: "starting",
      authUrl: null,
      instructions: null,
      deviceCode: null,
      prompt: null,
      progress: "Starting sign-in…",
      error: null,
    },
    abort: new AbortController(),
    resolvePrompt: null,
    rejectPrompt: null,
    notifyWaiter: null,
    createdAt: now,
  };
  activeFlows.set(flowId, flow);
  return flow;
}

/** Abort a flow and settle it as a clean terminal `failed` snapshot. */
function abortFlow(flow: ActiveOAuthFlow, error: string): void {
  if (flow.snapshot.status !== "completed" && flow.snapshot.status !== "failed") {
    flow.snapshot = { ...flow.snapshot, status: "failed", prompt: null, error };
  }
  flow.abort.abort();
  const reject = flow.rejectPrompt;
  flow.resolvePrompt = null;
  flow.rejectPrompt = null;
  reject?.(new Error(error));
  const notify = flow.notifyWaiter;
  flow.notifyWaiter = null;
  notify?.();
}

function isStaleFlow(flow: ActiveOAuthFlow, now: number): boolean {
  return now - flow.createdAt > FLOW_TTL_MS;
}

/** Waits until the flow's next event wakes it, or `timeout` passes. */
const waitForChange = (flow: ActiveOAuthFlow, timeout: Duration.Input) =>
  Effect.suspend(() => {
    const changed = Deferred.makeUnsafe<void>();
    flow.notifyWaiter = () => {
      Deferred.doneUnsafe(changed, Effect.void);
    };
    return Effect.asVoid(Effect.timeoutOption(Deferred.await(changed), timeout));
  });

/**
 * Live enumeration directly from @earendil-works/pi-ai (zero hardcoded provider catalog).
 * Any provider added or updated in pi-ai appears automatically.
 */
export const listPiProviders = Effect.fn("ProviderAuth.list")(function* (
  models: MutableModels,
  credentials: CredentialStore,
) {
  const storedList = yield* piCall(() => credentials.list());
  const storedByProvider = new Map(storedList.map((c) => [c.providerId, c.type]));
  return yield* Effect.forEach(
    models.getProviders().filter((p) => p.id !== "kiko"),
    (provider) =>
      Effect.map(piCall(() => models.checkAuth(provider.id)), (check): PiProviderView => {
        const storedType = storedByProvider.get(provider.id) ?? null;
        const providerModels = provider.getModels().map((m) => ({
          id: m.id,
          spec: `${provider.id}/${m.id}`,
          name: m.name || m.id,
          reasoning: Boolean(m.reasoning),
          contextWindow: Number(m.contextWindow ?? 0),
          input: Array.isArray(m.input) ? [...m.input] : ["text"],
        }));
        return {
          id: provider.id,
          name: provider.name || provider.id,
          baseUrl: provider.baseUrl ?? null,
          supportsApiKey: Boolean(provider.auth.apiKey),
          supportsOAuth: Boolean(provider.auth.oauth),
          configured: Boolean(check || storedType),
          authType: check?.type ?? storedType,
          authSource: check?.source ?? (storedType ? (storedType === "oauth" ? "OAuth" : "API key") : null),
          modelCount: providerModels.length,
          models: providerModels,
        };
      }),
    { concurrency: "unbounded" },
  );
});

/**
 * Strictly validate an API key against the live provider before committing it.
 * Never falls back to silent save on auth failure.
 */
export const validateAndSaveProviderApiKey = Effect.fn("ProviderAuth.setApiKey")(function* (
  models: MutableModels,
  credentials: CredentialStore,
  providerId: string,
  rawKey: string,
) {
  const trimmedProvider = providerId.trim();
  const provider =
    models.getProvider(trimmedProvider) ??
    models.getProviders().find((p) => {
      const target = trimmedProvider.toLowerCase();
      return p.id.toLowerCase() === target || (p.name ?? "").trim().toLowerCase() === target;
    });
  if (!provider) {
    return yield* refuse(`Unknown model provider "${providerId}". Refresh or update @earendil-works/pi-ai.`);
  }
  const canonicalId = provider.id;
  if (!provider.auth.apiKey) {
    return yield* refuse(`Provider "${provider.name}" does not accept API keys. Use OAuth sign-in instead.`);
  }
  const key = normalizeApiKey(rawKey, "Bearer ");
  if (!key) return yield* refuse("API key cannot be empty.");
  const failedFor = (message: string) => `Validation failed for ${provider.name}: ${message}`;

  const auth = yield* piCall(() => models.getAuth(canonicalId, { apiKey: key }), failedFor);
  if (!auth) return yield* refuse(`Provider "${provider.name}" rejected the API key configuration.`);

  if (provider.refreshModels) {
    const previous = yield* piCall(() => credentials.read(canonicalId));
    yield* piCall(() => credentials.modify(canonicalId, async () => ({ type: "api_key", key })));
    const liveCheck = Effect.gen(function* () {
      const refreshed = yield* piCall(() => models.refresh({ providers: [canonicalId], force: true, allowNetwork: true }), failedFor);
      if (refreshed?.aborted) return yield* refuse(failedFor(`Live validation for ${provider.name} was aborted`));
      const error = refreshed?.errors?.get(canonicalId);
      if (error) return yield* refuse(failedFor(error.message || `Live validation failed for ${provider.name}`));
    });
    const restore = piCall(async () => {
      if (previous) await credentials.modify(canonicalId, async () => previous);
      else await credentials.delete(canonicalId);
    });
    yield* liveCheck.pipe(Effect.tapError(() => restore));
    return { providerId: canonicalId, modelCount: provider.getModels().length };
  }

  const probeModel = provider.getModels()[0];
  if (!probeModel) {
    return yield* refuse(`Cannot validate the API key for ${provider.name}: no model is available to probe.`);
  }
  const now = yield* Clock.currentTimeMillis;
  const probeSession = `kiko-probe-${canonicalId}-${yield* (yield* SecureRandom.SecureRandom).uuidV4()}`;
  const res = yield* piCall(
    (signal) =>
      models.completeSimple(
        probeModel,
        { messages: [{ role: "user", content: "hi", timestamp: now }] },
        { apiKey: key, maxTokens: 1, sessionId: probeSession, signal },
      ),
    failedFor,
  ).pipe(
    Effect.timeoutOrElse({
      duration: "12 seconds",
      orElse: () => refuse(failedFor("the provider did not answer within 12 seconds")),
    }),
  );
  if (res.stopReason === "error" || res.stopReason === "aborted") {
    return yield* refuse(failedFor(res.errorMessage || `${provider.name} rejected the API key`));
  }
  yield* piCall(() => credentials.modify(canonicalId, async () => ({ type: "api_key", key })));
  return { providerId: canonicalId, modelCount: provider.getModels().length };
});

/**
 * Start a live pi-ai OAuth login flow (e.g. openai-codex / ChatGPT, anthropic / Claude).
 * Waits up to 4s for the flow's first event, then returns its snapshot; callers poll the status after that.
 */
export const startProviderOAuth = Effect.fn("ProviderAuth.oauthStart")(function* (
  models: MutableModels,
  providerId: string,
) {
  const now = yield* Clock.currentTimeMillis;
  pruneStaleFlows(now);
  const provider = models.getProvider(providerId);
  if (!provider) return yield* refuse(`Unknown model provider "${providerId}".`);
  if (!provider.auth.oauth) return yield* refuse(`Provider "${provider.name}" does not support OAuth sign-in.`);

  for (const existing of activeFlows.values()) {
    if (
      existing.snapshot.providerId === providerId &&
      existing.snapshot.status !== "completed" &&
      existing.snapshot.status !== "failed"
    ) {
      abortFlow(existing, "Sign-in replaced by a new sign-in attempt.");
    }
  }

  const flowId = `oauth_${(yield* (yield* SecureRandom.SecureRandom).uuidV4()).replace(/-/g, "")}`;
  const flow = openFlow(flowId, providerId, now);
  const abort = flow.abort;

  const wake = () => {
    const fn = flow.notifyWaiter;
    flow.notifyWaiter = null;
    fn?.();
  };

  const interaction: AuthInteraction = {
    signal: abort.signal,
    notify(event: AuthEvent) {
      if (event.type === "auth_url") {
        flow.snapshot = {
          ...flow.snapshot,
          status: flow.snapshot.prompt ? "awaiting_input" : "awaiting_auth",
          authUrl: event.url,
          instructions: event.instructions ?? flow.snapshot.instructions,
        };
        wake();
      } else if (event.type === "device_code") {
        flow.snapshot = {
          ...flow.snapshot,
          status: "awaiting_auth",
          deviceCode: {
            userCode: event.userCode,
            verificationUri: event.verificationUri,
            expiresInSeconds: event.expiresInSeconds,
          },
          authUrl: event.verificationUri,
        };
        wake();
      } else if (event.type === "progress" || event.type === "info") {
        flow.snapshot = {
          ...flow.snapshot,
          progress: event.message,
        };
      }
    },
    prompt(promptReq: AuthPrompt): Promise<string> {
      return new Promise<string>((resolve, reject) => {
        flow.resolvePrompt = resolve;
        flow.rejectPrompt = reject;
        flow.snapshot = {
          ...flow.snapshot,
          status: "awaiting_input",
          prompt: {
            type: promptReq.type,
            message: promptReq.message,
            placeholder: "placeholder" in promptReq ? promptReq.placeholder : undefined,
            options: promptReq.type === "select" ? promptReq.options : undefined,
          },
        };
        wake();
        promptReq.signal?.addEventListener(
          "abort",
          () => {
            flow.resolvePrompt = null;
            flow.rejectPrompt = null;
            reject(new Error("Sign-in prompt aborted"));
          },
          { once: true },
        );
      });
    },
  };

  // Run pi-ai login in background of this DO isolate; persist via VaultCredentialStore automatically.
  void models
    .login(providerId, "oauth", interaction, {
      getDeviceId: () => crypto.randomUUID(),
      agentName: "Yuki",
    })
    .then(async () => {
      if (abort.signal.aborted) {
        // Replaced/aborted while logging in: never resurrect as completed.
        flow.snapshot = {
          ...flow.snapshot,
          status: "failed",
          prompt: null,
          error: flow.snapshot.error ?? "Sign-in was aborted.",
        };
        wake();
        return;
      }
      await models.refresh({ providers: [providerId], force: true, allowNetwork: true });
      if (abort.signal.aborted) {
        flow.snapshot = {
          ...flow.snapshot,
          status: "failed",
          prompt: null,
          error: flow.snapshot.error ?? "Sign-in was aborted.",
        };
        wake();
        return;
      }
      flow.snapshot = {
        ...flow.snapshot,
        status: "completed",
        prompt: null,
        progress: "Connected",
        error: null,
      };
      wake();
    })
    .catch((err: unknown) => {
      if (abort.signal.aborted && flow.snapshot.status === "failed") {
        wake();
        return;
      }
      const raw = err instanceof Error ? err.message : String(err);
      const friendly = /not implemented|createServer|listen|EACCES|did not bind to TCP/i.test(raw)
        ? `${provider.name} browser callback OAuth requires a local loopback server (not supported in Cloudflare Workers). Use an API key${providerId === "openai" ? " or sign in with OpenAI Codex (device code)" : ""} instead.`
        : raw;
      flow.snapshot = {
        ...flow.snapshot,
        status: "failed",
        prompt: null,
        error: friendly,
      };
      wake();
    });

  if (flow.snapshot.status === "starting") yield* waitForChange(flow, "4 seconds");
  return flow.snapshot;
});

export const submitProviderOAuthPrompt = Effect.fn("ProviderAuth.oauthSubmit")(function* (flowId: string, value: string) {
  const flow = activeFlows.get(flowId);
  if (!flow) return failedOAuthSnapshot(flowId, "", "Sign-in session expired. Please start sign-in again.");
  const now = yield* Clock.currentTimeMillis;
  if (isStaleFlow(flow, now) && flow.snapshot.status !== "completed" && flow.snapshot.status !== "failed") {
    abortFlow(flow, "Sign-in session expired. Please start sign-in again.");
    return flow.snapshot;
  }
  const resolve = flow.resolvePrompt;
  if (!resolve) return flow.snapshot;
  flow.resolvePrompt = null;
  flow.rejectPrompt = null;
  flow.snapshot = { ...flow.snapshot, prompt: null, progress: "Verifying sign-in…" };
  resolve(value.trim());
  if (flow.snapshot.status !== "completed" && flow.snapshot.status !== "failed") yield* waitForChange(flow, "6 seconds");
  return flow.snapshot;
});

export const getProviderOAuthStatus = Effect.fn("ProviderAuth.oauthStatus")(function* (flowId: string) {
  const flow = activeFlows.get(flowId);
  if (!flow) {
    return failedOAuthSnapshot(flowId, "", "Sign-in session not found or expired. Please start sign-in again.");
  }
  if (
    isStaleFlow(flow, yield* Clock.currentTimeMillis) &&
    flow.snapshot.status !== "completed" &&
    flow.snapshot.status !== "failed"
  ) {
    abortFlow(flow, "Sign-in session expired. Please start sign-in again.");
  }
  return flow.snapshot;
});
