import { KIKO_PROTOCOL_HEADER } from "@kiko/protocol";
import type { Env } from "../env.js";

const DEFAULT_ALLOWED_ORIGINS = ["https://app.kiko.works"];
const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

const ALLOW_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const ALLOW_HEADERS = `authorization, content-type, x-kiko-owner, x-kiko-hook-token, x-artifact-secret, ${KIKO_PROTOCOL_HEADER}`;
const EXPOSE_HEADERS = "server-timing, retry-after";

/** Default browser app origin when running as a headless API worker without local ASSETS. */
export function defaultAppOrigin(env: Env): string {
  const configured = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0 && value !== "*");
  return (configured[0] ?? DEFAULT_ALLOWED_ORIGINS[0]!).replace(/\/$/, "");
}

/** The request's origin when it may read responses: configured origins (default app.kiko.works) or any loopback port. */
export function allowedOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get("origin")?.trim();
  if (!origin) return null;
  const configured = (env.ALLOWED_ORIGINS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  const allowed = configured.length > 0 ? configured : DEFAULT_ALLOWED_ORIGINS;
  if (allowed.includes("*") || allowed.includes(origin) || LOOPBACK_ORIGIN.test(origin)) return origin;
  return null;
}

/** Answers a CORS preflight (contract C3): 204 with the CORS headers for an allowed origin, 403 otherwise. */
export function corsPreflight(request: Request, env: Env): Response | null {
  if (request.method !== "OPTIONS") return null;
  if (!request.headers.get("origin")?.trim() || !request.headers.get("access-control-request-method")?.trim()) {
    return null;
  }
  const origin = allowedOrigin(request, env);
  if (!origin) return new Response(null, { status: 403, headers: { vary: "Origin" } });
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": origin,
      "access-control-allow-methods": ALLOW_METHODS,
      "access-control-allow-headers": ALLOW_HEADERS,
      "access-control-allow-credentials": "true",
      "access-control-max-age": "7200",
      vary: "Origin",
    },
  });
}

/** Adds the CORS headers for an allowed origin to any response, errors included (contract C3). */
export function withCors(request: Request, env: Env, response: Response): Response {
  if (response.status === 101) return response;
  const origin = allowedOrigin(request, env);
  if (!origin) return response;
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  headers.set("access-control-allow-credentials", "true");
  headers.set("access-control-expose-headers", EXPOSE_HEADERS);
  headers.set("timing-allow-origin", origin);
  headers.append("vary", "Origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
