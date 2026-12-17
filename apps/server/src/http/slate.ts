import * as Effect from "effect/Effect";
import type { SlateHttpRequestInput, SlateHttpResult, SlateWebhookInput, TockDO } from "../do/index.js";
import { bytesToBase64, constantTimeEqual } from "../lib/crypto.js";
import { bearerToken, DEFAULT_LOCAL_OWNER } from "../security/access.js";
import type { WorkerEnv as Env } from "../worker-env.js";

function resolveActorRealtimeStub(
  env: Env,
  owner: string,
  appId: string,
): { readonly fetch: (request: Request) => Promise<Response> } | null {
  const ns = env.TOCK_ACTOR_DO;
  if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") return null;
  return ns.get(ns.idFromName(`slate:${owner}:${appId}`)) as unknown as {
    readonly fetch: (request: Request) => Promise<Response>;
  };
}

export function withCacheControl(response: Response, cacheControl: string, onlyIfUnset = false): Response {
  if (onlyIfUnset && response.headers.has("cache-control")) return response;
  const headers = new Headers(response.headers);
  headers.set("cache-control", cacheControl);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Static assets and the SPA shell, for the self-hosted Worker that serves the web build itself. */
export const serveAssets = Effect.fn("Worker.assets")(function* (request: Request, url: URL, env: Env) {
  const assets = env.ASSETS;
  if (url.pathname.startsWith("/slate-runtime/") && assets) {
    const asset = yield* Effect.promise(() => assets.fetch(request));
    if (asset.headers.get("content-type")?.startsWith("text/html")) {
      return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    }
    if (asset.status === 200) {
      const headers = new Headers(asset.headers);
      const immutable = url.pathname.startsWith("/slate-runtime/v2/fonts/");
      headers.set(
        "cache-control",
        immutable ? "public, max-age=31536000, immutable" : "public, max-age=300, stale-while-revalidate=86400",
      );
      headers.set("access-control-allow-origin", "*");
      return new Response(asset.body, {
        status: 200,
        statusText: asset.statusText,
        headers,
      });
    }
    return asset;
  }
  if (url.pathname.startsWith("/assets/") && assets) {
    const asset = yield* Effect.promise(() => assets.fetch(request));
    if (asset.headers.get("content-type")?.startsWith("text/html")) {
      return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
    }
    // `_headers` does not apply to run_worker_first Worker responses, so set the
    // immutable cache header for hashed assets explicitly.
    if (asset.status === 200) {
      return withCacheControl(asset, "public, max-age=31536000, immutable");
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
      url.pathname.startsWith("/s/") ||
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

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

/** Strips gateway authentication and internal routing headers before user app code can observe them. */
function headersForApp(request: Request, env: Env): Record<string, string> {
  const record: Record<string, string> = {};
  const accessKey = env.KIKO_ACCESS_KEY?.trim();
  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower.startsWith("x-kiko-slate-")) return;
    if (lower === "authorization" && accessKey && value.trim() === `Bearer ${accessKey}`) return;
    record[key] = value;
  });
  return record;
}

function decodeSlateSlug(rawSlug: string): string {
  try {
    return decodeURIComponent(rawSlug);
  } catch {
    return rawSlug;
  }
}

function webhookHookName(subpath: string): string | null {
  if (!subpath.startsWith("/webhook/")) return null;
  const raw = subpath.slice("/webhook/".length);
  if (!raw || raw.includes("/")) return null;
  return decodeSlateSlug(raw);
}

type SlateGatewayViewer = "owner" | "public" | "mcp" | "webhook" | "share";

interface SlateGatewayContext {
  readonly trusted: boolean;
  readonly viewer: SlateGatewayViewer | null;
  readonly origin: string | null;
}

function parseHttpOrigin(raw: string | null): string | null {
  const value = raw?.trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function resolveSlateGatewayContext(request: Request, env: Env): SlateGatewayContext {
  const expected = env.KIKO_ACCESS_KEY?.trim() ?? "";
  const presented = request.headers.get("x-kiko-slate-gateway")?.trim() ?? "";
  if (!expected || !presented || !constantTimeEqual(presented, expected)) {
    return { trusted: false, viewer: null, origin: null };
  }
  const rawViewer = request.headers.get("x-kiko-slate-viewer")?.trim().toLowerCase();
  const viewer: SlateGatewayViewer | null =
    rawViewer === "owner" ||
    rawViewer === "public" ||
    rawViewer === "mcp" ||
    rawViewer === "webhook" ||
    rawViewer === "share"
      ? rawViewer
      : null;
  return {
    trusted: true,
    viewer,
    origin: parseHttpOrigin(request.headers.get("x-kiko-slate-origin")),
  };
}

function slateResponseFromResult(result: SlateHttpResult, method: string): Response {
  const headers = new Headers(result.headers);
  const emptyBody = method === "HEAD" || result.status === 204 || result.status === 304;
  return new Response(emptyBody || result.body === "" ? null : result.body, {
    status: result.status,
    headers,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shareTokenFromRequest(request: Request, url: URL): string | null {
  const query = url.searchParams.get("__slate_share")?.trim();
  if (query) return query;
  const header = request.headers.get("x-slate-share-token")?.trim();
  return header || null;
}

function realtimeError(status: number, error: string): Response {
  return new Response(JSON.stringify({ ok: false, error }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function transformMcpSseFrame(frame: string): string | null {
  let eventName = "";
  const dataLines: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith("event:")) eventName = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (!eventName.startsWith("mcp.event:")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines.join("\n")) as unknown;
  } catch {
    return null;
  }
  const rpcEvent = eventName.slice("mcp.event:".length);
  const params =
    isRecord(parsed) && "topic" in parsed && "payload" in parsed
      ? parsed.payload
      : isRecord(parsed) && "payload" in parsed && !("slug" in parsed)
        ? { event: rpcEvent, slug: "", payload: parsed.payload }
        : parsed;
  return `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/slate/event", params })}\n\n`;
}

function transformMcpEventStream(upstream: Response, slug: string): Response {
  const stream = upstream.body;
  if (!stream) return upstream;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const drain = (flush: boolean): string => {
    let out = "";
    for (;;) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match) break;
      const frame = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const transformed = transformMcpSseFrame(frame);
      if (transformed !== null) {
        const withSlug = slug && transformed.includes('"slug":""')
          ? transformed.replace('"slug":""', `"slug":${JSON.stringify(slug)}`)
          : transformed;
        out += withSlug;
      }
    }
    if (flush && buffer.trim()) {
      const transformed = transformMcpSseFrame(buffer);
      if (transformed !== null) out += transformed;
      buffer = "";
    }
    return out;
  };
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            const out = drain(true);
            if (out) controller.enqueue(encoder.encode(out));
            controller.close();
            return;
          }
          buffer += decoder.decode(value, { stream: true });
          const out = drain(false);
          if (out) {
            controller.enqueue(encoder.encode(out));
            return;
          }
        }
      },
      async cancel(reason) {
        await reader.cancel(reason);
      },
    }),
    {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    },
  );
}

async function handleSlateRealtime(
  request: Request,
  url: URL,
  env: Env,
  stub: DurableObjectStub<TockDO>,
  input: {
    readonly slug: string;
    readonly subpath: string;
    readonly method: string;
    readonly isOwner: boolean;
    readonly owner: string;
  },
): Promise<Response | null> {
  const { slug, subpath, method, isOwner, owner } = input;
  if (method !== "GET") return null;
  const isMcpSse =
    subpath === "/mcp" && (request.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream");
  if (subpath !== "/ws" && subpath !== "/events" && !isMcpSse) return null;
  const shareToken = shareTokenFromRequest(request, url);
  const bearer = bearerToken(request);
  const auth = await stub.slateAuthorizeRealtime({
    slug,
    path: subpath,
    isOwner,
    ...(bearer !== null ? { bearerToken: bearer } : {}),
    ...(shareToken !== null ? { shareToken } : {}),
    owner,
  });
  if (!auth.ok) return realtimeError(auth.status, auth.error);
  const actorStub = resolveActorRealtimeStub(env, auth.owner, auth.appId);
  if (actorStub === null) return realtimeError(503, "slate_realtime_unavailable");
  const headers = new Headers(request.headers);
  headers.set("x-slate-viewer", auth.viewer);
  headers.delete("host");
  headers.delete("content-length");
  if (isMcpSse) {
    const upstream = await actorStub.fetch(new Request(`https://actor/events${url.search}`, { method: "GET", headers }));
    if (!upstream.ok) return upstream;
    return transformMcpEventStream(upstream, slug);
  }
  return await actorStub.fetch(new Request(`https://actor${subpath}${url.search}`, { method: "GET", headers }));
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

/** Serves `/s/:slug` and `/s/:slug/*` before the authenticated route gate. */
export const handleSlatePublicOrAuthed = Effect.fn("Worker.slate")(function* (
  request: Request,
  url: URL,
  env: Env,
  authedOwner: string | null,
) {
  if (!url.pathname.startsWith("/s/")) return null;
  const rest = url.pathname.slice("/s/".length);
  if (!rest) return null;
  const slash = rest.indexOf("/");
  const rawSlug = slash === -1 ? rest : rest.slice(0, slash);
  if (!rawSlug) return null;
  const slug = decodeSlateSlug(rawSlug);
  const subpath = slash === -1 ? "/" : rest.slice(slash);
  const method = request.method.toUpperCase();
  const isRead = method === "GET" || method === "HEAD";
  const publicOwner = env.EMAIL_OWNER?.trim() || DEFAULT_LOCAL_OWNER;
  const owner = authedOwner ?? publicOwner;
  const gateway = resolveSlateGatewayContext(request, env);
  const gatewayViewer = gateway.trusted ? gateway.viewer : null;
  const isOwner =
    gatewayViewer === "owner"
      ? true
      : gatewayViewer === "public" || gatewayViewer === "mcp" || gatewayViewer === "share"
        ? false
        : authedOwner !== null;
  const runtimeOrigin = gateway.trusted && gateway.origin !== null ? gateway.origin : "";
  const basePath = runtimeOrigin ? "/" : `/s/${slug}/`;
  const isMcp = subpath === "/mcp";
  const isDelegatedToken = isMcp && (bearerToken(request) !== null || gatewayViewer === "mcp");

  const files = env.FILES;
  if (authedOwner === null && !isOwner && isRead && files) {
    const cached = yield* Effect.promise(() =>
      import("../slate/edge-public.js")
        .then(({ servePublicSlateApp }) =>
          servePublicSlateApp(request, files, {
            owner: publicOwner,
            slug,
            subpath,
            runtimeOrigin,
            basePath,
          }),
        )
        .catch(() => null),
    );
    if (cached) return cached;
  }

  const hint = locationHintFor(request);
  const stub = env.TOCK_DO.get(env.TOCK_DO.idFromName(owner), hint ? { locationHint: hint } : undefined);
  const realtime = yield* Effect.promise(() => handleSlateRealtime(request, url, env, stub, {
    slug, subpath, method, isOwner, owner,
  }));
  if (realtime !== null) return realtime;
  const hookName = webhookHookName(subpath);
  if (hookName !== null || gatewayViewer === "webhook") {
    if (hookName === null) {
      return new Response('{"ok":false,"error":"not_found"}', {
        status: 404,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
    if (method !== "POST") {
      return new Response('{"ok":false,"error":"method_not_allowed"}', {
        status: 405,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          allow: "POST",
        },
      });
    }
    const rawBody = yield* Effect.promise(() => request.arrayBuffer()).pipe(
      Effect.map((buffer) => new Uint8Array(buffer)),
    );
    const webhookInput: SlateWebhookInput = {
      slug,
      hookName,
      method,
      url: request.url,
      headers: headersForApp(request, env),
      body: new TextDecoder().decode(rawBody),
      rawBodyBase64: bytesToBase64(rawBody),
    };
    const result = yield* Effect.promise(() => stub.slateHandleWebhook(webhookInput));
    return slateResponseFromResult(result, method);
  }
  const body = isRead ? null : yield* Effect.promise(() => request.text());
  const input: SlateHttpRequestInput = {
    method,
    url: request.url,
    headers: headersForApp(request, env),
    body,
    isOwner,
    isDelegatedToken,
    owner,
    runtimeOrigin,
    basePath,
  };
  const result = yield* Effect.promise(() => stub.slateHandlePublicOrAuthed(input));
  return slateResponseFromResult(result, method);
});

export const handleSlateManagement = Effect.fn("Worker.slateManagement")(function* (
  request: Request,
  url: URL,
  stub: DurableObjectStub<TockDO>,
  owner: string,
) {
  if (!(url.pathname === "/api/slate" || url.pathname.startsWith("/api/slate/"))) return null;
  const method = request.method.toUpperCase();
  const isRead = method === "GET" || method === "HEAD";
  const body = isRead ? null : yield* Effect.promise(() => request.text());
  const input: SlateHttpRequestInput = {
    method,
    url: request.url,
    headers: headersToRecord(request.headers),
    body,
    isOwner: true,
    isDelegatedToken: false,
    owner,
    runtimeOrigin: "",
  };
  const result = yield* Effect.promise(() => stub.slateHandleManagement(input));
  return slateResponseFromResult(result, method);
});

