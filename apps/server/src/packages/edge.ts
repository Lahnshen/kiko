import { isPackageId } from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { Env } from "../env.js";
import { sha256Hex } from "../lib/crypto.js";
import { readCappedOr413 } from "../lib/http.js";
import { DEFAULT_LOCAL_OWNER } from "../security/access.js";
import {
  normalizeHeaders,
  verifyWebhookAuth,
  type WebhookSignatureConfig,
} from "../security/webhook-auth.js";

export const MAX_PACKAGE_WEBHOOK_BYTES = 256 * 1024;
export const SAFE_MODE_HEADER = "x-tock-safe-mode";
const PACKAGE_ASSET_CACHE_CONTROL = "private, max-age=31536000, immutable";
const SANDBOXED_ASSET_CSP = "default-src 'none'; sandbox";
const UNSANDBOXED_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([".js", ".mjs", ".css"]);

const PKG_ASSET_PATH_RE = /^\/api\/packages\/pkg\/((?:@[^/]+\/)?[^/]+)\/([^/]+)\/(.+)$/;
const PKG_WEBHOOK_PATH_RE = /^\/api\/webhooks\/pkg\/((?:@[^/]+\/)?[^/]+)\/([^/]+)$/;
const PACKAGE_ASSET_CACHE_ORIGIN = "https://_tock.internal";

const EXTERNAL_WEBHOOK_SIGNATURE_HEADERS = [
  "x-hub-signature-256",
  "stripe-signature",
  "webhook-signature",
  "linear-signature",
  "x-kiko-signature",
] as const;

const STRIPPED_WEBHOOK_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "cookie",
  "cf-access-jwt-assertion",
  "cf-access-authenticated-user-email",
  "x-kiko-owner",
  "x-tock-webhook-token",
  "x-kiko-hook-token",
  "x-tock-safe-mode",
]);

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const decodeSegment = Option.liftThrowable(decodeURIComponent);
const decodeJsonBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const utf8Decoder = new TextDecoder();

class PackageEdgeCallRejected extends Schema.TaggedError<
  PackageEdgeCallRejected,
  { readonly brand: unique symbol }
>()("PackageEdgeCallRejected", {
  cause: Schema.Defect(),
}) {}

const attemptCall = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new PackageEdgeCallRejected({ cause }) });

export interface PackageEdgeStub {
  readonly getPackageFile: (
    packageId: string,
    path: string,
    version?: string,
  ) => Promise<string | null>;
  readonly dispatchPackageWebhook: (input: {
    readonly packageId: string;
    readonly hookName: string;
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body: unknown;
  }) => Promise<{
    readonly value: unknown;
    readonly logs: readonly string[];
    readonly durationMs: number;
  }>;
}

export interface PublicPackageWebhookOptions {
  readonly resolveSecret?: (
    owner: string,
    packageId: string,
    hookName: string,
  ) => Promise<string | null>;
}

/** True when the caller explicitly requested Safe Mode via `?safe=1` or `x-tock-safe-mode: 1`. */
export function isSafeModeRequest(request: Request, url: URL): boolean {
  return (
    url.searchParams.get("safe") === "1" ||
    request.headers.get(SAFE_MODE_HEADER)?.trim() === "1"
  );
}

/** Propagates `x-tock-safe-mode: 1` onto forwarded requests when Safe Mode is active. */
export function withSafeModeHeader(request: Request, url: URL): Request {
  if (!isSafeModeRequest(request, url) || request.headers.get(SAFE_MODE_HEADER) === "1") {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.set(SAFE_MODE_HEADER, "1");
  return new Request(request, { headers });
}

/** Rejects NUL bytes, leading slashes, backslashes, and `.` / `..` path traversal segments. */
export function isSafePackageAssetPath(relPath: string): boolean {
  if (!relPath || relPath.includes("\0")) return false;
  if (relPath.startsWith("/") || relPath.startsWith("\\") || relPath.includes("\\")) return false;
  const segments = relPath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return false;
  }
  return true;
}

function isSafePathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    !segment.includes("\0") &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("..")
  );
}

function assetExtension(relPath: string): string {
  const lower = relPath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot < 0 ? "" : lower.slice(dot);
}

export function mimeTypeForPackageAsset(relPath: string): string {
  return MIME_BY_EXTENSION[assetExtension(relPath)] ?? "text/plain; charset=utf-8";
}

function stripWeakPrefix(etag: string): string {
  const trimmed = etag.trim();
  return trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2).trim() : trimmed;
}

function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const target = stripWeakPrefix(etag);
  for (const rawPart of header.split(",")) {
    const candidate = rawPart.trim();
    if (!candidate) continue;
    if (candidate === "*") return true;
    if (stripWeakPrefix(candidate) === target) return true;
  }
  return false;
}

function hasExternalWebhookCredentials(request: Request, url: URL): boolean {
  if (request.headers.has("x-tock-webhook-token")) return true;
  if (request.headers.has("x-kiko-hook-token")) return true;
  if (url.searchParams.has("token")) return true;
  for (const header of EXTERNAL_WEBHOOK_SIGNATURE_HEADERS) {
    if (request.headers.has(header)) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringProp(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const prop = value[key];
  return typeof prop === "string" ? prop : undefined;
}

function parseWebhookConfigEntry(entry: unknown): WebhookSignatureConfig | null {
  if (typeof entry === "string" && entry.trim().length > 0) {
    return { secret: entry.trim() };
  }
  if (!isRecord(entry)) return null;
  const secret = stringProp(entry, "secret")?.trim();
  if (!secret) return null;
  const header = stringProp(entry, "header");
  const prefix = stringProp(entry, "prefix");
  const encoding =
    entry["encoding"] === "hex" || entry["encoding"] === "base64" ? entry["encoding"] : undefined;
  const allowBearer = typeof entry["allowBearer"] === "boolean" ? entry["allowBearer"] : undefined;
  return {
    secret,
    ...(header !== undefined ? { header } : {}),
    ...(prefix !== undefined ? { prefix } : {}),
    ...(encoding !== undefined ? { encoding } : {}),
    ...(allowBearer !== undefined ? { allowBearer } : {}),
  };
}

function lookupJsonSecretEntry(
  rawJson: string,
  keys: readonly string[],
): { readonly ok: true; readonly config: WebhookSignatureConfig | null } | { readonly ok: false; readonly error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return {
      ok: false,
      error: `invalid_webhook_secrets_json:${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: "invalid_webhook_secrets_json:expected_object" };
  }
  for (const key of keys) {
    const config = parseWebhookConfigEntry(parsed[key]);
    if (config) return { ok: true, config };
  }
  return { ok: true, config: null };
}

function errorMessageOf(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message;
  return stringProp(cause, "message") ?? String(cause);
}

function webhookFailureStatus(cause: unknown, message: string): number {
  const code = stringProp(cause, "code") ?? "";
  const tag = stringProp(cause, "_tag") ?? "";
  if (
    tag === "PackageNotFound" ||
    message.includes("package_not_found") ||
    message.includes("webhook_not_declared")
  ) {
    return 404;
  }
  if (
    tag === "PackagePermissionDenied" ||
    code === "package_disabled" ||
    message.includes("package_disabled") ||
    message.includes("is disabled") ||
    message.includes("does not hold webhooks permission")
  ) {
    return 403;
  }
  if (
    tag === "PackageCircuitOpen" ||
    message.includes("CircuitOpen") ||
    message.includes("PackageCircuitOpen")
  ) {
    return 503;
  }
  return 400;
}

function sanitizeForwardedWebhookHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!STRIPPED_WEBHOOK_HEADERS.has(lower)) {
      safe[lower] = value;
    }
  }
  return safe;
}

const dispatchPackageWebhookBytes = Effect.fn("Packages.edge.dispatchWebhook")(function* (
  stub: PackageEdgeStub,
  packageId: string,
  hookName: string,
  method: string,
  headers: Record<string, string>,
  rawBytes: Uint8Array,
) {
  const rawText = utf8Decoder.decode(rawBytes);
  const parsedBody =
    rawBytes.byteLength === 0
      ? {}
      : Option.getOrElse(decodeJsonBody(rawText), () => rawText);
  const safeHeaders = sanitizeForwardedWebhookHeaders(headers);
  const outcome = yield* Effect.result(
    attemptCall(() =>
      stub.dispatchPackageWebhook({
        packageId,
        hookName,
        method,
        headers: safeHeaders,
        body: parsedBody,
      }),
    ),
  );
  if (Result.isSuccess(outcome)) {
    const res = outcome.success;
    return Response.json(
      { ok: true, value: res.value, durationMs: res.durationMs },
      { headers: { "cache-control": "no-store" } },
    );
  }
  const cause = outcome.failure.cause;
  const message = errorMessageOf(cause);
  const status = webhookFailureStatus(cause, message);
  return Response.json(
    { ok: false, error: message },
    { status, headers: { "cache-control": "no-store" } },
  );
});

function defaultEdgeCache(): Cache | undefined {
  try {
    if (typeof caches === "undefined") return undefined;
    return (caches as CacheStorage & { readonly default?: Cache }).default;
  } catch {
    return undefined;
  }
}

/**
 * Stable owner identifier for cache keys. The authenticated owner's Durable Object stub is named by the owner
 * (`idFromName(owner)`), so its id/name scopes cache entries per owner without needing the raw owner string.
 */
function ownerScopeOfStub(stub: unknown): string | null {
  if (typeof stub !== "object" || stub === null) return null;
  const candidate = stub as { readonly name?: unknown; readonly id?: unknown };
  if (typeof candidate.name === "string" && candidate.name.length > 0) return candidate.name;
  const id = candidate.id;
  if (typeof id !== "object" || id === null) return null;
  const idRecord = id as { readonly name?: unknown; readonly toString?: unknown };
  if (typeof idRecord.name === "string" && idRecord.name.length > 0) return idRecord.name;
  if (typeof idRecord.toString === "function") {
    try {
      const text = (idRecord.toString as () => string).call(id);
      if (text && text !== "[object Object]") return text;
    } catch {
      return null;
    }
  }
  return null;
}

function clientCacheHeaders(stored: Headers): Headers {
  const headers = new Headers(stored);
  headers.set("cache-control", PACKAGE_ASSET_CACHE_CONTROL);
  return headers;
}

function packageAssetCacheKey(
  ownerHash: string,
  packageId: string,
  version: string,
  relPath: string,
): Request {
  const encodedPackage = encodeURIComponent(packageId);
  const encodedVersion = encodeURIComponent(version);
  const encodedPath = encodeURIComponent(relPath);
  return new Request(
    `${PACKAGE_ASSET_CACHE_ORIGIN}/package-asset/${ownerHash}/${encodedPackage}/${encodedVersion}/${encodedPath}`,
  );
}

/** Serves immutable versioned package assets (`/api/packages/pkg/:id/:ver/*`) with edge cache, ETag/304 and traversal guards. */
export const handlePackageAssetRequest = Effect.fn("Packages.edge.asset")(function* (
  request: Request,
  url: URL,
  stub: PackageEdgeStub,
) {
  const match = url.pathname.match(PKG_ASSET_PATH_RE);
  if (!match || (request.method !== "GET" && request.method !== "HEAD")) return null;

  const pkgIdOpt = decodeSegment(match[1]!);
  const verOpt = decodeSegment(match[2]!);
  const relPathOpt = decodeSegment(match[3]!);
  if (
    Option.isNone(pkgIdOpt) ||
    Option.isNone(verOpt) ||
    Option.isNone(relPathOpt) ||
    !isPackageId(pkgIdOpt.value) ||
    !isSafePathSegment(verOpt.value) ||
    !isSafePackageAssetPath(relPathOpt.value)
  ) {
    return Response.json(
      { ok: false, error: "invalid_package_asset_path" },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }

  const edgeCache = defaultEdgeCache();
  const ownerScope = edgeCache ? ownerScopeOfStub(stub) : null;
  const cacheKey =
    edgeCache && ownerScope
      ? packageAssetCacheKey(
          (yield* Effect.promise(() => sha256Hex(ownerScope))).slice(0, 32),
          pkgIdOpt.value,
          verOpt.value,
          relPathOpt.value,
        )
      : null;

  if (edgeCache && cacheKey) {
    const cached = yield* Effect.promise(() => edgeCache.match(cacheKey).catch(() => undefined));
    if (cached) {
      const cachedEtag = cached.headers.get("etag");
      const headers = clientCacheHeaders(cached.headers);
      if (cachedEtag && ifNoneMatchMatches(request.headers.get("if-none-match"), cachedEtag)) {
        headers.delete("content-type");
        headers.delete("content-length");
        return new Response(null, { status: 304, headers });
      }
      if (request.method === "HEAD") {
        return new Response(null, { status: 200, headers });
      }
      return new Response(cached.body, { status: 200, headers });
    }
  }

  const fileContent = yield* Effect.promise(() =>
    stub.getPackageFile(pkgIdOpt.value, relPathOpt.value, verOpt.value),
  );
  if (fileContent === null) {
    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  }

  const digest = (yield* Effect.promise(() => sha256Hex(fileContent))).slice(0, 16);
  const etag = `W/"${verOpt.value}-${fileContent.length}-${digest}"`;
  const ext = assetExtension(relPathOpt.value);
  const baseHeaders: Record<string, string> = {
    etag,
    "cache-control": PACKAGE_ASSET_CACHE_CONTROL,
    "x-content-type-options": "nosniff",
    ...(UNSANDBOXED_ASSET_EXTENSIONS.has(ext)
      ? {}
      : { "content-security-policy": SANDBOXED_ASSET_CSP }),
  };
  const contentHeaders = {
    "content-type": mimeTypeForPackageAsset(relPathOpt.value),
    ...baseHeaders,
  };

  if (edgeCache && cacheKey) {
    const cacheable = new Response(fileContent, {
      status: 200,
      headers: { ...contentHeaders, "cache-control": "public, max-age=31536000, immutable" },
    });
    yield* Effect.promise(() => edgeCache.put(cacheKey, cacheable).catch(() => undefined));
  }

  if (ifNoneMatchMatches(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  return new Response(request.method === "HEAD" ? null : fileContent, {
    status: 200,
    headers: contentHeaders,
  });
});

/** Handles authenticated owner calls to `POST /api/webhooks/pkg/:id/:hook`. */
export const handleAuthedPackageWebhook = Effect.fn("Packages.edge.webhookAuthed")(function* (
  request: Request,
  url: URL,
  stub: PackageEdgeStub,
) {
  const match = url.pathname.match(PKG_WEBHOOK_PATH_RE);
  if (!match || request.method !== "POST") return null;

  const pkgIdOpt = decodeSegment(match[1]!);
  const hookOpt = decodeSegment(match[2]!);
  if (
    Option.isNone(pkgIdOpt) ||
    Option.isNone(hookOpt) ||
    !isPackageId(pkgIdOpt.value) ||
    !isSafePathSegment(hookOpt.value)
  ) {
    return Response.json(
      { ok: false, error: "invalid_package_webhook_path" },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }

  const capped = yield* readCappedOr413(request, MAX_PACKAGE_WEBHOOK_BYTES);
  if (!capped.ok) return capped.response;

  return yield* dispatchPackageWebhookBytes(
    stub,
    pkgIdOpt.value,
    hookOpt.value,
    request.method,
    normalizeHeaders(request.headers),
    capped.bytes,
  );
});

/** Combined authenticated edge handler for package assets and owner-authenticated package webhooks. */
export const handleAuthenticatedPackageRequest = Effect.fn("Packages.edge.authed")(function* (
  request: Request,
  url: URL,
  stub: PackageEdgeStub,
) {
  const asset = yield* handlePackageAssetRequest(request, url, stub);
  if (asset) return asset;
  return yield* handleAuthedPackageWebhook(request, url, stub);
});

/**
 * Handles public external signed/token-authenticated package webhooks (`POST /api/webhooks/pkg/:id/:hook`)
 * before owner auth runs. Returns `null` when no external webhook credentials are present so authenticated
 * owner callers fall through to `AccessVerifier` -> `handleAuthed`.
 */
export const handlePublicPackageWebhook = Effect.fn("Packages.edge.webhookPublic")(function* (
  request: Request,
  url: URL,
  env: Env,
  getStub: (owner: string) => PackageEdgeStub,
  opts?: PublicPackageWebhookOptions,
) {
  const match = url.pathname.match(PKG_WEBHOOK_PATH_RE);
  if (!match || request.method !== "POST") return null;
  if (!hasExternalWebhookCredentials(request, url)) return null;

  const pkgIdOpt = decodeSegment(match[1]!);
  const hookOpt = decodeSegment(match[2]!);
  if (
    Option.isNone(pkgIdOpt) ||
    Option.isNone(hookOpt) ||
    !isPackageId(pkgIdOpt.value) ||
    !isSafePathSegment(hookOpt.value)
  ) {
    return Response.json(
      { ok: false, error: "invalid_package_webhook_path" },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  const packageId = pkgIdOpt.value;
  const hookName = hookOpt.value;

  const capped = yield* readCappedOr413(request, MAX_PACKAGE_WEBHOOK_BYTES);
  if (!capped.ok) return capped.response;

  const queryOwner = env.DEV_ALLOW_ANON === "1" ? url.searchParams.get("owner")?.trim() : undefined;
  const owner = queryOwner || env.EMAIL_OWNER?.trim() || DEFAULT_LOCAL_OWNER;

  let secretConfig: WebhookSignatureConfig | null = null;
  if (env.WEBHOOK_SECRETS_JSON) {
    const candidateKeys = [
      `pkg:${packageId}:${hookName}`,
      `pkg:${packageId}:webhook_secret`,
      `pkg:${packageId}`,
      `${packageId}:${hookName}`,
      `${packageId}/${hookName}`,
    ];
    const lookup = lookupJsonSecretEntry(env.WEBHOOK_SECRETS_JSON, candidateKeys);
    if (!lookup.ok) {
      return Response.json(
        { ok: false, error: lookup.error },
        { status: 500, headers: { "cache-control": "no-store" } },
      );
    }
    secretConfig = lookup.config;
  }
  if (!secretConfig && opts?.resolveSecret) {
    const resolved = yield* Effect.promise(() => opts.resolveSecret!(owner, packageId, hookName));
    if (resolved && resolved.trim().length > 0) {
      secretConfig = { secret: resolved.trim() };
    }
  }
  if (!secretConfig && env.WEBHOOK_EDGE_SECRET?.trim()) {
    secretConfig = { secret: env.WEBHOOK_EDGE_SECRET.trim() };
  }
  if (!secretConfig) {
    return Response.json(
      { ok: false, error: "webhook_secret_not_configured" },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  }

  const normalized = normalizeHeaders(request.headers);
  const presentedToken =
    request.headers.get("x-tock-webhook-token")?.trim() ||
    request.headers.get("x-kiko-hook-token")?.trim() ||
    url.searchParams.get("token")?.trim() ||
    "";

  const authRes = yield* Effect.promise(() =>
    verifyWebhookAuth({
      secret: secretConfig.secret,
      rawBody: capped.bytes,
      headers: normalized,
      token: presentedToken,
      config: secretConfig,
    }),
  );
  if (!authRes.ok) {
    return Response.json(
      { ok: false, error: authRes.reason },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  }

  const forwardedHeaders: Record<string, string> = {
    ...normalized,
    "x-tock-webhook-verified": "edge",
  };

  return yield* dispatchPackageWebhookBytes(
    getStub(owner),
    packageId,
    hookName,
    request.method,
    forwardedHeaders,
    capped.bytes,
  );
});
