import type { ArtifactPublicationMode, ArtifactRefreshMode } from "@kiko/protocol/artifacts";
import { constantTimeEqual, sha256Hex } from "../lib/crypto.js";

export interface PublicArtifactEdgeMeta {
  readonly v: 1;
  readonly pubId: string;
  readonly owner: string;
  readonly artifactId: string;
  readonly secretHash: string;
  readonly revocationEpoch: number;
  readonly r2Key: string;
  readonly etag: string;
  readonly mode: ArtifactPublicationMode;
  readonly refreshMode: ArtifactRefreshMode;
  readonly submitCollections: readonly string[];
  readonly readCollections: readonly string[];
  readonly wakeAgent: boolean;
  readonly expiresAt: number | null;
  readonly revokedAt: number | null;
}

export interface MaterializePublicArtifactInput {
  readonly pubId: string;
  readonly owner: string;
  readonly artifactId: string;
  readonly secretHash: string;
  readonly revocationEpoch: number;
  readonly mode: ArtifactPublicationMode;
  readonly refreshMode: ArtifactRefreshMode;
  readonly submitCollections?: readonly string[];
  readonly readCollections?: readonly string[];
  readonly wakeAgent?: boolean;
  readonly expiresAt?: number | null;
  readonly revokedAt?: number | null;
  readonly payload: unknown;
}

const INTERNAL_ORIGIN = "https://_tock.internal";
const META_L1_TTL_MS = 15_000;
const META_CACHE_CONTROL = "max-age=15";
const PAYLOAD_CACHE_CONTROL = "max-age=30";

const PUBLIC_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function metaKvKey(pubId: string): string {
  return `pub:meta:${pubId}`;
}

function metaCacheKey(pubId: string): string {
  return `${INTERNAL_ORIGIN}/pub/${pubId}/meta`;
}

function payloadCacheKey(pubId: string, meta: PublicArtifactEdgeMeta): string {
  return `${INTERNAL_ORIGIN}/pub/${pubId}/e${meta.revocationEpoch}/${meta.etag}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMeta(value: unknown): PublicArtifactEdgeMeta | null {
  if (!isRecord(value) || value.v !== 1) return null;
  if (
    typeof value.pubId !== "string" ||
    typeof value.owner !== "string" ||
    typeof value.artifactId !== "string" ||
    typeof value.secretHash !== "string" ||
    typeof value.revocationEpoch !== "number" ||
    typeof value.r2Key !== "string" ||
    typeof value.etag !== "string" ||
    (value.mode !== "view" && value.mode !== "submit") ||
    (value.refreshMode !== "frozen" && value.refreshMode !== "live" && value.refreshMode !== "follow_releases") ||
    !Array.isArray(value.submitCollections) ||
    !value.submitCollections.every((entry) => typeof entry === "string") ||
    !Array.isArray(value.readCollections) ||
    !value.readCollections.every((entry) => typeof entry === "string") ||
    typeof value.wakeAgent !== "boolean" ||
    (value.expiresAt !== null && typeof value.expiresAt !== "number") ||
    (value.revokedAt !== null && typeof value.revokedAt !== "number")
  ) {
    return null;
  }
  return value as unknown as PublicArtifactEdgeMeta;
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

async function cacheMatch(cache: Cache | undefined, key: string): Promise<Response | null> {
  if (!cache) return null;
  try {
    return (await cache.match(key)) ?? null;
  } catch {
    // Edge cache is strictly best-effort; KV/R2 remain the source of truth.
    return null;
  }
}

async function cachePut(cache: Cache | undefined, key: string, response: Response): Promise<void> {
  if (!cache) return;
  try {
    await cache.put(key, response);
  } catch {
    // Edge cache is strictly best-effort; failures must not break serving.
  }
}

function extractSecret(request: Request): string {
  // Never read secrets from query strings so secrets stay out of URLs, logs, and cache keys.
  // Prefer explicit x-artifact-secret over Authorization so an authenticated gateway header cannot shadow the share secret.
  const authHeader = request.headers.get("authorization") ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  return (request.headers.get("x-artifact-secret") ?? "").trim() || bearer;
}

function notFoundResponse(): Response {
  return new Response(JSON.stringify({ ok: false, error: "unavailable" }), {
    status: 404,
    headers: {
      ...PUBLIC_SECURITY_HEADERS,
      "cache-control": "no-store",
      "content-type": "application/json; charset=utf-8",
    },
  });
}

export async function materializePublicArtifact(
  deps: { readonly r2: R2Bucket; readonly kv: KVNamespace },
  input: MaterializePublicArtifactInput,
): Promise<PublicArtifactEdgeMeta> {
  const body = JSON.stringify(input.payload ?? null);
  const contentHash = await sha256Hex(body);
  const r2Key = `pub/${input.pubId}/e${input.revocationEpoch}-${contentHash.slice(0, 12)}.json`;
  const etag = `"e${input.revocationEpoch}-${contentHash.slice(0, 24)}"`;

  await deps.r2.put(r2Key, body, {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });

  const meta: PublicArtifactEdgeMeta = {
    v: 1,
    pubId: input.pubId,
    owner: input.owner,
    artifactId: input.artifactId,
    secretHash: input.secretHash,
    revocationEpoch: input.revocationEpoch,
    r2Key,
    etag,
    mode: input.mode,
    refreshMode: input.refreshMode,
    submitCollections: input.submitCollections ?? [],
    readCollections: input.readCollections ?? [],
    wakeAgent: input.wakeAgent ?? false,
    expiresAt: input.expiresAt ?? null,
    revokedAt: input.revokedAt ?? null,
  };

  await deps.kv.put(metaKvKey(input.pubId), JSON.stringify(meta));
  return meta;
}

export async function revokePublicArtifactEdge(
  deps: { readonly kv: KVNamespace },
  pubId: string,
): Promise<void> {
  const key = metaKvKey(pubId);
  const raw = await deps.kv.get(key);
  if (raw === null) return;
  const current = parseMeta(safeParseJson(raw));
  if (!current) {
    await deps.kv.delete(key);
    return;
  }
  const revoked: PublicArtifactEdgeMeta = {
    ...current,
    revocationEpoch: current.revocationEpoch + 1,
    revokedAt: current.revokedAt ?? Date.now(),
  };
  await deps.kv.put(key, JSON.stringify(revoked));
}

async function loadEdgeMeta(
  pubId: string,
  deps: { readonly kv: KVNamespace; readonly edgeCache?: Cache },
  now: number,
): Promise<PublicArtifactEdgeMeta | null> {
  const cacheKey = metaCacheKey(pubId);
  const cached = await cacheMatch(deps.edgeCache, cacheKey);
  if (cached) {
    try {
      const envelope = (await cached.json()) as unknown;
      if (
        isRecord(envelope) &&
        typeof envelope.storedAt === "number" &&
        now >= envelope.storedAt &&
        now - envelope.storedAt <= META_L1_TTL_MS
      ) {
        const cachedMeta = parseMeta(envelope.meta);
        if (cachedMeta) return cachedMeta;
      }
    } catch {
      // Ignore corrupt L1 entries and fall back to KV.
    }
  }

  const raw = await deps.kv.get(metaKvKey(pubId));
  if (raw === null) return null;
  const meta = parseMeta(safeParseJson(raw));
  if (!meta) return null;

  await cachePut(
    deps.edgeCache,
    cacheKey,
    Response.json(
      { storedAt: now, meta },
      { headers: { "cache-control": META_CACHE_CONTROL } },
    ),
  );
  return meta;
}

export async function servePublicArtifactFromEdge(
  request: Request,
  pubId: string,
  deps: { readonly r2: R2Bucket; readonly kv: KVNamespace; readonly edgeCache?: Cache; readonly now?: number },
): Promise<Response | null> {
  const now = deps.now ?? Date.now();
  const meta = await loadEdgeMeta(pubId, deps, now);
  if (!meta) return null;

  if (meta.revokedAt !== null) return notFoundResponse();
  if (meta.expiresAt !== null && now > meta.expiresAt) return notFoundResponse();

  const secret = extractSecret(request);
  if (!secret) return notFoundResponse();
  const suppliedHash = await sha256Hex(secret);
  if (!constantTimeEqual(suppliedHash, meta.secretHash)) return notFoundResponse();

  if (request.headers.get("if-none-match")?.trim() === meta.etag) {
    return new Response(null, {
      status: 304,
      headers: {
        ...PUBLIC_SECURITY_HEADERS,
        "cache-control": "private, max-age=30",
        etag: meta.etag,
      },
    });
  }

  const payloadKey = payloadCacheKey(pubId, meta);
  let payloadBody: string | null = null;
  const cachedPayload = await cacheMatch(deps.edgeCache, payloadKey);
  if (cachedPayload) {
    try {
      payloadBody = await cachedPayload.text();
    } catch {
      payloadBody = null;
    }
  }
  if (payloadBody === null) {
    const object = await deps.r2.get(meta.r2Key);
    if (!object) return notFoundResponse();
    payloadBody = await object.text();
    await cachePut(
      deps.edgeCache,
      payloadKey,
      new Response(payloadBody, {
        status: 200,
        headers: {
          "cache-control": PAYLOAD_CACHE_CONTROL,
          "content-type": "application/json; charset=utf-8",
        },
      }),
    );
  }

  return new Response(request.method === "HEAD" ? null : payloadBody, {
    status: 200,
    headers: {
      ...PUBLIC_SECURITY_HEADERS,
      "cache-control": "private, max-age=30",
      "content-type": "application/json; charset=utf-8",
      etag: meta.etag,
    },
  });
}
