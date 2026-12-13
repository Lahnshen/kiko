import { GatewayRefusal, KIKO_GATEWAY_HEADER } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ControlPlaneEnv } from "./env.js";
import * as GatewaySession from "./GatewaySession.js";

/** Backend paths app.kiko.works passes through to the signed-in user's own backend: all of `/api` (except control), `/ws`, and `/a/pub/`. */
export const isGatewayPath = (pathname: string): boolean =>
  (pathname.startsWith("/api/") && !pathname.startsWith("/api/control/")) ||
  pathname === "/ws" ||
  pathname.startsWith("/a/pub/");

/** A backend origin the gateway forwards to: a Worker on workers.dev, as every deploy creates. */
const FORWARDABLE_ORIGIN = /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/;

/** The sandbox every backend response opens in: scripts and forms run, but never with app.kiko.works' origin. */
const BACKEND_CONTENT_SANDBOX = "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads";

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
export const forward = Effect.fn("Gateway.forward")(function* (request: Request, env: ControlPlaneEnv) {
  const url = new URL(request.url);
  if (!fromOwnPages(request, url)) return refuse("cross_origin", 403);
  if (!env.CONTROL_PLANE_MASTER_KEY) return refuse("no_session", 401);
  const session = yield* GatewaySession.read(request.headers, env.CONTROL_PLANE_MASTER_KEY);
  if (Option.isNone(session)) return refuse("no_session", 401);
  const backend = session.value;
  if (!FORWARDABLE_ORIGIN.test(backend.origin)) return refuse("no_backend", 404);

  const startedAt = yield* Clock.currentTimeMillis;
  const answered = yield* Effect.tryPromise({
    try: () =>
      // A pass-through forwards the raw request, its streamed body and a WebSocket upgrade, which HttpClient does not model.
      // @effect-diagnostics-next-line globalFetchInEffect:off
      fetch(`${backend.origin}${url.pathname}${url.search}`, {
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
