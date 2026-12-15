import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { presignR2Url, signAwsSigV4Query, type R2S3Credentials } from "../src/edge/r2-presign.js";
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
  readonly completedSize?: number;
} = {}) {
  const uploadId = options.uploadId ?? "upload-123";
  const state = {
    createCalls: [] as { key: string; contentType?: string }[],
    completeCalls: [] as { key: string; uploadId: string; parts: readonly { partNumber: number; etag: string }[] }[],
    abortCalls: [] as { key: string; uploadId: string }[],
    storedSizes: new Map<string, number>(),
  };
  const bucket = {
    head: async (key: string) => {
      if (options.headSize) {
        const size = options.headSize(key);
        return size === null ? null : { size };
      }
      const size = state.storedSizes.get(key);
      return size === undefined ? null : { size };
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
    const key = `files/${ownerHash}/sha256/${SHA}/photo.png`;
    expect(headKeys).toEqual([key]);
    expect(new URL(body.putUrl).pathname).toBe(`/test-bucket/${key}`);
  });

  it("returns alreadyExists and registers metadata in one RTT on a dedup hit", async () => {
    const ownerHash = await hashOwner(OWNER);
    const key = `files/${ownerHash}/sha256/${SHA}/photo.png`;
    const registerCalls: RegisterCall[] = [];
    const env = makeEnv({
      FILES: {
        head: async (requestedKey: string) => (requestedKey === key ? { size: 1234 } : null),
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
    const key = `files/${ownerHash}/sha256/${SHA}/photo.png`;
    const env = makeEnv({
      FILES: { head: async () => ({ size: 1234 }) } as unknown as R2Bucket,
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
      FILES: { head: async () => ({ size: 999 }) } as unknown as R2Bucket,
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

describe("handleFilePresignBatch", () => {
  it("presigns up to 20 files in one response and registers dedup hits", async () => {
    const ownerHash = await hashOwner(OWNER);
    const shaB = "b".repeat(64);
    const hitKey = `files/${ownerHash}/sha256/${SHA}/a.txt`;
    const headKeys: string[] = [];
    const registerCalls: RegisterCall[] = [];
    const env = makeEnv({
      FILES: {
        head: async (key: string) => {
          headKeys.push(key);
          return key === hitKey ? { size: 5 } : null;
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
    expect(body.items).toHaveLength(2);
    expect(body.items[0]?.name).toBe("a.txt");
    expect(body.items[0]?.alreadyExists).toBe(true);
    expect(body.items[0]?.file?.r2Key).toBe(hitKey);
    expect(body.items[1]?.name).toBe("b.txt");
    expect(body.items[1]?.alreadyExists).toBeUndefined();
    expect(new URL(body.items[1]!.putUrl!).pathname).toBe(
      `/test-bucket/files/${ownerHash}/sha256/${shaB}/b.txt`,
    );
    expect(headKeys.sort()).toEqual(
      [hitKey, `files/${ownerHash}/sha256/${shaB}/b.txt`].sort(),
    );
    expect(registerCalls).toHaveLength(1);
    expect(body.items.every((item) => item.completeToken.startsWith("fcp1_"))).toBe(true);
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
    const key = `files/${ownerHash}/sha256/${SHA}/big.bin`;
    const { bucket, state } = multipartBucket({ headSize: (requested) => (requested === key ? SIZE : null) });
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
    expect(state.createCalls).toHaveLength(0);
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
