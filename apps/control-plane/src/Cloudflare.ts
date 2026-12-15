import type { CloudflareAccount, DeployFault } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const CF_API = "https://api.cloudflare.com/client/v4";
const CF_OAUTH_TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const PROBE_TIMEOUT = Duration.seconds(15);
const UPLOAD_TIMEOUT = Duration.seconds(120);

/** A Cloudflare step that failed, with who can fix it and the sentence the user sees. `detail` is for logs only. */
export class CloudflareError extends Schema.TaggedError<CloudflareError, { readonly brand: unique symbol }>()(
  "CloudflareError",
  {
    fault: Schema.Literals(["user", "platform", "transient"]),
    message: Schema.String,
    detail: Schema.String,
  },
) {}

const fail = (fault: DeployFault, message: string, detail = message) => new CloudflareError({ fault, message, detail });

/**
 * Maps a raw Cloudflare error to who can fix it, so users never see internal codes like [10021].
 * A Worker that already exists with another Durable Object class ([10061]/[10064]) is the user's to resolve:
 * it is never deleted for them.
 */
export function classifyCloudflareError(raw: string): CloudflareError {
  const lower = raw.toLowerCase();
  if (lower.includes("[10061]") || lower.includes("[10064]")) {
    return fail(
      "user",
      "Your Cloudflare account already has a Worker with this name that uses a different Durable Object. Rename or delete it in dash.cloudflare.com → Workers & Pages, then retry.",
      raw,
    );
  }
  if (lower.includes("[10021]") || lower.includes("no such module") || lower.includes("missing module")) {
    return fail("platform", "Yuki’s backend package failed a server check. We’ve logged this — please retry in a moment.", raw);
  }
  if (lower.includes("invalid_grant") || lower.includes("already been used") || lower.includes("[9109]") || lower.includes("[10000]")) {
    return fail("user", "Cloudflare authorization expired or lacks Workers permissions. Connect Cloudflare again.", raw);
  }
  if (lower.includes("[10034]") || lower.includes("verify your email")) {
    return fail("user", "Please verify your Cloudflare account email address in dash.cloudflare.com, then retry.", raw);
  }
  if (lower.includes("[10036]") || (lower.includes("subdomain") && (lower.includes("already") || lower.includes("taken")))) {
    return fail("user", "Your workers.dev subdomain needs to be set up once in dash.cloudflare.com → Workers & Pages.", raw);
  }
  if (lower.includes("[10037]") || lower.includes("[10063]") || lower.includes("quota exceeded") || lower.includes("workers limit")) {
    return fail("user", "Your Cloudflare account reached its Workers limit. Free up a Worker slot in Cloudflare and retry.", raw);
  }
  return fail("platform", "Cloudflare could not complete this step. Please retry in a moment.", raw);
}

const Envelope = Schema.Struct({
  success: Schema.Boolean,
  result: Schema.optionalKey(Schema.Unknown),
  errors: Schema.optionalKey(
    Schema.Array(Schema.Struct({ code: Schema.optionalKey(Schema.Number), message: Schema.optionalKey(Schema.String) })),
  ),
  result_info: Schema.optionalKey(Schema.Struct({ total_pages: Schema.optionalKey(Schema.Number) })),
});
const decodeEnvelope = Schema.decodeUnknownOption(Envelope);

interface CfAnswer {
  readonly status: number;
  readonly ok: boolean;
  readonly result: unknown;
  readonly totalPages: number;
  readonly errorCode: number | undefined;
  readonly error: string;
}

const TokenAnswer = Schema.Struct({
  access_token: Schema.optionalKey(Schema.String),
  refresh_token: Schema.optionalKey(Schema.String),
  expires_in: Schema.optionalKey(Schema.Number),
  error: Schema.optionalKey(Schema.String),
  error_description: Schema.optionalKey(Schema.String),
});
const decodeTokenAnswer = Schema.decodeUnknownOption(TokenAnswer);

export interface CloudflareTokens {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAt: number;
}

export interface WorkerModule {
  readonly name: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

export interface WorkerUpload {
  readonly accountId: string;
  readonly workerName: string;
  /** No Worker of this name exists yet: create it with the v1 SQLite migration and seed both secrets. */
  readonly fresh: boolean;
  /** Seed KIKO_ACCESS_KEY on an existing Worker (the control plane lost the key it had). */
  readonly seedAccessKey: boolean;
  readonly accessKey: string;
  readonly vaultMasterKey: string;
  readonly ownerEmail: string | null;
  readonly serverVersion: string;
  readonly allowedOrigins: string;
  readonly timezone: string;
  readonly r2: boolean;
  readonly mainModule: Uint8Array;
  readonly modules: ReadonlyArray<WorkerModule>;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: ReadonlyArray<string>;
}

const copyBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
};

function uploadForm(input: WorkerUpload, migrateActorV2: boolean): FormData {
  const bindings: Array<Record<string, unknown>> = [
    { type: "durable_object_namespace", name: "TOCK_DO", class_name: "TockDO" },
    { type: "plain_text", name: "ALLOWED_ORIGINS", text: input.allowedOrigins },
    { type: "plain_text", name: "KIKO_SERVER_VERSION", text: input.serverVersion },
    { type: "plain_text", name: "DEFAULT_TIMEZONE", text: input.timezone },
  ];
  if (input.fresh) {
    bindings.push(
      { type: "durable_object_namespace", name: "TOCK_ACTOR_DO", class_name: "TockActorDO" },
      { type: "secret_text", name: "KIKO_ACCESS_KEY", text: input.accessKey },
      { type: "secret_text", name: "VAULT_MASTER_KEY", text: input.vaultMasterKey },
    );
  } else {
    if (migrateActorV2) {
      bindings.push({ type: "durable_object_namespace", name: "TOCK_ACTOR_DO", class_name: "TockActorDO" });
    }
    if (input.seedAccessKey) {
      bindings.push({ type: "secret_text", name: "KIKO_ACCESS_KEY", text: input.accessKey });
    }
  }
  if (input.ownerEmail) bindings.push({ type: "plain_text", name: "EMAIL_OWNER", text: input.ownerEmail });
  if (input.r2) bindings.push({ type: "r2_bucket", name: "FILES", bucket_name: "kiko-files" });
  const metadata: Record<string, unknown> = {
    main_module: "index.mjs",
    compatibility_date: input.compatibilityDate,
    compatibility_flags: input.compatibilityFlags,
    bindings,
    observability: { enabled: true },
    // An upgrade keeps the user's secrets (vault key, access key, provider keys) and any binding added in the dashboard.
    ...(input.fresh
      ? { migrations: { new_tag: "v2", new_sqlite_classes: ["TockDO", "TockActorDO"] } }
      : {
          keep_bindings: ["secret_text", "send_email", "r2_bucket", "plain_text", "durable_object_namespace"],
          ...(migrateActorV2
            ? { migrations: { old_tag: "v1", new_tag: "v2", new_sqlite_classes: ["TockActorDO"] } }
            : {}),
        }),
  };
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
  form.append("index.mjs", new Blob([copyBytes(input.mainModule)], { type: "application/javascript+module" }), "index.mjs");
  for (const mod of input.modules) {
    form.append(mod.name, new Blob([copyBytes(mod.bytes)], { type: mod.contentType }), mod.name);
  }
  return form;
}

/** The user's Cloudflare account, through the API with their OAuth token. Every call has a timeout. */
export class CloudflareApi extends Context.Service<
  CloudflareApi,
  {
    readonly exchangeCode: (input: {
      readonly clientId: string;
      readonly redirectUri: string;
      readonly code: string;
      readonly codeVerifier: string;
    }) => Effect.Effect<CloudflareTokens, CloudflareError>;
    readonly refreshTokens: (input: { readonly clientId: string; readonly refreshToken: string }) => Effect.Effect<CloudflareTokens, CloudflareError>;
    readonly listAccounts: (token: string, workerName: string) => Effect.Effect<ReadonlyArray<CloudflareAccount>, CloudflareError>;
    readonly ensureSubdomain: (token: string, accountId: string) => Effect.Effect<string, CloudflareError>;
    /** A previously bound bucket must still be available before redeploying. */
    readonly confirmR2Bucket: (token: string, accountId: string) => Effect.Effect<true, CloudflareError>;
    /** Whether the account's `kiko-files` bucket exists now; `false` when R2 is off or Cloudflare does not answer. */
    readonly ensureR2Bucket: (token: string, accountId: string) => Effect.Effect<boolean>;
    /** Only an explicit script-not-found response permits a fresh deploy. */
    readonly workerExists: (token: string, accountId: string, workerName: string) => Effect.Effect<boolean, CloudflareError>;
    readonly uploadWorker: (token: string, input: WorkerUpload) => Effect.Effect<void, CloudflareError>;
    readonly enableWorkersDev: (token: string, accountId: string, workerName: string) => Effect.Effect<void, CloudflareError>;
  }
>()("@kiko/control-plane/Cloudflare/CloudflareApi") {}

export const layer = Layer.effect(
  CloudflareApi,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;

    const cf = Effect.fnUntraced(function* (
      token: string,
      path: string,
      options: { readonly method?: "GET" | "POST" | "PUT"; readonly json?: unknown; readonly form?: FormData; readonly timeout?: Duration.Duration } = {},
    ) {
      let request = HttpClientRequest.make(options.method ?? "GET")(`${CF_API}${path}`).pipe(HttpClientRequest.bearerToken(token));
      if (options.json !== undefined) request = HttpClientRequest.bodyJsonUnsafe(request, options.json);
      if (options.form) request = HttpClientRequest.bodyFormData(request, options.form);
      const answer = yield* http.execute(request).pipe(
        Effect.flatMap((response) => Effect.map(response.json, (json) => ({ status: response.status, json }))),
        Effect.timeout(options.timeout ?? PROBE_TIMEOUT),
        Effect.mapError((error) =>
          fail("transient", "Cloudflare took too long to respond. Please retry in a moment.", `${path}: ${String(error)}`),
        ),
      );
      const envelope = decodeEnvelope(answer.json);
      const body = envelope._tag === "Some" ? envelope.value : null;
      const first = body?.errors?.[0];
      const error = first?.message ? (first.code ? `[${first.code}] ${first.message}` : first.message) : `HTTP ${answer.status}`;
      return {
        status: answer.status,
        ok: answer.status >= 200 && answer.status < 300 && body?.success === true,
        result: body?.result,
        errorCode: first?.code,
        totalPages: body?.result_info?.total_pages ?? 1,
        error,
      } satisfies CfAnswer;
    });

    const tokenGrant = Effect.fnUntraced(function* (params: Record<string, string>) {
      const answer = yield* http
        .execute(HttpClientRequest.post(CF_OAUTH_TOKEN_URL).pipe(HttpClientRequest.bodyUrlParams(params)))
        .pipe(
          Effect.flatMap((response) => Effect.map(response.json, (json) => ({ status: response.status, json }))),
          Effect.timeout(PROBE_TIMEOUT),
          Effect.mapError((error) => fail("transient", "Cloudflare sign-in did not answer. Please retry.", String(error))),
        );
      const decoded = decodeTokenAnswer(answer.json);
      const body = decoded._tag === "Some" ? decoded.value : {};
      if (answer.status !== 200 || !body.access_token) {
        const raw = `${body.error ?? ""} ${body.error_description ?? ""} (HTTP ${answer.status})`.trim();
        if (answer.status === 401 || raw.includes("invalid_grant")) {
          return yield* fail("user", "Cloudflare authorization expired. Connect Cloudflare again.", raw);
        }
        return yield* fail(answer.status >= 500 || answer.status === 429 ? "transient" : "platform", "Cloudflare sign-in failed. Please retry.", raw);
      }
      const now = yield* Clock.currentTimeMillis;
      return {
        accessToken: body.access_token,
        refreshToken: body.refresh_token ?? null,
        expiresAt: now + (body.expires_in ?? 3600) * 1000,
      } satisfies CloudflareTokens;
    });

    const exchangeCode = Effect.fn("Cloudflare.exchangeCode")(function* (input: {
      readonly clientId: string;
      readonly redirectUri: string;
      readonly code: string;
      readonly codeVerifier: string;
    }) {
      return yield* tokenGrant({
        grant_type: "authorization_code",
        client_id: input.clientId,
        redirect_uri: input.redirectUri,
        code: input.code,
        code_verifier: input.codeVerifier,
      });
    });

    const refreshTokens = Effect.fn("Cloudflare.refreshTokens")(function* (input: { readonly clientId: string; readonly refreshToken: string }) {
      const tokens = yield* tokenGrant({ grant_type: "refresh_token", client_id: input.clientId, refresh_token: input.refreshToken });
      return { ...tokens, refreshToken: tokens.refreshToken ?? input.refreshToken };
    });

    const resultField = (result: unknown, key: string): unknown => (Predicate.isObject(result) ? result[key] : undefined);

    const workerExists = Effect.fn("Cloudflare.workerExists")(function* (token: string, accountId: string, workerName: string) {
      const probe = yield* cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}/script-settings`);
      if (probe.ok) return true;
      if (probe.status === 404 && probe.errorCode === 10007) return false;
      if (probe.status === 429 || probe.status >= 500) {
        return yield* fail("transient", "Cloudflare Worker settings are temporarily unavailable. Retry in a moment.", probe.error);
      }
      return yield* classifyCloudflareError(probe.error);
    });

    const listAccounts = Effect.fn("Cloudflare.listAccounts")(function* (token: string, workerName: string) {
      const accounts: Array<{ readonly id: string; readonly name: string }> = [];
      for (let page = 1; ; page += 1) {
        const answer = yield* cf(token, `/accounts?per_page=50&page=${page}`);
        if (!answer.ok || !Array.isArray(answer.result)) return yield* classifyCloudflareError(answer.error);
        for (const entry of answer.result) {
          const id = resultField(entry, "id");
          const name = resultField(entry, "name");
          if (typeof id === "string") accounts.push({ id, name: typeof name === "string" ? name : id });
        }
        if (page >= answer.totalPages) break;
      }
      return yield* Effect.forEach(
        accounts,
        (account) =>
          Effect.all(
            {
              subdomain: cf(token, `/accounts/${account.id}/workers/subdomain`).pipe(
                Effect.map((a) => (a.ok && typeof resultField(a.result, "subdomain") === "string" ? (resultField(a.result, "subdomain") as string) : null)),
                Effect.orElseSucceed(() => null),
              ),
              r2Enabled: cf(token, `/accounts/${account.id}/r2/buckets`).pipe(
                Effect.map((a) => a.ok),
                Effect.orElseSucceed(() => false),
              ),
              // A preview should not hide other accounts if one probe fails. Upload always checks again.
              existingWorker: workerExists(token, account.id, workerName).pipe(Effect.orElseSucceed(() => true)),
            },
            { concurrency: "unbounded" },
          ).pipe(Effect.map((probe): CloudflareAccount => ({ ...account, ...probe }))),
        { concurrency: 5 },
      );
    });

    const ensureSubdomain = Effect.fn("Cloudflare.ensureSubdomain")(function* (token: string, accountId: string) {
      const path = `/accounts/${accountId}/workers/subdomain`;
      const current = yield* cf(token, path);
      const existing = resultField(current.result, "subdomain");
      if (current.ok && typeof existing === "string" && existing) return existing;
      if (!current.ok && current.status !== 404) return yield* classifyCloudflareError(current.error);
      const wanted = `yuki-${accountId.slice(0, 8)}`.toLowerCase();
      const created = yield* cf(token, path, { method: "PUT", json: { subdomain: wanted } });
      const made = resultField(created.result, "subdomain");
      if (created.ok && typeof made === "string" && made) return made;
      // Another tab registered it first: adopt whatever is there now.
      const raced = yield* cf(token, path);
      const adopted = resultField(raced.result, "subdomain");
      if (raced.ok && typeof adopted === "string" && adopted) return adopted;
      return yield* classifyCloudflareError(created.error);
    });

    const confirmR2Bucket = Effect.fn("Cloudflare.confirmR2Bucket")(function* (token: string, accountId: string) {
      const bucket = yield* cf(token, `/accounts/${accountId}/r2/buckets/kiko-files`);
      if (bucket.ok && resultField(bucket.result, "name") === "kiko-files") return true as const;
      const temporary = bucket.status === 429 || bucket.status >= 500;
      return yield* fail(temporary ? "transient" : "user", "Could not confirm the existing kiko-files bucket. Check R2 access and retry.", bucket.error);
    });

    const ensureR2Bucket = Effect.fn("Cloudflare.ensureR2Bucket")(function* (token: string, accountId: string) {
      const list = yield* Effect.option(cf(token, `/accounts/${accountId}/r2/buckets`));
      if (Option.isNone(list) || !list.value.ok) return false;
      const buckets = resultField(list.value.result, "buckets");
      if (Array.isArray(buckets) && buckets.some((bucket) => resultField(bucket, "name") === "kiko-files")) return true;
      const created = yield* Effect.option(
        cf(token, `/accounts/${accountId}/r2/buckets`, { method: "POST", json: { name: "kiko-files" } }),
      );
      return Option.isSome(created) && (created.value.ok || created.value.status === 409);
    });

    const needsActorV2Migration = Effect.fn("Cloudflare.needsActorV2Migration")(function* (
      token: string,
      accountId: string,
      workerName: string,
    ) {
      const settings = yield* Effect.option(
        cf(token, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}/settings`),
      );
      if (Option.isNone(settings) || !settings.value.ok) return false;
      const bindings = resultField(settings.value.result, "bindings");
      if (!Array.isArray(bindings)) return false;
      const hasTockDo = bindings.some(
        (b) => resultField(b, "type") === "durable_object_namespace" && resultField(b, "class_name") === "TockDO",
      );
      const hasActorDo = bindings.some(
        (b) => resultField(b, "type") === "durable_object_namespace" && resultField(b, "class_name") === "TockActorDO",
      );
      return hasTockDo && !hasActorDo;
    });

    const uploadWorker = Effect.fn("Cloudflare.uploadWorker")(function* (token: string, input: WorkerUpload) {
      const migrateActorV2 = input.fresh
        ? false
        : yield* needsActorV2Migration(token, input.accountId, input.workerName);
      const answer = yield* cf(token, `/accounts/${input.accountId}/workers/scripts/${encodeURIComponent(input.workerName)}`, {
        method: "PUT",
        form: uploadForm(input, migrateActorV2),
        timeout: UPLOAD_TIMEOUT,
      });
      if (!answer.ok) return yield* classifyCloudflareError(answer.error);
    });

    const enableWorkersDev = Effect.fn("Cloudflare.enableWorkersDev")(function* (token: string, accountId: string, workerName: string) {
      const path = `/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}/subdomain`;
      const current = yield* cf(token, path);
      if (current.ok && resultField(current.result, "enabled") === true) return;
      const enabled = yield* cf(token, path, { method: "POST", json: { enabled: true } });
      if (!enabled.ok) return yield* classifyCloudflareError(enabled.error);
    });

    return CloudflareApi.of({
      exchangeCode,
      refreshTokens,
      listAccounts,
      ensureSubdomain,
      confirmR2Bucket,
      ensureR2Bucket,
      workerExists,
      uploadWorker,
      enableWorkersDev,
    });
  }),
);
