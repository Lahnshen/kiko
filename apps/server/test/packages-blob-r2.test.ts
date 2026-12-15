import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import type { Env } from "../src/env.js";
import { sha256Hex } from "../src/lib/crypto.js";
import {
  packageBlobDeleteOffloaded,
  packageBlobGet,
  packageBlobGetOffloaded,
  packageBlobPutOffloaded,
} from "../src/packages/SqlSandbox.js";

const testEnv = env as unknown as Env;
const encoder = new TextEncoder();

const withSql = (body: (sql: SqlStorage) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`packages-blob-r2-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(state.storage.sql));
};

const makeBucket = () => {
  const objects = new Map<string, string>();
  const contentTypes = new Map<string, string>();
  const putKeys: string[] = [];
  const deleteKeys: string[] = [];

  const bucket = {
    async put(
      key: string,
      value: string | ArrayBuffer | Uint8Array | ReadableStream | Blob | null,
      options?: { readonly httpMetadata?: { readonly contentType?: string } },
    ) {
      putKeys.push(key);
      if (typeof value === "string") {
        objects.set(key, value);
      } else if (value instanceof Uint8Array) {
        objects.set(key, new TextDecoder().decode(value));
      } else if (value instanceof ArrayBuffer) {
        objects.set(key, new TextDecoder().decode(new Uint8Array(value)));
      } else {
        objects.set(key, "");
      }
      const contentType = options?.httpMetadata?.contentType;
      if (contentType) contentTypes.set(key, contentType);
      return null;
    },
    async get(key: string) {
      const stored = objects.get(key);
      if (stored === undefined) return null;
      return {
        text: async () => stored,
        arrayBuffer: async () => encoder.encode(stored).buffer,
      };
    },
    async delete(key: string) {
      deleteKeys.push(key);
      objects.delete(key);
    },
  } as unknown as R2Bucket;

  return { bucket, objects, contentTypes, putKeys, deleteKeys };
};

describe("package blob R2 offload", () => {
  it("keeps blobs below 8 KiB inline even when R2 is bound", async () => {
    const pkg = "@perf/blob-small";
    const owner = "owner-small";
    const fake = makeBucket();

    await withSql(async (sql) => {
      const content = "small".repeat(100);
      expect(encoder.encode(content).byteLength).toBeLessThan(8 * 1024);

      const result = await packageBlobPutOffloaded(
        sql,
        fake.bucket,
        owner,
        pkg,
        "notes/small.txt",
        content,
        "text/plain",
        1234,
      );
      expect(result).toEqual({ key: "notes/small.txt", bytes: encoder.encode(content).byteLength });
      expect(fake.putKeys).toEqual([]);

      const row = sql
        .exec<{ content_text: string; content_type: string; bytes: number; updated_at: number }>(
          `SELECT content_text, content_type, bytes, updated_at FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`,
          pkg,
          "notes/small.txt",
        )
        .toArray()[0]!;
      expect(String(row.content_text)).toBe(content);
      expect(String(row.content_type)).toBe("text/plain");
      expect(Number(row.bytes)).toBe(encoder.encode(content).byteLength);
      expect(Number(row.updated_at)).toBe(1234);

      expect(await packageBlobGetOffloaded(sql, fake.bucket, pkg, "notes/small.txt")).toEqual({
        content,
        contentType: "text/plain",
      });
      expect(packageBlobGet(sql, pkg, "notes/small.txt")).toEqual({
        content,
        contentType: "text/plain",
      });

      expect(await packageBlobDeleteOffloaded(sql, fake.bucket, pkg, "notes/small.txt")).toBe(true);
      expect(fake.deleteKeys).toEqual([]);
      expect(await packageBlobGetOffloaded(sql, fake.bucket, pkg, "notes/small.txt")).toBeNull();
    });
  });

  it("offloads blobs at or above 8 KiB to R2 with a sentinel marker, round-trips, and cleans up on delete", async () => {
    const pkg = "@perf/blob-large";
    const owner = "owner-large";
    const fake = makeBucket();

    await withSql(async (sql) => {
      const content = "b".repeat(8 * 1024);
      const contentType = "application/json";

      const result = await packageBlobPutOffloaded(
        sql,
        fake.bucket,
        owner,
        pkg,
        "reports/boundary.json",
        content,
        contentType,
        4242,
      );
      expect(result).toEqual({ key: "reports/boundary.json", bytes: 8 * 1024 });

      const expectedR2Key = `pkg-blobs/${await sha256Hex(owner)}/${pkg}/${await sha256Hex(content)}`;
      expect(fake.putKeys).toEqual([expectedR2Key]);
      expect(fake.objects.get(expectedR2Key)).toBe(content);
      expect(fake.contentTypes.get(expectedR2Key)).toBe(contentType);

      const row = sql
        .exec<{ content_text: string; content_type: string; bytes: number; updated_at: number }>(
          `SELECT content_text, content_type, bytes, updated_at FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`,
          pkg,
          "reports/boundary.json",
        )
        .toArray()[0]!;
      expect(String(row.content_text)).toBe(`__r2__:${expectedR2Key}`);
      expect(String(row.content_type)).toBe(contentType);
      expect(Number(row.bytes)).toBe(8 * 1024);
      expect(Number(row.updated_at)).toBe(4242);

      expect(await packageBlobGetOffloaded(sql, fake.bucket, pkg, "reports/boundary.json")).toEqual({
        content,
        contentType,
      });
      expect(await packageBlobGetOffloaded(sql, undefined, pkg, "reports/boundary.json")).toBeNull();

      expect(await packageBlobDeleteOffloaded(sql, fake.bucket, pkg, "reports/boundary.json")).toBe(true);
      expect(fake.deleteKeys).toEqual([expectedR2Key]);
      expect(fake.objects.has(expectedR2Key)).toBe(false);
      expect(await packageBlobGetOffloaded(sql, fake.bucket, pkg, "reports/boundary.json")).toBeNull();

      const remaining = sql
        .exec<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`,
          pkg,
          "reports/boundary.json",
        )
        .toArray()[0]!;
      expect(Number(remaining.cnt)).toBe(0);
    });
  });

  it("falls back to inline SQLite storage when R2 is unbound", async () => {
    const pkg = "@perf/blob-fallback";
    const owner = "owner-fallback";

    await withSql(async (sql) => {
      const content = "c".repeat(16 * 1024);
      const result = await packageBlobPutOffloaded(
        sql,
        undefined,
        owner,
        pkg,
        "reports/fallback.txt",
        content,
        "text/plain",
        999,
      );
      expect(result).toEqual({ key: "reports/fallback.txt", bytes: 16 * 1024 });

      const row = sql
        .exec<{ content_text: string; bytes: number }>(
          `SELECT content_text, bytes FROM tock_package_blobs WHERE package_id = ? AND blob_key = ?`,
          pkg,
          "reports/fallback.txt",
        )
        .toArray()[0]!;
      expect(String(row.content_text)).toBe(content);
      expect(Number(row.bytes)).toBe(16 * 1024);

      expect(await packageBlobGetOffloaded(sql, undefined, pkg, "reports/fallback.txt")).toEqual({
        content,
        contentType: "text/plain",
      });
      expect(await packageBlobDeleteOffloaded(sql, undefined, pkg, "reports/fallback.txt")).toBe(true);
      expect(await packageBlobGetOffloaded(sql, undefined, pkg, "reports/fallback.txt")).toBeNull();
    });
  });

  it("replaces an existing offloaded blob inline and deletes the stale R2 object", async () => {
    const pkg = "@perf/blob-replace";
    const owner = "owner-replace";
    const fake = makeBucket();

    await withSql(async (sql) => {
      const large = "d".repeat(9 * 1024);
      await packageBlobPutOffloaded(sql, fake.bucket, owner, pkg, "data.txt", large, "text/plain", 1);
      const oldR2Key = fake.putKeys[0]!;

      const small = "tiny";
      await packageBlobPutOffloaded(sql, fake.bucket, owner, pkg, "data.txt", small, "text/plain", 2);
      expect(fake.deleteKeys).toEqual([oldR2Key]);
      expect(fake.objects.has(oldR2Key)).toBe(false);
      expect(await packageBlobGetOffloaded(sql, fake.bucket, pkg, "data.txt")).toEqual({
        content: small,
        contentType: "text/plain",
      });
    });
  });
});
