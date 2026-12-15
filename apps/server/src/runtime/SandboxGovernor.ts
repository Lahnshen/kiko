import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export type SandboxTier = "hook" | "action" | "script";

/** Per-tier QuickJS WASM budgets handed to sandbox acquisition and execution. */
export interface TierLimits {
  readonly memoryBytes: number;
  readonly maxFuel: number;
  readonly timeoutMs: number;
}

export interface SandboxGovernorConfig {
  readonly maxConcurrentSandboxes: number;
  readonly maxPoolSize: number;
  readonly tierLimits: Readonly<Record<SandboxTier, TierLimits>>;
  readonly waitTimeoutMs: number;
}

export type SandboxGovernorConfigInput = {
  readonly maxConcurrentSandboxes?: number;
  readonly maxPoolSize?: number;
  readonly tierLimits?: {
    readonly [K in SandboxTier]?: Partial<TierLimits>;
  };
  readonly waitTimeoutMs?: number;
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
  readonly acquire: (limits: TierLimits) => Effect.Effect<DisposableSandbox, E>;
  readonly run: (sandbox: DisposableSandbox, limits: TierLimits) => Effect.Effect<A, E>;
}

const DEFAULT_HOOK_LIMITS: TierLimits = {
  memoryBytes: 8 << 20,
  maxFuel: 200_000,
  timeoutMs: 1_500,
};

const DEFAULT_ACTION_LIMITS: TierLimits = {
  memoryBytes: 16 << 20,
  maxFuel: 1_000_000,
  timeoutMs: 5_000,
};

const DEFAULT_SCRIPT_LIMITS: TierLimits = {
  memoryBytes: 16 << 20,
  maxFuel: 2_000_000,
  timeoutMs: 8_000,
};

export const DEFAULT_TIER_LIMITS: Readonly<Record<SandboxTier, TierLimits>> = {
  hook: DEFAULT_HOOK_LIMITS,
  action: DEFAULT_ACTION_LIMITS,
  script: DEFAULT_SCRIPT_LIMITS,
};

export const DEFAULT_SANDBOX_GOVERNOR_CONFIG: SandboxGovernorConfig = {
  maxConcurrentSandboxes: 1,
  maxPoolSize: 0,
  tierLimits: DEFAULT_TIER_LIMITS,
  waitTimeoutMs: 10_000,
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
  const tierLimits: Record<SandboxTier, TierLimits> = {
    hook: { ...DEFAULT_TIER_LIMITS.hook, ...overrides.tierLimits?.hook },
    action: { ...DEFAULT_TIER_LIMITS.action, ...overrides.tierLimits?.action },
    script: { ...DEFAULT_TIER_LIMITS.script, ...overrides.tierLimits?.script },
  };
  return { maxConcurrentSandboxes, maxPoolSize, tierLimits, waitTimeoutMs };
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
  readonly limits: TierLimits;
}

const make = Effect.fn("SandboxGovernor.make")(function* (config: SandboxGovernorConfig) {
    const semaphore = yield* Semaphore.make(config.maxConcurrentSandboxes);
    const pool = new Map<string, DisposableSandbox>();

    let active = 0;
    let totalAcquired = 0;
    let totalDisposed = 0;
    let totalEvicted = 0;
    let totalTimeouts = 0;
    let peakConcurrent = 0;

    const disposeSandbox = (sandbox: DisposableSandbox): void => {
      totalDisposed += 1;
      sandbox.dispose();
    };

    const evictOldest = (): void => {
      const oldestKey = pool.keys().next().value;
      if (oldestKey === undefined) return;
      const victim = pool.get(oldestKey);
      pool.delete(oldestKey);
      if (victim !== undefined) {
        totalEvicted += 1;
        disposeSandbox(victim);
      }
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
        for (const sandbox of pool.values()) {
          disposeSandbox(sandbox);
        }
        pool.clear();
      });

    yield* Effect.addFinalizer(() => drainPool());

    const acquireLease = <E>(
      poolKey: string,
      tier: SandboxTier,
      acquire: (limits: TierLimits) => Effect.Effect<DisposableSandbox, E>,
    ): Effect.Effect<AcquiredLease, E> =>
      Effect.gen(function* () {
        const limits = config.tierLimits[tier];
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
          sandbox = yield* acquire(limits);
          totalAcquired += 1;
        }
        active += 1;
        if (active > peakConcurrent) peakConcurrent = active;
        return { poolKey, sandbox, limits };
      });

    const withLease = <A, E>(
      opts: WithLeaseOptions<A, E>,
    ): Effect.Effect<A, E | SandboxGovernorBusyError> => {
      const poolKey = `${opts.tier}\u0000${opts.key}`;

      const lease = Effect.acquireUseRelease(
        acquireLease(poolKey, opts.tier, opts.acquire),
        (acquired) => opts.run(acquired.sandbox, acquired.limits),
        (acquired, exit) =>
          Effect.sync(() => {
            active -= 1;
            if (config.maxPoolSize > 0 && Exit.isSuccess(exit)) {
              returnToPool(acquired.poolKey, acquired.sandbox);
            } else {
              disposeSandbox(acquired.sandbox);
            }
          }),
      );

      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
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
          if (!acquiredPermit) {
            return yield* new SandboxGovernorBusyError({
              key: opts.key,
              tier: opts.tier,
              waitTimeoutMs: config.waitTimeoutMs,
              active,
              maxConcurrentSandboxes: config.maxConcurrentSandboxes,
            });
          }
          return yield* restore(lease).pipe(Effect.ensuring(semaphore.release(1)));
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

export const layerWith = (overrides: SandboxGovernorConfigInput = {}) =>
  Layer.effect(SandboxGovernor, make(resolveSandboxGovernorConfig(overrides)));

export const layer = layerWith();
