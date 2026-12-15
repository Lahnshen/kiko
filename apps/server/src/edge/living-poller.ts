import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { sha256Hex } from "../lib/crypto.js";
import {
  MAX_PROXY_REDIRECTS,
  MAX_PROXY_RESPONSE_BYTES,
  createSubrequestBudget,
  injectTicketSecretsForUrl,
  readCappedResponseBytes,
  redactWithNeedles,
  validatePublicProxyUrl,
  type SubrequestBudgetTracker,
} from "./http-mcp-proxy.js";
import type { EdgeIoTicketPayload } from "./io-ticket.js";

const DEFAULT_CACHE_KEY_ORIGIN = "https://living-poller.internal";
const DEFAULT_CACHE_TTL_SECONDS = 86_400;
const DEFAULT_D1_TABLE = "living_source_poll_state";
const SQL_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
]);

const utf8Decoder = new TextDecoder();

export interface LivingSourceState {
  readonly etag: string | null;
  readonly lastModified: string | null;
  readonly contentHash: string | null;
  readonly checkedAt: number;
}

export interface LivingPollerStateAdapter {
  readonly get: (key: string) => Promise<LivingSourceState | null>;
  readonly put: (key: string, state: LivingSourceState) => Promise<void>;
}

export interface D1PollerPreparedStatement {
  readonly bind: (...values: readonly unknown[]) => {
    readonly first: <T = Record<string, unknown>>() => Promise<T | null>;
    readonly run: () => Promise<unknown>;
  };
}

export interface D1PollerDatabase {
  readonly prepare: (query: string) => D1PollerPreparedStatement;
}

const LivingSourceStateSchema = Schema.Struct({
  etag: Schema.NullOr(Schema.String),
  lastModified: Schema.NullOr(Schema.String),
  contentHash: Schema.NullOr(Schema.String),
  checkedAt: Schema.Number,
});

const decodeStateJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(LivingSourceStateSchema),
);

export function createMemoryPollerStateAdapter(
  initial?: Iterable<readonly [string, LivingSourceState]>,
): LivingPollerStateAdapter {
  const store = new Map<string, LivingSourceState>(initial);
  return {
    async get(key: string): Promise<LivingSourceState | null> {
      return store.get(key) ?? null;
    },
    async put(key: string, state: LivingSourceState): Promise<void> {
      store.set(key, state);
    },
  };
}

export interface CacheApiStateAdapterOptions {
  readonly keyOrigin?: string;
  readonly ttlSeconds?: number;
}

export function createCacheApiPollerStateAdapter(
  cache?: Cache,
  options?: CacheApiStateAdapterOptions,
): LivingPollerStateAdapter {
  const keyOrigin = (options?.keyOrigin ?? DEFAULT_CACHE_KEY_ORIGIN).replace(/\/+$/, "");
  const ttlSeconds = Math.max(1, Math.floor(options?.ttlSeconds ?? DEFAULT_CACHE_TTL_SECONDS));

  const resolveCache = (): Cache | null => {
    if (cache) return cache;
    if (typeof caches !== "undefined" && "default" in caches) {
      return caches.default;
    }
    return null;
  };

  const cacheRequest = (key: string): Request =>
    new Request(`${keyOrigin}/v1/state/${encodeURIComponent(key)}`, { method: "GET" });

  return {
    async get(key: string): Promise<LivingSourceState | null> {
      const target = resolveCache();
      if (!target) return null;
      const hit = await target.match(cacheRequest(key));
      if (!hit) return null;
      const decoded = decodeStateJson(await hit.text());
      return Option.isSome(decoded) ? decoded.value : null;
    },
    async put(key: string, state: LivingSourceState): Promise<void> {
      const target = resolveCache();
      if (!target) return;
      const response = new Response(JSON.stringify(state), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": `public, max-age=${ttlSeconds}`,
        },
      });
      await target.put(cacheRequest(key), response);
    },
  };
}

export interface D1StateAdapterOptions {
  readonly tableName?: string;
}

export function createD1PollerStateAdapter(
  db: D1PollerDatabase,
  options?: D1StateAdapterOptions,
): LivingPollerStateAdapter {
  const tableName = options?.tableName ?? DEFAULT_D1_TABLE;
  if (!SQL_IDENT_RE.test(tableName)) {
    throw new RangeError(`Invalid D1 table name: ${tableName}`);
  }

  return {
    async get(key: string): Promise<LivingSourceState | null> {
      const row = await db
        .prepare(
          `SELECT etag, last_modified, content_hash, checked_at FROM ${tableName} WHERE source_key = ?1`,
        )
        .bind(key)
        .first<Record<string, unknown>>();
      if (!row) return null;
      const checkedAt = typeof row.checked_at === "number" ? row.checked_at : Number(row.checked_at ?? 0);
      if (!Number.isFinite(checkedAt)) return null;
      return {
        etag: typeof row.etag === "string" ? row.etag : null,
        lastModified: typeof row.last_modified === "string" ? row.last_modified : null,
        contentHash: typeof row.content_hash === "string" ? row.content_hash : null,
        checkedAt,
      };
    },
    async put(key: string, state: LivingSourceState): Promise<void> {
      await db
        .prepare(
          `INSERT INTO ${tableName} (source_key, etag, last_modified, content_hash, checked_at)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(source_key) DO UPDATE SET
             etag = excluded.etag,
             last_modified = excluded.last_modified,
             content_hash = excluded.content_hash,
             checked_at = excluded.checked_at`,
        )
        .bind(key, state.etag, state.lastModified, state.contentHash, state.checkedAt)
        .run();
    },
  };
}

export interface PollLivingSourceOptions {
  readonly sourceKey: string;
  readonly url: string;
  readonly stateAdapter: LivingPollerStateAdapter;
  readonly headers?: Readonly<Record<string, string>>;
  readonly ticket?: EdgeIoTicketPayload;
  readonly budget?: SubrequestBudgetTracker;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
  readonly now?: number;
}

export type LivingPollErrorReason =
  | "invalid_or_private_url"
  | "secret_refused"
  | "cross_origin_redirect_blocked"
  | "redirect_blocked"
  | "subrequest_budget_exceeded"
  | "response_too_large"
  | "upstream_http_error"
  | "network_error";

export type LivingPollResult =
  | {
      readonly kind: "unchanged";
      readonly reason: "not_modified_304" | "identical_content_hash";
      readonly etag: string | null;
      readonly lastModified: string | null;
      readonly contentHash: string | null;
    }
  | {
      readonly kind: "changed";
      readonly etag: string | null;
      readonly lastModified: string | null;
      readonly contentHash: string;
      readonly body: string;
    }
  | {
      readonly kind: "error";
      readonly reason: LivingPollErrorReason;
      readonly status?: number;
      readonly message: string;
    };

function stripSensitiveHeaders(headers: Headers): Headers {
  const next = new Headers();
  headers.forEach((value, key) => {
    if (!SENSITIVE_REDIRECT_HEADERS.has(key.toLowerCase())) {
      next.set(key, value);
    }
  });
  return next;
}

export async function pollLivingSource(
  options: PollLivingSourceOptions,
): Promise<LivingPollResult> {
  const parsed = validatePublicProxyUrl(options.url);
  if (!parsed) {
    return {
      kind: "error",
      reason: "invalid_or_private_url",
      message: "Blocked non-public, private, loopback, or invalid living-source URL",
    };
  }

  const secrets = options.ticket?.secrets ?? [];
  const budget =
    options.budget ??
    (options.ticket ? createSubrequestBudget(options.ticket.maxSubrequests) : null);
  const maxBytes = options.maxBytes ?? MAX_PROXY_RESPONSE_BYTES;
  const fetcher = options.fetcher ?? globalThis.fetch;
  const now = options.now ?? Date.now();

  const prev = await options.stateAdapter.get(options.sourceKey);

  const requestHeaders = new Headers();
  requestHeaders.set("user-agent", "kiko-living-poller");

  let secretsAttached = false;
  for (const [key, rawValue] of Object.entries(options.headers ?? {})) {
    const injected = injectTicketSecretsForUrl(parsed.href, rawValue, secrets);
    if (!injected.ok) {
      return {
        kind: "error",
        reason: "secret_refused",
        message: redactWithNeedles(injected.message, secrets),
      };
    }
    secretsAttached ||= injected.attached;
    requestHeaders.set(key, injected.value);
  }

  if (prev?.etag) {
    requestHeaders.set("if-none-match", prev.etag);
  }
  if (prev?.lastModified) {
    requestHeaders.set("if-modified-since", prev.lastModified);
  }

  let currentUrl = parsed;
  let activeHeaders = requestHeaders;

  for (let hop = 0; ; hop += 1) {
    if (budget) {
      const reservation = budget.consume(1);
      if (!reservation.allowed) {
        return {
          kind: "error",
          reason: "subrequest_budget_exceeded",
          message: `Subrequest budget exceeded (${reservation.used}/${reservation.limit})`,
        };
      }
    }

    let response: Response;
    try {
      response = await fetcher(currentUrl.href, {
        method: "GET",
        headers: activeHeaders,
        redirect: "manual",
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      return {
        kind: "error",
        reason: "network_error",
        message: redactWithNeedles(rawMsg, secrets),
      };
    }

    if (response.status === 304) {
      await response.body?.cancel().catch(() => undefined);
      const nextEtag = response.headers.get("etag") ?? prev?.etag ?? null;
      const nextLastModified = response.headers.get("last-modified") ?? prev?.lastModified ?? null;
      const contentHash = prev?.contentHash ?? null;

      if (prev && (nextEtag !== prev.etag || nextLastModified !== prev.lastModified)) {
        await options.stateAdapter.put(options.sourceKey, {
          etag: nextEtag,
          lastModified: nextLastModified,
          contentHash,
          checkedAt: now,
        });
      }

      return {
        kind: "unchanged",
        reason: "not_modified_304",
        etag: nextEtag,
        lastModified: nextLastModified,
        contentHash,
      };
    }

    const location =
      response.status >= 300 && response.status < 400
        ? response.headers.get("location")
        : null;

    if (location !== null) {
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        await response.body?.cancel().catch(() => undefined);
        return {
          kind: "error",
          reason: secretsAttached ? "cross_origin_redirect_blocked" : "redirect_blocked",
          status: response.status,
          message: "Blocked redirect with unparseable Location header",
        };
      }

      if (secretsAttached && (nextUrl.origin !== currentUrl.origin || nextUrl.protocol !== "https:")) {
        await response.body?.cancel().catch(() => undefined);
        return {
          kind: "error",
          reason: "cross_origin_redirect_blocked",
          status: response.status,
          message: "Blocked cross-origin redirect while secrets are attached",
        };
      }

      const safeNext = validatePublicProxyUrl(nextUrl.href);
      if (!safeNext || (currentUrl.protocol === "https:" && safeNext.protocol === "http:") || hop >= MAX_PROXY_REDIRECTS) {
        await response.body?.cancel().catch(() => undefined);
        return {
          kind: "error",
          reason: "redirect_blocked",
          status: response.status,
          message: "Blocked disallowed or excessive redirect",
        };
      }

      await response.body?.cancel().catch(() => undefined);
      currentUrl = safeNext;
      if (!secretsAttached) {
        activeHeaders = stripSensitiveHeaders(activeHeaders);
      }
      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => undefined);
      return {
        kind: "error",
        reason: "upstream_http_error",
        status: response.status,
        message: `Upstream returned HTTP ${response.status}`,
      };
    }

    const capped = await readCappedResponseBytes(response, maxBytes);
    if (!capped.ok) {
      return {
        kind: "error",
        reason: "response_too_large",
        status: response.status,
        message: `Response body exceeded ${capped.limit} byte cap`,
      };
    }

    const contentHash = await sha256Hex(capped.bytes);
    const etag = response.headers.get("etag");
    const lastModified = response.headers.get("last-modified");

    if (prev?.contentHash !== null && prev?.contentHash === contentHash) {
      if (etag !== prev.etag || lastModified !== prev.lastModified) {
        await options.stateAdapter.put(options.sourceKey, {
          etag,
          lastModified,
          contentHash,
          checkedAt: now,
        });
      }
      return {
        kind: "unchanged",
        reason: "identical_content_hash",
        etag,
        lastModified,
        contentHash,
      };
    }

    await options.stateAdapter.put(options.sourceKey, {
      etag,
      lastModified,
      contentHash,
      checkedAt: now,
    });

    const decoded = utf8Decoder.decode(capped.bytes);
    const body = secrets.length > 0 ? redactWithNeedles(decoded, secrets) : decoded;

    return {
      kind: "changed",
      etag,
      lastModified,
      contentHash,
      body,
    };
  }
}
