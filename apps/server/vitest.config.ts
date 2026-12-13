import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

/**
 * Outbound calls the suite makes on purpose: `*.slow.test` is a working MCP server (streamable HTTP) that answers every
 * request 400 ms late, so cold-start tests see what connecting to MCP servers costs. Everything else goes out unchanged.
 */
async function outbound(request: Request): Promise<Response> {
  if (!new URL(request.url).hostname.endsWith(".slow.test")) {
    return fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer(),
      redirect: "manual",
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  if (request.method !== "POST") return new Response(null, { status: request.method === "DELETE" ? 200 : 405 });
  const message = (await request.json()) as { id?: number | string; method?: string };
  if (message.id === undefined) return new Response(null, { status: 202 });
  const result =
    message.method === "initialize"
      ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1.0.0" } }
      : message.method === "tools/list"
        ? { tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }] }
        : {};
  return Response.json({ jsonrpc: "2.0", id: message.id, result }, { headers: { "mcp-session-id": "slow-session" } });
}

export default defineConfig({
  // One worker for every test file: the pool's per-file worker teardown crashes workerd on this version (a 1009 close
  // surfaces as an unhandled WebSocket error and takes the worker with it), which fails the run after the tests pass.
  // Files already name their own durable object, so a shared worker changes nothing about what each test sees.
  test: { isolate: false, testTimeout: 15_000 },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          VAULT_MASTER_KEY: "test-master-key-32-bytes-minimum-1234",
          DEV_ALLOW_ANON: "1",
          // Tests never see a developer's real key from .dev.vars, so the vault starts empty.
          OPENCODE_API_KEY: "",
          TOCK_MODEL: ""
        },
        outboundService: outbound
      }
    })
  ]
});
