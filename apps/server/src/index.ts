import {
  CURRENT_RELEASE,
  HttpBodies,
  KIKO_PROTOCOL,
  KIKO_PROTOCOL_HEADER,
  KIKO_WS_PROTOCOL,
  maxUploadBytes,
  offeredWsProtocols,
  type BackendFailure,
  type BackendHealth,
} from "@kiko/protocol";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Cookies from "effect/http/Cookies";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { DEFAULT_LOCAL_OWNER, isWebSocketUpgrade, resolveRequestOwner } from "./security/access.js";
import * as AccessVerifier from "./security/AccessVerifier.js";
import { corsPreflight, withCors } from "./security/cors.js";
import { workerRuntime } from "./security/runtime.js";
import { attempt } from "./http/boundary.js";
import { decodePathId, parseJsonBody, readCappedOr413 } from "./lib/http.js";
import { collectServerTiming, formatServerTiming } from "./lib/server-timing.js";
import { sha256Hex } from "./lib/crypto.js";
import { isInvalidBackupError } from "./files/backup-shared.js";
import {
  handleAuthenticatedPackageRequest,
  handlePublicPackageWebhook,
  isSafeModeRequest,
  SAFE_MODE_HEADER,
  withSafeModeHeader,
} from "./packages/edge.js";
import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type { WorkerEnv as Env } from "./worker-env.js";
import type { AgentWorkflowParams } from "./workflows/checkpoint.js";
import type {
  TockAgentWorkflowEnv,
  WorkflowRunOutcome,
} from "./workflows/TockAgentWorkflow.js";

export class TockAgentWorkflow extends WorkflowEntrypoint<
  TockAgentWorkflowEnv,
  AgentWorkflowParams
> {
  override async run(
    event: Readonly<WorkflowEvent<AgentWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<WorkflowRunOutcome> {
    const module = await import("./workflows/TockAgentWorkflow.js");
    return new module.TockAgentWorkflow(this.ctx, this.env).run(event, step);
  }
}

const MAX_WEBHOOK_BYTES = 256 * 1024;
const MAX_BACKUP_IMPORT_BYTES = 10 * 1024 * 1024;
/** How long a WebSocket upgrade waits for the owner's Durable Object before answering 503 starting (contract C3). */
const DO_START_BUDGET_MS = 8_000;
const VISUAL_CACHE_ORIGIN = "https://_tock.internal";
const VISUAL_IMMUTABLE_CACHE = "private, max-age=31536000, immutable";

/** Spans that become Server-Timing metrics (contract C6). */
const SERVER_TIMING_METRICS = {
  "Worker.fetch": "total",
  "AccessVerifier.verify": "auth",
  "Worker.handler": "handler",
} as const;

type TockStub = DurableObjectStub<import("./do/index.js").TockDO>;

const decodeSegment = Option.liftThrowable(decodeURIComponent);

const decodeJsonBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const failure = (body: BackendFailure, status: number, headers?: HeadersInit): Response =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

const unauthorized = (reason: string): Response => failure({ ok: false, error: "unauthorized", reason }, 401);

function withCacheControl(response: Response, cacheControl: string, onlyIfUnset = false): Response {
  if (onlyIfUnset && response.headers.has("cache-control")) return response;
  const headers = new Headers(response.headers);
  headers.set("cache-control", cacheControl);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function defaultEdgeCache(): Cache | undefined {
  try {
    if (typeof caches === "undefined") return undefined;
    return (caches as CacheStorage & { readonly default?: Cache }).default;
  } catch {
    return undefined;
  }
}

function ifNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  const strip = (value: string) => value.trim().replace(/^W\//i, "");
  const target = strip(etag);
  return header.split(",").some((part) => {
    const candidate = part.trim();
    return candidate === "*" || strip(candidate) === target;
  });
}

function locationHintFor(request: Request): DurableObjectLocationHint | undefined {
  const cf = (request as Request & { cf?: { continent?: string } }).cf;
  switch (cf?.continent) {
    case "NA": return "enam";
    case "EU": return "weur";
    case "AS": return "apac";
    case "OC": return "oc";
    case "SA": return "sam";
    case "AF": return "afr";
    default: return undefined;
  }
}

function normalizeApiPath(pathname: string): string {
  if (pathname === "/api/v1/backup/export") return "/api/export";
  if (pathname === "/api/v1/backup/import") return "/api/import";
  if (pathname.startsWith("/api/v1/")) return `/api/${pathname.slice("/api/v1/".length)}`;
  return pathname;
}

function health(env: Env): Response {
  const r2 = Boolean(env.FILES);
  const body: BackendHealth = {
    ok: true,
    version: env.KIKO_SERVER_VERSION ?? CURRENT_RELEASE.version,
    protocol: KIKO_PROTOCOL,
    capabilities: {
      r2,
      maxFileBytes: maxUploadBytes(r2),
      email: Boolean(env.SEND_EMAIL),
      headless: !env.ASSETS,
    },
  };
  return Response.json(body, { headers: { "cache-control": "no-store" } });
}

/**
 * 426 when the client speaks another protocol (contract C3): an `x-kiko-protocol` header with another value, or a
 * WebSocket upgrade that offers `kiko.v*` subprotocols without this one.
 */
function protocolMismatch(request: Request): Response | null {
  const declared = request.headers.get(KIKO_PROTOCOL_HEADER);
  const offered = offeredWsProtocols(request.headers.get("sec-websocket-protocol")).filter((p) => /^kiko\.v\d+$/.test(p));
  const mismatched =
    (declared !== null && declared.trim() !== String(KIKO_PROTOCOL)) ||
    (isWebSocketUpgrade(request) && offered.length > 0 && !offered.includes(KIKO_WS_PROTOCOL));
  return mismatched ? failure({ ok: false, error: "protocol_mismatch", protocol: KIKO_PROTOCOL }, 426) : null;
}

/**
 * Forwards an authenticated upgrade to the owner's DO. A client that offered `kiko.v4` gets it selected on the 101
 * (contract C2); the auth subprotocol never reaches the DO.
 */
const upgradeWebSocket = Effect.fnUntraced(function* (request: Request, url: URL, stub: TockStub, owner: string) {
  const headers = new Headers(request.headers);
  headers.delete("sec-websocket-protocol");
  headers.set("x-kiko-owner", owner);
  if (isSafeModeRequest(request, url)) {
    headers.set(SAFE_MODE_HEADER, "1");
  }
  const upgraded = yield* Effect.promise(() => stub.fetch(new Request(request.url, { method: request.method, headers })));
  if (upgraded.status !== 101 || !offeredWsProtocols(request.headers.get("sec-websocket-protocol")).includes(KIKO_WS_PROTOCOL)) {
    return upgraded;
  }
  return new Response(null, {
    status: 101,
    webSocket: upgraded.webSocket,
    headers: { "sec-websocket-protocol": KIKO_WS_PROTOCOL },
  });
});

/** Static assets and the SPA shell, for the self-hosted Worker that serves the web build itself. */
const serveAssets = Effect.fn("Worker.assets")(function* (request: Request, url: URL, env: Env) {
  const assets = env.ASSETS;
  if ((url.pathname.startsWith("/assets/") || url.pathname.startsWith("/artifact-runtime/")) && assets) {
    const asset = yield* Effect.promise(() => assets.fetch(request));
    if (asset.headers.get("content-type")?.startsWith("text/html")) {
      return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    }
    // `_headers` does not apply to run_worker_first Worker responses, so set the
    // immutable cache header for hashed assets explicitly.
    if (asset.status === 200) {
      const isImmutable =
        url.pathname.startsWith("/assets/") || url.pathname.startsWith("/artifact-runtime/v1/chunks/");
      const response = withCacheControl(asset, isImmutable ? "public, max-age=31536000, immutable" : "no-cache");
      if (url.pathname.startsWith("/artifact-runtime/")) {
        response.headers.set("access-control-allow-origin", "*");
      }
      return response;
    }
    return asset;
  }

  if (assets && (request.method === "GET" || request.method === "HEAD")) {
    const isSharePagePath =
      url.pathname.startsWith("/p/") &&
      !url.pathname.startsWith("/p/@") &&
      !url.pathname.startsWith("/p/%40") &&
      !url.pathname.slice("/p/".length).includes("/");
    const isWorkerPath =
      url.pathname.startsWith("/api/") ||
      url.pathname === "/ws" ||
      isSharePagePath ||
      url.pathname.startsWith("/a/pub/") ||
      url.pathname === "/mcp" ||
      url.pathname.startsWith("/mcp/") ||
      url.pathname === "/oauth" ||
      url.pathname.startsWith("/oauth/") ||
      url.pathname.startsWith("/.well-known/");
    if (!isWorkerPath) {
      const asset = yield* Effect.promise(() => assets.fetch(request));
      const isHtml = asset.headers.get("content-type")?.startsWith("text/html");
      if (url.pathname === "/sw.js" || isHtml) {
        return withCacheControl(asset, "no-cache", true);
      }
    }
  }

  return null;
});

/** Routes that answer before authentication: shared pages, vitals and inbound webhooks. */
const handlePublic = Effect.fn("Worker.public")(function* (request: Request, url: URL, env: Env, nowMs: number) {
  if (
    url.pathname.startsWith("/a/pub/") ||
    (request.method === "POST" && url.pathname.startsWith("/p/") && url.pathname.endsWith("/_error"))
  ) {
    const { handlePublicArtifactRequest } = yield* Effect.promise(() => import("./http/artifacts-public.js"));
    const publicArtifact = yield* handlePublicArtifactRequest(request, url, (owner) =>
      env.TOCK_DO.get(env.TOCK_DO.idFromName(owner)),
    );
    if (publicArtifact) return publicArtifact;
  }

  if (url.pathname.startsWith("/p/") && request.method === "GET") {
    const token = url.pathname.slice("/p/".length);
    const { verifyShareToken } = yield* Effect.promise(() => import("./storage/Visuals.js"));
    const verified = yield* Effect.promise(() => verifyShareToken(token, env.VAULT_MASTER_KEY ?? "", nowMs));
    if (!verified) {
      return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    }
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(verified.owner));
    const rendered = yield* Effect.promise(() => stub.renderSharedHtmlVisual(verified.visualId, verified.nonce, url.origin));
    if (!rendered) {
      return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    }
    return new Response(rendered.document, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    });
  }

  if (url.pathname === "/api/vitals" && request.method === "POST") {
    const capped = yield* readCappedOr413(request, 8 * 1024);
    if (!capped.ok) return capped.response;
    yield* Effect.logInfo("vitals", new TextDecoder().decode(capped.bytes).slice(0, 512));
    return new Response(null, { status: 204 });
  }

  const publicPkgWebhook = yield* handlePublicPackageWebhook(request, url, env, (owner) =>
    env.TOCK_DO.get(env.TOCK_DO.idFromName(owner)),
  );
  if (publicPkgWebhook) return publicPkgWebhook;

  if (url.pathname.startsWith("/api/hooks/") && request.method === "POST") {
    const hookId = url.pathname.slice("/api/hooks/".length);
    const queryOwner = env.DEV_ALLOW_ANON === "1" ? url.searchParams.get("owner")?.trim() : undefined;
    const owner = queryOwner || env.EMAIL_OWNER?.trim() || DEFAULT_LOCAL_OWNER;
    const token =
      request.headers.get("x-kiko-hook-token") ??
      url.searchParams.get("token") ??
      "";
    const filterPlugin = url.searchParams.get("filter") ?? undefined;
    const channelId = url.searchParams.get("channel") ?? undefined;
    const capped = yield* readCappedOr413(request, MAX_WEBHOOK_BYTES);
    if (!capped.ok) return capped.response;
    const { extractDeliveryId, normalizeHeaders, verifyEdgeWebhookRequest } = yield* Effect.promise(
      () => import("./security/webhook-auth.js"),
    );
    const edgeAuth = yield* Effect.promise(() => verifyEdgeWebhookRequest(request, capped.bytes, env, hookId, token));
    if (!edgeAuth.ok) {
      return Response.json({ ok: false, error: edgeAuth.error }, { status: edgeAuth.status });
    }
    const rawBody = new TextDecoder().decode(capped.bytes);
    const payload = capped.bytes.byteLength > 0 ? decodeJsonBody(rawBody) : Option.some<unknown>({});
    if (Option.isNone(payload)) return Response.json({ ok: false, error: "invalid_json" }, { status: 400 });
    const deliveryId = yield* Effect.promise(() => extractDeliveryId(request.headers, capped.bytes));
    const headers = normalizeHeaders(request.headers);
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(owner));
    const res = yield* Effect.promise(() => stub.enqueueWebhook({
      hookId,
      deliveryId,
      token,
      headers,
      rawBody,
      payload: payload.value,
      verifiedAtEdge: edgeAuth.verifiedAtEdge,
      filterPlugin,
      channelId,
    }));
    const status = res.accepted ? 202 : res.code === "webhook_disabled" ? 403 : 401;
    return Response.json(res, { status });
  }

  return null;
});

const handleHtmlVisual = Effect.fn("Worker.visual")(function* (request: Request, url: URL, env: Env, owner: string) {
  const decoded = decodePathId(url.pathname, "/api/visuals/");
  if (!decoded.ok) return decoded.response;
  const version = url.searchParams.get("v")?.trim();
  const stub = () => {
    const hint = locationHintFor(request);
    return env.TOCK_DO.get(env.TOCK_DO.idFromName(owner), hint ? { locationHint: hint } : undefined);
  };
  if (!version) {
    const rendered = yield* Effect.promise(() => stub().renderHtmlVisual(decoded.id, url.origin));
    if (!rendered) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    return new Response(rendered.document, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-cache",
        "x-content-type-options": "nosniff",
      },
    });
  }
  const etag = `"v-${version}"`;
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": VISUAL_IMMUTABLE_CACHE,
    etag,
    "x-content-type-options": "nosniff",
  };
  if (ifNoneMatch(request.headers.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
  const cache = defaultEdgeCache();
  const cacheKey = cache
    ? new Request(
        `${VISUAL_CACHE_ORIGIN}/visual/${(yield* Effect.promise(() => sha256Hex(owner))).slice(0, 32)}/${encodeURIComponent(decoded.id)}?v=${encodeURIComponent(version)}`,
      )
    : null;
  if (cache && cacheKey) {
    const cached = yield* Effect.promise(() => cache.match(cacheKey).catch(() => undefined));
    if (cached) return new Response(cached.body, { status: 200, headers });
  }
  const rendered = yield* Effect.promise(() => stub().renderHtmlVisual(decoded.id, url.origin));
  if (!rendered) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  const response = new Response(rendered.document, { headers });
  if (cache && cacheKey) {
    const stored = new Response(rendered.document, {
      headers: { ...headers, "cache-control": "public, max-age=31536000, immutable" },
    });
    yield* Effect.promise(() => cache.put(cacheKey, stored).catch(() => undefined));
  }
  return response;
});

/** Routes behind authentication, for `owner`. */
const handleAuthed = Effect.fn("Worker.authed")(function* (
  request: Request,
  url: URL,
  env: Env,
  owner: string,
  nowMs: number,
  ctx?: ExecutionContext,
) {
  if (url.pathname.startsWith("/api/visuals/") && request.method === "GET") {
    return yield* handleHtmlVisual(request, url, env, owner);
  }

  const hint = locationHintFor(request);
  const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(owner), hint ? { locationHint: hint } : undefined);

  if (url.pathname.startsWith("/mcp/oauth/") || url.pathname.startsWith("/api/mcp/oauth/")) {
    return yield* Effect.promise(() => stub.fetch(request));
  }

  if (url.pathname === "/api/status" && request.method === "GET") return Response.json(yield* Effect.promise(() => stub.getHealth()));

  if (url.pathname === "/api/export" && request.method === "GET") {
    const zipBytes = yield* Effect.promise(() => stub.exportBackup());
    return new Response(zipBytes, {
      status: 200,
      headers: {
        "content-type": "application/zip",
        "content-length": String(zipBytes.byteLength),
        "content-disposition": 'attachment; filename="kiko-backup.zip"',
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  if (url.pathname === "/api/import" && request.method === "POST") {
    const capped = yield* readCappedOr413(request, MAX_BACKUP_IMPORT_BYTES);
    if (!capped.ok) return capped.response;
    if (capped.bytes.byteLength === 0) return Response.json({ ok: false, error: "empty_backup" }, { status: 400 });
    const imported = yield* Effect.result(attempt(() => stub.importBackup(capped.bytes)));
    if (Result.isSuccess(imported)) return Response.json({ ok: true, restored: imported.success.restored });
    const refused = imported.failure.cause;
    if (isInvalidBackupError(refused)) return Response.json({ ok: false, error: refused.message }, { status: 400 });
    return yield* Effect.die(refused);
  }

  if (url.pathname === "/api/memory/revisions" && request.method === "GET") {
    return Response.json({ revisions: yield* Effect.promise(() => stub.listMemoryRevisions()) });
  }
  const memRestoreMatch = url.pathname.match(/^\/api\/memory\/revisions\/(\d+)\/restore$/);
  if (memRestoreMatch && request.method === "POST") {
    return Response.json(yield* Effect.promise(() => stub.restoreMemoryRevision(Number(memRestoreMatch[1]))));
  }

  if (url.pathname === "/api/models" && request.method === "GET") {
    return Response.json({ models: yield* Effect.promise(() => stub.listAvailableModels(url.searchParams.get("provider") ?? undefined)) });
  }
  if (url.pathname === "/api/sessions" && request.method === "GET") return Response.json(yield* Effect.promise(() => stub.listSessions()));
  if (url.pathname === "/api/providers" && request.method === "GET") {
    return Response.json({ providers: yield* Effect.promise(() => stub.listProviders()) });
  }

  const providerCredMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/credential$/);
  if (providerCredMatch) {
    const decodedProvider = decodeSegment(providerCredMatch[1]!);
    if (Option.isNone(decodedProvider)) return Response.json({ ok: false, error: "invalid_provider_id" }, { status: 400 });
    const providerId = decodedProvider.value;
    if (request.method === "POST") {
      const parsed = yield* parseJsonBody(request, HttpBodies.providerCredential);
      return parsed.ok ? Response.json(yield* Effect.promise(() => stub.setProviderCredential(providerId, parsed.value.apiKey))) : parsed.response;
    }
    if (request.method === "DELETE") return Response.json(yield* Effect.promise(() => stub.deleteProviderCredential(providerId)));
  }

  if (url.pathname === "/api/settings" && request.method === "PATCH") {
    const parsed = yield* parseJsonBody(request, HttpBodies.settingsPatch);
    return parsed.ok ? Response.json(yield* Effect.promise(() => stub.updateSettings(parsed.value))) : parsed.response;
  }

  if (url.pathname === "/api/secrets" && request.method === "GET") {
    return Response.json({ secrets: yield* Effect.promise(() => stub.listSecrets()) });
  }
  if (url.pathname === "/api/secrets" && request.method === "POST") {
    const parsed = yield* parseJsonBody(request, HttpBodies.secretSet);
    if (!parsed.ok) return parsed.response;
    const { name, value, description, scopes, origin } = parsed.value;
    return Response.json(yield* Effect.promise(() => stub.setSecret(name, value, description, scopes, origin)));
  }

  if (url.pathname === "/api/files" && request.method === "GET") {
    return Response.json({ files: yield* Effect.promise(() => stub.listFiles(url.searchParams.get("sessionId") ?? undefined)) });
  }
  if (url.pathname === "/api/files" && request.method === "POST") {
    const { handleFileUpload } = yield* Effect.promise(() => import("./http/files.js"));
    return yield* handleFileUpload(request, url, env, stub);
  }
  if (url.pathname.startsWith("/api/files/") && request.method === "POST") {
    const { handleFileExtract, handleFileFastUploadRequest } = yield* Effect.promise(() => import("./http/files.js"));
    const fastUpload = yield* handleFileFastUploadRequest(request, url, env, owner, () => stub);
    if (fastUpload) return fastUpload;
    const extractMatch = url.pathname.match(/^\/api\/files\/([^/]+)\/extract$/);
    if (extractMatch) {
      const decoded = decodeSegment(extractMatch[1]!);
      if (Option.isNone(decoded)) return Response.json({ ok: false, error: "invalid_file_id" }, { status: 400 });
      return yield* handleFileExtract(decoded.value, stub);
    }
  }
  if (url.pathname.startsWith("/api/files/") && (request.method === "GET" || request.method === "HEAD")) {
    const decoded = decodePathId(url.pathname, "/api/files/");
    if (!decoded.ok) return decoded.response;
    const { handleFileDownload } = yield* Effect.promise(() => import("./http/files.js"));
    return yield* handleFileDownload(request, decoded.id, env, stub);
  }
  if (url.pathname === "/api/workspace/raw" && (request.method === "GET" || request.method === "HEAD")) {
    const { handleWorkspaceFileDownload } = yield* Effect.promise(() => import("./http/files.js"));
    return yield* handleWorkspaceFileDownload(request, url, stub);
  }

  if (url.pathname.startsWith("/api/artifacts")) {
    const { handleAuthenticatedArtifactRequest } = yield* Effect.promise(() => import("./http/artifacts.js"));
    const artifactApi = yield* handleAuthenticatedArtifactRequest(request, url, stub);
    if (artifactApi) return artifactApi;
  }

  const packageApi = yield* handleAuthenticatedPackageRequest(request, url, stub);
  if (packageApi) return packageApi;

  if (url.pathname === "/api/skills" && request.method === "GET") {
    return Response.json({ skills: yield* Effect.promise(() => stub.listSkills()) });
  }
  if (url.pathname === "/api/skills" && request.method === "POST") {
    const parsed = yield* parseJsonBody(request, HttpBodies.skillUpsert);
    return parsed.ok ? Response.json(yield* Effect.promise(() => stub.upsertSkill(parsed.value)), { status: 201 }) : parsed.response;
  }

  if (url.pathname === "/api/mcp/grants" && request.method === "GET") {
    return Response.json({ grants: yield* Effect.promise(() => stub.oauthListGrants(owner)) });
  }
  const revokeGrantMatch = url.pathname.match(/^\/api\/mcp\/grants\/([^/]+)$/);
  if (revokeGrantMatch && request.method === "DELETE") {
    const decodedGrant = decodeSegment(revokeGrantMatch[1]!);
    if (Option.isNone(decodedGrant)) return Response.json({ ok: false, error: "invalid_grant_id" }, { status: 400 });
    const grantId = decodedGrant.value;
    return Response.json({ revoked: yield* Effect.promise(() => stub.oauthRevokeGrant(owner, grantId)) });
  }

  if (url.pathname.startsWith("/api/sessions/") && request.method === "PATCH") {
    const decoded = decodePathId(url.pathname, "/api/sessions/");
    if (!decoded.ok) return decoded.response;
    const parsed = yield* parseJsonBody(request, HttpBodies.sessionConfigure);
    return parsed.ok ? Response.json(yield* Effect.promise(() => stub.configureSession(decoded.id, parsed.value))) : parsed.response;
  }

  if (url.pathname === "/api/chat" && request.method === "POST") {
    const parsed = yield* parseJsonBody(request, HttpBodies.chat);
    if (!parsed.ok) return parsed.response;
    const mod = yield* Effect.promise(() => import("./edge/edge-lease-handlers.js"));
    return yield* mod.handleEdgeChatJsonRequest(parsed.value, env, owner, stub, nowMs);
  }

  if (url.pathname === "/api/chat/stream" && request.method === "POST") {
    const mod = yield* Effect.promise(() => import("./edge/edge-lease-handlers.js"));
    return yield* mod.handleEdgeChatStreamRequest(request, env, owner, stub, nowMs, ctx);
  }

  if (url.pathname === "/api/chat/warm" && request.method === "POST") {
    const mod = yield* Effect.promise(() => import("./edge/edge-lease-handlers.js"));
    return yield* mod.handleEdgeChatWarmRequest(request, env, owner, stub, nowMs);
  }

  return Response.json({ ok: false, error: "not_found" }, { status: 404 });
});

const route = Effect.fn("Worker.fetch")(function* (request: Request, env: Env, ctx?: ExecutionContext) {
  const rawUrl = new URL(request.url);
  const normalizedPath = normalizeApiPath(rawUrl.pathname);
  const url = normalizedPath === rawUrl.pathname ? rawUrl : new URL(normalizedPath + rawUrl.search, rawUrl.origin);

  const asset = yield* serveAssets(request, url, env);
  if (asset) return asset;

  if (
    url.pathname === "/mcp" ||
    url.pathname.startsWith("/oauth/") ||
    url.pathname.startsWith("/.well-known/")
  ) {
    const { handleInboundMcpRequest } = yield* Effect.promise(() => import("./http/mcp.js"));
    const inboundMcp = yield* handleInboundMcpRequest(request, env);
    if (inboundMcp) return inboundMcp;
  }

  if (url.pathname === "/api/health") return health(env);

  const mismatch = protocolMismatch(request);
  if (mismatch) return mismatch;

  const nowMs = yield* Clock.currentTimeMillis;
  const publicResponse = yield* handlePublic(request, url, env, nowMs);
  if (publicResponse) return publicResponse;

  const verifier = yield* AccessVerifier.AccessVerifier;
  const auth = yield* Effect.result(verifier.verify(request, env));
  if (url.pathname === "/api/auth" && request.method === "GET") {
    return Result.isSuccess(auth)
      ? Response.json({ ok: true }, { headers: { "cache-control": "no-store" } })
      : unauthorized(auth.failure.reason);
  }
  if (url.pathname === "/mcp/oauth/callback" && request.method === "GET" && url.searchParams.has("state")) {
    const owner = Result.isSuccess(auth) ? auth.success : resolveRequestOwner(request, env);
    const hint = locationHintFor(request);
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(owner), hint ? { locationHint: hint } : undefined);
    return yield* Effect.promise(() => stub.fetch(request)).pipe(Effect.withSpan("Worker.handler"));
  }
  if (Result.isFailure(auth)) return unauthorized(auth.failure.reason);

  if (url.pathname === "/api/edge/io" && request.method === "POST") {
    const mod = yield* Effect.promise(() => import("./edge/edge-lease-handlers.js"));
    return yield* mod.handleEdgeIoRequest(request, env, auth.success, nowMs).pipe(Effect.withSpan("Worker.handler"));
  }

  if ((url.pathname === "/api/link" || url.pathname === "/api/link/icon") && request.method === "GET") {
    const { handleLink } = yield* Effect.promise(() => import("./http/links.js"));
    const cookieHeader = request.headers.get("cookie");
    const fixture =
      env.DEV_ALLOW_ANON === "1" && cookieHeader !== null && Cookies.parseHeader(cookieHeader)["kiko-link-fixture"] === "1";
    if (!fixture) {
      return yield* handleLink(url, (input, init) => fetch(input, init), caches.default, ctx ? (p) => ctx.waitUntil(p) : undefined);
    }
    const { fixtureFetch } = yield* Effect.promise(() => import("./http/link-fixtures.js"));
    const response = yield* handleLink(url, fixtureFetch, null);
    return new Response(response.body, {
      status: response.status,
      headers: { ...Object.fromEntries(response.headers), "cache-control": "no-store" },
    });
  }

  const safeMode = isSafeModeRequest(request, url);
  const authedRequest = safeMode ? withSafeModeHeader(request, url) : request;

  if (url.pathname === "/ws" && isWebSocketUpgrade(authedRequest)) {
    const hint = locationHintFor(authedRequest);
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(auth.success), hint ? { locationHint: hint } : undefined);
    // A Durable Object still starting up holds the upgrade; past the budget the client gets a typed 503 and retries.
    const upgraded = yield* upgradeWebSocket(authedRequest, url, stub, auth.success).pipe(
      Effect.withSpan("Worker.handler"),
      Effect.timeoutOption(Number(env.DO_START_BUDGET_MS ?? DO_START_BUDGET_MS)),
    );
    return Option.isSome(upgraded)
      ? upgraded.value
      : failure({ ok: false, error: "starting" }, 503, { "retry-after": "1" });
  }

  const response = yield* handleAuthed(authedRequest, url, env, auth.success, nowMs, ctx).pipe(Effect.withSpan("Worker.handler"));
  if (!safeMode || response.status === 101 || response.headers.get(SAFE_MODE_HEADER) === "1") {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set(SAFE_MODE_HEADER, "1");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
});

/** One request: CORS on every answer (errors included), Server-Timing from the request's spans. */
const serve = (request: Request, env: Env, ctx?: ExecutionContext) => {
  const preflight = corsPreflight(request, env);
  if (preflight) return Effect.succeed(preflight);
  return collectServerTiming(route(request, env, ctx), SERVER_TIMING_METRICS).pipe(
    Effect.map(([response, timings]) => {
      if (response.status === 101 || timings.length === 0) return response;
      const headers = new Headers(response.headers);
      headers.append("server-timing", formatServerTiming(timings));
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }),
    Effect.catchCause((cause) =>
      Effect.logError("worker handler failed", Cause.squash(cause)).pipe(Effect.as(failure({ ok: false, error: "internal_error" }, 500))),
    ),
    Effect.map((response) => withCors(request, env, response)),
  );
};

export default {
  fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    return workerRuntime.runPromise(serve(request, env, ctx));
  },

  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    const allowedDomain = env.EMAIL_DOMAIN?.trim().toLowerCase();
    const to = (message.to || "").trim();
    if (allowedDomain) {
      const atIdx = to.lastIndexOf("@");
      const recipientDomain = atIdx >= 0 ? to.slice(atIdx + 1).toLowerCase() : "";
      if (recipientDomain !== allowedDomain) {
        message.setReject(`Recipient domain "${recipientDomain}" is not allowed`);
        return;
      }
    }
    const owner = env.EMAIL_OWNER?.trim() || to || DEFAULT_LOCAL_OWNER;
    const subject = message.headers.get("subject") ?? "(no subject)";
    const messageId = message.headers.get("message-id");
    const raw = await new Response(message.raw).text();
    const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(owner));
    await stub.handleEmail(message.from, to, subject, raw, messageId);
  },

  async scheduled(controller: ScheduledController, env: Env, _ctx?: ExecutionContext): Promise<void> {
    if (!env.EDGE_KV) return;
    const mod = await import("./edge/edge-lease-handlers.js");
    await mod.runScheduledLivingPoll(controller, env);
  },
};
