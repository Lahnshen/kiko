import { isPackageId } from "@kiko/protocol/packages";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { Env } from "../env.js";
import { constantTimeEqual, sha256Hex } from "../lib/crypto.js";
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

const PKG_ASSET_PATH_RE = /^\/api\/packages\/pkg\/([^/]+)\/([^/]+)\/(.+)$/;
const PKG_WEBHOOK_PATH_RE = /^\/api\/webhooks\/pkg\/([^/]+)\/([^/]+)$/;

const EXTERNAL_WEBHOOK_SIGNATURE_HEADERS = [
  "x-hub-signature-256",
  "stripe-signature",
  "webhook-signature",
  "linear-signature",
  "x-kiko-signature",
] as const;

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

function isSafeVersionSegment(version: string): boolean {
  return (
    version.length > 0 &&
    !version.includes("\0") &&
    !version.includes("/") &&
    !version.includes("\\") &&
    !version.includes("..")
  );
}

function isSafeHookSegment(hookName: string): boolean {
  return (
    hookName.length > 0 &&
    !hookName.includes("\0") &&
    !hookName.includes("/") &&
    !hookName.includes("\\") &&
    !hookName.includes("..")
  );
}

export function mimeTypeForPackageAsset(relPath: string): string {
  const lower = relPath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return "text/plain; charset=utf-8";
  const ext = lower.slice(dot);
  return MIME_BY_EXTENSION[ext] ?? "text/plain; charset=utf-8";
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
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "invalid_webhook_secrets_json:expected_object" };
  }
  const map = parsed as Record<string, unknown>;
  for (const key of keys) {
    const entry = map[key];
    if (typeof entry === "string" && entry.trim().length > 0) {
      return { ok: true, config: { secret: entry.trim() } };
    }
    if (
      entry &&
      typeof entry === "object" &&
      typeof (entry as WebhookSignatureConfig).secret === "string" &&
      (entry as WebhookSignatureConfig).secret.trim().length > 0
    ) {
      const cfg = entry as WebhookSignatureConfig;
      return { ok: true, config: { ...cfg, secret: cfg.secret.trim() } };
    }
  }
  return { ok: true, config: null };
}

function errorMessageOf(cause: unknown): string {
  if (cause instanceof Error && cause.message) return cause.message;
  if (
    typeof cause === "object" &&
    cause !== null &&
    "message" in cause &&
    typeof (cause as { message: unknown }).message === "string"
  ) {
    return (cause as { message: string }).message;
  }
  return String(cause);
}

function webhookFailureStatus(cause: unknown, message: string): number {
  const code =
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    typeof (cause as { code: unknown }).code === "string"
      ? (cause as { code: string }).code
      : "";
  const tag =
    typeof cause === "object" &&
    cause !== null &&
    "_tag" in cause &&
    typeof (cause as { _tag: unknown })._tag === "string"
      ? (cause as { _tag: string })._tag
      : "";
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
  const outcome = yield* Effect.result(
    attemptCall(() =>
      stub.dispatchPackageWebhook({
        packageId,
        hookName,
        method,
        headers,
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

/** Serves immutable versioned package assets (`/api/packages/pkg/:id/:ver/*`) with ETag/304 and traversal guards. */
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
    !isSafeVersionSegment(verOpt.value) ||
    !isSafePackageAssetPath(relPathOpt.value)
  ) {
    return Response.json(
      { ok: false, error: "invalid_package_asset_path" },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }

  const fileContent = yield* Effect.promise(() =>
    stub.getPackageFile(pkgIdOpt.value, relPathOpt.value, verOpt.value),
  );
  if (fileContent === null) {
    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  }

  const digest = (yield* Effect.promise(() => sha256Hex(fileContent))).slice(0, 16);
  const etag = `W/"${verOpt.value}-${fileContent.length}-${digest}"`;
  const baseHeaders: Record<string, string> = {
    etag,
    "cache-control": PACKAGE_ASSET_CACHE_CONTROL,
    "x-content-type-options": "nosniff",
  };

  if (ifNoneMatchMatches(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  return new Response(request.method === "HEAD" ? null : fileContent, {
    status: 200,
    headers: {
      "content-type": mimeTypeForPackageAsset(relPathOpt.value),
      ...baseHeaders,
    },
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
    !isSafeHookSegment(hookOpt.value)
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
    !isSafeHookSegment(hookOpt.value)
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

  const hasSignatureHeader =
    (secretConfig.header !== undefined && normalized[secretConfig.header.toLowerCase()] !== undefined) ||
    EXTERNAL_WEBHOOK_SIGNATURE_HEADERS.some((h) => normalized[h] !== undefined);

  if (hasSignatureHeader) {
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
  } else if (!presentedToken || !constantTimeEqual(secretConfig.secret, presentedToken)) {
    return Response.json(
      { ok: false, error: "invalid_webhook_token" },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  }

  const forwardedHeaders: Record<string, string> = { ...normalized, "x-tock-webhook-verified": "edge" };
  delete forwardedHeaders["x-tock-webhook-token"];
  delete forwardedHeaders["x-kiko-hook-token"];

  return yield* dispatchPackageWebhookBytes(
    getStub(owner),
    packageId,
    hookName,
    request.method,
    forwardedHeaders,
    capped.bytes,
  );
});
