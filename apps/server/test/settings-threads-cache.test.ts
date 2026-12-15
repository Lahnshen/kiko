import { env, runInDurableObject } from "cloudflare:test";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vitest";
import {
  MAX_SESSION_THREAD_MAP_ENTRIES,
  Threads,
} from "../src/channels/Threads.js";
import type { TockDO } from "../src/do/index.js";
import { Settings } from "../src/storage/Settings.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

interface SqlMeter {
  readonly queries: () => readonly { query: string; rowsRead: number; rowsWritten: number }[];
  readonly rowsRead: () => number;
  readonly rowsWritten: () => number;
  readonly reset: () => void;
}

/** Records every SQLite statement and the cursor's billed rows. */
function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let calls: {
    query: string;
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  }[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    calls.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    queries: () =>
      calls.map(({ query, cursor }) => ({
        query,
        rowsRead: cursor.rowsRead,
        rowsWritten: cursor.rowsWritten,
      })),
    rowsRead: () => calls.reduce((sum, { cursor }) => sum + cursor.rowsRead, 0),
    rowsWritten: () => calls.reduce((sum, { cursor }) => sum + cursor.rowsWritten, 0),
    reset: () => {
      calls = [];
    },
  };
}

const stubFor = (name: string) =>
  testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${name}-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;

const threadQueries = (meter: SqlMeter) =>
  meter.queries().filter(({ query }) => query.includes("FROM tock_threads"));

describe("Settings and Threads in-memory read caches", () => {
  it("serves repeat Settings.get from memory, skips no-op updates, and updates the cache on real mutations", async () => {
    const stub = stubFor("settings-cache");
    await runInDurableObject(stub, async (_instance, state) => {
      const events: Array<[string, unknown]> = [];
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv, events }));
      const settings = domain.runSync(Settings);
      const meter = installSqlMeter(state.storage);
      meter.reset();

      const first = await domain.runPromise(settings.get());
      expect(
        meter.queries().filter(({ query }) => query.includes("tock_settings")),
      ).toHaveLength(1);
      expect(meter.rowsRead()).toBeGreaterThan(0);

      meter.reset();
      const second = await domain.runPromise(settings.get());
      const third = await domain.runPromise(settings.get());
      expect(second).toEqual(first);
      expect(third).toEqual(first);
      expect(second).not.toBe(first);
      expect(meter.queries()).toEqual([]);
      expect(meter.rowsRead()).toBe(0);

      // Mutating the returned value must not corrupt the cached row.
      second.model = "mutated/model";
      second.maxSubagents = 9;
      expect(await domain.runPromise(settings.get())).toEqual(first);

      events.length = 0;
      meter.reset();
      const noop = await domain.runPromise(
        settings.update({
          maxSubagents: first.maxSubagents,
          model: first.model,
          backgroundModel: first.backgroundModel,
          timezone: ` ${first.timezone} `,
          proactiveHeartbeat: first.proactiveHeartbeat,
          quietHoursStart: first.quietHoursStart,
          quietHoursEnd: first.quietHoursEnd,
          morningBriefTime: first.morningBriefTime,
          memoryPaused: first.memoryPaused,
        }),
      );
      expect(noop).toEqual(first);
      expect(noop).not.toBe(first);
      expect(meter.queries().filter(({ query }) => /^UPDATE\b/i.test(query))).toEqual([]);
      expect(meter.queries()).toEqual([]);
      expect(meter.rowsWritten()).toBe(0);
      expect(events).toEqual([]);

      events.length = 0;
      meter.reset();
      const updated = await domain.runPromise(
        settings.update({
          timezone: " Asia/Tokyo ",
          maxSubagents: 5,
          morningBriefTime: " 06:45 ",
          memoryPaused: true,
        }),
      );
      expect(updated).toMatchObject({
        timezone: "Asia/Tokyo",
        maxSubagents: 5,
        morningBriefTime: "06:45",
        memoryPaused: true,
      });
      expect(updated.updatedAt).toBeGreaterThanOrEqual(first.updatedAt);
      expect(
        meter.queries().filter(({ query }) => /^UPDATE tock_settings/i.test(query)),
      ).toHaveLength(1);
      expect(events.filter(([name]) => name === "domain.changed")).toHaveLength(1);

      meter.reset();
      expect(await domain.runPromise(settings.get())).toEqual(updated);
      expect(meter.queries()).toEqual([]);

      meter.reset();
      const normalizedNoop = await domain.runPromise(
        settings.update({
          timezone: " Asia/Tokyo ",
          maxSubagents: 5,
          morningBriefTime: "06:45",
          memoryPaused: true,
        }),
      );
      expect(normalizedNoop).toEqual(updated);
      expect(meter.queries()).toEqual([]);
      expect(meter.rowsWritten()).toBe(0);

      const refused = await domain.runPromiseExit(
        settings.update({ timezone: "Mars/Olympus" }),
      );
      expect(Exit.isFailure(refused)).toBe(true);
      meter.reset();
      expect(await domain.runPromise(settings.get())).toEqual(updated);
      expect(meter.queries()).toEqual([]);

      await domain.dispose();
    });
  });

  it("caches both mapping directions and invalidates on bind, rebind, remove, rename and archive", async () => {
    const stub = stubFor("threads-cache");
    await runInDurableObject(stub, async (_instance, state) => {
      // Seed through a separate instance so the tested service starts cold.
      const seeder = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const seedThreads = seeder.runSync(Threads);
      await seeder.runPromise(seedThreads.bind("chat-a", "sess-a"));
      await seeder.runPromise(seedThreads.bind("chat-b", "sess-b"));
      await seeder.dispose();

      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const threads = domain.runSync(Threads);
      const meter = installSqlMeter(state.storage);
      meter.reset();

      // Cold session -> thread lookup reads once, then repeats are pure cache hits.
      expect(await domain.runPromise(threads.threadOfSession("sess-a"))).toBe("chat-a");
      expect(threadQueries(meter)).toHaveLength(1);
      expect(meter.rowsRead()).toBeGreaterThan(0);
      meter.reset();
      expect(await domain.runPromise(threads.threadOfSession("sess-a"))).toBe("chat-a");
      expect(await domain.runPromise(threads.session("chat-a"))).toBe("sess-a");
      expect(meter.queries()).toEqual([]);
      expect(meter.rowsRead()).toBe(0);

      // Cold thread -> session lookup reads once, and populates the reverse mapping too.
      meter.reset();
      expect(await domain.runPromise(threads.session("chat-b"))).toBe("sess-b");
      expect(threadQueries(meter)).toHaveLength(1);
      expect(meter.rowsRead()).toBeGreaterThan(0);
      meter.reset();
      expect(await domain.runPromise(threads.session("chat-b"))).toBe("sess-b");
      expect(await domain.runPromise(threads.threadOfSession("sess-b"))).toBe("chat-b");
      expect(meter.queries()).toEqual([]);

      // create / bind
      await domain.runPromise(threads.bind("chat-c", "sess-c"));
      meter.reset();
      expect(await domain.runPromise(threads.threadOfSession("sess-c"))).toBe("chat-c");
      expect(await domain.runPromise(threads.session("chat-c"))).toBe("sess-c");
      expect(meter.queries()).toEqual([]);

      // bindSubagent
      await domain.runPromise(threads.bindSubagent("chat-sub", "sess-sub", "chat-a", "Child"));
      meter.reset();
      expect(await domain.runPromise(threads.threadOfSession("sess-sub"))).toBe("chat-sub");
      expect(await domain.runPromise(threads.session("chat-sub"))).toBe("sess-sub");
      expect(meter.queries()).toEqual([]);

      // rebind replaces both directions immediately and drops the old session mapping.
      await domain.runPromise(threads.rebind("chat-c", "sess-c2"));
      meter.reset();
      expect(await domain.runPromise(threads.threadOfSession("sess-c2"))).toBe("chat-c");
      expect(await domain.runPromise(threads.session("chat-c"))).toBe("sess-c2");
      expect(meter.queries()).toEqual([]);
      expect(await domain.runPromise(threads.threadOfSession("sess-c"))).toBeUndefined();
      expect(threadQueries(meter).length).toBeGreaterThan(0);

      // remove invalidates both directions immediately.
      await domain.runPromise(threads.remove("chat-c"));
      meter.reset();
      expect(await domain.runPromise(threads.session("chat-c"))).toBeUndefined();
      expect(await domain.runPromise(threads.threadOfSession("sess-c2"))).toBeUndefined();
      expect(threadQueries(meter).length).toBeGreaterThanOrEqual(2);

      // rename and archive keep the mappings valid without stale reads.
      await domain.runPromise(threads.bind("chat-d", "sess-d"));
      await domain.runPromise(threads.update("chat-d", { title: "Renamed" }));
      await domain.runPromise(threads.update("chat-d", { archived: true }));
      meter.reset();
      expect(await domain.runPromise(threads.threadOfSession("sess-d"))).toBe("chat-d");
      expect(await domain.runPromise(threads.session("chat-d"))).toBe("sess-d");
      expect(meter.queries()).toEqual([]);

      await domain.dispose();
    });
  });

  it("bounds the bidirectional mapping cache to 512 LRU entries", async () => {
    const stub = stubFor("threads-cache-bound");
    await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const threads = domain.runSync(Threads);
      const meter = installSqlMeter(state.storage);
      const rawSql = state.storage.sql;
      const total = MAX_SESSION_THREAD_MAP_ENTRIES + 80;
      for (let i = 0; i < total; i++) {
        rawSql.exec(
          "INSERT INTO tock_threads (id, session, created_at) VALUES (?, ?, ?)",
          `chat-bound-${i}`,
          `sess-bound-${i}`,
          i + 1,
        );
      }
      meter.reset();

      for (let i = 0; i < total; i++) {
        expect(await domain.runPromise(threads.threadOfSession(`sess-bound-${i}`))).toBe(
          `chat-bound-${i}`,
        );
      }
      expect(threadQueries(meter)).toHaveLength(total);

      // The newest 512 pairs stay cached; the oldest ones were evicted.
      meter.reset();
      expect(
        await domain.runPromise(
          threads.threadOfSession(`sess-bound-${total - 1}`),
        ),
      ).toBe(`chat-bound-${total - 1}`);
      expect(
        await domain.runPromise(threads.session(`chat-bound-${total - 1}`)),
      ).toBe(`sess-bound-${total - 1}`);
      expect(meter.queries()).toEqual([]);

      expect(
        await domain.runPromise(threads.threadOfSession("sess-bound-0")),
      ).toBe("chat-bound-0");
      expect(threadQueries(meter)).toHaveLength(1);
      meter.reset();
      expect(
        await domain.runPromise(threads.session("chat-bound-0")),
      ).toBe("sess-bound-0");
      expect(meter.queries()).toEqual([]);

      await domain.dispose();
    });
  });

  it("does not leak cached settings or thread mappings across storage.deleteAll()", async () => {
    const stub = stubFor("settings-threads-reset");
    await runInDurableObject(stub, async (_instance, state) => {
      const before = makeDomainRuntime(
        testSeed({
          ctx: state,
          env: { ...testEnv, DEFAULT_TIMEZONE: "UTC" },
        }),
      );
      const settings = before.runSync(Settings);
      const threads = before.runSync(Threads);
      expect((await before.runPromise(settings.get())).timezone).toBe("UTC");
      await before.runPromise(settings.update({ timezone: "Asia/Tokyo", maxSubagents: 7 }));
      await before.runPromise(threads.bind("chat-old", "sess-old"));
      expect(await before.runPromise(threads.threadOfSession("sess-old"))).toBe("chat-old");
      await before.dispose();

      await state.storage.deleteAll();

      // A fresh service over the reset storage seeds from the deployment default, never the old cache.
      const after = makeDomainRuntime(
        testSeed({
          ctx: state,
          env: { ...testEnv, DEFAULT_TIMEZONE: "Australia/Sydney" },
        }),
      );
      const afterSettings = after.runSync(Settings);
      const afterThreads = after.runSync(Threads);
      expect(await after.runPromise(afterSettings.get())).toMatchObject({
        timezone: "Australia/Sydney",
        maxSubagents: 3,
        model: null,
      });
      expect(await after.runPromise(afterThreads.threadOfSession("sess-old"))).toBeUndefined();
      expect(await after.runPromise(afterThreads.session("chat-old"))).toBeUndefined();
      await after.dispose();
    });
  });

  it("keeps caches isolated between separate Durable Object instances", async () => {
    const first = stubFor("settings-threads-isolated-a");
    const second = stubFor("settings-threads-isolated-b");

    const firstValues = await runInDurableObject(first, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const settings = domain.runSync(Settings);
      const threads = domain.runSync(Threads);
      await domain.runPromise(settings.update({ timezone: "Asia/Tokyo" }));
      await domain.runPromise(threads.bind("chat-shared", "sess-shared"));
      const values = {
        timezone: (await domain.runPromise(settings.get())).timezone,
        threadId: await domain.runPromise(threads.threadOfSession("sess-shared")),
      };
      await domain.dispose();
      return values;
    });

    const secondValues = await runInDurableObject(second, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const settings = domain.runSync(Settings);
      const threads = domain.runSync(Threads);
      await domain.runPromise(settings.update({ timezone: "Europe/London" }));
      await domain.runPromise(threads.bind("chat-other", "sess-shared"));
      const values = {
        timezone: (await domain.runPromise(settings.get())).timezone,
        threadId: await domain.runPromise(threads.threadOfSession("sess-shared")),
      };
      await domain.dispose();
      return values;
    });

    expect(firstValues).toEqual({ timezone: "Asia/Tokyo", threadId: "chat-shared" });
    expect(secondValues).toEqual({ timezone: "Europe/London", threadId: "chat-other" });
  });
});
