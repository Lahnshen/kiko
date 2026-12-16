import { maxUploadBytes } from "@kiko/protocol";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";
import type { TockDO } from "../src/do/index.js";
import {
  handleFileDownload,
  handleFileExtract,
  handleFilePresignComplete,
  handleFilePresignPut,
  handleFileUpload,
} from "../src/http/files.js";
import { hashOwner } from "../src/storage/ArchiveD1.js";
import type { FileMeta } from "../src/types.js";
import type { WorkerEnv } from "../src/worker-env.js";

const S3_CREDENTIALS = JSON.stringify({
  endpoint: "https://acct.r2.cloudflarestorage.com",
  bucketName: "test-bucket",
  region: "auto",
  accessKeyId: "test-access-key",
  secretAccessKey: "test-secret-key",
});

const MASTER_KEY = "test-master-key-32-bytes-minimum-1234";
const OWNER = "files-presign-owner@test";

interface PresignPutResponse {
  readonly ok: boolean;
  readonly fileId?: string;
  readonly putUrl?: string;
  readonly requiredHeaders?: Record<string, string>;
  readonly expiresAt?: number;
  readonly completeToken?: string;
  readonly error?: string;
  readonly limit?: number;
}

function makeEnv(overrides: Record<string, unknown> = {}): WorkerEnv {
  return {
    VAULT_MASTER_KEY: MASTER_KEY,
    FILES_S3: S3_CREDENTIALS,
    ...overrides,
  } as unknown as WorkerEnv;
}

function presignPutRequest(body: unknown): Request {
  return new Request("https://tock.local/api/files/presign-put", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function completeRequest(body: unknown): Request {
  return new Request("https://tock.local/api/files/complete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function runPut(env: WorkerEnv, owner: string, body: unknown): Promise<Response> {
  return Effect.runPromise(handleFilePresignPut(presignPutRequest(body), env, owner));
}

function runComplete(
  env: WorkerEnv,
  owner: string,
  body: unknown,
  getStub: (owner: string) => DurableObjectStub<TockDO>,
): Promise<Response> {
  return Effect.runPromise(handleFilePresignComplete(completeRequest(body), env, owner, getStub));
}

interface RecordedStatement {
  readonly query: string;
  readonly values: readonly unknown[];
}

function makeArchiveDb(): { readonly db: D1Database; readonly statements: RecordedStatement[] } {
  const statements: RecordedStatement[] = [];
  const db = {
    prepare(query: string) {
      return {
        bind(...values: unknown[]) {
          return { query, values };
        },
      };
    },
    batch: async (batch: readonly RecordedStatement[]) => {
      statements.push(...batch);
      return batch.map(() => ({ success: true, results: [], meta: { changes: 1 } }));
    },
  } as unknown as D1Database;
  return { db, statements };
}

function makeKv(): {
  readonly kv: KVNamespace;
  readonly store: Map<string, string>;
  readonly puts: { readonly key: string; readonly value: string }[];
} {
  const store = new Map<string, string>();
  const puts: { readonly key: string; readonly value: string }[] = [];
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => {
      puts.push({ key, value });
      store.set(key, value);
    },
  } as unknown as KVNamespace;
  return { kv, store, puts };
}

function makeStub(owner: string, metaFor: (input: {
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly r2Key: string;
  readonly sessionId?: string | null;
}) => FileMeta): {
  readonly stub: DurableObjectStub<TockDO>;
  readonly registerCalls: {
    readonly id: string;
    readonly name: string;
    readonly mime: string;
    readonly size: number;
    readonly r2Key: string;
    readonly sessionId?: string | null;
  }[];
} {
  const registerCalls: {
    readonly id: string;
    readonly name: string;
    readonly mime: string;
    readonly size: number;
    readonly r2Key: string;
    readonly sessionId?: string | null;
  }[] = [];
  const stub = {
    id: { name: owner },
    registerR2File: async (input: {
      readonly id: string;
      readonly name: string;
      readonly mime: string;
      readonly size: number;
      readonly r2Key: string;
      readonly sessionId?: string | null;
    }) => {
      registerCalls.push(input);
      return metaFor(input);
    },
    getFileMetaOrInline: async () => {
      throw new Error("unexpected DO wake");
    },
  } as unknown as DurableObjectStub<TockDO>;
  return { stub, registerCalls };
}

describe("handleFilePresignPut", () => {
  it("returns 501 presign_unavailable when FILES_S3 is not configured", async () => {
    const res = await runPut(makeEnv({ FILES_S3: undefined }), OWNER, {
      name: "notes.txt",
      mime: "text/plain",
      size: 10,
    });
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ ok: false, error: "presign_unavailable" });
  });

  it("rejects a declared size above the R2 upload limit", async () => {
    const limit = maxUploadBytes(true);
    const res = await runPut(makeEnv(), OWNER, {
      name: "big.bin",
      mime: "application/octet-stream",
      size: limit + 1,
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, error: "file_too_large", limit });
  });

  it("mints a deterministic 120s PUT URL and complete token without needing a DO", async () => {
    const body = {
      name: "Quarterly report.html",
      mime: "text/html",
      size: 1234,
      sessionId: "chat_123",
    };
    const before = Date.now();
    const firstRes = await runPut(makeEnv(), OWNER, body);
    expect(firstRes.status).toBe(200);
    const first = (await firstRes.json()) as PresignPutResponse;
    expect(first.ok).toBe(true);
    expect(first.fileId).toMatch(/^file_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(first.completeToken).toMatch(/^fcp1_/);
    expect(first.requiredHeaders).toEqual({
      "content-type": "text/html",
      "content-length": "1234",
    });
    expect(first.expiresAt).toBeGreaterThanOrEqual(before + 120_000);
    expect(first.expiresAt).toBeLessThanOrEqual(Date.now() + 120_000);

    const secondRes = await runPut(makeEnv(), OWNER, body);
    const second = (await secondRes.json()) as PresignPutResponse;
    expect(second.fileId).toBe(first.fileId);

    const ownerHash = await hashOwner(OWNER);
    const putUrl = new URL(first.putUrl!);
    expect(putUrl.origin).toBe("https://acct.r2.cloudflarestorage.com");
    expect(putUrl.pathname).toBe(
      `/test-bucket/files/${ownerHash}/${first.fileId}/Quarterly_report.html`,
    );
    expect(putUrl.searchParams.get("X-Amz-Expires")).toBe("120");
    expect(putUrl.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host",
    );
  });
});

describe("handleFilePresignComplete", () => {
  async function issue(env: WorkerEnv, owner = OWNER, size = 12) {
    const res = await runPut(env, owner, {
      name: "Q4 report.html",
      mime: "text/html",
      size,
      sessionId: "chat_123",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PresignPutResponse;
    return {
      token: body.completeToken!,
      fileId: body.fileId!,
      ownerHash: await hashOwner(owner),
    };
  }

  it("rejects a tampered completeToken without confirming the R2 object", async () => {
    let headCalls = 0;
    const env = makeEnv({
      FILES: {
        head: async () => {
          headCalls += 1;
          return { size: 12 };
        },
      } as unknown as R2Bucket,
    });
    const { token } = await issue(env);
    const last = token.at(-1)!;
    const tampered = `${token.slice(0, -1)}${last === "A" ? "B" : "A"}`;
    let stubCalls = 0;
    const stub = {
      id: { name: OWNER },
      registerR2File: async () => {
        stubCalls += 1;
        throw new Error("stub should not be called");
      },
    } as unknown as DurableObjectStub<TockDO>;
    const res = await runComplete(env, OWNER, { completeToken: tampered }, () => stub);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "invalid_token" });
    expect(headCalls).toBe(0);
    expect(stubCalls).toBe(0);
  });

  it("rejects a token issued to a different owner", async () => {
    let headCalls = 0;
    const env = makeEnv({
      FILES: {
        head: async () => {
          headCalls += 1;
          return { size: 12 };
        },
      } as unknown as R2Bucket,
    });
    const { token } = await issue(env, "owner-a@test");
    let stubCalls = 0;
    const stub = {
      id: { name: "owner-b@test" },
      registerR2File: async () => {
        stubCalls += 1;
        throw new Error("stub should not be called");
      },
    } as unknown as DurableObjectStub<TockDO>;
    const res = await runComplete(env, "owner-b@test", { completeToken: token }, () => stub);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "invalid_token" });
    expect(headCalls).toBe(0);
    expect(stubCalls).toBe(0);
  });

  it("rejects an expired completeToken", async () => {
    let headCalls = 0;
    const env = makeEnv({
      FILES: {
        head: async () => {
          headCalls += 1;
          return { size: 12 };
        },
      } as unknown as R2Bucket,
    });
    const { token } = await issue(env);
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + 60 * 60 * 1000);
    try {
      const res = await runComplete(
        env,
        OWNER,
        { completeToken: token },
        () => makeStub(OWNER, (input) => ({ ...input, storageKind: "r2", sessionId: null, createdAt: 1 })).stub,
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "invalid_token" });
      expect(headCalls).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("rejects when the R2 head is missing or the size does not match", async () => {
    const missingEnv = makeEnv({
      FILES: { head: async () => null } as unknown as R2Bucket,
    });
    const missing = await issue(missingEnv, OWNER, 12);
    const missingRes = await runComplete(
      missingEnv,
      OWNER,
      { completeToken: missing.token },
      () => makeStub(OWNER, (input) => ({ ...input, storageKind: "r2", sessionId: null, createdAt: 1 })).stub,
    );
    expect(missingRes.status).toBe(400);
    expect(await missingRes.json()).toEqual({ ok: false, error: "upload_missing" });

    let registerCalls = 0;
    const mismatchEnv = makeEnv({
      FILES: { head: async () => ({ size: 11 }) } as unknown as R2Bucket,
    });
    const mismatch = await issue(mismatchEnv, OWNER, 12);
    const mismatchStub = {
      id: { name: OWNER },
      registerR2File: async () => {
        registerCalls += 1;
        return { id: mismatch.fileId };
      },
    } as unknown as DurableObjectStub<TockDO>;
    const mismatchRes = await runComplete(
      mismatchEnv,
      OWNER,
      { completeToken: mismatch.token },
      () => mismatchStub,
    );
    expect(mismatchRes.status).toBe(400);
    expect(await mismatchRes.json()).toEqual({ ok: false, error: "size_mismatch" });
    expect(registerCalls).toBe(0);
  });

  it("indexes the locator in KV and D1 and registers the R2 metadata on completion", async () => {
    const headCalls: string[] = [];
    const env = makeEnv({
      FILES: {
        head: async (key: string) => {
          headCalls.push(key);
          return { size: 12, etag: "etag" };
        },
      } as unknown as R2Bucket,
    });
    const { token, fileId, ownerHash } = await issue(env);
    const r2Key = `files/${ownerHash}/${fileId}/Q4_report.html`;
    const kv = makeKv();
    const archive = makeArchiveDb();
    const fullEnv = makeEnv({
      FILES: env.FILES,
      EDGE_KV: kv.kv,
      TOCK_ARCHIVE_DB: archive.db,
    });
    const { stub, registerCalls } = makeStub(OWNER, (input) => ({
      id: input.id,
      name: input.name,
      mime: input.mime,
      size: input.size,
      storageKind: "r2",
      r2Key: input.r2Key,
      sessionId: input.sessionId ?? null,
      createdAt: 777,
    }));
    const res = await runComplete(fullEnv, OWNER, { completeToken: token }, () => stub);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      id: fileId,
      name: "Q4 report.html",
      mime: "text/html",
      size: 12,
      storageKind: "r2",
      r2Key,
      sessionId: "chat_123",
      createdAt: 777,
    });
    expect(headCalls).toEqual([r2Key]);
    expect(registerCalls).toEqual([
      {
        id: fileId,
        name: "Q4 report.html",
        mime: "text/html",
        size: 12,
        r2Key,
        sessionId: "chat_123",
      },
    ]);

    expect(kv.puts).toHaveLength(1);
    expect(kv.puts[0]?.key).toBe(`file:${ownerHash}:${fileId}`);
    expect(JSON.parse(kv.store.get(`file:${ownerHash}:${fileId}`)!)).toMatchObject({
      meta: { id: fileId, name: "Q4 report.html", mime: "text/html", size: 12, storageKind: "r2" },
      r2Key,
    });

    expect(archive.statements).toHaveLength(1);
    expect(archive.statements[0]?.query).toContain("INSERT INTO d1_file_index");
    expect(archive.statements[0]?.values.slice(0, 8)).toEqual([
      ownerHash,
      fileId,
      "Q4 report.html",
      "text/html",
      12,
      "r2",
      r2Key,
      "chat_123",
    ]);
  });
});

describe("handleFileDownload presigned 302 flow", () => {
  async function locatorEnv(owner: string, fileId: string, name: string, mime: string) {
    const ownerHash = await hashOwner(owner);
    const r2Key = `files/${ownerHash}/${fileId}/${name}`;
    const meta: FileMeta = {
      id: fileId,
      name,
      mime,
      size: 42,
      storageKind: "r2",
      r2Key,
      sessionId: null,
      createdAt: 1,
    };
    const kv = makeKv();
    await kv.kv.put(`file:${ownerHash}:${fileId}`, JSON.stringify({ meta, r2Key }));
    kv.puts.length = 0;
    let doCalls = 0;
    const stub = {
      id: { name: owner },
      getFileMetaOrInline: async () => {
        doCalls += 1;
        throw new Error("presigned download must not wake the DO");
      },
    } as unknown as DurableObjectStub<TockDO>;
    return { env: makeEnv({ EDGE_KV: kv.kv }), stub, r2Key, doCalls: () => doCalls };
  }

  it("redirects active MIME types with clamped content-type and attachment disposition", async () => {
    const cases = [
      ["page.html", "text/html; charset=utf-8"],
      ["logo.svg", "image/svg+xml"],
      ["doc.xhtml", "application/xhtml+xml"],
    ] as const;
    for (const [name, mime] of cases) {
      const owner = `presign-html-${name}@test`;
      const fileId = `file_${name.replace(/[^A-Z0-9]/gi, "").toUpperCase()}`;
      const setup = await locatorEnv(owner, fileId, name, mime);
      const res = await Effect.runPromise(
        handleFileDownload(
          new Request(`https://tock.local/api/files/${fileId}?presign=1`),
          fileId,
          setup.env,
          setup.stub,
        ),
      );
      expect(res.status).toBe(302);
      expect(res.headers.get("cache-control")).toBe("private, max-age=45");
      const location = res.headers.get("location");
      expect(location).toBeTruthy();
      const url = new URL(location!);
      expect(url.origin).toBe("https://acct.r2.cloudflarestorage.com");
      expect(url.pathname).toBe(`/test-bucket/${setup.r2Key}`);
      expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
      expect(url.searchParams.get("response-content-type")).toBe("application/octet-stream");
      expect(url.searchParams.get("response-content-disposition")).toMatch(/^attachment;/);
      expect(setup.doCalls()).toBe(0);
    }
  });

  it("honors an Accept header opt-in while keeping passive MIME types intact", async () => {
    const owner = "presign-accept@test";
    const fileId = "file_ACCEPTNOTES";
    const setup = await locatorEnv(owner, fileId, "notes.txt", "text/plain; charset=utf-8");
    const res = await Effect.runPromise(
      handleFileDownload(
        new Request(`https://tock.local/api/files/${fileId}`, {
          headers: { accept: "application/vnd.tock.presign+json" },
        }),
        fileId,
        setup.env,
        setup.stub,
      ),
    );
    expect(res.status).toBe(302);
    const url = new URL(res.headers.get("location")!);
    expect(url.searchParams.get("response-content-type")).toBe("text/plain; charset=utf-8");
    expect(url.searchParams.get("response-content-disposition")).toMatch(/^attachment;/);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
    expect(setup.doCalls()).toBe(0);
  });

  it("keeps streaming when FILES_S3 is unset or presign is not requested", async () => {
    const bytes = new TextEncoder().encode("streamed bytes");
    const r2 = {
      get: async () => ({ body: new Response(bytes).body }),
    } as unknown as R2Bucket;
    const r2Key = "files/legacy-file/stream.txt";
    const meta: FileMeta = {
      id: "file_stream",
      name: "stream.txt",
      mime: "text/plain",
      size: bytes.byteLength,
      storageKind: "r2",
      r2Key,
      sessionId: null,
      createdAt: 1,
    };
    const stub = {
      id: { name: "stream-owner@test" },
      getFileMetaOrInline: async () => ({ kind: "r2" as const, meta, r2Key }),
    } as unknown as DurableObjectStub<TockDO>;

    const noOptIn = await Effect.runPromise(
      handleFileDownload(
        new Request("https://tock.local/api/files/file_stream"),
        "file_stream",
        makeEnv({ FILES: r2 }),
        stub,
      ),
    );
    expect(noOptIn.status).toBe(200);
    expect(await noOptIn.text()).toBe("streamed bytes");

    const noCredentials = await Effect.runPromise(
      handleFileDownload(
        new Request("https://tock.local/api/files/file_stream?presign=1"),
        "file_stream",
        makeEnv({ FILES: r2, FILES_S3: undefined }),
        stub,
      ),
    );
    expect(noCredentials.status).toBe(200);
    expect(await noCredentials.text()).toBe("streamed bytes");
  });
});

describe("handleFileUpload inline pre-extraction & handleFileExtract", () => {
  it("passes preExtractedText on plain text R2 uploads while leaving PDFs for structured extraction", async () => {
    const calls: Array<{ name: string; preExtractedText?: string | null }> = [];
    const r2 = {
      put: async (_key: string, bytes: Uint8Array) => ({ size: bytes.byteLength }),
    } as unknown as R2Bucket;
    const stub = {
      registerR2File: async (input: {
        id: string;
        name: string;
        mime: string;
        size: number;
        r2Key: string;
        sessionId?: string | null;
        preExtractedText?: string | null;
      }) => {
        calls.push({ name: input.name, preExtractedText: input.preExtractedText });
        return {
          id: input.id,
          name: input.name,
          mime: input.mime,
          size: input.size,
          storageKind: "r2" as const,
          r2Key: input.r2Key,
          sessionId: input.sessionId ?? null,
          createdAt: 1,
        };
      },
    } as unknown as DurableObjectStub<TockDO>;

    const txtRes = await Effect.runPromise(
      handleFileUpload(
        new Request("https://tock.local/api/files", {
          method: "POST",
          headers: { "content-type": "text/plain", "x-file-name": "notes.txt" },
          body: "Hello inline extraction",
        }),
        new URL("https://tock.local/api/files"),
        makeEnv({ FILES: r2 }),
        stub,
      ).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
    );
    expect(txtRes.status).toBe(201);
    expect(calls[0]).toEqual({ name: "notes.txt", preExtractedText: "Hello inline extraction" });

    const pdfRes = await Effect.runPromise(
      handleFileUpload(
        new Request("https://tock.local/api/files", {
          method: "POST",
          headers: { "content-type": "application/pdf", "x-file-name": "deck.pdf" },
          body: "%PDF-1.4 sample",
        }),
        new URL("https://tock.local/api/files"),
        makeEnv({ FILES: r2 }),
        stub,
      ).pipe(Effect.provide(SecureRandom.layerWebCrypto)),
    );
    expect(pdfRes.status).toBe(201);
    expect(calls[1]).toEqual({ name: "deck.pdf", preExtractedText: undefined });
  });

  it("extracts stored documents via handleFileExtract and returns 404 when absent", async () => {
    const stub = {
      extractFile: async (id: string) =>
        id === "file_pdf"
          ? {
              meta: {
                id: "file_pdf",
                name: "deck.pdf",
                mime: "application/pdf",
                size: 1024,
                storageKind: "r2" as const,
                sessionId: null,
                createdAt: 1,
              },
              kind: "pdf" as const,
              text: "Slide 1 summary",
              metadata: { pages: 1, extractedPages: 1 },
            }
          : null,
    } as unknown as DurableObjectStub<TockDO>;

    const ok = await Effect.runPromise(handleFileExtract("file_pdf", stub));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      ok: true,
      id: "file_pdf",
      kind: "pdf",
      extracted: true,
      metadata: { pages: 1, extractedPages: 1 },
    });

    const missing = await Effect.runPromise(handleFileExtract("file_missing", stub));
    expect(missing.status).toBe(404);
  });
});
