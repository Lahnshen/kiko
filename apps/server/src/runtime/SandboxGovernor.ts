import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as IsolateMemoryBudget from "../platform/IsolateMemoryBudget.js";

export type SandboxTier = "hook" | "action" | "script";

/** Per-tier QuickJS WASM budgets handed to sandbox acquisition and execution. */
export interface TierLimits {
  readonly memoryBytes: number;
  readonly maxFuel: number;
  readonly timeoutMs: number;
}

/** Per-tier budget plus the dynamically granted isolate headroom for one lease. */
export interface SandboxLease extends TierLimits {
  readonly memoryLimitBytes: number;
}

export interface SandboxGovernorConfig {
  readonly maxConcurrentSandboxes: number;
  readonly maxPoolSize: number;
  readonly tierLimits: Readonly<Record<SandboxTier, TierLimits>>;
  readonly waitTimeoutMs: number;
  readonly totalMemoryBudgetBytes: number;
}

export type SandboxGovernorConfigInput = {
  readonly maxConcurrentSandboxes?: number;
  readonly maxPoolSize?: number;
  readonly tierLimits?: {
    readonly [K in SandboxTier]?: Partial<TierLimits>;
  };
  readonly waitTimeoutMs?: number;
  readonly totalMemoryBudgetBytes?: number;
};

/** Minimal QuickJS sandbox surface managed by the governor. */
export interface DisposableSandbox {
  dispose(): void;
}

export interface SandboxGovernorStats {
  readonly active: number;
  readonly pooled: number;
  readonly totalAcquired: number;
  readonly totalDisposed: number;
  readonly totalEvicted: number;
  readonly totalTimeouts: number;
  readonly peakConcurrent: number;
}

export interface WithLeaseOptions<A, E> {
  readonly key: string;
  readonly tier: SandboxTier;
  readonly acquire: (lease: SandboxLease) => Effect.Effect<DisposableSandbox, E>;
  readonly run: (sandbox: DisposableSandbox, lease: SandboxLease) => Effect.Effect<A, E>;
}

export const DEFAULT_MAX_CONCURRENT_SANDBOXES = 2;
export const DEFAULT_TOTAL_MEMORY_BUDGET_BYTES = 32 << 20;
export const MIN_SANDBOX_MEMORY_BYTES = 8 << 20;
const MAX_NESTED_SANDBOX_DEPTH = 4;

/** Tracks re-entrant sandbox lease depth on the current fiber so nested cross-package calls never deadlock. */
const SandboxLeaseDepth = Context.Reference<number>(
  "@kiko/server/runtime/SandboxLeaseDepth",
  { defaultValue: () => 0 },
);

const DEFAULT_HOOK_LIMITS: TierLimits = {
  memoryBytes: 16 << 20,
  maxFuel: 200_000,
  timeoutMs: 1_500,
};

const DEFAULT_ACTION_LIMITS: TierLimits = {
  memoryBytes: 32 << 20,
  maxFuel: 1_000_000,
  timeoutMs: 5_000,
};

const DEFAULT_SCRIPT_LIMITS: TierLimits = {
  memoryBytes: 32 << 20,
  maxFuel: 2_000_000,
  timeoutMs: 8_000,
};

export const DEFAULT_TIER_LIMITS: Readonly<Record<SandboxTier, TierLimits>> = {
  hook: DEFAULT_HOOK_LIMITS,
  action: DEFAULT_ACTION_LIMITS,
  script: DEFAULT_SCRIPT_LIMITS,
};

export const DEFAULT_SANDBOX_GOVERNOR_CONFIG: SandboxGovernorConfig = {
  maxConcurrentSandboxes: DEFAULT_MAX_CONCURRENT_SANDBOXES,
  maxPoolSize: 0,
  tierLimits: DEFAULT_TIER_LIMITS,
  waitTimeoutMs: 10_000,
  totalMemoryBudgetBytes: DEFAULT_TOTAL_MEMORY_BUDGET_BYTES,
};

const MAX_POOL_SIZE = 2;

/** Merges partial overrides with the Free-tier-safe defaults. */
export const resolveSandboxGovernorConfig = (
  overrides: SandboxGovernorConfigInput = {},
): SandboxGovernorConfig => {
  const maxConcurrentSandboxes = Math.max(
    1,
    Math.floor(overrides.maxConcurrentSandboxes ?? DEFAULT_SANDBOX_GOVERNOR_CONFIG.maxConcurrentSandboxes),
  );
  const maxPoolSize = Math.min(
    MAX_POOL_SIZE,
    Math.max(0, Math.floor(overrides.maxPoolSize ?? DEFAULT_SANDBOX_GOVERNOR_CONFIG.maxPoolSize)),
  );
  const waitTimeoutMs = Math.max(
    0,
    overrides.waitTimeoutMs ?? DEFAULT_SANDBOX_GOVERNOR_CONFIG.waitTimeoutMs,
  );
  const totalMemoryBudgetBytes = Math.max(
    1,
    Math.floor(overrides.totalMemoryBudgetBytes ?? DEFAULT_SANDBOX_GOVERNOR_CONFIG.totalMemoryBudgetBytes),
  );
  const tierLimits: Record<SandboxTier, TierLimits> = {
    hook: { ...DEFAULT_TIER_LIMITS.hook, ...overrides.tierLimits?.hook },
    action: { ...DEFAULT_TIER_LIMITS.action, ...overrides.tierLimits?.action },
    script: { ...DEFAULT_TIER_LIMITS.script, ...overrides.tierLimits?.script },
  };
  return { maxConcurrentSandboxes, maxPoolSize, tierLimits, waitTimeoutMs, totalMemoryBudgetBytes };
};

/** The isolate-wide sandbox lease pool is saturated past `waitTimeoutMs`. */
export class SandboxGovernorBusyError extends Schema.TaggedError<
  SandboxGovernorBusyError,
  { readonly brand: unique symbol }
>()(
  "SandboxGovernorBusyError",
  {
    key: Schema.String,
    tier: Schema.Literals(["hook", "action", "script"]),
    waitTimeoutMs: Schema.Number,
    active: Schema.Number,
    maxConcurrentSandboxes: Schema.Number,
  },
) {
  override get message(): string {
    return `sandbox_governor_busy:${this.tier}:${this.key}: waited ${this.waitTimeoutMs}ms with ${this.active}/${this.maxConcurrentSandboxes} active`;
  }
}

export interface SandboxGovernorService {
  readonly withLease: <A, E>(
    opts: WithLeaseOptions<A, E>,
  ) => Effect.Effect<A, E | SandboxGovernorBusyError>;
  readonly stats: () => Effect.Effect<SandboxGovernorStats>;
  readonly drainPool: () => Effect.Effect<void>;
}

export class SandboxGovernor extends Context.Service<SandboxGovernor, SandboxGovernorService>()(
  "@kiko/server/runtime/SandboxGovernor",
) {}

interface AcquiredLease {
  readonly poolKey: string;
  readonly sandbox: DisposableSandbox;
  readonly lease: SandboxLease;
}

const make = Effect.fn("SandboxGovernor.make")(function* (config: SandboxGovernorConfig) {
    const memoryBudget = yield* Effect.serviceOption(IsolateMemoryBudget.IsolateMemoryBudget);
    const semaphore = yield* Semaphore.make(config.maxConcurrentSandboxes);
    const pool = new Map<string, DisposableSandbox>();
    const releaseWaiters = new Set<Deferred.Deferred<void>>();

    let active = 0;
    let activeMemoryBytes = 0;
    let totalAcquired = 0;
    let totalDisposed = 0;
    let totalEvicted = 0;
    let totalTimeouts = 0;
    let peakConcurrent = 0;

    const disposeSandbox = (sandbox: DisposableSandbox): void => { totalDisposed += 1; sandbox.dispose(); };

    const evictOldest = (): void => {
      const oldestKey = pool.keys().next().value;
      if (oldestKey === undefined) return;
      const victim = pool.get(oldestKey);
      pool.delete(oldestKey);
      if (victim !== undefined) { totalEvicted += 1; disposeSandbox(victim); }
    };

    const takePooled = (poolKey: string): DisposableSandbox | undefined => {
      if (config.maxPoolSize <= 0) return undefined;
      const sandbox = pool.get(poolKey);
      if (sandbox !== undefined) pool.delete(poolKey);
      return sandbox;
    };

    const returnToPool = (poolKey: string, sandbox: DisposableSandbox): void => {
      // A concurrent lease for the same key may already have pooled a sandbox; keep one.
      if (pool.has(poolKey)) {
        disposeSandbox(sandbox);
        return;
      }
      while (pool.size >= config.maxPoolSize) {
        evictOldest();
      }
      pool.set(poolKey, sandbox);
    };

    const drainPool = () =>
      Effect.sync(() => {
        for (const sandbox of pool.values()) disposeSandbox(sandbox);
        pool.clear();
      });

    yield* Effect.addFinalizer(() => drainPool());

    // A solo sandbox may claim the whole isolate budget; concurrent leases share
    // the remainder, and pause on FIFO backpressure when less than 8 MiB is free.
    const computeMemoryGrant = (requestedBytes: number): number | undefined => {
      const budget = config.totalMemoryBudgetBytes;
      if (active === 0) return Math.min(requestedBytes, budget);
      const remaining = budget - activeMemoryBytes;
      return remaining < MIN_SANDBOX_MEMORY_BYTES ? undefined : Math.min(requestedBytes, remaining);
    };

    const tryReserve = (requestedBytes: number): number | undefined => {
      const grant = computeMemoryGrant(requestedBytes);
      if (grant === undefined) return undefined;
      active += 1;
      activeMemoryBytes += grant;
      if (active > peakConcurrent) peakConcurrent = active;
      return grant;
    };

    const waitForGrant = (requestedBytes: number): Effect.Effect<number> =>
      Effect.gen(function* () {
        while (true) {
          const signal = Deferred.makeUnsafe<void>();
          const grant = yield* Effect.sync(() => {
            const reserved = tryReserve(requestedBytes);
            if (reserved === undefined) releaseWaiters.add(signal);
            return reserved;
          });
          if (grant !== undefined) return grant;
          yield* Deferred.await(signal).pipe(
            Effect.ensuring(Effect.sync(() => { releaseWaiters.delete(signal); })),
          );
        }
      });

    const releaseReservation = (memoryLimitBytes: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        const waiters = yield* Effect.sync(() => {
          active -= 1;
          activeMemoryBytes -= memoryLimitBytes;
          const pending = [...releaseWaiters];
          releaseWaiters.clear();
          return pending;
        });
        yield* Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter, undefined), { discard: true });
      });

    const acquireLease = <E>(
      poolKey: string,
      tier: SandboxTier,
      memoryLimitBytes: number,
      acquire: (lease: SandboxLease) => Effect.Effect<DisposableSandbox, E>,
    ): Effect.Effect<AcquiredLease, E> =>
      Effect.gen(function* () {
        const lease: SandboxLease = { ...config.tierLimits[tier], memoryLimitBytes };
        const reused = yield* Effect.sync(() => takePooled(poolKey));
        let sandbox: DisposableSandbox;
        if (reused !== undefined) {
          sandbox = reused;
        } else {
          yield* Effect.sync(() => {
            if (config.maxPoolSize > 0) {
              while (pool.size >= config.maxPoolSize) {
                evictOldest();
              }
            }
          });
          sandbox = yield* acquire(lease);
          totalAcquired += 1;
        }
        return { poolKey, sandbox, lease };
      });

    const withLease = <A, E>(
      opts: WithLeaseOptions<A, E>,
    ): Effect.Effect<A, E | SandboxGovernorBusyError> => {
      const requestedBytes = config.tierLimits[opts.tier].memoryBytes;
      const busy = (): SandboxGovernorBusyError =>
        new SandboxGovernorBusyError({
          key: opts.key,
          tier: opts.tier,
          waitTimeoutMs: config.waitTimeoutMs,
          active,
          maxConcurrentSandboxes: config.maxConcurrentSandboxes,
        });

      const runWithGrant = (
        granted: number,
        nextDepth: number,
      ): Effect.Effect<A, E> => {
        const poolKey = `${opts.tier}\u0000${opts.key}\u0000${granted}`;
        const requestHeadroom = Effect.sync(() => {
          if (Option.isSome(memoryBudget)) memoryBudget.value.requestHeadroom(granted);
        });
        return requestHeadroom.pipe(
          Effect.andThen(
            Effect.acquireUseRelease(
              acquireLease(poolKey, opts.tier, granted, opts.acquire),
              (acquired) =>
                opts.run(acquired.sandbox, acquired.lease).pipe(
                  Effect.provideService(SandboxLeaseDepth, nextDepth),
                ),
              (acquired, exit) =>
                Effect.sync(() => {
                  if (config.maxPoolSize > 0 && Exit.isSuccess(exit)) {
                    returnToPool(acquired.poolKey, acquired.sandbox);
                  } else {
                    disposeSandbox(acquired.sandbox);
                  }
                }),
            ),
          ),
          Effect.ensuring(releaseReservation(granted)),
        );
      };

      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const depth = yield* SandboxLeaseDepth;
          if (depth >= MAX_NESTED_SANDBOX_DEPTH) {
            totalTimeouts += 1;
            return yield* busy();
          }
          // Re-entrant calls (e.g. pkg-a -> kernel.tools -> pkg-b) inherit the parent's slot
          // with a compact slice so a solo 32 MiB caller cannot deadlock on its own headroom.
          if (depth > 0) {
            const granted = yield* Effect.sync(() => {
              const remaining = config.totalMemoryBudgetBytes - activeMemoryBytes;
              const slice = Math.min(requestedBytes, Math.max(MIN_SANDBOX_MEMORY_BYTES, remaining));
              active += 1;
              activeMemoryBytes += slice;
              if (active > peakConcurrent) peakConcurrent = active;
              return slice;
            });
            return yield* restore(runWithGrant(granted, depth + 1));
          }

          const acquiredPermit = yield* restore(
            semaphore.take(1).pipe(
              Effect.as(true),
              Effect.timeoutOrElse({
                duration: Duration.millis(config.waitTimeoutMs),
                orElse: () =>
                  Effect.sync(() => {
                    totalTimeouts += 1;
                    return false;
                  }),
              }),
            ),
          );
          if (!acquiredPermit) return yield* busy();

          return yield* restore(
            Effect.gen(function* () {
              const granted = yield* waitForGrant(requestedBytes).pipe(
                Effect.timeoutOrElse({
                  duration: Duration.millis(config.waitTimeoutMs),
                  orElse: () =>
                    Effect.sync(() => {
                      totalTimeouts += 1;
                      return undefined;
                    }),
                }),
              );
              if (granted === undefined) return yield* busy();
              return yield* runWithGrant(granted, depth + 1);
            }),
          ).pipe(Effect.ensuring(semaphore.release(1)));
        }),
      );
    };

    const stats = (): Effect.Effect<SandboxGovernorStats> =>
      Effect.sync(() => ({
        active,
        pooled: pool.size,
        totalAcquired,
        totalDisposed,
        totalEvicted,
        totalTimeouts,
        peakConcurrent,
      }));

    return SandboxGovernor.of({ withLease, stats, drainPool });
  });

export const makeSandboxGovernor = (overrides: SandboxGovernorConfigInput = {}) => make(resolveSandboxGovernorConfig(overrides));

export const layerWith = (overrides: SandboxGovernorConfigInput = {}) =>
  Layer.effect(SandboxGovernor, makeSandboxGovernor(overrides));

export const layer = layerWith();
