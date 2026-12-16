import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

/** Soft ceiling inside Cloudflare's 128 MB isolate limit. */
export const DEFAULT_ISOLATE_MEMORY_BUDGET_BYTES = 80 * 1024 * 1024;

/** Smallest budget the coordinator will allow, keeping room above per-service working sets. */
export const MIN_ISOLATE_MEMORY_BUDGET_BYTES = 8 * 1024 * 1024;

/**
 * A cache or subsystem that accounts memory to the isolate coordinator.
 * Higher `priority` values are evicted first (for example 100 for a cold cache, 10 for a hot cache).
 */
export interface MemoryConsumer {
  readonly name: string;
  readonly priority: number;
  readonly measure: () => number;
  /** Frees up to `targetBytes` and returns the number of bytes actually freed. */
  readonly evict?: (targetBytes: number) => number;
}

export interface MemoryConsumerSnapshot {
  readonly name: string;
  readonly priority: number;
  readonly bytes: number;
}

export interface MemoryBudgetSnapshot {
  readonly budgetBytes: number;
  readonly totalBytes: number;
  readonly headroomBytes: number;
  readonly consumers: ReadonlyArray<MemoryConsumerSnapshot>;
  readonly totalEvictions: number;
  readonly totalBytesEvicted: number;
}

export interface HeadroomResult {
  readonly granted: boolean;
  readonly freedBytes: number;
  readonly totalBytes: number;
}

export interface IsolateMemoryBudgetService {
  readonly register: (consumer: MemoryConsumer) => () => void;
  readonly totalBytes: () => number;
  readonly requestHeadroom: (neededBytes: number) => HeadroomResult;
  readonly snapshot: () => MemoryBudgetSnapshot;
}

export interface IsolateMemoryBudgetOptions {
  readonly budgetBytes?: number;
}

const sanitizeBytes = (value: number): number =>
  Number.isFinite(value) && value > 0 ? value : 0;

const normalizeBudgetBytes = (budgetBytes: number | undefined): number => {
  if (budgetBytes === undefined || !Number.isFinite(budgetBytes)) {
    return DEFAULT_ISOLATE_MEMORY_BUDGET_BYTES;
  }
  return Math.max(1, Math.floor(budgetBytes));
};

/** Creates a coordinator scoped to one Durable Object / isolate instance. */
export const createIsolateMemoryBudget = (
  options: IsolateMemoryBudgetOptions = {},
): IsolateMemoryBudgetService => {
  const budgetBytes = normalizeBudgetBytes(options.budgetBytes);
  const consumers = new Map<string, MemoryConsumer>();
  let totalEvictions = 0;
  let totalBytesEvicted = 0;

  const measureConsumer = (consumer: MemoryConsumer): number => {
    try {
      return sanitizeBytes(consumer.measure());
    } catch {
      return 0;
    }
  };

  const register = (consumer: MemoryConsumer): (() => void) => {
    consumers.set(consumer.name, consumer);
    return () => {
      // A stale unregister from a replaced consumer must not remove its replacement.
      if (consumers.get(consumer.name) === consumer) {
        consumers.delete(consumer.name);
      }
    };
  };

  const totalBytes = (): number => {
    let total = 0;
    for (const consumer of consumers.values()) {
      total += measureConsumer(consumer);
    }
    return total;
  };

  const requestHeadroom = (neededBytes: number): HeadroomResult => {
    const needed = sanitizeBytes(neededBytes);
    let current = totalBytes();
    if (current + needed <= budgetBytes) {
      return { granted: true, freedBytes: 0, totalBytes: current };
    }

    const evictors = [...consumers.values()]
      .filter((consumer): consumer is MemoryConsumer & { readonly evict: NonNullable<MemoryConsumer["evict"]> } =>
        consumer.evict !== undefined,
      )
      .sort((a, b) => b.priority - a.priority);

    let freedBytes = 0;
    for (const consumer of evictors) {
      if (current + needed <= budgetBytes) break;
      const targetBytes = Math.max(0, current + needed - budgetBytes);
      try {
        const freed = sanitizeBytes(consumer.evict(targetBytes));
        if (freed > 0) {
          freedBytes += freed;
          totalEvictions += 1;
          totalBytesEvicted += freed;
        }
      } catch {
        // One failing cache must never break eviction for the rest.
      }
      current = totalBytes();
    }

    return {
      granted: current + needed <= budgetBytes,
      freedBytes,
      totalBytes: current,
    };
  };

  const snapshot = (): MemoryBudgetSnapshot => {
    const entries: MemoryConsumerSnapshot[] = [];
    let total = 0;
    for (const consumer of consumers.values()) {
      const bytes = measureConsumer(consumer);
      total += bytes;
      entries.push({ name: consumer.name, priority: consumer.priority, bytes });
    }
    return {
      budgetBytes,
      totalBytes: total,
      headroomBytes: Math.max(0, budgetBytes - total),
      consumers: entries,
      totalEvictions,
      totalBytesEvicted,
    };
  };

  return { register, totalBytes, requestHeadroom, snapshot };
};

export class IsolateMemoryBudget extends Context.Service<IsolateMemoryBudget, IsolateMemoryBudgetService>()(
  "@kiko/server/platform/IsolateMemoryBudget",
) {}

export const layerWith = (options?: IsolateMemoryBudgetOptions) =>
  Layer.sync(IsolateMemoryBudget, () => IsolateMemoryBudget.of(createIsolateMemoryBudget(options)));

export const layer = layerWith();
