import { env, runInDurableObject } from "cloudflare:test";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect, it } from "vitest";
import { collectPortableEntries } from "../src/files/backup-export.js";
import { applyBackupRestore } from "../src/files/backup-import.js";
import { bytesToBase64, sha256Base64Url } from "../src/lib/crypto.js";
import { Mcp } from "../src/mcp/Mcp.js";
import { McpOAuth } from "../src/mcp/McpOAuth.js";
import { Djs } from "../src/runtime/Djs.js";
import { MAX_FETCH_BODY_BYTES, vaultFetch } from "../src/runtime/HostActions.js";
import { ensureArtifactTablesOnce } from "../src/storage/artifact-schema.js";
import { Vault } from "../src/storage/Vault.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { manualClock, runtimeFor } from "./support/domain.js";

const testEnv = env as unknown as Env;
const OAUTH_REDIRECT = "https://client.example/cb";

interface SqlMeter {
  readonly queries: () => string[];
  readonly reset: () => void;
  readonly restore: () => void;
}

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let queries: string[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    queries.push(query.replace(/\s+/g, " ").trim());
    return cursor;
  }) as typeof sql.exec;
  return {
    queries: () => queries,
    reset: () => {
      queries = [];
    },
    restore: () => {
      sql.exec = original as typeof sql.exec;
    },
  };
}

const inDO = (name: string, run: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(
    testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)),
    (_instance, state) => run(state),
  );

const withClock = <A, E>(
  domain: ReturnType<typeof runtimeFor>,
  clock: Clock.Clock,
  effect: Effect.Effect<A, E, McpOAuth>,
) => domain.runPromise(Effect.provideService(effect, Clock.Clock, clock));

describe("vaultFetch response body cap", () => {
  it("stops reading and cancels a huge response stream at MAX_FETCH_BODY_BYTES before redaction", () =>
    inDO("host-vaultfetch-body-cap@test", async (state) => {
      const domain = runtimeFor(state);
      const chunkSize = 64 * 1024;
      const totalChunks = 64;
      let chunksPulled = 0;
      let cancelled = false;
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (chunksPulled >= totalChunks) {
                    controller.close();
                    return;
                  }
                  chunksPulled += 1;
                  controller.enqueue(new Uint8Array(chunkSize).fill(65));
                },
                cancel() {
                  cancelled = true;
                },
              }),
              { status: 200 },
            ),
          ),
        ),
      );
      const result = await domain.runPromise(
        Effect.provideService(
          vaultFetch({ url: "https://api.example.test/huge" }),
          HttpClient.HttpClient,
          client,
        ),
      );
      expect(result.status).toBe(200);
      expect(result.body.length).toBe(MAX_FETCH_BODY_BYTES);
      expect(chunksPulled).toBeLessThan(40);
      expect(cancelled).toBe(true);
    }));
});

describe("Djs log redaction and media budget", () => {
  it("redacts all logs in one vault pass, skips empty logs, and keeps every log separated", () =>
    inDO("host-djs-log-redaction@test", async (state) => {
      const domain = runtimeFor(state);
      const vault = domain.runSync(Vault);
      await domain.runPromise(vault.set("API_KEY", "supersecretvalue"));
      let redactCalls = 0;
      const originalRedact = vault.redact;
      (vault as unknown as { redact: typeof vault.redact }).redact = (text) => {
        redactCalls += 1;
        return originalRedact(text);
      };

      const result = await domain.runPromise(
        Djs.use((djs) =>
          djs.runCode(
            `for (let i = 0; i < 100; i++) console.log("log " + i + " supersecretvalue");`,
          ),
        ),
      );
      expect(result.ok).toBe(true);
      expect(result.logs).toHaveLength(100);
      expect(redactCalls).toBe(1);
      expect(result.logs[0]).toContain("[REDACTED:API_KEY]");
      expect(result.logs[99]).toContain("log 99");
      expect(result.logs.join("\n")).not.toContain("supersecretvalue");

      redactCalls = 0;
      const silent = await domain.runPromise(Djs.use((djs) => djs.runCode("return 1;")));
      expect(silent.ok).toBe(true);
      expect(silent.logs).toEqual([]);
      expect(redactCalls).toBe(0);
    }));

  it("caps collected MCP images plus binaries at 4 MiB across a run", () =>
    inDO("host-djs-media-budget@test", async (state) => {
      const domain = runtimeFor(state);
      const mcp = domain.runSync(Mcp);
      const oneMiBBase64 = bytesToBase64(new Uint8Array(1024 * 1024).fill(65));
      (mcp as unknown as { callTool: Mcp["Service"]["callTool"] }).callTool = () =>
        Effect.succeed({
          content: [
            {
              type: "resource",
              resource: {
                uri: "file:///chunk.bin",
                mimeType: "application/octet-stream",
                blob: oneMiBBase64,
              },
            },
          ],
        });

      const result = await domain.runPromise(
        Djs.use((djs) =>
          djs.runCode(`for (let i = 0; i < 5; i++) await kiko.callMcp("srv", "tool", {});`),
        ),
      );
      expect(result.ok).toBe(false);
      expect(result.error).toContain("media_budget_exceeded");
      const collectedBytes = (result.binaries ?? []).reduce(
        (sum, binary) => sum + binary.bytes.byteLength,
        0,
      );
      expect(collectedBytes).toBe(4 * 1024 * 1024);
    }));
});

describe("MCP OAuth token cache, client cap, and sargable revoke", () => {
  it("serves warm verifyToken calls with zero SQLite reads, honors the 60s TTL, and invalidates on revoke", () =>
    inDO("oauth-token-cache@test", async (state) => {
      const domain = runtimeFor(state);
      let now = 1_700_000_000_000;
      const clock = manualClock(() => now);
      const client = await withClock(
        domain,
        clock,
        McpOAuth.use((oauth) =>
          oauth.registerClient({ clientName: "Cache Client", redirectUris: [OAUTH_REDIRECT] }),
        ),
      );
      const verifier = "oauth-cache-verifier";
      const challenge = await sha256Base64Url(verifier);
      const code = await withClock(
        domain,
        clock,
        McpOAuth.use((oauth) =>
          oauth.issueCode({
            clientId: client.clientId,
            owner: "owner@test",
            redirectUri: OAUTH_REDIRECT,
            codeChallenge: challenge,
            scope: "read",
            label: "cache",
          }),
        ),
      );
      const exchanged = await withClock(
        domain,
        clock,
        McpOAuth.use((oauth) =>
          oauth.exchangeCode({
            code,
            clientId: client.clientId,
            redirectUri: OAUTH_REDIRECT,
            codeVerifier: verifier,
          }),
        ),
      );
      expect(exchanged.ok).toBe(true);
      if (!exchanged.ok) return;

      const meter = installSqlMeter(state.storage);
      try {
        meter.reset();
        const first = await withClock(
          domain,
          clock,
          McpOAuth.use((oauth) => oauth.verifyToken(exchanged.accessToken)),
        );
        expect(first).not.toBeNull();
        expect(first!.owner).toBe("owner@test");
        expect(meter.queries()).toHaveLength(1);

        meter.reset();
        for (let i = 0; i < 5; i++) {
          const warm = await withClock(
            domain,
            clock,
            McpOAuth.use((oauth) => oauth.verifyToken(exchanged.accessToken)),
          );
          expect(warm?.tokenHash).toBe(first!.tokenHash);
        }
        expect(meter.queries()).toEqual([]);

        now += 60_001;
        meter.reset();
        const refreshed = await withClock(
          domain,
          clock,
          McpOAuth.use((oauth) => oauth.verifyToken(exchanged.accessToken)),
        );
        expect(refreshed?.tokenHash).toBe(first!.tokenHash);
        expect(meter.queries()).toHaveLength(1);

        meter.reset();
        const revoked = await withClock(
          domain,
          clock,
          McpOAuth.use((oauth) => oauth.revokeGrant("owner@test", first!.tokenHash.slice(0, 16))),
        );
        expect(revoked).toBe(true);
        const revokeQueries = meter.queries();
        expect(
          revokeQueries.some(
            (query) =>
              /DELETE FROM oauth_tokens/.test(query) &&
              /token_hash >= \?/.test(query) &&
              /token_hash < \?/.test(query),
          ),
        ).toBe(true);

        meter.reset();
        const afterRevoke = await withClock(
          domain,
          clock,
          McpOAuth.use((oauth) => oauth.verifyToken(exchanged.accessToken)),
        );
        expect(afterRevoke).toBeNull();
        expect(meter.queries()).toHaveLength(1);
      } finally {
        meter.restore();
      }
    }));

  it("keeps at most 32 verified tokens in the LRU cache", () =>
    inDO("oauth-token-cache-lru@test", async (state) => {
      const domain = runtimeFor(state);
      const clock = manualClock(() => 1_700_000_000_000);
      const sql = state.storage.sql;
      const tokens: string[] = [];
      for (let i = 0; i < 33; i++) {
        const accessToken = `kiko_at_lru_${i}`;
        tokens.push(accessToken);
        const tokenHash = await sha256Base64Url(accessToken);
        sql.exec(
          `INSERT INTO oauth_tokens (token_hash, client_id, owner, scope, label, created_at, expires_at)
           VALUES (?, 'client', 'owner@test', 'read', ?, 1, ?)`,
          tokenHash,
          `lru-${i}`,
          1_700_000_000_000 + 30 * 86_400_000,
        );
      }
      const verify = (token: string) =>
        withClock(
          domain,
          clock,
          McpOAuth.use((oauth) => oauth.verifyToken(token)),
        );

      const meter = installSqlMeter(state.storage);
      try {
        for (const token of tokens) {
          expect(await verify(token)).not.toBeNull();
        }
        meter.reset();
        expect(await verify(tokens[0]!)).not.toBeNull();
        expect(meter.queries()).toHaveLength(1);
        meter.reset();
        expect(await verify(tokens[32]!)).not.toBeNull();
        expect(meter.queries()).toEqual([]);
      } finally {
        meter.restore();
      }
    }));

  it("prunes oauth_clients to the 100 newest registrations", () =>
    inDO("oauth-client-cap@test", async (state) => {
      const domain = runtimeFor(state);
      const sql = state.storage.sql;
      for (let i = 0; i < 100; i++) {
        sql.exec(
          `INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at)
           VALUES (?, ?, ?, ?)`,
          `seed_${i}`,
          `Seed ${i}`,
          JSON.stringify([OAUTH_REDIRECT]),
          i + 1,
        );
      }
      const clock = manualClock(() => 1_700_000_000_000);
      const created = await withClock(
        domain,
        clock,
        McpOAuth.use((oauth) =>
          oauth.registerClient({ clientName: "Newest", redirectUris: [OAUTH_REDIRECT] }),
        ),
      );
      const rows = sql
        .exec<{ client_id: string }>("SELECT client_id FROM oauth_clients ORDER BY created_at DESC")
        .toArray();
      expect(rows).toHaveLength(100);
      expect(rows[0]!.client_id).toBe(created.clientId);
      expect(rows.some((row) => row.client_id === "seed_0")).toBe(false);
      expect(rows.some((row) => row.client_id === "seed_1")).toBe(true);
    }));

  it("throttles expired oauth_codes cleanup during code issuance", () =>
    inDO("oauth-code-cleanup-throttle@test", async (state) => {
      const domain = runtimeFor(state);
      let now = 1_700_000_000_000;
      const clock = manualClock(() => now);
      const client = await withClock(
        domain,
        clock,
        McpOAuth.use((oauth) =>
          oauth.registerClient({ clientName: "Cleanup", redirectUris: [OAUTH_REDIRECT] }),
        ),
      );
      const challenge = await sha256Base64Url("cleanup-verifier");
      const issue = (label: string) =>
        withClock(
          domain,
          clock,
          McpOAuth.use((oauth) =>
            oauth.issueCode({
              clientId: client.clientId,
              owner: "owner@test",
              redirectUri: OAUTH_REDIRECT,
              codeChallenge: challenge,
              scope: "read",
              label,
            }),
          ),
        );
      const meter = installSqlMeter(state.storage);
      const cleanups = () =>
        meter.queries().filter((query) => query.startsWith("DELETE FROM oauth_codes"));
      try {
        meter.reset();
        await issue("first");
        expect(cleanups()).toHaveLength(1);

        now += 1_000;
        meter.reset();
        await issue("second");
        expect(cleanups()).toHaveLength(0);

        now += 60_000;
        meter.reset();
        await issue("third");
        expect(cleanups()).toHaveLength(1);
      } finally {
        meter.restore();
      }
    }));
});

describe("backup export and import scale-down", () => {
  it("probes tock_artifacts without scanning sqlite_master and writes compact artifacts.json", () =>
    inDO("backup-export-probe@test", async (state) => {
      const domain = runtimeFor(state);
      await domain.runPromise(Effect.void);
      const sql = state.storage.sql;
      sql.exec("DROP TABLE IF EXISTS tock_artifacts");
      const meter = installSqlMeter(state.storage);
      try {
        meter.reset();
        const withoutTable = collectPortableEntries(sql, 1_700_000_000_000);
        expect(withoutTable.entries["artifacts.json"]).toBeUndefined();
        expect(meter.queries().some((query) => query.includes("sqlite_master"))).toBe(false);

        ensureArtifactTablesOnce(sql);
        sql.exec(
          `INSERT INTO tock_artifacts
             (id, title, description, revision_number, lifecycle, runtime_version, layout, created_at, updated_at)
           VALUES ('art_1', 'Board', '', 0, 'active', '1', 'auto', 1, 2)`,
        );
        meter.reset();
        const withArtifacts = collectPortableEntries(sql, 1_700_000_000_000);
        expect(meter.queries().some((query) => query.includes("sqlite_master"))).toBe(false);
        const raw = withArtifacts.entries["artifacts.json"];
        expect(typeof raw).toBe("string");
        const parsed = JSON.parse(raw as string);
        expect(parsed).toHaveLength(1);
        expect(raw).toBe(JSON.stringify(parsed));
      } finally {
        meter.restore();
      }
    }));

  it("deletes small imported memory FTS rows by id without scanning the table", () =>
    inDO("backup-import-fts-small@test", async (state) => {
      const domain = runtimeFor(state);
      await domain.runPromise(Effect.void);
      const sql = state.storage.sql;
      for (let i = 0; i < 40; i++) {
        sql.exec(
          `INSERT INTO tock_memory_fts (id, content, keywords) VALUES (?, ?, '')`,
          `mem_${i}`,
          `content ${i}`,
        );
      }
      sql.exec(
        `INSERT INTO tock_memory_fts (id, content, keywords) VALUES ('target', 'old', '')`,
      );
      const meter = installSqlMeter(state.storage);
      try {
        meter.reset();
        const restored = applyBackupRestore(
          sql,
          {
            coreMemory: null,
            memoryItems: [
              { id: "target", kind: "fact", content: "new", keywords: "", createdAt: 2 },
              { id: "fresh", kind: "fact", content: "fresh content", keywords: "", createdAt: 3 },
            ],
            channelMemories: [],
            skills: [],
            workspaceFiles: [],
            routines: [],
            tasks: [],
            webhooks: [],
            artifacts: [],
          },
          10,
        );
        expect(restored.memoryItems).toBe(2);
        const queries = meter.queries();
        expect(queries.some((query) => query.includes("SELECT rowid, id FROM tock_memory_fts"))).toBe(false);
        expect(
          queries.filter((query) => query.startsWith("DELETE FROM tock_memory_fts WHERE id = ?")),
        ).toHaveLength(2);
        expect(
          sql
            .exec<{ id: string; content: string }>(
              `SELECT id, content FROM tock_memory_fts WHERE id IN ('target', 'fresh') ORDER BY id`,
            )
            .toArray(),
        ).toEqual([
          { id: "fresh", content: "fresh content" },
          { id: "target", content: "new" },
        ]);
      } finally {
        meter.restore();
      }
    }));
});
