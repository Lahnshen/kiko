import { env, runInDurableObject } from "cloudflare:test";
import { WorkflowEntrypoint } from "cloudflare:workers";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TockAgentWorkflow as DevTockAgentWorkflow } from "../src/dev.js";
import {
  commitLivingDelta,
  commitTurnSlice,
  mintEdgeIoTicket,
  prepareTurnLease,
  type EdgeVaultPort,
  type LivingDeltaCommit,
  type TurnLeaseRequest,
  type TurnLeaseResponse,
  type TurnSliceCommit,
} from "../src/do/edge-lease.js";
import type { TockDO } from "../src/do/index.js";
import {
  createSealedSecretGrant,
  openEdgeIoTicket,
  sealEdgeIoTicket,
  type EdgeIoTicketPayload,
} from "../src/edge/io-ticket.js";
import worker, { TockAgentWorkflow as IndexTockAgentWorkflow } from "../src/index.js";
import { TockAgentWorkflow as SplitTockAgentWorkflow } from "../src/split.js";
import { Vault } from "../src/storage/Vault.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const baseEnv = env as unknown as WorkerEnv;
const MASTER_KEY = "test-edge-stream-wiring-master-key-2026";
const ACCESS_KEY = "test-edge-stream-access-key-2026";
const encoder = new TextEncoder();

function makeNoWakeDoNamespace() {
  let idFromNameCalls = 0;
  let getCalls = 0;
  const namespace = {
    idFromName(name: string) {
      idFromNameCalls += 1;
      return name as unknown as DurableObjectId;
    },
    get() {
      getCalls += 1;
      throw new Error("unexpected_do_wake");
    },
  } as unknown as WorkerEnv["TOCK_DO"];
  return {
    namespace,
    wakes: () => idFromNameCalls + getCalls,
  };
}

function makeTicketPayload(overrides: Partial<EdgeIoTicketPayload> = {}): EdgeIoTicketPayload {
  return {
    v: 1,
    jti: `jti-${crypto.randomUUID()}`,
    owner: "alice@test",
    sessionId: "sess-edge-1",
    turnId: "turn-edge-1",
    exp: Date.now() + 60_000,
    maxSubrequests: 12,
    secrets: [
      createSealedSecretGrant({
        name: "GITHUB_TOKEN",
        origin: "https://api.github.com",
        value: "ghp_edgeProxySecretToken_987654",
      }),
      createSealedSecretGrant({
        name: "MCP_API_KEY",
        origin: "https://mcp.example.com",
        value: "mcp_secretKeyValue_abcdef1234",
      }),
    ],
    ...overrides,
  };
}

function makeFakeKv(entries: Readonly<Record<string, string>>) {
  const store = new Map<string, string>(Object.entries(entries));
  let putCalls = 0;
  let deleteCalls = 0;
  const kv = {
    async list(options?: KVNamespaceListOptions) {
      const prefix = options?.prefix ?? "";
      const keys = [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name }));
      return {
        keys,
        list_complete: true,
        cacheStatus: null,
      };
    },
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      putCalls += 1;
      store.set(key, value);
    },
    async delete(key: string) {
      deleteCalls += 1;
      store.delete(key);
    },
  } as unknown as KVNamespace;
  return {
    kv,
    writeCount: () => putCalls + deleteCalls,
  };
}

function makeScheduledController(scheduledTime = Date.now()): ScheduledController {
  return {
    cron: "*/5 * * * *",
    scheduledTime,
    noRetry() {},
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TockAgentWorkflow entrypoint exports", () => {
  it("exports TockAgentWorkflow subclassing WorkflowEntrypoint from index.ts, split.ts, and dev.ts", () => {
    expect(IndexTockAgentWorkflow).toBeDefined();
    expect(SplitTockAgentWorkflow).toBeDefined();
    expect(DevTockAgentWorkflow).toBeDefined();
    expect(SplitTockAgentWorkflow).toBe(IndexTockAgentWorkflow);
    expect(Object.getPrototypeOf(IndexTockAgentWorkflow)).toBe(WorkflowEntrypoint);
    expect(Object.getPrototypeOf(SplitTockAgentWorkflow)).toBe(WorkflowEntrypoint);
    expect(Object.getPrototypeOf(DevTockAgentWorkflow)).toBe(WorkflowEntrypoint);
  });
});

describe("do/edge-lease helpers", () => {
  it("mints EdgeIoTicket using real Vault.exportGrantsForEdge and round-trips through openEdgeIoTicket", async () => {
    const stub = baseEnv.TOCK_DO.get(
      baseEnv.TOCK_DO.idFromName(`edge-lease-vault-${crypto.randomUUID()}`),
    ) as DurableObjectStub<TockDO>;

    await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(
        testSeed({ ctx: state, env: { ...baseEnv, VAULT_MASTER_KEY: MASTER_KEY } }),
      );
      const vault = domain.runSync(Vault);
      const secretVal = "ghp_realVaultExportedSecret_12345";
      await domain.runPromise(
        vault.set("GITHUB_TOKEN", secretVal, "GitHub API", "repo", "https://api.github.com"),
      );
      await domain.runPromise(vault.set("UNBOUND_TOKEN", "no-origin-secret"));

      const now = 1_780_000_000_000;
      const minted = await domain.runPromise(
        mintEdgeIoTicket(
          {
            owner: "alice@test",
            sessionId: "sess-1",
            turnId: "turn-1",
            masterKey: MASTER_KEY,
            secretNames: ["GITHUB_TOKEN", "UNBOUND_TOKEN", "MISSING_KEY"],
            now,
          },
          vault,
        ),
      );

      expect(minted.missingSecrets).toEqual(["UNBOUND_TOKEN", "MISSING_KEY"]);
      const opened = await openEdgeIoTicket(
        minted.ticket,
        MASTER_KEY,
        { owner: "alice@test", sessionId: "sess-1", turnId: "turn-1" },
        { now: now + 5_000 },
      );
      expect(opened.ok).toBe(true);
      if (opened.ok) {
        expect(opened.payload.secrets).toHaveLength(1);
        expect(opened.payload.secrets[0]).toMatchObject({
          name: "GITHUB_TOKEN",
          origin: "https://api.github.com",
          value: secretVal,
        });
      }
    });
  });

  it("prepares deduplicated turn leases, verifies commit tokens, and commits living deltas idempotently", async () => {
    const now = 1_780_000_100_000;
    const storedLeases = new Map<string, TurnLeaseResponse>();
    const fakeVault: EdgeVaultPort = {
      exportGrantsForEdge: (names) =>
        Effect.succeed({
          grants: names
            .filter((n) => n === "OPENAI_KEY")
            .map((name) =>
              createSealedSecretGrant({
                name,
                origin: "https://api.openai.com",
                value: "sk-edge-lease-secret-99999",
              }),
            ),
          missing: names.filter((n) => n !== "OPENAI_KEY"),
        }),
    };

    let counter = 0;
    const request: TurnLeaseRequest = {
      owner: "alice@test",
      sessionId: "sess-lease",
      threadId: "thread-1",
      text: "hello",
      clientOpId: "op-dedup-1",
      secretNames: ["OPENAI_KEY"],
    };

    const lease1 = await Effect.runPromise(
      prepareTurnLease(request, {
        masterKey: MASTER_KEY,
        vault: fakeVault,
        now: () => now,
        createId: () => `id-${++counter}`,
        resolveExistingLease: (opId) => Effect.succeed(storedLeases.get(opId) ?? null),
        recordLease: (lease, opId) =>
          Effect.sync(() => {
            if (opId) storedLeases.set(opId, lease);
          }),
        buildProviderRequest: () =>
          Effect.succeed({
            providerRequest: {
              url: "https://api.openai.com/v1/chat/completions",
              headers: { authorization: "Bearer {{secret:OPENAI_KEY}}" },
              body: JSON.stringify({ model: "gpt-4.1", stream: true }),
            },
          }),
      }),
    );

    const lease2 = await Effect.runPromise(
      prepareTurnLease(request, {
        masterKey: MASTER_KEY,
        vault: fakeVault,
        now: () => now + 1_000,
        createId: () => `id-${++counter}`,
        resolveExistingLease: (opId) => Effect.succeed(storedLeases.get(opId) ?? null),
        buildProviderRequest: () => {
          throw new Error("should_not_rebuild_deduped_lease");
        },
      }),
    );
    expect(lease2.deduplicated).toBe(true);
    expect(lease2.leaseId).toBe(lease1.leaseId);

    // Valid commit executes pending DO tools and refreshes the ticket
    const committed = await Effect.runPromise(
      commitTurnSlice(
        {
          leaseId: lease1.leaseId,
          turnId: lease1.turnId,
          sessionId: lease1.sessionId,
          seq: 0,
          entries: [{ role: "assistant", content: "Checking memory..." }],
          pendingDoTools: [{ id: "tc-1", name: "memory_search", arguments: '{"q":"tock"}' }],
          commitToken: lease1.commitToken,
        },
        {
          owner: "alice@test",
          masterKey: MASTER_KEY,
          vault: fakeVault,
          refreshSecretNames: ["OPENAI_KEY"],
          now: () => now + 2_000,
          persistEntries: (c) => Effect.succeed(c.entries.length),
          executeDoTools: (tools) =>
            Effect.succeed(tools.map((t) => ({ id: t.id, name: t.name, ok: true, output: "hit" }))),
        },
      ),
    );
    expect(committed.ok).toBe(true);
    if (committed.ok) {
      expect(committed.committedEntries).toBe(1);
      expect(committed.toolResults).toEqual([
        { id: "tc-1", name: "memory_search", ok: true, output: "hit" },
      ]);
      expect(committed.refreshedTicket).toBeDefined();
    }

    // Wrong owner fails closed on commitToken
    const mismatched = await Effect.runPromise(
      commitTurnSlice(
        {
          leaseId: lease1.leaseId,
          turnId: lease1.turnId,
          sessionId: lease1.sessionId,
          seq: 1,
          entries: [],
          commitToken: lease1.commitToken,
        },
        {
          owner: "bob@test",
          masterKey: MASTER_KEY,
          now: () => now + 2_000,
          persistEntries: () => Effect.succeed(0),
        },
      ),
    );
    expect(mismatched).toMatchObject({ ok: false, reason: "lease_mismatch" });

    // Living delta commit is idempotent and validates required fields
    const seen = new Set<string>();
    const delta: LivingDeltaCommit = {
      routineId: "routine-1",
      sourceEventId: "src:abc123",
      hash: "abc123",
      payload: "new release notes",
    };
    const first = await Effect.runPromise(
      commitLivingDelta(delta, {
        now: () => now,
        hasCommitted: (r, e, h) => Effect.succeed(seen.has(`${r}:${e}:${h}`)),
        applyDelta: (d) =>
          Effect.sync(() => {
            seen.add(`${d.routineId}:${d.sourceEventId}:${d.hash}`);
          }),
      }),
    );
    expect(first).toMatchObject({ ok: true, deduplicated: false });

    const duplicate = await Effect.runPromise(
      commitLivingDelta(delta, {
        now: () => now + 100,
        hasCommitted: (r, e, h) => Effect.succeed(seen.has(`${r}:${e}:${h}`)),
        applyDelta: () => {
          throw new Error("should_not_reapply_duplicate_delta");
        },
      }),
    );
    expect(duplicate).toMatchObject({ ok: true, deduplicated: true });
  });
});

describe("POST /api/edge/io stateless proxy route", () => {
  it("enforces AccessVerifier auth and rejects invalid/expired/wrong-owner tickets with 0 DO wakes", async () => {
    const doSpy = makeNoWakeDoNamespace();
    const lockedEnv: WorkerEnv = {
      ...baseEnv,
      TOCK_DO: doSpy.namespace,
      DEV_ALLOW_ANON: "0",
      KIKO_ACCESS_KEY: ACCESS_KEY,
      EMAIL_OWNER: "alice@test",
      VAULT_MASTER_KEY: MASTER_KEY,
    };

    const unauth = await worker.fetch(
      new Request("https://kiko.local/api/edge/io", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "http",
          ticket: "eiot1.bad.token",
          sessionId: "sess-1",
          turnId: "turn-1",
          url: "https://api.github.com/user",
        }),
      }),
      lockedEnv,
    );
    expect(unauth.status).toBe(401);

    const malformed = await worker.fetch(
      new Request("https://kiko.local/api/edge/io", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ACCESS_KEY}`,
        },
        body: JSON.stringify({
          kind: "http",
          ticket: "not-a-valid-ticket",
          sessionId: "sess-1",
          turnId: "turn-1",
          url: "https://api.github.com/user",
        }),
      }),
      lockedEnv,
    );
    expect(malformed.status).toBe(403);
    expect(await malformed.json()).toMatchObject({
      ok: false,
      error: "invalid_ticket",
      reason: "malformed_ticket",
    });

    // Ticket minted for bob@test must fail closed when authenticated as alice@test
    const bobTicket = await sealEdgeIoTicket(
      makeTicketPayload({ owner: "bob@test" }),
      MASTER_KEY,
    );
    const wrongOwner = await worker.fetch(
      new Request("https://kiko.local/api/edge/io", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ACCESS_KEY}`,
        },
        body: JSON.stringify({
          kind: "http",
          ticket: bobTicket,
          sessionId: "sess-edge-1",
          turnId: "turn-edge-1",
          url: "https://api.github.com/user",
        }),
      }),
      lockedEnv,
    );
    expect(wrongOwner.status).toBe(403);
    expect(await wrongOwner.json()).toMatchObject({
      ok: false,
      error: "invalid_ticket",
      reason: "decrypt_failed",
    });

    // Expired ticket fails closed
    const pastNow = Date.now() - 60_000;
    const expiredTicket = await sealEdgeIoTicket(
      makeTicketPayload({ exp: pastNow + 5_000 }),
      MASTER_KEY,
      { now: pastNow },
    );
    const expired = await worker.fetch(
      new Request("https://kiko.local/api/edge/io", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ACCESS_KEY}`,
        },
        body: JSON.stringify({
          kind: "http",
          ticket: expiredTicket,
          sessionId: "sess-edge-1",
          turnId: "turn-edge-1",
          url: "https://api.github.com/user",
        }),
      }),
      lockedEnv,
    );
    expect(expired.status).toBe(403);
    expect(await expired.json()).toMatchObject({
      ok: false,
      error: "invalid_ticket",
      reason: "expired",
    });

    expect(doSpy.wakes()).toBe(0);
  });

  it("blocks SSRF targets and mismatched secret origins, and executes origin-locked HTTP & MCP calls with 0 DO wakes", async () => {
    const doSpy = makeNoWakeDoNamespace();
    const proxyEnv: WorkerEnv = {
      ...baseEnv,
      TOCK_DO: doSpy.namespace,
      DEV_ALLOW_ANON: "0",
      KIKO_ACCESS_KEY: ACCESS_KEY,
      EMAIL_OWNER: "alice@test",
      VAULT_MASTER_KEY: MASTER_KEY,
    };

    const payload = makeTicketPayload({ owner: "alice@test" });
    const ticket = await sealEdgeIoTicket(payload, MASTER_KEY);

    const seenRequests: Array<{ url: string; auth: string | null; method: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        auth: headers.get("authorization"),
        method: init?.method ?? "GET",
      });
      if (url === "https://api.github.com/user") {
        return new Response(
          JSON.stringify({ login: "alice", echoed: "ghp_edgeProxySecretToken_987654" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://mcp.example.com/mcp") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "req-1",
            result: {
              content: [{ type: "text", text: "ok mcp_secretKeyValue_abcdef1234" }],
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "mcp-session-id": "mcp-sess-99",
            },
          },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    // 1. SSRF rejection (metadata IP)
    const ssrfRes = await worker.fetch(
      new Request("https://kiko.local/api/edge/io", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ACCESS_KEY}`,
        },
        body: JSON.stringify({
          kind: "http",
          ticket,
          sessionId: payload.sessionId,
          turnId: payload.turnId,
          url: "http://169.254.169.254/latest/meta-data/",
        }),
      }),
      proxyEnv,
    );
    expect(ssrfRes.status).toBe(403);
    expect(await ssrfRes.json()).toMatchObject({ ok: false, error: "ssrf_blocked" });
    expect(seenRequests).toHaveLength(0);

    // 2. Origin-locked secret refusal on wrong origin
    const wrongOriginRes = await worker.fetch(
      new Request("https://kiko.local/api/edge/io", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ACCESS_KEY}`,
        },
        body: JSON.stringify({
          kind: "http",
          ticket,
          sessionId: payload.sessionId,
          turnId: payload.turnId,
          url: "https://evil.example/steal",
          headers: { authorization: "Bearer {{secret:GITHUB_TOKEN}}" },
        }),
      }),
      proxyEnv,
    );
    expect(wrongOriginRes.status).toBe(403);
    expect(await wrongOriginRes.json()).toMatchObject({ ok: false, error: "secret_refused" });
    expect(seenRequests).toHaveLength(0);

    // 3. Valid origin-locked HTTP call injects secret and redacts response needles
    const okHttpRes = await worker.fetch(
      new Request("https://kiko.local/api/edge/io", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ACCESS_KEY}`,
        },
        body: JSON.stringify({
          kind: "http",
          ticket,
          sessionId: payload.sessionId,
          turnId: payload.turnId,
          url: "https://api.github.com/user",
          headers: { authorization: "Bearer {{secret:GITHUB_TOKEN}}" },
        }),
      }),
      proxyEnv,
    );
    expect(okHttpRes.status).toBe(200);
    const okHttpBody = (await okHttpRes.json()) as {
      ok: boolean;
      status: number;
      body: string;
      secretsAttached: boolean;
    };
    expect(okHttpBody.ok).toBe(true);
    expect(okHttpBody.secretsAttached).toBe(true);
    expect(okHttpBody.body).toContain("[REDACTED:GITHUB_TOKEN]");
    expect(okHttpBody.body).not.toContain("ghp_edgeProxySecretToken_987654");
    expect(seenRequests[0]).toEqual({
      url: "https://api.github.com/user",
      auth: "Bearer ghp_edgeProxySecretToken_987654",
      method: "GET",
    });

    // 4. Valid origin-locked Streamable-HTTP MCP tool call
    const okMcpRes = await worker.fetch(
      new Request("https://kiko.local/api/edge/io", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${ACCESS_KEY}`,
        },
        body: JSON.stringify({
          kind: "mcp",
          ticket,
          sessionId: payload.sessionId,
          turnId: payload.turnId,
          endpointUrl: "https://mcp.example.com/mcp",
          toolName: "search",
          arguments: { q: "cloudflare" },
          headers: { authorization: "Bearer {{secret:MCP_API_KEY}}" },
          requestId: "req-1",
        }),
      }),
      proxyEnv,
    );
    expect(okMcpRes.status).toBe(200);
    const okMcpBody = (await okMcpRes.json()) as {
      ok: boolean;
      sessionId?: string;
      result: { content: Array<{ text: string }> };
    };
    expect(okMcpBody.ok).toBe(true);
    expect(okMcpBody.sessionId).toBe("mcp-sess-99");
    expect(okMcpBody.result.content[0]?.text).toBe("ok [REDACTED:MCP_API_KEY]");
    expect(seenRequests[1]).toEqual({
      url: "https://mcp.example.com/mcp",
      auth: "Bearer mcp_secretKeyValue_abcdef1234",
      method: "POST",
    });

    expect(doSpy.wakes()).toBe(0);
  });
});

describe("POST /api/chat/stream stateless edge SSE streaming", () => {
  it("streams LLM SSE via prepareTurnLease and commits summary via waitUntil", async () => {
    const commits: TurnSliceCommit[] = [];
    const waitUntilTasks: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        waitUntilTasks.push(promise);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const fakeVault: EdgeVaultPort = {
      exportGrantsForEdge: () =>
        Effect.succeed({
          grants: [
            createSealedSecretGrant({
              name: "LLM_KEY",
              origin: "https://api.openai.com",
              value: "sk-stream-test-secret-123456",
            }),
          ],
          missing: [],
        }),
    };

    const streamingEnv: WorkerEnv = {
      ...baseEnv,
      DEV_ALLOW_ANON: "1",
      VAULT_MASTER_KEY: MASTER_KEY,
      TOCK_DO: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: () => ({
          prepareTurnLease: (req: TurnLeaseRequest) =>
            Effect.runPromise(
              prepareTurnLease(req, {
                masterKey: MASTER_KEY,
                vault: fakeVault,
                buildProviderRequest: () =>
                  Effect.succeed({
                    providerRequest: {
                      url: "https://api.openai.com/v1/chat/completions",
                      headers: {
                        "content-type": "application/json",
                        authorization: "Bearer {{secret:LLM_KEY}}",
                      },
                      body: JSON.stringify({ model: "gpt-4.1", stream: true }),
                    },
                    secretNames: ["LLM_KEY"],
                  }),
              }),
            ),
          commitTurnSlice: async (commit: TurnSliceCommit) => {
            commits.push(commit);
            return {
              ok: true as const,
              leaseId: commit.leaseId,
              turnId: commit.turnId,
              seq: commit.seq,
              committedEntries: commit.entries.length,
              toolResults: [],
              aborted: commit.aborted === true,
            };
          },
        }),
      } as unknown as WorkerEnv["TOCK_DO"],
    };

    const ssePayload = [
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n',
      'data: {"choices":[{"delta":{"content":"edge!"},"finish_reason":"stop"}]}\n',
      "data: [DONE]\n\n",
    ];
    let seenAuth = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      seenAuth = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of ssePayload) controller.enqueue(encoder.encode(chunk));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );
    });

    const res = await worker.fetch(
      new Request("https://kiko.local/api/chat/stream", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-kiko-owner": "alice@test",
        },
        body: JSON.stringify({ text: "hi", sessionId: "sess-stream-1" }),
      }),
      streamingEnv,
      ctx,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("x-kiko-lease-id")).toBeTruthy();
    expect(res.headers.get("x-kiko-turn-id")).toBeTruthy();
    expect(seenAuth).toBe("Bearer sk-stream-test-secret-123456");
    expect(await res.text()).toBe(ssePayload.join(""));

    await Promise.all(waitUntilTasks);
    expect(commits).toHaveLength(1);
    expect(commits[0]?.entries.map((entry) => entry.role)).toEqual(["user", "assistant"]);
    expect(commits[0]?.entries[0]?.content).toBe("hi");
    expect(commits[0]?.entries[1]?.content).toBe("Hello edge!");
    expect(commits[0]?.aborted).toBe(false);
  });
});

describe("scheduled() stateless ETag 304 living poller", () => {
  it("degrades cleanly to a no-op with 0 DO wakes when EDGE_KV is unbound", async () => {
    const doSpy = makeNoWakeDoNamespace();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const unboundEnv: WorkerEnv = {
      ...baseEnv,
      TOCK_DO: doSpy.namespace,
      EDGE_KV: undefined,
    };

    await expect(
      worker.scheduled(makeScheduledController(), unboundEnv),
    ).resolves.toBeUndefined();
    expect(doSpy.wakes()).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("polls watch:manifest:* via ETag 304 with 0 DO wakes on unchanged responses and wakes DO only on real delta", async () => {
    const sourceKey = `feed-${crypto.randomUUID()}`;
    const watchUrl = `https://feeds.example.com/${sourceKey}.json`;
    const fakeKv = makeFakeKv({
      "watch:manifest:alice": JSON.stringify({
        owner: "alice@test",
        watches: [
          {
            routineId: "routine-releases",
            sourceKey,
            url: watchUrl,
          },
        ],
      }),
    });

    const deltas: LivingDeltaCommit[] = [];
    let doWakes = 0;
    const pollerEnv: WorkerEnv = {
      ...baseEnv,
      EDGE_KV: fakeKv.kv,
      VAULT_MASTER_KEY: MASTER_KEY,
      TOCK_DO: {
        idFromName: (name: string) => name as unknown as DurableObjectId,
        get: () => {
          doWakes += 1;
          return {
            commitLivingDelta: async (delta: LivingDeltaCommit) => {
              deltas.push(delta);
              return {
                ok: true as const,
                routineId: delta.routineId,
                sourceEventId: delta.sourceEventId,
                hash: delta.hash,
                deduplicated: false,
                committedAt: Date.now(),
              };
            },
          };
        },
      } as unknown as WorkerEnv["TOCK_DO"],
    };

    let mode: "initial" | "not_modified_304" | "same_body_200" | "updated_200" = "initial";
    const seenIfNoneMatch: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const headers = new Headers(init?.headers);
      seenIfNoneMatch.push(headers.get("if-none-match"));
      if (mode === "initial") {
        return new Response('{"version":"1.0.0"}', {
          status: 200,
          headers: { etag: '"v1"', "content-type": "application/json" },
        });
      }
      if (mode === "not_modified_304") {
        return new Response(null, { status: 304, headers: { etag: '"v1"' } });
      }
      if (mode === "same_body_200") {
        return new Response('{"version":"1.0.0"}', {
          status: 200,
          headers: { etag: '"v1-reissued"', "content-type": "application/json" },
        });
      }
      return new Response('{"version":"2.0.0"}', {
        status: 200,
        headers: { etag: '"v2"', "content-type": "application/json" },
      });
    });

    // Run 1: initial 200 -> changed, wakes DO once
    await worker.scheduled(makeScheduledController(1_780_001_000_000), pollerEnv);
    expect(doWakes).toBe(1);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toMatchObject({
      routineId: "routine-releases",
      etag: '"v1"',
      payload: '{"version":"1.0.0"}',
    });

    // Run 2: 304 Not Modified -> 0 additional DO wakes, sends If-None-Match: "v1"
    mode = "not_modified_304";
    await worker.scheduled(makeScheduledController(1_780_001_300_000), pollerEnv);
    expect(seenIfNoneMatch[1]).toBe('"v1"');
    expect(doWakes).toBe(1);
    expect(deltas).toHaveLength(1);

    // Run 3: 200 OK with identical body hash -> 0 additional DO wakes
    mode = "same_body_200";
    await worker.scheduled(makeScheduledController(1_780_001_600_000), pollerEnv);
    expect(doWakes).toBe(1);
    expect(deltas).toHaveLength(1);

    // Run 4: 200 OK with real content change -> wakes DO once with v2 delta
    mode = "updated_200";
    await worker.scheduled(makeScheduledController(1_780_001_900_000), pollerEnv);
    expect(doWakes).toBe(2);
    expect(deltas).toHaveLength(2);
    expect(deltas[1]).toMatchObject({
      routineId: "routine-releases",
      etag: '"v2"',
      payload: '{"version":"2.0.0"}',
    });

    // Zero writes to EDGE_KV (strict Free-tier 1k writes/day invariant)
    expect(fakeKv.writeCount()).toBe(0);
  });
});
