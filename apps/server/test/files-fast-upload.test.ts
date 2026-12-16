import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { presignR2Url, signAwsSigV4Query, type R2S3Credentials } from "../src/edge/r2-presign.js";
import { base64UrlToBytes, sha256Hex } from "../src/lib/crypto.js";
import {
  handleFileFastUploadRequest,
  handleFileMultipartAbort,
  handleFileMultipartComplete,
  handleFileMultipartStart,
  handleFilePresignBatch,
  handleFilePresignComplete,
  handleFilePresignPut,
} from "../src/http/files-fast-upload.js";
import { hashOwner } from "../src/storage/ArchiveD1.js";
import type { FileMeta } from "../src/types.js";
import type { WorkerEnv } from "../src/worker-env.js";

const NOW = new Date("2026-01-02T03:04:05.000Z");
const S3_CREDENTIALS = JSON.stringify({
  endpoint: "https://acct.r2.cloudflarestorage.com",
  bucketName: "test-bucket",
  region: "auto",
  accessKeyId: "test-access-key",
  secretAccessKey: "test-secret-key",
});
const CREDENTIALS: R2S3Credentials = {
  endpoint: "https://acct.r2.cloudflarestorage.com",
  bucketName: "test-bucket",
  region: "auto",
  accessKeyId: "test-access-key",
  secretAccessKey: "test-secret-key",
};
const MASTER_KEY = "test-master-key-32-bytes-minimum-1234";
const OWNER = "fast-upload-owner@test";
const SHA = "a".repeat(64);

function checksumFor(hex: string): ArrayBuffer {
  const bytes = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes.buffer;
}

async function shaKey(ownerHash: string, sha256: string, name: string, mime: string): Promise<string> {
  const mimeSegment = (await sha256Hex(mime)).slice(0, 16);
  return `files/${ownerHash}/sha256/${sha256}/${mimeSegment}/${name}`;
}

function tokenPayload(token: string): Record<string, unknown> {
  const body = token.slice(token.indexOf("_") + 1);
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(body.slice(0, body.indexOf("."))))) as Record<
    string,
    unknown
  >;
}

function makeEnv(overrides: Record<string, unknown> = {}): WorkerEnv {
  return { VAULT_MASTER_KEY: MASTER_KEY, FILES_S3: S3_CREDENTIALS, ...overrides } as unknown as WorkerEnv;
}

function postJson(path: string, body: unknown): Request {
  return new Request(`https://tock.local${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

interface RegisterCall {
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly r2Key: string;
  readonly sessionId?: string | null;
  readonly preExtractedText?: string;
}

function makeStub(owner: string, calls: RegisterCall[] = []): DurableObjectStub<TockDO> {
  const stub = {
    id: { name: owner },
    registerR2File: async (input: RegisterCall) => {
      calls.push(input);
      return {
        id: input.id,
        name: input.name,
        mime: input.mime,
        size: input.size,
        storageKind: "r2",
        r2Key: input.r2Key,
        sessionId: input.sessionId ?? null,
        createdAt: 123,
      } satisfies FileMeta;
    },
  } as unknown as DurableObjectStub<TockDO>;
  return stub;
}

function multipartBucket(options: {
  readonly uploadId?: string;
  readonly headSize?: (key: string) => number | null;
  readonly headObject?: (key: string) => unknown | null;
  readonly storedObject?: (key: string, size: number) => Record<string, unknown>;
  readonly getBytes?: (key: string) => Uint8Array | string | null;
  readonly completedSize?: number;
} = {}) {
  const uploadId = options.uploadId ?? "upload-123";
  const state = {
    createCalls: [] as { key: string; contentType?: string }[],
    completeCalls: [] as { key: string; uploadId: string; parts: readonly { partNumber: number; etag: string }[] }[],
    abortCalls: [] as { key: string; uploadId: string }[],
    deleteCalls: [] as string[],
    storedSizes: new Map<string, number>(),
  };
  const bucket = {
    head: async (key: string) => {
      if (options.headObject) return options.headObject(key);
      if (options.headSize) {
        const size = options.headSize(key);
        return size === null ? null : { size };
      }
      const size = state.storedSizes.get(key);
      if (size === undefined) return null;
      return options.storedObject ? options.storedObject(key, size) : { size };
    },
    get: async (key: string) => {
      const raw = options.getBytes?.(key) ?? null;
      if (raw === null) return null;
      const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : raw;
      return {
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      } as unknown as R2ObjectBody;
    },
    delete: async (key: string) => {
      state.deleteCalls.push(key);
      state.storedSizes.delete(key);
    },
    createMultipartUpload: async (key: string, opts?: { httpMetadata?: { contentType?: string } }) => {
      state.createCalls.push({ key, contentType: opts?.httpMetadata?.contentType });
      return { uploadId, key } as unknown as R2MultipartUpload;
    },
    resumeMultipartUpload: (key: string, resumedUploadId: string) =>
      ({
        key,
        uploadId: resumedUploadId,
        complete: async (parts: readonly { partNumber: number; etag: string }[]) => {
          state.completeCalls.push({ key, uploadId: resumedUploadId, parts });
          state.storedSizes.set(key, options.completedSize ?? 0);
          return { key } as unknown as R2Object;
        },
        abort: async () => {
          state.abortCalls.push({ key, uploadId: resumedUploadId });
        },
      }) as unknown as R2MultipartUpload,
  } as unknown as R2Bucket;
  return { bucket, state, uploadId };
}

describe("presignR2Url queryParams", () => {
  it("signs multipart partNumber/uploadId in strict canonical query order", async () => {
    const key = "files/owner/sha256/abc/big.bin";
    const uploadId = "upload-id/with+special=&chars";
    const result = await presignR2Url({
      credentials: CREDENTIALS,
      method: "PUT",
      key,
      contentType: "application/octet-stream",
      contentLength: 5 * 1024 * 1024,
      expiresSeconds: 120,
      queryParams: { partNumber: "2", uploadId },
      now: NOW,
    });
    const url = new URL(result.url);
    expect(url.pathname).toBe(`/test-bucket/${key}`);
    expect(url.searchParams.get("partNumber")).toBe("2");
    expect(url.searchParams.get("uploadId")).toBe(uploadId);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("120");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");

    const raw = result.url.slice(result.url.indexOf("?") + 1);
    const keysBeforeSignature = raw.split("&X-Amz-Signature=")[0]!.split("&").map((pair) => pair.split("=")[0]!);
    expect(keysBeforeSignature).toEqual([...keysBeforeSignature].sort());

    const expected = await signAwsSigV4Query({
      method: "PUT",
      host: "acct.r2.cloudflarestorage.com",
      canonicalPath: `/test-bucket/${key}`,
      query: { partNumber: "2", uploadId },
      headers: { "content-type": "application/octet-stream", "content-length": String(5 * 1024 * 1024) },
      accessKeyId: CREDENTIALS.accessKeyId,
      secretAccessKey: CREDENTIALS.secretAccessKey,
      region: CREDENTIALS.region,
      service: "s3",
      now: NOW,
      expiresSeconds: 120,
    });
    expect(expected.canonicalQuery).toContain("partNumber=2");
    expect(expected.canonicalQuery).toContain("uploadId=upload-id%2Fwith%2Bspecial%3D%26chars");
    expect(url.searchParams.get("X-Amz-Signature")).toBe(expected.signature);
  });

  it("keeps the existing URL identical when queryParams is omitted or empty", async () => {
    const base = {
      credentials: CREDENTIALS,
      method: "PUT" as const,
      key: "files/plain.txt",
      contentType: "text/plain",
      contentLength: 10,
      now: NOW,
    };
    const omitted = await presignR2Url(base);
    const empty = await presignR2Url({ ...base, queryParams: {} });
    expect(empty.url).toBe(omitted.url);
    expect(new URL(omitted.url).searchParams.get("partNumber")).toBeNull();
  });
});

describe("handleFilePresignPut SHA-256 dedup", () => {
  it("uses a content-addressed key on a miss and signs the PUT", async () => {
    const headKeys: string[] = [];
    const env = makeEnv({
      FILES: {
        head: async (key: string) => {
          headKeys.push(key);
          return null;
        },
      } as unknown as R2Bucket,
    });
    const res = await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", {
          name: "photo.png",
          mime: "image/png",
          size: 1234,
          sessionId: "s1",
          sha256: SHA.toUpperCase(),
        }),
        env,
        OWNER,
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      fileId: string;
      putUrl: string;
      alreadyExists?: boolean;
      completeToken: string;
    };
    expect(body.ok).toBe(true);
    expect(body.alreadyExists).toBeUndefined();
    const ownerHash = await hashOwner(OWNER);
    const key = await shaKey(ownerHash, SHA, "photo.png", "image/png");
    expect(headKeys).toEqual([key]);
    expect(new URL(body.putUrl).pathname).toBe(`/test-bucket/${key}`);
    expect(tokenPayload(body.completeToken)).toMatchObject({ sha256: SHA, mime: "image/png" });
  });

  it("returns alreadyExists and registers metadata in one RTT on a dedup hit", async () => {
    const ownerHash = await hashOwner(OWNER);
    const key = await shaKey(ownerHash, SHA, "photo.png", "image/png");
    const registerCalls: RegisterCall[] = [];
    const env = makeEnv({
      FILES: {
        head: async (requestedKey: string) =>
          requestedKey === key
            ? {
                size: 1234,
                httpMetadata: { contentType: "image/png" },
                checksums: { sha256: checksumFor(SHA) },
              }
            : null,
      } as unknown as R2Bucket,
    });
    const res = await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", {
          name: "photo.png",
          mime: "image/png",
          size: 1234,
          sessionId: "s1",
          sha256: SHA,
        }),
        env,
        OWNER,
        () => makeStub(OWNER, registerCalls),
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      alreadyExists: boolean;
      fileId: string;
      file: FileMeta;
      completeToken: string;
    };
    expect(body.ok).toBe(true);
    expect(body.alreadyExists).toBe(true);
    expect(body.completeToken).toMatch(/^fcp1_/);
    expect(body.file.id).toBe(body.fileId);
    expect(body.file.r2Key).toBe(key);
    expect(registerCalls).toEqual([
      {
        id: body.fileId,
        name: "photo.png",
        mime: "image/png",
        size: 1234,
        r2Key: key,
        sessionId: "s1",
      },
    ]);
  });

  it("falls back to a completeToken when no getStub is available on a dedup hit", async () => {
    const ownerHash = await hashOwner(OWNER);
    const key = await shaKey(ownerHash, SHA, "photo.png", "image/png");
    const env = makeEnv({
      FILES: {
        head: async () => ({
          size: 1234,
          httpMetadata: { contentType: "image/png" },
          checksums: { sha256: checksumFor(SHA) },
        }),
      } as unknown as R2Bucket,
    });
    const res = await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", {
          name: "photo.png",
          mime: "image/png",
          size: 1234,
          sha256: SHA,
        }),
        env,
        OWNER,
      ),
    );
    const body = (await res.json()) as {
      alreadyExists: boolean;
      completeToken: string;
      putUrl: string;
    };
    expect(body.alreadyExists).toBe(true);
    expect(body.completeToken).toMatch(/^fcp1_/);
    expect(new URL(body.putUrl).pathname).toBe(`/test-bucket/${key}`);
  });

  it("does not treat a size mismatch as a dedup hit and rejects malformed sha256", async () => {
    const env = makeEnv({
      FILES: {
        head: async () => ({ size: 999, httpMetadata: { contentType: "image/png" } }),
      } as unknown as R2Bucket,
    });
    const mismatch = await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", {
          name: "photo.png",
          mime: "image/png",
          size: 1234,
          sha256: SHA,
        }),
        env,
        OWNER,
      ),
    );
    const mismatchBody = (await mismatch.json()) as { alreadyExists?: boolean; putUrl: string };
    expect(mismatchBody.alreadyExists).toBeUndefined();
    expect(mismatchBody.putUrl).toContain("/sha256/");

    const invalid = await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", {
          name: "photo.png",
          mime: "image/png",
          size: 1234,
          sha256: "not-a-sha",
        }),
        makeEnv(),
        OWNER,
      ),
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ ok: false, error: "invalid_sha256" });
  });
});

describe("SHA-256 dedup integrity, MIME binding, and complete verification", () => {
  it("does not dedup when the stored MIME differs or the stored digest cannot be verified", async () => {
    const ownerHash = await hashOwner(OWNER);
    const htmlKey = await shaKey(ownerHash, SHA, "report.bin", "text/html");
    const env = makeEnv({
      FILES: {
        head: async () => ({
          size: 1234,
          httpMetadata: { contentType: "image/png" },
          checksums: { sha256: checksumFor(SHA) },
        }),
      } as unknown as R2Bucket,
    });
    const relabeled = await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", {
          name: "report.bin",
          mime: "text/html",
          size: 1234,
          sha256: SHA,
        }),
        env,
        OWNER,
      ),
    );
    const relabeledBody = (await relabeled.json()) as { alreadyExists?: boolean; putUrl: string };
    expect(relabeledBody.alreadyExists).toBeUndefined();
    expect(new URL(relabeledBody.putUrl).pathname).toBe(`/test-bucket/${htmlKey}`);

    const unverifiedEnv = makeEnv({
      FILES: {
        head: async () => ({
          size: 1234,
          httpMetadata: { contentType: "image/png" },
        }),
      } as unknown as R2Bucket,
    });
    const unverified = await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", {
          name: "photo.png",
          mime: "image/png",
          size: 1234,
          sha256: SHA,
        }),
        unverifiedEnv,
        OWNER,
      ),
    );
    expect(((await unverified.json()) as { alreadyExists?: boolean }).alreadyExists).toBeUndefined();
  });

  it("deletes a mismatched stored object on a dedup hit instead of returning alreadyExists", async () => {
    const ownerHash = await hashOwner(OWNER);
    const key = await shaKey(ownerHash, SHA, "photo.png", "image/png");
    const deleted: string[] = [];
    const env = makeEnv({
      FILES: {
        head: async () => ({
          size: 1234,
          httpMetadata: { contentType: "image/png" },
        }),
        get: async () => ({
          arrayBuffer: async () => new TextEncoder().encode("wrong bytes").buffer,
        }),
        delete: async (requested: string) => {
          deleted.push(requested);
        },
      } as unknown as R2Bucket,
    });
    const res = await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", {
          name: "photo.png",
          mime: "image/png",
          size: 1234,
          sha256: SHA,
        }),
        env,
        OWNER,
      ),
    );
    const body = (await res.json()) as { alreadyExists?: boolean; putUrl: string };
    expect(body.alreadyExists).toBeUndefined();
    expect(new URL(body.putUrl).pathname).toBe(`/test-bucket/${key}`);
    expect(deleted).toEqual([key]);
  });

  it("trusts customMetadata sha256Verified only when the recorded sha matches", async () => {
    const ownerHash = await hashOwner(OWNER);
    const key = await shaKey(ownerHash, SHA, "photo.png", "image/png");
    const env = makeEnv({
      FILES: {
        head: async () => ({
          size: 1234,
          httpMetadata: { contentType: "image/png" },
          customMetadata: { sha256Verified: "1", sha256: SHA },
        }),
      } as unknown as R2Bucket,
    });
    const res = await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", {
          name: "photo.png",
          mime: "image/png",
          size: 1234,
          sha256: SHA,
        }),
        env,
        OWNER,
        () => makeStub(OWNER),
      ),
    );
    const body = (await res.json()) as { alreadyExists?: boolean; file?: FileMeta; fileId: string };
    expect(body.alreadyExists).toBe(true);
    expect(body.file?.r2Key).toBe(key);
  });

  it("verifies the stored SHA-256 on /api/files/complete and deletes poisoned objects", async () => {
    const bytes = new TextEncoder().encode("hello world");
    const sha = await sha256Hex(bytes);
    const poisoned = new TextEncoder().encode("not hello!!");
    const deleted: string[] = [];
    const env = makeEnv({
      FILES: {
        head: async () => ({ size: bytes.byteLength }),
        get: async () => ({
          arrayBuffer: async () => (poisoned.buffer as ArrayBuffer).slice(0),
        }),
        delete: async (key: string) => {
          deleted.push(key);
        },
      } as unknown as R2Bucket,
    });
    const presign = (await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", {
          name: "notes.txt",
          mime: "text/plain",
          size: bytes.byteLength,
          sha256: sha,
        }),
        env,
        OWNER,
      ),
    ).then((r) => r.json())) as { completeToken: string; fileId: string };
    const registerCalls: RegisterCall[] = [];
    const mismatch = await Effect.runPromise(
      handleFilePresignComplete(
        postJson("/api/files/complete", { completeToken: presign.completeToken }),
        env,
        OWNER,
        () => makeStub(OWNER, registerCalls),
      ),
    );
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toEqual({ ok: false, error: "sha256_mismatch" });
    expect(deleted).toHaveLength(1);
    expect(registerCalls).toHaveLength(0);

    const matchEnv = makeEnv({
      FILES: {
        head: async () => ({ size: bytes.byteLength }),
        get: async () => ({
          arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        }),
        delete: async () => undefined,
      } as unknown as R2Bucket,
    });
    const presign2 = (await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", {
          name: "notes.txt",
          mime: "text/plain",
          size: bytes.byteLength,
          sha256: sha,
        }),
        matchEnv,
        OWNER,
      ),
    ).then((r) => r.json())) as { completeToken: string };
    const ok = await Effect.runPromise(
      handleFilePresignComplete(
        postJson("/api/files/complete", { completeToken: presign2.completeToken }),
        matchEnv,
        OWNER,
        () => makeStub(OWNER),
      ),
    );
    expect(ok.status).toBe(201);
  });
});

describe("handleFilePresignBatch", () => {
  it("presigns up to 20 files in one response and registers dedup hits", async () => {
    const ownerHash = await hashOwner(OWNER);
    const shaB = "b".repeat(64);
    const hitKey = await shaKey(ownerHash, SHA, "a.txt", "text/plain");
    const missKey = await shaKey(ownerHash, shaB, "b.txt", "text/plain");
    const headKeys: string[] = [];
    const registerCalls: RegisterCall[] = [];
    const env = makeEnv({
      FILES: {
        head: async (key: string) => {
          headKeys.push(key);
          return key === hitKey
            ? {
                size: 5,
                httpMetadata: { contentType: "text/plain" },
                checksums: { sha256: checksumFor(SHA) },
              }
            : null;
        },
      } as unknown as R2Bucket,
    });
    const res = await Effect.runPromise(
      handleFilePresignBatch(
        postJson("/api/files/presign-batch", {
          files: [
            { name: "a.txt", mime: "text/plain", size: 5, sha256: SHA },
            { name: "b.txt", mime: "text/plain", size: 7, sha256: shaB },
          ],
        }),
        env,
        OWNER,
        () => makeStub(OWNER, registerCalls),
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      files: Array<{
        name: string;
        ok: boolean;
        fileId: string;
        alreadyExists?: boolean;
        file?: FileMeta;
        putUrl?: string;
        completeToken: string;
      }>;
      items: Array<{
        name: string;
        ok: boolean;
        fileId: string;
        alreadyExists?: boolean;
        file?: FileMeta;
        putUrl?: string;
        completeToken: string;
      }>;
    };
    expect(body.ok).toBe(true);
    expect(body.files).toEqual(body.items);
    expect(body.items).toHaveLength(2);
    expect(body.items[0]?.name).toBe("a.txt");
    expect(body.items[0]?.alreadyExists).toBe(true);
    expect(body.items[0]?.file?.r2Key).toBe(hitKey);
    expect(body.items[1]?.name).toBe("b.txt");
    expect(body.items[1]?.alreadyExists).toBeUndefined();
    expect(new URL(body.items[1]!.putUrl!).pathname).toBe(`/test-bucket/${missKey}`);
    expect(headKeys.sort()).toEqual([hitKey, missKey].sort());
    expect(registerCalls).toHaveLength(1);
    expect(body.items.every((item) => item.completeToken.startsWith("fcp1_"))).toBe(true);
  });

  it("applies the top-level sessionId to entries without one while allowing per-file overrides", async () => {
    const env = makeEnv({
      FILES: { head: async () => null } as unknown as R2Bucket,
    });
    const res = await Effect.runPromise(
      handleFilePresignBatch(
        postJson("/api/files/presign-batch", {
          sessionId: "batch-session",
          files: [
            { name: "a.txt", mime: "text/plain", size: 5 },
            { name: "b.txt", mime: "text/plain", size: 7, sessionId: "own-session" },
          ],
        }),
        env,
        OWNER,
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      files: Array<{ name: string; completeToken: string }>;
      items: Array<{ name: string; completeToken: string }>;
    };
    expect(body.files).toHaveLength(2);
    expect(body.items).toEqual(body.files);
    expect(tokenPayload(body.items[0]!.completeToken)).toMatchObject({ sessionId: "batch-session" });
    expect(tokenPayload(body.items[1]!.completeToken)).toMatchObject({ sessionId: "own-session" });
  });

  it("rejects more than 20 files and empty batches", async () => {
    const tooMany = await Effect.runPromise(
      handleFilePresignBatch(
        postJson("/api/files/presign-batch", {
          files: Array.from({ length: 21 }, (_, index) => ({
            name: `f${index}.txt`,
            mime: "text/plain",
            size: 1,
          })),
        }),
        makeEnv(),
        OWNER,
      ),
    );
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toEqual({ ok: false, error: "too_many_files", max: 20 });

    const empty = await Effect.runPromise(
      handleFilePresignBatch(postJson("/api/files/presign-batch", { files: [] }), makeEnv(), OWNER),
    );
    expect(empty.status).toBe(400);
    expect(await empty.json()).toEqual({ ok: false, error: "invalid_body" });
  });
});

describe("multipart upload lifecycle", () => {
  const MB = 1024 * 1024;
  const SIZE = 11 * MB + 7;

  it("starts a multipart upload with parallel 5 MiB part URLs", async () => {
    const { bucket, state, uploadId } = multipartBucket();
    const env = makeEnv({ FILES: bucket });
    const res = await Effect.runPromise(
      handleFileMultipartStart(
        postJson("/api/files/multipart/start", {
          name: "big.bin",
          mime: "application/octet-stream",
          size: SIZE,
          sessionId: "s1",
        }),
        env,
        OWNER,
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      fileId: string;
      uploadId: string;
      partSize: number;
      multipartToken: string;
      parts: Array<{ partNumber: number; putUrl: string; requiredHeaders: Record<string, string> }>;
    };
    expect(body.ok).toBe(true);
    expect(body.uploadId).toBe(uploadId);
    expect(body.partSize).toBe(5 * MB);
    expect(body.multipartToken).toMatch(/^fmp1_/);
    expect(body.parts.map((part) => part.partNumber)).toEqual([1, 2, 3]);
    expect(body.parts.map((part) => part.requiredHeaders["content-length"])).toEqual([
      String(5 * MB),
      String(5 * MB),
      String(SIZE - 10 * MB),
    ]);
    for (const part of body.parts) {
      const url = new URL(part.putUrl);
      expect(url.origin).toBe("https://acct.r2.cloudflarestorage.com");
      expect(url.searchParams.get("partNumber")).toBe(String(part.partNumber));
      expect(url.searchParams.get("uploadId")).toBe(uploadId);
      expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
      expect(part.requiredHeaders["content-type"]).toBe("application/octet-stream");
    }
    expect(state.createCalls).toHaveLength(1);
    expect(state.createCalls[0]?.contentType).toBe("application/octet-stream");
    const ownerHash = await hashOwner(OWNER);
    expect(state.createCalls[0]?.key).toBe(`files/${ownerHash}/${body.fileId}/big.bin`);
  });

  it("completes the multipart upload, verifies size, and passes preExtracted through", async () => {
    const { bucket, state } = multipartBucket({ completedSize: SIZE });
    const env = makeEnv({ FILES: bucket });
    const started = (await Effect.runPromise(
      handleFileMultipartStart(
        postJson("/api/files/multipart/start", {
          name: "big.bin",
          mime: "application/octet-stream",
          size: SIZE,
        }),
        env,
        OWNER,
      ),
    ).then((r) => r.json())) as { fileId: string; multipartToken: string };

    const registerCalls: RegisterCall[] = [];
    const parts = [
      { partNumber: 1, etag: '"etag-1"' },
      { partNumber: 2, etag: '"etag-2"' },
      { partNumber: 3, etag: '"etag-3"' },
    ];
    const res = await Effect.runPromise(
      handleFileMultipartComplete(
        postJson("/api/files/multipart/complete", {
          multipartToken: started.multipartToken,
          parts,
          preExtracted: "browser extracted text",
        }),
        env,
        OWNER,
        () => makeStub(OWNER, registerCalls),
      ),
    );
    expect(res.status).toBe(201);
    const meta = (await res.json()) as FileMeta;
    expect(meta.id).toBe(started.fileId);
    expect(meta.size).toBe(SIZE);
    expect(state.completeCalls).toHaveLength(1);
    expect(state.completeCalls[0]?.parts).toEqual(parts);
    expect(registerCalls).toHaveLength(1);
    expect(registerCalls[0]?.preExtractedText).toBe("browser extracted text");
    expect(registerCalls[0]?.r2Key).toBe(state.completeCalls[0]?.key);
  });

  it("rejects tampered multipart tokens on complete and abort", async () => {
    const { bucket, state } = multipartBucket();
    const env = makeEnv({ FILES: bucket });
    const started = (await Effect.runPromise(
      handleFileMultipartStart(
        postJson("/api/files/multipart/start", {
          name: "big.bin",
          mime: "application/octet-stream",
          size: SIZE,
        }),
        env,
        OWNER,
      ),
    ).then((r) => r.json())) as { multipartToken: string };
    const last = started.multipartToken.at(-1)!;
    const tampered = `${started.multipartToken.slice(0, -1)}${last === "A" ? "B" : "A"}`;

    const complete = await Effect.runPromise(
      handleFileMultipartComplete(
        postJson("/api/files/multipart/complete", {
          multipartToken: tampered,
          parts: [{ partNumber: 1, etag: '"e"' }],
        }),
        env,
        OWNER,
        () => makeStub(OWNER),
      ),
    );
    expect(complete.status).toBe(400);
    expect(await complete.json()).toEqual({ ok: false, error: "invalid_token" });

    const wrongOwner = await Effect.runPromise(
      handleFileMultipartComplete(
        postJson("/api/files/multipart/complete", {
          multipartToken: started.multipartToken,
          parts: [{ partNumber: 1, etag: '"e"' }],
        }),
        env,
        "someone-else@test",
        () => makeStub(OWNER),
      ),
    );
    expect(wrongOwner.status).toBe(400);

    const abortTampered = await Effect.runPromise(
      handleFileMultipartAbort(postJson("/api/files/multipart/abort", { multipartToken: tampered }), env, OWNER),
    );
    expect(abortTampered.status).toBe(400);
    expect(state.completeCalls).toHaveLength(0);
    expect(state.abortCalls).toHaveLength(0);
  });

  it("aborts an in-flight multipart upload with a valid token", async () => {
    const { bucket, state, uploadId } = multipartBucket();
    const env = makeEnv({ FILES: bucket });
    const started = (await Effect.runPromise(
      handleFileMultipartStart(
        postJson("/api/files/multipart/start", {
          name: "big.bin",
          mime: "application/octet-stream",
          size: SIZE,
        }),
        env,
        OWNER,
      ),
    ).then((r) => r.json())) as { multipartToken: string };
    const res = await Effect.runPromise(
      handleFileMultipartAbort(
        postJson("/api/files/multipart/abort", { multipartToken: started.multipartToken }),
        env,
        OWNER,
      ),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(state.abortCalls).toHaveLength(1);
    expect(state.abortCalls[0]?.uploadId).toBe(uploadId);
  });

  it("returns 501 multipart_unavailable when FILES_S3 is missing", async () => {
    const { bucket, state } = multipartBucket();
    const env = makeEnv({ FILES: bucket, FILES_S3: undefined });
    const res = await Effect.runPromise(
      handleFileMultipartStart(
        postJson("/api/files/multipart/start", {
          name: "big.bin",
          mime: "application/octet-stream",
          size: SIZE,
        }),
        env,
        OWNER,
      ),
    );
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ ok: false, error: "multipart_unavailable" });
    expect(state.createCalls).toHaveLength(0);
  });

  it("short-circuits multipart start on an R2 dedup hit without creating an upload", async () => {
    const ownerHash = await hashOwner(OWNER);
    const key = await shaKey(ownerHash, SHA, "big.bin", "application/octet-stream");
    const { bucket, state } = multipartBucket({
      headObject: (requested) =>
        requested === key
          ? {
              size: SIZE,
              httpMetadata: { contentType: "application/octet-stream" },
              checksums: { sha256: checksumFor(SHA) },
            }
          : null,
    });
    const env = makeEnv({ FILES: bucket });
    const registerCalls: RegisterCall[] = [];
    const res = await Effect.runPromise(
      handleFileMultipartStart(
        postJson("/api/files/multipart/start", {
          name: "big.bin",
          mime: "application/octet-stream",
          size: SIZE,
          sha256: SHA,
        }),
        env,
        OWNER,
        () => makeStub(OWNER, registerCalls),
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { alreadyExists: boolean; file: FileMeta; completeToken: string };
    expect(body.alreadyExists).toBe(true);
    expect(body.file.r2Key).toBe(key);
    expect(body.completeToken).toMatch(/^fcp1_/);
    expect(tokenPayload(body.completeToken)).toMatchObject({ sha256: SHA });
    expect(state.createCalls).toHaveLength(0);
  });

  it("signs sha256 into multipart tokens, verifies completed bytes, and deletes poisoned objects", async () => {
    const poisoned = new TextEncoder().encode("definitely not sha a");
    let stateKey = "";
    const { bucket, state } = multipartBucket({
      completedSize: SIZE,
      getBytes: (key) => (stateKey === key ? poisoned : null),
    });
    const env = makeEnv({ FILES: bucket });
    const startedRes = await Effect.runPromise(
      handleFileMultipartStart(
        postJson("/api/files/multipart/start", {
          name: "big.bin",
          mime: "application/octet-stream",
          size: SIZE,
          sha256: SHA,
        }),
        env,
        OWNER,
      ),
    );
    const started = (await startedRes.json()) as { fileId: string; multipartToken: string };
    expect(tokenPayload(started.multipartToken)).toMatchObject({ sha256: SHA });
    const ownerHash = await hashOwner(OWNER);
    stateKey = await shaKey(ownerHash, SHA, "big.bin", "application/octet-stream");
    expect(state.createCalls[0]?.key).toBe(stateKey);
    const registerCalls: RegisterCall[] = [];
    const res = await Effect.runPromise(
      handleFileMultipartComplete(
        postJson("/api/files/multipart/complete", {
          multipartToken: started.multipartToken,
          parts: [{ partNumber: 1, etag: '"e1"' }],
        }),
        env,
        OWNER,
        () => makeStub(OWNER, registerCalls),
      ),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "sha256_mismatch" });
    expect(state.deleteCalls).toEqual([stateKey]);
    expect(registerCalls).toHaveLength(0);
  });

  it("accepts a verified multipart completion when the stored digest matches", async () => {
    const bytes = new TextEncoder().encode("verified bytes");
    const sha = await sha256Hex(bytes);
    const { bucket, state } = multipartBucket({
      completedSize: bytes.byteLength,
      storedObject: (_key, size) => ({ size, checksums: { sha256: checksumFor(sha) } }),
    });
    const env = makeEnv({ FILES: bucket });
    const started = (await Effect.runPromise(
      handleFileMultipartStart(
        postJson("/api/files/multipart/start", {
          name: "big.bin",
          mime: "application/octet-stream",
          size: bytes.byteLength,
          sha256: sha,
        }),
        env,
        OWNER,
      ),
    ).then((r) => r.json())) as { multipartToken: string };
    const res = await Effect.runPromise(
      handleFileMultipartComplete(
        postJson("/api/files/multipart/complete", {
          multipartToken: started.multipartToken,
          parts: [{ partNumber: 1, etag: '"e1"' }],
        }),
        env,
        OWNER,
        () => makeStub(OWNER),
      ),
    );
    expect(res.status).toBe(201);
    expect(state.deleteCalls).toHaveLength(0);
  });

  it("clamps partSize between 5 MiB and 50 MiB", async () => {
    for (const [raw, expected] of [
      [1, 5 * MB],
      [100 * MB, 50 * MB],
    ] as const) {
      const { bucket } = multipartBucket();
      const res = await Effect.runPromise(
        handleFileMultipartStart(
          postJson("/api/files/multipart/start", {
            name: "big.bin",
            mime: "application/octet-stream",
            size: SIZE,
            partSize: raw,
          }),
          makeEnv({ FILES: bucket }),
          OWNER,
        ),
      );
      const body = (await res.json()) as { partSize: number };
      expect(body.partSize).toBe(expected);
    }
  });
});

describe("preExtracted passthrough on /api/files/complete", () => {
  it("passes validated preExtracted text to registerR2File", async () => {
    const env = makeEnv({
      FILES: { head: async () => ({ size: 12 }) } as unknown as R2Bucket,
    });
    const presign = (await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", { name: "notes.txt", mime: "text/plain", size: 12 }),
        env,
        OWNER,
      ),
    ).then((r) => r.json())) as { completeToken: string };
    const registerCalls: RegisterCall[] = [];
    const res = await Effect.runPromise(
      handleFilePresignComplete(
        postJson("/api/files/complete", {
          completeToken: presign.completeToken,
          preExtracted: "hello from browser",
        }),
        env,
        OWNER,
        () => makeStub(OWNER, registerCalls),
      ),
    );
    expect(res.status).toBe(201);
    expect(registerCalls).toHaveLength(1);
    expect(registerCalls[0]?.preExtractedText).toBe("hello from browser");
  });

  it("accepts the legacy preExtractedText alias on complete and rejects non-string values", async () => {
    const env = makeEnv({
      FILES: { head: async () => ({ size: 12 }) } as unknown as R2Bucket,
    });
    const presign = (await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", { name: "notes.txt", mime: "text/plain", size: 12 }),
        env,
        OWNER,
      ),
    ).then((r) => r.json())) as { completeToken: string };
    const registerCalls: RegisterCall[] = [];
    const res = await Effect.runPromise(
      handleFilePresignComplete(
        postJson("/api/files/complete", {
          completeToken: presign.completeToken,
          preExtractedText: "legacy browser extracted text",
        }),
        env,
        OWNER,
        () => makeStub(OWNER, registerCalls),
      ),
    );
    expect(res.status).toBe(201);
    expect(registerCalls[0]?.preExtractedText).toBe("legacy browser extracted text");

    const invalid = await Effect.runPromise(
      handleFilePresignComplete(
        postJson("/api/files/complete", {
          completeToken: presign.completeToken,
          preExtractedText: 42,
        }),
        env,
        OWNER,
        () => makeStub(OWNER),
      ),
    );
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ ok: false, error: "invalid_body" });
  });

  it("accepts preExtractedText on /api/files/multipart/complete", async () => {
    const { bucket } = multipartBucket({ completedSize: 12 });
    const env = makeEnv({ FILES: bucket });
    const started = (await Effect.runPromise(
      handleFileMultipartStart(
        postJson("/api/files/multipart/start", {
          name: "big.bin",
          mime: "application/octet-stream",
          size: 12,
        }),
        env,
        OWNER,
      ),
    ).then((r) => r.json())) as { multipartToken: string };
    const registerCalls: RegisterCall[] = [];
    const res = await Effect.runPromise(
      handleFileMultipartComplete(
        postJson("/api/files/multipart/complete", {
          multipartToken: started.multipartToken,
          parts: [{ partNumber: 1, etag: '"e"' }],
          preExtractedText: "legacy multipart text",
        }),
        env,
        OWNER,
        () => makeStub(OWNER, registerCalls),
      ),
    );
    expect(res.status).toBe(201);
    expect(registerCalls[0]?.preExtractedText).toBe("legacy multipart text");
  });

  it("rejects oversized preExtracted text before registering metadata", async () => {
    const env = makeEnv({
      FILES: { head: async () => ({ size: 12 }) } as unknown as R2Bucket,
    });
    const presign = (await Effect.runPromise(
      handleFilePresignPut(
        postJson("/api/files/presign-put", { name: "notes.txt", mime: "text/plain", size: 12 }),
        env,
        OWNER,
      ),
    ).then((r) => r.json())) as { completeToken: string };
    const registerCalls: RegisterCall[] = [];
    const res = await Effect.runPromise(
      handleFilePresignComplete(
        postJson("/api/files/complete", {
          completeToken: presign.completeToken,
          preExtracted: "x".repeat(256 * 1024 + 1),
        }),
        env,
        OWNER,
        () => makeStub(OWNER, registerCalls),
      ),
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      ok: false,
      error: "pre_extracted_too_large",
      limit: 256 * 1024,
    });
    expect(registerCalls).toHaveLength(0);
  });
});

describe("handleFileFastUploadRequest routing", () => {
  it("dispatches POST /api/files/presign-batch and ignores unknown paths", async () => {
    const url = new URL("https://tock.local/api/files/presign-batch");
    const dispatched = await Effect.runPromise(
      handleFileFastUploadRequest(
        postJson("/api/files/presign-batch", {
          files: [{ name: "a.txt", mime: "text/plain", size: 1 }],
        }),
        url,
        makeEnv(),
        OWNER,
        () => makeStub(OWNER),
      ),
    );
    expect(dispatched?.status).toBe(200);
    const unknown = await Effect.runPromise(
      handleFileFastUploadRequest(
        postJson("/api/files/nope", {}),
        new URL("https://tock.local/api/files/nope"),
        makeEnv(),
        OWNER,
        () => makeStub(OWNER),
      ),
    );
    expect(unknown).toBeNull();
  });
});
