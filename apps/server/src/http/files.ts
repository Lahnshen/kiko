import { maxUploadBytes } from "@kiko/protocol";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { attachmentDisposition, inlineDisposition, parseByteRange, readCappedOr413 } from "../lib/http.js";
import { sha256Hex } from "../lib/crypto.js";
import type { FileMeta } from "../types.js";
import { attempt } from "./boundary.js";
import { DOCX_MIME, extensionOf, isExplicitBinary, mimeForWorkspacePath, normalizeMime, XLSX_MIME } from "../files/mime.js";
import { normalizeWorkspacePath } from "../files/workspace-tree.js";
import { parseR2S3Credentials, presignR2Url, safeDownloadContentType } from "../edge/r2-presign.js";
import { createArchiveD1 } from "../storage/ArchiveD1.js";
import type { TockDO } from "../do/index.js";
import type { WorkerEnv as Env } from "../worker-env.js";

export {
  handleFileFastUploadRequest,
  handleFileMultipartAbort,
  handleFileMultipartComplete,
  handleFileMultipartStart,
  handleFilePresignBatch,
  handleFilePresignComplete,
  handleFilePresignPut,
} from "./files-fast-upload.js";

const ACTIVE_MIME_TYPES = new Set(["text/html", "application/xhtml+xml", "image/svg+xml"]);
const FILE_META_CACHE_ORIGIN = "https://_tock.internal";
const FILE_META_CACHE_CONTROL = "public, max-age=300";

/** Active-content MIME types (parameters stripped, case-insensitive). */
function isActiveMimeType(mime: string | null | undefined): boolean {
  if (!mime) return false;
  return ACTIVE_MIME_TYPES.has(mime.split(";")[0]!.trim().toLowerCase());
}

const ACTIVE_CONTENT_CSP = "sandbox; default-src 'none'";

const normalizePath = Option.liftThrowable(normalizeWorkspacePath);

const decodeComponent = Option.liftThrowable(decodeURIComponent);

const decodeHeader = (value: string | null): string => (value ? Option.getOrElse(decodeComponent(value), () => value) : "");

const FILE_PRESIGN_GET_TTL_SECONDS = 60;

function wantsPresignedDownload(request: Request, url: URL): boolean {
  const presign = url.searchParams.get("presign");
  if (presign === "1" || presign === "true") return true;
  const accept = (request.headers.get("accept") ?? "").toLowerCase();
  return accept.includes("presign");
}

function parseFileLocatorJson(
  fileId: string,
  raw: string,
): { readonly meta: FileMeta; readonly r2Key: string } | null {
  try {
    return parseCachedR2Locator(fileId, JSON.parse(raw));
  } catch {
    return null;
  }
}

function requestUrlOf(request: Request): URL | null {
  try {
    return new URL(request.url);
  } catch {
    return null;
  }
}

const MAX_INLINE_PRE_EXTRACT_BYTES = 256 * 1024;
const MAX_INLINE_PRE_EXTRACT_CHARS = 128 * 1024;
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const STRUCTURED_EXTRACT_EXTS = new Set(["pdf", "docx", "xlsx", "csv", "tsv", "ics"]);

/** Decodes small plain-text uploads in the Worker so R2 registration indexes them without re-reading R2. */
function inlinePreExtractedText(bytes: Uint8Array, name: string, mime: string): string | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_PRE_EXTRACT_BYTES) return undefined;
  const ext = extensionOf(name);
  const cleanMime = normalizeMime(mime);
  if (
    STRUCTURED_EXTRACT_EXTS.has(ext) ||
    cleanMime === "application/pdf" ||
    cleanMime === DOCX_MIME ||
    cleanMime === XLSX_MIME ||
    cleanMime === "text/csv" ||
    cleanMime === "text/tab-separated-values" ||
    cleanMime === "text/calendar" ||
    isExplicitBinary(ext, cleanMime)
  ) {
    return undefined;
  }
  if (bytes.includes(0)) return undefined;
  try {
    const decoded = STRICT_UTF8.decode(bytes);
    return decoded.length > MAX_INLINE_PRE_EXTRACT_CHARS ? decoded.slice(0, MAX_INLINE_PRE_EXTRACT_CHARS) : decoded;
  } catch {
    return undefined;
  }
}

export const handleFileUpload = Effect.fn("Files.upload")(function* (
  request: Request,
  url: URL,
  env: Env,
  stub: DurableObjectStub<TockDO>,
) {
  const name =
    decodeHeader(request.headers.get("x-file-name")) || url.searchParams.get("name") || "upload.bin";
  const mime = request.headers.get("content-type") || "application/octet-stream";
  const sessionId = url.searchParams.get("sessionId") ?? undefined;
  const r2 = env.FILES;
  const limitBytes = maxUploadBytes(Boolean(r2));
  const capped = yield* readCappedOr413(request, limitBytes);
  if (!capped.ok) {
    return r2 ? capped.response : Response.json({ ok: false, error: "file_too_large", limit: limitBytes }, { status: 413 });
  }
  if (r2) {
    const id = yield* (yield* SecureRandom.SecureRandom).uuidV4();
    const safeName = (name.replace(/[^a-zA-Z0-9._-]/g, "_") || "upload.bin").slice(0, 200);
    const r2Key = `files/${id}/${safeName}`;
    const preExtractedText = inlinePreExtractedText(capped.bytes, name, mime);
    const stored = yield* Effect.promise(() => r2.put(r2Key, capped.bytes, { httpMetadata: { contentType: mime } }));
    const size = stored?.size ?? capped.bytes.byteLength;
    const meta = yield* Effect.promise(() =>
      stub.registerR2File({
        id,
        name,
        mime,
        size,
        r2Key,
        sessionId,
        ...(preExtractedText === undefined ? {} : { preExtractedText }),
      }),
    );
    return Response.json(meta, { status: 201 });
  }

  const uploaded = yield* Effect.result(attempt(() => stub.uploadFile(name, mime, capped.bytes, sessionId)));
  if (Result.isSuccess(uploaded)) return Response.json(uploaded.success, { status: 201 });
  const refused = uploaded.failure.cause;
  const limit = /file_too_large_without_r2_max_(\d+)/.exec(refused instanceof Error ? refused.message : "");
  if (!limit) return yield* Effect.die(refused);
  return Response.json({ ok: false, error: "file_too_large", limit: Number(limit[1]) }, { status: 413 });
});

function defaultEdgeCache(): Cache | undefined {
  try {
    if (typeof caches === "undefined") return undefined;
    return (caches as CacheStorage & { readonly default?: Cache }).default;
  } catch {
    return undefined;
  }
}

/** Stable per-owner scope from the owner's Durable Object stub (`idFromName(owner)`). */
function ownerScopeOfStub(stub: unknown): string | null {
  if (typeof stub !== "object" || stub === null) return null;
  const candidate = stub as { readonly name?: unknown; readonly id?: unknown };
  if (typeof candidate.name === "string" && candidate.name.length > 0) return candidate.name;
  const id = candidate.id;
  if (typeof id !== "object" || id === null) return null;
  const idRecord = id as { readonly name?: unknown; readonly toString?: unknown };
  if (typeof idRecord.name === "string" && idRecord.name.length > 0) return idRecord.name;
  if (typeof idRecord.toString === "function") {
    try {
      const text = (idRecord.toString as () => string).call(id);
      if (text && text !== "[object Object]") return text;
    } catch {
      return null;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCachedR2Locator(
  fileId: string,
  value: unknown,
): { readonly meta: FileMeta; readonly r2Key: string } | null {
  if (!isRecord(value)) return null;
  const { meta, r2Key } = value;
  if (typeof r2Key !== "string" || r2Key.length === 0 || !isRecord(meta)) return null;
  if (
    meta["id"] !== fileId ||
    typeof meta["name"] !== "string" ||
    typeof meta["mime"] !== "string" ||
    typeof meta["size"] !== "number"
  ) {
    return null;
  }
  return { meta: meta as unknown as FileMeta, r2Key };
}

export const handleFileDownload = Effect.fn("Files.download")(function* (
  request: Request,
  fileId: string,
  env: Env,
  stub: DurableObjectStub<TockDO>,
) {
  const edgeCache = defaultEdgeCache();
  const ownerScope = ownerScopeOfStub(stub);
  const ownerHash = ownerScope
    ? (yield* Effect.promise(() => sha256Hex(ownerScope))).slice(0, 32)
    : null;
  const metaCacheKey =
    edgeCache && ownerHash
      ? new Request(
          `${FILE_META_CACHE_ORIGIN}/file-meta/${ownerHash}/${encodeURIComponent(fileId)}`,
        )
      : null;
  const requestUrl = requestUrlOf(request);
  const presignCredentials =
    requestUrl && wantsPresignedDownload(request, requestUrl)
      ? parseR2S3Credentials(env.FILES_S3)
      : null;

  let found:
    | { readonly kind: "r2"; readonly meta: FileMeta; readonly r2Key: string }
    | { readonly kind: "inline"; readonly meta: FileMeta; readonly bytes: Uint8Array }
    | null = null;

  if (edgeCache && metaCacheKey) {
    const cached = yield* Effect.promise(() => edgeCache.match(metaCacheKey).catch(() => undefined));
    if (cached) {
      const parsed = yield* Effect.promise(async () => {
        try {
          return parseCachedR2Locator(fileId, await cached.json());
        } catch {
          return null;
        }
      });
      if (parsed) {
        found = { kind: "r2", meta: parsed.meta, r2Key: parsed.r2Key };
      }
    }
  }

  if (!found && ownerHash) {
    if (env.EDGE_KV) {
      const kv = env.EDGE_KV;
      const key = `file:${ownerHash}:${fileId}`;
      const raw = yield* Effect.promise(() => kv.get(key).catch(() => null));
      if (raw) {
        const parsedLocator = parseFileLocatorJson(fileId, raw);
        if (parsedLocator) {
          found = { kind: "r2", meta: parsedLocator.meta, r2Key: parsedLocator.r2Key };
        }
      }
    }
    if (!found && env.TOCK_ARCHIVE_DB) {
      const archive = createArchiveD1(env.TOCK_ARCHIVE_DB);
      const entry = yield* Effect.promise(() =>
        archive.getFileIndex(ownerHash, fileId).catch(() => null),
      );
      if (entry && entry.storageKind === "r2" && entry.r2Key) {
        found = {
          kind: "r2",
          meta: {
            id: entry.fileId,
            name: entry.name,
            mime: entry.mime,
            size: entry.size,
            storageKind: "r2",
            r2Key: entry.r2Key,
            sessionId: entry.sessionId,
            createdAt: entry.createdAt,
          },
          r2Key: entry.r2Key,
        };
      }
    }
    if (found?.kind === "r2" && edgeCache && metaCacheKey) {
      const locator = Response.json(
        { meta: found.meta, r2Key: found.r2Key },
        { headers: { "cache-control": FILE_META_CACHE_CONTROL } },
      );
      yield* Effect.promise(() => edgeCache.put(metaCacheKey, locator).catch(() => undefined));
    }
  }

  if (!found) {
    found = yield* Effect.promise(async () => stub.getFileMetaOrInline(fileId));
    if (found?.kind === "r2" && edgeCache && metaCacheKey) {
      const locator = Response.json(
        { meta: found.meta, r2Key: found.r2Key },
        { headers: { "cache-control": FILE_META_CACHE_CONTROL } },
      );
      yield* Effect.promise(() => edgeCache.put(metaCacheKey, locator).catch(() => undefined));
    }
  }
  if (!found) return Response.json({ ok: false, error: "not_found" }, { status: 404 });

  const active = isActiveMimeType(found.meta.mime);

  if (found.kind === "r2" && presignCredentials) {
    const wantsInline = requestUrl?.searchParams.get("disposition") === "inline";
    const presigned = yield* Effect.promise(() =>
      presignR2Url({
        credentials: presignCredentials,
        method: "GET",
        key: found.r2Key,
        expiresSeconds: FILE_PRESIGN_GET_TTL_SECONDS,
        responseContentDisposition:
          wantsInline && !active ? inlineDisposition(found.meta.name) : attachmentDisposition(found.meta.name),
        responseContentType: safeDownloadContentType(found.meta.mime),
      }),
    );
    return new Response(null, {
      status: 302,
      headers: {
        location: presigned.url,
        "cache-control": "private, max-age=45",
        "x-content-type-options": "nosniff",
      },
    });
  }

  const total = found.kind === "inline" ? found.bytes.byteLength : found.meta.size;
  const etag = `"${fileId}"`;
  const baseHeaders: Record<string, string> = {
    "content-type": found.meta.mime,
    "accept-ranges": "bytes",
    "cache-control": "private, max-age=31536000, immutable",
    etag,
    "x-file-size": String(total),
    "content-disposition": active ? attachmentDisposition(found.meta.name) : inlineDisposition(found.meta.name),
    "x-content-type-options": "nosniff",
    ...(active ? { "content-security-policy": ACTIVE_CONTENT_CSP } : {}),
  };

  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}` || ifNoneMatch === "*")) {
    return new Response(null, { status: 304, headers: baseHeaders });
  }

  if (request.method === "HEAD") {
    return new Response(null, { headers: { ...baseHeaders, "content-length": String(total) } });
  }

  const rangeHeader = request.headers.get("range");
  const parsedRange = rangeHeader !== null ? parseByteRange(rangeHeader, total) : null;
  if (parsedRange?.kind === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, "content-range": `bytes */${total}` },
    });
  }

  const r2 = env.FILES;
  if (found.kind === "r2" && r2) {
    if (parsedRange?.kind === "range") {
      const length = parsedRange.end - parsedRange.start + 1;
      const obj = yield* Effect.promise(() => r2.get(found.r2Key, { range: { offset: parsedRange.start, length } }));
      if (!obj) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
      return new Response(obj.body, {
        status: 206,
        headers: {
          ...baseHeaders,
          "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${total}`,
          "content-length": String(length),
        },
      });
    }
    const obj = yield* Effect.promise(() => r2.get(found.r2Key));
    if (!obj) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
    return new Response(obj.body, { headers: { ...baseHeaders, "content-length": String(total) } });
  }

  const bytes = found.kind === "inline" ? found.bytes : (yield* Effect.promise(async () => stub.getFile(fileId)))?.bytes;
  if (!bytes) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
  if (parsedRange?.kind === "range") {
    const slice = bytes.subarray(parsedRange.start, parsedRange.end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        ...baseHeaders,
        "content-range": `bytes ${parsedRange.start}-${parsedRange.end}/${total}`,
        "content-length": String(slice.byteLength),
      },
    });
  }
  return new Response(bytes, { headers: { ...baseHeaders, "content-length": String(total) } });
});

export const handleWorkspaceFileDownload = Effect.fn("Files.workspaceDownload")(function* (
  request: Request,
  url: URL,
  stub: DurableObjectStub<TockDO>,
) {
  const rawPath = url.searchParams.get("path");
  if (!rawPath) {
    return Response.json({ ok: false, error: "missing_path" }, { status: 400 });
  }
  const normalized = normalizePath(rawPath);
  if (Option.isNone(normalized)) return Response.json({ ok: false, error: "invalid_path" }, { status: 400 });
  const norm = normalized.value;
  const entry = yield* Effect.promise(() => stub.readWorkspaceEntry(norm));
  if (!entry) {
    return Response.json({ ok: false, error: "not_found" }, { status: 404 });
  }
  const bytes = new TextEncoder().encode(entry.content);
  const name = entry.path.slice(entry.path.lastIndexOf("/") + 1) || "file.txt";
  const download = url.searchParams.get("download") === "1";
  const mime = mimeForWorkspacePath(entry.path);
  const active = isActiveMimeType(mime);
  const headers: Record<string, string> = {
    "content-type": mime,
    "content-length": String(bytes.byteLength),
    "content-disposition": download || active ? attachmentDisposition(name) : inlineDisposition(name),
    "cache-control": "private, no-cache",
    "x-content-type-options": "nosniff",
    ...(active ? { "content-security-policy": ACTIVE_CONTENT_CSP } : {}),
  };
  if (request.method === "HEAD") {
    return new Response(null, { headers });
  }
  return new Response(bytes, { headers });
});

export const handleFileExtract = Effect.fn("Files.extract")(function* (
  fileId: string,
  stub: DurableObjectStub<TockDO>,
) {
  const extracted = yield* Effect.promise(() => stub.extractFile(fileId));
  if (!extracted) {
    return Response.json({ ok: false, error: "not_found" }, { status: 404 });
  }
  return Response.json({
    ok: true,
    id: extracted.meta.id,
    kind: extracted.kind,
    extracted: extracted.text !== null,
    ...(extracted.metadata ? { metadata: extracted.metadata } : {}),
  });
});
