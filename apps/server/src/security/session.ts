import * as Cookies from "effect/http/Cookies";
import { createHmacTokenCodec } from "../lib/crypto.js";

/**
 * Same-origin browser sessions for a backend that serves the web app itself (self-hosted on a VPS or your own
 * computer, contract C2). The browser trades the access key once for an HttpOnly cookie; every later request, the
 * WebSocket upgrade included, carries the cookie instead of the key. The cookie is an HMAC keyed by the access key, so
 * it needs no storage and rotating the key signs every browser out.
 */
const SESSION_COOKIE = "kiko_session";
export const SESSION_TTL_S = 180 * 24 * 60 * 60;

interface SessionClaims {
  readonly exp: number;
}

const codec = createHmacTokenCodec<SessionClaims>({
  domain: "kiko-session",
  tokenPrefix: "v1.",
  validate: (value) =>
    typeof value === "object" && value !== null && "exp" in value && typeof value.exp === "number" && Number.isFinite(value.exp)
      ? { exp: value.exp }
      : null,
});

/** A session token valid until `nowMs + SESSION_TTL_S`. */
export const mintSession = (accessKey: string, nowMs: number): Promise<string> =>
  codec.sign({ exp: Math.floor(nowMs / 1000) + SESSION_TTL_S }, accessKey);

/** Whether `token` was minted with `accessKey` and has not expired. */
export async function verifySession(token: string, accessKey: string, nowMs: number): Promise<boolean> {
  const claims = await codec.verify(token, accessKey);
  return claims !== null && claims.exp * 1000 > nowMs;
}

/** The session cookie a request carries, if any. */
export function sessionCookie(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (!header) return null;
  return Cookies.parseHeader(header)[SESSION_COOKIE]?.trim() || null;
}

/**
 * Whether a browser request comes from this backend's own pages: no `Origin` (a same-origin GET or a navigation), or an
 * `Origin` naming this very host. A cookie is only honoured for such requests, so another site (another port on
 * localhost included, which counts as the same site for SameSite cookies) can never ride it.
 */
export function isSameOriginRequest(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

const secureAttribute = (request: Request) => (new URL(request.url).protocol === "https:" ? "; Secure" : "");

export const sessionSetCookie = (request: Request, token: string): string =>
  `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_S}${secureAttribute(request)}`;

export const sessionClearCookie = (request: Request): string =>
  `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureAttribute(request)}`;
