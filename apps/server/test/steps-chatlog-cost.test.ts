import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { ChatLog, layerWith as chatLogLayerWith } from "../src/runtime/ChatLog.js";
import { Steps, STEPS_PRUNE_SLACK } from "../src/runtime/Steps.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { manualClock, runtimeFor, syncView } from "./support/domain.js";

const testEnv = env as unknown as Env;

const freshDo = (prefix: string) =>
  testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${prefix}-${crypto.randomUUID()}@test`),
  ) as DurableObjectStub<TockDO>;

type SqlMeter = {
  readonly rowsRead: () => number;
  readonly rowsWritten: () => number;
  readonly queries: () => string[];
  readonly reset: () => void;
};

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let held: Array<{
    readonly query: string;
    readonly cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  }> = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    held.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    rowsRead: () => held.reduce((sum, item) => sum + item.cursor.rowsRead, 0),
    rowsWritten: () => held.reduce((sum, item) => sum + item.cursor.rowsWritten, 0),
    queries: () => held.map((item) => item.query),
    reset: () => {
      held = [];
    },
  };
}

const ringRuntime = (state: DurableObjectState) => {
  const layer = chatLogLayerWith({ ring: true }).pipe(
    Layer.provide(SecureRandom.layerWebCrypto),
    Layer.provide(
      Layer.succeed(DoStorage, DoStorage.of({ storage: state.storage, sql: state.storage.sql })),
    ),
  );
  const runtime = ManagedRuntime.make(layer);
  return { runtime, log: runtime.runSync(ChatLog) };
};

const feedTurn = (
  log: ReturnType<typeof syncView<Steps["Service"]>>,
  session: string,
  turn: number,
  now: (time: number) => void,
) => {
  now(1_000 + turn * 100);
  log.observe(session, {
    run: {},
    generation: { message: { timestamp: turn, content: [{ type: "thinking" }] } },
  });
  now(1_050 + turn * 100);
  log.observe(session, undefined);
};

describe("NC-12 Steps retirement threshold", () => {
  it("batches prune DELETE statements once over cap instead of running one per insert", async () => {
    await runInDurableObject(freshDo("nc12-steps-batch"), async (_instance, state) => {
      let clock = 1_000;
      const domain = runtimeFor(state);
      const log = syncView(domain, domain.runSync(Steps), manualClock(() => clock));
      const meter = installSqlMeter(state.storage);
      const setClock = (time: number) => {
        clock = time;
      };

      for (let turn = 1; turn <= 100; turn += 1) feedTurn(log, "s", turn, setClock);
      expect(
        meter.queries().filter((query) => /^DELETE FROM tock_turn_steps/i.test(query)),
      ).toHaveLength(0);

      meter.reset();
      const overCapInserts = 120;
      for (let turn = 101; turn <= 100 + overCapInserts; turn += 1) {
        feedTurn(log, "s", turn, setClock);
      }
      const deletes = meter
        .queries()
        .filter((query) => /^DELETE FROM tock_turn_steps/i.test(query));
      expect(deletes.length).toBeGreaterThan(0);
      expect(deletes.length).toBeLessThanOrEqual(
        Math.ceil(overCapInserts / STEPS_PRUNE_SLACK) + 1,
      );

      const count = Number(
        state.storage.sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM tock_turn_steps WHERE session = ?",
            "s",
          )
          .one().n,
      );
      expect(count).toBeGreaterThanOrEqual(100);
      expect(count).toBeLessThanOrEqual(100 + STEPS_PRUNE_SLACK);
      const hasNewest = state.storage.sql
        .exec("SELECT 1 FROM tock_turn_steps WHERE session = ? AND turn_id = ?", "s", "220:message")
        .toArray();
      expect(hasNewest).toHaveLength(1);
      const hasOldest = state.storage.sql
        .exec("SELECT 1 FROM tock_turn_steps WHERE session = ? AND turn_id = ?", "s", "1:message")
        .toArray();
      expect(hasOldest).toHaveLength(0);
    });
  });

  it("skips empty step batches with zero SQLite writes and honors explicit prune()", async () => {
    await runInDurableObject(freshDo("nc12-steps-empty-prune"), async (_instance, state) => {
      let clock = 1_000;
      const domain = runtimeFor(state);
      const log = syncView(domain, domain.runSync(Steps), manualClock(() => clock));
      const meter = installSqlMeter(state.storage);
      const setClock = (time: number) => {
        clock = time;
      };

      meter.reset();
      for (let i = 0; i < 20; i += 1) {
        log.observe("empty", { run: {} });
        log.observe("empty", undefined);
      }
      expect(meter.queries()).toEqual([]);
      expect(meter.rowsWritten()).toBe(0);

      for (let turn = 1; turn <= 105; turn += 1) feedTurn(log, "s", turn, setClock);
      const before = Number(
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_turn_steps WHERE session = ?", "s")
          .one().n,
      );
      expect(before).toBeGreaterThan(100);
      meter.reset();
      log.prune("s");
      expect(
        meter.queries().filter((query) => /^DELETE FROM tock_turn_steps/i.test(query)).length,
      ).toBeGreaterThan(0);
      const after = Number(
        state.storage.sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM tock_turn_steps WHERE session = ?", "s")
          .one().n,
      );
      expect(after).toBe(100);
    });
  });
});

describe("NC-12 ChatLog cache & write cost", () => {
  it("serves warm ring appends with 0 SQLite reads and exactly 1 write each", async () => {
    await runInDurableObject(freshDo("nc12-chatlog-warm-append"), async (_instance, state) => {
      const { runtime, log } = ringRuntime(state);
      await runtime.runPromise(
        Effect.gen(function* () {
          yield* log.append("s", { live: null });
          yield* log.after("s", 0);
        }),
      );
      const meter = installSqlMeter(state.storage);
      meter.reset();
      await runtime.runPromise(
        Effect.gen(function* () {
          for (let i = 0; i < 25; i += 1) yield* log.append("s", { live: null });
        }),
      );
      expect(meter.rowsRead()).toBe(0);
      expect(meter.rowsWritten()).toBe(25);
      expect(meter.queries().every((query) => /^INSERT OR REPLACE INTO tock_packed_blobs/i.test(query))).toBe(true);
      await runtime.dispose();
    });
  });

  it("serves warm ring reads with 0 SQLite reads and skips empty patches with 0 writes", async () => {
    await runInDurableObject(freshDo("nc12-chatlog-warm-read"), async (_instance, state) => {
      const { runtime, log } = ringRuntime(state);
      await runtime.runPromise(
        Effect.gen(function* () {
          yield* log.append("s", { live: null });
          yield* log.append("s", { live: null });
        }),
      );
      const meter = installSqlMeter(state.storage);
      meter.reset();
      await runtime.runPromise(
        Effect.gen(function* () {
          for (let i = 0; i < 10; i += 1) {
            const updates = yield* log.after("s", 0);
            expect(updates.map((update) => update.seq)).toEqual([1, 2]);
          }
        }),
      );
      expect(meter.queries()).toEqual([]);

      meter.reset();
      await runtime.runPromise(
        Effect.gen(function* () {
          const noop = yield* log.append("s", {});
          expect(noop.seq).toBe(2);
          const undefinedOnly = yield* log.append("s", { live: undefined } as never);
          expect(undefinedOnly.seq).toBe(2);
          const cold = yield* log.append("cold", {});
          expect(cold.seq).toBe(0);
        }),
      );
      expect(meter.queries()).toEqual([]);
      expect(meter.rowsWritten()).toBe(0);
      await runtime.dispose();
    });
  });

  it("bounds the ring cache to 16 sessions and supports evictCache", async () => {
    await runInDurableObject(freshDo("nc12-chatlog-cache-bound"), async (_instance, state) => {
      const { runtime, log } = ringRuntime(state);
      await runtime.runPromise(
        Effect.gen(function* () {
          for (let i = 0; i < 20; i += 1) {
            yield* log.append(`s${i}`, { live: null });
          }
        }),
      );
      const meter = installSqlMeter(state.storage);
      meter.reset();
      await runtime.runPromise(log.after("s0", 0));
      expect(meter.rowsRead()).toBeGreaterThan(0);
      meter.reset();
      await runtime.runPromise(log.after("s19", 0));
      expect(meter.rowsRead()).toBe(0);

      expect(log.evictCache(0)).toBeGreaterThan(0);
      meter.reset();
      await runtime.runPromise(log.after("s18", 0));
      expect(meter.rowsRead()).toBeGreaterThan(0);
      meter.reset();
      await runtime.runPromise(log.after("s18", 0));
      expect(meter.rowsRead()).toBe(0);
      log.clearCache();
      await runtime.dispose();
    });
  });
});
