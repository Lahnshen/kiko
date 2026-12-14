import { env, runInDurableObject } from "cloudflare:test";
import type { MCPClientManager } from "agents/mcp/client";
import { describe, expect, it } from "vitest";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { mcpWith } from "./support/domain.js";

const testEnv = env as unknown as Env;

/** What the agents MCP client persists for a server it has registered: its callback, and its sign-in URL while OAuth is pending. */
const storeClientServer = (state: DurableObjectState, id: string, authUrl: string | null) => {
  state.storage.sql.exec(`CREATE TABLE IF NOT EXISTS cf_agents_mcp_servers (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, server_url TEXT NOT NULL, callback_url TEXT NOT NULL,
    client_id TEXT, auth_url TEXT, server_options TEXT)`);
  state.storage.sql.exec(
    "INSERT INTO cf_agents_mcp_servers (id, name, server_url, callback_url, auth_url) VALUES (?, ?, ?, ?, ?)",
    id,
    id,
    `https://${id}.example/mcp`,
    "https://app.kiko.works/mcp/oauth/callback",
    authUrl,
  );
};

const callback = (serverId: string, path = "/mcp/oauth/callback") =>
  new Request(`https://app.kiko.works${path}?code=c&state=nonce.${serverId}`);

describe("MCP OAuth state the client stored", () => {
  it("claims an OAuth callback for any server the client stored, before the client loads", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("mcp-oauth-stored-callback@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      storeClientServer(state, "srv-pending", "https://auth.example/authorize?x=1");
      storeClientServer(state, "srv-known", null);
      const { mcp } = mcpWith(state, {} as MCPClientManager);
      expect([
        mcp.isOAuthCallback(callback("srv-pending")),
        mcp.isOAuthCallback(callback("srv-pending", "/api/mcp/oauth/callback")),
        mcp.isOAuthCallback(callback("srv-known")),
        mcp.isOAuthCallback(callback("srv-other")),
      ]).toEqual([true, true, true, false]);
    });
  });

  it("shows a server's pending sign-in URL in its view", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("mcp-oauth-stored-view@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const { mcp } = mcpWith(state, {} as MCPClientManager);
      const server = await mcp.upsertServer("calendar", "https://calendar.example/mcp", {}, "oauth");
      storeClientServer(state, server.managerServerId ?? server.id, "https://auth.example/authorize?calendar=1");
      expect(mcp.listServerViews().find((view) => view.name === "calendar")?.authUrl).toBe("https://auth.example/authorize?calendar=1");
    });
  });
});
