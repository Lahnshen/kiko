import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  MAX_TOOL_BATCH_CALLS,
  commitTurnSlice,
  executeEdgeToolBatch,
  signCommitToken,
  warmTurnContext,
  type CommitTokenPayload,
  type ExecuteEdgeToolBatchDeps,
  type PendingDoToolCall,
} from "../src/do/edge-lease.js";
import type { TockDO } from "../src/do/index.js";
import type { WorkerEnv } from "../src/worker-env.js";

const testEnv = env as unknown as WorkerEnv;
const MASTER_KEY = "edge-lease-batch-test-master-key-2026";
const NOW = 1_780_000_000_000;
const IDENTITY = {
  owner: "alice@test",
  leaseId: "lease_batch",
  sessionId: "sess_batch",
  turnId: "turn_batch",
} as const;

function makeToken(
  overrides: Partial<CommitTokenPayload> = {},
  exp = NOW + 60_000,
): Promise<string> {
  return signCommitToken(
    {
      v: 1,
      ...IDENTITY,
      exp,
      ...overrides,
    },
    MASTER_KEY,
  );
}

function batchDeps(
  executeTool: ExecuteEdgeToolBatchDeps["executeTool"],
  overrides: Partial<ExecuteEdgeToolBatchDeps> = {},
): ExecuteEdgeToolBatchDeps {
  return {
    owner: IDENTITY.owner,
    masterKey: MASTER_KEY,
    now: () => NOW,
    ...(executeTool ? { executeTool } : {}),
    ...overrides,
  };
}

describe("warmTurnContext", () => {
  it("warms settings, credentials, and session liveness with 0 SQLite writes", async () => {
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(`edge-warm-${crypto.randomUUID()}`),
    ) as DurableObjectStub<TockDO>;

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      const original = sql.exec.bind(sql);
      let rowsWritten = 0;
      sql.exec = ((query: string, ...bindings: unknown[]) => {
        const cursor = original(query, ...bindings);
        rowsWritten += cursor.rowsWritten;
        return cursor;
      }) as typeof sql.exec;
      try {
        const withoutSession = await instance.domain.runPromise(
          warmTurnContext({ owner: "alice@test" }),
        );
        const withSession = await instance.domain.runPromise(
          warmTurnContext({ owner: "alice@test", sessionId: "1" }),
        );
        return { withoutSession, withSession, rowsWritten };
      } finally {
        sql.exec = original;
      }
    });

    expect(outcome.withoutSession).toMatchObject({ ok: true, hasCredentials: false });
    expect(outcome.withoutSession.warmedAt).toEqual(expect.any(Number));
    expect(outcome.withoutSession.modelId).toBeTruthy();
    expect(outcome.withoutSession.providerId).toBeTruthy();
    expect(outcome.withSession).toMatchObject({ ok: true });
    expect(outcome.rowsWritten).toBe(0);
  });
});

describe("executeEdgeToolBatch", () => {
  it("batches multiple tool calls in one invocation and returns ordered results", async () => {
    const calls: PendingDoToolCall[] = [
      { id: "call-1", name: "memory_search", arguments: '{"q":"one"}' },
      { id: "call-2", name: "memory_save", arguments: '{"q":"two"}' },
      { id: "call-3", name: "file_read", arguments: '{"path":"/workspace/a.md"}' },
    ];
    const executed: string[] = [];
    const deps = batchDeps((call) =>
      Effect.sync(() => {
        executed.push(call.id);
        return { id: call.id, name: call.name, ok: true, output: call.arguments };
      }),
    );

    const result = await Effect.runPromise(
      executeEdgeToolBatch(
        {
          ...IDENTITY,
          commitToken: await makeToken(),
          calls,
          batchSeq: 1,
        },
        deps,
      ),
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.results).toHaveLength(3);
      expect(result.results.map((entry) => entry.id)).toEqual(["call-1", "call-2", "call-3"]);
      expect(result.results.every((entry) => entry.ok)).toBe(true);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(executed).toEqual(["call-1", "call-2", "call-3"]);
  });

  it("rejects invalid, tampered, mismatched, and expired commit tokens with typed results", async () => {
    const calls: PendingDoToolCall[] = [{ id: "call-1", name: "memory_search", arguments: "{}" }];
    const validToken = await makeToken();
    const lastChar = validToken.slice(-1);
    const tampered = `${validToken.slice(0, -1)}${lastChar === "A" ? "B" : "A"}`;
    let executed = 0;
    const deps = batchDeps((call) =>
      Effect.sync(() => {
        executed += 1;
        return { id: call.id, name: call.name, ok: true };
      }),
    );

    const invalid = await Effect.runPromise(
      executeEdgeToolBatch({ ...IDENTITY, commitToken: "not-a-commit-token", calls }, deps),
    );
    expect(invalid).toMatchObject({ ok: false, reason: "invalid_commit_token" });

    const tamperedResult = await Effect.runPromise(
      executeEdgeToolBatch({ ...IDENTITY, commitToken: tampered, calls }, deps),
    );
    expect(tamperedResult).toMatchObject({ ok: false, reason: "invalid_commit_token" });

    const mismatched = await Effect.runPromise(
      executeEdgeToolBatch(
        { ...IDENTITY, commitToken: await makeToken({ owner: "bob@test" }), calls },
        deps,
      ),
    );
    expect(mismatched).toMatchObject({ ok: false, reason: "invalid_commit_token" });

    const expired = await Effect.runPromise(
      executeEdgeToolBatch(
        { ...IDENTITY, commitToken: await makeToken({}, NOW - 1_000), calls },
        deps,
      ),
    );
    expect(expired).toMatchObject({ ok: false, reason: "lease_expired" });
    expect(executed).toBe(0);
  });

  it("returns typed empty_batch and tool_executor_unavailable failures", async () => {
    const token = await makeToken();
    const executor = batchDeps((call) =>
      Effect.succeed({ id: call.id, name: call.name, ok: true }),
    );

    const empty = await Effect.runPromise(
      executeEdgeToolBatch({ ...IDENTITY, commitToken: token, calls: [] }, executor),
    );
    expect(empty).toMatchObject({ ok: false, reason: "empty_batch" });

    const unavailable = await Effect.runPromise(
      executeEdgeToolBatch(
        {
          ...IDENTITY,
          commitToken: token,
          calls: [{ id: "call-1", name: "memory_search", arguments: "{}" }],
        },
        batchDeps(undefined),
      ),
    );
    expect(unavailable).toMatchObject({ ok: false, reason: "tool_executor_unavailable" });
  });

  it("deduplicates replays by (leaseId, turnId, batchSeq) without re-executing tools", async () => {
    const leaseId = `lease_replay_${crypto.randomUUID()}`;
    const turnId = `turn_replay_${crypto.randomUUID()}`;
    const calls: PendingDoToolCall[] = [
      { id: "side-effect-1", name: "memory_save", arguments: '{"q":"once"}' },
      { id: "side-effect-2", name: "file_write", arguments: '{"path":"/workspace/x.md"}' },
    ];
    let executions = 0;
    const deps = batchDeps((call) =>
      Effect.sync(() => {
        executions += 1;
        return { id: call.id, name: call.name, ok: true, output: "done" };
      }),
    );
    const request = {
      ...IDENTITY,
      leaseId,
      turnId,
      commitToken: await makeToken({ leaseId, turnId }),
      calls,
      batchSeq: 7,
    };

    const first = await Effect.runPromise(executeEdgeToolBatch(request, deps));
    const replay = await Effect.runPromise(executeEdgeToolBatch(request, deps));
    expect(first.ok).toBe(true);
    expect(executions).toBe(2);
    expect(replay.ok).toBe(true);
    if (first.ok && replay.ok) {
      expect(replay.deduplicated).toBe(true);
      expect(replay.results).toEqual(first.results);
    }

    const nextBatch = await Effect.runPromise(
      executeEdgeToolBatch({ ...request, batchSeq: 8 }, deps),
    );
    expect(nextBatch.ok).toBe(true);
    expect(executions).toBe(4);
  });

  it("enforces MAX_TOOL_BATCH_CALLS per batch invocation", async () => {
    expect(MAX_TOOL_BATCH_CALLS).toBe(16);
    const leaseId = `lease_cap_${crypto.randomUUID()}`;
    const turnId = `turn_cap_${crypto.randomUUID()}`;
    const calls: PendingDoToolCall[] = Array.from(
      { length: MAX_TOOL_BATCH_CALLS + 5 },
      (_, index) => ({
        id: `cap-${index}`,
        name: "memory_search",
        arguments: JSON.stringify({ index }),
      }),
    );
    const executed: string[] = [];
    const deps = batchDeps((call) =>
      Effect.sync(() => {
        executed.push(call.id);
        return { id: call.id, name: call.name, ok: true };
      }),
    );

    const result = await Effect.runPromise(
      executeEdgeToolBatch(
        {
          ...IDENTITY,
          leaseId,
          turnId,
          commitToken: await makeToken({ leaseId, turnId }),
          calls,
          batchSeq: 1,
        },
        deps,
      ),
    );

    expect(executed).toHaveLength(MAX_TOOL_BATCH_CALLS);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.results).toHaveLength(MAX_TOOL_BATCH_CALLS);
      expect(result.results[0]?.id).toBe("cap-0");
      expect(result.results.at(-1)?.id).toBe(`cap-${MAX_TOOL_BATCH_CALLS - 1}`);
    }
  });
});

describe("commitTurnSlice typed returns and thread-meta folding", () => {
  it("never throws on invalid or expired commit tokens and does not invoke persistence", async () => {
    let persisted = 0;
    const deps = {
      owner: IDENTITY.owner,
      masterKey: MASTER_KEY,
      now: () => NOW,
      persistEntries: () =>
        Effect.sync(() => {
          persisted += 1;
          return 1;
        }),
    };
    const commit = {
      ...IDENTITY,
      seq: 0,
      entries: [{ role: "assistant" as const, content: "ignored" }],
      commitToken: "ect1.invalid.token",
    };

    const invalid = await Effect.runPromise(commitTurnSlice(commit, deps));
    expect(invalid).toMatchObject({ ok: false, reason: "invalid_commit_token" });

    const expired = await Effect.runPromise(
      commitTurnSlice(
        { ...commit, commitToken: await makeToken({}, NOW - 1_000) },
        deps,
      ),
    );
    expect(expired).toMatchObject({ ok: false, reason: "invalid_commit_token" });
    expect(persisted).toBe(0);
  });

  it("folds thread meta on successful commits through the injected hook", async () => {
    let folded: { readonly entries: number; readonly aborted: boolean } | undefined;
    const commitToken = await makeToken();
    const result = await Effect.runPromise(
      commitTurnSlice(
        {
          ...IDENTITY,
          seq: 0,
          entries: [{ role: "assistant", content: "edge reply" }],
          commitToken,
        },
        {
          owner: IDENTITY.owner,
          masterKey: MASTER_KEY,
          now: () => NOW,
          persistEntries: (commit) => Effect.succeed(commit.entries.length),
          foldThreadMeta: (_commit, outcome) =>
            Effect.sync(() => {
              folded = { entries: outcome.committedEntries, aborted: outcome.aborted };
            }),
        },
      ),
    );

    expect(result).toMatchObject({ ok: true, committedEntries: 1, aborted: false });
    expect(folded).toEqual({ entries: 1, aborted: false });
  });
});
