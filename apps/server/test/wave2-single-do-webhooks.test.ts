import { describe, expect, it } from "vitest";
import { mcpWith } from "./support/domain.js";
import { env, runInDurableObject } from "cloudflare:test";
import { SELF } from "./support/self.js";
import type { MCPClientManager } from "agents/mcp/client";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { classifyAppFailure } from "../src/mcp/policy.js";
import { sha256Base64Url } from "../src/lib/crypto.js";
import { signHmacSha256 } from "../src/security/webhook-auth.js";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { newChatId } from "@kiko/protocol";
import { connect, until } from "./support/rpc.js";

const testEnv = env as unknown as Env;

describe("Workstream W8: Single-DO OAuth, Durable Webhooks Registry & MCP Error Polish", () => {
  it("runs inbound OAuth DCR, PKCE, token issuance, /mcp, and /api/mcp/grants 100% inside TockDO with no OAUTH_STORE binding", async () => {
    expect("OAUTH_STORE" in (env as Record<string, unknown>)).toBe(false);

    const owner = "w8-single-do-oauth@test";
    const regRes = await SELF.fetch("https://kiko.local/oauth/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-kiko-owner": owner,
      },
      body: JSON.stringify({
        client_name: "Wave2 Local Client",
        redirect_uris: ["https://client.example/cb"],
      }),
    });
    expect(regRes.status).toBe(201);
    const { client_id } = (await regRes.json()) as { client_id: string };

    const verifier = "wave2-single-do-pkce-verifier-0123456789abcdef";
    const challenge = await sha256Base64Url(verifier);

    const consentRes = await SELF.fetch(
      `https://kiko.local/oauth/authorize?client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&code_challenge=${encodeURIComponent(challenge)}&scope=read&state=st1`,
      { headers: { "x-kiko-owner": owner } },
    );
    expect(consentRes.status).toBe(200);
    const consentHtml = await consentRes.text();
    expect(consentHtml).toContain("Wave2 Local Client");
    const csrfToken = /name="csrf_token" value="([^"]+)"/.exec(consentHtml)?.[1] ?? "";

    const form = new FormData();
    form.set("csrf_token", csrfToken);
    form.set("client_id", client_id);
    form.set("redirect_uri", "https://client.example/cb");
    form.set("state", "st1");
    form.set("code_challenge", challenge);
    form.set("scope", "read");
    form.set("decision", "approve");

    const authRes = await SELF.fetch("https://kiko.local/oauth/authorize", {
      method: "POST",
      headers: { "x-kiko-owner": owner },
      body: form,
      redirect: "manual",
    });
    expect(authRes.status).toBe(302);
    const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;
    expect(code).toBeTruthy();

    const tokRes = await SELF.fetch("https://kiko.local/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        client_id,
        redirect_uri: "https://client.example/cb",
        code_verifier: verifier,
      }),
    });
    expect(tokRes.status).toBe(200);
    const { access_token, scope } = (await tokRes.json()) as {
      access_token: string;
      scope: string;
    };
    expect(scope).toBe("read");

    const mcpRes = await SELF.fetch("https://kiko.local/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_channels", arguments: {} },
      }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpBody = (await mcpRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(mcpBody.result.content[0]!.text)).toBeInstanceOf(Array);

    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner));
    await runInDurableObject(stub, (_instance, state) => {
      const clientRow = state.storage.sql
        .exec<{ client_id: string }>(`SELECT client_id FROM oauth_clients`)
        .one();
      const tokenRow = state.storage.sql
        .exec<{ client_id: string }>(`SELECT client_id FROM oauth_tokens WHERE owner = ?`, owner)
        .one();
      expect(tokenRow.client_id).toBe(clientRow.client_id);
    });

    const grantsRes = await SELF.fetch("https://kiko.local/api/mcp/grants", {
      headers: { "x-kiko-owner": owner },
    });
    expect(grantsRes.status).toBe(200);
    const { grants } = (await grantsRes.json()) as {
      grants: Array<{ id: string; label: string; scope: string; owner: string }>;
    };
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      label: "Wave2 Local Client",
      scope: "read",
      owner,
    });

    const shortPrefixRes = await SELF.fetch(
      `https://kiko.local/api/mcp/grants/${encodeURIComponent(grants[0]!.id.slice(0, 4))}`,
      {
        method: "DELETE",
        headers: { "x-kiko-owner": owner },
      },
    );
    expect(shortPrefixRes.status).toBe(200);
    expect(await shortPrefixRes.json()).toEqual({ revoked: false });

    const revokeRes = await SELF.fetch(
      `https://kiko.local/api/mcp/grants/${encodeURIComponent(grants[0]!.id)}`,
      {
        method: "DELETE",
        headers: { "x-kiko-owner": owner },
      },
    );
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toEqual({ revoked: true });

    const afterRevokeRes = await SELF.fetch("https://kiko.local/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(afterRevokeRes.status).toBe(401);

    const tamperedRes = await SELF.fetch("https://kiko.local/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer kiko_t_ZmFrZQ.invalidsig",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
    });
    expect(tamperedRes.status).toBe(401);
  });

  it("supports durable tock_webhooks CRUD, automatic secret/filter/channel resolution, and disabled rejection", async () => {
    const owner = "w8-webhooks-registry@test";
    const kiko = await connect(owner, [fauxAssistantMessage("ok"), fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner));
    const customSecret = "stripe-custom-signing-secret-888";
    await stub.setSecret("stripe_billing_secret", customSecret);
    const billing = newChatId();
    const explicit = newChatId();
    await kiko.call("session.create", { threadId: billing });
    await kiko.call("session.create", { threadId: explicit });

    await kiko.call("workspace.write", {
      path: "/workspace/scripts/stripe-paid.ts",
      content: `if (payload.type !== "invoice.paid") return { pass: false };
         return { pass: true, summary: "Paid $" + payload.amount };`,
    });
    await kiko.call("workspace.write", { path: "/workspace/scripts/override-pass.ts", content: 'return { pass: true, summary: "Overridden" };' });

    const created = await stub.upsertWebhook({
      id: "stripe-billing",
      name: "Stripe Billing",
      secretName: "stripe_billing_secret",
      filterScript: "stripe-paid",
      channelId: billing,
      enabled: true,
    });
    expect(created).toMatchObject({
      id: "stripe-billing",
      name: "Stripe Billing",
      secretName: "stripe_billing_secret",
      filterScript: "stripe-paid",
      channelId: billing,
      enabled: true,
    });

    const listed = await stub.listWebhooks();
    expect(listed.map((h) => h.id)).toEqual(["stripe-billing"]);

    const deliver = async (payload: object, deliveryId: string, query = "") => {
      const body = JSON.stringify(payload);
      const timestamp = Math.floor(Date.now() / 1000);
      return SELF.fetch(`https://kiko.local/api/hooks/stripe-billing?owner=${encodeURIComponent(owner)}${query}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": `t=${timestamp},v1=${await signHmacSha256(customSecret, `${timestamp}.${body}`, "hex")}`,
          "x-delivery-id": deliveryId,
        },
        body,
      });
    };
    const said = async (sessionId: string, text: string) => JSON.stringify(await kiko.messages(sessionId)).includes(text);

    const skipped = await deliver({ type: "customer.created" }, "st-deliv-1");
    expect(skipped.status).toBe(202);
    expect(await skipped.json()).toEqual({ accepted: true, queued: true, deliveryId: "st-deliv-1" });
    expect((await deliver({ type: "invoice.paid", amount: 99 }, "st-deliv-2")).status).toBe(202);
    expect((await deliver({ type: "customer.created" }, "st-deliv-3", `&filter=override-pass&channel=${explicit}`)).status).toBe(202);

    await until(async () => ((await said(billing, "[webhook:stripe-billing] Paid $99")) ? true : undefined), "the paid invoice in the hook's channel");
    await until(async () => ((await said(explicit, "[webhook:stripe-billing] Overridden")) ? true : undefined), "the overridden delivery in the explicit channel");
    expect(await said(billing, "customer.created")).toBe(false);

    const disabledHook = await stub.upsertWebhook({
      id: "stripe-billing",
      enabled: false,
    });
    expect(disabledHook.enabled).toBe(false);
    expect(disabledHook.secretName).toBe("stripe_billing_secret");
    expect(disabledHook.filterScript).toBe("stripe-paid");

    const disabledHttp = await deliver({ type: "invoice.paid", amount: 150 }, "st-http-disabled");
    expect(disabledHttp.status).toBe(403);
    expect(await disabledHttp.json()).toEqual({
      accepted: false,
      code: "webhook_disabled",
      reason: "webhook_disabled:stripe-billing",
    });

    expect(await stub.deleteWebhook("stripe-billing")).toBe(true);
    expect(await stub.deleteWebhook("stripe-billing")).toBe(false);
    expect(await stub.listWebhooks()).toEqual([]);
    kiko.close();
  });

  it("emits structured mcp_auth_expired and mcp_rate_limited recovery errors from Mcp.callTool", async () => {
    expect(classifyAppFailure("HTTP 401 Unauthorized")).toBe("auth");
    expect(classifyAppFailure("auth_expired: refresh token revoked")).toBe("auth");
    expect(classifyAppFailure("HTTP 429 Too Many Requests")).toBe("rate_limited");
    expect(classifyAppFailure("Rate limit exceeded, Retry-After: 30")).toBe("rate_limited");

    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w8-mcp-errors@test"));
    const kiko = await connect("w8-mcp-errors@test");
    await kiko.call("mcp.upsert", { name: "linear", url: "https://linear.example.com/mcp" });
    kiko.close();

    await runInDurableObject(stub, async (_instance, state) => {
      const serverRow = state.storage.sql
        .exec<{ id: string; manager_server_id: string | null }>(
          `SELECT id, manager_server_id FROM tock_mcp_servers WHERE name = ?`,
          "linear",
        )
        .one();
      const serverId = serverRow.manager_server_id ?? serverRow.id;
      let nextBehavior: () => Promise<unknown> = async () => ({ content: [] });

      const fakeManager = {
        waitForConnections: async () => {},
        removeServer: async () => {},
        mcpConnections: {
          [serverId]: { connectionState: "ready" },
        },
        callTool: async () => nextBehavior(),
      } as unknown as MCPClientManager;

      const hub = mcpWith(state, fakeManager).mcp;

      nextBehavior = async () => {
        throw new Error("401 invalid_token: access token expired");
      };
      await expect(hub.callTool("linear", "list_issues", {})).rejects.toThrow(
        "mcp_auth_expired:linear:reconnect_required",
      );
      expect(hub.listServers().find((s) => s.name === "linear")?.lastFailureKind).toBe("auth");

      nextBehavior = async () => {
        throw new Error("429 Too Many Requests: rate limit exceeded");
      };
      await expect(hub.callTool("linear", "list_issues", {})).rejects.toThrow(
        "mcp_rate_limited:linear:retry_later",
      );
      expect(hub.listServers().find((s) => s.name === "linear")?.lastFailureKind).toBe("rate_limited");

      nextBehavior = async () => ({
        isError: true,
        content: [{ type: "text", text: "Quota exceeded — rate limited" }],
      });
      await expect(hub.callTool("linear", "list_issues", {})).rejects.toThrow(
        "mcp_rate_limited:linear:retry_later",
      );

      nextBehavior = async () => ({
        isError: true,
        content: [{ type: "text", text: "Token has expired; please reauth" }],
      });
      await expect(hub.callTool("linear", "list_issues", {})).rejects.toThrow(
        "mcp_auth_expired:linear:reconnect_required",
      );
    });
  });

  it("omits tock_mcp_event_watches from canonical TockDO schema while creating OAuth and webhook tables", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("w8-schema-check@test"));
    await runInDurableObject(stub, (_instance, state) => {
      const tables = new Set(
        state.storage.sql
          .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
          .toArray()
          .map((row) => row.name),
      );
      expect(tables.has("tock_mcp_event_watches")).toBe(false);
      expect(tables.has("tock_webhooks")).toBe(true);
      expect(tables.has("oauth_clients")).toBe(true);
      expect(tables.has("oauth_codes")).toBe(true);
      expect(tables.has("oauth_tokens")).toBe(true);
    });
  });
});
