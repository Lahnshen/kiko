import { env as workerEnv } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { servePublicArtifactFromEdge } from "../edge/public-artifacts.js";
import type { ServerEnv } from "../env.js";

const decodeSegment = Option.liftThrowable(decodeURIComponent);

type TockStub = DurableObjectStub<import("../do/index.js").TockDO>;
type EdgeEnv = Pick<ServerEnv, "FILES" | "EDGE_KV">;

export interface PublicArtifactEdgeOptions {
  readonly env?: EdgeEnv;
  readonly FILES?: R2Bucket;
  readonly EDGE_KV?: KVNamespace;
  readonly r2?: R2Bucket;
  readonly kv?: KVNamespace;
  readonly edgeCache?: Cache | null;
  readonly cache?: Cache | null;
  readonly now?: number;
}

const PUBLIC_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractSecret(request: Request): string {
  // Never read bearer secrets from query strings so secrets stay out of URLs and logs.
  // Prefer explicit x-artifact-secret over Authorization so an authenticated gateway header cannot shadow the share secret.
  const authHeader = request.headers.get("authorization") ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  return (request.headers.get("x-artifact-secret") ?? "").trim() || bearer;
}

function extractClientIp(request: Request): string {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const xff = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (xff) return xff;
  return "unknown";
}

interface CapturedEdgeMeta {
  refreshMode?: unknown;
}

function captureEdgeMeta(raw: unknown, captured: CapturedEdgeMeta): void {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
  }
  if (!isRecord(parsed)) return;
  const meta = isRecord(parsed.meta) ? parsed.meta : parsed;
  if (!isRecord(meta)) return;
  captured.refreshMode = meta.refreshMode;
}

function wrapKv(kv: KVNamespace, captured: CapturedEdgeMeta): KVNamespace {
  const get = kv.get.bind(kv) as (key: string, ...rest: unknown[]) => Promise<unknown>;
  return {
    async get(key: string, ...rest: unknown[]) {
      const raw = await get(key, ...rest);
      captureEdgeMeta(raw, captured);
      return raw;
    },
  } as unknown as KVNamespace;
}

function wrapCache(cache: Cache, captured: CapturedEdgeMeta): Cache {
  const match = cache.match.bind(cache) as (
    input: RequestInfo | URL,
    init?: unknown,
  ) => Promise<Response | undefined>;
  const put = cache.put.bind(cache) as (input: RequestInfo | URL, response: Response) => Promise<void>;
  return {
    async match(input: RequestInfo | URL, init?: unknown) {
      const response = await match(input, init);
      if (response && typeof input === "string" && input.endsWith("/meta")) {
        try {
          captureEdgeMeta(await response.clone().text(), captured);
        } catch {
          // Corrupt cached meta is ignored by the edge helper as well.
        }
      }
      return response;
    },
    put,
  } as unknown as Cache;
}

function unboundBinding<T>(name: string): T {
  return {
    get: () => {
      throw new Error(`edge_${name}_unbound`);
    },
  } as unknown as T;
}

function defaultEdgeCache(): Cache | null {
  try {
    if (typeof caches === "undefined") return null;
    return (caches as unknown as { readonly default?: Cache }).default ?? null;
  } catch {
    return null;
  }
}

function workerBindings(): EdgeEnv {
  try {
    return workerEnv as unknown as EdgeEnv;
  } catch {
    return {};
  }
}

function decorateEdgeResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(PUBLIC_SECURITY_HEADERS)) {
    if (name !== "cache-control") headers.set(name, value);
  }
  if (!headers.has("cache-control")) {
    headers.set("cache-control", PUBLIC_SECURITY_HEADERS["cache-control"] ?? "no-store");
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function tryEdgePublicArtifact(
  request: Request,
  publicationId: string,
  options?: PublicArtifactEdgeOptions,
): Promise<Response | null> {
  const env = options?.env ?? workerBindings();
  const r2 = options?.FILES ?? options?.r2 ?? env.FILES;
  const kv = options?.EDGE_KV ?? options?.kv ?? env.EDGE_KV;
  const cache =
    options?.edgeCache !== undefined
      ? options.edgeCache
      : options?.cache !== undefined
        ? options.cache
        : defaultEdgeCache();
  if (!r2 && !kv && !cache) return null;

  const captured: CapturedEdgeMeta = {};
  let response: Response | null;
  try {
    response = await servePublicArtifactFromEdge(request, publicationId, {
      r2: r2 ?? unboundBinding<R2Bucket>("r2"),
      kv: kv ? wrapKv(kv, captured) : unboundBinding<KVNamespace>("kv"),
      ...(cache ? { edgeCache: wrapCache(cache, captured) } : {}),
      ...(options?.now !== undefined ? { now: options.now } : {}),
    });
  } catch {
    // Missing optional bindings or transient edge failures fall back to the DO path.
    return null;
  }
  if (!response) return null;
  if (captured.refreshMode !== undefined && captured.refreshMode !== "frozen") return null;
  return decorateEdgeResponse(response);
}

function publicJson(body: unknown, status = 200, extraHeaders?: Readonly<Record<string, string>>): Response {
  return Response.json(body, {
    status,
    headers: { ...PUBLIC_SECURITY_HEADERS, ...extraHeaders },
  });
}

const FROZEN_CACHE_CONTROL = "private, max-age=300, stale-while-revalidate=3600";

function stripWeakPrefix(etag: string): string {
  const trimmed = etag.trim();
  return trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2).trim() : trimmed;
}

function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  const target = stripWeakPrefix(etag);
  for (const rawPart of header.split(",")) {
    const candidate = rawPart.trim();
    if (!candidate) continue;
    if (candidate === "*") return true;
    if (stripWeakPrefix(candidate) === target) return true;
  }
  return false;
}

function frozenPublicationEtag(payload: Record<string, unknown>): string {
  const publicationId = typeof payload.publicationId === "string" ? payload.publicationId : "";
  const revocationEpoch = typeof payload.revocationEpoch === "number" ? payload.revocationEpoch : 0;
  const revisionId = typeof payload.revisionId === "string" ? payload.revisionId : "";
  const revisionNumber = typeof payload.revisionNumber === "number" ? payload.revisionNumber : 0;
  const publishedAt = typeof payload.publishedAt === "number" ? payload.publishedAt : 0;
  return `"${publicationId}-${revocationEpoch}-${revisionId}-${revisionNumber}-${publishedAt}"`;
}

export const handlePublicArtifactRequest = Effect.fn("Http.artifacts.public")(function* (
  request: Request,
  url: URL,
  getStub: (owner: string) => TockStub,
  edgeOptions?: PublicArtifactEdgeOptions,
) {
  // Accept `/a/pub/:owner/:pubId...` as well as `/p/:owner/:pubId/_error` for public error reporting.
  const pubBase = url.pathname.match(/^\/a\/pub\/([^/]+)\/([^/]+)(\/.*)?$/);
  const shortError = !pubBase && request.method === "POST"
    ? url.pathname.match(/^\/p\/([^/]+)\/([^/]+)\/_error$/)
    : null;
  if (!pubBase && !shortError) return null;

  const rawOwner = pubBase ? pubBase[1]! : shortError![1]!;
  const rawPubId = pubBase ? pubBase[2]! : shortError![2]!;
  const tail = pubBase ? (pubBase[3] ?? "") : "/_error";

  const ownerOpt = decodeSegment(rawOwner);
  const pubOpt = decodeSegment(rawPubId);
  if (Option.isNone(ownerOpt) || Option.isNone(pubOpt)) {
    return publicJson({ ok: false, error: "unavailable" }, 404);
  }
  const owner = ownerOpt.value;
  const publicationId = pubOpt.value;
  const secret = extractSecret(request);
  if (!secret) {
    return publicJson({ ok: false, error: "unavailable" }, 404);
  }

  // GET / HEAD /a/pub/:owner/:publicationId
  if ((tail === "" || tail === "/") && (request.method === "GET" || request.method === "HEAD")) {
    const edgeResponse = yield* Effect.promise(() =>
      tryEdgePublicArtifact(request, publicationId, edgeOptions),
    );
    if (edgeResponse) return edgeResponse;
    const stub = getStub(owner);
    const resolved = yield* Effect.promise(() =>
      stub.artifactCommand({ op: "resolvePublication", publicationId, secret }),
    );
    if (!resolved) return publicJson({ ok: false, error: "unavailable" }, 404);
    if (isRecord(resolved) && resolved.refreshMode === "frozen") {
      const etag = frozenPublicationEtag(resolved);
      const headers = { "cache-control": FROZEN_CACHE_CONTROL, etag };
      if (ifNoneMatchMatches(request.headers.get("if-none-match"), etag)) {
        return new Response(null, {
          status: 304,
          headers: { ...PUBLIC_SECURITY_HEADERS, ...headers },
        });
      }
      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { ...PUBLIC_SECURITY_HEADERS, ...headers },
        });
      }
      return publicJson(resolved, 200, headers);
    }
    return publicJson(resolved, 200);
  }

  const stub = getStub(owner);

  // POST /a/pub/:owner/:publicationId/_error (and /p/:owner/:publicationId/_error)
  if (tail === "/_error" && request.method === "POST") {
    const body = yield* Effect.promise(() => readJsonBody(request));
    if (!body || typeof body.message !== "string" || !body.message.trim()) {
      return publicJson({ ok: false, error: "invalid_body" }, 400);
    }
    const phase =
      body.phase === "load" || body.phase === "render" || body.phase === "runtime" ? body.phase : "runtime";
    const res = yield* Effect.promise(() =>
      stub.artifactCommand({
        op: "reportPublicError",
        publicationId,
        secret,
        revisionId: typeof body.revisionId === "string" ? body.revisionId : undefined,
        revisionNumber: typeof body.revisionNumber === "number" ? body.revisionNumber : undefined,
        message: body.message as string,
        stack: typeof body.stack === "string" ? body.stack : null,
        phase,
        source: typeof body.source === "string" ? body.source : "public_runtime",
      }),
    );
    const status = isRecord(res) && res.ok === false && res.error === "unavailable" ? 404 : 200;
    return publicJson(res, status);
  }

  // Public submit & read collection endpoints: /a/pub/:owner/:publicationId/db/:collection[/:receiptId | /receipt/:receiptId]
  const dbParts = tail
    .slice(1)
    .split("/")
    .map((p) => Option.getOrElse(decodeSegment(p), () => ""));
  if (dbParts[0] === "db" && dbParts[1]) {
    const collection = dbParts[1];
    // POST /db/:collection — create-only submission with sliding-window rate limits + private receipt ID
    if (dbParts.length === 2 && request.method === "POST") {
      const body = yield* Effect.promise(() => readJsonBody(request));
      if (!body || !("data" in body)) {
        return publicJson({ ok: false, error: "invalid_body" }, 400);
      }
      const res = yield* Effect.promise(() =>
        stub.artifactCommand({
          op: "publicDbCreate",
          publicationId,
          secret,
          collection,
          clientIp: extractClientIp(request),
          id: typeof body.id === "string" ? body.id : undefined,
          data: body.data,
          sortKey: typeof body.sortKey === "string" ? body.sortKey : undefined,
        }),
      );
      if (isRecord(res) && res.status === 429) {
        const retryAfter = typeof res.retryAfterSeconds === "number" ? String(Math.max(1, res.retryAfterSeconds)) : "60";
        return publicJson(
          { ok: false, error: "rate_limited", scope: res.scope, retryAfterSeconds: Number(retryAfter) },
          429,
          { "retry-after": retryAfter },
        );
      }
      const status = isRecord(res) && typeof res.status === "number" ? res.status : 200;
      return publicJson(res, status);
    }

    // GET /db/:collection — list allowed readCollections (strips other visitors' receipt IDs)
    if (dbParts.length === 2 && request.method === "GET") {
      const limitParam = url.searchParams.get("limit");
      const offsetParam = url.searchParams.get("offset");
      const orderParam = url.searchParams.get("order");
      const prefixParam = url.searchParams.get("prefix");
      const viewerReceiptId = request.headers.get("x-artifact-receipt")?.trim() || null;
      const res = yield* Effect.promise(() =>
        stub.artifactCommand({
          op: "publicDbList",
          publicationId,
          secret,
          collection,
          opts: {
            ...(limitParam !== null && Number.isFinite(Number(limitParam)) ? { limit: Number(limitParam) } : {}),
            ...(offsetParam !== null && Number.isFinite(Number(offsetParam)) ? { offset: Number(offsetParam) } : {}),
            ...(orderParam === "asc" || orderParam === "desc" ? { order: orderParam } : {}),
            ...(prefixParam ? { prefix: prefixParam } : {}),
          },
          viewerReceiptId,
        }),
      );
      const status = isRecord(res) && typeof res.status === "number" ? res.status : 200;
      return publicJson(res, status);
    }

    // GET /db/:collection/:receiptId OR GET /db/:collection/receipt/:receiptId
    const receiptId =
      dbParts.length === 3 && dbParts[2]
        ? dbParts[2]
        : dbParts.length === 4 && dbParts[2] === "receipt" && dbParts[3]
          ? dbParts[3]
          : null;
    if (receiptId && request.method === "GET") {
      const res = yield* Effect.promise(() =>
        stub.artifactCommand({
          op: "publicDbGetByReceipt",
          publicationId,
          secret,
          collection,
          receiptId,
        }),
      );
      const status = isRecord(res) && typeof res.status === "number" ? res.status : 200;
      return publicJson(res, status);
    }
  }

  return null;
});
