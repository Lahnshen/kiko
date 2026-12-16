import {
  SLATE_LIMITS,
  type SlateApp,
  type SlateDelegatedTokenClaims,
} from "@kiko/protocol/slate";
import {
  reconcilePublicSlateApp,
  type PublicSlateMeta,
} from "./edge-public.js";
import {
  bearerToken,
  currentTimeMs,
  isRecord,
  jsonError,
  jsonResponse,
  MAX_CONTROL_BODY_BYTES,
  MAX_ERROR_MESSAGE_CHARS,
  MAX_ERROR_STACK_CHARS,
  readCappedText,
  resolveSessionOwner,
} from "./http-shared.js";
import type { SlateRouterDeps } from "./http-types.js";

interface ManagementDepsExtras {
  readonly basePath?: string;
  readonly isDelegatedToken?: boolean;
}

function managementExtras(deps: SlateRouterDeps): ManagementDepsExtras {
  return deps as SlateRouterDeps & ManagementDepsExtras;
}

function basePathForApp(deps: SlateRouterDeps, slug: string): string {
  const configured = managementExtras(deps).basePath;
  if (configured === "/") return "/";
  if (configured && configured.startsWith("/s/") && configured.endsWith("/")) return configured;
  if (deps.runtimeOrigin?.trim()) return "/";
  return `/s/${slug}/`;
}

function parseJsonRecordText(text: string): Record<string, unknown> | null {
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readJsonRecordBody(
  request: Request,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly response: Response }> {
  const capped = await readCappedText(request, maxBytes);
  if (!capped.ok) return capped;
  const value = parseJsonRecordText(capped.text);
  if (!value) return { ok: false, response: jsonError("invalid_body", 400) };
  return { ok: true, value };
}

function decodeSegment(raw: string): string | null {
  try {
    const value = decodeURIComponent(raw);
    return value ? value : null;
  } catch {
    return null;
  }
}

function appLocalUrl(slug: string): string {
  return `/s/${encodeURIComponent(slug)}/`;
}

function appPublicUrl(slug: string): string {
  return `https://a-${slug}.kiko.works/`;
}

function withAppUrls(app: SlateApp): Record<string, unknown> {
  return {
    ...app,
    url: appLocalUrl(app.slug),
    publicUrl: appPublicUrl(app.slug),
  };
}

async function reconcileAppPublic(
  deps: SlateRouterDeps,
  owner: string,
  app: SlateApp,
  forceUnpublish = false,
): Promise<PublicSlateMeta | null> {
  return reconcilePublicSlateApp({
    r2: deps.r2,
    owner,
    app,
    getVersion: (target) => deps.getVersion(owner, target, target.activeVersionId),
    ...(deps.runtimeOrigin ? { runtimeOrigin: deps.runtimeOrigin } : {}),
    basePath: basePathForApp(deps, app.slug),
    forceUnpublish,
  });
}

async function handleListApps(
  request: Request,
  url: URL,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "GET" } },
    );
  }
  const owner = await resolveSessionOwner(request, deps);
  if (!owner) return jsonError("unauthorized", 401);
  const apps = await deps.listApps(owner);
  const lifecycle = url.searchParams.get("lifecycle");
  const filtered =
    lifecycle === "active" || lifecycle === "archived"
      ? apps.filter((app) => app.lifecycle === lifecycle)
      : apps;
  return jsonResponse({ ok: true, apps: filtered.map(withAppUrls) });
}

async function handleGetApp(
  request: Request,
  url: URL,
  owner: string,
  idOrSlug: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "GET" } },
    );
  }
  const app = await deps.getApp(owner, idOrSlug);
  if (!app) return jsonError("app_not_found", 404);
  const rawLimit = Number(url.searchParams.get("limit") ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50;
  const [versions, errors] = await Promise.all([
    deps.listVersions(owner, app),
    deps.listErrors(owner, app, limit),
  ]);
  const localUrl = appLocalUrl(app.slug);
  const publicUrl = appPublicUrl(app.slug);
  const publicLive = app.visibility === "public" && app.lifecycle === "active";
  return jsonResponse({
    ok: true,
    app,
    versions,
    errors,
    url: localUrl,
    publicUrl,
    liveUrl: publicLive ? publicUrl : localUrl,
  });
}

async function handleRestoreApp(
  request: Request,
  owner: string,
  id: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "POST" } },
    );
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  const parsed = await readJsonRecordBody(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const versionId = parsed.value.versionId;
  if (typeof versionId !== "string" || !versionId.trim()) return jsonError("invalid_body", 400);
  const restored = await deps.restoreVersion(owner, app, versionId.trim());
  if (!restored) return jsonError("version_not_found", 404);
  await reconcileAppPublic(deps, owner, restored);
  return jsonResponse({ ok: true, app: restored });
}

async function handleArchiveApp(
  request: Request,
  owner: string,
  id: string,
  archive: boolean,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "POST" } },
    );
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  const updated = await deps.setLifecycle(owner, app, archive ? "archived" : "active");
  if (!updated) return jsonError("app_not_found", 404);
  await reconcileAppPublic(deps, owner, updated);
  return jsonResponse({ ok: true, app: updated });
}

async function handleVisibilityApp(
  request: Request,
  owner: string,
  id: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "POST" } },
    );
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  const parsed = await readJsonRecordBody(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const visibilityRaw = parsed.value.visibility;
  if (visibilityRaw !== "private" && visibilityRaw !== "public") {
    return jsonError("invalid_visibility", 400);
  }
  const updated = await deps.setVisibility(owner, app, visibilityRaw);
  if (!updated) return jsonError("app_not_found", 404);
  const meta = await reconcileAppPublic(deps, owner, updated);
  if (updated.visibility === "public" && deps.r2 && !meta) {
    return jsonError("version_not_found", 404);
  }
  return jsonResponse({ ok: true, app: updated, ...(meta ? { meta } : {}) });
}

async function handleDeleteApp(
  request: Request,
  owner: string | null,
  id: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "DELETE") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "DELETE" } },
    );
  }
  const token = bearerToken(request);
  const sharedDelegated = managementExtras(deps).isDelegatedToken === true;
  if (!owner) {
    if (sharedDelegated || token !== null) {
      return jsonError("delegated_token_forbidden_for_delete", 403);
    }
    return jsonError("unauthorized", 401);
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  if (sharedDelegated || (token !== null && (await deps.verifyDelegatedToken(token, app.id)) !== null)) {
    return jsonError("delegated_token_forbidden_for_delete", 403);
  }
  const deleted = await deps.deleteApp(owner, app);
  if (deleted === false) return jsonError("app_not_found", 404);
  await reconcileAppPublic(deps, owner, app, true);
  return jsonResponse({ ok: true, deleted: true });
}

function healthReportText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (!Array.isArray(value)) return null;
  const parts: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      if (entry.trim()) parts.push(entry.trim());
    } else if (typeof entry === "number" || typeof entry === "boolean") {
      parts.push(String(entry));
    } else if (entry !== null && entry !== undefined) {
      try {
        const encoded = JSON.stringify(entry);
        if (encoded) parts.push(encoded);
      } catch {
        // Ignore unserializable health entries.
      }
    }
  }
  return parts.length > 0 ? parts.join("; ") : null;
}

async function handleHealthApp(
  request: Request,
  owner: string,
  id: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "POST" } },
    );
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  const parsed = await readJsonRecordBody(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  if (parsed.value.ok === false) {
    const rawVersionId = parsed.value.versionId;
    const versionId =
      typeof rawVersionId === "string" && rawVersionId.trim()
        ? rawVersionId.trim().slice(0, 200)
        : app.activeVersionId;
    const errorsText = healthReportText(parsed.value.errors);
    const issuesText = healthReportText(parsed.value.issues);
    const message =
      [errorsText, issuesText].filter((entry): entry is string => entry !== null).join("; ") ||
      "slate_health_check_failed";
    const rawStack = parsed.value.stack;
    const stack =
      typeof rawStack === "string" && rawStack.trim()
        ? rawStack.trim().slice(0, MAX_ERROR_STACK_CHARS)
        : null;
    await deps.recordError(owner, app, {
      versionId,
      phase: "runtime",
      message: message.slice(0, MAX_ERROR_MESSAGE_CHARS),
      stack,
    });
  }
  return jsonResponse({ ok: true });
}

async function handleMintToken(
  request: Request,
  owner: string,
  id: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "POST" } },
    );
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  const parsed = await readJsonRecordBody(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const rawScope = parsed.value.scope;
  const scope = rawScope === undefined || rawScope === null ? "read" : rawScope;
  if (scope !== "read" && scope !== "write") return jsonError("invalid_scope", 400);
  const rawActor = parsed.value.actor;
  const actor =
    typeof rawActor === "string" && rawActor.trim() ? rawActor.trim().slice(0, 128) : "owner";
  const nowSeconds = Math.floor(currentTimeMs(deps) / 1000);
  const claims: SlateDelegatedTokenClaims = {
    sub: owner,
    actor,
    appId: app.id,
    scope,
    iat: nowSeconds,
    exp: nowSeconds + SLATE_LIMITS.delegatedTokenTtlSeconds,
  };
  const token = await deps.signDelegatedToken(claims);
  return jsonResponse({
    ok: true,
    token,
    scope,
    actor,
    expiresIn: SLATE_LIMITS.delegatedTokenTtlSeconds,
    expiresAt: claims.exp,
    claims,
  });
}

async function handleCreateShare(
  request: Request,
  owner: string,
  id: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "POST" } },
    );
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  const parsed = await readJsonRecordBody(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const rawVersionId = parsed.value.versionId;
  if (rawVersionId !== undefined && rawVersionId !== null && typeof rawVersionId !== "string") {
    return jsonError("invalid_version_id", 400);
  }
  const versionId =
    typeof rawVersionId === "string" && rawVersionId.trim() ? rawVersionId.trim() : undefined;
  if (!deps.createShareLink) return jsonError("not_supported", 501);
  const created = await deps.createShareLink(owner, app, versionId);
  if (!created) return jsonError("version_not_found", 404);
  const shareUrl = `${appLocalUrl(created.app.slug)}?__slate_share=${encodeURIComponent(created.token)}`;
  return jsonResponse({
    ok: true,
    app: created.app,
    token: created.token,
    pinnedVersionId: created.pinnedVersionId,
    shareUrl,
  });
}

async function handleRevokeShare(
  request: Request,
  owner: string,
  id: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "DELETE") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "DELETE" } },
    );
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  if (!deps.revokeShareLink) return jsonError("not_supported", 501);
  const updated = await deps.revokeShareLink(owner, app);
  if (!updated) return jsonError("app_not_found", 404);
  return jsonResponse({ ok: true, app: updated });
}

async function handleListWebhooks(
  request: Request,
  owner: string,
  id: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "GET" } },
    );
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  const version = await deps.getVersion(owner, app, app.activeVersionId);
  const webhooks = (version?.serverMeta?.webhooks ?? []).map((webhook) => ({
    ...webhook,
    path: "/s/" + app.slug + "/webhook/" + webhook.name,
  }));
  return jsonResponse({ ok: true, webhooks });
}

async function handleListEventSubscriptions(
  request: Request,
  owner: string,
  id: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "GET") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "GET" } },
    );
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  if (!deps.listEventSubscriptions) return jsonError("not_supported", 501);
  const subscriptions = await deps.listEventSubscriptions(owner, app.slug);
  return jsonResponse({ ok: true, subscriptions });
}

async function handleSubscribeEvent(
  request: Request,
  owner: string,
  id: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "POST" } },
    );
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  const parsed = await readJsonRecordBody(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return parsed.response;
  const { eventName, targetKind, targetId, promptTemplate } = parsed.value;
  if (typeof eventName !== "string" || !eventName.trim()) {
    return jsonError("invalid_event_name", 400);
  }
  if (targetKind !== "routine" && targetKind !== "agent") {
    return jsonError("invalid_target_kind", 400);
  }
  if (typeof targetId !== "string" || !targetId.trim()) return jsonError("invalid_target_id", 400);
  if (
    promptTemplate !== undefined &&
    promptTemplate !== null &&
    typeof promptTemplate !== "string"
  ) {
    return jsonError("invalid_prompt_template", 400);
  }
  if (!deps.subscribeEvent) return jsonError("not_supported", 501);
  const subscription = await deps.subscribeEvent(owner, {
    appSlug: app.slug,
    eventName: eventName.trim(),
    targetKind,
    targetId: targetId.trim(),
    promptTemplate: typeof promptTemplate === "string" ? promptTemplate : null,
  });
  return jsonResponse({ ok: true, subscription });
}

async function handleUnsubscribeEvent(
  request: Request,
  owner: string,
  id: string,
  subscriptionId: string,
  deps: SlateRouterDeps,
): Promise<Response> {
  if (request.method !== "DELETE") {
    return jsonResponse(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { allow: "DELETE" } },
    );
  }
  const app = await deps.getApp(owner, id);
  if (!app) return jsonError("app_not_found", 404);
  if (!deps.unsubscribeEvent) return jsonError("not_supported", 501);
  const removed = await deps.unsubscribeEvent(owner, subscriptionId);
  if (!removed) return jsonError("subscription_not_found", 404);
  return jsonResponse({ ok: true, removed: true });
}

export async function handleManagementRequest(
  request: Request,
  url: URL,
  deps: SlateRouterDeps,
): Promise<Response> {
  const rest = url.pathname.slice("/api/slate".length);
  const segments = rest.split("/").filter(Boolean);
  if (segments.length === 1 && segments[0] === "apps") {
    return handleListApps(request, url, deps);
  }
  if (segments[0] !== "apps" || segments.length < 2) {
    return jsonError("not_found", 404);
  }
  const rawId = segments[1];
  if (!rawId) return jsonError("not_found", 404);
  const id = decodeSegment(rawId);
  if (!id) return jsonError("invalid_id", 400);

  if (segments.length === 2) {
    if (request.method === "DELETE") {
      const owner = await resolveSessionOwner(request, deps);
      return handleDeleteApp(request, owner, id, deps);
    }
    const owner = await resolveSessionOwner(request, deps);
    if (!owner) return jsonError("unauthorized", 401);
    return handleGetApp(request, url, owner, id, deps);
  }

  if (segments[2] === "events" && segments[3] === "subscriptions") {
    const owner = await resolveSessionOwner(request, deps);
    if (!owner) return jsonError("unauthorized", 401);
    if (segments.length === 4) {
      if (request.method === "GET") {
        return handleListEventSubscriptions(request, owner, id, deps);
      }
      if (request.method === "POST") return handleSubscribeEvent(request, owner, id, deps);
      return jsonResponse(
        { ok: false, error: "method_not_allowed" },
        { status: 405, headers: { allow: "GET, POST" } },
      );
    }
    if (segments.length === 5) {
      const subscriptionId = decodeSegment(segments[4]!);
      if (!subscriptionId) return jsonError("invalid_id", 400);
      return handleUnsubscribeEvent(request, owner, id, subscriptionId, deps);
    }
    return jsonError("not_found", 404);
  }

  if (segments.length !== 3) return jsonError("not_found", 404);
  const action = segments[2]!;
  const owner = await resolveSessionOwner(request, deps);
  if (!owner) return jsonError("unauthorized", 401);
  switch (action) {
    case "restore":
      return handleRestoreApp(request, owner, id, deps);
    case "archive":
      return handleArchiveApp(request, owner, id, true, deps);
    case "unarchive":
      return handleArchiveApp(request, owner, id, false, deps);
    case "visibility":
      return handleVisibilityApp(request, owner, id, deps);
    case "health":
      return handleHealthApp(request, owner, id, deps);
    case "token":
      return handleMintToken(request, owner, id, deps);
    case "share":
      if (request.method === "POST") return handleCreateShare(request, owner, id, deps);
      if (request.method === "DELETE") return handleRevokeShare(request, owner, id, deps);
      return jsonResponse(
        { ok: false, error: "method_not_allowed" },
        { status: 405, headers: { allow: "POST, DELETE" } },
      );
    case "webhooks":
      return handleListWebhooks(request, owner, id, deps);
    default:
      return jsonError("not_found", 404);
  }
}

export async function handleSlateManagementRequest(
  request: Request,
  deps: SlateRouterDeps,
): Promise<Response> {
  const url = new URL(request.url);
  return handleManagementRequest(request, url, deps);
}
