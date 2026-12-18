import { offeredWsProtocols, wsAuthKey } from "@kiko/protocol";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpClient from "effect/http/HttpClient";
import * as JoseError from "effect/jose/JoseError";
import * as Jwks from "effect/jose/Jwks";
import * as Jwt from "effect/jose/Jwt";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type { Env } from "../env.js";
import { constantTimeEqual, sha256Base64Url } from "../lib/crypto.js";
import {
  accessKeyDigest,
  bearerToken,
  configuredAccessKey,
  DEFAULT_LOCAL_OWNER,
  isWebSocketUpgrade,
  resolveRequestOwner,
} from "./access.js";
import { isSameOriginRequest, sessionCookie, verifySession } from "./session.js";

/** Why a request was refused. `reason` is a stable code (`invalid_access_key`, `jwt_expired`, ...). */
export class AccessDenied extends Schema.TaggedError<AccessDenied, { readonly brand: unique symbol }>()("AccessDenied", {
  reason: Schema.String,
}) {}

const AccessClaims = Schema.Struct({ email: Schema.optionalKey(Schema.String) });

const ACCESS_KEY_DIGEST_CAPACITY = 16;
const accessKeyDigests = new Map<string, Promise<string>>();

function cachedAccessKeyDigest(key: string): Promise<string> {
  const known = accessKeyDigests.get(key);
  if (known) return known;
  const digest = accessKeyDigest(key);
  accessKeyDigests.set(key, digest);
  if (accessKeyDigests.size > ACCESS_KEY_DIGEST_CAPACITY) {
    accessKeyDigests.delete(accessKeyDigests.keys().next().value!);
  }
  digest.catch(() => {
    if (accessKeyDigests.get(key) === digest) accessKeyDigests.delete(key);
  });
  return digest;
}

const JWT_OWNER_CACHE_CAPACITY = 256;
const JWT_OWNER_CACHE_TTL_MS = 60_000;

interface CachedJwtOwner {
  readonly owner: string;
  readonly expiresAt: number;
}

function jwtReason(error: Jwt.JwtError): string {
  if (!JoseError.isJoseError(error)) return "invalid_jwt_claims";
  const reason = error.reason;
  switch (reason._tag) {
    case "InvalidToken":
      return "malformed_jwt";
    case "AlgorithmNotAllowed":
      return "unsupported_jwt_alg";
    case "KeyNotFound":
    case "AmbiguousKey":
      return "unknown_kid";
    case "KeySetUnavailable":
      return "access_certs_unavailable";
    case "SignatureVerificationFailed":
      return "invalid_signature";
    case "ClaimValidationFailed":
      if (reason.claim === "exp") return "jwt_expired";
      if (reason.claim === "aud") return "invalid_audience";
      return "invalid_jwt_claims";
    default:
      return "invalid_jwt";
  }
}

/**
 * Who a backend request is from: the deployed access key (`Authorization: Bearer`, or the `kiko.auth.*` WebSocket
 * subprotocol), a same-origin session cookie minted from that key, or a Cloudflare Access JWT. Built once per isolate; Access key sets are
 * fetched on first use and cached with a TTL, a cooldown and refetch on an unknown `kid` (`Jwks.makeRemote`).
 */
export class AccessVerifier extends Context.Service<
  AccessVerifier,
  { readonly verify: (request: Request, env: Env) => Effect.Effect<string, AccessDenied> }
>()("@kiko/server/security/AccessVerifier") {}

export const layer = Layer.effect(
  AccessVerifier,
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const signature = yield* Signature.Signature;
    const scope = yield* Effect.scope;
    const keySets = yield* Cache.makeWith(
      (teamDomain: string) =>
        Jwks.makeRemote({ url: `https://${teamDomain}/cdn-cgi/access/certs` }).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(Scope.Scope, scope),
        ),
      { capacity: 4, timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero) },
    );

    const jwtOwners = new Map<string, CachedJwtOwner>();

    const cachedJwtOwner = (key: string, now: number): string | undefined => {
      const entry = jwtOwners.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= now) {
        jwtOwners.delete(key);
        return undefined;
      }
      jwtOwners.delete(key);
      jwtOwners.set(key, entry);
      return entry.owner;
    };

    const cacheJwtOwner = (key: string, owner: string, expiresAt: number, now: number) => {
      if (expiresAt <= now) return;
      jwtOwners.delete(key);
      jwtOwners.set(key, { owner, expiresAt });
      if (jwtOwners.size > JWT_OWNER_CACHE_CAPACITY) {
        jwtOwners.delete(jwtOwners.keys().next().value!);
      }
    };

    const accessJwtOwner = Effect.fnUntraced(function* (request: Request, teamDomain: string, aud: string) {
      const token = request.headers.get("cf-access-jwt-assertion") ?? new URL(request.url).searchParams.get("access_token");
      if (!token) return yield* new AccessDenied({ reason: "missing_access_jwt" });
      const tokenDigest = yield* Effect.promise(() => sha256Base64Url(token));
      const cacheKey = `${teamDomain}\0${aud}\0${tokenDigest}`;
      const cached = cachedJwtOwner(cacheKey, yield* Clock.currentTimeMillis);
      if (cached !== undefined) return cached;
      const keySet = yield* Cache.get(keySets, teamDomain).pipe(
        Effect.mapError(() => new AccessDenied({ reason: "access_certs_unavailable" })),
      );
      const verified = yield* Jwt.verifyWithKeySet(AccessClaims, token, { algorithms: ["RS256"], audience: aud }).pipe(
        Effect.provideService(Jwks.Jwks, keySet),
        Effect.provideService(Signature.Signature, signature),
        Effect.mapError((error) => new AccessDenied({ reason: jwtReason(error) })),
      );
      const owner = verified.claims.email || verified.registeredClaims.sub;
      if (!owner) return yield* new AccessDenied({ reason: "missing_identity" });
      const now = yield* Clock.currentTimeMillis;
      const exp = verified.registeredClaims.exp;
      const tokenExpMs = exp === undefined ? undefined : exp * 1000;
      const expiresAt = Math.min(tokenExpMs ?? now + JWT_OWNER_CACHE_TTL_MS, now + JWT_OWNER_CACHE_TTL_MS);
      cacheJwtOwner(cacheKey, owner, expiresAt, now);
      return owner;
    });

    const verify = Effect.fn("AccessVerifier.verify")(function* (request: Request, env: Env) {
      if (env.DEV_ALLOW_ANON === "1") return resolveRequestOwner(request, env);
      const keyOwner = env.EMAIL_OWNER?.trim() || DEFAULT_LOCAL_OWNER;
      const accessKey = configuredAccessKey(env);
      if (accessKey) {
        const expected = yield* Effect.promise(() => cachedAccessKeyDigest(accessKey));
        const presented =
          bearerToken(request) ??
          (isWebSocketUpgrade(request) ? wsAuthKey(offeredWsProtocols(request.headers.get("sec-websocket-protocol"))) : null);
        if (presented && constantTimeEqual(yield* Effect.promise(() => accessKeyDigest(presented)), expected)) {
          return keyOwner;
        }
        // A browser on the backend's own origin (self-hosted) carries the session it traded the key for.
        const session = presented ? null : sessionCookie(request);
        if (session !== null && isSameOriginRequest(request)) {
          const now = yield* Clock.currentTimeMillis;
          if (yield* Effect.promise(() => verifySession(session, accessKey, now))) return keyOwner;
        }
        if (!env.ACCESS_TEAM_DOMAIN) {
          return yield* new AccessDenied({ reason: session !== null ? "invalid_session" : "invalid_access_key" });
        }
      }
      const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim();
      const aud = env.ACCESS_AUD?.trim();
      if (!teamDomain || !aud) return yield* new AccessDenied({ reason: "access_not_configured" });
      return yield* accessJwtOwner(request, teamDomain, aud);
    });

    return AccessVerifier.of({ verify });
  }),
);
