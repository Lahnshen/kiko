import {
  CONTROL_API,
  CURRENT_RELEASE,
  INSTALL_PS1_PATH,
  INSTALL_SCRIPT_PATH,
  maxUploadBytes,
  isRelayOrigin,
  isTimeZone,
  RumBatch,
  SelfHostedConnectBody,
  SelfHostedPairBody,
  SelfHostedPairingRequest,
  type ControlPlaneHealth,
} from "@kiko/protocol";
import { readCapped } from "@kiko/protocol/capped-body";
import { normalizeSlateSlug, SlateVisibility } from "@kiko/protocol/slate";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Backends from "./Backends.js";
import * as ClerkVerifier from "./ClerkVerifier.js";
import * as Cloudflare from "./Cloudflare.js";
import * as ComposioCatalog from "./ComposioCatalog.js";
import * as Gateway from "./Gateway.js";
import * as GatewaySession from "./GatewaySession.js";
import type { JobAnswer } from "./ConnectJob.js";
import { backendOriginFor, backendWorkerName, type ControlPlaneEnv } from "./env.js";
import * as Reachability from "./Reachability.js";
import * as SelfHosted from "./SelfHosted.js";
import * as SelfHostedLink from "./SelfHostedLink.js";
import { fetchBackend } from "./ServerRelay.js";
import { controlRuntime } from "./runtime.js";
import * as ServerBundle from "./ServerBundle.js";
import * as SlateRouter from "./SlateRouter.js";

export { ConnectJob } from "./ConnectJob.js";
export { ServerRelay } from "./ServerRelay.js";

const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_RUM_BODY_BYTES = 16 * 1024;
const HEALTH_CACHE_TTL_MS = 30_000;
const ALLOWED_ORIGINS = "https://app.kiko.works";

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

const JSON_HEADERS: Readonly<Record<string, string>> = { "cache-control": "no-store", ...SECURITY_HEADERS };
const JSON_RESPONSE_INIT = { headers: JSON_HEADERS };

const json = (data: unknown, status = 200): Response =>
  Response.json(data, status === 200 ? JSON_RESPONSE_INIT : { status, headers: JSON_HEADERS });

const stringifyJson = (value: unknown): string => JSON.stringify(value);

const withCookies = (response: Response, cookies: readonly string[]): Response => {
  for (const cookie of cookies) response.headers.append("set-cookie", cookie);
  return response;
};

let earlyHintsLinkCache: { readonly assets: Fetcher; readonly link: string | null } | null = null;

const loadEarlyHintsLink = async (assets: Fetcher, origin: string): Promise<string | null> => {
  if (earlyHintsLinkCache?.assets === assets) return earlyHintsLinkCache.link;
  let link: string | null = null;
  try {
    const res = await assets.fetch(new Request(new URL("/early-hints.json", origin)));
    if (res.ok) {
      const parsed = (await res.json()) as { readonly link?: unknown };
      if (typeof parsed.link === "string" && parsed.link.length > 0) link = parsed.link;
    }
  } catch {
    // Missing early-hints.json in dev/test builds is harmless.
  }
  earlyHintsLinkCache = { assets, link };
  return link;
};

class BadRequest extends Schema.TaggedError<BadRequest, { readonly brand: unique symbol }>()("BadRequest", {
  error: Schema.String,
  status: Schema.Literals([400, 404, 409, 413]),
  detail: Schema.optional(Schema.String),
}) {}

const ConnectBody = Schema.Struct({
  code: Schema.NonEmptyString,
  codeVerifier: Schema.NonEmptyString,
  redirectUri: Schema.optionalKey(Schema.String),
  timezone: Schema.optionalKey(Schema.String),
});
const AccountBody = Schema.Struct({ accountId: Schema.NonEmptyString });
const RegisterSlateAppBody = Schema.Struct({
  slug: Schema.NonEmptyString,
  visibility: SlateVisibility,
});
const SlateTicketBody = Schema.Struct({
  slug: Schema.NonEmptyString,
  visibility: Schema.optionalKey(SlateVisibility),
});
const ProbeTokenBody = Schema.Struct({ cfApiToken: Schema.NonEmptyString });
const DeployBody = Schema.Struct({
  cfAccessToken: Schema.optionalKey(Schema.String),
  cfRefreshToken: Schema.optionalKey(Schema.String),
  accountId: Schema.optionalKey(Schema.String),
  workerName: Schema.optionalKey(Schema.String),
  timezone: Schema.optionalKey(Schema.String),
  preferR2: Schema.optionalKey(Schema.Boolean),
});

// Decoders are built once per isolate instead of rebuilding the JSON schema pipeline on every request.
const decodeConnectBody = Schema.decodeEffect(Schema.fromJsonString(ConnectBody));
const decodeAccountBody = Schema.decodeEffect(Schema.fromJsonString(AccountBody));
const decodeRegisterSlateAppBody = Schema.decodeEffect(Schema.fromJsonString(RegisterSlateAppBody));
const decodeSlateTicketBody = Schema.decodeEffect(Schema.fromJsonString(SlateTicketBody));
const decodeProbeTokenBody = Schema.decodeEffect(Schema.fromJsonString(ProbeTokenBody));
const decodeDeployBody = Schema.decodeEffect(Schema.fromJsonString(DeployBody));
const decodeRumBatch = Schema.decodeEffect(Schema.fromJsonString(RumBatch));
const decodeSelfHostedBody = Schema.decodeEffect(Schema.fromJsonString(SelfHostedConnectBody));
const decodePairingRequest = Schema.decodeEffect(Schema.fromJsonString(SelfHostedPairingRequest));
const decodePairBody = Schema.decodeEffect(Schema.fromJsonString(SelfHostedPairBody));

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

const ownerTimezone = (requested: string | undefined) => {
  const zone = requested?.trim();
  if (!zone) return Effect.succeed("UTC");
  return isTimeZone(zone)
    ? Effect.succeed(zone)
    : Effect.fail(
        new BadRequest({
          error: "invalid_timezone",
          status: 400,
          detail: `"${zone}" is not a timezone Kiko knows. Pick one like Europe/London or America/New_York.`,
        }),
      );
};

/** Reads a JSON body of at most 64 KiB and decodes it; a missing, oversized or malformed body is a 4xx, never a throw. */
const readBody = Effect.fn("ControlPlane.readBody")(function* <A, E>(
  request: Request,
  decode: (text: string) => Effect.Effect<A, E>,
  maxBytes = MAX_JSON_BODY_BYTES,
) {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (declared > maxBytes) return yield* new BadRequest({ error: "request_body_too_large", status: 413 });
  const bytes = yield* readCapped(request.body, maxBytes).pipe(
    Effect.mapError(() => new BadRequest({ error: "invalid_body", status: 400 })),
  );
  if (bytes === null) return yield* new BadRequest({ error: "request_body_too_large", status: 413 });
  return yield* decode(UTF8_DECODER.decode(bytes)).pipe(
    Effect.mapError(() => new BadRequest({ error: "invalid_body", status: 400 })),
  );
});

const randomHex = (bytes = 32) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");

const sha256Hex = (text: string) =>
  Effect.promise(async () =>
    Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", UTF8_ENCODER.encode(text))), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join(""),
  );

const BuildMeta = Schema.Struct({ buildId: Schema.String });
const decodeBuildMeta = Schema.decodeOption(Schema.fromJsonString(BuildMeta));
const BUILD_META_TTL_MS = 30_000;
const buildMetaCache = new WeakMap<Fetcher, { readonly buildId: string | null; readonly expiresAt: number }>();

/** The id of the web build these assets were deployed with; null when the build left no build-meta.json. */
const webBuildId = Effect.fnUntraced(function* (assets: Fetcher) {
  const now = yield* Clock.currentTimeMillis;
  const cached = buildMetaCache.get(assets);
  if (cached && cached.expiresAt > now) return cached.buildId;
  const text = yield* Effect.promise(() => assets.fetch("https://assets.local/build-meta.json").then((res) => (res.ok ? res.text() : "")));
  const buildId = Option.getOrNull(Option.map(decodeBuildMeta(text), (meta) => meta.buildId));
  buildMetaCache.set(assets, { buildId, expiresAt: now + BUILD_META_TTL_MS });
  return buildId;
});

interface CachedHealth {
  readonly version: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly payload: string;
  readonly expiresAt: number;
}
const healthCache = new WeakMap<Fetcher, CachedHealth>();

const healthPayload = Effect.fnUntraced(function* (env: ControlPlaneEnv) {
  const now = yield* Clock.currentTimeMillis;
  const cached = healthCache.get(env.ASSETS);
  if (
    cached &&
    cached.expiresAt > now &&
    cached.version === env.KIKO_SERVER_VERSION &&
    cached.clientId === env.CF_OAUTH_CLIENT_ID &&
    cached.redirectUri === env.CF_OAUTH_REDIRECT_URI
  ) {
    return cached.payload;
  }
  const health: ControlPlaneHealth = {
    webBuildId: yield* webBuildId(env.ASSETS),
    latestServerVersion: env.KIKO_SERVER_VERSION,
    cfOAuthClientId: env.CF_OAUTH_CLIENT_ID,
    cfOAuthRedirectUri: env.CF_OAUTH_REDIRECT_URI,
  };
  const payload = stringifyJson({ ok: true, service: "kiko-control-plane", releaseVersion: CURRENT_RELEASE.version, ...health });
  healthCache.set(env.ASSETS, {
    version: env.KIKO_SERVER_VERSION,
    clientId: env.CF_OAUTH_CLIENT_ID,
    redirectUri: env.CF_OAUTH_REDIRECT_URI,
    payload,
    expiresAt: now + HEALTH_CACHE_TTL_MS,
  });
  return payload;
});

const JOB_ROUTE = /^\/api\/control\/jobs\/([0-9a-f]{32})(\/account|\/retry)?$/;
const SLATE_APP_ROUTE = /^\/api\/control\/slate\/apps\/([^/]+)$/;
const DEFAULT_SLATE_APPS_DOMAIN = "kiko.works";

const slateAppsDomain = (env: Pick<ControlPlaneEnv, "SLATE_APPS_DOMAIN">): string =>
  env.SLATE_APPS_DOMAIN?.trim().replace(/^\.+/, "").replace(/\.+$/, "") || DEFAULT_SLATE_APPS_DOMAIN;

const slateSubdomainPrefix = (env: Pick<ControlPlaneEnv, "SLATE_APPS_DOMAIN" | "SLATE_SUBDOMAIN_PREFIX">): string =>
  (env.SLATE_SUBDOMAIN_PREFIX ?? SlateRouter.defaultSubdomainPrefix(slateAppsDomain(env))).trim().toLowerCase();

const decodePathSegment = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

/**
 * Upgrades (or, with a pasted API token, first-deploys) the user's backend in one request. New OAuth connects go
 * through the resumable connect job instead.
 */
const deploy = Effect.fn("Deploy.upgrade")(function* (request: Request, env: ControlPlaneEnv, user: ClerkVerifier.ClerkUser) {
  const body = yield* readBody(request, decodeDeployBody);
  const timezone = yield* ownerTimezone(body.timezone);
  const backends = yield* Backends.Backends;
  const cloudflare = yield* Cloudflare.CloudflareApi;
  const startedAt = yield* Clock.currentTimeMillis;
  const existing = yield* backends.get(env.AUTH_DB, env.CONTROL_PLANE_MASTER_KEY, user.userId);
  const accountId = body.accountId || existing?.cfAccountId;
  if (!accountId) return json({ ok: false, error: "missing_cf_account" }, 400);
  const sameAccount = existing?.cfAccountId === accountId;
  let refreshToken = body.cfRefreshToken ?? (sameAccount ? existing?.cfRefreshToken ?? null : null);
  let token = body.cfAccessToken;
  if (!token) {
    if (!refreshToken) return json({ ok: false, error: "cf_reconnect_required" }, 401);
    const refreshed = yield* cloudflare.refreshTokens({ clientId: env.CF_OAUTH_CLIENT_ID, refreshToken }).pipe(Effect.result);
    if (refreshed._tag === "Failure") {
      return refreshed.failure.fault === "user"
        ? json({ ok: false, error: "cf_reconnect_required" }, 401)
        : json({ ok: false, fault: refreshed.failure.fault, error: refreshed.failure.message }, 503);
    }
    token = refreshed.success.accessToken;
    // Refresh tokens rotate on use: store the new one before deploying, so a failed deploy cannot strand the grant.
    if (existing && refreshed.success.refreshToken !== refreshToken) {
      yield* backends.put(env.AUTH_DB, env.CONTROL_PLANE_MASTER_KEY, { ...existing, cfRefreshToken: refreshed.success.refreshToken });
      Gateway.invalidateSessionCache(user.userId);
    }
    refreshToken = refreshed.success.refreshToken;
  }
  const accessToken = token;
  const workerName = body.workerName || (sameAccount ? existing?.workerName : null) || backendWorkerName(env);
  const bundles = yield* ServerBundle.ServerBundle;
  const reachability = yield* Reachability.Reachability;
  const outcome = yield* Effect.gen(function* () {
    const sameWorker = sameAccount && existing?.workerName === workerName;
    const [subdomain, r2, exists, bundle] = yield* Effect.all(
      [
        cloudflare.ensureSubdomain(accessToken, accountId),
        sameWorker && existing.r2Enabled
          ? cloudflare.confirmR2Bucket(accessToken, accountId)
          : body.preferR2 === false ? Effect.succeed(false) : cloudflare.ensureR2Bucket(accessToken, accountId),
        cloudflare.workerExists(accessToken, accountId, workerName),
        bundles.load(env.ASSETS).pipe(
          Effect.mapError((e) => new Cloudflare.CloudflareError({ fault: "platform", message: "Yuki’s backend package is missing from this deploy.", detail: e.message })),
        ),
      ],
      { concurrency: "unbounded" },
    );
    const accessKey = sameWorker ? existing.accessKey : randomHex();
    yield* cloudflare.uploadWorker(accessToken, {
      accountId,
      workerName,
      fresh: !exists,
      seedAccessKey: !sameWorker,
      accessKey,
      vaultMasterKey: randomHex(),
      ownerEmail: user.email,
      serverVersion: env.KIKO_SERVER_VERSION,
      allowedOrigins: ALLOWED_ORIGINS,
      timezone,
      r2,
      mainModule: bundle.mainModule,
      modules: bundle.modules,
      compatibilityDate: bundle.compatibilityDate,
      compatibilityFlags: bundle.compatibilityFlags,
    });
    yield* cloudflare.enableWorkersDev(accessToken, accountId, workerName);
    const backendOrigin = backendOriginFor(workerName, subdomain);
    const record: Backends.BackendRecord = {
      clerkUserId: user.userId,
      backendOrigin,
      accessKey,
      cfAccountId: accountId,
      cfSubdomain: subdomain,
      workerName,
      cfRefreshToken: refreshToken,
      r2Enabled: r2,
      maxFileBytes: maxUploadBytes(r2),
      deployedVersion: env.KIKO_SERVER_VERSION,
      updatedAt: yield* Clock.currentTimeMillis,
    };
    yield* backends.put(env.AUTH_DB, env.CONTROL_PLANE_MASTER_KEY, record).pipe(
      Effect.mapError((e) => new Cloudflare.CloudflareError({ fault: "platform", message: "Could not save your backend. Retry.", detail: e.message })),
    );
    Gateway.invalidateSessionCache(user.userId);
    return { record, healthy: (yield* reachability.check(backendOrigin)) === "ready" };
  }).pipe(Effect.result);
  const action = body.cfAccessToken ? "deploy" : "upgrade";
  const durationMs = (yield* Clock.currentTimeMillis) - startedAt;
  if (outcome._tag === "Failure") {
    yield* backends.recordEvent(env.AUTH_DB, { clerkUserId: user.userId, action, ok: false, fault: outcome.failure.fault, detail: outcome.failure.detail, durationMs });
    return json({ ok: false, fault: outcome.failure.fault, error: outcome.failure.message }, outcome.failure.fault === "user" ? 400 : 503);
  }
  const { record, healthy } = outcome.success;
  yield* backends.recordEvent(env.AUTH_DB, {
    clerkUserId: user.userId,
    action,
    ok: true,
    detail: `${record.backendOrigin} v${record.deployedVersion} r2=${record.r2Enabled} healthy=${healthy}`,
    durationMs,
  });
  return json({ ok: true, backend: { ...Backends.toConnected(record, env.KIKO_SERVER_VERSION), healthy } });
});

/**
 * Connects a Kiko server the user runs themselves (a VPS, a home server behind a tunnel): probed from here the way the
 * gateway will reach it, then stored and sealed into the gateway session exactly like a Cloudflare deploy.
 */
const connectSelfHosted = Effect.fn("SelfHosted.connect")(function* (
  request: Request,
  env: ControlPlaneEnv,
  user: ClerkVerifier.ClerkUser,
) {
  const body = yield* readBody(request, decodeSelfHostedBody);
  const masterKey = env.CONTROL_PLANE_MASTER_KEY;
  if (!masterKey) return json({ ok: false, error: "not_configured" }, 503);
  const accessKey = body.accessKey.trim();
  const backends = yield* Backends.Backends;
  const startedAt = yield* Clock.currentTimeMillis;
  const probed = yield* (yield* SelfHosted.SelfHosted).probe(body.origin, accessKey).pipe(Effect.result);
  const durationMs = (yield* Clock.currentTimeMillis) - startedAt;
  if (probed._tag === "Failure") {
    const { code, message } = probed.failure;
    yield* backends.recordEvent(env.AUTH_DB, { clerkUserId: user.userId, action: "connect", ok: false, fault: "user", detail: `self_hosted ${code}`, durationMs });
    return json({ ok: false, fault: "user", code, error: message }, 400);
  }
  const { origin, health } = probed.success;
  const previous = yield* backends.get(env.AUTH_DB, masterKey, user.userId, { includeRefreshToken: false });
  const record: Backends.BackendRecord = {
    clerkUserId: user.userId,
    backendOrigin: origin,
    accessKey,
    cfAccountId: null,
    cfSubdomain: null,
    workerName: null,
    cfRefreshToken: null,
    r2Enabled: health.capabilities.r2,
    maxFileBytes: health.capabilities.maxFileBytes,
    deployedVersion: health.version,
    updatedAt: yield* Clock.currentTimeMillis,
  };
  yield* backends.put(env.AUTH_DB, masterKey, record);
  Gateway.invalidateSessionCache(user.userId);
  yield* SelfHostedLink.unlinkRelay(env, previous?.backendOrigin);
  yield* backends.recordEvent(env.AUTH_DB, {
    clerkUserId: user.userId,
    action: "connect",
    ok: true,
    detail: `self_hosted ${origin} v${health.version} r2=${health.capabilities.r2}`,
    durationMs,
  });
  return withCookies(
    json({ ok: true, backend: Backends.toConnected(record, env.KIKO_SERVER_VERSION) }),
    yield* GatewaySession.issuePair(record, masterKey),
  );
});

const SLATE_OPEN_ROUTE = /^\/api\/control\/slate\/open\/([^/]+)\/?$/;

const safeRelativeNext = (raw: string | null): string => {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  return raw;
};

/** Direct browser entry for `a-<slug>.kiko.works`: uses the owner's gateway cookie to sync D1 + mint a ticket and redirect full-screen. */
const openSlateSubdomain = Effect.fn("ControlPlane.openSlateSubdomain")(function* (
  request: Request,
  env: ControlPlaneEnv,
  rawSlug: string,
  nextRaw: string | null,
) {
  const decoded = decodePathSegment(rawSlug);
  const slug = decoded ? normalizeSlateSlug(decoded) : null;
  if (!slug) return json({ ok: false, error: "invalid_slug" }, 400);
  const masterKey = env.CONTROL_PLANE_MASTER_KEY?.trim();
  if (!masterKey) return json({ ok: false, error: "not_configured" }, 503);
  const session = yield* GatewaySession.read(request.headers, masterKey);
  if (Option.isNone(session)) {
    return new Response("Sign in at https://app.kiko.works to view this app.", {
      status: 401,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS },
    });
  }
  const owner = session.value;
  const existing = yield* SlateRouter.getRegisteredApp(env.AUTH_DB, slug);
  let visibility: SlateVisibility = existing?.visibility ?? "private";
  const relayLinked = isRelayOrigin(owner.origin);
  if (!existing || existing.clerkUserId !== owner.sub) {
    // A linked server only accepts the tunnel, health and its own Slate pages, so app metadata cannot be read from
    // it: an app nobody registered yet is registered as private for its owner, but one registered to someone else is
    // never taken over without the backend proving it owns it. Otherwise check the backend and sync D1.
    if (relayLinked && existing) {
      return new Response("App not found.", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS },
      });
    }
    if (!relayLinked) {
      const lookup = yield* Effect.tryPromise({
        try: () =>
          fetchBackend(env, owner.origin, `/api/slate/apps/${encodeURIComponent(slug)}`, {
            headers: { authorization: `Bearer ${owner.key}` },
          }),
        catch: () => null,
      }).pipe(Effect.result);
      if (lookup._tag !== "Success" || !lookup.success.ok) {
        return new Response("App not found.", {
          status: 404,
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS },
        });
      }
      const payload = yield* Effect.tryPromise({
        try: () => lookup.success.json() as Promise<{ app?: { visibility?: unknown } }>,
        catch: () => null,
      }).pipe(Effect.result);
      const vis = payload._tag === "Success" ? payload.success?.app?.visibility : undefined;
      visibility = vis === "public" ? "public" : "private";
    }
    const synced = yield* SlateRouter.registerApp(env.AUTH_DB, {
      slug,
      clerkUserId: owner.sub,
      ownerKey: owner.key,
      backendOrigin: owner.origin,
      visibility,
    });
    if (!synced) {
      return new Response("App unavailable.", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...SECURITY_HEADERS },
      });
    }
  }
  const domain = slateAppsDomain(env);
  const prefix = slateSubdomainPrefix(env);
  const nextPath = safeRelativeNext(nextRaw);
  const target = new URL(`https://${prefix}${slug}.${domain}${nextPath}`);
  if (visibility === "private") {
    const ticket = yield* SlateRouter.mintSubdomainTicket(masterKey, { clerkUserId: owner.sub, slug });
    target.searchParams.set(SlateRouter.SLATE_TICKET_PARAM, ticket);
  }
  return new Response(null, {
    status: 302,
    headers: { location: target.href, "cache-control": "no-store" },
  });
});

const route = Effect.fn("ControlPlane.fetch")(function* (
  request: Request,
  env: ControlPlaneEnv,
  waitUntil?: (promise: Promise<unknown>) => void,
) {
  const url = new URL(request.url);

  // Slate app subdomains are isolated apps: they must never fall through to app.kiko.works UI, control-plane APIs, or the gateway.
  const appsDomain = slateAppsDomain(env);
  const subPrefix = slateSubdomainPrefix(env);
  const slateSlug = SlateRouter.extractSlateSubdomain(url.hostname, appsDomain, subPrefix);
  if (slateSlug !== null) {
    return yield* SlateRouter.routeSubdomainRequest(request, env, slateSlug);
  }

  // Pass through unrelated subdomains on the shared zone (e.g. clerk.kiko.works, artifacts.kiko.works, www.kiko.works)
  // untouched so the *.kiko.works/* wildcard route never intercepts non-app services.
  const normalizedHost = url.hostname.toLowerCase();
  if (
    appsDomain === "kiko.works" &&
    normalizedHost.endsWith(".kiko.works") &&
    normalizedHost !== "app.kiko.works"
  ) {
    // @effect-diagnostics-next-line globalFetchInEffect:off
    return yield* Effect.promise(() => fetch(request));
  }

  if (request.method === "GET") {
    const openMatch = SLATE_OPEN_ROUTE.exec(url.pathname);
    if (openMatch) {
      return yield* openSlateSubdomain(request, env, openMatch[1]!, url.searchParams.get("next"));
    }
  }

  if (Gateway.isGatewayPath(url.pathname)) return yield* Gateway.forward(request, env, url);
  // Packaged backend bundles are read through the ASSETS binding by the deploy code and never served publicly.
  if (url.pathname.startsWith("/_bundles/")) {
    return json({ ok: false, error: "not_found" }, 404);
  }
  if (url.pathname === INSTALL_SCRIPT_PATH && (request.method === "GET" || request.method === "HEAD")) {
    return yield* SelfHostedLink.installScript(env, url.origin);
  }
  if (url.pathname === INSTALL_PS1_PATH && (request.method === "GET" || request.method === "HEAD")) {
    return yield* SelfHostedLink.installPs1(env, url.origin);
  }
  if (!url.pathname.startsWith("/api/control/")) {
    const asset = yield* Effect.promise(() => env.ASSETS.fetch(request));
    const response = new Response(asset.body, asset);
    if (!response.headers.has("cache-control")) {
      response.headers.set("cache-control", "no-cache");
    }
    response.headers.set("x-content-type-options", "nosniff");
    response.headers.set("referrer-policy", "strict-origin-when-cross-origin");
    response.headers.set("permissions-policy", "camera=(), geolocation=()");
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.toLowerCase().includes("text/html") && !response.headers.has("link")) {
      const link = yield* Effect.promise(() => loadEarlyHintsLink(env.ASSETS, url.origin));
      if (link) response.headers.set("link", link);
    }
    return response;
  }

  if (url.pathname === "/api/control/health" && request.method === "GET") {
    return new Response(yield* healthPayload(env), {
      headers: { "content-type": "application/json", "cache-control": "public, max-age=30", ...SECURITY_HEADERS },
    });
  }

  // Whether this deploy can deploy: the packed backend reads and unpacks (once per isolate). The production walk asks.
  if (url.pathname === "/api/control/backend-package" && request.method === "GET") {
    const loaded = yield* (yield* ServerBundle.ServerBundle).load(env.ASSETS).pipe(Effect.result);
    return loaded._tag === "Failure"
      ? json({ ok: false, error: loaded.failure.message }, 503)
      : json({
          ok: true,
          version: env.KIKO_SERVER_VERSION,
          modules: loaded.success.modules.length + 1,
          bytes: loaded.success.modules.reduce((sum, module) => sum + module.bytes.length, loaded.success.mainModule.length),
        });
  }

  // Read-only, edge-cached Composio toolkits & tools directory for user Workers with an authenticated Composio hub.
  if (
    (url.pathname === "/api/control/composio/toolkits" || url.pathname === "/api/control/composio/tools") &&
    request.method === "GET"
  ) {
    return yield* (yield* ComposioCatalog.ComposioCatalog).handle(url, env, waitUntil);
  }

  // Real-user monitoring is anonymous and unauthenticated (it is sent with sendBeacon during unload), so it carries
  // no user id: one data point per event, indexed by build.
  if (url.pathname === "/api/control/rum" && request.method === "POST") {
    const batch = yield* readBody(request, decodeRumBatch, MAX_RUM_BODY_BYTES);
    const country = (request as Request & { cf?: { country?: string } }).cf?.country ?? "XX";
    for (const event of batch.events) {
      env.RUM?.writeDataPoint(
        event.kind === "mark"
          ? { indexes: [batch.buildId], blobs: ["mark", event.name, country], doubles: [event.ms, 1] }
          : { indexes: [batch.buildId], blobs: ["connection_failure", event.reason, country], doubles: [0, event.count] },
      );
    }
    return new Response(null, { status: 204, headers: SECURITY_HEADERS });
  }

  // Signing out ends the gateway session even when Clerk's own session is already gone.
  if (url.pathname === "/api/control/signout" && request.method === "POST") {
    Gateway.invalidateRequestSession(request.headers);
    return withCookies(json({ ok: true }), GatewaySession.clearedPair);
  }

  // The setup command on the user's machine and the server it installed: authenticated by the one-time code, and by the
  // server's access key, never by a Clerk session.
  if (url.pathname === CONTROL_API.selfHostedPair() && request.method === "POST") {
    const body = yield* readBody(request, decodePairBody);
    const outcome = yield* SelfHostedLink.pair(env, body);
    return outcome.ok
      ? json(outcome)
      : json(
          outcome.message === undefined
            ? { ok: false, error: outcome.error }
            : { ok: false, error: outcome.error, message: outcome.message },
          outcome.status,
        );
  }
  if (url.pathname === CONTROL_API.relay() && request.method === "GET") {
    return yield* SelfHostedLink.acceptAgent(request, env);
  }

  const verifier = yield* ClerkVerifier.ClerkVerifier;
  const authed = yield* verifier.verify(request, env.CLERK_JWKS_URL, env.CLERK_ISSUER).pipe(Effect.result);
  if (authed._tag === "Failure") return json({ ok: false, error: authed.failure.reason }, authed.failure.status);
  const user = authed.success;
  const backends = yield* Backends.Backends;

  if (url.pathname === "/api/control/slate/apps" && request.method === "POST") {
    const body = yield* readBody(request, decodeRegisterSlateAppBody);
    const record = yield* backends.get(env.AUTH_DB, env.CONTROL_PLANE_MASTER_KEY, user.userId);
    if (!record) return json({ ok: false, error: "no_backend" }, 404);
    const registered = yield* SlateRouter.registerApp(env.AUTH_DB, {
      slug: body.slug,
      clerkUserId: user.userId,
      ownerKey: record.accessKey,
      backendOrigin: record.backendOrigin,
      visibility: body.visibility,
    });
    if (!registered) return json({ ok: false, error: "invalid_slate_app" }, 400);
    return json({ ok: true, ...registered }, 201);
  }

  const slateAppRoute = SLATE_APP_ROUTE.exec(url.pathname);
  if (slateAppRoute && request.method === "DELETE") {
    const slug = decodePathSegment(slateAppRoute[1]!);
    if (slug === null) return json({ ok: false, error: "not_found" }, 404);
    const deleted = yield* SlateRouter.unregisterApp(env.AUTH_DB, user.userId, slug);
    return json({ ok: true, deleted });
  }

  if (url.pathname === "/api/control/slate/ticket" && request.method === "POST") {
    const body = yield* readBody(request, decodeSlateTicketBody);
    const slug = normalizeSlateSlug(body.slug);
    if (!slug) return json({ ok: false, error: "invalid_slug" }, 400);
    const masterKey = env.CONTROL_PLANE_MASTER_KEY?.trim();
    if (!masterKey) return json({ ok: false, error: "not_configured" }, 503);
    const record = yield* backends.get(env.AUTH_DB, env.CONTROL_PLANE_MASTER_KEY, user.userId);
    if (!record) return json({ ok: false, error: "no_backend" }, 404);
    const existing = yield* SlateRouter.getRegisteredApp(env.AUTH_DB, slug);
    const needsSync =
      existing === null ||
      existing.clerkUserId !== user.userId ||
      existing.backendOrigin !== record.backendOrigin ||
      existing.ownerKey !== record.accessKey ||
      (body.visibility !== undefined && body.visibility !== existing.visibility);
    if (needsSync) {
      const synced = yield* SlateRouter.registerApp(env.AUTH_DB, {
        slug,
        clerkUserId: user.userId,
        ownerKey: record.accessKey,
        backendOrigin: record.backendOrigin,
        visibility: body.visibility ?? existing?.visibility ?? "private",
      });
      if (!synced) return json({ ok: false, error: "invalid_slate_app" }, 400);
    }
    const ticket = yield* SlateRouter.mintSubdomainTicket(masterKey, {
      clerkUserId: user.userId,
      slug,
    });
    const domain = slateAppsDomain(env);
    const prefix = slateSubdomainPrefix(env);
    const urlValue = `https://${prefix}${slug}.${domain}/?${SlateRouter.SLATE_TICKET_PARAM}=${encodeURIComponent(ticket)}`;
    return json({ ok: true, ticket, url: urlValue });
  }

  if (url.pathname === "/api/control/backend" && request.method === "GET") {
    const record = yield* backends.get(env.AUTH_DB, env.CONTROL_PLANE_MASTER_KEY, user.userId, {
      includeRefreshToken: false,
      fresh: url.searchParams.get("fresh") === "1",
    });
    if (!record || !env.CONTROL_PLANE_MASTER_KEY) {
      return withCookies(json({ ok: true, connected: false, latestVersion: env.KIKO_SERVER_VERSION }), GatewaySession.clearedPair);
    }
    return withCookies(
      json({ ok: true, connected: true, backend: Backends.toConnected(record, env.KIKO_SERVER_VERSION) }),
      yield* GatewaySession.issuePair(record, env.CONTROL_PLANE_MASTER_KEY),
    );
  }
  if (url.pathname === "/api/control/backend" && request.method === "DELETE") {
    const removedOrigin = yield* backends.remove(env.AUTH_DB, user.userId);
    Gateway.invalidateSessionCache(user.userId);
    yield* SelfHostedLink.unlinkRelay(env, removedOrigin);
    return withCookies(json({ ok: true }), GatewaySession.clearedPair);
  }

  if (url.pathname === CONTROL_API.selfHosted() && request.method === "POST") {
    return yield* connectSelfHosted(request, env, user);
  }

  if (url.pathname === CONTROL_API.selfHostedPairing() && request.method === "POST") {
    if (!env.CONTROL_PLANE_MASTER_KEY) return json({ ok: false, error: "not_configured" }, 503);
    const body = yield* readBody(request, decodePairingRequest);
    const outcome = yield* SelfHostedLink.createPairing(env, user.userId, body);
    if (!outcome.ok) {
      return json(
        outcome.message === undefined
          ? { ok: false, error: outcome.error }
          : { ok: false, error: outcome.error, message: outcome.message },
        outcome.status,
      );
    }
    return json({ ok: true, pairingId: outcome.pairingId, expiresAt: outcome.expiresAt });
  }
  if (url.pathname === CONTROL_API.selfHostedPairing() && request.method === "GET") {
    const status = yield* SelfHostedLink.pairingStatus(env, user.userId, url.searchParams.get("id") ?? "");
    return status === null ? json({ ok: false, error: "pairing_not_found" }, 404) : json({ ok: true, ...status });
  }

  if (url.pathname === "/api/control/cloudflare/connect" && request.method === "POST") {
    const body = yield* readBody(request, decodeConnectBody);
    const timezone = yield* ownerTimezone(body.timezone);
    const jobId = (yield* sha256Hex(`connect\0${user.userId}\0${body.code}`)).slice(0, 32);
    const stub = env.CONNECT_JOBS.get(env.CONNECT_JOBS.idFromName(jobId));
    const job = yield* Effect.promise(() =>
      stub.start({
        jobId,
        clerkUserId: user.userId,
        email: user.email,
        code: body.code,
        codeVerifier: body.codeVerifier,
        redirectUri: body.redirectUri || env.CF_OAUTH_REDIRECT_URI,
        timezone,
      }),
    );
    return json({ ok: true, jobId: job.id }, 202);
  }

  const jobRoute = JOB_ROUTE.exec(url.pathname);
  if (jobRoute) {
    const jobId = jobRoute[1]!;
    const stub = env.CONNECT_JOBS.get(env.CONNECT_JOBS.idFromName(jobId));
    const action = jobRoute[2];
    let answer: JobAnswer | undefined;
    if (action === undefined && request.method === "GET") {
      answer = yield* Effect.promise(() => stub.read(user.userId));
    } else if (action === "/account" && request.method === "POST") {
      const body = yield* readBody(request, decodeAccountBody);
      answer = yield* Effect.promise(() => stub.chooseAccount(user.userId, body.accountId));
    } else if (action === "/retry" && request.method === "POST") {
      answer = yield* Effect.promise(() => stub.retry(user.userId));
    }
    if (answer === undefined) return json({ ok: false, error: "not_found" }, 404);
    if (answer.status === "missing") return json({ ok: false, error: "job_not_found" }, 404);
    if (answer.status === "invalid") return json({ ok: false, error: "job_not_in_that_state" }, 409);
    return json(answer.job);
  }

  if (url.pathname === "/api/control/cloudflare/probe-token" && request.method === "POST") {
    const body = yield* readBody(request, decodeProbeTokenBody);
    const cloudflare = yield* Cloudflare.CloudflareApi;
    const accounts = yield* cloudflare.listAccounts(body.cfApiToken.trim(), backendWorkerName(env)).pipe(Effect.result);
    return accounts._tag === "Success"
      ? json({ ok: true, accounts: accounts.success })
      : json({ ok: false, fault: accounts.failure.fault, error: accounts.failure.message }, 400);
  }

  if (url.pathname === "/api/control/cloudflare/deploy" && request.method === "POST") {
    return yield* deploy(request, env, user);
  }

  return json({ ok: false, error: "not_found" }, 404);
});

export default {
  fetch(request: Request, env: ControlPlaneEnv, ctx?: ExecutionContext): Promise<Response> {
    const waitUntil = ctx ? (p: Promise<unknown>) => ctx.waitUntil(p) : undefined;
    return controlRuntime.runPromise(
      route(request, env, waitUntil).pipe(
        Effect.catchTags({
          BadRequest: (error) =>
            Effect.succeed(
              json(
                error.detail === undefined
                  ? { ok: false, error: error.error }
                  : { ok: false, fault: "user", code: error.error, error: error.detail },
                error.status,
              ),
            ),
          SecretUnreadable: (error) =>
            Effect.logError("stored backend secret unreadable", error.message).pipe(
              Effect.as(json({ ok: false, error: "backend_record_unreadable" }, 500)),
            ),
        }),
        Effect.catchCause((cause) =>
          Effect.logError("control plane request failed", cause).pipe(Effect.as(json({ ok: false, error: "internal_error" }, 500))),
        ),
      ),
    );
  },
};
