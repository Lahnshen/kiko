import { env as testEnv, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  APP_ORIGIN_META_KEY,
  BUILTINS_SYNC_META_KEY,
  HEARTBEAT_SESSION_META_KEY,
  clearMetaCache,
  heartbeatSessionId,
  persistAppOrigin,
  persistedAppOrigin,
  setMetaValue,
  setMetaValues,
  settledTurnMarker,
  syncedBuiltinsHash,
} from "../src/do/session-meta.js";
import type { WorkerEnv } from "../src/worker-env.js";

const env = testEnv as unknown as WorkerEnv;

type Meter = {
  queries: () => string[];
  rowsWritten: () => number;
  writeStatements: () => { query: string; rows: number }[];
  reset: () => void;
};

function installMeter(sql: SqlStorage): Meter {
  const original = sql.exec.bind(sql);
  let held: { query: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    held.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    queries: () => held.map((entry) => entry.query),
    rowsWritten: () => held.reduce((sum, entry) => sum + entry.cursor.rowsWritten, 0),
    writeStatements: () =>
      held
        .filter((entry) => entry.cursor.rowsWritten > 0)
        .map((entry) => ({ query: entry.query, rows: entry.cursor.rowsWritten })),
    reset: () => {
      held = [];
    },
  };
}

const metaStub = (owner: string) => env.TOCK_DO.get(env.TOCK_DO.idFromName(owner));

describe("packed session meta", () => {
  it("sets four meta keys in a batch with one SQLite row write", async () => {
    const stub = metaStub("session-meta-packed-batch@test");
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const meter = installMeter(sql);
      const changed = setMetaValues(sql, {
        [APP_ORIGIN_META_KEY]: "https://app.example",
        [HEARTBEAT_SESSION_META_KEY]: "41",
        [BUILTINS_SYNC_META_KEY]: "UTC|0|",
        "settled_turn:abc": "marker-1",
      });

      expect(changed).toBe(4);
      expect(meter.rowsWritten()).toBe(1);
      expect(meter.writeStatements()).toHaveLength(1);
      expect(meter.writeStatements()[0]!.query).toMatch(/^INSERT INTO tock_meta/);

      const rows = sql
        .exec<{ key: string }>(
          "SELECT key FROM tock_meta WHERE key IN ('__packed_meta__', 'app_origin', 'heartbeat_session_id', 'builtins_sync_hash', 'settled_turn:abc')",
        )
        .toArray();
      expect(rows).toEqual([{ key: "__packed_meta__" }]);

      const raw = sql
        .exec<{ value: string }>("SELECT value FROM tock_meta WHERE key = '__packed_meta__'")
        .toArray()[0]!.value;
      expect(JSON.parse(raw)).toEqual({
        app_origin: "https://app.example",
        heartbeat_session_id: "41",
        builtins_sync_hash: "UTC|0|",
        "settled_turn:abc": "marker-1",
      });
    });
  });

  it("executes zero writes when repeating an unchanged value", async () => {
    const stub = metaStub("session-meta-packed-noop@test");
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      setMetaValue(sql, HEARTBEAT_SESSION_META_KEY, "41");
      setMetaValues(sql, { [APP_ORIGIN_META_KEY]: "https://app.example", [BUILTINS_SYNC_META_KEY]: "hash" });

      const meter = installMeter(sql);
      setMetaValue(sql, HEARTBEAT_SESSION_META_KEY, "41");
      const changed = setMetaValues(sql, {
        [APP_ORIGIN_META_KEY]: "https://app.example",
        [BUILTINS_SYNC_META_KEY]: "hash",
      });

      expect(changed).toBe(0);
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.writeStatements()).toHaveLength(0);
      expect(heartbeatSessionId(sql)).toBe("41");
    });
  });

  it("serves warm reads from cache with zero SQLite queries", async () => {
    const stub = metaStub("session-meta-packed-warm@test");
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      setMetaValues(sql, {
        [APP_ORIGIN_META_KEY]: "https://app.example",
        [HEARTBEAT_SESSION_META_KEY]: "41",
        [BUILTINS_SYNC_META_KEY]: "hash",
        "settled_turn:abc": "marker",
      });
      clearMetaCache(sql);

      const meter = installMeter(sql);
      expect(persistedAppOrigin(sql)).toBe("https://app.example");
      expect(meter.queries()).toHaveLength(1);
      expect(meter.queries()[0]).toMatch(/^SELECT value FROM tock_meta WHERE key = \?$/);

      meter.reset();
      expect(persistedAppOrigin(sql)).toBe("https://app.example");
      expect(heartbeatSessionId(sql)).toBe("41");
      expect(syncedBuiltinsHash(sql)).toBe("hash");
      expect(settledTurnMarker(sql, "abc")).toBe("marker");
      expect(meter.queries()).toHaveLength(0);
    });
  });

  it("reads legacy individual rows transparently and migrates them cleanly on write", async () => {
    const stub = metaStub("session-meta-packed-legacy@test");
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO tock_meta (key, value) VALUES (?, ?)", APP_ORIGIN_META_KEY, "https://legacy.example");
      sql.exec("INSERT INTO tock_meta (key, value) VALUES (?, ?)", HEARTBEAT_SESSION_META_KEY, "77");
      clearMetaCache(sql);

      expect(persistedAppOrigin(sql)).toBe("https://legacy.example");
      expect(heartbeatSessionId(sql)).toBe("77");

      persistAppOrigin(sql, "https://new.example");

      expect(persistedAppOrigin(sql)).toBe("https://new.example");
      expect(sql.exec("SELECT value FROM tock_meta WHERE key = ?", APP_ORIGIN_META_KEY).toArray()).toEqual([]);
      // An untouched legacy row is neither deleted nor hidden by the packed write.
      expect(
        sql.exec<{ value: string }>("SELECT value FROM tock_meta WHERE key = ?", HEARTBEAT_SESSION_META_KEY).toArray(),
      ).toEqual([{ value: "77" }]);
      const packed = JSON.parse(
        sql.exec<{ value: string }>("SELECT value FROM tock_meta WHERE key = '__packed_meta__'").toArray()[0]!.value,
      ) as Record<string, string>;
      expect(packed).toEqual({ app_origin: "https://new.example" });

      // A cold cache still finds the remaining legacy row, and writing it migrates and removes it.
      clearMetaCache(sql);
      expect(heartbeatSessionId(sql)).toBe("77");
      setMetaValue(sql, HEARTBEAT_SESSION_META_KEY, "88");
      expect(heartbeatSessionId(sql)).toBe("88");
      expect(sql.exec("SELECT value FROM tock_meta WHERE key = ?", HEARTBEAT_SESSION_META_KEY).toArray()).toEqual([]);
    });
  });

  it("keeps edge_commit keys and oversized values in individual rows", async () => {
    const stub = metaStub("session-meta-packed-passthrough@test");
    await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const big = "x".repeat(4097);
      setMetaValue(sql, "edge_commit:turn-1", "count");
      setMetaValue(sql, "large_payload", big);

      expect(sql.exec("SELECT value FROM tock_meta WHERE key = '__packed_meta__'").toArray()).toEqual([]);
      expect(
        sql.exec<{ value: string }>("SELECT value FROM tock_meta WHERE key = ?", "edge_commit:turn-1").toArray(),
      ).toEqual([{ value: "count" }]);
      expect(
        sql.exec<{ value: string }>("SELECT value FROM tock_meta WHERE key = ?", "large_payload").toArray(),
      ).toEqual([{ value: big }]);

      const meter = installMeter(sql);
      const changed = setMetaValues(sql, { "edge_commit:turn-1": "count", large_payload: big });
      expect(changed).toBe(0);
      expect(meter.rowsWritten()).toBe(0);
    });
  });
});
