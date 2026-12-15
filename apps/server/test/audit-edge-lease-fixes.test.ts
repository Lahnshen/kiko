import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeArtifactCommand } from "../src/do/artifact-ops.js";
import {
  prepareTockTurnLease,
  type LivingDeltaCommit,
  type TurnLeaseResponse,
  type TurnSliceCommit,
  type TurnSliceCommitResult,
} from "../src/do/edge-lease.js";
import type { TockDO } from "../src/do/index.js";
import { handleEdgeChatStreamRequest, runScheduledLivingPoll } from "../src/edge/edge-lease-handlers.js";
import { sealEdgeIoTicket } from "../src/edge/io-ticket.js";
import { handlePublicArtifactRequest } from "../src/http/artifacts.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, routinesWith, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;
const MASTER_KEY = "audit-f3-edge-lease-master-key-2026";

const freshDo = (prefix: string) =>
  testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(`${prefix}-${crypto.randomUUID()}@test`)) as DurableObjectStub<TockDO>;

function makeScheduledController(scheduledTime = Date.now()): ScheduledController {
  return { cron: "*/5 * * * *", scheduledTime, noRetry() {} };
}

class FakeR2 {
  readonly objects = new Map<string, string>();
  async put(key: string, value: unknown): Promise<void> {
    this.objects.set(key, typeof value === "string" ? value : String(value));
  }
  async get(key: string): Promise<{ readonly text: () => Promise<string> } | null> {
    const body = this.objects.get(key);
    return body === undefined ? null : { text: async () => body };
  }
  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}

class FakeKV {
  readonly store = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("F3 bug 1: Anthropic URL, x-opencode-session, and AI gateway URL handling", () => {
  it("builds Anthropic upstream URLs for /v1 and non-/v1 bases and injects x-opencode-session for OpenCode providers", async () => {
    const stub = freshDo("audit-f3-lease-url-headers");
    await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const anthropicLease = await domain.runPromise(
        prepareTockTurnLease(
          {
            owner: "alice@test",
            sessionId: "sess-opencode",
            text: "hello anthropic",
            model: "opencode-go/claude-haiku-5-5",
          },
          testEnv,
        ),
      );
      expect(anthropicLease.providerRequest.url).toBe(
        "https://opencode.ai/inference/go/anthropic/v1/messages",
      );
      expect(anthropicLease.providerRequest.headers["x-opencode-session"]).toBe("sess-opencode");
      expect(JSON.parse(anthropicLease.providerRequest.body)).toMatchObject({
        messages: [{ role: "user", content: "hello anthropic" }],
      });

      const zenLease = await domain.runPromise(
        prepareTockTurnLease(
          {
            owner: "alice@test",
            sessionId: "sess-zen",
            text: "hello zen",
            model: "opencode/claude-fable-5",
          },
          testEnv,
        ),
      );
      expect(zenLease.providerRequest.url).toBe("https://opencode.ai/inference/anthropic/v1/messages");
      expect(zenLease.providerRequest.headers["x-opencode-session"]).toBe("sess-zen");

      const gatewayEnv: WorkerEnv = {
        ...testEnv,
        AI_GATEWAY_URL: "https://gateway.example.test/anthropic/v1",
      };
      const gatewayLease = await domain.runPromise(
        prepareTockTurnLease(
          {
            owner: "alice@test",
            sessionId: "sess-gateway",
            text: "hello gateway",
            model: "opencode-go/claude-haiku-5-5",
          },
          gatewayEnv,
        ),
      );
      expect(gatewayLease.providerRequest.url).toBe(
        "https://gateway.example.test/anthropic/v1/messages",
      );
      expect(gatewayLease.providerRequest.headers["x-opencode-session"]).toBe("sess-gateway");
    });
  });

  it("does not re-apply env.AI_GATEWAY_URL over a lease provider URL that already carries the full path", async () => {
    const nowMs = 1_780_000_000_000;
    const providerUrl = "https://opencode.ai/inference/go/openai/v1/chat/completions";
    const ticket = await sealEdgeIoTicket(
      {
        v: 1,
        jti: "jti-stream",
        owner: "alice@test",
        sessionId: "sess-stream",
        turnId: "turn-stream",
        exp: nowMs + 60_000,
        maxSubrequests: 4,
        secrets: [],
      },
      MASTER_KEY,
      { now: nowMs },
    );
    const lease: TurnLeaseResponse = {
      leaseId: "lease_stream",
      turnId: "turn-stream",
      sessionId: "sess-stream",
      providerRequest: {
        url: providerUrl,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "deepseek-v4.1-flash", stream: true }),
      },
      ticket,
      commitToken: "commit-token",
      expiresAt: nowMs + 60_000,
      missingSecrets: [],
    };
    const stub = {
      prepareTurnLease: async () => lease,
      commitTurnSlice: async (commit: TurnSliceCommit): Promise<TurnSliceCommitResult> => ({
        ok: true,
        leaseId: commit.leaseId,
        turnId: commit.turnId,
        seq: commit.seq,
        committedEntries: commit.entries.length,
        toolResults: [],
        aborted: false,
      }),
    } as unknown as DurableObjectStub<TockDO>;
    const sse = [
      'data: {"choices":[{"delta":{"content":"Gateway ok"},"finish_reason":"stop"}]}\n',
      "data: [DONE]\n\n",
    ];
    const seenUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      seenUrls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of sse) controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );
    });
    const envWithGateway: WorkerEnv = {
      ...testEnv,
      VAULT_MASTER_KEY: MASTER_KEY,
      AI_GATEWAY_URL: "https://gateway.example.test/v1/opencode",
    };
    const response = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "hello gateway", sessionId: "sess-stream" }),
        }),
        envWithGateway,
        "alice@test",
        stub,
        nowMs,
      ),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Gateway ok");
    expect(seenUrls).toEqual([providerUrl]);
  });
});

describe("F3 bug 2: edge chat commits both user and assistant transcript entries", () => {
  it("prepends the user prompt before the assistant entry in commitTurnSlice", async () => {
    const nowMs = 1_780_000_000_000;
    const ticket = await sealEdgeIoTicket(
      {
        v: 1,
        jti: "jti-chat",
        owner: "alice@test",
        sessionId: "sess-chat",
        turnId: "turn-chat",
        exp: nowMs + 60_000,
        maxSubrequests: 4,
        secrets: [],
      },
      MASTER_KEY,
      { now: nowMs },
    );
    const lease: TurnLeaseResponse = {
      leaseId: "lease_chat",
      turnId: "turn-chat",
      sessionId: "sess-chat",
      providerRequest: {
        url: "https://api.openai.com/v1/chat/completions",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4.1", stream: true }),
      },
      ticket,
      commitToken: "commit-token",
      expiresAt: nowMs + 60_000,
      missingSecrets: [],
    };
    const commits: TurnSliceCommit[] = [];
    const stub = {
      prepareTurnLease: async () => lease,
      commitTurnSlice: async (commit: TurnSliceCommit): Promise<TurnSliceCommitResult> => {
        commits.push(commit);
        return {
          ok: true,
          leaseId: commit.leaseId,
          turnId: commit.turnId,
          seq: commit.seq,
          committedEntries: commit.entries.length,
          toolResults: [],
          aborted: false,
        };
      },
    } as unknown as DurableObjectStub<TockDO>;
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n',
      'data: {"choices":[{"delta":{"content":"back!"},"finish_reason":"stop"}]}\n',
      "data: [DONE]\n\n",
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of sse) controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
      ),
    );
    const tasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        tasks.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const response = await Effect.runPromise(
      handleEdgeChatStreamRequest(
        new Request("https://kiko.local/api/chat/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "please remember this", sessionId: "sess-chat" }),
        }),
        { ...testEnv, VAULT_MASTER_KEY: MASTER_KEY },
        "alice@test",
        stub,
        nowMs,
        ctx,
      ),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Hello ");
    await Promise.all(tasks);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.entries.map((entry) => entry.role)).toEqual(["user", "assistant"]);
    expect(commits[0]?.entries[0]?.content).toBe("please remember this");
    expect(commits[0]?.entries[1]?.content).toBe("Hello back!");
  });
});

describe("F3 bug 3: living watch changes trigger routine execution instead of being swallowed", () => {
  it("commits edge living deltas without touching the routine last_hash column", async () => {
    const stub = freshDo("audit-f3-living-hash");
    await runInDurableObject(stub, async (instance, state) => {
      const { routines } = routinesWith(state);
      const routine = await routines.upsert({
        name: "Living Watch",
        prompt: "Report changes",
        schedule: "0 * * * *",
        scheduleType: "cron",
        checkScript: null,
        quietIfUnchanged: true,
        enabled: true,
        watchKind: "url",
        watchTarget: "https://feeds.example.com/living-hash.json",
      });
      state.storage.sql.exec(
        "UPDATE tock_routines SET last_hash = ? WHERE id = ?",
        "old-hash",
        routine.id,
      );
      const delta: LivingDeltaCommit = {
        routineId: routine.id,
        sourceEventId: "living-hash:v2",
        sourceKey: "living-hash",
        hash: "new-hash",
        payload: '{"version":"2.0.0"}',
      };
      const first = await instance.commitLivingDelta!(delta);
      expect(first).toMatchObject({ ok: true, deduplicated: false });
      const replay = await instance.commitLivingDelta!(delta);
      expect(replay).toMatchObject({ ok: true, deduplicated: true });
      const row = state.storage.sql
        .exec<{ last_hash: string | null }>("SELECT last_hash FROM tock_routines WHERE id = ?", routine.id)
        .toArray()[0];
      expect(row?.last_hash).toBe("old-hash");
    });
  });

  it("triggers the routine on a new edge delta and does not re-trigger on deduplicated replays", async () => {
    const sourceKey = `audit-f3-${crypto.randomUUID()}`;
    const watchUrl = `https://feeds.example.com/${sourceKey}.json`;
    const manifest = JSON.stringify({
      owner: "alice@test",
      watches: [{ routineId: "routine-f3", sourceKey, url: watchUrl }],
    });
    const kv = {
      async list() {
        return { keys: [{ name: "watch:manifest:f3" }], list_complete: true, cacheStatus: null };
      },
      async get(key: string) {
        return key === "watch:manifest:f3" ? manifest : null;
      },
    } as unknown as KVNamespace;
    let deduplicated = false;
    const triggers: string[] = [];
    let doGets = 0;
    const namespace = {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => {
        doGets += 1;
        return {
          commitLivingDelta: async (delta: LivingDeltaCommit) => ({
            ok: true as const,
            routineId: delta.routineId,
            sourceEventId: delta.sourceEventId,
            hash: delta.hash,
            deduplicated,
            committedAt: 1_780_000_000_000,
          }),
          triggerRoutineNow: async (routineId: string) => {
            triggers.push(routineId);
          },
        };
      },
    } as unknown as WorkerEnv["TOCK_DO"];
    let body = '{"version":"1.0.0"}';
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(body, { status: 200, headers: { etag: `"${body.length}"` } }),
    );
    const pollEnv: WorkerEnv = {
      ...testEnv,
      EDGE_KV: kv,
      VAULT_MASTER_KEY: MASTER_KEY,
      TOCK_DO: namespace,
    };
    await runScheduledLivingPoll(makeScheduledController(1_780_000_100_000), pollEnv);
    expect(doGets).toBe(1);
    expect(triggers).toEqual(["routine-f3"]);

    body = '{"version":"2.0.0"}';
    deduplicated = true;
    await runScheduledLivingPoll(makeScheduledController(1_780_000_400_000), pollEnv);
    expect(doGets).toBe(2);
    expect(triggers).toEqual(["routine-f3"]);
  });
});

describe("F3 bug 4: mutating edge/archive RPCs initialize the domain via started()", () => {
  it("starts the lifecycle for commitLivingDelta and compactColdArchive", async () => {
    const stub = freshDo("audit-f3-mutating-rpcs");
    const startCalls = await runInDurableObject(stub, async (instance) => {
      const start = vi.spyOn(instance.lifecycle, "start").mockResolvedValue(undefined);
      try {
        const delta = await instance.commitLivingDelta!({
          routineId: "routine-mutating",
          sourceEventId: "mutating:1",
          hash: "hash-1",
          payload: "payload",
        });
        expect(delta).toMatchObject({ ok: true, deduplicated: false });
        const compact = await instance.compactColdArchive!();
        expect(compact).toEqual({ archived: 0, deleted: 0, skipped: true });
        return start.mock.calls.length;
      } finally {
        start.mockRestore();
      }
    });
    expect(startCalls).toBe(2);
  });
});

describe("F3 bug 5: publication lifecycle materializes and revokes edge artifacts", () => {
  it("materializes frozen publications on create/rotate and revokes them on revoke with zero DO wakes", async () => {
    const r2 = new FakeR2();
    const kv = new FakeKV();
    const stub = freshDo("audit-f3-publication-edge");
    await runInDurableObject(stub, async (_instance, state) => {
      const edgeEnv: WorkerEnv = {
        ...testEnv,
        FILES: r2 as unknown as R2Bucket,
        EDGE_KV: kv as unknown as KVNamespace,
      };
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: edgeEnv }));
      const created = await domain.runPromise(
        Artifacts.use((artifacts) =>
          artifacts.create({
            title: "Edge Published",
            files: { "app.js": `export default function App() { return null }` },
          }),
        ),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const artifactId = created.artifact.id;
      const publicationResult = (await domain.runPromise(
        executeArtifactCommand({
          op: "createPublication",
          artifactId,
          refreshMode: "frozen",
          projections: [],
        }),
      )) as { ok: true; publication: { id: string; revocationEpoch: number }; secret: string };
      expect(publicationResult.ok).toBe(true);
      const pubId = publicationResult.publication.id;
      const oldSecret = publicationResult.secret;
      const metaKey = `pub:meta:${pubId}`;
      const meta = JSON.parse(kv.store.get(metaKey) ?? "null") as {
        pubId: string;
        owner: string;
        artifactId: string;
        refreshMode: string;
        revocationEpoch: number;
        secretHash: string;
        revokedAt: number | null;
      };
      expect(meta).toMatchObject({
        pubId,
        owner: "owner@test",
        artifactId,
        refreshMode: "frozen",
        revocationEpoch: 1,
        revokedAt: null,
      });
      expect(r2.objects.size).toBe(1);

      let stubCalls = 0;
      const noWakeStub = {
        artifactCommand: async () => {
          stubCalls += 1;
          throw new Error("unexpected_do_wake");
        },
      } as unknown as DurableObjectStub<TockDO>;
      const edgeOptions = {
        FILES: r2 as unknown as R2Bucket,
        EDGE_KV: kv as unknown as KVNamespace,
        edgeCache: null,
        now: 1_780_000_000_000,
      };
      const fetchPublic = (secret: string) => {
        const request = new Request(`https://tock.test/a/pub/owner%40test/${pubId}`, {
          headers: { "x-artifact-secret": secret },
        });
        return Effect.runPromise(
          handlePublicArtifactRequest(
            request,
            new URL(request.url),
            () => {
              stubCalls += 1;
              return noWakeStub;
            },
            edgeOptions,
          ),
        );
      };

      const served = await fetchPublic(oldSecret);
      expect(served?.status).toBe(200);
      expect(await served!.json()).toMatchObject({
        publicationId: pubId,
        artifactId,
        title: "Edge Published",
        refreshMode: "frozen",
      });

      const rotated = (await domain.runPromise(
        executeArtifactCommand({ op: "rotatePublication", artifactId, publicationId: pubId }),
      )) as { ok: true; secret: string };
      expect(rotated.ok).toBe(true);
      const newSecret = rotated.secret;
      const rotatedMeta = JSON.parse(kv.store.get(metaKey) ?? "null") as {
        revocationEpoch: number;
        secretHash: string;
      };
      expect(rotatedMeta.revocationEpoch).toBe(2);
      expect(rotatedMeta.secretHash).not.toBe(meta.secretHash);
      expect((await fetchPublic(oldSecret))?.status).toBe(404);
      expect((await fetchPublic(newSecret))?.status).toBe(200);

      const revoked = (await domain.runPromise(
        executeArtifactCommand({ op: "revokePublication", artifactId, publicationId: pubId }),
      )) as { revoked: boolean };
      expect(revoked.revoked).toBe(true);
      const revokedMeta = JSON.parse(kv.store.get(metaKey) ?? "null") as {
        revocationEpoch: number;
        revokedAt: number | null;
      };
      expect(revokedMeta.revocationEpoch).toBe(3);
      expect(revokedMeta.revokedAt).toEqual(expect.any(Number));
      expect((await fetchPublic(newSecret))?.status).toBe(404);
      expect(stubCalls).toBe(0);
    });
  });
});
