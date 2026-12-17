import type { SlateApp, SlateVersionDetail } from "@kiko/protocol/slate";
import {
  inlineScriptHashes,
  matchesSlateEtag,
  publicSlateEtag,
  slateContentTypeForPath,
  slateSecurityHeaders,
  type SlateFrameAncestors,
} from "./edge-public.js";
import { buildSlateHtml } from "./http-html.js";
import { handleMcpRequest } from "./http-mcp.js";
import {
  decodeAssetPath,
  isRecord,
  jsonError,
  jsonResponse,
  MAX_ERROR_BODY_BYTES,
  MAX_ERROR_MESSAGE_CHARS,
  MAX_ERROR_STACK_CHARS,
  readCappedText,
  resolveSessionOwner,
} from "./http-shared.js";
import type {
  SlateErrorInput,
  SlateOwnedApp,
  SlateRouterDeps,
  SlateRuntimeUser,
  SlateViewer,
} from "./http-types.js";

interface AppAccess {
  readonly owner: string;
  readonly app: SlateApp;
  readonly viewer: SlateViewer;
  readonly isOwner: boolean;
  readonly user: SlateRuntimeUser;
  readonly pinnedVersionId: string | null;
}

interface SlateRouteDepsExtras {
  readonly basePath?: string;
  readonly frameAncestors?: SlateFrameAncestors;
}

function routeExtras(deps: SlateRouterDeps): SlateRouteDepsExtras {
  return deps as SlateRouterDeps & SlateRouteDepsExtras;
}

function basePathForSlug(deps: SlateRouterDeps, slug: string): string {
  const configured = routeExtras(deps).basePath;
  if (configured === "/") return "/";
  if (configured && configured.startsWith("/s/") && configured.endsWith("/")) return configured;
  if (deps.runtimeOrigin?.trim()) return "/";
  return `/s/${slug}/`;
}

type AccessResult =
  | { readonly ok: true; readonly access: AppAccess }
  | { readonly ok: false; readonly response: Response };

function shareTokenFor(request: Request): string | null {
  const url = new URL(request.url);
  const query = url.searchParams.get("__slate_share")?.trim();
  if (query) return query;
  const header = request.headers.get("x-slate-share-token")?.trim();
  return header || null;
}

async function resolveShareAccess(
  owned: SlateOwnedApp,
  token: string,
  deps: SlateRouterDeps,
): Promise<AppAccess | null> {
  if (!deps.verifyShareToken) return null;
  const verified = await deps.verifyShareToken(owned.owner, owned.app.id, token);
  if (!verified.valid) return null;
  return {
    owner: owned.owner,
    app: verified.app,
    viewer: "share",
    isOwner: false,
    user: { viewer: "share", owner: null },
    pinnedVersionId: verified.pinnedVersionId,
  };
}

async function loadAccessVersion(
  deps: SlateRouterDeps,
  access: AppAccess,
): Promise<SlateVersionDetail | null> {
  const versionId = access.pinnedVersionId ?? access.app.activeVersionId;
  return deps.getVersion(access.owner, access.app, versionId);
}

async function resolveAppAccess(
  slug: string,
  request: Request,
  deps: SlateRouterDeps,
): Promise<AccessResult> {
  const owned = await deps.getAppBySlug(slug);
  if (!owned) return { ok: false, response: jsonError("app_not_found", 404) };
  const sessionOwner = await resolveSessionOwner(request, deps);
  const isOwner = sessionOwner !== null && sessionOwner === owned.owner;
  if (isOwner) {
    return {
      ok: true,
      access: {
        owner: owned.owner,
        app: owned.app,
        viewer: "owner",
        isOwner: true,
        user: { viewer: "owner", owner: owned.owner },
        pinnedVersionId: null,
      },
    };
  }
  const token = shareTokenFor(request);
  if (token !== null) {
    const shared = await resolveShareAccess(owned, token, deps);
    if (shared) return { ok: true, access: shared };
    if (owned.app.lifecycle === "archived") {
      return { ok: false, response: jsonError("app_not_found", 404) };
    }
    if (owned.app.visibility !== "public" || owned.app.lifecycle !== "active") {
      return { ok: false, response: jsonError("invalid_share_token", 401) };
    }
  }
  let viewer: SlateViewer;
  if (owned.app.visibility === "public" && owned.app.lifecycle === "active") {
    viewer = "public";
  } else if (owned.app.lifecycle === "archived") {
    return { ok: false, response: jsonError("app_not_found", 404) };
  } else if (sessionOwner !== null) {
    return { ok: false, response: jsonError("forbidden", 403) };
  } else {
    return { ok: false, response: jsonError("unauthorized", 401) };
  }
  return {
    ok: true,
    access: {
      owner: owned.owner,
      app: owned.app,
      viewer,
      isOwner,
      user: { viewer, owner: isOwner ? owned.owner : null },
      pinnedVersionId: null,
    },
  };
}

async function resolvePublicApiAccess(
  slug: string,
  request: Request,
  deps: SlateRouterDeps,
): Promise<AccessResult> {
  const owned = await deps.getAppBySlug(slug);
  if (!owned) return { ok: false, response: jsonError("app_not_found", 404) };
  const sessionOwner = await resolveSessionOwner(request, deps);
  const isOwner = sessionOwner !== null && sessionOwner === owned.owner;
  const readMethod = request.method === "GET" || request.method === "HEAD";
  if (isOwner) {
    return {
      ok: true,
      access: {
        owner: owned.owner,
        app: owned.app,
        viewer: "owner",
        isOwner: true,
        user: { viewer: "owner", owner: owned.owner },
        pinnedVersionId: null,
      },
    };
  }
  const token = shareTokenFor(request);
  if (token !== null) {
    const shared = await resolveShareAccess(owned, token, deps);
    if (shared) {
      if (!readMethod) {
        return { ok: false, response: jsonError("share_link_read_only", 403) };
      }
      return { ok: true, access: shared };
    }
    if (owned.app.lifecycle === "archived") {
      return { ok: false, response: jsonError("app_not_found", 404) };
    }
    if (owned.app.visibility !== "public" || owned.app.lifecycle !== "active") {
      return { ok: false, response: jsonError("invalid_share_token", 401) };
    }
  }
  if (owned.app.visibility === "public" && owned.app.lifecycle === "active" && readMethod) {
    return {
      ok: true,
      access: {
        owner: owned.owner,
        app: owned.app,
        viewer: "public",
        isOwner: false,
        user: { viewer: "public", owner: null },
        pinnedVersionId: null,
      },
    };
  }
  if (owned.app.lifecycle === "archived") {
    return { ok: false, response: jsonError("app_not_found", 404) };
  }
  if (sessionOwner !== null) {
    return { ok: false, response: jsonError("forbidden", 403) };
  }
  return { ok: false, response: jsonError("unauthorized", 401) };
}

function slateHtmlHeaders(
  version: SlateVersionDetail,
  runtimeOrigin: string | undefined,
  frameAncestors: SlateFrameAncestors | undefined,
  surface: SlateApp["surface"],
  scriptHashes: readonly string[],
): Headers {
  return new Headers({
    ...slateSecurityHeaders(version.serverMeta?.config.hosts ?? [], runtimeOrigin, frameAncestors, {
      surface,
      scriptHashes,
    }),
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-cache",
    etag: publicSlateEtag(version.id),
    vary: "Cookie, Authorization",
  });
}

function slateHtmlResponse(
  request: Request,
  version: SlateVersionDetail,
  html: string,
  runtimeOrigin: string | undefined,
  frameAncestors: SlateFrameAncestors | undefined,
  surface: SlateApp["surface"],
  scriptHashes: readonly string[],
): Response {
  const headers = slateHtmlHeaders(version, runtimeOrigin, frameAncestors, surface, scriptHashes);
  if (matchesSlateEtag(request.headers.get("if-none-match"), publicSlateEtag(version.id))) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : html, { status: 200, headers });
}

async function handlePageRequest(
  request: Request,
  url: URL,
  slug: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "GET, HEAD" } },
    );
  }
  const access = await resolveAppAccess(slug, request, deps);
  if (!access.ok) return access.response;
  const version = await loadAccessVersion(deps, access.access);
  if (!version) return jsonError("version_not_found", 404);
  const baseHref = url.pathname === `/s/${slug}` ? `/s/${slug}/` : undefined;
  const html = buildSlateHtml({
    app: access.access.app,
    version,
    viewer: access.access.viewer,
    runtimeOrigin: deps.runtimeOrigin,
    basePath: basePathForSlug(deps, slug),
    ...(baseHref ? { baseHref } : {}),
  });
  return slateHtmlResponse(
    request,
    version,
    html,
    deps.runtimeOrigin,
    routeExtras(deps).frameAncestors,
    access.access.app.surface,
    await inlineScriptHashes(html),
  );
}

async function handleAssetRequest(
  request: Request,
  rest: string,
  slug: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "GET, HEAD" } },
    );
  }
  const access = await resolveAppAccess(slug, request, deps);
  if (!access.ok) return access.response;
  const version = await loadAccessVersion(deps, access.access);
  if (!version) return jsonError("version_not_found", 404);
  const assetPath = decodeAssetPath(rest.slice("/_app/".length));
  const hosts = version.serverMeta?.config.hosts ?? [];
  const surface = access.access.app.surface;
  const securityHeaders = slateSecurityHeaders(
    hosts,
    deps.runtimeOrigin,
    routeExtras(deps).frameAncestors,
    { surface },
  );
  if (!assetPath || assetPath === "server.js" || assetPath === "server.ts") {
    return jsonResponse({ ok: false, error: "not_found" }, { status: 404, headers: securityHeaders });
  }
  const content = version.compiledFiles[assetPath];
  if (typeof content !== "string") {
    return jsonResponse({ ok: false, error: "not_found" }, { status: 404, headers: securityHeaders });
  }
  const versionQuery = new URL(request.url).searchParams.get("v");
  const immutable = versionQuery !== null && versionQuery === version.id;
  const isPublic = access.access.app.visibility === "public";
  const cacheControl = immutable
    ? isPublic
      ? "public, max-age=31536000, immutable"
      : "private, max-age=31536000, immutable"
    : isPublic
      ? "no-cache"
      : "private, no-store";
  const headers = new Headers({
    ...securityHeaders,
    "content-type": slateContentTypeForPath(assetPath),
    "cache-control": cacheControl,
    vary: "Cookie, Authorization",
  });
  return new Response(request.method === "HEAD" ? null : content, { status: 200, headers });
}

function proxyApiRequest(request: Request, rest: string, url: URL): Request {
  const target = new URL(rest + url.search, url.origin);
  const init: RequestInit = {
    method: request.method,
    headers: new Headers(request.headers),
    redirect: request.redirect,
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }
  return new Request(target.toString(), init);
}

async function handleApiRequest(
  request: Request,
  url: URL,
  rest: string,
  slug: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  const access = await resolvePublicApiAccess(slug, request, deps);
  if (!access.ok) return access.response;
  const version = await loadAccessVersion(deps, access.access);
  if (!version) return jsonError("version_not_found", 404);
  const proxied = proxyApiRequest(request, rest, url);
  return deps.runFetch(access.access.app, version, proxied, access.access.user);
}

async function handleErrorReport(
  request: Request,
  slug: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "POST" } },
    );
  }
  const access = await resolveAppAccess(slug, request, deps);
  if (!access.ok) return access.response;
  if (access.access.viewer === "share") {
    return jsonError("share_link_read_only", 403);
  }
  const capped = await readCappedText(request, MAX_ERROR_BODY_BYTES);
  if (!capped.ok) return capped.response;
  let parsed: unknown;
  try {
    parsed = JSON.parse(capped.text) as unknown;
  } catch {
    return jsonError("invalid_json", 400);
  }
  if (!isRecord(parsed)) return jsonError("invalid_body", 400);
  const rawMessage = parsed.message;
  if (typeof rawMessage !== "string" || !rawMessage.trim()) return jsonError("invalid_message", 400);
  const message = rawMessage.trim().slice(0, MAX_ERROR_MESSAGE_CHARS);
  const rawPhase = parsed.phase;
  if (
    rawPhase !== undefined &&
    rawPhase !== null &&
    rawPhase !== "load" &&
    rawPhase !== "render" &&
    rawPhase !== "runtime" &&
    rawPhase !== "server"
  ) {
    return jsonError("invalid_phase", 400);
  }
  const phase: SlateErrorInput["phase"] =
    rawPhase === "load" || rawPhase === "render" || rawPhase === "runtime" || rawPhase === "server"
      ? rawPhase
      : "runtime";
  const rawVersionId = parsed.versionId;
  if (rawVersionId !== undefined && rawVersionId !== null && typeof rawVersionId !== "string") {
    return jsonError("invalid_version_id", 400);
  }
  const versionId =
    typeof rawVersionId === "string" && rawVersionId.trim()
      ? rawVersionId.trim().slice(0, 200)
      : access.access.app.activeVersionId;
  const rawStack = parsed.stack;
  if (rawStack !== undefined && rawStack !== null && typeof rawStack !== "string") {
    return jsonError("invalid_stack", 400);
  }
  const stack =
    typeof rawStack === "string" && rawStack.trim()
      ? rawStack.trim().slice(0, MAX_ERROR_STACK_CHARS)
      : null;
  const recorded = await deps.recordError(access.access.owner, access.access.app, {
    versionId,
    phase,
    message,
    stack,
  });
  return jsonResponse({ ok: true, id: recorded?.id ?? null });
}

export async function handleRuntimeRequest(
  request: Request,
  url: URL,
  runtime: { readonly slug: string; readonly rest: string },
  deps: SlateRouterDeps,
): Promise<Response> {
  const { slug, rest } = runtime;
  if (rest === "/_error") return handleErrorReport(request, slug, deps);
  if (rest === "/mcp") return handleMcpRequest(request, slug, deps);
  if (rest === "/_app" || rest.startsWith("/_app/")) {
    if (!rest.startsWith("/_app/")) {
      return jsonResponse({ ok: false, error: "not_found" }, { status: 404 });
    }
    return handleAssetRequest(request, rest, slug, deps);
  }
  if (rest === "/api" || rest.startsWith("/api/")) {
    return handleApiRequest(request, url, rest, slug, deps);
  }
  if (rest === "/" || rest === "/index.html") {
    return handlePageRequest(request, url, slug, deps);
  }
  return jsonError("not_found", 404);
}
