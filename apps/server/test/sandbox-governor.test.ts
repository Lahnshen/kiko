import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_SANDBOX_GOVERNOR_CONFIG,
  layerWith,
  resolveSandboxGovernorConfig,
  SandboxGovernor,
  SandboxGovernorBusyError,
  type DisposableSandbox,
  type SandboxGovernorConfigInput,
} from "../src/runtime/SandboxGovernor.js";

const runWith = <A, E>(
  config: SandboxGovernorConfigInput,
  program: Effect.Effect<A, E, SandboxGovernor>,
): Promise<A> => Effect.runPromise(program.pipe(Effect.provide(layerWith(config))));

const makeSandboxFactory = () => {
  let nextId = 0;
  const disposed: number[] = [];
  const ids = new WeakMap<DisposableSandbox, number>();
  const make = (): DisposableSandbox => {
    const id = nextId++;
    const sandbox: DisposableSandbox = {
      dispose: () => {
        disposed.push(id);
      },
    };
    ids.set(sandbox, id);
    return sandbox;
  };
  const idOf = (sandbox: DisposableSandbox): number => {
    const id = ids.get(sandbox);
    if (id === undefined) throw new Error("unknown sandbox");
    return id;
  };
  return { disposed, make, idOf };
};

describe("SandboxGovernor", () => {
  it("defaults to a 32 MiB shared isolate memory budget with two-sandbox concurrency and zero pooling", () => {
    expect(DEFAULT_SANDBOX_GOVERNOR_CONFIG).toEqual({
      maxConcurrentSandboxes: 2,
      maxPoolSize: 0,
      waitTimeoutMs: 10_000,
      totalMemoryBudgetBytes: 32 << 20,
      tierLimits: {
        hook: { memoryBytes: 16 << 20, maxFuel: 200_000, timeoutMs: 1_500 },
        action: { memoryBytes: 32 << 20, maxFuel: 1_000_000, timeoutMs: 5_000 },
        script: { memoryBytes: 32 << 20, maxFuel: 2_000_000, timeoutMs: 8_000 },
      },
    });
    expect(resolveSandboxGovernorConfig({ maxPoolSize: 99 }).maxPoolSize).toBe(2);
    expect(resolveSandboxGovernorConfig({ maxPoolSize: -1 }).maxPoolSize).toBe(0);
    expect(resolveSandboxGovernorConfig({ maxConcurrentSandboxes: 0 }).maxConcurrentSandboxes).toBe(1);
    expect(resolveSandboxGovernorConfig({ totalMemoryBudgetBytes: 0 }).totalMemoryBudgetBytes).toBe(1);
  });

  it("serializes 10 concurrent fibers when maxConcurrentSandboxes is 1", async () => {
    let live = 0;
    let maxLive = 0;
    const factory = makeSandboxFactory();

    const outcome = await runWith(
      { maxConcurrentSandboxes: 1 },
      Effect.gen(function* () {
        const governor = yield* SandboxGovernor;
        const values = yield* Effect.forEach(
          Array.from({ length: 10 }, (_, i) => i),
          (i) =>
            governor.withLease({
              key: `pkg-${i}`,
              tier: "action",
              acquire: (limits) =>
                Effect.sync(() => {
                  expect(limits).toEqual({
                    memoryBytes: 32 << 20,
                    memoryLimitBytes: 32 << 20,
                    maxFuel: 1_000_000,
                    timeoutMs: 5_000,
                  });
                  const sandbox = factory.make();
                  live += 1;
                  if (live > maxLive) maxLive = live;
                  return sandbox;
                }),
              run: () =>
                Effect.gen(function* () {
                  expect(live).toBe(1);
                  yield* Effect.sleep("2 millis");
                  expect(live).toBe(1);
                  return i;
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      live -= 1;
                    }),
                  ),
                ),
            }),
          { concurrency: "unbounded" },
        );
        return { values, stats: yield* governor.stats() };
      }),
    );

    expect(outcome.values).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(maxLive).toBe(1);
    expect(factory.disposed).toHaveLength(10);
    expect(outcome.stats).toEqual({
      active: 0,
      pooled: 0,
      totalAcquired: 10,
      totalDisposed: 10,
      totalEvicted: 0,
      totalTimeouts: 0,
      peakConcurrent: 1,
    });
  });

  it("maxPoolSize = 0 disposes every sandbox on success, typed failure, defect, and interruption", async () => {
    const successFactory = makeSandboxFactory();
    const success = await runWith(
      { maxPoolSize: 0 },
      Effect.gen(function* () {
        const governor = yield* SandboxGovernor;
        const value = yield* governor.withLease({
          key: "success",
          tier: "hook",
          acquire: (limits) =>
            Effect.sync(() => {
              expect(limits).toEqual({
                memoryBytes: 16 << 20,
                memoryLimitBytes: 16 << 20,
                maxFuel: 200_000,
                timeoutMs: 1_500,
              });
              return successFactory.make();
            }),
          run: (sandbox) => Effect.succeed(successFactory.idOf(sandbox)),
        });
        return { value, stats: yield* governor.stats() };
      }),
    );
    expect(success.value).toBe(0);
    expect(successFactory.disposed).toEqual([0]);
    expect(success.stats).toMatchObject({
      active: 0,
      pooled: 0,
      totalAcquired: 1,
      totalDisposed: 1,
      peakConcurrent: 1,
    });

    const failureFactory = makeSandboxFactory();
    const failure = await runWith(
      { maxPoolSize: 0 },
      Effect.gen(function* () {
        const governor = yield* SandboxGovernor;
        const error = yield* Effect.flip(
          governor.withLease({
            key: "failure",
            tier: "action",
            acquire: () => Effect.succeed(failureFactory.make()),
            run: () => Effect.fail("sandbox_boom" as const),
          }),
        );
        return { error, stats: yield* governor.stats() };
      }),
    );
    expect(failure.error).toBe("sandbox_boom");
    expect(failureFactory.disposed).toEqual([0]);
    expect(failure.stats).toMatchObject({
      active: 0,
      pooled: 0,
      totalAcquired: 1,
      totalDisposed: 1,
      peakConcurrent: 1,
    });

    const defectFactory = makeSandboxFactory();
    const defect = await runWith(
      { maxPoolSize: 0 },
      Effect.gen(function* () {
        const governor = yield* SandboxGovernor;
        const exit = yield* Effect.exit(
          governor.withLease({
            key: "defect",
            tier: "script",
            acquire: () => Effect.succeed(defectFactory.make()),
            run: () => Effect.die(new Error("sandbox_defect")),
          }),
        );
        return { exit, stats: yield* governor.stats() };
      }),
    );
    expect(Exit.isFailure(defect.exit)).toBe(true);
    expect(defectFactory.disposed).toEqual([0]);
    expect(defect.stats).toMatchObject({
      active: 0,
      pooled: 0,
      totalAcquired: 1,
      totalDisposed: 1,
      peakConcurrent: 1,
    });

    const interruptedFactory = makeSandboxFactory();
    const interrupted = await runWith(
      { maxPoolSize: 0 },
      Effect.gen(function* () {
        const governor = yield* SandboxGovernor;
        const started = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          governor.withLease({
            key: "interrupted",
            tier: "action",
            acquire: () => Effect.succeed(interruptedFactory.make()),
            run: () =>
              Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          }),
        );
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        return { stats: yield* governor.stats() };
      }),
    );
    expect(interruptedFactory.disposed).toEqual([0]);
    expect(interrupted.stats).toMatchObject({
      active: 0,
      pooled: 0,
      totalAcquired: 1,
      totalDisposed: 1,
      peakConcurrent: 1,
    });
  });

  it("maxPoolSize = 2 reuses sandboxes and LRU-evicts the least-recently-used one when a 3rd key arrives", async () => {
    const factory = makeSandboxFactory();
    const outcome = await runWith(
      { maxPoolSize: 2 },
      Effect.gen(function* () {
        const governor = yield* SandboxGovernor;
        const lease = (key: string) =>
          governor.withLease({
            key,
            tier: "hook",
            acquire: () => Effect.sync(() => factory.make()),
            run: (sandbox) => Effect.succeed(factory.idOf(sandbox)),
          });

        const a1 = yield* lease("a");
        const b1 = yield* lease("b");
        const a2 = yield* lease("a");
        const beforeThird = yield* governor.stats();
        const c1 = yield* lease("c");
        const afterThird = yield* governor.stats();
        const a3 = yield* lease("a");
        const c2 = yield* lease("c");
        const beforeDrain = yield* governor.stats();
        yield* governor.drainPool();
        const afterDrain = yield* governor.stats();

        return {
          a1,
          b1,
          c1,
          a2,
          a3,
          c2,
          beforeThird,
          afterThird,
          beforeDrain,
          afterDrain,
        };
      }),
    );

    expect(outcome.a1).toBe(0);
    expect(outcome.b1).toBe(1);
    expect(outcome.a2).toBe(outcome.a1);
    expect(outcome.a3).toBe(outcome.a1);
    expect(outcome.c1).toBe(2);
    expect(outcome.c2).toBe(outcome.c1);

    expect(outcome.beforeThird).toMatchObject({
      active: 0,
      pooled: 2,
      totalAcquired: 2,
      totalDisposed: 0,
      totalEvicted: 0,
    });
    // a was refreshed by reuse, so b is the LRU victim when c arrives.
    expect(outcome.afterThird).toMatchObject({
      active: 0,
      pooled: 2,
      totalAcquired: 3,
      totalDisposed: 1,
      totalEvicted: 1,
    });
    expect(outcome.beforeDrain).toMatchObject({
      active: 0,
      pooled: 2,
      totalAcquired: 3,
      totalDisposed: 1,
      totalEvicted: 1,
    });
    expect(outcome.afterDrain).toMatchObject({
      active: 0,
      pooled: 0,
      totalAcquired: 3,
      totalDisposed: 3,
      totalEvicted: 1,
    });
    expect(factory.disposed).toEqual([outcome.b1, outcome.a1, outcome.c1]);
  });

  it("waitTimeoutMs fails with SandboxGovernorBusyError without leaking permits", async () => {
    const factory = makeSandboxFactory();
    let waiterAcquireCalls = 0;

    const outcome = await runWith(
      { maxConcurrentSandboxes: 1, maxPoolSize: 0, waitTimeoutMs: 25 },
      Effect.gen(function* () {
        const governor = yield* SandboxGovernor;
        const started = yield* Deferred.make<void>();
        const holder = yield* Effect.forkChild(
          governor.withLease({
            key: "holder",
            tier: "action",
            acquire: () => Effect.succeed(factory.make()),
            run: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          }),
        );
        yield* Deferred.await(started);

        const busy = yield* Effect.flip(
          governor.withLease({
            key: "waiter",
            tier: "action",
            acquire: () =>
              Effect.sync(() => {
                waiterAcquireCalls += 1;
                return factory.make();
              }),
            run: () => Effect.succeed("should_not_run"),
          }),
        );
        const whileBusy = yield* governor.stats();

        yield* Fiber.interrupt(holder);
        const afterInterrupt = yield* governor.stats();

        const recovered = yield* governor.withLease({
          key: "next",
          tier: "hook",
          acquire: () => Effect.sync(() => factory.make()),
          run: () => Effect.succeed("recovered"),
        });
        const finalStats = yield* governor.stats();

        return {
          busy,
          whileBusy,
          afterInterrupt,
          recovered,
          finalStats,
        };
      }),
    );

    expect(outcome.busy).toBeInstanceOf(SandboxGovernorBusyError);
    expect(outcome.busy).toMatchObject({
      _tag: "SandboxGovernorBusyError",
      key: "waiter",
      tier: "action",
      waitTimeoutMs: 25,
      active: 1,
      maxConcurrentSandboxes: 1,
    });
    expect(outcome.busy.message).toContain("sandbox_governor_busy");
    expect(waiterAcquireCalls).toBe(0);

    expect(outcome.whileBusy).toEqual({
      active: 1,
      pooled: 0,
      totalAcquired: 1,
      totalDisposed: 0,
      totalEvicted: 0,
      totalTimeouts: 1,
      peakConcurrent: 1,
    });
    expect(outcome.afterInterrupt).toMatchObject({
      active: 0,
      totalAcquired: 1,
      totalDisposed: 1,
      totalTimeouts: 1,
      peakConcurrent: 1,
    });
    expect(outcome.recovered).toBe("recovered");
    expect(outcome.finalStats).toMatchObject({
      active: 0,
      pooled: 0,
      totalAcquired: 2,
      totalDisposed: 2,
      totalEvicted: 0,
      totalTimeouts: 1,
      peakConcurrent: 1,
    });
    expect(factory.disposed).toEqual([0, 1]);
  });

  it("grants a solo action the full 32 MiB isolate budget", async () => {
    const factory = makeSandboxFactory();
    const outcome = await runWith(
      {},
      Effect.gen(function* () {
        const governor = yield* SandboxGovernor;
        return yield* governor.withLease({
          key: "solo-heavy",
          tier: "action",
          acquire: (lease) =>
            Effect.sync(() => {
              expect(lease.memoryBytes).toBe(32 << 20);
              expect(lease.memoryLimitBytes).toBe(32 << 20);
              return factory.make();
            }),
          run: (_sandbox, lease) =>
            Effect.succeed({
              memoryBytes: lease.memoryBytes,
              memoryLimitBytes: lease.memoryLimitBytes,
            }),
        });
      }),
    );
    expect(outcome).toEqual({ memoryBytes: 32 << 20, memoryLimitBytes: 32 << 20 });
  });

  it("grants two concurrent 16 MiB actions 16 MiB each simultaneously", async () => {
    const factory = makeSandboxFactory();
    const outcome = await runWith(
      { tierLimits: { action: { memoryBytes: 16 << 20 } } },
      Effect.gen(function* () {
        const governor = yield* SandboxGovernor;
        const started = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const release = yield* Deferred.make<void>();
        const grants: number[] = [];
        const fiberFor = (index: number) =>
          Effect.forkChild(
            governor.withLease({
              key: `concurrent-${index}`,
              tier: "action",
              acquire: (lease) =>
                Effect.sync(() => {
                  grants[index] = lease.memoryLimitBytes;
                  return factory.make();
                }),
              run: () =>
                Deferred.succeed(started[index]!, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                ),
            }),
          );
        const fibers = [yield* fiberFor(0), yield* fiberFor(1)];
        yield* Deferred.await(started[0]!);
        yield* Deferred.await(started[1]!);
        const whileActive = yield* governor.stats();
        yield* Deferred.succeed(release, undefined);
        yield* Effect.forEach(fibers, Fiber.join, { discard: true });
        const after = yield* governor.stats();
        return { grants, whileActive, after };
      }),
    );
    expect(outcome.grants).toEqual([16 << 20, 16 << 20]);
    expect(outcome.grants.reduce((total, grant) => total + grant, 0)).toBe(32 << 20);
    expect(outcome.whileActive).toMatchObject({ active: 2, peakConcurrent: 2 });
    expect(outcome.after).toMatchObject({ active: 0, peakConcurrent: 2 });
  });

  it("caps a 32 MiB action to remaining headroom and queues a 3rd caller FIFO until release", async () => {
    const factory = makeSandboxFactory();
    const outcome = await runWith(
      {},
      Effect.gen(function* () {
        const governor = yield* SandboxGovernor;
        const startedA = yield* Deferred.make<void>();
        const startedB = yield* Deferred.make<void>();
        const releaseA = yield* Deferred.make<void>();
        const releaseB = yield* Deferred.make<void>();
        const grants: Record<string, number> = {};
        const order: string[] = [];
        let thirdAcquires = 0;

        const first = yield* Effect.forkChild(
          governor.withLease({
            key: "first-16",
            tier: "hook",
            acquire: (lease) =>
              Effect.sync(() => {
                grants.first = lease.memoryLimitBytes;
                order.push("first");
                return factory.make();
              }),
            run: () =>
              Deferred.succeed(startedA, undefined).pipe(Effect.andThen(Deferred.await(releaseA))),
          }),
        );
        yield* Deferred.await(startedA);

        const second = yield* Effect.forkChild(
          governor.withLease({
            key: "second-32",
            tier: "action",
            acquire: (lease) =>
              Effect.sync(() => {
                grants.second = lease.memoryLimitBytes;
                order.push("second");
                return factory.make();
              }),
            run: () =>
              Deferred.succeed(startedB, undefined).pipe(Effect.andThen(Deferred.await(releaseB))),
          }),
        );
        yield* Deferred.await(startedB);
        const bothActive = yield* governor.stats();

        const third = yield* Effect.forkChild(
          governor.withLease({
            key: "third-32",
            tier: "action",
            acquire: (lease) =>
              Effect.sync(() => {
                thirdAcquires += 1;
                grants.third = lease.memoryLimitBytes;
                order.push("third");
                return factory.make();
              }),
            run: () => Effect.succeed("third-done"),
          }),
        );
        yield* Effect.sleep("20 millis");
        const whileQueued = yield* governor.stats();
        const thirdAcquiredBeforeRelease = thirdAcquires;

        yield* Deferred.succeed(releaseA, undefined);
        const thirdResult = yield* Fiber.join(third);
        const thirdGrant = grants.third;
        const afterThird = yield* governor.stats();

        yield* Deferred.succeed(releaseB, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        const finalStats = yield* governor.stats();

        return {
          grants,
          order,
          bothActive,
          whileQueued,
          thirdAcquiredBeforeRelease,
          thirdResult,
          thirdGrant,
          afterThird,
          finalStats,
        };
      }),
    );

    expect(outcome.grants.first).toBe(16 << 20);
    expect(outcome.grants.second).toBe(16 << 20);
    expect(outcome.thirdGrant).toBe(16 << 20);
    expect(outcome.thirdAcquiredBeforeRelease).toBe(0);
    expect(outcome.order).toEqual(["first", "second", "third"]);
    expect(outcome.thirdResult).toBe("third-done");
    expect(outcome.bothActive).toMatchObject({ active: 2, peakConcurrent: 2 });
    expect(outcome.whileQueued.active).toBe(2);
    expect(outcome.afterThird).toMatchObject({ active: 1 });
    expect(outcome.finalStats).toMatchObject({ active: 0, peakConcurrent: 2 });
  });
});
