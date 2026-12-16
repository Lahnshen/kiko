import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  createIsolateMemoryBudget,
  DEFAULT_ISOLATE_MEMORY_BUDGET_BYTES,
  IsolateMemoryBudget,
  layer,
  layerWith,
  MIN_ISOLATE_MEMORY_BUDGET_BYTES,
  type MemoryConsumer,
} from "../src/platform/IsolateMemoryBudget.js";

const MiB = 1024 * 1024;

describe("IsolateMemoryBudget", () => {
  it("exports an 80 MiB default budget inside Cloudflare's 128 MB isolate and an 8 MiB floor", () => {
    expect(DEFAULT_ISOLATE_MEMORY_BUDGET_BYTES).toBe(80 * 1024 * 1024);
    expect(MIN_ISOLATE_MEMORY_BUDGET_BYTES).toBe(8 * 1024 * 1024);

    const defaults = createIsolateMemoryBudget();
    expect(defaults.snapshot()).toEqual({
      budgetBytes: 80 * 1024 * 1024,
      totalBytes: 0,
      headroomBytes: 80 * 1024 * 1024,
      consumers: [],
      totalEvictions: 0,
      totalBytesEvicted: 0,
    });

    expect(createIsolateMemoryBudget({ budgetBytes: 1024 }).snapshot().budgetBytes).toBe(1024);
    expect(createIsolateMemoryBudget({ budgetBytes: Number.NaN }).snapshot().budgetBytes).toBe(
      DEFAULT_ISOLATE_MEMORY_BUDGET_BYTES,
    );
  });

  it("tracks registered consumers, updates replacements cleanly, and unregisters", () => {
    const budget = createIsolateMemoryBudget({ budgetBytes: 100 });
    let firstBytes = 10;
    const unregisterFirst = budget.register({
      name: "cache",
      priority: 10,
      measure: () => firstBytes,
    });
    expect(budget.totalBytes()).toBe(10);
    expect(budget.snapshot().consumers).toEqual([{ name: "cache", priority: 10, bytes: 10 }]);

    const second: MemoryConsumer = {
      name: "cache",
      priority: 50,
      measure: () => 25,
    };
    const unregisterSecond = budget.register(second);
    expect(budget.totalBytes()).toBe(25);
    expect(budget.snapshot().consumers).toEqual([{ name: "cache", priority: 50, bytes: 25 }]);

    // Stale unregister from the replaced registration must be a no-op.
    unregisterFirst();
    expect(budget.totalBytes()).toBe(25);
    expect(budget.snapshot().consumers).toEqual([{ name: "cache", priority: 50, bytes: 25 }]);

    unregisterSecond();
    unregisterSecond();
    expect(budget.totalBytes()).toBe(0);
    expect(budget.snapshot().consumers).toEqual([]);
  });

  it("clamps negative/NaN measurements and swallows throwing consumers", () => {
    const budget = createIsolateMemoryBudget({ budgetBytes: 100 });
    budget.register({ name: "negative", priority: 1, measure: () => -50 });
    budget.register({ name: "nan", priority: 1, measure: () => Number.NaN });
    budget.register({ name: "infinite", priority: 1, measure: () => Number.POSITIVE_INFINITY });
    budget.register({
      name: "throws",
      priority: 1,
      measure: () => {
        throw new Error("measure failed");
      },
    });
    budget.register({ name: "valid", priority: 1, measure: () => 30 });

    expect(budget.totalBytes()).toBe(30);
    const snap = budget.snapshot();
    expect(snap.totalBytes).toBe(30);
    expect(snap.headroomBytes).toBe(70);
    expect(snap.consumers).toEqual([
      { name: "negative", priority: 1, bytes: 0 },
      { name: "nan", priority: 1, bytes: 0 },
      { name: "infinite", priority: 1, bytes: 0 },
      { name: "throws", priority: 1, bytes: 0 },
      { name: "valid", priority: 1, bytes: 30 },
    ]);
  });

  it("grants headroom immediately without evicting when already within budget", () => {
    const budget = createIsolateMemoryBudget({ budgetBytes: 100 });
    const calls: number[] = [];
    budget.register({
      name: "warm",
      priority: 100,
      measure: () => 40,
      evict: (target) => {
        calls.push(target);
        return 40;
      },
    });

    expect(budget.requestHeadroom(60)).toEqual({ granted: true, freedBytes: 0, totalBytes: 40 });
    expect(budget.requestHeadroom(0)).toEqual({ granted: true, freedBytes: 0, totalBytes: 40 });
    expect(calls).toEqual([]);
    expect(budget.snapshot()).toMatchObject({ totalEvictions: 0, totalBytesEvicted: 0 });
  });

  it("evicts consumers in descending priority order and stops as soon as headroom is satisfied", () => {
    const budget = createIsolateMemoryBudget({ budgetBytes: 100 });
    let cold = 40;
    let warm = 30;
    let hot = 20;
    const order: Array<{ name: string; target: number }> = [];

    budget.register({
      name: "hot",
      priority: 10,
      measure: () => hot,
      evict: (target) => {
        order.push({ name: "hot", target });
        const freed = Math.min(hot, target);
        hot -= freed;
        return freed;
      },
    });
    budget.register({
      name: "cold",
      priority: 100,
      measure: () => cold,
      evict: (target) => {
        order.push({ name: "cold", target });
        const freed = Math.min(cold, target);
        cold -= freed;
        return freed;
      },
    });
    budget.register({
      name: "warm",
      priority: 50,
      measure: () => warm,
      evict: (target) => {
        order.push({ name: "warm", target });
        const freed = Math.min(warm, target);
        warm -= freed;
        return freed;
      },
    });

    // 90 used + 30 needed = 120, so 20 bytes must be freed from the priority-100 cache only.
    expect(budget.requestHeadroom(30)).toEqual({ granted: true, freedBytes: 20, totalBytes: 70 });
    expect(order).toEqual([{ name: "cold", target: 20 }]);
    expect(budget.snapshot()).toMatchObject({
      budgetBytes: 100,
      totalBytes: 70,
      headroomBytes: 30,
      totalEvictions: 1,
      totalBytesEvicted: 20,
    });

    // 70 used + 60 needed = 130: cold has 20 left, then warm handles the remaining 10.
    order.length = 0;
    expect(budget.requestHeadroom(60)).toEqual({ granted: true, freedBytes: 30, totalBytes: 40 });
    expect(order).toEqual([
      { name: "cold", target: 30 },
      { name: "warm", target: 10 },
    ]);
    expect(budget.snapshot()).toMatchObject({
      totalEvictions: 3,
      totalBytesEvicted: 50,
    });
  });

  it("swallows evictor exceptions and continues to lower-priority caches", () => {
    const budget = createIsolateMemoryBudget({ budgetBytes: 100 });
    let cold = 60;
    let hot = 40;
    const evictedNames: string[] = [];

    budget.register({
      name: "cold",
      priority: 100,
      measure: () => cold,
      evict: () => {
        evictedNames.push("cold");
        throw new Error("cache exploded");
      },
    });
    budget.register({
      name: "hot",
      priority: 10,
      measure: () => hot,
      evict: (target) => {
        evictedNames.push("hot");
        const freed = Math.min(hot, target);
        hot -= freed;
        return freed;
      },
    });

    // 100 used + 20 needed, so 20 must be freed; cold throws, hot supplies it.
    expect(budget.requestHeadroom(20)).toEqual({ granted: true, freedBytes: 20, totalBytes: 80 });
    expect(evictedNames).toEqual(["cold", "hot"]);
    expect(budget.snapshot()).toMatchObject({ totalEvictions: 1, totalBytesEvicted: 20 });
  });

  it("sanitizes bogus evict return values and reports ungranted when eviction is insufficient", () => {
    const budget = createIsolateMemoryBudget({ budgetBytes: 100 });
    budget.register({
      name: "broken-return",
      priority: 100,
      measure: () => 50,
      evict: () => Number.NaN,
    });
    budget.register({
      name: "negative-return",
      priority: 75,
      measure: () => 25,
      evict: () => -10,
    });
    budget.register({
      name: "un-evictable",
      priority: 1,
      measure: () => 25,
    });

    // 100 used + 1 needed; no evictor frees anything.
    expect(budget.requestHeadroom(1)).toEqual({
      granted: false,
      freedBytes: 0,
      totalBytes: 100,
    });
    expect(budget.snapshot().headroomBytes).toBe(0);
    expect(budget.snapshot()).toMatchObject({ totalEvictions: 0, totalBytesEvicted: 0 });

    // Snapshot headroom clamps at zero when over budget.
    budget.register({ name: "extra", priority: 1, measure: () => 20 });
    expect(budget.snapshot()).toMatchObject({ totalBytes: 120, headroomBytes: 0 });
  });

  it("does not use unregistered consumers for future eviction", () => {
    const budget = createIsolateMemoryBudget({ budgetBytes: 100 });
    let bytes = 80;
    const unregister = budget.register({
      name: "cache",
      priority: 100,
      measure: () => bytes,
      evict: (target) => {
        const freed = Math.min(bytes, target);
        bytes -= freed;
        return freed;
      },
    });
    budget.register({ name: "pinned", priority: 1, measure: () => 20 });

    unregister();
    expect(budget.requestHeadroom(90)).toEqual({
      granted: false,
      freedBytes: 0,
      totalBytes: 20,
    });
  });
});

describe("IsolateMemoryBudget Effect service", () => {
  it("provides an isolated default-budget instance from layer", async () => {
    const snap = await Effect.runPromise(
      Effect.gen(function* () {
        const budget = yield* IsolateMemoryBudget;
        budget.register({ name: "cache", priority: 10, measure: () => 2 * MiB });
        return budget.snapshot();
      }).pipe(Effect.provide(layer)),
    );

    expect(snap).toEqual({
      budgetBytes: DEFAULT_ISOLATE_MEMORY_BUDGET_BYTES,
      totalBytes: 2 * MiB,
      headroomBytes: DEFAULT_ISOLATE_MEMORY_BUDGET_BYTES - 2 * MiB,
      consumers: [{ name: "cache", priority: 10, bytes: 2 * MiB }],
      totalEvictions: 0,
      totalBytesEvicted: 0,
    });
  });

  it("supports layerWith overrides and isolates state across separate layer instances", async () => {
    const customSnap = await Effect.runPromise(
      Effect.gen(function* () {
        const budget = yield* IsolateMemoryBudget;
        return budget.snapshot();
      }).pipe(Effect.provide(layerWith({ budgetBytes: 12 * MiB }))),
    );
    expect(customSnap.budgetBytes).toBe(12 * MiB);

    const first = createIsolateMemoryBudget({ budgetBytes: 16 * MiB });
    const second = createIsolateMemoryBudget({ budgetBytes: 16 * MiB });

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const budget = yield* IsolateMemoryBudget;
          budget.register({ name: "first-only", priority: 100, measure: () => 4 * MiB });
        }).pipe(Effect.provideService(IsolateMemoryBudget, IsolateMemoryBudget.of(first)));

        const secondBefore = second.snapshot();
        const firstAfter = first.snapshot();
        return { secondBefore, firstAfter };
      }).pipe(Effect.provideService(IsolateMemoryBudget, IsolateMemoryBudget.of(second))),
    );

    expect(outcome.secondBefore.consumers).toEqual([]);
    expect(outcome.secondBefore.totalBytes).toBe(0);
    expect(outcome.firstAfter.consumers).toEqual([
      { name: "first-only", priority: 100, bytes: 4 * MiB },
    ]);

    // Two independent layer builds never share registrations or eviction counters.
    const runA = Effect.runPromise(
      Effect.gen(function* () {
        const budget = yield* IsolateMemoryBudget;
        budget.register({ name: "only-a", priority: 100, measure: () => 5 * MiB });
        return budget.requestHeadroom(4 * MiB);
      }).pipe(Effect.provide(layerWith({ budgetBytes: 8 * MiB }))),
    );
    const runB = Effect.runPromise(
      Effect.gen(function* () {
        const budget = yield* IsolateMemoryBudget;
        return budget.snapshot();
      }).pipe(Effect.provide(layerWith({ budgetBytes: 8 * MiB }))),
    );
    const [resultA, resultB] = await Promise.all([runA, runB]);
    expect(resultA.granted).toBe(false);
    expect(resultB.consumers).toEqual([]);
    expect(resultB.totalBytes).toBe(0);
  });

  it("layerWith honors explicit budget overrides", async () => {
    const snap = await Effect.runPromise(
      Effect.gen(function* () {
        const budget = yield* IsolateMemoryBudget;
        return budget.snapshot();
      }).pipe(Effect.provide(layerWith({ budgetBytes: 1024 }))),
    );
    expect(snap.budgetBytes).toBe(1024);
    expect(MIN_ISOLATE_MEMORY_BUDGET_BYTES).toBe(8 * 1024 * 1024);
  });
});
