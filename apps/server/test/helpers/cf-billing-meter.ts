/**
 * Cloudflare Durable Objects SQLite billing meter and cost-engineering helpers.
 *
 * Cloudflare bills SQLite writes in 4 KiB units: any statement that writes data bills
 * `max(1, ceil(boundBytes / 4096))` rows written. Duration is billed at the DO's 128 MB
 * memory footprint (0.125 GB), and every other meter maps directly to Workers Paid unit rates.
 */

export const CF_ROW_BILLING_UNIT_BYTES = 4096;

const DO_MEMORY_GB = 0.125;

const PAID_RATES = {
  durationUsdPerMillionGbSeconds: 12.5,
  rowsWrittenUsdPerMillion: 1.0,
  rowsReadUsdPerMillion: 0.001,
  requestsUsdPerMillion: 0.15,
  storageUsdPerGbMonth: 0.2,
} as const;

const FREE_TIER_DAILY_CAPACITY = {
  durationGbSeconds: 13_000,
  rowsWritten: 100_000,
  rowsRead: 5_000_000,
  requests: 100_000,
  storageGb: 5,
} as const;

/** Exact Cloudflare DO SQLite 4 KiB write-billing formula. */
export function billedRowsForBytes(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / CF_ROW_BILLING_UNIT_BYTES));
}

export interface MonthlyCostMetrics {
  readonly turnsPerMonth: number;
  readonly doAwakeMsPerTurn: number;
  readonly billedRowsWrittenPerTurn: number;
  readonly billedRowsReadPerTurn: number;
  readonly doRequestsPerTurn: number;
  readonly storageGb: number;
}

export type FreeTierBottleneck = "duration" | "writes" | "reads" | "requests" | "storage" | "none";

export interface MonthlyCostEstimate {
  readonly monthlyUsd: number;
  readonly freeTierMaxTurnsPerDay: number;
  readonly bottleneck: FreeTierBottleneck;
}

function maxTurnsForPerTurnLimit(limitPerDay: number, perTurn: number): number {
  return perTurn > 0 ? limitPerDay / perTurn : Number.POSITIVE_INFINITY;
}

/**
 * Computes the monthly Workers Paid bill and the Free-tier daily turn ceiling for a workload.
 * The bottleneck is the first Free-tier dimension that reaches its cap.
 */
export function estimateMonthlyCostUsd(metrics: MonthlyCostMetrics): MonthlyCostEstimate {
  const turns = metrics.turnsPerMonth;
  const gbSeconds = turns * (metrics.doAwakeMsPerTurn / 1000) * DO_MEMORY_GB;
  const rowsWritten = turns * metrics.billedRowsWrittenPerTurn;
  const rowsRead = turns * metrics.billedRowsReadPerTurn;
  const requests = turns * metrics.doRequestsPerTurn;

  const monthlyUsd =
    (gbSeconds / 1_000_000) * PAID_RATES.durationUsdPerMillionGbSeconds +
    (rowsWritten / 1_000_000) * PAID_RATES.rowsWrittenUsdPerMillion +
    (rowsRead / 1_000_000) * PAID_RATES.rowsReadUsdPerMillion +
    (requests / 1_000_000) * PAID_RATES.requestsUsdPerMillion +
    metrics.storageGb * PAID_RATES.storageUsdPerGbMonth;

  const durationCap = maxTurnsForPerTurnLimit(
    FREE_TIER_DAILY_CAPACITY.durationGbSeconds,
    (metrics.doAwakeMsPerTurn / 1000) * DO_MEMORY_GB,
  );
  const writesCap = maxTurnsForPerTurnLimit(
    FREE_TIER_DAILY_CAPACITY.rowsWritten,
    metrics.billedRowsWrittenPerTurn,
  );
  const readsCap = maxTurnsForPerTurnLimit(
    FREE_TIER_DAILY_CAPACITY.rowsRead,
    metrics.billedRowsReadPerTurn,
  );
  const requestsCap = maxTurnsForPerTurnLimit(
    FREE_TIER_DAILY_CAPACITY.requests,
    metrics.doRequestsPerTurn,
  );
  const storageCap =
    metrics.storageGb > FREE_TIER_DAILY_CAPACITY.storageGb ? 0 : Number.POSITIVE_INFINITY;

  const dimensions: ReadonlyArray<readonly [FreeTierBottleneck, number]> = [
    ["duration", durationCap],
    ["writes", writesCap],
    ["reads", readsCap],
    ["requests", requestsCap],
    ["storage", storageCap],
  ];

  let bottleneck: FreeTierBottleneck = "none";
  let maxTurns = Number.POSITIVE_INFINITY;
  for (const [dimension, cap] of dimensions) {
    if (cap < maxTurns) {
      maxTurns = cap;
      bottleneck = dimension;
    }
  }

  return {
    monthlyUsd,
    freeTierMaxTurnsPerDay: Math.floor(maxTurns),
    bottleneck,
  };
}

const textEncoder = new TextEncoder();

function bindingByteLength(value: unknown): number {
  if (typeof value === "string") return textEncoder.encode(value).byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (typeof value === "number" || typeof value === "bigint") return 8;
  if (typeof value === "boolean") return 1;
  return 0;
}

function boundBytesOf(bindings: readonly unknown[]): number {
  let total = 0;
  for (const binding of bindings) total += bindingByteLength(binding);
  return total;
}

export interface SqlBillingMeter {
  readonly statements: () => number;
  readonly rowsRead: () => number;
  readonly rowsWritten: () => number;
  readonly billedWriteRows: () => number;
  readonly totalBoundWriteBytes: () => number;
  readonly reset: () => void;
  readonly restore: () => void;
}

type MeteredStatement = {
  readonly cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  readonly boundBytes: number;
};

/**
 * Wraps `sql.exec` and records statement, row, and 4 KiB-billed write metrics.
 * Metrics are computed from retained cursors so both eager and lazily consumed statements count.
 */
export function wrapSqlWithBillingMeter(sql: SqlStorage): SqlBillingMeter {
  const originalExec = sql.exec.bind(sql);
  let statements: MeteredStatement[] = [];

  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = originalExec(query, ...bindings);
    statements.push({
      cursor: cursor as SqlStorageCursor<Record<string, SqlStorageValue>>,
      boundBytes: boundBytesOf(bindings),
    });
    return cursor;
  }) as typeof sql.exec;

  const writes = () => statements.filter((statement) => statement.cursor.rowsWritten > 0);

  return {
    statements: () => statements.length,
    rowsRead: () => statements.reduce((sum, statement) => sum + statement.cursor.rowsRead, 0),
    rowsWritten: () => statements.reduce((sum, statement) => sum + statement.cursor.rowsWritten, 0),
    billedWriteRows: () =>
      writes().reduce(
        (sum, statement) =>
          sum +
          Math.max(
            statement.cursor.rowsWritten,
            billedRowsForBytes(statement.boundBytes),
          ),
        0,
      ),
    totalBoundWriteBytes: () =>
      writes().reduce((sum, statement) => sum + statement.boundBytes, 0),
    reset: () => {
      statements = [];
    },
    restore: () => {
      sql.exec = originalExec as SqlStorage["exec"];
      statements = [];
    },
  };
}
