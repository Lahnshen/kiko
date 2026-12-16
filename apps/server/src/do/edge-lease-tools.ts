import { ROOT_SESSION } from "agents/harness/pi";
import { MAIN_THREAD_ID } from "@kiko/protocol";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Threads } from "../channels/Threads.js";
import { summarizeEntries } from "../channels/summary.js";
import { createHmacTokenCodec } from "../lib/crypto.js";
import { DoEnv } from "../platform/DoEnv.js";
import { DoStorage } from "../platform/DoStorage.js";
import { allowedSpec, chatModelSpec, parseModelSpec, resolveModel } from "../runtime/model-spec.js";
import { Models } from "../runtime/Models.js";
import { Settings } from "../storage/Settings.js";

export interface PendingDoToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface TurnSliceToolResult {
  readonly id: string;
  readonly name: string;
  readonly ok: boolean;
  readonly output?: unknown;
  readonly error?: string;
}

export const EDGE_COMMIT_TOKEN_PREFIX = "ect1.";
export const MAX_TOOL_BATCH_CALLS = 16;
export const MAX_TOOL_BATCH_DEDUPE_ENTRIES = 64;

export interface CommitTokenPayload {
  readonly v: 1;
  readonly leaseId: string;
  readonly owner: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly exp: number;
}

const CommitTokenPayloadSchema = Schema.Struct({
  v: Schema.Literal(1),
  leaseId: Schema.String,
  owner: Schema.String,
  sessionId: Schema.String,
  turnId: Schema.String,
  exp: Schema.Number,
});
const decodeCommitTokenPayload = Schema.decodeUnknownOption(CommitTokenPayloadSchema);

const commitTokenCodec = createHmacTokenCodec<CommitTokenPayload>({
  domain: "tock:edge-commit:v1",
  tokenPrefix: EDGE_COMMIT_TOKEN_PREFIX,
  signingPrefix: "ect1:",
  validate(value): CommitTokenPayload | null {
    const decoded = decodeCommitTokenPayload(value);
    if (Option.isNone(decoded)) return null;
    const p = decoded.value;
    return p.leaseId.trim() && p.owner.trim() && p.sessionId.trim() && p.turnId.trim() && Number.isFinite(p.exp)
      ? p
      : null;
  },
});

export async function signCommitToken(payload: CommitTokenPayload, masterKey: string): Promise<string> {
  return commitTokenCodec.sign(payload, masterKey.trim());
}

export async function verifyCommitToken(
  token: string,
  masterKey: string,
  now: number = Date.now(),
): Promise<CommitTokenPayload | null> {
  const trimmedKey = masterKey.trim();
  if (!trimmedKey) return null;
  const payload = await commitTokenCodec.verify(token, trimmedKey);
  return payload && payload.exp > now ? payload : null;
}

type CommitTokenCheck =
  | { readonly ok: true; readonly payload: CommitTokenPayload }
  | { readonly ok: false; readonly reason: "invalid_commit_token" | "lease_expired" };

async function checkCommitToken(token: string, masterKey: string, now: number): Promise<CommitTokenCheck> {
  const trimmedKey = masterKey.trim();
  if (!trimmedKey) return { ok: false, reason: "invalid_commit_token" };
  const payload = await commitTokenCodec.verify(token, trimmedKey);
  if (!payload) return { ok: false, reason: "invalid_commit_token" };
  if (payload.exp <= now) return { ok: false, reason: "lease_expired" };
  return { ok: true, payload };
}

export interface WarmTurnContextRequest {
  readonly owner: string;
  readonly sessionId?: string;
}

export interface WarmTurnContextResult {
  readonly ok: true;
  readonly warmedAt: number;
  readonly modelId?: string;
  readonly providerId?: string;
  readonly hasCredentials: boolean;
}

const sessionAlive = (sql: SqlStorage, sessionId: string): boolean => {
  if (!sessionId || sessionId === ROOT_SESSION) return true;
  const id = Number(sessionId);
  if (!Number.isSafeInteger(id) || id < 1) return false;
  try {
    return (
      sql
        .exec<{ id: number }>("SELECT id FROM pi_conversations WHERE id = ? LIMIT 1", id)
        .toArray().length > 0
    );
  } catch {
    return false;
  }
};

/** Warms settings, provider credentials, and session liveness in parallel with zero SQLite writes. */
export const warmTurnContext = Effect.fn("EdgeLease.warmTurnContext")(function* (
  request: WarmTurnContextRequest,
) {
  const env = yield* DoEnv;
  const settings = yield* Settings;
  const models = yield* Models;
  const { sql } = yield* DoStorage;
  const warmedAt = yield* Clock.currentTimeMillis;
  const sessionId = request.sessionId?.trim();

  const warmed = yield* Effect.all(
    {
      settings: settings.get(),
      credentials: Effect.gen(function* () {
        yield* models.ready();
        return yield* Effect.promise(() => models.credentials.list());
      }),
      alive: sessionId
        ? Effect.sync(() => sessionAlive(sql, sessionId))
        : Effect.succeed(true),
    },
    { concurrency: "unbounded" },
  );

  const spec = allowedSpec(env, warmed.settings.model) ?? chatModelSpec(env, warmed.settings.model);
  const model = resolveModel(models.registry, spec, env);
  const parsed = parseModelSpec(spec);
  const modelId = model?.id ?? parsed?.id;
  const providerId = model?.provider ?? parsed?.provider;

  return {
    ok: true,
    warmedAt,
    ...(modelId !== undefined ? { modelId } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    hasCredentials: warmed.credentials.length > 0,
  } satisfies WarmTurnContextResult;
});

export type EdgeToolExecutor = (call: PendingDoToolCall) => Effect.Effect<TurnSliceToolResult>;

export interface EdgeToolBatchRequest {
  readonly leaseId: string;
  readonly turnId: string;
  readonly sessionId: string;
  readonly commitToken: string;
  readonly calls: readonly PendingDoToolCall[];
  readonly batchSeq?: number;
  readonly maxDurationMs?: number;
}

export interface ExecuteEdgeToolBatchDeps {
  readonly owner: string;
  readonly masterKey: string;
  readonly executeTool?: EdgeToolExecutor;
  readonly now?: () => number;
}

export type EdgeToolBatchFailureReason =
  | "invalid_commit_token"
  | "lease_expired"
  | "empty_batch"
  | "tool_executor_unavailable";

export type EdgeToolBatchResult =
  | {
      readonly ok: true;
      readonly results: readonly TurnSliceToolResult[];
      readonly durationMs: number;
      readonly deduplicated?: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: EdgeToolBatchFailureReason;
      readonly message: string;
    };

type EdgeToolBatchSuccess = Extract<EdgeToolBatchResult, { readonly ok: true }>;

const batchReplayCache = new Map<string, EdgeToolBatchSuccess>();

const batchCacheKey = (request: EdgeToolBatchRequest): string => {
  const seq = request.batchSeq;
  if (seq !== undefined && Number.isFinite(seq)) {
    return `${request.leaseId}\u0000${request.turnId}\u0000${Math.trunc(seq)}`;
  }
  return `${request.leaseId}\u0000${request.turnId}\u0000calls:${JSON.stringify(request.calls)}`;
};

const rememberBatch = (key: string, result: EdgeToolBatchSuccess): void => {
  batchReplayCache.delete(key);
  batchReplayCache.set(key, result);
  while (batchReplayCache.size > MAX_TOOL_BATCH_DEDUPE_ENTRIES) {
    const oldest = batchReplayCache.keys().next().value;
    if (oldest === undefined) break;
    batchReplayCache.delete(oldest);
  }
};

const errorMessage = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message;
  return typeof cause === "string" ? cause : String(cause);
};

/** Verifies the lease commit token, executes a bounded batch of DO tools, and caches replay by batchSeq. */
export const executeEdgeToolBatch = Effect.fn("EdgeLease.executeEdgeToolBatch")(function* (
  request: EdgeToolBatchRequest,
  deps: ExecuteEdgeToolBatchDeps,
): Effect.fn.Return<EdgeToolBatchResult> {
  const now = deps.now ? deps.now() : yield* Clock.currentTimeMillis;
  const token = yield* Effect.promise(() => checkCommitToken(request.commitToken, deps.masterKey, now));
  if (!token.ok) {
    return {
      ok: false,
      reason: token.reason,
      message:
        token.reason === "lease_expired"
          ? "Lease commit token has expired"
          : "Commit token is missing, invalid, or expired",
    } satisfies EdgeToolBatchResult;
  }

  const payload = token.payload;
  if (
    payload.owner !== deps.owner ||
    payload.leaseId !== request.leaseId ||
    payload.turnId !== request.turnId ||
    payload.sessionId !== request.sessionId
  ) {
    return {
      ok: false,
      reason: "invalid_commit_token",
      message: "Commit token does not match lease, owner, session, or turn identity",
    } satisfies EdgeToolBatchResult;
  }

  if (request.calls.length === 0) {
    return {
      ok: false,
      reason: "empty_batch",
      message: "Tool batch has no calls to execute",
    } satisfies EdgeToolBatchResult;
  }

  const executor = deps.executeTool;
  if (!executor) {
    return {
      ok: false,
      reason: "tool_executor_unavailable",
      message: "Edge tool executor is unavailable",
    } satisfies EdgeToolBatchResult;
  }

  const key = batchCacheKey(request);
  const cached = batchReplayCache.get(key);
  if (cached) {
    return { ...cached, deduplicated: true } satisfies EdgeToolBatchResult;
  }

  const maxDurationMs =
    request.maxDurationMs !== undefined && Number.isFinite(request.maxDurationMs)
      ? Math.max(0, Math.trunc(request.maxDurationMs))
      : undefined;
  const calls = request.calls.slice(0, MAX_TOOL_BATCH_CALLS);
  const results: TurnSliceToolResult[] = [];

  for (const [index, call] of calls.entries()) {
    if (maxDurationMs !== undefined && index > 0) {
      const current = deps.now ? deps.now() : yield* Clock.currentTimeMillis;
      if (current - now >= maxDurationMs) {
        results.push({
          id: call.id,
          name: call.name,
          ok: false,
          error: "batch_timeout",
        });
        continue;
      }
    }
    const result = yield* executor(call).pipe(
      Effect.catchCause((cause) =>
        Effect.succeed({
          id: call.id,
          name: call.name,
          ok: false,
          error: errorMessage(Cause.squash(cause)),
        } satisfies TurnSliceToolResult),
      ),
    );
    results.push(result);
  }

  const endedAt = deps.now ? deps.now() : yield* Clock.currentTimeMillis;
  const success = {
    ok: true,
    results,
    durationMs: Math.max(0, endedAt - now),
  } satisfies EdgeToolBatchSuccess;
  rememberBatch(key, success);
  return success;
});

/** Folds a committed edge slice into the session's thread summary row without failing the commit. */
export const foldEdgeThreadMeta = Effect.fn("EdgeLease.foldEdgeThreadMeta")(function* (
  threads: Threads["Service"],
  commit: {
    readonly sessionId: string;
    readonly entries: ReadonlyArray<{ readonly role: string; readonly content: string }>;
  },
  at: number,
) {
  if (commit.entries.length === 0) return;
  const threadId =
    (yield* threads.threadOfSession(commit.sessionId)) ??
    (commit.sessionId === ROOT_SESSION ? MAIN_THREAD_ID : undefined);
  if (!threadId) return;
  const summary = summarizeEntries(
    commit.entries.map((entry) => ({
      model: [{ role: entry.role, content: entry.content, timestamp: at }],
    })),
  );
  if (summary.messageCount === 0) return;
  yield* threads.replied(threadId, at, summary).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("EdgeLease.foldEdgeThreadMeta failed", Cause.squash(cause)),
    ),
  );
});
