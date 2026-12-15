import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { ChatUpdate } from "@kiko/protocol";
import type { TockDO } from "../src/do/index.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import {
  CHAT_RING_NAMESPACE,
  ChatLog,
  layerWith as chatLogRingLayer,
  loadChatRingSnapshot,
  packChatRingSnapshot,
  type ChatRingSnapshot,
} from "../src/runtime/ChatLog.js";
import { ensurePackedBlobsTable } from "../src/storage/PackedBlobStore.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { runtimeFor, syncView } from "./support/domain.js";

const testEnv = env as unknown as Env;

const freshDo = (prefix: string) =>
  testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${prefix}-${crypto.randomUUID()}@test`),
  ) as DurableObjectStub<TockDO>;

type SqlMeter = {
  rowsWritten: () => number;
  rowsRead: () => number;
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
    rowsWritten: () => held.reduce((sum, item) => sum + item.cursor.rowsWritten, 0),
    rowsRead: () => held.reduce((sum, item) => sum + item.cursor.rowsRead, 0),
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

const journal = (state: DurableObjectState) => {
  const domain = runtimeFor(state);
  return syncView(domain, domain.runSync(ChatLog));
};

const ringRuntime = (state: DurableObjectState) => {
  const layer = chatLogRingLayer({ ring: true }).pipe(
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(
      Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql: state.storage.sql })),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  const log = runtime.runSync(ChatLog);
  return { runtime, log };
};

describe("ChatLog packed chat ring", () => {
  it("costs exactly 100 event writes plus the 2-row cold stream insert for 100 appends", async () => {
    await runInDurableObject(freshDo("chatlog-ring-100"), async (_instance, state) => {
      const log = journal(state);
      const meter = installSqlMeter(state.storage);
      meter.reset();

      for (let i = 0; i < 100; i += 1) log.append("s", { live: null });

      // Workerd bills the cold tock_chat_streams insert as 2 rows (rowid table + PK index);
      // each event insert is exactly 1 row, and no prune/floor write happens below the cap.
      expect(meter.rowsWritten()).toBe(102);
      expect(meter.rowsRead()).toBe(0);
      const detail = meter.detail();
      expect(detail.filter((entry) => entry.written > 0)).toHaveLength(101);
      expect(detail.some((entry) => /tock_chat_streams SET floor/.test(entry.query))).toBe(false);
    });
  });

  it("defers legacy event pruning until past 512 events and prunes in 32-event batches", async () => {
    await runInDurableObject(freshDo("chatlog-prune-batch"), async (_instance, state) => {
      const log = journal(state);
      for (let i = 0; i < 513; i += 1) log.append("s", { live: null });
      const countAt513 = state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM tock_chat_events WHERE session_id = ?", "s")
        .one().n;
      expect(countAt513).toBe(513);

      for (let i = 513; i < 544; i += 1) log.append("s", { live: null });
      const remaining = log.after("s", 0, 1_000);
      expect(remaining).toHaveLength(512);
      expect(remaining[0]!.seq).toBe(33);
      expect(remaining.at(-1)!.seq).toBe(544);
      const floor = state.storage.sql
        .exec<{ floor: number }>("SELECT floor FROM tock_chat_streams WHERE session_id = ?", "s")
        .one().floor;
      expect(Number(floor)).toBe(32);
    });
  });

  it("round-trips a packed ring snapshot with exactly 1 row write and 1 load row read", async () => {
    await runInDurableObject(freshDo("chatlog-ring-roundtrip"), async (_instance, state) => {
      const sql = state.storage.sql;
      ensurePackedBlobsTable(sql);
      const events: ChatUpdate[] = Array.from({ length: 600 }, (_, index) => ({
        type: "update" as const,
        seq: index + 1,
        live: null,
      }));
      const snapshot: ChatRingSnapshot = { seq: 600, sentEntry: "entry-600", events };
      const meter = installSqlMeter(state.storage);

      meter.reset();
      const packed = await packChatRingSnapshot(sql, "session-ring", snapshot, { now: 1234 });
      expect(packed).toEqual({ ok: true, version: 1 });
      expect(meter.rowsWritten()).toBe(1);
      // The single UPSERT statement probes the conflict key (1 row read) and writes 1 row.
      expect(meter.rowsRead()).toBe(1);
      expect(meter.detail()).toHaveLength(1);
      expect(meter.detail()[0]!.written).toBe(1);

      meter.reset();
      const loaded = await loadChatRingSnapshot(sql, "session-ring");
      expect(meter.rowsWritten()).toBe(0);
      expect(meter.rowsRead()).toBe(1);
      expect(meter.detail()).toHaveLength(1);
      expect(loaded).toBeDefined();
      expect(loaded!.seq).toBe(600);
      expect(loaded!.sentEntry).toBe("entry-600");
      expect(loaded!.events).toHaveLength(512);
      expect(loaded!.events[0]!.seq).toBe(89);
      expect(loaded!.events.at(-1)!.seq).toBe(600);

      const row = sql
        .exec<{ ns: string; k: string; ver: number; b1: ArrayBuffer | null }>(
          "SELECT ns, k, ver, b1 FROM tock_packed_blobs WHERE ns = ? AND k = ?",
          CHAT_RING_NAMESPACE,
          "session-ring",
        )
        .one();
      expect(row.ns).toBe("chat_ring");
      expect(row.k).toBe("session-ring");
      expect(Number(row.ver)).toBe(1);
      expect(row.b1).toBeNull();
      expect(
        sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM tock_chat_events WHERE session_id = ?",
            "session-ring",
          )
          .one().n,
      ).toBe(0);
    });
  });

  it("ring mode writes only the 1-row packed blob per append and restores after restart", async () => {
    await runInDurableObject(freshDo("chatlog-ring-mode"), async (_instance, state) => {
      const sql = state.storage.sql;
      ensurePackedBlobsTable(sql);
      const meter = installSqlMeter(state.storage);
      const first = ringRuntime(state);

      meter.reset();
      await first.runtime.runPromise(appendMany(first.log, "s", 100));
      await first.runtime.runPromise(first.log.markSent("s", "entry-100"));

      const ringRow = sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM tock_packed_blobs WHERE ns = ? AND k = ?",
          CHAT_RING_NAMESPACE,
          "s",
        )
        .one().n;
      expect(ringRow).toBe(1);
      expect(
        sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM tock_chat_events WHERE session_id = ?",
            "s",
          )
          .one().n,
      ).toBe(0);
      expect(
        meter
          .detail()
          .some((entry) => entry.query.includes("tock_chat_events") && entry.written > 0),
      ).toBe(false);
      // 2-row cold stream insert + 100 ring upserts + 1 markSent ring upsert; each upsert
      // probes the conflict key (1 read) and the initial ring load misses once (1 read).
      expect(meter.rowsWritten()).toBe(103);
      expect(meter.rowsRead()).toBe(102);

      const restarted = ringRuntime(state);
      const stream = await restarted.runtime.runPromise(restarted.log.stream("s"));
      expect(stream.seq).toBe(100);
      expect(stream.sentEntry).toBe("entry-100");
      const updates = await restarted.runtime.runPromise(restarted.log.after("s", 0));
      expect(updates).toHaveLength(100);
      expect(updates.map((update) => update.seq)).toEqual(
        Array.from({ length: 100 }, (_, index) => index + 1),
      );
      await restarted.runtime.dispose();
      await first.runtime.dispose();
    });
  });
});

const appendMany = (log: ChatLog["Service"], sessionId: string, count: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < count; i += 1) {
      yield* log.append(sessionId, { live: null });
    }
  });
