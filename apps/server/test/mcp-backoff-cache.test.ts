import { env, runInDurableObject } from "cloudflare:test";
import type { MCPClientManager } from "agents/mcp/client";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { Mcp } from "../src/mcp/Mcp.js";
import { McpServerError } from "../src/mcp/mcp-errors.js";
import {
  MCP_FAILURE_BACKOFF_MS,
  MCP_LISTING_CACHE_MAX_SERVERS,
  MCP_LISTING_TTL_MS,
  makeMcpFailureBackoff,
  makeMcpListingCache,
  mcpToolStateFor,
} from "../src/mcp/mcp-failures.js";
import { makeToolDiscovery } from "../src/mcp/mcp-tools.js";
import type { McpToolDef } from "../src/mcp/policy.js";
import type { McpToolIndex } from "../src/mcp/tool-index.js";
import type { McpClientCapability } from "../src/platform/DoMcpClient.js";
import type { McpServerRecord } from "../src/types.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { makeDomainRuntime, manualClock, testSeed } from "./support/domain.js";

const testEnv = env as unknown as Env;

const inDO = (name: string, run: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)), (_instance, state) =>
    run(state),
  );

const tool = (serverName: string, name: string, readOnly = true): McpToolDef => ({
  serverName,
  name,
  description: `${name} tool`,
  inputSchema: {},
  readOnly,
});

interface SqlMeter {
  readonly queries: () => string[];
  readonly rowsWritten: () => number;
  readonly rowsRead: () => number;
  readonly reset: () => void;
  readonly restore: () => void;
}

function installSqlMeter(storage: DurableObjectStorage): SqlMeter {
  const sql = storage.sql;
  const original = sql.exec.bind(sql);
  let calls: { query: string; cursor: SqlStorageCursor<Record<string, SqlStorageValue>> }[] = [];
  sql.exec = ((query: string, ...bindings: unknown[]) => {
    const cursor = original(query, ...bindings);
    calls.push({ query: query.replace(/\s+/g, " ").trim(), cursor });
    return cursor;
  }) as typeof sql.exec;
  return {
    queries: () => calls.map((entry) => entry.query),
    rowsWritten: () => calls.reduce((sum, entry) => sum + entry.cursor.rowsWritten, 0),
    rowsRead: () => calls.reduce((sum, entry) => sum + entry.cursor.rowsRead, 0),
    reset: () => {
      calls = [];
    },
    restore: () => {
      sql.exec = original as typeof sql.exec;
    },
  };
}

const mcpWithClock = (state: DurableObjectState, manager: unknown, clock: Clock.Clock) => {
  const mcpClient = {
    load: async () => manager,
    loaded: () => manager,
  } as unknown as McpClientCapability;
  const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv, mcpClient }));
  const service = domain.runSync(Mcp);
  const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
    domain.runPromise(Effect.provideService(effect, Clock.Clock, clock));
  return { run, service };
};

const failingManager = () => {
  const stats = { wait: 0, register: 0, connect: 0, discover: 0 };
  let fail = true;
  const manager = {
    mcpConnections: {},
    waitForConnections: async () => {
      stats.wait += 1;
    },
    registerServer: async (id: string) => {
      stats.register += 1;
      return id;
    },
    connectToServer: async () => {
      stats.connect += 1;
      return fail ? { state: "failed", error: "ECONNREFUSED" } : { state: "connected" };
    },
    discoverIfConnected: async () => {
      stats.discover += 1;
      return { success: true };
    },
    listTools: () => [],
    removeServer: async () => {},
    closeConnection: async () => {},
  } as unknown as MCPClientManager;
  return { manager, stats, setFail: (value: boolean) => (fail = value) };
};

const readyManager = () => {
  const stats = { wait: 0, register: 0, connect: 0, discover: 0, listTools: 0 };
  let serverIds: string[] = [];
  const manager = {
    mcpConnections: new Proxy({}, { get: () => ({ connectionState: "ready" }) }),
    waitForConnections: async () => {
      stats.wait += 1;
    },
    registerServer: async (id: string) => {
      stats.register += 1;
      return id;
    },
    connectToServer: async () => {
      stats.connect += 1;
      return { state: "connected" };
    },
    discoverIfConnected: async () => {
      stats.discover += 1;
      return { success: true };
    },
    listTools: () => {
      stats.listTools += 1;
      return serverIds.map((serverId) => ({
        serverId,
        name: "ping",
        description: "Ping",
        inputSchema: {},
        annotations: { readOnlyHint: true },
      }));
    },
    removeServer: async () => {},
    closeConnection: async () => {},
  } as unknown as MCPClientManager;
  return {
    manager,
    stats,
    setServerIds: (ids: string[]) => {
      serverIds = ids;
    },
  };
};

describe("MCP failure backoff", () => {
  it("backs off a failed server for 300 seconds and skips the handshake during passive discovery", () =>
    inDO("mcp-backoff-passive@test", async (state) => {
      const now = { value: 1_000_000 };
      const clock = manualClock(() => now.value);
      const { manager, stats } = failingManager();
      const { run, service } = mcpWithClock(state, manager, clock);
      await run(service.upsertServer("dead", "https://dead.example/mcp", {}, "headers"));

      await expect(run(service.discoverTools("dead", false))).rejects.toMatchObject({
        _tag: "McpServerError",
        code: "connect_failed",
        server: "dead",
      });
      expect(stats).toMatchObject({ wait: 1, register: 1, connect: 1, discover: 0 });

      // Passive discovery during the backoff window returns an empty listing with zero connect work.
      expect(await run(service.discoverTools("dead", false))).toEqual([]);
      expect(stats).toMatchObject({ wait: 1, register: 1, connect: 1, discover: 0 });

      now.value += MCP_FAILURE_BACKOFF_MS - 1;
      expect(await run(service.discoverTools("dead", false))).toEqual([]);
      expect(stats.connect).toBe(1);

      // Exactly at the five-minute boundary it tries again.
      now.value += 1;
      await expect(run(service.discoverTools("dead", false))).rejects.toMatchObject({
        _tag: "McpServerError",
        code: "connect_failed",
      });
      expect(stats.connect).toBe(2);
    }));

  it("returns cached or stored tools during backoff instead of retrying the dead server", () =>
    inDO("mcp-backoff-cached@test", async (state) => {
      const now = { value: 2_000_000 };
      const clock = manualClock(() => now.value);
      const { manager, stats, setFail } = failingManager();
      const { run, service } = mcpWithClock(state, manager, clock);
      await run(service.upsertServer("dead", "https://dead.example/mcp", {}, "headers"));
      await run(service.indexTools("dead", [tool("dead", "stored_read", true)]));
      // Warm the listing cache from the indexed tools, then let it expire.
      const cached = await run(service.discoverTools("dead", false));
      expect(cached.map((entry) => entry.name)).toEqual(["stored_read"]);
      expect(stats.connect).toBe(0);
      now.value += MCP_LISTING_TTL_MS + 1;

      // A forced refresh fails and starts the backoff while the stale tools stay available.
      await expect(run(service.discoverTools("dead", true))).rejects.toMatchObject({
        _tag: "McpServerError",
        code: "connect_failed",
      });
      const connectsAfterFailure = stats.connect;
      expect(connectsAfterFailure).toBe(1);

      // Passive discovery during backoff serves the stale tools instead of retrying the dead server.
      const stale = await run(service.discoverTools("dead", false));
      expect(stale.map((entry) => entry.name)).toEqual(["stored_read"]);
      expect(stats.connect).toBe(connectsAfterFailure);

      // An explicit forced refresh clears the backoff and tries immediately.
      setFail(false);
      expect(await run(service.discoverTools("dead", true))).toEqual([]);
      expect(stats.connect).toBe(connectsAfterFailure + 1);
    }));

  it("clears backoff on recordSuccess/clearFailureBackoff so passive discovery retries immediately", async () => {
    const fakeIndex = (): McpToolIndex => {
      const rows = new Map<string, McpToolDef[]>();
      return {
        replace(serverName: string, _policy: unknown, rawTools: readonly McpToolDef[]) {
          const filtered = rawTools.map((entry) => ({ ...entry, serverName }));
          rows.set(serverName, filtered);
          return filtered;
        },
        list: (serverName: string) => rows.get(serverName) ?? [],
        clear: (serverName: string) => rows.delete(serverName),
        count: () => 0,
        pruneDisallowed: () => null,
        search: () => ({ matches: [], tools: [] }),
        getReadOnly: () => null,
        isReadOnly: () => false,
      } as unknown as McpToolIndex;
    };
    const server = {
      id: "srv-1",
      name: "alpha",
      enabled: true,
      managerServerId: null,
    } as unknown as McpServerRecord;
    const manager = {
      listTools: () => [
        {
          serverId: "srv-1",
          name: "ping",
          description: "Ping",
          inputSchema: {},
          annotations: { readOnlyHint: true },
        },
      ],
    } as unknown as MCPClientManager;
    const client = { load: async () => manager } as unknown as Parameters<
      typeof makeToolDiscovery
    >[0]["client"];
    const clock = manualClock(() => 5_000_000);
    let connectCalls = 0;
    let failConnect = true;
    const discovery = makeToolDiscovery({
      client,
      index: fakeIndex(),
      toolCache: new Map<string, McpToolDef[]>(),
      getServer: (name) => (name === "alpha" ? server : undefined),
      ensureConnected: () =>
        Effect.gen(function* () {
          connectCalls += 1;
          if (failConnect) {
            return yield* new McpServerError({
              code: "connect_failed",
              server: "alpha",
              detail: "ECONNREFUSED",
            });
          }
          return "srv-1";
        }),
      recordCheck: () => {},
    });
    const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
      Effect.runPromise(Effect.provideService(effect, Clock.Clock, clock));

    await expect(run(discovery.discoverTools("alpha", false))).rejects.toMatchObject({
      code: "connect_failed",
    });
    expect(connectCalls).toBe(1);
    expect(await run(discovery.discoverTools("alpha", false))).toEqual([]);
    expect(connectCalls).toBe(1);

    discovery.recordSuccess("srv-1");
    await expect(run(discovery.discoverTools("alpha", false))).rejects.toMatchObject({
      code: "connect_failed",
    });
    expect(connectCalls).toBe(2);
    expect(await run(discovery.discoverTools("alpha", false))).toEqual([]);
    expect(connectCalls).toBe(2);

    discovery.clearFailureBackoff("srv-1");
    failConnect = false;
    const discovered = await run(discovery.discoverTools("alpha", false));
    expect(connectCalls).toBe(3);
    expect(discovered.map((entry) => entry.name)).toEqual(["ping"]);
  });

  it("records per-server failure records and keeps state scoped to each instance", () => {
    const backoff = makeMcpFailureBackoff();
    backoff.recordFailure("s1", "timed out", 1_000);
    expect(backoff.failure("s1")).toEqual({ failedAt: 1_000, error: "timed out" });
    expect(backoff.isBackedOff("s1", 1_000 + MCP_FAILURE_BACKOFF_MS - 1)).toBe(true);
    expect(backoff.isBackedOff("s1", 1_000 + MCP_FAILURE_BACKOFF_MS)).toBe(false);
    expect(backoff.failure("s2")).toBeUndefined();

    backoff.recordSuccess("s1");
    expect(backoff.failure("s1")).toBeUndefined();

    backoff.recordFailure("s1", "again", 2_000);
    backoff.clearFailureBackoff("s1");
    expect(backoff.isBackedOff("s1", 2_000)).toBe(false);

    const left = mcpToolStateFor(new Map<string, McpToolDef[]>());
    const right = mcpToolStateFor(new Map<string, McpToolDef[]>());
    left.backoff.recordFailure("same-id", "left failed", 3_000);
    expect(right.backoff.failure("same-id")).toBeUndefined();
    expect(left.backoff).not.toBe(right.backoff);
    expect(left.listings).not.toBe(right.listings);
  });
});

describe("MCP tool listing cache", () => {
  it("serves warm listings with zero extra fetches or SQL queries and refreshes after the TTL or invalidation", () =>
    inDO("mcp-listing-warm@test", async (state) => {
      const now = { value: 10_000_000 };
      const clock = manualClock(() => now.value);
      const { manager, stats, setServerIds } = readyManager();
      const { run, service } = mcpWithClock(state, manager, clock);
      const server = await run(
        service.upsertServer("warm", "https://warm.example/mcp", {}, "headers"),
      );
      setServerIds([server.managerServerId ?? server.id]);
      const meter = installSqlMeter(state.storage);
      try {
        const first = await run(service.discoverTools("warm", false));
        expect(first.map((entry) => entry.name)).toEqual(["ping"]);
        expect(stats.listTools).toBe(1);

        meter.reset();
        const second = await run(service.discoverTools("warm", false));
        expect(second.map((entry) => entry.name)).toEqual(["ping"]);
        expect(stats.listTools).toBe(1);
        expect(meter.queries()).toEqual([]);
        expect(meter.rowsRead()).toBe(0);
        expect(meter.rowsWritten()).toBe(0);

        now.value += MCP_LISTING_TTL_MS;
        const expired = await run(service.discoverTools("warm", false));
        expect(expired.map((entry) => entry.name)).toEqual(["ping"]);
        expect(stats.listTools).toBe(2);

        const indexed = await run(service.indexTools("warm", [tool("warm", "fresh", true)]));
        expect(indexed.map((entry) => entry.name)).toEqual(["fresh"]);
        meter.reset();
        const afterIndex = await run(service.discoverTools("warm", false));
        expect(afterIndex.map((entry) => entry.name)).toEqual(["fresh"]);
        expect(stats.listTools).toBe(2);
        expect(meter.queries()).toEqual([]);

        await run(service.upsertServer("warm", "https://warm-new.example/mcp", {}, "headers"));
        const afterMutation = await run(service.discoverTools("warm", false));
        expect(afterMutation.map((entry) => entry.name)).toEqual(["ping"]);
        expect(stats.listTools).toBe(3);
      } finally {
        meter.restore();
      }
    }));

  it("bounds the listing cache to 32 servers and expires entries cleanly", () => {
    const cache = makeMcpListingCache();
    cache.set("a", [tool("a", "one")], 1_000);
    expect(cache.get("a", 1_000 + MCP_LISTING_TTL_MS - 1)).toEqual({
      state: "fresh",
      tools: [tool("a", "one")],
    });
    expect(cache.get("a", 1_000 + MCP_LISTING_TTL_MS)).toEqual({
      state: "expired",
      tools: [tool("a", "one")],
    });
    expect(cache.get("a", 1_000 + MCP_LISTING_TTL_MS)).toEqual({ state: "miss" });

    for (let i = 0; i < MCP_LISTING_CACHE_MAX_SERVERS + 1; i++) {
      cache.set(`s${i}`, [tool(`s${i}`, "t")], 2_000);
    }
    expect(cache.size()).toBe(MCP_LISTING_CACHE_MAX_SERVERS);
    expect(cache.get("s0", 2_000)).toEqual({ state: "miss" });
    expect(cache.get(`s${MCP_LISTING_CACHE_MAX_SERVERS}`, 2_000).state).toBe("fresh");

    cache.invalidate(`s${MCP_LISTING_CACHE_MAX_SERVERS}`);
    expect(cache.get(`s${MCP_LISTING_CACHE_MAX_SERVERS}`, 2_000)).toEqual({ state: "miss" });

    cache.clear();
    expect(cache.size()).toBe(0);
  });
});
