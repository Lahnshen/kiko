import { env, runInDurableObject } from "cloudflare:test";
import type { MCPClientManager } from "agents/mcp/client";
import { describe, expect, it } from "vitest";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { mcpWith } from "./support/domain.js";

const testEnv = env as unknown as Env;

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
  let calls: {
    query: string;
    cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  }[] = [];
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

const isWrite = (query: string) => /\b(INSERT|UPDATE|DELETE)\b/i.test(query);

const fakeManager = () =>
  ({
    mcpConnections: new Proxy({}, { get: () => ({ connectionState: "ready" }) }),
    waitForConnections: async () => {},
    registerServer: async () => "srv-1",
    connectToServer: async () => ({ state: "ready" }),
    discoverIfConnected: async () => ({ success: true }),
    listServers: () => [],
    listTools: () => [],
    removeServer: async () => {},
    closeConnection: async () => {},
    callTool: async () => ({ content: [] }),
  }) as unknown as MCPClientManager;

const inDO = (name: string, run: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(
    testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)),
    (_instance, state) => run(state),
  );

interface IndexedToolInput {
  name: string;
  description: string;
  inputSchemaJson: string;
  readOnly: boolean;
}

const makeTools = (count: number): IndexedToolInput[] =>
  Array.from({ length: count }, (_, i) => ({
    name: `tool_${String(i).padStart(2, "0")}`,
    description: `Tool number ${i}`,
    inputSchemaJson: JSON.stringify({
      type: "object",
      properties: {
        id: { type: "string", description: `Identifier for tool ${i}` },
      },
      required: ["id"],
    }),
    readOnly: i % 2 === 0,
  }));

describe("MCP server list cache and tool-catalog write short-circuit", () => {
  it("serves warm listServers() calls with zero SQLite reads and invalidates immediately on mutations", () =>
    inDO("mcp-scale-server-cache@test", async (state) => {
      const { mcp } = mcpWith(state, fakeManager());
      await mcp.upsertServer("alpha", "https://alpha.example/mcp", {}, "headers");
      await mcp.upsertServer("beta", "https://beta.example/mcp", {}, "headers", {
        allowTools: ["keep_*"],
      });
      await mcp.upsertServer("oauth", "https://oauth.example/mcp", {}, "oauth");
      expect(mcp.listServers().map((server) => server.name)).toEqual(["alpha", "beta", "oauth"]);

      const meter = installSqlMeter(state.storage);
      try {
        meter.reset();
        for (let i = 0; i < 3; i++) {
          expect(mcp.listServers()).toHaveLength(3);
        }
        expect(meter.queries()).toEqual([]);
        expect(meter.rowsRead()).toBe(0);
        expect(meter.rowsWritten()).toBe(0);

        // Update invalidates immediately (new URL is visible on the very next call).
        await mcp.upsertServer("alpha", "https://alpha-new.example/mcp", {}, "headers");
        meter.reset();
        const afterUpdate = mcp.listServers();
        expect(afterUpdate.find((server) => server.name === "alpha")?.url).toBe(
          "https://alpha-new.example/mcp",
        );
        expect(mcp.listServers()).toEqual(afterUpdate);
        expect(meter.queries()).toEqual([]);

        // Enable/disable status mutation invalidates immediately.
        await mcp.setEnabled("beta", false);
        meter.reset();
        const afterDisable = mcp.listServers();
        expect(afterDisable.find((server) => server.name === "beta")?.enabled).toBe(false);
        expect(mcp.listServers()).toEqual(afterDisable);
        expect(meter.queries()).toEqual([]);

        // OAuth/auth-mode mutation invalidates immediately.
        await mcp.upsertServer("oauth", "https://oauth.example/mcp", {}, "headers");
        meter.reset();
        const afterAuthMode = mcp.listServers();
        expect(afterAuthMode.find((server) => server.name === "oauth")?.authMode).toBe("headers");
        expect(mcp.listServers()).toEqual(afterAuthMode);
        expect(meter.queries()).toEqual([]);

        // Remove invalidates immediately (the next read reloads once, then warm hits are free again).
        expect(await mcp.deleteServer("beta")).toBe(true);
        meter.reset();
        const afterDelete = mcp.listServers();
        expect(afterDelete.map((server) => server.name)).toEqual(["alpha", "oauth"]);
        meter.reset();
        expect(mcp.listServers()).toEqual(afterDelete);
        expect(meter.queries()).toEqual([]);
      } finally {
        meter.restore();
      }
    }));
});

describe("MCP tool index unchanged-catalog short-circuit", () => {
  it("performs zero SQLite writes on identical repeat indexMcpTools calls, even reordered/canonicalized", () =>
    inDO("mcp-scale-index-repeat@test", async (state) => {
      const { mcp } = mcpWith(state, fakeManager());
      await mcp.upsertServer("catalog", "https://catalog.example/mcp", {}, "headers");
      const tools = makeTools(40);
      const first = mcp.indexMcpTools("catalog", tools);
      expect(first.indexed).toHaveLength(40);

      const meter = installSqlMeter(state.storage);
      try {
        // Same catalog in reverse order, with reordered JSON schema keys: semantically identical.
        const reordered = [...tools].reverse().map((tool) => {
          const parsed = JSON.parse(tool.inputSchemaJson) as Record<string, unknown>;
          const reorderedSchema = Object.fromEntries(Object.entries(parsed).reverse());
          return { ...tool, inputSchemaJson: JSON.stringify(reorderedSchema) };
        });
        meter.reset();
        const second = mcp.indexMcpTools("catalog", reordered);
        expect([...second.indexed].sort()).toEqual([...first.indexed].sort());
        expect(meter.queries()).toEqual([]);
        expect(meter.rowsWritten()).toBe(0);

        // A fresh service instance (as after DO hibernation) compares against stored rows and skips writes too.
        const { mcp: cold } = mcpWith(state, fakeManager());
        meter.reset();
        const coldResult = cold.indexMcpTools("catalog", tools);
        expect(coldResult.indexed).toHaveLength(40);
        expect(meter.queries().filter(isWrite)).toEqual([]);
        expect(meter.rowsWritten()).toBe(0);
      } finally {
        meter.restore();
      }
    }));

  it("reindexes when any catalog field changes and never skips after a policy change", () =>
    inDO("mcp-scale-index-changed@test", async (state) => {
      const { mcp } = mcpWith(state, fakeManager());
      await mcp.upsertServer("catalog", "https://catalog.example/mcp", {}, "headers");
      const tools = makeTools(5);
      mcp.indexMcpTools("catalog", tools);

      const meter = installSqlMeter(state.storage);
      try {
        const variants: IndexedToolInput[][] = [
          tools.map((tool, i) =>
            i === 0 ? { ...tool, description: "Changed description" } : tool,
          ),
          tools.map((tool, i) =>
            i === 0
              ? {
                  ...tool,
                  inputSchemaJson: JSON.stringify({
                    type: "object",
                    properties: { other: { type: "number" } },
                  }),
                }
              : tool,
          ),
          tools.map((tool, i) => (i === 0 ? { ...tool, readOnly: !tool.readOnly } : tool)),
        ];
        for (const variant of variants) {
          meter.reset();
          mcp.indexMcpTools("catalog", variant);
          expect(meter.queries().some(isWrite)).toBe(true);
          expect(meter.rowsWritten()).toBeGreaterThan(0);
        }
        const last = mcp.listIndexedTools("catalog").find((tool) => tool.name === "tool_00");
        expect(last?.readOnly).toBe(false);

        // Policy loosening must re-add previously filtered tools rather than short-circuit.
        await mcp.upsertServer("policy", "https://policy.example/mcp", {}, "headers", {
          allowTools: ["keep_*"],
        });
        const policyTools: IndexedToolInput[] = [
          { name: "keep_one", description: "Kept", inputSchemaJson: "{}", readOnly: true },
          { name: "drop_two", description: "Filtered", inputSchemaJson: "{}", readOnly: false },
        ];
        expect(mcp.indexMcpTools("policy", policyTools).indexed).toEqual(["keep_one"]);
        await mcp.upsertServer("policy", "https://policy.example/mcp", {}, "headers", {
          allowTools: null,
        });
        meter.reset();
        expect([...mcp.indexMcpTools("policy", policyTools).indexed].sort()).toEqual([
          "drop_two",
          "keep_one",
        ]);
        expect(meter.queries().some(isWrite)).toBe(true);
        expect(mcp.countIndexedTools("policy")).toBe(2);
      } finally {
        meter.restore();
      }
    }));
});
