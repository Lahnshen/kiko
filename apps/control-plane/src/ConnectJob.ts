import { DurableObject } from "cloudflare:workers";
import {
  CloudflareAccount,
  maxUploadBytes,
  ConnectJobState,
  DeployFault,
  type ConnectedBackend,
  type ConnectJob as ConnectJobView,
} from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Backends from "./Backends.js";
import * as Cloudflare from "./Cloudflare.js";
import { backendOriginFor, backendWorkerName, type ControlPlaneEnv } from "./env.js";
import * as Reachability from "./Reachability.js";
import { controlRuntime } from "./runtime.js";
import * as ServerBundle from "./ServerBundle.js";

const ALLOWED_ORIGINS = "https://app.kiko.works";
const REACHABILITY_BUDGET_MS = 10 * 60_000;
const INACTIVE_RETENTION_MS = 24 * 60 * 60_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
/** Workers cap a request at six simultaneous outbound connections. */
export const MAX_CP_CONCURRENT_FETCHES = 6;
const NON_RETRYABLE_CF_STATUSES = new Set([400, 401, 403, 404]);

const Job = Schema.Struct({
  id: Schema.String,
  clerkUserId: Schema.String,
  email: Schema.NullOr(Schema.String),
  timezone: Schema.String,
  redirectUri: Schema.String,
  state: ConnectJobState,
  step: Schema.String,
  startedAt: Schema.Number,
  updatedAt: Schema.Number,
  accounts: Schema.optionalKey(Schema.Array(CloudflareAccount)),
  accountId: Schema.optionalKey(Schema.String),
  resumeState: Schema.optionalKey(ConnectJobState),
  error: Schema.optionalKey(Schema.Struct({ fault: DeployFault, message: Schema.String })),
  reachabilityStartedAt: Schema.optionalKey(Schema.Number),
  attempts: Schema.Number,
  backendOrigin: Schema.optionalKey(Schema.String),
  subdomain: Schema.optionalKey(Schema.String),
  r2: Schema.optionalKey(Schema.Boolean),
  completedAt: Schema.optionalKey(Schema.Number),
});
type Job = typeof Job.Type;

/** What only the job may see. The OAuth code is deleted before it is spent, so it is exchanged at most once. */
const Secrets = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  codeVerifier: Schema.optionalKey(Schema.String),
  accessToken: Schema.optionalKey(Schema.String),
  refreshToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
  tokenExpiresAt: Schema.optionalKey(Schema.Number),
  accessKey: Schema.optionalKey(Schema.String),
  vaultMasterKey: Schema.optionalKey(Schema.String),
});
type Secrets = typeof Secrets.Type;

const decodeJob = Schema.decodeUnknownOption(Job);
const decodeSecrets = Schema.decodeUnknownOption(Secrets);

class StepFailed extends Schema.TaggedError<StepFailed, { readonly brand: unique symbol }>()("StepFailed", {
  fault: DeployFault,
  message: Schema.String,
  detail: Schema.String,
}) {}

/** A job RPC's answer: the job, or why there is none to show (another user's or unknown id, or a wrong-state action). */
export interface JobAnswer {
  readonly status: "ok" | "missing" | "invalid";
  readonly job: ConnectJobView | null;
}

const answer = (job: ConnectJobView | null, invalid = false): JobAnswer => ({
  status: invalid ? "invalid" : job ? "ok" : "missing",
  job: invalid ? null : job,
});

export interface StartConnect {
  readonly jobId: string;
  readonly clerkUserId: string;
  readonly email: string | null;
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly timezone: string;
}

const randomHex = (bytes = 32) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

/** Backoff for reachability checks: 2 s, 4 s, 8 s, 16 s, then every 30 s. */
const reachabilityDelayMs = (attempts: number) => Math.min(30_000, 2_000 * 2 ** Math.max(0, attempts - 1));

/** What a job step touches: the job object's storage and the control plane env. */
interface JobHost {
  readonly storage: DurableObjectStorage;
  readonly env: ControlPlaneEnv;
}

const load = Effect.fnUntraced(function* (host: JobHost, opts?: { readonly secrets?: boolean }) {
  if (opts?.secrets === false) {
    const rawJob = yield* Effect.promise(() => host.storage.get("job"));
    const decodedJob = decodeJob(rawJob);
    return {
      job: decodedJob._tag === "Some" ? decodedJob.value : null,
      secrets: {} as Secrets,
    };
  }
  const [job, secrets] = yield* Effect.promise(() => Promise.all([host.storage.get("job"), host.storage.get("secrets")]));
  const decodedJob = decodeJob(job);
  const decodedSecrets = decodeSecrets(secrets ?? {});
  return {
    job: decodedJob._tag === "Some" ? decodedJob.value : null,
    secrets: decodedSecrets._tag === "Some" ? decodedSecrets.value : {},
  };
});

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => sameValue(value, b[index]));
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left).filter((key) => left[key] !== undefined);
  return keys.length === Object.keys(right).filter((key) => right[key] !== undefined).length && keys.every((key) => sameValue(left[key], right[key]));
};

/** A job update that only refreshes `updatedAt` is a no-op progress tick, not new state to persist. */
const sameJob = (next: Job, previous: Job): boolean => sameValue({ ...next, updatedAt: previous.updatedAt }, previous);
const isNonRetryable4xx = (detail: string): boolean => {
  const match = /(?:HTTP\s+|Decode error \()(\d{3})\b|\b(\d{3})\s+(?:GET|POST|PUT|DELETE|PATCH)\b/.exec(detail);
  return match !== null && NON_RETRYABLE_CF_STATUSES.has(Number(match[1] ?? match[2]));
};
const writeUnconfirmed = async (storage: DurableObjectStorage, key: string, value: unknown) => {
  try {
    await storage.put(key, value, { allowUnconfirmed: true });
  } catch {
    await storage.put(key, value); // Mocks/older runtimes may reject per-write options.
  }
};

const save = (
  host: JobHost,
  job: Job,
  opts?: { readonly secrets?: Secrets; readonly previous?: Job; readonly previousSecrets?: Secrets; readonly allowUnconfirmed?: boolean },
) =>
  Effect.promise(async () => {
    if (opts?.previous && sameJob(job, opts.previous) && (opts.secrets === undefined || sameValue(opts.secrets, opts.previousSecrets ?? {}))) return;
    if (opts?.secrets !== undefined) return host.storage.put({ job, secrets: opts.secrets });
    if (opts?.allowUnconfirmed) return writeUnconfirmed(host.storage, "job", job);
    return host.storage.put({ job });
  });

const saveSecrets = (host: JobHost, secrets: Secrets, previous?: Secrets) =>
  Effect.promise(async () => {
    if (!previous || !sameValue(secrets, previous)) await host.storage.put("secrets", secrets);
  });

const view = (job: Job, backend?: ConnectedBackend): ConnectJobView => ({
  id: job.id,
  state: job.state,
  step: job.step,
  startedAt: job.startedAt,
  updatedAt: job.updatedAt,
  ...(job.state === "choose_account" && job.accounts ? { accounts: job.accounts } : {}),
  ...(backend ? { backend } : {}),
  ...(job.error ? { error: job.error } : {}),
});

const backendView = Effect.fnUntraced(function* (host: JobHost, job: Job) {
  if (job.state !== "done") return undefined;
  const backends = yield* Backends.Backends;
  const record = yield* backends.get(host.env.AUTH_DB, host.env.CONTROL_PLANE_MASTER_KEY, job.clerkUserId).pipe(Effect.orDie);
  if (!record) return undefined;
  return Backends.toConnected(record, host.env.KIKO_SERVER_VERSION);
});

const currentToken = Effect.fnUntraced(function* (host: JobHost, secrets: Secrets) {
  const now = yield* Clock.currentTimeMillis;
  if (secrets.accessToken && (secrets.tokenExpiresAt ?? 0) - TOKEN_REFRESH_MARGIN_MS > now) {
    return { token: secrets.accessToken, secrets };
  }
  if (!secrets.refreshToken) {
    return yield* new StepFailed({ fault: "user", message: "Cloudflare authorization expired. Connect Cloudflare again.", detail: "no refresh token" });
  }
  const cloudflare = yield* Cloudflare.CloudflareApi;
  const tokens = yield* cloudflare.refreshTokens({ clientId: host.env.CF_OAUTH_CLIENT_ID, refreshToken: secrets.refreshToken });
  const next = { ...secrets, accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, tokenExpiresAt: tokens.expiresAt };
  yield* saveSecrets(host, next, secrets);
  return { token: tokens.accessToken, secrets: next };
});

const exchange = Effect.fn("Deploy.exchange")(function* (host: JobHost, job: Job, secrets: Secrets) {
  const cloudflare = yield* Cloudflare.CloudflareApi;
  let current = secrets;
  if (!current.accessToken) {
    if (!current.code || !current.codeVerifier) {
      return yield* new StepFailed({ fault: "user", message: "This Cloudflare sign-in was already used. Connect Cloudflare again.", detail: "code spent" });
    }
    const { code, codeVerifier } = current;
    const beforeExchange = current;
    current = { ...current, code: undefined, codeVerifier: undefined };
    yield* saveSecrets(host, current, beforeExchange);
    const tokens = yield* cloudflare.exchangeCode({ clientId: host.env.CF_OAUTH_CLIENT_ID, redirectUri: job.redirectUri, code, codeVerifier });
    current = { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, tokenExpiresAt: tokens.expiresAt };
    yield* saveSecrets(host, current, beforeExchange);
  }
  const { token, secrets: currentSecrets } = yield* currentToken(host, current);
  current = currentSecrets;
  const accounts = yield* cloudflare.listAccounts(token, backendWorkerName(host.env));
  if (accounts.length === 0) {
    return yield* new StepFailed({ fault: "user", message: "No Cloudflare account was found for this sign-in.", detail: "0 accounts" });
  }
  if (accounts.length > 1) return { job: { ...job, state: "choose_account" as const, step: "choose_account", accounts }, secrets: current };
  return { job: { ...job, state: "uploading" as const, step: "uploading", accounts, accountId: accounts[0]!.id }, secrets: current };
});

const upload = Effect.fn("Deploy.upload")(function* (host: JobHost, job: Job, secrets: Secrets) {
  const accountId = job.accountId;
  if (!accountId) return { job: { ...job, state: "choose_account" as const, step: "choose_account" }, secrets };
  const cloudflare = yield* Cloudflare.CloudflareApi;
  const bundles = yield* ServerBundle.ServerBundle;
  const backends = yield* Backends.Backends;
  const { token, secrets: current } = yield* currentToken(host, secrets);
  const workerName = backendWorkerName(host.env);
  const existing = yield* backends.get(host.env.AUTH_DB, host.env.CONTROL_PLANE_MASTER_KEY, job.clerkUserId).pipe(
    Effect.mapError((e) => new StepFailed({ fault: "platform", message: "Could not read your existing backend. Retry.", detail: e.message })),
  );
  const sameWorker = existing?.cfAccountId === accountId && existing.workerName === workerName;
  const account = job.accounts?.find((candidate) => candidate.id === accountId);
  const [subdomain, r2, exists, bundle] = yield* Effect.all(
    [
      cloudflare.ensureSubdomain(token, accountId),
      sameWorker && existing.r2Enabled
        ? cloudflare.confirmR2Bucket(token, accountId)
        : account?.r2Enabled === false ? Effect.succeed(false) : cloudflare.ensureR2Bucket(token, accountId),
      cloudflare.workerExists(token, accountId, workerName),
      bundles.load(host.env.ASSETS).pipe(Effect.mapError((e) => new StepFailed({ fault: "platform", message: "Yuki’s backend package is missing from this deploy.", detail: e.message }))),
    ],
    { concurrency: MAX_CP_CONCURRENT_FETCHES },
  );
  // Reuse the stored key only when it belongs to this same Worker; keep generated keys in the job so a retried
  // upload sends the same ones.
  const accessKey = current.accessKey ?? (sameWorker ? existing.accessKey : randomHex());
  const vaultMasterKey = current.vaultMasterKey ?? randomHex();
  const nextSecrets = { ...current, accessKey, vaultMasterKey };
  yield* saveSecrets(host, nextSecrets, current);
  yield* cloudflare.uploadWorker(token, {
    accountId,
    workerName,
    fresh: !exists,
    seedAccessKey: !sameWorker,
    accessKey,
    vaultMasterKey,
    ownerEmail: job.email,
    serverVersion: host.env.KIKO_SERVER_VERSION,
    allowedOrigins: ALLOWED_ORIGINS,
    timezone: job.timezone,
    r2,
    mainModule: bundle.mainModule,
    modules: bundle.modules,
    compatibilityDate: bundle.compatibilityDate,
    compatibilityFlags: bundle.compatibilityFlags,
  });
  return {
    job: {
      ...job,
      state: "enabling_route" as const,
      step: "enabling_route",
      subdomain,
      r2,
      backendOrigin: backendOriginFor(workerName, subdomain),
    },
    secrets: nextSecrets,
  };
});

const enableRoute = Effect.fn("Deploy.enableRoute")(function* (host: JobHost, job: Job, secrets: Secrets) {
  const cloudflare = yield* Cloudflare.CloudflareApi;
  const { token, secrets: current } = yield* currentToken(host, secrets);
  yield* cloudflare.enableWorkersDev(token, job.accountId ?? "", backendWorkerName(host.env));
  const now = yield* Clock.currentTimeMillis;
  return {
    job: { ...job, state: "verifying_reachability" as const, step: "dns_pending", reachabilityStartedAt: now, attempts: 0 },
    secrets: current,
  };
});

/** Returns the job, and when it is still waiting, how long until the next check. */
const verifyReachability = Effect.fn("Deploy.verifyReachability")(function* (host: JobHost, job: Job, secrets: Secrets) {
  const reachability = yield* Reachability.Reachability;
  const now = yield* Clock.currentTimeMillis;
  const step = yield* reachability.check(job.backendOrigin ?? "");
  if (step !== "ready") {
    const attempts = job.attempts + 1;
    if (now - (job.reachabilityStartedAt ?? now) > REACHABILITY_BUDGET_MS) {
      return yield* new StepFailed({
        fault: "transient",
        message:
          step === "dns_pending"
            ? "Your backend’s address isn’t resolving yet. Cloudflare is still publishing it; retry in a few minutes."
            : "Your backend was deployed but isn’t answering yet. Retry in a few minutes.",
        detail: step,
      });
    }
    return { job: { ...job, step, attempts }, waitMs: reachabilityDelayMs(attempts), secrets };
  }
  const backends = yield* Backends.Backends;
  const maxFileBytes = maxUploadBytes(job.r2 ?? false);
  yield* backends
    .put(host.env.AUTH_DB, host.env.CONTROL_PLANE_MASTER_KEY, {
      clerkUserId: job.clerkUserId,
      backendOrigin: job.backendOrigin ?? "",
      accessKey: secrets.accessKey ?? "",
      cfAccountId: job.accountId ?? null,
      cfSubdomain: job.subdomain ?? null,
      workerName: backendWorkerName(host.env),
      cfRefreshToken: secrets.refreshToken ?? null,
      r2Enabled: job.r2 ?? false,
      maxFileBytes,
      deployedVersion: host.env.KIKO_SERVER_VERSION,
      updatedAt: now,
    })
    .pipe(Effect.mapError((e) => new StepFailed({ fault: "platform", message: "Could not save your backend. Retry.", detail: e.message })));
  yield* backends.recordEvent(host.env.AUTH_DB, {
    clerkUserId: job.clerkUserId,
    action: "connect",
    ok: true,
    detail: `${job.backendOrigin} v${host.env.KIKO_SERVER_VERSION} r2=${job.r2 ?? false}`,
    durationMs: now - job.startedAt,
  });
  return { job: { ...job, state: "done" as const, step: "done", completedAt: now }, waitMs: null, secrets };
});

/** Runs steps until the job waits (a choice, a reachability retry) or ends. Unhandled defects propagate for alarm retry. */
const advance = Effect.fn("ConnectJob.advance")(function* (host: JobHost) {
  const loaded = yield* load(host);
  let job = loaded.job;
  let secrets = loaded.secrets;
  for (;;) {
    if (!job) return;
    const currentJob: Job = job;
    const currentSecrets = secrets;
    const now = yield* Clock.currentTimeMillis;
    if (currentJob.state === "done" || currentJob.state === "failed" || currentJob.state === "choose_account") {
      const expiresAt = currentJob.updatedAt + INACTIVE_RETENTION_MS;
      if (now >= expiresAt) yield* Effect.promise(() => host.storage.deleteAll());
      else yield* Effect.promise(() => host.storage.setAlarm(expiresAt));
      return;
    }
    const state: "exchanging" | "uploading" | "enabling_route" | "verifying_reachability" = currentJob.state;
    const outcome = yield* Effect.gen(function* () {
      switch (state) {
        case "exchanging":
          return { ...(yield* exchange(host, currentJob, currentSecrets)), waitMs: null };
        case "uploading":
          return { ...(yield* upload(host, currentJob, currentSecrets)), waitMs: null };
        case "enabling_route":
          return { ...(yield* enableRoute(host, currentJob, currentSecrets)), waitMs: null };
        case "verifying_reachability":
          return yield* verifyReachability(host, currentJob, currentSecrets);
      }
    }).pipe(
      Effect.catchTags({
        CloudflareError: (e) =>
          Effect.succeed({
            failure: {
              fault: isNonRetryable4xx(e.detail) && e.fault !== "user" ? ("user" as const) : e.fault,
              message: e.message,
              detail: e.detail,
            },
          }),
        StepFailed: (e) => Effect.succeed({ failure: { fault: e.fault, message: e.message, detail: e.detail } }),
      }),
    );
    const updatedAt = yield* Clock.currentTimeMillis;
    if ("failure" in outcome) {
      const failed: Job = {
        ...currentJob,
        state: "failed",
        step: currentJob.state,
        resumeState: currentJob.state,
        error: { fault: outcome.failure.fault, message: outcome.failure.message },
        updatedAt,
      };
      yield* save(host, failed, { previous: currentJob });
      yield* Effect.logWarning("connect job step failed", { jobId: currentJob.id, step: currentJob.state, detail: outcome.failure.detail });
      const backends = yield* Backends.Backends;
      yield* backends.recordEvent(host.env.AUTH_DB, {
        clerkUserId: currentJob.clerkUserId,
        action: "connect",
        ok: false,
        fault: outcome.failure.fault,
        detail: outcome.failure.detail,
        durationMs: updatedAt - currentJob.startedAt,
      });
      yield* Effect.promise(() => host.storage.setAlarm(updatedAt + INACTIVE_RETENTION_MS));
      return;
    }
    const savedJob: Job = { ...outcome.job, updatedAt };
    const done = savedJob.state === "done";
    const progress = currentJob.state === "verifying_reachability" && savedJob.state === "verifying_reachability";
    yield* save(host, savedJob, {
      ...(done ? { secrets: {} } : {}),
      previous: currentJob,
      previousSecrets: currentSecrets,
      allowUnconfirmed: progress,
    });
    if (done || savedJob.state === "choose_account") {
      yield* Effect.promise(() => host.storage.setAlarm(updatedAt + INACTIVE_RETENTION_MS));
      return;
    }
    const waitMs = outcome.waitMs;
    if (waitMs !== null) {
      yield* Effect.promise(() => host.storage.setAlarm(updatedAt + waitMs));
      return;
    }
    job = savedJob;
    secrets = outcome.secrets;
  }
});

const viewFor = Effect.fnUntraced(function* (host: JobHost, clerkUserId: string) {
  const { job } = yield* load(host, { secrets: false });
  if (!job || job.clerkUserId !== clerkUserId) return null;
  return view(job, yield* backendView(host, job));
});

/**
 * One Cloudflare connect, as a resumable job (contract C5): the browser starts it, can close, and polls it.
 * Each step persists before the next runs, the alarm drives the work, and a failed step resumes on retry without
 * repeating the OAuth exchange. An existing Worker is never deleted.
 */
export class ConnectJob extends DurableObject<ControlPlaneEnv> {
  private readonly host: JobHost = { storage: this.ctx.storage, env: this.env };

  private run<A>(effect: Effect.Effect<A, never, Backends.Backends | Cloudflare.CloudflareApi | Reachability.Reachability | ServerBundle.ServerBundle>): Promise<A> {
    return controlRuntime.runPromise(effect);
  }

  /** Creates the job, or returns the one this same OAuth code already started. */
  async start(input: StartConnect): Promise<ConnectJobView> {
    const host = this.host;
    return this.run(
      Effect.gen(function* () {
        const { job: existing } = yield* load(host, { secrets: false });
        if (existing) return view(existing, yield* backendView(host, existing));
        const now = yield* Clock.currentTimeMillis;
        const job: Job = {
          id: input.jobId,
          clerkUserId: input.clerkUserId,
          email: input.email,
          timezone: input.timezone,
          redirectUri: input.redirectUri,
          state: "exchanging",
          step: "exchanging",
          startedAt: now,
          updatedAt: now,
          attempts: 0,
        };
        yield* save(host, job, { secrets: { code: input.code, codeVerifier: input.codeVerifier } });
        yield* Effect.promise(() => host.storage.setAlarm(now));
        return view(job);
      }),
    );
  }

  async read(clerkUserId: string): Promise<JobAnswer> {
    return this.run(Effect.map(viewFor(this.host, clerkUserId), (job) => answer(job)));
  }

  async chooseAccount(clerkUserId: string, accountId: string): Promise<JobAnswer> {
    const host = this.host;
    return this.run(
      Effect.gen(function* () {
        const { job } = yield* load(host, { secrets: false });
        if (!job || job.clerkUserId !== clerkUserId) return answer(null);
        if (job.state !== "choose_account" || !job.accounts?.some((account) => account.id === accountId)) return answer(null, true);
        const now = yield* Clock.currentTimeMillis;
        const next: Job = { ...job, state: "uploading", step: "uploading", accountId, updatedAt: now };
        yield* save(host, next, { previous: job });
        yield* Effect.promise(() => host.storage.setAlarm(now));
        return answer(view(next));
      }),
    );
  }

  async retry(clerkUserId: string): Promise<JobAnswer> {
    const host = this.host;
    return this.run(
      Effect.gen(function* () {
        const { job } = yield* load(host, { secrets: false });
        if (!job || job.clerkUserId !== clerkUserId) return answer(null);
        if (job.state !== "failed" || !job.resumeState) return answer(null, true);
        const now = yield* Clock.currentTimeMillis;
        const { error: _error, resumeState, ...rest } = job;
        const next: Job = {
          ...rest,
          state: resumeState,
          step: resumeState === "verifying_reachability" ? "dns_pending" : resumeState,
          attempts: 0,
          ...(resumeState === "verifying_reachability" ? { reachabilityStartedAt: now } : {}),
          updatedAt: now,
        };
        yield* save(host, next, { previous: job });
        yield* Effect.promise(() => host.storage.setAlarm(now));
        return answer(view(next));
      }),
    );
  }

  override async alarm(): Promise<void> {
    await this.run(advance(this.host));
  }
}
