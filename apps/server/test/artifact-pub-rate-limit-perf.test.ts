import { env, runInDurableObject } from "cloudflare:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import {
  MAX_RATE_LIMIT_BUCKETS,
  RATE_LIMIT_PRUNE_INTERVAL_MS,
  makePublicationOps,
  rateLimitBucketCacheSize,
  type PublicSubmitRateLimitConfig,
} from "../src/storage/artifact-publications.js";
import { ensureArtifactTablesOnce } from "../src/storage/artifact-schema.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { manualClock } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

type QueryRecord = { query: string; rowsWritten: number };
type RecordingHandle = {
  readonly sql: SqlStorage;
  readonly records: QueryRecord[];
  readonly reset: () => void;
  readonly writes: () => QueryRecord[];
  readonly reads: () => QueryRecord[];
  readonly deletes: () => QueryRecord[];
};

function recordingHandle(base: SqlStorage): RecordingHandle {
  const original = base.exec.bind(base);
  const records: QueryRecord[] = [];
  const sql = {
    exec: (query: string, ...bindings: unknown[]) => {
      const cursor = original(query, ...bindings);
      records.push({ query: String(query).replace(/\s+/g, " ").trim(), rowsWritten: Number(cursor.rowsWritten) });
      return cursor;
    },
  } as unknown as SqlStorage;
  const writes = () => records.filter((r) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(r.query));
  return {
    sql,
    records,
    reset: () => {
      records.length = 0;
    },
    writes,
    reads: () => records.filter((r) => /^\s*SELECT\b/i.test(r.query)),
    deletes: () => records.filter((r) => /^\s*DELETE\b/i.test(r.query)),
  };
}

function opsFor(sql: SqlStorage) {
  return makePublicationOps({
    sql,
    artifacts: {} as never,
    listDatasets: () => Effect.succeed([]),
    nextId: () => Effect.succeed("pub_test"),
    nextSecret: () => Effect.succeed("secret"),
    appendEvent: () => Effect.succeed(1),
  });
}

function check(
  ops: ReturnType<typeof opsFor>,
  publicationId: string,
  clientIp: string,
  now: () => number,
  limits?: Partial<PublicSubmitRateLimitConfig>,
) {
  return Effect.runPromise(
    Effect.provideService(
      ops.checkPublicSubmitRateLimit(publicationId, clientIp, limits),
      Clock.Clock,
      manualClock(now),
    ),
  );
}

const withState = (body: (state: DurableObjectState) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`artifact-pub-rate-limit-perf-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(state));
};

describe("artifact public submit rate limiter fast path", () => {
  it("serves warm allowed checks with 1 INSERT and throttles DELETE to at most once per 60s", async () => {
    await withState(async (state) => {
      const baseSql = state.storage.sql;
      baseSql.exec(`CREATE TABLE IF NOT EXISTS tock_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      const handle = recordingHandle(baseSql);
      ensureArtifactTablesOnce(handle.sql);
      const ops = opsFor(handle.sql);

      let now = 5_000_000;
      const limits = { windowMs: 60_000, maxPerIp: 50, maxPerPublication: 100 };
      const pubId = "pub_warm_prune_throttle";

      // First (cold) allowed check hydrates buckets and runs the initial prune.
      expect(await check(ops, pubId, "192.0.2.1", () => now, limits)).toEqual({ allowed: true });
      handle.reset();

      // Warm allowed checks do only the batched INSERT, with no SELECT and no DELETE.
      for (let i = 0; i < 5; i++) {
        now += 1_000;
        expect(await check(ops, pubId, "192.0.2.1", () => now, limits)).toEqual({ allowed: true });
      }
      expect(handle.deletes()).toHaveLength(0);
      expect(handle.reads()).toHaveLength(0);
      expect(handle.writes()).toHaveLength(5);
      for (const record of handle.writes()) {
        expect(record.query).toMatch(/^INSERT INTO tock_artifact_pub_rate_limits/);
        expect(record.query.match(/\bINSERT\b/g)).toHaveLength(1);
      }

      // Still inside the 60s prune window: another warm check performs no DELETE.
      now += 10_000;
      expect(await check(ops, pubId, "192.0.2.1", () => now, limits)).toEqual({ allowed: true });
      expect(handle.deletes()).toHaveLength(0);

      // Once the 60s prune interval has elapsed, exactly one DELETE runs, then pruning is throttled again.
      now += RATE_LIMIT_PRUNE_INTERVAL_MS;
      handle.reset();
      expect(await check(ops, pubId, "192.0.2.1", () => now, limits)).toEqual({ allowed: true });
      expect(handle.deletes()).toHaveLength(1);
      handle.reset();
      expect(await check(ops, pubId, "192.0.2.1", () => now, limits)).toEqual({ allowed: true });
      expect(handle.deletes()).toHaveLength(0);
    });
  });

  it("executes 0 SQLite writes and 0 SQLite reads when warm requests are rejected with 429", async () => {
    await withState(async (state) => {
      const baseSql = state.storage.sql;
      baseSql.exec(`CREATE TABLE IF NOT EXISTS tock_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      const handle = recordingHandle(baseSql);
      ensureArtifactTablesOnce(handle.sql);
      const ops = opsFor(handle.sql);

      let now = 8_000_000;
      const limits = { windowMs: 120_000, maxPerIp: 2, maxPerPublication: 100 };
      const pubId = "pub_reject_zero_io";

      expect(await check(ops, pubId, "198.51.100.7", () => now, limits)).toEqual({ allowed: true });
      now += 1_000;
      expect(await check(ops, pubId, "198.51.100.7", () => now, limits)).toEqual({ allowed: true });

      // Warm rejection: no hydration needed, so neither reads nor writes occur.
      handle.reset();
      now += 1_000;
      const rejected = await check(ops, pubId, "198.51.100.7", () => now, limits);
      expect(rejected).toMatchObject({ allowed: false, scope: "ip" });
      expect(handle.records).toHaveLength(0);
      expect(handle.reads()).toHaveLength(0);
      expect(handle.writes()).toHaveLength(0);
      expect(handle.records.reduce((sum, r) => sum + r.rowsWritten, 0)).toBe(0);

      // Even after the prune interval has elapsed, a rejected request must not trigger the throttled DELETE.
      now += RATE_LIMIT_PRUNE_INTERVAL_MS;
      handle.reset();
      const rejectedAfterPruneDue = await check(ops, pubId, "198.51.100.7", () => now, limits);
      expect(rejectedAfterPruneDue).toMatchObject({ allowed: false, scope: "ip" });
      expect(handle.deletes()).toHaveLength(0);
      expect(handle.records).toHaveLength(0);
    });
  });

  it("hydrates persisted windows after a cold wake and enforces both IP and publication limits", async () => {
    await withState(async (state) => {
      const baseSql = state.storage.sql;
      baseSql.exec(`CREATE TABLE IF NOT EXISTS tock_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      const firstHandle = recordingHandle(baseSql);
      ensureArtifactTablesOnce(firstHandle.sql);
      const firstOps = opsFor(firstHandle.sql);
      const pubId = "pub_cold_wake_hydrate";
      let now = 12_000_000;

      // Per-IP limit of 5: persist 3 allowed requests before "hibernation".
      const ipLimits = { windowMs: 60_000, maxPerIp: 5, maxPerPublication: 100 };
      for (let i = 0; i < 3; i++) {
        expect(await check(firstOps, pubId, "203.0.113.9", () => now, ipLimits)).toEqual({ allowed: true });
      }

      // Cold wake: a brand-new SqlStorage handle has an empty WeakMap cache and must hydrate from SQLite.
      const secondHandle = recordingHandle(baseSql);
      ensureArtifactTablesOnce(secondHandle.sql);
      secondHandle.reset();
      const secondOps = opsFor(secondHandle.sql);

      // Two more requests are allowed (total 5), each hydrating once then warming.
      now += 1_000;
      expect(await check(secondOps, pubId, "203.0.113.9", () => now, ipLimits)).toEqual({ allowed: true });
      expect(secondHandle.reads().some((r) => /WHERE publication_id = \? AND bucket_key = \?/.test(r.query))).toBe(true);
      const readsAfterFirstWarm = secondHandle.reads().length;
      expect(await check(secondOps, pubId, "203.0.113.9", () => now, ipLimits)).toEqual({ allowed: true });
      expect(secondHandle.reads().length).toBe(readsAfterFirstWarm);

      // Sixth request is rejected from hydrated in-memory state with zero SQL.
      secondHandle.reset();
      now += 1_000;
      const rejected = await check(secondOps, pubId, "203.0.113.9", () => now, ipLimits);
      expect(rejected).toMatchObject({ allowed: false, scope: "ip" });
      expect(secondHandle.records).toHaveLength(0);

      // Publication limit of 4 across distinct IPs also survives a cold wake.
      const pubLimits = { windowMs: 60_000, maxPerIp: 100, maxPerPublication: 4 };
      const pubId2 = "pub_cold_wake_pub_limit";
      now += 10_000;
      for (let i = 0; i < 4; i++) {
        expect(await check(firstOps, pubId2, `203.0.113.${10 + i}`, () => now, pubLimits)).toEqual({ allowed: true });
      }

      const thirdHandle = recordingHandle(baseSql);
      ensureArtifactTablesOnce(thirdHandle.sql);
      thirdHandle.reset();
      const thirdOps = opsFor(thirdHandle.sql);
      const pubRejected = await check(thirdOps, pubId2, "203.0.113.99", () => now + 1_000, pubLimits);
      expect(pubRejected).toMatchObject({ allowed: false, scope: "publication" });
      // Hydration reads allowed the cold rejection, but it still performs zero writes.
      expect(thirdHandle.reads().length).toBeGreaterThan(0);
      expect(thirdHandle.writes()).toHaveLength(0);
    });
  });

  it("keeps the per-SqlStorage bucket cache bounded at MAX_RATE_LIMIT_BUCKETS with LRU eviction", async () => {
    await withState(async (state) => {
      const baseSql = state.storage.sql;
      baseSql.exec(`CREATE TABLE IF NOT EXISTS tock_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      const handle = recordingHandle(baseSql);
      ensureArtifactTablesOnce(handle.sql);
      const ops = opsFor(handle.sql);

      const now = 20_000_000;
      const limits = { windowMs: 60_000, maxPerIp: 1, maxPerPublication: 10_000 };
      const pubId = "pub_cache_bound";
      const totalBuckets = MAX_RATE_LIMIT_BUCKETS + 40;

      for (let i = 0; i < totalBuckets; i++) {
        expect(await check(ops, pubId, `10.20.${Math.floor(i / 250)}.${(i % 250) + 1}`, () => now, limits)).toEqual({
          allowed: true,
        });
      }
      expect(rateLimitBucketCacheSize(handle.sql)).toBeLessThanOrEqual(MAX_RATE_LIMIT_BUCKETS);
      expect(rateLimitBucketCacheSize(handle.sql)).toBe(MAX_RATE_LIMIT_BUCKETS);

      // The oldest IP bucket was evicted, so revisiting it rehydrates from SQLite and still rejects accurately.
      handle.reset();
      const rejected = await check(ops, pubId, "10.20.0.1", () => now + 1_000, limits);
      expect(rejected).toMatchObject({ allowed: false, scope: "ip" });
      expect(handle.reads().some((r) => /FROM tock_artifact_pub_rate_limits/.test(r.query))).toBe(true);
      expect(handle.writes()).toHaveLength(0);
      expect(rateLimitBucketCacheSize(handle.sql)).toBeLessThanOrEqual(MAX_RATE_LIMIT_BUCKETS);
    });
  });
});
