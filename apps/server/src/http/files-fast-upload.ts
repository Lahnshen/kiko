import { maxUploadBytes } from "@kiko/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { bytesToHex, createHmacTokenCodec, sha256Bytes, sha256Hex } from "../lib/crypto.js";
import { readCappedOr413 } from "../lib/http.js";
import { parseR2S3Credentials, presignR2Url, type R2S3Credentials } from "../edge/r2-presign.js";
import { createArchiveD1, hashOwner } from "../storage/ArchiveD1.js";
import type { FileMeta } from "../types.js";
import type { TockDO } from "../do/index.js";
import type { WorkerEnv as Env } from "../worker-env.js";

const PUT_TTL_SECONDS = 120;
const COMPLETE_TTL_MS = 10 * 60 * 1000;
const MULTIPART_TOKEN_TTL_MS = 60 * 60 * 1000;
const PRESIGN_JSON_MAX = 16 * 1024;
const BATCH_JSON_MAX = 32 * 1024;
const COMPLETE_JSON_MAX = 2 * 1024 * 1024;
const MAX_PRE_EXTRACTED_BYTES = 256 * 1024;
const MAX_BATCH_FILES = 20;
const MIN_PART_SIZE = 5 * 1024 * 1024;
const MAX_PART_SIZE = 50 * 1024 * 1024;
const MAX_PARTS = 100;
const MIME_KEY_HEX = 16;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SHA256_HEX = /^[0-9a-fA-F]{64}$/;
const utf8 = new TextEncoder();

type GetStub = (owner: string) => DurableObjectStub<TockDO> | Promise<DurableObjectStub<TockDO>>;

interface TokenBase {
  readonly owner: string; readonly fileId: string; readonly name: string; readonly mime: string;
  readonly size: number; readonly r2Key: string; readonly sessionId: string | null;
  readonly sha256: string | null; readonly exp: number;
}
interface FileCompletePayload extends TokenBase {}
interface MultipartPayload extends TokenBase { readonly uploadId: string; }
interface PresignFileSpec {
  readonly name: string; readonly mime: string; readonly size: number;
  readonly sessionId: string | null; readonly sha256: string | null;
}
interface RegisterFileInput {
  readonly id: string; readonly name: string; readonly mime: string; readonly size: number;
  readonly r2Key: string; readonly sessionId: string | null; readonly preExtractedText?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const fail = (error: string, status: number, extra: Record<string, unknown> = {}): Response =>
  Response.json({ ok: false, error, ...extra }, { status });
const dateFromMillis = (millis: number): Date => new Date(millis);

function validateTokenBase(value: unknown): TokenBase | null {
  if (!isRecord(value)) return null;
  const { owner, fileId, name, mime, size, r2Key, sessionId, exp } = value;
  if (
    typeof owner !== "string" || owner.length === 0 ||
    typeof fileId !== "string" || fileId.length === 0 ||
    typeof name !== "string" || name.length === 0 ||
    typeof mime !== "string" || mime.length === 0 ||
    typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
    typeof r2Key !== "string" || r2Key.length === 0 ||
    (sessionId !== null && typeof sessionId !== "string") ||
    typeof exp !== "number" || !Number.isFinite(exp)
  ) return null;
  const rawSha = value["sha256"];
  if (rawSha !== undefined && rawSha !== null && (typeof rawSha !== "string" || !SHA256_HEX.test(rawSha))) {
    return null;
  }
  const sha256 = typeof rawSha === "string" ? rawSha.toLowerCase() : null;
  return { owner, fileId, name, mime, size, r2Key, sessionId, sha256, exp };
}

function validateCompletePayload(value: unknown): FileCompletePayload | null {
  return validateTokenBase(value);
}

function validateMultipartPayload(value: unknown): MultipartPayload | null {
  const base = validateTokenBase(value);
  const uploadId = isRecord(value) ? value["uploadId"] : null;
  if (!base || typeof uploadId !== "string" || uploadId.length === 0) return null;
  return { ...base, uploadId };
}

const fileCompleteCodec = createHmacTokenCodec<FileCompletePayload>({
  domain: "tock-file-complete-v1", tokenPrefix: "fcp1_", signingPrefix: "file-complete:",
  validate: validateCompletePayload,
});
const multipartCodec = createHmacTokenCodec<MultipartPayload>({
  domain: "tock-file-multipart-v1", tokenPrefix: "fmp1_", signingPrefix: "file-multipart:",
  validate: validateMultipartPayload,
});

function decodeJsonRecord(bytes: Uint8Array): Record<string, unknown> | Response {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return fail("invalid_json", 400);
  }
  return isRecord(parsed) ? parsed : fail("invalid_body", 400);
}

async function deterministicFileId(seed: string): Promise<string> {
  const digest = await sha256Bytes(seed);
  let body = "";
  for (let index = 0; index < 26; index += 1) body += CROCKFORD[digest[index]! % CROCKFORD.length];
  return `file_${body}`;
}

const safeR2FileName = (name: string): string =>
  (name.replace(/[^a-zA-Z0-9._-]/g, "_") || "upload.bin").slice(0, 200);

const filePresignSeed = (
  owner: string, name: string, mime: string, size: number, sessionId: string | null, sha256: string | null,
): string =>
  sha256 === null
    ? JSON.stringify([owner, name, mime, size, sessionId])
    : JSON.stringify([owner, name, mime, size, sessionId, "sha256", sha256]);

async function r2KeyFor(
  ownerHash: string, fileId: string, name: string, sha256: string | null, mime: string,
): Promise<string> {
  if (sha256 === null) return `files/${ownerHash}/${fileId}/${safeR2FileName(name)}`;
  const mimeSegment = (await sha256Hex(mime)).slice(0, MIME_KEY_HEX);
  return `files/${ownerHash}/sha256/${sha256}/${mimeSegment}/${safeR2FileName(name)}`;
}

function parseFileDescriptor(value: unknown, defaultSessionId: string | null = null): PresignFileSpec | Response {
  if (!isRecord(value)) return fail("invalid_body", 400);
  const { name, mime, size } = value;
  const rawSessionId = value["sessionId"];
  const rawSha256 = value["sha256"];
  if (
    typeof name !== "string" || name.trim().length === 0 ||
    typeof mime !== "string" || mime.trim().length === 0 ||
    typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
    (rawSessionId !== undefined && rawSessionId !== null && typeof rawSessionId !== "string")
  ) return fail("invalid_body", 400);
  let sha256: string | null = null;
  if (rawSha256 !== undefined && rawSha256 !== null) {
    if (typeof rawSha256 !== "string" || !SHA256_HEX.test(rawSha256)) return fail("invalid_sha256", 400);
    sha256 = rawSha256.toLowerCase();
  }
  const sessionId =
    rawSessionId === undefined ? defaultSessionId : typeof rawSessionId === "string" ? rawSessionId : null;
  return { name, mime, size, sessionId, sha256 };
}

function parsePreExtracted(body: Record<string, unknown>): string | undefined | Response {
  const raw = body["preExtracted"] ?? body["preExtractedText"];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") return fail("invalid_body", 400);
  if (utf8.encode(raw).byteLength > MAX_PRE_EXTRACTED_BYTES) {
    return fail("pre_extracted_too_large", 413, { limit: MAX_PRE_EXTRACTED_BYTES });
  }
  return raw;
}

function parseUploadedParts(raw: unknown): Array<{ readonly partNumber: number; readonly etag: string }> | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_PARTS) return null;
  const parts: Array<{ readonly partNumber: number; readonly etag: string }> = [];
  let previous = 0;
  for (const item of raw) {
    if (!isRecord(item)) return null;
    const { partNumber, etag } = item;
    if (
      typeof partNumber !== "number" || !Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber <= previous ||
      typeof etag !== "string" || etag.trim().length === 0 || etag.length > 512
    ) return null;
    previous = partNumber;
    parts.push({ partNumber, etag });
  }
  return parts;
}

function checksumHex(value: unknown): string | null {
  if (typeof value === "string") {
    const cleaned = value.replace(/^["']|["']$/g, "").trim().toLowerCase();
    return SHA256_HEX.test(cleaned) ? cleaned : null;
  }
  if (value instanceof ArrayBuffer) return bytesToHex(new Uint8Array(value)).toLowerCase();
  if (ArrayBuffer.isView(value)) {
    return bytesToHex(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)).toLowerCase();
  }
  return null;
}

async function readObjectDigest(bucket: R2Bucket | undefined, key: string, head: R2Object): Promise<string | null> {
  const headDigest = checksumHex((head.checksums as { readonly sha256?: unknown } | undefined)?.sha256);
  if (headDigest !== null) return headDigest;
  if (!bucket || typeof bucket.get !== "function") return null;
  try {
    const object = await bucket.get(key);
    if (!object) return null;
    const candidate = object as unknown as {
      readonly arrayBuffer?: () => Promise<ArrayBuffer>;
      readonly bytes?: () => Promise<Uint8Array>;
      readonly body?: ReadableStream;
    };
    let bytes: Uint8Array;
    if (typeof candidate.arrayBuffer === "function") bytes = new Uint8Array(await candidate.arrayBuffer());
    else if (typeof candidate.bytes === "function") bytes = await candidate.bytes();
    else if (candidate.body) bytes = new Uint8Array(await new Response(candidate.body).arrayBuffer());
    else return null;
    return bytesToHex(await sha256Bytes(bytes)).toLowerCase();
  } catch {
    return null;
  }
}

async function sha256State(
  bucket: R2Bucket | undefined, key: string, head: R2Object | null, expected: string,
): Promise<"match" | "mismatch" | "unknown"> {
  if (!head) return "unknown";
  const actual = await readObjectDigest(bucket, key, head);
  if (actual === null) return "unknown";
  return actual === expected.toLowerCase() ? "match" : "mismatch";
}

function customShaVerified(head: R2Object, expected: string): boolean {
  const metadata = head.customMetadata;
  if (!metadata || metadata["sha256Verified"] !== "1") return false;
  const marked = metadata["sha256"];
  return marked === undefined || marked.toLowerCase() === expected.toLowerCase();
}

async function deleteStoredObject(bucket: R2Bucket | undefined, key: string): Promise<void> {
  if (!bucket || typeof bucket.delete !== "function") return;
  await bucket.delete(key).catch(() => undefined);
}

async function dedupDigestVerified(
  bucket: R2Bucket | undefined, key: string, head: R2Object, sha256: string,
): Promise<boolean> {
  const state = await sha256State(bucket, key, head, sha256);
  if (state === "match") return true;
  if (state === "mismatch") {
    await deleteStoredObject(bucket, key);
    return false;
  }
  return customShaVerified(head, sha256);
}

async function completedDigestError(
  bucket: R2Bucket | undefined, payload: TokenBase, head: R2Object,
): Promise<Response | null> {
  if (payload.sha256 === null) return null;
  const state = await sha256State(bucket, payload.r2Key, head, payload.sha256);
  if (state === "match" || (state === "unknown" && customShaVerified(head, payload.sha256))) return null;
  await deleteStoredObject(bucket, payload.r2Key);
  return fail("sha256_mismatch", 400);
}

async function registerPresignedFile(input: {
  readonly env: Env; readonly owner: string; readonly ownerHash: string; readonly getStub: GetStub;
  readonly fileId: string; readonly name: string; readonly mime: string; readonly size: number;
  readonly r2Key: string; readonly sessionId: string | null; readonly createdAt: number;
  readonly preExtracted?: string;
}): Promise<FileMeta> {
  const meta: FileMeta = {
    id: input.fileId, name: input.name, mime: input.mime, size: input.size,
    storageKind: "r2", r2Key: input.r2Key, sessionId: input.sessionId, createdAt: input.createdAt,
  };
  const sideWrites: Promise<unknown>[] = [];
  if (input.env.EDGE_KV) {
    const kv = input.env.EDGE_KV;
    const key = `file:${input.ownerHash}:${input.fileId}`;
    const value = JSON.stringify({ meta, r2Key: input.r2Key });
    sideWrites.push(kv.put(key, value).catch(() => undefined));
  }
  if (input.env.TOCK_ARCHIVE_DB) {
    sideWrites.push(
      createArchiveD1(input.env.TOCK_ARCHIVE_DB)
        .upsertFileIndex(input.ownerHash, {
          fileId: input.fileId, name: input.name, mime: input.mime, size: input.size,
          storageKind: "r2", r2Key: input.r2Key, sessionId: input.sessionId, createdAt: input.createdAt,
        })
        .catch(() => undefined),
    );
  }
  const stub = await input.getStub(input.owner);
  const registerInput: RegisterFileInput = {
    id: input.fileId, name: input.name, mime: input.mime, size: input.size,
    r2Key: input.r2Key, sessionId: input.sessionId,
    ...(input.preExtracted === undefined ? {} : { preExtractedText: input.preExtracted }),
  };
  const register = async (): Promise<FileMeta | undefined> => {
    try {
      return await stub.registerR2File(registerInput);
    } catch (error) {
      const lookup = (stub as unknown as {
        getFileMetaOrInline?: (id: string) => Promise<{ kind: string; meta?: FileMeta } | null>;
      }).getFileMetaOrInline;
      if (typeof lookup === "function") {
        const existing = await lookup.call(stub, input.fileId).catch(() => null);
        if (existing?.kind === "r2" && existing.meta) return existing.meta;
      }
      throw error;
    }
  };
  const [registered] = await Promise.all([register(), ...sideWrites]);
  return registered ?? meta;
}

const finalizeRegisteredFile = (input: {
  readonly env: Env; readonly owner: string; readonly ownerHash: string; readonly getStub: GetStub;
  readonly payload: TokenBase; readonly nowMs: number; readonly preExtracted?: string;
}): Promise<FileMeta> =>
  registerPresignedFile({
    env: input.env, owner: input.owner, ownerHash: input.ownerHash, getStub: input.getStub,
    fileId: input.payload.fileId, name: input.payload.name, mime: input.payload.mime, size: input.payload.size,
    r2Key: input.payload.r2Key, sessionId: input.payload.sessionId, createdAt: input.nowMs,
    ...(input.preExtracted === undefined ? {} : { preExtracted: input.preExtracted }),
  });

async function issuePresignPut(
  spec: PresignFileSpec,
  ctx: {
    readonly env: Env; readonly owner: string; readonly ownerHash: string;
    readonly credentials: R2S3Credentials; readonly secret: string; readonly nowMs: number;
    readonly getStub?: GetStub;
  },
): Promise<Record<string, unknown>> {
  const fileId = await deterministicFileId(
    filePresignSeed(ctx.owner, spec.name, spec.mime, spec.size, spec.sessionId, spec.sha256),
  );
  const r2Key = await r2KeyFor(ctx.ownerHash, fileId, spec.name, spec.sha256, spec.mime);
  const now = dateFromMillis(ctx.nowMs);
  const bucket = ctx.env.FILES;
  const headPromise = spec.sha256 !== null && bucket ? bucket.head(r2Key).catch(() => null) : Promise.resolve(null);
  const [head, presigned, completeToken] = await Promise.all([
    headPromise,
    presignR2Url({
      credentials: ctx.credentials, method: "PUT", key: r2Key, expiresSeconds: PUT_TTL_SECONDS,
      contentType: spec.mime, contentLength: spec.size, now,
    }),
    fileCompleteCodec.sign(
      {
        owner: ctx.owner, fileId, name: spec.name, mime: spec.mime, size: spec.size, r2Key,
        sessionId: spec.sessionId, sha256: spec.sha256, exp: ctx.nowMs + COMPLETE_TTL_MS,
      },
      ctx.secret,
    ),
  ]);
  const dedupCandidate =
    spec.sha256 !== null && head !== null && head.size === spec.size &&
    head.httpMetadata?.contentType === spec.mime;
  if (dedupCandidate && spec.sha256 !== null && head) {
    const verified = await dedupDigestVerified(bucket, r2Key, head, spec.sha256);
    if (verified) {
      if (ctx.getStub) {
        const file = await registerPresignedFile({
          env: ctx.env, owner: ctx.owner, ownerHash: ctx.ownerHash, getStub: ctx.getStub,
          fileId, name: spec.name, mime: spec.mime, size: spec.size, r2Key,
          sessionId: spec.sessionId, createdAt: ctx.nowMs,
        });
        return { ok: true, alreadyExists: true, fileId, file, completeToken };
      }
      return {
        ok: true, alreadyExists: true, fileId, putUrl: presigned.url,
        requiredHeaders: presigned.requiredHeaders, expiresAt: presigned.expiresAt, completeToken,
      };
    }
  }
  return {
    ok: true, fileId, putUrl: presigned.url, requiredHeaders: presigned.requiredHeaders,
    expiresAt: presigned.expiresAt, completeToken,
  };
}

export const handleFilePresignPut = Effect.fn("Files.presignPut")(function* (
  request: Request, env: Env, owner: string, getStub?: GetStub,
) {
  const credentials = parseR2S3Credentials(env.FILES_S3);
  if (!credentials) return fail("presign_unavailable", 501);
  const secret = env.VAULT_MASTER_KEY?.trim() ?? "";
  if (!secret) return fail("signing_unavailable", 500);
  const capped = yield* readCappedOr413(request, PRESIGN_JSON_MAX);
  if (!capped.ok) return capped.response;
  const parsed = decodeJsonRecord(capped.bytes);
  if (parsed instanceof Response) return parsed;
  const spec = parseFileDescriptor(parsed);
  if (spec instanceof Response) return spec;
  const limitBytes = maxUploadBytes(true);
  if (spec.size > limitBytes) return fail("file_too_large", 413, { limit: limitBytes });
  const ownerHash = yield* Effect.promise(() => hashOwner(owner));
  const nowMs = yield* Clock.currentTimeMillis;
  const body = yield* Effect.promise(() =>
    issuePresignPut(spec, { env, owner, ownerHash, credentials, secret, nowMs, ...(getStub ? { getStub } : {}) }),
  );
  return Response.json(body);
});

export const handleFilePresignBatch = Effect.fn("Files.presignBatch")(function* (
  request: Request, env: Env, owner: string, getStub?: GetStub,
) {
  const credentials = parseR2S3Credentials(env.FILES_S3);
  if (!credentials) return fail("presign_unavailable", 501);
  const secret = env.VAULT_MASTER_KEY?.trim() ?? "";
  if (!secret) return fail("signing_unavailable", 500);
  const capped = yield* readCappedOr413(request, BATCH_JSON_MAX);
  if (!capped.ok) return capped.response;
  const parsed = decodeJsonRecord(capped.bytes);
  if (parsed instanceof Response) return parsed;
  const filesRaw = parsed["files"];
  if (!Array.isArray(filesRaw) || filesRaw.length === 0) return fail("invalid_body", 400);
  if (filesRaw.length > MAX_BATCH_FILES) return fail("too_many_files", 400, { max: MAX_BATCH_FILES });
  const rawTopSessionId = parsed["sessionId"];
  if (rawTopSessionId !== undefined && rawTopSessionId !== null && typeof rawTopSessionId !== "string") {
    return fail("invalid_body", 400);
  }
  const topSessionId = typeof rawTopSessionId === "string" ? rawTopSessionId : null;
  const limitBytes = maxUploadBytes(true);
  const specs: PresignFileSpec[] = [];
  for (const entry of filesRaw) {
    const spec = parseFileDescriptor(entry, topSessionId);
    if (spec instanceof Response) return spec;
    if (spec.size > limitBytes) return fail("file_too_large", 413, { limit: limitBytes });
    specs.push(spec);
  }
  const ownerHash = yield* Effect.promise(() => hashOwner(owner));
  const nowMs = yield* Clock.currentTimeMillis;
  const ctx = { env, owner, ownerHash, credentials, secret, nowMs, ...(getStub ? { getStub } : {}) };
  const items = yield* Effect.promise(() =>
    Promise.all(specs.map(async (spec) => ({ name: spec.name, ...(await issuePresignPut(spec, ctx)) }))),
  );
  return Response.json({ ok: true, files: items, items });
});

export const handleFileMultipartStart = Effect.fn("Files.multipartStart")(function* (
  request: Request, env: Env, owner: string, getStub?: GetStub,
) {
  const bucket = env.FILES;
  const credentials = parseR2S3Credentials(env.FILES_S3);
  const secret = env.VAULT_MASTER_KEY?.trim() ?? "";
  if (!bucket || !credentials || !secret) return fail("multipart_unavailable", 501);
  const capped = yield* readCappedOr413(request, PRESIGN_JSON_MAX);
  if (!capped.ok) return capped.response;
  const parsed = decodeJsonRecord(capped.bytes);
  if (parsed instanceof Response) return parsed;
  const spec = parseFileDescriptor(parsed);
  if (spec instanceof Response) return spec;
  const limitBytes = maxUploadBytes(true);
  if (spec.size > limitBytes) return fail("file_too_large", 413, { limit: limitBytes });
  let partSize = MIN_PART_SIZE;
  const rawPartSize = parsed["partSize"];
  if (rawPartSize !== undefined && rawPartSize !== null) {
    if (typeof rawPartSize !== "number" || !Number.isFinite(rawPartSize)) return fail("invalid_body", 400);
    partSize = Math.min(MAX_PART_SIZE, Math.max(MIN_PART_SIZE, Math.floor(rawPartSize)));
  }
  const partCount = Math.max(1, Math.ceil(spec.size / partSize));
  if (partCount > MAX_PARTS) return fail("too_many_parts", 400, { max: MAX_PARTS });
  const ownerHash = yield* Effect.promise(() => hashOwner(owner));
  const nowMs = yield* Clock.currentTimeMillis;
  const sha256 = spec.sha256;
  const { fileId, r2Key } = yield* Effect.promise(async () => {
    const id = await deterministicFileId(filePresignSeed(owner, spec.name, spec.mime, spec.size, spec.sessionId, sha256));
    return { fileId: id, r2Key: await r2KeyFor(ownerHash, id, spec.name, sha256, spec.mime) };
  });
  if (sha256 !== null) {
    const head = yield* Effect.promise(() => bucket.head(r2Key).catch(() => null));
    const candidate = head !== null && head.size === spec.size && head.httpMetadata?.contentType === spec.mime;
    if (candidate && head) {
      const verified = yield* Effect.promise(() => dedupDigestVerified(bucket, r2Key, head, sha256));
      if (verified) {
        const completeToken = yield* Effect.promise(() =>
          fileCompleteCodec.sign(
            {
              owner, fileId, name: spec.name, mime: spec.mime, size: spec.size,
              r2Key, sessionId: spec.sessionId, sha256, exp: nowMs + COMPLETE_TTL_MS,
            },
            secret,
          ),
        );
        if (getStub) {
          const file = yield* Effect.promise(() =>
            registerPresignedFile({
              env, owner, ownerHash, getStub, fileId, name: spec.name, mime: spec.mime,
              size: spec.size, r2Key, sessionId: spec.sessionId, createdAt: nowMs,
            }),
          );
          return Response.json({ ok: true, alreadyExists: true, fileId, file, completeToken });
        }
        return Response.json({ ok: true, alreadyExists: true, fileId, completeToken });
      }
    }
  }
  const upload = yield* Effect.promise(() =>
    bucket.createMultipartUpload(r2Key, { httpMetadata: { contentType: spec.mime } }),
  );
  const now = dateFromMillis(nowMs);
  const parts = yield* Effect.promise(() =>
    Promise.all(
      Array.from({ length: partCount }, async (_, index) => {
        const partNumber = index + 1;
        const contentLength = partNumber < partCount ? partSize : spec.size - (partCount - 1) * partSize;
        const presigned = await presignR2Url({
          credentials, method: "PUT", key: r2Key, expiresSeconds: PUT_TTL_SECONDS,
          contentType: spec.mime, contentLength,
          queryParams: { partNumber: String(partNumber), uploadId: upload.uploadId }, now,
        });
        return { partNumber, putUrl: presigned.url, requiredHeaders: presigned.requiredHeaders };
      }),
    ),
  );
  const multipartToken = yield* Effect.promise(() =>
    multipartCodec.sign(
      {
        owner, fileId, uploadId: upload.uploadId, name: spec.name, mime: spec.mime,
        size: spec.size, r2Key, sessionId: spec.sessionId, sha256, exp: nowMs + MULTIPART_TOKEN_TTL_MS,
      },
      secret,
    ),
  );
  return Response.json({
    ok: true, fileId, uploadId: upload.uploadId, partSize, parts,
    expiresAt: nowMs + PUT_TTL_SECONDS * 1000, multipartToken,
  });
});

export const handleFileMultipartComplete = Effect.fn("Files.multipartComplete")(function* (
  request: Request, env: Env, owner: string, getStub: GetStub,
) {
  const bucket = env.FILES;
  if (!bucket) return fail("multipart_unavailable", 501);
  const secret = env.VAULT_MASTER_KEY?.trim() ?? "";
  if (!secret) return fail("invalid_token", 400);
  const capped = yield* readCappedOr413(request, COMPLETE_JSON_MAX);
  if (!capped.ok) return capped.response;
  const parsed = decodeJsonRecord(capped.bytes);
  if (parsed instanceof Response) return parsed;
  const token = parsed["multipartToken"];
  if (typeof token !== "string" || token.length === 0) return fail("invalid_token", 400);
  const nowMs = yield* Clock.currentTimeMillis;
  const payload = yield* Effect.promise(() => multipartCodec.verify(token, secret));
  if (!payload || payload.owner !== owner || payload.exp <= nowMs) return fail("invalid_token", 400);
  const preExtracted = parsePreExtracted(parsed);
  if (preExtracted instanceof Response) return preExtracted;
  const parts = parseUploadedParts(parsed["parts"]);
  if (!parts) return fail("invalid_parts", 400);
  const completed = yield* Effect.promise(async () => {
    try {
      await bucket.resumeMultipartUpload(payload.r2Key, payload.uploadId).complete(parts);
      return true;
    } catch {
      return false;
    }
  });
  if (!completed) return fail("multipart_complete_failed", 400);
  const head = yield* Effect.promise(() => bucket.head(payload.r2Key).catch(() => null));
  if (!head) return fail("upload_missing", 400);
  if (head.size !== payload.size) return fail("size_mismatch", 400);
  const digestError = yield* Effect.promise(() => completedDigestError(bucket, payload, head));
  if (digestError) return digestError;
  const ownerHash = yield* Effect.promise(() => hashOwner(owner));
  const registered = yield* Effect.promise(() =>
    finalizeRegisteredFile({ env, owner, ownerHash, getStub, payload, nowMs, preExtracted }),
  );
  return Response.json(registered, { status: 201 });
});

export const handleFileMultipartAbort = Effect.fn("Files.multipartAbort")(function* (
  request: Request, env: Env, owner: string,
) {
  const bucket = env.FILES;
  if (!bucket) return fail("multipart_unavailable", 501);
  const secret = env.VAULT_MASTER_KEY?.trim() ?? "";
  if (!secret) return fail("invalid_token", 400);
  const capped = yield* readCappedOr413(request, PRESIGN_JSON_MAX);
  if (!capped.ok) return capped.response;
  const parsed = decodeJsonRecord(capped.bytes);
  if (parsed instanceof Response) return parsed;
  const token = parsed["multipartToken"];
  if (typeof token !== "string" || token.length === 0) return fail("invalid_token", 400);
  const nowMs = yield* Clock.currentTimeMillis;
  const payload = yield* Effect.promise(() => multipartCodec.verify(token, secret));
  if (!payload || payload.owner !== owner || payload.exp <= nowMs) return fail("invalid_token", 400);
  const aborted = yield* Effect.promise(async () => {
    try {
      await bucket.resumeMultipartUpload(payload.r2Key, payload.uploadId).abort();
      return true;
    } catch {
      return false;
    }
  });
  if (!aborted) return fail("multipart_abort_failed", 400);
  return Response.json({ ok: true });
});

export const handleFilePresignComplete = Effect.fn("Files.presignComplete")(function* (
  request: Request, env: Env, owner: string, getStub: GetStub,
) {
  const secret = env.VAULT_MASTER_KEY?.trim() ?? "";
  if (!secret) return fail("invalid_token", 400);
  const capped = yield* readCappedOr413(request, COMPLETE_JSON_MAX);
  if (!capped.ok) return capped.response;
  const parsed = decodeJsonRecord(capped.bytes);
  if (parsed instanceof Response) return parsed;
  const token = parsed["completeToken"];
  if (typeof token !== "string" || token.length === 0) return fail("invalid_token", 400);
  const nowMs = yield* Clock.currentTimeMillis;
  const payload = yield* Effect.promise(() => fileCompleteCodec.verify(token, secret));
  if (!payload || payload.owner !== owner || payload.exp <= nowMs) return fail("invalid_token", 400);
  const preExtracted = parsePreExtracted(parsed);
  if (preExtracted instanceof Response) return preExtracted;
  const bucket = env.FILES;
  const head = bucket ? yield* Effect.promise(() => bucket.head(payload.r2Key).catch(() => null)) : null;
  if (!head) return fail("upload_missing", 400);
  if (head.size !== payload.size) return fail("size_mismatch", 400);
  const digestError = yield* Effect.promise(() => completedDigestError(bucket, payload, head));
  if (digestError) return digestError;
  const ownerHash = yield* Effect.promise(() => hashOwner(owner));
  const registered = yield* Effect.promise(() =>
    finalizeRegisteredFile({ env, owner, ownerHash, getStub, payload, nowMs, preExtracted }),
  );
  return Response.json(registered, { status: 201 });
});

export const handleFileFastUploadRequest = Effect.fn("Files.fastUploadRequest")(function* (
  request: Request, url: URL, env: Env, owner: string, getStub: GetStub,
) {
  if (request.method !== "POST") return null;
  switch (url.pathname) {
    case "/api/files/presign-put":
      return yield* handleFilePresignPut(request, env, owner, getStub);
    case "/api/files/presign-batch":
      return yield* handleFilePresignBatch(request, env, owner, getStub);
    case "/api/files/complete":
      return yield* handleFilePresignComplete(request, env, owner, getStub);
    case "/api/files/multipart/start":
      return yield* handleFileMultipartStart(request, env, owner, getStub);
    case "/api/files/multipart/complete":
      return yield* handleFileMultipartComplete(request, env, owner, getStub);
    case "/api/files/multipart/abort":
      return yield* handleFileMultipartAbort(request, env, owner);
    default:
      return null;
  }
});
