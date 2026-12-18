import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

interface GuardBudget {
  readonly maxConsecutiveIdentical: number;
  readonly maxSubrequestsPerSlice: number;
  /** Optional SQLite row-write budget for one alarm/request slice; unset or <= 0 means no advisory limit (still counted). */
  readonly maxSqlWritesPerSlice?: number;
}

const DEFAULT_GUARD_BUDGET: GuardBudget = {
  maxConsecutiveIdentical: 3,
  maxSubrequestsPerSlice: 35,
  maxSqlWritesPerSlice: 100,
};

/** Budget snapshot of one alarm/request slice. Counters are advisory telemetry; `resetSlice` clears them. */
export interface SliceStats {
  readonly subrequests: number;
  readonly sqlWrites: number;
  readonly subrequestLimit: number;
  readonly sqlWriteLimit: number | null;
}

export const UPDATE_AFTER_MS = 60_000;
const MAX_TOOL_RESULT_CHARS = 12_000;

export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "memory_search",
  "task_list",
  "file_read",
  "skill_read",
  "mcp_discover",
  "backend_discover",
  "read_history",
  "html_preview",
  "web_fetch",
  // Reading the owner's own computer (a server linked with the setup command) changes nothing on it.
  "computer_read_file",
  "computer_list_files",
]);

export type BudgetNudgeAction = { readonly kind: "update"; readonly note: string };

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

export function clipToolResult(text: string, maxChars = MAX_TOOL_RESULT_CHARS): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n...[truncated ${omitted} chars]`;
}

/** When the agent last told the owner something this turn, and whether it was already nudged since. */
interface TurnBudget {
  lastUpdateAt: number;
  nudged: boolean;
}

/** The slice already made as many outbound subrequests as its budget allows. */
export class SubrequestBudgetError extends Schema.TaggedError<SubrequestBudgetError>()(
  "SubrequestBudgetError",
  {
    limit: Schema.Number,
  },
) {
  override get message(): string {
    return `subrequest_budget_exceeded_${this.limit}`;
  }
}

const MAX_GUARD_TRACKED_SESSIONS = 1024;

/** Bounds a FIFO map (oldest inserted evicted first). */
const boundFifo = <K, V>(map: Map<K, V>): void => {
  while (map.size > MAX_GUARD_TRACKED_SESSIONS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
};

/** Per-DO execution guards: the subrequest budget of one alarm/request slice, turn nudges and the identical-call loop guard. */
export class Guards extends Context.Service<
  Guards,
  {
    readonly resetSlice: () => Effect.Effect<void>;
    readonly recordSubrequest: (
      n?: number,
    ) => Effect.Effect<{ allowed: boolean; used: number; limit: number }>;
    readonly recordSqlWrites: (
      n?: number,
    ) => Effect.Effect<{ allowed: boolean; used: number; limit: number | null }>;
    readonly sliceStats: () => Effect.Effect<SliceStats>;
    readonly startTurn: (sessionId: string, now?: number) => Effect.Effect<void>;
    readonly noteSpoke: (sessionId: string, now?: number) => Effect.Effect<void>;
    readonly checkTurnNudge: (
      sessionId: string,
      now?: number,
    ) => Effect.Effect<BudgetNudgeAction | null>;
    readonly checkLoop: (
      sessionId: string,
      toolName: string,
      args: unknown,
    ) => Effect.Effect<{ blocked: boolean; count: number }>;
  }
>()("@kiko/server/runtime/Guards") {}

export const layerWith = (budget: GuardBudget) =>
  Layer.sync(Guards, () => {
    const lastCallBySession = new Map<string, { sig: string; count: number }>();
    const turnBudgets = new Map<string, TurnBudget>();
    let sliceSubrequests = 0;
    let sliceSqlWrites = 0;
    const sqlWriteLimit =
      budget.maxSqlWritesPerSlice !== undefined && budget.maxSqlWritesPerSlice > 0
        ? budget.maxSqlWritesPerSlice
        : null;
    const at = (now: number | undefined) =>
      now === undefined ? Clock.currentTimeMillis : Effect.succeed(now);

    return Guards.of({
      resetSlice: Effect.fn("Guards.resetSlice")(() =>
        Effect.sync(() => {
          sliceSubrequests = 0;
          sliceSqlWrites = 0;
        }),
      ),
      recordSubrequest: Effect.fn("Guards.recordSubrequest")((n: number = 1) =>
        Effect.sync(() => {
          sliceSubrequests += n;
          return {
            allowed: sliceSubrequests <= budget.maxSubrequestsPerSlice,
            used: sliceSubrequests,
            limit: budget.maxSubrequestsPerSlice,
          };
        }),
      ),
      recordSqlWrites: Effect.fn("Guards.recordSqlWrites")((n: number = 1) =>
        Effect.sync(() => {
          sliceSqlWrites += n;
          return {
            allowed: sqlWriteLimit === null || sliceSqlWrites <= sqlWriteLimit,
            used: sliceSqlWrites,
            limit: sqlWriteLimit,
          };
        }),
      ),
      sliceStats: Effect.fn("Guards.sliceStats")(() =>
        Effect.sync(
          () =>
            ({
              subrequests: sliceSubrequests,
              sqlWrites: sliceSqlWrites,
              subrequestLimit: budget.maxSubrequestsPerSlice,
              sqlWriteLimit,
            }) satisfies SliceStats,
        ),
      ),
      startTurn: Effect.fn("Guards.startTurn")(function* (sessionId: string, now?: number) {
        const time = yield* at(now);
        turnBudgets.delete(sessionId);
        turnBudgets.set(sessionId, { lastUpdateAt: time, nudged: false });
        boundFifo(turnBudgets);
      }),
      noteSpoke: Effect.fn("Guards.noteSpoke")(function* (sessionId: string, now?: number) {
        const time = yield* at(now);
        const tb = turnBudgets.get(sessionId);
        if (tb) {
          tb.lastUpdateAt = time;
          tb.nudged = false;
        }
      }),
      checkTurnNudge: Effect.fn("Guards.checkTurnNudge")(function* (
        sessionId: string,
        now?: number,
      ) {
        const time = yield* at(now);
        const tb = turnBudgets.get(sessionId);
        if (!tb || tb.nudged || time - tb.lastUpdateAt < UPDATE_AFTER_MS) return null;
        tb.nudged = true;
        return {
          kind: "update",
          note: "turn_budget_update: Over a minute has passed without a status update. Briefly tell the owner what you found so far and what you are trying next.",
        } satisfies BudgetNudgeAction;
      }),
      checkLoop: Effect.fn("Guards.checkLoop")(
        (sessionId: string, toolName: string, args: unknown) =>
          Effect.sync(() => {
            const sig = `${toolName}:${stableJson(args ?? null)}`;
            const prev = lastCallBySession.get(sessionId);
            const count = prev && prev.sig === sig ? prev.count + 1 : 1;
            // Refresh insertion order so eviction is FIFO by last activity.
            lastCallBySession.delete(sessionId);
            lastCallBySession.set(sessionId, { sig, count });
            boundFifo(lastCallBySession);
            return { blocked: count > budget.maxConsecutiveIdentical, count };
          }),
      ),
    });
  });

export const layer = layerWith(DEFAULT_GUARD_BUDGET);
