import { SlateVisibility, normalizeSlateSlug } from "@kiko/protocol/slate";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const FORWARDABLE_ORIGIN = /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/;
const REGISTRY_CACHE_TTL_MS = 15_000;
const REGISTRY_CACHE_MAX_ENTRIES = 256;
const TICKET_TTL_SECONDS = 60;
const SESSION_TTL_SECONDS = 3600;

export const SLATE_SESSION_COOKIE = "__tock_slate_session";
export const SLATE_TICKET_PARAM = "__tock_ticket";
export const SLATE_SHARE_PARAM = "__slate_share";
export const SLATE_SHARE_HEADER = "x-slate-share-token";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sessionCookiePattern = new RegExp(`(?:^|;\\s*)${SLATE_SESSION_COOKIE}=([^;]+)`);

export interface SlateRegistryEntry {
  readonly slug: string;
  readonly clerkUserId: string;
  readonly ownerKey: string;
  readonly backendOrigin: string;
  readonly visibility: SlateVisibility;
  readonly updatedAt: number;
}

export interface RegisterSlateAppInput {
  readonly slug: string;
  readonly clerkUserId: string;
  readonly ownerKey: string;
  readonly backendOrigin: string;
  readonly visibility: SlateVisibility;
}

export interface SlateRouterEnv {
  readonly ASSETS: Fetcher;
  readonly AUTH_DB: D1Database;
  readonly SLATE_APPS_DOMAIN?: string;
  readonly SLATE_SUBDOMAIN_PREFIX?: string;
  readonly CONTROL_PLANE_MASTER_KEY?: string;
}

const RegistryRow = Schema.Struct({
  slug: Schema.String,
  clerk_user_id: Schema.String,
  owner_key: Schema.String,
  backend_origin: Schema.String,
  visibility: SlateVisibility,
  updated_at: Schema.Number,
});
const decodeRegistryRow = Schema.decodeUnknownOption(RegistryRow);

type TokenType = "ticket" | "session";

const SignedClaims = Schema.Struct({
  typ: Schema.Literals(["ticket", "session"]),
  slug: Schema.String,
  sub: Schema.String,
  exp: Schema.Number,
  jti: Schema.optionalKey(Schema.String),
});
const decodeSignedClaims = Schema.decodeUnknownOption(Schema.fromJsonString(SignedClaims));

interface SignedClaimsInput {
  readonly typ: TokenType;
  readonly slug: string;
  readonly sub: string;
  readonly exp: number;
  readonly jti?: string;
}

interface CachedRegistryEntry {
  readonly entry: SlateRegistryEntry;
  readonly expiresAt: number;
}

const registryCaches = new WeakMap<D1Database, Map<string, CachedRegistryEntry>>();
const ensuredTables = new WeakMap<D1Database, Promise<void>>();
const hmacKeys = new Map<string, Promise<CryptoKey>>();
const HMAC_KEY_CACHE_MAX_ENTRIES = 16;

const cacheFor = (db: D1Database): Map<string, CachedRegistryEntry> => {
  let cache = registryCaches.get(db);
  if (!cache) {
    cache = new Map();
    registryCaches.set(db, cache);
  }
  return cache;
};

const cacheEntry = (
  db: D1Database,
  slug: string,
  entry: SlateRegistryEntry,
  expiresAt: number,
): void => {
  const cache = cacheFor(db);
  cache.delete(slug);
  cache.set(slug, { entry, expiresAt });
  while (cache.size > REGISTRY_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
};

const invalidateEntry = (db: D1Database, slug: string): void => {
  registryCaches.get(db)?.delete(slug);
};

const readCachedEntry = (db: D1Database, slug: string, now: number): SlateRegistryEntry | null => {
  const cache = registryCaches.get(db);
  const cached = cache?.get(slug);
  if (!cache || !cached) return null;
  if (cached.expiresAt <= now) {
    cache.delete(slug);
    return null;
  }
  cache.delete(slug);
  cache.set(slug, cached);
  return cached.entry;
};

const ensureRegistryTable = (db: D1Database): Effect.Effect<void> => {
  const existing = ensuredTables.get(db);
  if (existing) return Effect.promise(() => existing);
  let pending: Promise<void>;
  pending = db
    .prepare(
      `CREATE TABLE IF NOT EXISTS slate_apps_registry (
        slug TEXT PRIMARY KEY,
        clerk_user_id TEXT NOT NULL,
        owner_key TEXT NOT NULL,
        backend_origin TEXT NOT NULL,
        visibility TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    )
    .run()
    .then(() => undefined)
    .catch((error: unknown) => {
      if (ensuredTables.get(db) === pending) ensuredTables.delete(db);
      throw error;
    });
  ensuredTables.set(db, pending);
  return Effect.promise(() => pending);
};

const hmacKey = (masterKey: string): Promise<CryptoKey> => {
  const cached = hmacKeys.get(masterKey);
  if (cached) {
    hmacKeys.delete(masterKey);
    hmacKeys.set(masterKey, cached);
    return cached;
  }
  let pending: Promise<CryptoKey>;
  pending = crypto.subtle
    .importKey(
      "raw",
      encoder.encode(`tock-slate:${masterKey}`),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    )
    .catch((error: unknown) => {
      if (hmacKeys.get(masterKey) === pending) hmacKeys.delete(masterKey);
      throw error;
    });
  hmacKeys.set(masterKey, pending);
  while (hmacKeys.size > HMAC_KEY_CACHE_MAX_ENTRIES) {
    const oldest = hmacKeys.keys().next().value;
    if (oldest === undefined) break;
    hmacKeys.delete(oldest);
  }
  return pending;
};

const signClaims = async (masterKey: string, claims: SignedClaimsInput): Promise<string> => {
  const payloadPart = Base64Url.encode(encoder.encode(JSON.stringify(claims)));
  const key = await hmacKey(masterKey);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payloadPart));
  return `${payloadPart}.${Base64Url.encode(new Uint8Array(signature))}`;
};

const verifyClaims = async (
  masterKey: string,
  token: string,
  expected: {
    readonly typ: TokenType;
    readonly slug: string;
    readonly sub: string;
    readonly nowMs: number;
  },
): Promise<boolean> => {
  const [payloadPart, signaturePart, ...rest] = token.split(".");
  if (!payloadPart || !signaturePart || rest.length > 0) return false;
  const signature = Base64Url.decode(signaturePart);
  if (Result.isFailure(signature)) return false;
  const key = await hmacKey(masterKey);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    Uint8Array.from(signature.success),
    encoder.encode(payloadPart),
  );
  if (!valid) return false;
  const payload = Base64Url.decode(payloadPart);
  if (Result.isFailure(payload)) return false;
  const claims = decodeSignedClaims(decoder.decode(Uint8Array.from(payload.success)));
  if (Option.isNone(claims)) return false;
  const value = claims.value;
  return (
    value.typ === expected.typ &&
    value.slug === expected.slug &&
    value.sub === expected.sub &&
    value.exp > Math.floor(expected.nowMs / 1000)
  );
};

const errorResponse = (error: string, status: 401 | 403 | 404 | 405 | 502): Response =>
  Response.json({ ok: false, error }, { status, headers: { "cache-control": "no-store" } });

const isReadMethod = (method: string): boolean => method === "GET" || method === "HEAD";

const isSameOriginOwnerWrite = (request: Request, url: URL): boolean => {
  const origin = request.headers.get("origin");
  if (origin !== null) {
    try {
      return new URL(origin).host === url.host;
    } catch {
      return false;
    }
  }
  const site = request.headers.get("sec-fetch-site")?.toLowerCase();
  return site === "same-origin";
};

const readShareToken = (request: Request, url: URL): string | null => {
  const query = url.searchParams.get(SLATE_SHARE_PARAM)?.trim();
  if (query) return query;
  const header = request.headers.get(SLATE_SHARE_HEADER)?.trim();
  return header ? header : null;
};

/** Paths a version-pinned share link may read: pages (GET/HEAD), assets, and app APIs. */
const isSharePath = (pathname: string): boolean =>
  pathname !== "/mcp" &&
  pathname !== "/ws" &&
  pathname !== "/events" &&
  pathname !== "/presence" &&
  !pathname.startsWith("/webhook/");

const isRealtimePath = (pathname: string): boolean =>
  pathname === "/ws" || pathname === "/events" || pathname === "/presence";

const isAllowedAppSetCookie = (cookie: string): boolean => {
  const pair = cookie.split(";", 1)[0] ?? "";
  const equals = pair.indexOf("=");
  const name = (equals === -1 ? pair : pair.slice(0, equals)).trim().toLowerCase();
  if (!name || name === SLATE_SESSION_COOKIE.toLowerCase()) return false;
  if (name === "__host-kiko_gw" || name === "kiko_gw_exp") return false;
  // Keep app cookies host-only: never allow a Slate app to scope cookies to the parent kiko.works domain.
  if (/;\s*domain\s*=/i.test(cookie)) return false;
  return true;
};

const sessionCookieHeader = (token: string): string =>
  `${SLATE_SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`;

const readSessionCookie = (headers: Headers): string | null =>
  sessionCookiePattern.exec(headers.get("cookie") ?? "")?.[1] ?? null;

/** Forwards the app's own cookies while never leaking the slate session cookie to its backend. */
const stripSessionCookie = (cookieHeader: string | null): string | null => {
  if (cookieHeader === null) return null;
  const kept = cookieHeader
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => {
      if (!pair) return false;
      const equals = pair.indexOf("=");
      const name = (equals === -1 ? pair : pair.slice(0, equals)).trim();
      return name !== SLATE_SESSION_COOKIE;
    });
  return kept.length > 0 ? kept.join("; ") : null;
};

export const defaultSubdomainPrefix = (appsDomain: string): string => {
  const domain = appsDomain.trim().toLowerCase().replace(/^\.+/, "").replace(/\.$/, "");
  return domain === "kiko.works" ? "a-" : "";
};

export const extractSlateSubdomain = (
  hostname: string,
  appsDomain: string,
  subdomainPrefix?: string,
): string | null => {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  const domain = appsDomain.trim().toLowerCase().replace(/^\.+/, "").replace(/\.$/, "");
  if (!host || !domain) return null;
  const suffix = `.${domain}`;
  if (!host.endsWith(suffix)) return null;
  const label = host.slice(0, -suffix.length);
  if (!label || label.includes(".")) return null;
  const prefix = (subdomainPrefix ?? defaultSubdomainPrefix(domain)).trim().toLowerCase();
  if (prefix) {
    if (!label.startsWith(prefix) || label.length <= prefix.length) return null;
    return normalizeSlateSlug(label.slice(prefix.length));
  }
  return normalizeSlateSlug(label);
};

/** The public subdomain origin the browser used, kept separate from the backend's workers.dev origin. */
const slateSubdomainOrigin = (env: SlateRouterEnv, url: URL, slug: string): string => {
  const configured = env.SLATE_APPS_DOMAIN?.trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
  if (configured) {
    const prefix = (env.SLATE_SUBDOMAIN_PREFIX ?? defaultSubdomainPrefix(configured)).trim().toLowerCase();
    return `https://${prefix}${slug}.${configured}`;
  }
  const host = url.hostname.toLowerCase();
  if (host.includes(".")) return `https://${host}`;
  return url.origin;
};

export const registerApp = Effect.fn("SlateRouter.registerApp")(function* (
  db: D1Database,
  input: RegisterSlateAppInput,
) {
  const slug = normalizeSlateSlug(input.slug);
  const clerkUserId = input.clerkUserId.trim();
  const ownerKey = input.ownerKey.trim();
  if (!slug || !clerkUserId || !ownerKey) return null;
  if (!FORWARDABLE_ORIGIN.test(input.backendOrigin)) return null;
  if (!Schema.is(SlateVisibility)(input.visibility)) return null;
  yield* ensureRegistryTable(db);
  const now = yield* Clock.currentTimeMillis;
  const result = yield* Effect.promise(() =>
    db
      .prepare(
        `INSERT INTO slate_apps_registry (slug, clerk_user_id, owner_key, backend_origin, visibility, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(slug) DO UPDATE SET
           owner_key = excluded.owner_key,
           backend_origin = excluded.backend_origin,
           visibility = excluded.visibility,
           updated_at = excluded.updated_at
         WHERE slate_apps_registry.clerk_user_id = excluded.clerk_user_id`,
      )
      .bind(slug, clerkUserId, ownerKey, input.backendOrigin, input.visibility, now)
      .run(),
  );
  if ((result.meta?.changes ?? 0) === 0) return null;
  const entry: SlateRegistryEntry = {
    slug,
    clerkUserId,
    ownerKey,
    backendOrigin: input.backendOrigin,
    visibility: input.visibility,
    updatedAt: now,
  };
  invalidateEntry(db, slug);
  cacheEntry(db, slug, entry, now + REGISTRY_CACHE_TTL_MS);
  return entry;
});

export const unregisterApp = Effect.fn("SlateRouter.unregisterApp")(function* (
  db: D1Database,
  clerkUserId: string,
  slug: string,
) {
  const normalized = normalizeSlateSlug(slug);
  if (!normalized) return false;
  yield* ensureRegistryTable(db);
  const result = yield* Effect.promise(() =>
    db
      .prepare("DELETE FROM slate_apps_registry WHERE slug = ?1 AND clerk_user_id = ?2")
      .bind(normalized, clerkUserId)
      .run(),
  );
  invalidateEntry(db, normalized);
  return (result.meta?.changes ?? 0) > 0;
});

const readRegistryEntry = Effect.fnUntraced(function* (db: D1Database, slug: string) {
  const now = yield* Clock.currentTimeMillis;
  const cached = readCachedEntry(db, slug, now);
  if (cached) return cached;
  yield* ensureRegistryTable(db);
  const raw = yield* Effect.promise(() =>
    db
      .prepare(
        `SELECT slug, clerk_user_id, owner_key, backend_origin, visibility, updated_at
         FROM slate_apps_registry WHERE slug = ?1`,
      )
      .bind(slug)
      .first(),
  );
  if (raw === null) return null;
  const decoded = decodeRegistryRow(raw);
  if (Option.isNone(decoded)) return null;
  const row = decoded.value;
  if (!FORWARDABLE_ORIGIN.test(row.backend_origin)) return null;
  const entry: SlateRegistryEntry = {
    slug: row.slug,
    clerkUserId: row.clerk_user_id,
    ownerKey: row.owner_key,
    backendOrigin: row.backend_origin,
    visibility: row.visibility,
    updatedAt: row.updated_at,
  };
  cacheEntry(db, slug, entry, now + REGISTRY_CACHE_TTL_MS);
  return entry;
});

/** Reads a registered app for the control plane's own route handlers (ticket auto-sync, management). */
export const getRegisteredApp = Effect.fn("SlateRouter.getRegisteredApp")(function* (
  db: D1Database,
  slug: string,
) {
  const normalized = normalizeSlateSlug(slug);
  if (!normalized) return null;
  return yield* readRegistryEntry(db, normalized);
});

export const mintSubdomainTicket = Effect.fn("SlateRouter.mintSubdomainTicket")(function* (
  masterKey: string,
  input: { readonly clerkUserId: string; readonly slug: string },
) {
  const slug = normalizeSlateSlug(input.slug);
  if (!slug || !input.clerkUserId.trim() || !masterKey) {
    return yield* Effect.die(new Error("Slate subdomain ticket input is invalid"));
  }
  const now = yield* Clock.currentTimeMillis;
  const jti = Base64Url.encode(crypto.getRandomValues(new Uint8Array(12)));
  return yield* Effect.promise(() =>
    signClaims(masterKey, {
      typ: "ticket",
      slug,
      sub: input.clerkUserId,
      exp: Math.floor(now / 1000) + TICKET_TTL_SECONDS,
      jti,
    }),
  );
});

class SlateUpstreamUnreachable extends Schema.TaggedError<
  SlateUpstreamUnreachable,
  { readonly brand: unique symbol }
>()("SlateUpstreamUnreachable", { cause: Schema.Defect() }) {}

const isBrowserHtmlNavigation = (request: Request, url: URL): boolean =>
  request.method === "GET" &&
  (request.headers.get("accept") ?? "").includes("text/html") &&
  !url.pathname.startsWith("/api/") &&
  !url.pathname.startsWith("/_app/") &&
  !url.pathname.startsWith("/slate-runtime/") &&
  url.pathname !== "/mcp" &&
  !url.pathname.startsWith("/webhook/");

const openBounceRedirect = (url: URL, slug: string): Response | null => {
  if (!url.hostname.toLowerCase().endsWith(".kiko.works")) return null;
  const next = `${url.pathname}${url.search}`;
  const location = `https://app.kiko.works/api/control/slate/open/${encodeURIComponent(slug)}?next=${encodeURIComponent(next)}`;
  return new Response(null, {
    status: 302,
    headers: { location, "cache-control": "no-store" },
  });
};

export const routeSubdomainRequest = Effect.fn("SlateRouter.routeSubdomainRequest")(function* (
  request: Request,
  env: SlateRouterEnv,
  requestedSlug: string,
) {
  const slug = normalizeSlateSlug(requestedSlug);
  if (!slug) return errorResponse("not_found", 404);
  const url = new URL(request.url);
  const entry = yield* readRegistryEntry(env.AUTH_DB, slug);
  if (!entry) {
    if (isBrowserHtmlNavigation(request, url)) {
      const bounce = openBounceRedirect(url, slug);
      if (bounce) return bounce;
    }
    return errorResponse("not_found", 404);
  }
  const masterKey = env.CONTROL_PLANE_MASTER_KEY?.trim() || undefined;
  const now = yield* Clock.currentTimeMillis;
  const ticket = url.searchParams.get(SLATE_TICKET_PARAM);

  if (ticket !== null) {
    if (!masterKey) return errorResponse("invalid_ticket", 401);
    const valid = yield* Effect.promise(() =>
      verifyClaims(masterKey, ticket, {
        typ: "ticket",
        slug: entry.slug,
        sub: entry.clerkUserId,
        nowMs: now,
      }),
    );
    if (!valid) return errorResponse("invalid_ticket", 401);
    const session = yield* Effect.promise(() =>
      signClaims(masterKey, {
        typ: "session",
        slug: entry.slug,
        sub: entry.clerkUserId,
        exp: Math.floor(now / 1000) + SESSION_TTL_SECONDS,
      }),
    );
    const cleanUrl = new URL(url);
    cleanUrl.searchParams.delete(SLATE_TICKET_PARAM);
    const safePath = cleanUrl.pathname.startsWith("/") && !cleanUrl.pathname.startsWith("//") && !cleanUrl.pathname.includes("\\")
      ? cleanUrl.pathname
      : "/";
    return new Response(null, {
      status: 302,
      headers: {
        location: `${safePath}${cleanUrl.search}`,
        "set-cookie": sessionCookieHeader(session),
        "cache-control": "no-store",
      },
    });
  }

  const authHeader = request.headers.get("authorization");
  let isOwner = false;
  if (masterKey) {
    const cookie = readSessionCookie(request.headers);
    if (cookie !== null) {
      isOwner = yield* Effect.promise(() =>
        verifyClaims(masterKey, cookie, {
          typ: "session",
          slug: entry.slug,
          sub: entry.clerkUserId,
          nowMs: now,
        }),
      );
    }
  }

  // The gateway's transport key never doubles as the end user's identity: the backend receives the public
  // viewer role unless a host-only owner session, a delegated bearer MCP token, or a share link was presented.
  const shareToken = readShareToken(request, url);
  let viewer: "owner" | "public" | "mcp" | "webhook" | "share";
  if (url.pathname.startsWith("/webhook/")) {
    // Signed webhooks verify their HMAC/Bearer at the backend, even for private apps.
    viewer = "webhook";
  } else if (url.pathname === "/mcp") {
    if (isOwner) {
      if (!isReadMethod(request.method) && !isSameOriginOwnerWrite(request, url)) {
        return errorResponse("forbidden", 403);
      }
      viewer = "owner";
    } else if (authHeader?.startsWith("Bearer ")) viewer = "mcp";
    else if (entry.visibility === "private") return errorResponse("unauthorized", 401);
    else viewer = "public";
  } else if (isOwner) {
    if ((!isReadMethod(request.method) || isRealtimePath(url.pathname)) && !isSameOriginOwnerWrite(request, url)) {
      return errorResponse("forbidden", 403);
    }
    viewer = "owner";
  } else if (entry.visibility === "private") {
    if (shareToken !== null && isSharePath(url.pathname)) {
      if (!isReadMethod(request.method)) return errorResponse("share_read_only", 403);
      // The backend verifies the share token and serves its pinned version read-only.
      viewer = "share";
    } else {
      if (isBrowserHtmlNavigation(request, url)) {
        const bounce = openBounceRedirect(url, slug);
        if (bounce) return bounce;
      }
      return errorResponse("session_required", 401);
    }
  } else {
    viewer = "public";
  }

  if (url.pathname.startsWith("/slate-runtime/")) {
    if (!isReadMethod(request.method)) return errorResponse("method_not_allowed", 405);
    const asset = yield* Effect.promise(() => env.ASSETS.fetch(request));
    const contentType = (asset.headers.get("content-type") ?? "").toLowerCase();
    if (!asset.ok || contentType.includes("text/html")) return errorResponse("not_found", 404);
    const response = new Response(request.method === "HEAD" ? null : asset.body, asset);
    const isFont = url.pathname.startsWith("/slate-runtime/v2/fonts/");
    response.headers.set(
      "cache-control",
      isFont ? "public, max-age=31536000, immutable" : "public, max-age=300, stale-while-revalidate=86400",
    );
    response.headers.set("access-control-allow-origin", "*");
    response.headers.set("x-content-type-options", "nosniff");
    return response;
  }

  const headers = new Headers(request.headers);
  const forwardedCookie = stripSessionCookie(request.headers.get("cookie"));
  if (forwardedCookie === null) headers.delete("cookie");
  else headers.set("cookie", forwardedCookie);
  headers.delete("host");
  headers.delete("content-length");
  headers.set("x-kiko-slate-gateway", entry.ownerKey);
  headers.set("x-kiko-slate-origin", slateSubdomainOrigin(env, url, slug));
  headers.set("x-kiko-slate-viewer", viewer);
  const body = isReadMethod(request.method) ? null : request.body;
  const target = `${entry.backendOrigin}/s/${slug}${url.pathname}${url.search}`;
  const fetched = yield* Effect.tryPromise({
    try: () =>
      // The subdomain router must stream bodies and upgrades through to the owner's backend untouched.
      // @effect-diagnostics-next-line globalFetchInEffect:off
      fetch(target, { method: request.method, headers, body, redirect: "manual" }),
    catch: (cause) => new SlateUpstreamUnreachable({ cause }),
  }).pipe(Effect.result);
  if (fetched._tag === "Failure") {
    yield* Effect.logWarning(
      "slate subdomain could not reach backend",
      entry.backendOrigin,
      fetched.failure.cause,
    );
    return errorResponse("backend_unreachable", 502);
  }
  const upstream = fetched.success;
  if (upstream.status === 530) return errorResponse("backend_unreachable", 502);
  // WebSocket upgrades answer 101 with a live socket; never clone or wrap that response.
  if (upstream.status === 101 || upstream.webSocket) return upstream;
  const response = new Response(upstream.body, upstream);
  const setCookies = upstream.headers.getSetCookie();
  response.headers.delete("set-cookie");
  for (const cookie of setCookies) {
    if (isAllowedAppSetCookie(cookie)) response.headers.append("set-cookie", cookie);
  }
  // Keep SSE unbuffered through the gateway: forward chunks immediately with proxy-safe headers.
  const contentType = upstream.headers.get("content-type");
  if (contentType?.toLowerCase().startsWith("text/event-stream")) {
    response.headers.set("content-type", contentType);
    response.headers.set("cache-control", "no-cache, no-transform");
    response.headers.set("x-accel-buffering", "no");
    response.headers.delete("content-length");
  }
  return response;
});
