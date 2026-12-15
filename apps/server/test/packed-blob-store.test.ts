import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import {
  PACKED_BLOBS_TABLE_SQL,
  PACKED_FLAG_DEFLATE_RAW,
  PACKED_HEADER_BYTES,
  STRIPE_LIMIT_BYTES,
  PackedBlobError,
  crc32,
  deletePackedBlob,
  ensurePackedBlobsTable,
  getPackedBlob,
  getPackedBlobJson,
  listPackedBlobKeys,
  putPackedBlob,
  putPackedBlobJson,
} from "../src/storage/PackedBlobStore.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

function freshDoStub(prefix: string): DurableObjectStub<TockDO> {
  const id = `${prefix}-${crypto.randomUUID()}@test`;
  return testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(id)) as DurableObjectStub<TockDO>;
}

type SqlMeter = {
  rowsRead: () => number;
  rowsWritten: () => number;
  detail: () => Array<{ query: string; read: number; written: number }>;
  reset: () => void;
};

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let held: Array<{
    query: string;
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  }> = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    held.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    rowsRead: () => held.reduce((sum, item) => sum + item.cursor.rowsRead, 0),
    rowsWritten: () => held.reduce((sum, item) => sum + item.cursor.rowsWritten, 0),
    detail: () =>
      held.map((item) => ({
        query: item.query,
        read: item.cursor.rowsRead,
        written: item.cursor.rowsWritten,
      })),
    reset: () => {
      held = [];
    },
  };
}

function expectBytesEqual(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.byteLength).toBe(expected.byteLength);
  for (let i = 0; i < expected.byteLength; i += 1) {
    if (actual[i] !== expected[i]) {
      throw new Error(`byte mismatch at ${i}: ${actual[i]} !== ${expected[i]}`);
    }
  }
}

function deterministicRandomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = 0x9e3779b9;
  for (let i = 0; i < length; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
}

type PackedRow = {
  ver: number;
  flags: number;
  crc32: number;
  total_len: number;
  updated_at: number;
  b0: ArrayBuffer;
  b1: ArrayBuffer | null;
  b2: ArrayBuffer | null;
  b3: ArrayBuffer | null;
};

function readRow(sql: SqlStorage, ns: string, k: string): PackedRow {
  return sql
    .exec<PackedRow>(
      `SELECT ver, flags, crc32, total_len, updated_at, b0, b1, b2, b3
       FROM tock_packed_blobs WHERE ns = ? AND k = ?`,
      ns,
      k,
    )
    .toArray()[0]!;
}

function flipByte(bytes: Uint8Array, index: number): Uint8Array {
  const out = bytes.slice();
  out[index] = (out[index] ?? 0) ^ 0x01;
  return out;
}

describe("PackedBlobStore", () => {
  it("round-trips small (<2 KiB) uncompressed blobs and small JSON payloads", async () => {
    const stub = freshDoStub("packed-small");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const raw = new TextEncoder().encode("small packed blob payload");
      expect(raw.byteLength).toBeLessThan(2048);

      const first = await putPackedBlob(sql, "ns", "small", raw, { now: 1234 });
      expect(first).toEqual({ ok: true, version: 1 });

      const row = readRow(sql, "ns", "small");
      expect(Number(row.ver)).toBe(1);
      expect(Number(row.flags)).toBe(0);
      expect(Number(row.crc32)).toBe(crc32(raw));
      expect(Number(row.total_len)).toBe(PACKED_HEADER_BYTES + raw.byteLength);
      expect(Number(row.updated_at)).toBe(1234);
      expect(row.b1).toBeNull();
      expect(row.b2).toBeNull();
      expect(row.b3).toBeNull();

      const entry = await getPackedBlob(sql, "ns", "small");
      expect(entry).toBeDefined();
      expectBytesEqual(entry!.bytes, raw);
      expect(entry!.version).toBe(1);
      expect(entry!.flags).toBe(0);
      expect(entry!.compressed).toBe(false);
      expect(entry!.storedBytes).toBe(PACKED_HEADER_BYTES + raw.byteLength);
      expect(entry!.uncompressedBytes).toBe(raw.byteLength);
      expect(entry!.updatedAt).toBe(1234);

      const second = await putPackedBlob(sql, "ns", "small", new Uint8Array([1, 2, 3]), {
        now: 5678,
      });
      expect(second).toEqual({ ok: true, version: 2 });
      const updated = await getPackedBlob(sql, "ns", "small");
      expectBytesEqual(updated!.bytes, new Uint8Array([1, 2, 3]));
      expect(updated!.version).toBe(2);
      expect(updated!.updatedAt).toBe(5678);

      const jsonValue = { role: "user", text: "hi", ok: true };
      expect(await putPackedBlobJson(sql, "ns", "json-small", jsonValue, { now: 99 })).toEqual({
        ok: true,
        version: 1,
      });
      const jsonEntry = await getPackedBlobJson<typeof jsonValue>(sql, "ns", "json-small");
      expect(jsonEntry).toEqual({ value: jsonValue, version: 1, updatedAt: 99 });
      expect(await getPackedBlob(sql, "ns", "missing")).toBeUndefined();
      expect(await getPackedBlobJson(sql, "ns", "missing")).toBeUndefined();
    });
  });

  it("round-trips a >2.5 MiB incompressible payload spanning b0 and b1 stripes", async () => {
    const stub = freshDoStub("packed-large");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      // Random bytes are incompressible, so deflate falls back to raw and the
      // framed payload crosses the 1.99 MiB stripe boundary from b0 into b1.
      const raw = deterministicRandomBytes(2_700_000);
      expect(raw.byteLength).toBeGreaterThan(2.5 * 1024 * 1024);
      expect(raw.byteLength).toBeGreaterThan(STRIPE_LIMIT_BYTES);

      const result = await putPackedBlob(sql, "large", "blob", raw, { now: 42 });
      expect(result).toEqual({ ok: true, version: 1 });

      const row = readRow(sql, "large", "blob");
      expect(Number(row.flags)).toBe(0);
      expect(Number(row.total_len)).toBe(PACKED_HEADER_BYTES + raw.byteLength);
      expect(row.b0.byteLength).toBe(STRIPE_LIMIT_BYTES);
      expect(row.b1).not.toBeNull();
      expect(row.b1!.byteLength).toBe(PACKED_HEADER_BYTES + raw.byteLength - STRIPE_LIMIT_BYTES);
      expect(row.b2).toBeNull();
      expect(row.b3).toBeNull();

      const entry = await getPackedBlob(sql, "large", "blob");
      expect(entry).toBeDefined();
      expect(entry!.version).toBe(1);
      expect(entry!.compressed).toBe(false);
      expect(entry!.uncompressedBytes).toBe(raw.byteLength);
      expectBytesEqual(entry!.bytes, raw);
    });
  });

  it("compresses JSON payloads with deflate-raw and verifies the compression ratio", async () => {
    const stub = freshDoStub("packed-compress");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const rows = Array.from({ length: 5000 }, (_, index) => ({
        id: `row-${index}`,
        kind: "assistant",
        text: "The quick brown fox jumps over the lazy dog. ".repeat(4),
        tags: ["chat", "history", "packed"],
      }));
      const payload = { version: 1, rows };
      const rawBytes = new TextEncoder().encode(JSON.stringify(payload));
      expect(rawBytes.byteLength).toBeGreaterThan(512 * 1024);

      const result = await putPackedBlobJson(sql, "compressed", "json", payload, { now: 7 });
      expect(result).toEqual({ ok: true, version: 1 });

      const row = readRow(sql, "compressed", "json");
      expect(Number(row.flags)).toBe(PACKED_FLAG_DEFLATE_RAW);
      expect(Number(row.crc32)).toBe(crc32(rawBytes));
      const storedBytes = Number(row.total_len);
      expect(storedBytes).toBeLessThan(rawBytes.byteLength / 4);
      expect(storedBytes).toBeLessThan(STRIPE_LIMIT_BYTES);

      const entry = await getPackedBlob(sql, "compressed", "json");
      expect(entry).toBeDefined();
      expect(entry!.compressed).toBe(true);
      expect(entry!.storedBytes).toBe(storedBytes);
      expect(entry!.uncompressedBytes).toBe(rawBytes.byteLength);

      const decoded = await getPackedBlobJson<typeof payload>(sql, "compressed", "json");
      expect(decoded).toEqual({ value: payload, version: 1, updatedAt: 7 });
    });
  });

  it("performs exactly one SQLite row write per put", async () => {
    const stub = freshDoStub("packed-writes");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      ensurePackedBlobsTable(sql);
      const meter = installSqlMeter(state.storage);

      const payload = deterministicRandomBytes(4096);
      const inserted = await putPackedBlob(sql, "writes", "k", payload);
      expect(inserted).toEqual({ ok: true, version: 1 });
      expect(meter.rowsWritten()).toBe(1);
      expect(meter.detail()).toHaveLength(1);
      expect(meter.detail()[0]!.query).toMatch(/^INSERT INTO tock_packed_blobs/);

      meter.reset();
      const upserted = await putPackedBlob(sql, "writes", "k", payload);
      expect(upserted).toEqual({ ok: true, version: 2 });
      expect(meter.rowsWritten()).toBe(1);
      expect(meter.detail()).toHaveLength(1);

      meter.reset();
      const casUpdated = await putPackedBlob(sql, "writes", "k", payload, { expectedVersion: 2 });
      expect(casUpdated).toEqual({ ok: true, version: 3 });
      expect(meter.rowsWritten()).toBe(1);
      expect(meter.detail()).toHaveLength(1);
      expect(meter.detail()[0]!.query).toMatch(/^UPDATE tock_packed_blobs/);

      meter.reset();
      const casConflict = await putPackedBlob(sql, "writes", "k", payload, { expectedVersion: 1 });
      expect(casConflict).toEqual({ ok: false, conflict: true, currentVersion: 3 });
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.detail().map((item) => item.query.slice(0, 6))).toEqual(["UPDATE", "SELECT"]);

      meter.reset();
      const jsonPut = await putPackedBlobJson(sql, "writes", "j", { ok: true });
      expect(jsonPut).toEqual({ ok: true, version: 1 });
      expect(meter.rowsWritten()).toBe(1);
      expect(meter.detail()).toHaveLength(1);
    });
  });

  it("enforces optimistic CAS with expectedVersion on put/putJson", async () => {
    const stub = freshDoStub("packed-cas");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;

      expect(
        await putPackedBlob(sql, "cas", "k", new Uint8Array([1]), { expectedVersion: 0 }),
      ).toEqual({ ok: true, version: 1 });
      expect(
        await putPackedBlob(sql, "cas", "k", new Uint8Array([2]), { expectedVersion: 0 }),
      ).toEqual({ ok: false, conflict: true, currentVersion: 1 });
      expectBytesEqual((await getPackedBlob(sql, "cas", "k"))!.bytes, new Uint8Array([1]));

      expect(
        await putPackedBlob(sql, "cas", "k", new Uint8Array([3]), { expectedVersion: 1 }),
      ).toEqual({ ok: true, version: 2 });
      expect(
        await putPackedBlob(sql, "cas", "k", new Uint8Array([4]), { expectedVersion: 1 }),
      ).toEqual({ ok: false, conflict: true, currentVersion: 2 });
      expectBytesEqual((await getPackedBlob(sql, "cas", "k"))!.bytes, new Uint8Array([3]));

      expect(
        await putPackedBlobJson(sql, "cas", "k", { n: 1 }, { expectedVersion: 2 }),
      ).toEqual({ ok: true, version: 3 });
      expect(
        await putPackedBlobJson(sql, "cas", "k", { n: 2 }, { expectedVersion: 2 }),
      ).toEqual({ ok: false, conflict: true, currentVersion: 3 });
      expect(await getPackedBlobJson(sql, "cas", "k")).toMatchObject({
        value: { n: 1 },
        version: 3,
      });

      await expect(
        putPackedBlob(sql, "cas", "k", new Uint8Array([5]), { expectedVersion: -1 }),
      ).rejects.toMatchObject({ _tag: "PackedBlobError", code: "storage" });
    });
  });

  it("lists keys by namespace and prefix and deletes rows", async () => {
    const stub = freshDoStub("packed-list");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      for (const [ns, key] of [
        ["chat", "chat/2"],
        ["chat", "chat/10"],
        ["chat", "chat/1"],
        ["chat", "chatx/3"],
        ["chat", "other"],
        ["other", "chat/1"],
      ] as const) {
        await putPackedBlob(sql, ns, key, new Uint8Array([1]));
      }

      expect(listPackedBlobKeys(sql, "chat", "chat/")).toEqual(["chat/1", "chat/10", "chat/2"]);
      expect(listPackedBlobKeys(sql, "chat", "chat")).toEqual([
        "chat/1",
        "chat/10",
        "chat/2",
        "chatx/3",
      ]);
      expect(listPackedBlobKeys(sql, "chat")).toEqual([
        "chat/1",
        "chat/10",
        "chat/2",
        "chatx/3",
        "other",
      ]);
      expect(listPackedBlobKeys(sql, "chat", "nope/")).toEqual([]);
      expect(listPackedBlobKeys(sql, "missing")).toEqual([]);
      expect(listPackedBlobKeys(sql, "other", "chat/")).toEqual(["chat/1"]);

      expect(deletePackedBlob(sql, "chat", "chat/2")).toBe(true);
      expect(deletePackedBlob(sql, "chat", "chat/2")).toBe(false);
      expect(listPackedBlobKeys(sql, "chat", "chat/")).toEqual(["chat/1", "chat/10"]);
      expect(await getPackedBlob(sql, "chat", "chat/2")).toBeUndefined();
    });
  });

  it("detects CRC32 corruption and bad magic when bytes in b0 are flipped", async () => {
    const stub = freshDoStub("packed-corrupt");
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const raw = new TextEncoder().encode("payload that will be corrupted in b0");
      expect(raw.byteLength).toBeGreaterThan(8);

      await putPackedBlob(sql, "corrupt", "crc", raw);
      const row = readRow(sql, "corrupt", "crc");
      const original = new Uint8Array(row.b0).slice();

      const flippedPayload = flipByte(original, PACKED_HEADER_BYTES + 4);
      sql.exec(
        "UPDATE tock_packed_blobs SET b0 = ? WHERE ns = ? AND k = ?",
        flippedPayload.buffer as ArrayBuffer,
        "corrupt",
        "crc",
      );
      await expect(getPackedBlob(sql, "corrupt", "crc")).rejects.toMatchObject({
        _tag: "PackedBlobError",
        code: "corrupt",
      });
      await expect(getPackedBlob(sql, "corrupt", "crc")).rejects.toBeInstanceOf(PackedBlobError);
      await expect(getPackedBlobJson(sql, "corrupt", "crc")).rejects.toMatchObject({
        code: "corrupt",
      });

      const flippedMagic = flipByte(original, 0);
      sql.exec(
        "UPDATE tock_packed_blobs SET b0 = ? WHERE ns = ? AND k = ?",
        flippedMagic.buffer as ArrayBuffer,
        "corrupt",
        "crc",
      );
      await expect(getPackedBlob(sql, "corrupt", "crc")).rejects.toMatchObject({
        _tag: "PackedBlobError",
        code: "bad_magic",
      });

      // Corrupting a compressed payload byte also fails closed.
      const jsonPayload = { rows: Array.from({ length: 400 }, (_, i) => ({ i, text: "repeat text ".repeat(8) })) };
      await putPackedBlobJson(sql, "corrupt", "deflated", jsonPayload);
      const deflatedRow = readRow(sql, "corrupt", "deflated");
      const damaged = flipByte(new Uint8Array(deflatedRow.b0), PACKED_HEADER_BYTES + 10);
      sql.exec(
        "UPDATE tock_packed_blobs SET b0 = ? WHERE ns = ? AND k = ?",
        damaged.buffer as ArrayBuffer,
        "corrupt",
        "deflated",
      );
      await expect(getPackedBlobJson(sql, "corrupt", "deflated")).rejects.toMatchObject({
        code: "corrupt",
      });
    });
  });

  it("creates a WITHOUT ROWID, STRICT table with zero indexes and probes existing DBs with no DDL", async () => {
    const first = freshDoStub("packed-schema");
    await runInDurableObject(first, async (_instance, state) => {
      const sql = state.storage.sql;
      ensurePackedBlobsTable(sql);
      const schema = sql
        .exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tock_packed_blobs'")
        .toArray()[0]!;
      expect(schema.sql).toMatch(/WITHOUT ROWID\s*,\s*STRICT/i);
      expect(schema.sql).toMatch(/PRIMARY KEY \(ns, k\)/);
      const indexes = sql
        .exec<{ count: number }>(
          "SELECT count(*) AS count FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tock_packed_blobs'",
        )
        .toArray()[0]!;
      await putPackedBlob(sql, "schema", "k", new Uint8Array([1]));
      expect(Number(indexes.count)).toBe(0);

      const meter = installSqlMeter(state.storage);
      ensurePackedBlobsTable(sql);
      expect(meter.detail()).toHaveLength(0);
    });

    const second = freshDoStub("packed-probe");
    await runInDurableObject(second, async (_instance, state) => {
      const sql = state.storage.sql;
      // Simulate a cold DB that already has the table from an earlier deploy.
      sql.exec(PACKED_BLOBS_TABLE_SQL);
      const meter = installSqlMeter(state.storage);
      ensurePackedBlobsTable(sql);
      expect(meter.detail()).toHaveLength(1);
      expect(meter.detail()[0]!.query).toBe("SELECT 1 FROM tock_packed_blobs LIMIT 1");
      expect(meter.rowsWritten()).toBe(0);
      ensurePackedBlobsTable(sql);
      expect(meter.detail()).toHaveLength(1);
    });
  });
});
