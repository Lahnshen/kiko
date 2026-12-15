import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import type { ControlPlaneEnv } from "./env.js";

const COMPOSIO_UPSTREAM_ORIGIN = "https://backend.composio.dev/api/v3.1";
const CACHE_TTL_S = 900;
const FETCH_TIMEOUT = Duration.seconds(10);
const MAX_CURSOR_LEN = 256;
const MAX_SEARCH_LEN = 100;
const SLUG_RE = /^[a-z0-9_-]{1,80}$/i;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

const jsonError = (error: string, status: number): Response =>
  Response.json({ ok: false, error }, { status, headers: { "cache-control": "no-store", ...SECURITY_HEADERS } });

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function buildUpstreamUrl(
  url: URL,
):
  | { readonly ok: true; readonly upstream: string; readonly cacheKey: string }
  | { readonly ok: false; readonly error: string; readonly status: number } {
  if (url.pathname === "/api/control/composio/toolkits") {
    const params = new URLSearchParams();
    params.set("limit", String(clampInt(url.searchParams.get("limit"), 100, 1, 100)));
    params.set("sort_by", "usage");
    const search = url.searchParams.get("search")?.trim();
    if (search) {
      if (search.length > MAX_SEARCH_LEN) return { ok: false, error: "search_too_long", status: 400 };
      params.set("search", search);
    }
    const cursor = url.searchParams.get("cursor")?.trim();
    if (cursor) {
      if (cursor.length > MAX_CURSOR_LEN) return { ok: false, error: "invalid_cursor", status: 400 };
      params.set("cursor", cursor);
    }
    const qs = params.toString();
    return {
      ok: true,
      upstream: `${COMPOSIO_UPSTREAM_ORIGIN}/toolkits?${qs}`,
      cacheKey: `https://kiko-composio.cache/v1/toolkits?${qs}`,
    };
  }

  if (url.pathname === "/api/control/composio/tools") {
    const slug = url.searchParams.get("toolkit_slug")?.trim().toLowerCase() ?? "";
    if (!SLUG_RE.test(slug)) return { ok: false, error: "invalid_toolkit_slug", status: 400 };
    const limit = clampInt(url.searchParams.get("limit"), 60, 1, 60);
    const qs = new URLSearchParams({ toolkit_slug: slug, limit: String(limit) }).toString();
    return {
      ok: true,
      upstream: `${COMPOSIO_UPSTREAM_ORIGIN}/tools?${qs}`,
      cacheKey: `https://kiko-composio.cache/v1/tools?${qs}`,
    };
  }

  return { ok: false, error: "not_found", status: 404 };
}

function defaultEdgeCache(): Cache | null {
  if (typeof caches === "undefined") return null;
  const cfCaches = caches as CacheStorage & { readonly default?: Cache };
  return cfCaches.default ?? null;
}

export class ComposioCatalog extends Context.Service<
  ComposioCatalog,
  {
    readonly handle: (
      url: URL,
      env: ControlPlaneEnv,
      waitUntil?: (promise: Promise<unknown>) => void,
    ) => Effect.Effect<Response>;
  }
>()("@kiko/control-plane/ComposioCatalog") {}

export const layer = Layer.effect(
  ComposioCatalog,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;

    const handle = Effect.fn("ControlPlane.composioCatalog")(function* (
      url: URL,
      env: ControlPlaneEnv,
      waitUntil?: (promise: Promise<unknown>) => void,
    ) {
      const apiKey = env.COMPOSIO_API_KEY?.trim();
      if (!apiKey) return jsonError("composio_catalog_unconfigured", 503);

      const built = buildUpstreamUrl(url);
      if (!built.ok) return jsonError(built.error, built.status);

      const cache = defaultEdgeCache();
      const cacheReq = new Request(built.cacheKey, { method: "GET" });
      if (cache) {
        const hit = yield* Effect.promise(() => cache.match(cacheReq).catch(() => undefined));
        if (hit) return hit;
      }

      const req = HttpClientRequest.get(built.upstream).pipe(
        HttpClientRequest.setHeader("accept", "application/json"),
        HttpClientRequest.setHeader("user-agent", "kiko-control-plane"),
        HttpClientRequest.setHeader("x-api-key", apiKey),
      );

      type UpstreamOutcome = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly status: number };
      const fetched = yield* http
        .execute(req)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.flatMap((res): Effect.Effect<UpstreamOutcome, HttpClientError.HttpClientError> =>
            res.status >= 200 && res.status < 300
              ? Effect.map(res.text, (text): UpstreamOutcome => ({ ok: true, text }))
              : Effect.succeed<UpstreamOutcome>({ ok: false, status: res.status }),
          ),
          Effect.timeout(FETCH_TIMEOUT),
          Effect.result,
        );

      if (fetched._tag === "Failure") {
        return jsonError("composio_upstream_unreachable", 502);
      }
      if (!fetched.success.ok) {
        const st = fetched.success.status;
        return jsonError(`composio_upstream_http_${st}`, st >= 500 ? 502 : 503);
      }
      if (!fetched.success.text) return jsonError("composio_empty_response", 502);

      const response = new Response(fetched.success.text, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": `public, max-age=${CACHE_TTL_S}`,
          ...SECURITY_HEADERS,
        },
      });

      if (cache) {
        const store = cache.put(cacheReq, response.clone()).catch(() => undefined);
        if (waitUntil) waitUntil(store);
        else yield* Effect.promise(() => store);
      }
      return response;
    });

    return ComposioCatalog.of({ handle });
  }),
);
