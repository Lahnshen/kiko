import { GatewayRefusal, isRelayOrigin, KIKO_GATEWAY_HEADER, selfHostedOrigin } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ControlPlaneEnv } from "./env.js";
import * as GatewaySession from "./GatewaySession.js";
import { fetchBackend } from "./ServerRelay.js";

/** Backend paths app.kiko.works passes through to the signed-in user's own backend: all of `/api` but its own, and `/ws`. */
export const isGatewayPath = (pathname: string): boolean =>
  (pathname.startsWith("/api/") && !pathname.startsWith("/api/control/")) ||
  pathname === "/ws";

/**
 * A backend origin the gateway forwards to: public HTTPS, as every deploy's workers.dev origin is and as a self-hosted
 * server must be, or a server linked through the relay. The session names it only after the control plane probed or
 * linked it, so this is a second line of defence.
 */
export const isForwardableOrigin = (origin: string): boolean => isRelayOrigin(origin) || selfHostedOrigin(origin) === origin;

/** The sandbox every backend response opens in: scripts and forms run, but never with app.kiko.works' origin. */
const BACKEND_CONTENT_SANDBOX = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads";

const GATEWAY_COOKIE = /(?:^|;\s*)__Host-kiko_gw=([^;]+)/;

/** Verified gateway sessions live in a small bounded isolate cache: verifying one costs a SHA-256 + AES-GCM open. */
const SESSION_CACHE_TTL_MS = 30_000;
const SESSION_CACHE_MAX_ENTRIES = 256;

interface CachedSession {
  readonly session: GatewaySession.Session;
  readonly masterKey: string;
  readonly expiresAt: number;
}

const sessionCache = new Map<string, CachedSession>();

const cookieValue = (headers: Headers): string | null => GATEWAY_COOKIE.exec(headers.get("cookie") ?? "")?.[1] ?? null;

const readCachedSession = (cookie: string, masterKey: string, now: number): GatewaySession.Session | null => {
  const cached = sessionCache.get(cookie);
  if (!cached) return null;
  // A rotated master key, an expired entry, or an expired session must all go back through full verification.
  if (cached.masterKey !== masterKey || cached.expiresAt <= now || cached.session.exp * 1000 <= now) {
    sessionCache.delete(cookie);
    return null;
  }
  return cached.session;
};

const cacheSession = (cookie: string, masterKey: string, session: GatewaySession.Session, now: number): void => {
  sessionCache.delete(cookie);
  sessionCache.set(cookie, { session, masterKey, expiresAt: now + SESSION_CACHE_TTL_MS });
  while (sessionCache.size > SESSION_CACHE_MAX_ENTRIES) {
    const oldest = sessionCache.keys().next().value;
    if (oldest === undefined) break;
    sessionCache.delete(oldest);
  }
};

/** Drops cached sessions for one Clerk user (disconnect, redeploy, token rotation), or all of them when omitted. */
export const invalidateSessionCache = (clerkUserId?: string): void => {
  if (clerkUserId === undefined) {
    sessionCache.clear();
    return;
  }
  for (const [cookie, cached] of sessionCache) {
    if (cached.session.sub === clerkUserId) sessionCache.delete(cookie);
  }
};

/** Drops the cached session carried by one request's cookie, on sign-out, without flushing other users. */
export const invalidateRequestSession = (headers: Headers): void => {
  const cookie = cookieValue(headers);
  if (cookie !== null) sessionCache.delete(cookie);
};

class BackendUnreachable extends Schema.TaggedError<BackendUnreachable, { readonly brand: unique symbol }>()("BackendUnreachable", {
  cause: Schema.Defect(),
}) {}

const refuse = (error: GatewayRefusal["error"], status: 401 | 403 | 404 | 502): Response =>
  Response.json({ ok: false, error } satisfies GatewayRefusal, {
    status,
    headers: { "cache-control": "no-store", [KIKO_GATEWAY_HEADER]: error },
  });

/** The headers the backend sees: the browser's, without app.kiko.works' cookies, and with the backend's access key. */
export const upstreamHeaders = (incoming: Headers, accessKey: string): Headers => {
  const headers = new Headers(incoming);
  headers.delete("cookie");
  headers.set("authorization", `Bearer ${accessKey}`);
  return headers;
};

/** A write or a WebSocket upgrade must come from app.kiko.works' own pages, on top of the cookie being SameSite=Strict. */
const fromOwnPages = (request: Request, url: URL) => {
  const reads = (request.method === "GET" || request.method === "HEAD") && request.headers.get("upgrade") === null;
  const origin = request.headers.get("origin");
  return reads ? origin === null || origin === url.origin : origin === url.origin;
};

/**
 * `/api/*` and `/ws` on app.kiko.works: opens the gateway session cookie, which names the user's backend as the control
 * plane sealed it from D1 (never from the request, so this is no open proxy), attaches the backend's access key and
 * passes the request and its answer through untouched, WebSocket upgrades included.
 */
export const forward = Effect.fn("Gateway.forward")(function* (request: Request, env: ControlPlaneEnv, parsedUrl?: URL) {
  const url = parsedUrl ?? new URL(request.url);
  if (!fromOwnPages(request, url)) return refuse("cross_origin", 403);
  const masterKey = env.CONTROL_PLANE_MASTER_KEY;
  if (!masterKey) return refuse("no_session", 401);
  const cookie = cookieValue(request.headers);
  if (cookie === null) return refuse("no_session", 401);

  const now = yield* Clock.currentTimeMillis;
  let backend = readCachedSession(cookie, masterKey, now);
  if (backend === null) {
    const session = yield* GatewaySession.read(request.headers, masterKey);
    if (Option.isNone(session)) return refuse("no_session", 401);
    backend = session.value;
    cacheSession(cookie, masterKey, backend, now);
  }
  if (!isForwardableOrigin(backend.origin)) return refuse("no_backend", 404);

  const startedAt = yield* Clock.currentTimeMillis;
  const answered = yield* Effect.tryPromise({
    try: () =>
      // A pass-through forwards the raw request, its streamed body and a WebSocket upgrade, which HttpClient does not model.
      fetchBackend(env, backend.origin, `${url.pathname}${url.search}`, {
        method: request.method,
        headers: upstreamHeaders(request.headers, backend.key),
        body: request.method === "GET" || request.method === "HEAD" ? null : request.body,
        redirect: "manual",
      }),
    catch: (cause) => new BackendUnreachable({ cause }),
  }).pipe(Effect.result);
  if (answered._tag === "Failure") {
    yield* Effect.logWarning("gateway could not reach the backend", backend.origin, answered.failure.cause);
    return refuse("backend_unreachable", 502);
  }
  const response = answered.success;
  if (response.webSocket) return response;
  // Cloudflare's own answer when the backend's workers.dev name resolves to nothing (error 1016): the Worker is gone.
  if (response.status === 530) return refuse("backend_unreachable", 502);
  const passed = new Response(response.body, response);
  passed.headers.delete("set-cookie");
  // Whatever the backend serves now comes from app.kiko.works itself. A page among it (a visual, an uploaded or
  // generated HTML file) must never run as this origin, where it could use the session: it opens sandboxed, in an
  // opaque origin, the way the app's own visual frames already embed it.
  passed.headers.append("content-security-policy", BACKEND_CONTENT_SANDBOX);
  passed.headers.set("x-content-type-options", "nosniff");
  passed.headers.append("server-timing", `gateway-upstream;dur=${(yield* Clock.currentTimeMillis) - startedAt}`);
  return passed;
});
