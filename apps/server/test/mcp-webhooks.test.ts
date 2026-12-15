import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { describe, expect, it } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { SELF } from "./support/self.js";
import worker from "../src/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { type Mcp } from "../src/mcp/Mcp.js";
import { isToolAllowed, type McpToolDef } from "../src/mcp/policy.js";
import {
  extractDeliveryId,
  signHmacSha256,
  verifyEdgeWebhookRequest,
  verifyWebhookAuth,
} from "../src/security/webhook-auth.js";
import { Webhooks } from "../src/automation/Webhooks.js";
import { runtimeFor } from "./support/domain.js";
import { connect, scriptModel, until } from "./support/rpc.js";
import { createKikoExtension } from "../src/runtime/tools/index.js";
import { newChatId } from "@kiko/protocol";
import { codemode } from "./support/services.js";

const testEnv = env as unknown as Env;

function makeToolInput(name: string, description: string, readOnly = true) {
  return {
    name,
    description,
    inputSchemaJson: JSON.stringify({
      type: "object",
      properties: {
        id: { type: "string", description: `Identifier for ${name}` },
      },
      required: ["id"],
    }),
    readOnly,
  };
}

function makeTool(serverName: string, name: string, description: string, readOnly = true): McpToolDef {
  return {
    serverName,
    name,
    description,
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: `Identifier for ${name}` },
      },
      required: ["id"],
    },
    readOnly,
  };
}

async function createWriteMcpToken(owner: string): Promise<string> {
  const regRes = await SELF.fetch("https://kiko.local/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test Write MCP Client",
      redirect_uris: ["https://client.example/cb"],
    }),
  });
  expect(regRes.status).toBe(201);
  const { client_id } = (await regRes.json()) as { client_id: string };

  const verifier = "pkce-verifier-write-scope-0123456789abcdef";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const consentHtml = await (
    await SELF.fetch(
      `https://kiko.local/oauth/authorize?client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&code_challenge=${encodeURIComponent(challenge)}&scope=write`,
      { headers: { "x-kiko-owner": owner } },
    )
  ).text();
  const form = new FormData();
  form.set("csrf_token", /name="csrf_token" value="([^"]+)"/.exec(consentHtml)?.[1] ?? "");
  form.set("client_id", client_id);
  form.set("redirect_uri", "https://client.example/cb");
  form.set("code_challenge", challenge);
  form.set("scope", "write");
  form.set("decision", "approve");

  const authRes = await SELF.fetch("https://kiko.local/oauth/authorize", {
    method: "POST",
    headers: { "x-kiko-owner": owner },
    body: form,
    redirect: "manual",
  });
  expect(authRes.status).toBe(302);
  const code = new URL(authRes.headers.get("location")!).searchParams.get("code")!;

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
  const { access_token } = (await tokRes.json()) as { access_token: string };
  return access_token;
}

describe("Workstream 4: Generic MCP Engine + Edge-Verified Push Webhooks", () => {
  it("indexes 100+ MCP tools in FTS5 and returns progressive compact matches + top schemas", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("mcp-fts@test"));
    const kiko = await connect("mcp-fts@test");
    await kiko.call("mcp.upsert", { name: "crm", url: "https://crm.example.com/mcp" });
    await kiko.call("mcp.upsert", { name: "router", url: "https://router.example.com/mcp" });
    kiko.close();

    const crmTools = [];
    for (let i = 0; i < 95; i++) {
      crmTools.push(
        makeToolInput(`contact_action_${i}`, `Manage generic customer contact record number ${i}`),
      );
    }
    crmTools.push(
      makeToolInput("invoice_create", "Create a new customer billing invoice", false),
      makeToolInput("invoice_refund", "Issue a partial or full refund for a paid invoice", false),
      makeToolInput("invoice_list", "List customer invoices and payment status", true),
      makeToolInput("invoice_void", "Void an unpaid draft invoice", false),
      makeToolInput("invoice_get", "Fetch details of a single invoice by id", true),
      makeToolInput("invoice_export_pdf", "Export an invoice document as PDF", true),
    );
    await stub.indexMcpTools("crm", crmTools);

    const routerTools = [
      makeToolInput("search_actions", "Search available meta actions", true),
      makeToolInput("execute_action", "Execute a selected meta action", false),
      makeToolInput("list_connections", "List active external connections", true),
    ];
    await stub.indexMcpTools("router", routerTools);

    const searchRes = await stub.searchMcpTools("invoice refund", { limit: 3 });
    expect(searchRes.matches.length).toBeGreaterThanOrEqual(6);
    expect(searchRes.tools).toHaveLength(3);
    expect(searchRes.tools[0]?.name).toBe("invoice_refund");
    expect(JSON.parse(searchRes.tools[0]!.inputSchemaJson)).toHaveProperty("properties");

    const scopedRes = await stub.searchMcpTools("meta action", { serverName: "router", limit: 5 });
    expect(scopedRes.matches.every((m) => m.serverName === "router")).toBe(true);
    expect(scopedRes.tools.map((t) => t.name)).toContain("search_actions");
  });

  it("enforces generic per-server allowTools and denyTools in discovery, FTS5, and callTool", async () => {
    expect(isToolAllowed("issue_list", { allowTools: ["issue_*"], denyTools: ["issue_delete"] })).toBe(true);
    expect(isToolAllowed("issue_delete", { allowTools: ["issue_*"], denyTools: ["issue_delete"] })).toBe(false);
    expect(isToolAllowed("billing_charge", { allowTools: ["issue_*"] })).toBe(false);

    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("mcp-policy@test"));
    const kiko = await connect("mcp-policy@test");
    await kiko.call("mcp.upsert", {
      name: "tracker",
      url: "https://tracker.example.com/mcp",
      allowTools: ["issue_*", "search_docs"],
      denyTools: ["issue_delete", "*_admin"],
    });

    const { indexed } = await stub.indexMcpTools("tracker", [
      makeToolInput("issue_list", "List project issues", true),
      makeToolInput("issue_create", "Create a new issue", false),
      makeToolInput("issue_delete", "Permanently delete an issue", false),
      makeToolInput("issue_admin", "Administer issue permissions", false),
      makeToolInput("search_docs", "Search workspace documentation", true),
      makeToolInput("billing_charge", "Charge a credit card", false),
    ]);

    expect([...indexed].sort()).toEqual(["issue_create", "issue_list", "search_docs"]);

    const searchDelete = await stub.searchMcpTools("delete permanently");
    expect(searchDelete.matches.map((m) => m.name)).not.toContain("issue_delete");

    const searchBilling = await stub.searchMcpTools("billing charge");
    expect(searchBilling.matches.map((m) => m.name)).not.toContain("billing_charge");

    const blockedDelete = await codemode(
      stub,
      `return await kiko.callMcp("tracker", "issue_delete", {});`,
    );
    expect(blockedDelete.ok).toBe(false);
    expect(blockedDelete.error).toContain("mcp_tool_blocked:tracker/issue_delete");

    const blockedBilling = await codemode(
      stub,
      `return await kiko.callMcp("tracker", "billing_charge", {});`,
    );
    expect(blockedBilling.ok).toBe(false);
    expect(blockedBilling.error).toContain("mcp_tool_blocked:tracker/billing_charge");

    await kiko.call("mcp.upsert", { name: "tracker", url: "https://tracker.example.com/mcp", allowTools: ["issue_list"], denyTools: null });
    const afterNarrow = await stub.searchMcpTools("search workspace documentation", { serverName: "tracker" });
    expect(afterNarrow.matches).toHaveLength(0);
    const blockedCreate = await codemode(stub, `return await kiko.callMcp("tracker", "issue_create", {});`);
    expect(blockedCreate.ok).toBe(false);
    expect(blockedCreate.error).toContain("mcp_tool_blocked:tracker/issue_create");
    kiko.close();
  });

  it("supports mcp_discover progressive modes (list, compact >10, full <=10, FTS query)", async () => {
    const mockToolsByServer = new Map<string, McpToolDef[]>();
    const largeTools = Array.from({ length: 15 }, (_, i) =>
      makeTool("big", `tool_${i}`, `Line one for tool ${i}\nLine two detail`),
    );
    const smallTools = [
      makeTool("small", "meta_search", "Search tools"),
      makeTool("small", "meta_run", "Run tool", false),
    ];
    mockToolsByServer.set("big", largeTools);
    mockToolsByServer.set("small", smallTools);

    const fakeMcp = {
      listServers: () =>
        Effect.succeed([
          { name: "big", url: "https://big.example/mcp", authMode: "headers", enabled: true, toolCount: 15 },
          { name: "small", url: "https://small.example/mcp", authMode: "headers", enabled: true, toolCount: 2 },
        ]),
      countIndexedTools: (s?: string) => Effect.succeed(s ? (mockToolsByServer.get(s)?.length ?? 0) : 17),
      discoverTools: (s: string) => Effect.succeed(mockToolsByServer.get(s) ?? []),
      searchTools: (query: string, opts?: { serverName?: string; limit?: number }) => Effect.sync(() => {
        const limit = opts?.limit ?? 5;
        const pool = opts?.serverName
          ? (mockToolsByServer.get(opts.serverName) ?? [])
          : [...largeTools, ...smallTools];
        const hits = pool.filter(
          (t) => t.name.includes(query) || t.description.toLowerCase().includes(query.toLowerCase()),
        );
        return {
          matches: hits.map((t) => ({
            serverName: t.serverName,
            name: t.name,
            description: t.description.replace(/\s+/g, " "),
            readOnly: t.readOnly,
          })),
          tools: hits.slice(0, limit),
        };
      }),
    };

    const ext = createKikoExtension({
      domain: ManagedRuntime.make(Layer.empty),
      mcp: fakeMcp as unknown as Mcp["Service"],
      getChannelForSession: () => Effect.undefined,
    } as unknown as Parameters<typeof createKikoExtension>[0]);

    const discover = ext.tools?.find((t) => t.name === "mcp_discover");
    expect(discover).toBeDefined();

    const exec = async (args: Record<string, unknown>) => {
      const res = await discover!.execute(
        args as never,
        {} as never,
        {} as never,
      );
      const first = res.output?.[0] as { text: string } | undefined;
      expect(first).toBeDefined();
      return JSON.parse(first!.text) as Record<string, unknown>;
    };

    const listOut = await exec({});
    expect((listOut.servers as Array<{ name: string; toolCount: number }>).map((s) => [s.name, s.toolCount])).toEqual([
      ["big", 15],
      ["small", 2],
    ]);

    const smallOut = await exec({ server: "small" });
    expect(smallOut.mode).toBe("full");
    expect((smallOut.tools as McpToolDef[])[0]).toHaveProperty("inputSchema");

    const bigOut = await exec({ server: "big" });
    expect(bigOut.mode).toBe("compact");
    expect(bigOut.totalTools).toBe(15);
    expect((bigOut.tools as Array<Record<string, unknown>>)[0]).not.toHaveProperty("inputSchema");
    expect(String((bigOut.tools as Array<{ description: string }>)[0]?.description)).not.toContain("\n");

    const queryOut = await exec({ query: "tool_1", limit: 2 });
    expect((queryOut.matches as unknown[]).length).toBeGreaterThan(2);
    expect((queryOut.tools as McpToolDef[]).length).toBe(2);
    expect((queryOut.tools as McpToolDef[])[0]).toHaveProperty("inputSchema");
  });

  it("auto-deletes zero-token async watchers on state change when autoDeleteOnMatch is true", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("routine-autodelete@test"));
    const kiko = await connect("routine-autodelete@test");
    await kiko.call("workspace.write", { path: "/workspace/job-state.txt", content: "pending" });
    const listed = async () => ((await kiko.call("routine.list")) as readonly { id: string }[]).some((r) => r.id === routine.id);

    const routine = (await kiko.call("routine.upsert", { routine: {
      name: "Async Job Watcher",
      schedule: "300",
      scheduleType: "interval",
      prompt: "Report completed async job to the user.",
      checkScript: `return await kiko.fsRead("/workspace/job-state.txt");`,
      quietIfUnchanged: true,
      enabled: true,
      autoDeleteOnMatch: true,
    } } as never)) as { id: string; autoDeleteOnMatch: boolean };
    expect(routine.autoDeleteOnMatch).toBe(true);

    const r1 = await stub.triggerRoutineNow(routine.id);
    expect(r1).toEqual({ ran: true, skippedUnchanged: true, wokeModel: false, runId: expect.any(String) });
    expect(await listed()).toBe(true);

    const r2 = await stub.triggerRoutineNow(routine.id);
    expect(r2).toEqual({ ran: true, skippedUnchanged: true, wokeModel: false, runId: expect.any(String) });
    expect(await listed()).toBe(true);

    await kiko.call("workspace.write", { path: "/workspace/job-state.txt", content: "completed:ok" });
    const r3 = await stub.triggerRoutineNow(routine.id);
    expect(r3).toEqual({ ran: true, skippedUnchanged: false, wokeModel: true, runId: expect.any(String) });
    expect(await listed()).toBe(false);
    kiko.close();
  });

  it("fixes inbound MCP send_channel_message to resolve channelId and fail loudly on unknown channels", async () => {
    const owner = "mcp-channel-fix@test";
    const token = await createWriteMcpToken(owner);

    const badRes = await SELF.fetch("https://kiko.local/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "send_channel_message",
          arguments: { text: "hello", channelId: "nonexistent-channel-xyz" },
        },
      }),
    });
    expect(badRes.status).toBe(200);
    const badBody = (await badRes.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(badBody.result.isError).toBe(true);
    expect(badBody.result.content[0]?.text).toContain("unknown_channel:nonexistent-channel-xyz");

    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner));
    const channelsBefore = await stub.listChannelsForMcp();
    expect(channelsBefore.some((c) => c.id === "nonexistent-channel-xyz")).toBe(false);

    const mainChannelId = channelsBefore[0]!.id;
    await scriptModel(owner, [fauxAssistantMessage(fauxText("Sent."))]);
    const okRes = await SELF.fetch("https://kiko.local/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "send_channel_message",
          arguments: { text: "ping from mcp", channelId: mainChannelId },
        },
      }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(okBody.result.isError).not.toBe(true);
    const parsedOut = JSON.parse(okBody.result.content[0]!.text) as { channelId?: string; status: string };
    expect(parsedOut.channelId).toBe(mainChannelId);
    const channelsAfter = await stub.listChannelsForMcp();
    expect(channelsAfter.length).toBe(channelsBefore.length);
  });

  it("caps inbound MCP request bodies at 1 MiB with 413", async () => {
    const owner = "mcp-body-cap@test";
    const token = await createWriteMcpToken(owner);
    const res = await SELF.fetch("https://kiko.local/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: new Uint8Array(1024 * 1024 + 1).fill(0x20),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ ok: false, error: "payload_too_large", limit: 1024 * 1024 });
  });

  it("verifies HMAC-SHA256 webhook signatures at the edge with 0 DO calls on rejection", async () => {
    const secret = "edge-hmac-secret-999";
    const bodyStr = JSON.stringify({ event: "push", ref: "refs/heads/main" });
    const bodyBytes = new TextEncoder().encode(bodyStr);

    const ghSig = `sha256=${await signHmacSha256(secret, bodyBytes, "hex")}`;
    expect(
      (await verifyWebhookAuth({ secret, rawBody: bodyBytes, headers: { "x-hub-signature-256": ghSig } })).ok,
    ).toBe(true);
    expect(
      (await verifyWebhookAuth({ secret, rawBody: bodyBytes, headers: { "x-hub-signature-256": "sha256=deadbeef" } })).ok,
    ).toBe(false);

    // Composio / Standard Webhooks (webhook-id + webhook-timestamp + webhook-signature v1,<base64>)
    const whId = "msg_123";
    const whTs = String(Math.floor(Date.now() / 1000));
    const swSig = `v1,${await signHmacSha256(secret, `${whId}.${whTs}.${bodyStr}`, "base64")}`;
    expect(
      (
        await verifyWebhookAuth({
          secret,
          rawBody: bodyBytes,
          headers: { "webhook-id": whId, "webhook-timestamp": whTs, "webhook-signature": swSig },
        })
      ).ok,
    ).toBe(true);

    // Standard Webhooks whsec_<base64> key decoding (Composio / Svix / Clerk)
    const rawKeyBytes = new Uint8Array([11, 22, 33, 44, 55, 66, 77, 88, 99, 101, 112, 123, 134, 145, 156, 167]);
    const whsecSecret = `whsec_${btoa(String.fromCharCode(...rawKeyBytes))}`;
    const whsecSig = `v1,${await signHmacSha256(rawKeyBytes, `${whId}.${whTs}.${bodyStr}`, "base64")}`;
    expect(
      (
        await verifyWebhookAuth({
          secret: whsecSecret,
          rawBody: bodyBytes,
          headers: { "webhook-id": whId, "webhook-timestamp": whTs, "webhook-signature": whsecSig },
        })
      ).ok,
    ).toBe(true);
    const badWhsecSig = `v1,${await signHmacSha256(whsecSecret, `${whId}.${whTs}.${bodyStr}`, "base64")}`;
    expect(
      (
        await verifyWebhookAuth({
          secret: whsecSecret,
          rawBody: bodyBytes,
          headers: { "webhook-id": whId, "webhook-timestamp": whTs, "webhook-signature": badWhsecSig },
        })
      ).ok,
    ).toBe(false);

    // Stripe stripe-signature (t=<ts>,v1=<hex>), within the replay tolerance window
    const stripeTs = Math.floor(Date.now() / 1000);
    const stripeSig = `t=${stripeTs},v1=${await signHmacSha256(secret, `${stripeTs}.${bodyStr}`, "hex")}`;
    expect(
      (await verifyWebhookAuth({ secret, rawBody: bodyBytes, headers: { "stripe-signature": stripeSig } })).ok,
    ).toBe(true);
    const staleTs = stripeTs - 301;
    const staleSig = `t=${staleTs},v1=${await signHmacSha256(secret, `${staleTs}.${bodyStr}`, "hex")}`;
    expect(
      (await verifyWebhookAuth({ secret, rawBody: bodyBytes, headers: { "stripe-signature": staleSig } })).ok,
    ).toBe(false);

    // Linear linear-signature (<hex>)
    const linearSig = await signHmacSha256(secret, bodyBytes, "hex");
    expect(
      (await verifyWebhookAuth({ secret, rawBody: bodyBytes, headers: { "linear-signature": linearSig } })).ok,
    ).toBe(true);

    let doGetCalls = 0;
    const spyEnv: Env = {
      ...testEnv,
      WEBHOOK_EDGE_SECRET: secret,
      TOCK_DO: {
        idFromName: () => {
          doGetCalls++;
          throw new Error("DO should not be touched on edge auth failure");
        },
        get: () => {
          doGetCalls++;
          throw new Error("DO should not be touched on edge auth failure");
        },
      } as unknown as Env["TOCK_DO"],
    };

    const badEdgeReq = new Request("https://kiko.local/api/hooks/github?owner=edge@test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": "sha256=0000000000000000000000000000000000000000000000000000000000000000",
      },
      body: bodyStr,
    });
    const badEdgeRes = await worker.fetch(badEdgeReq, spyEnv);
    expect(badEdgeRes.status).toBe(401);
    expect(doGetCalls).toBe(0);

    const goodEdgeReq = new Request("https://kiko.local/api/hooks/github?owner=edge@test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-hub-signature-256": ghSig,
      },
      body: bodyStr,
    });
    const edgeCheck = await verifyEdgeWebhookRequest(goodEdgeReq, bodyBytes, spyEnv, "github", "");
    expect(edgeCheck).toEqual({ ok: true, verifiedAtEdge: true, method: "hmac" });

    const brokenSecretsEnv: Env = {
      ...spyEnv,
      WEBHOOK_SECRETS_JSON: "{not-valid-json",
    };
    const brokenEdgeRes = await worker.fetch(goodEdgeReq.clone(), brokenSecretsEnv);
    expect(brokenEdgeRes.status).toBe(500);
    expect(doGetCalls).toBe(0);

    expect(await extractDeliveryId(new Headers({ "x-github-delivery": "deliv-1" }), bodyBytes)).toBe("deliv-1");
    expect(await extractDeliveryId(new Headers(), bodyBytes)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("returns fast 202 Accepted, deduplicates retries, passes {headers, payload} to djs filters, routes dynamically, and fails loud on filter errors", async () => {
    const owner = "webhooks-e2e@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner));
    const secret = "vault-hmac-secret-42";
    await stub.setSecret("webhook_linear", secret);

    const kiko = await connect(owner, [fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
    const targetChannel = newChatId();
    await kiko.call("session.create", { threadId: targetChannel });
    await kiko.call("workspace.write", {
      path: "/workspace/scripts/route-linear.ts",
      content: `const ev = headers["x-linear-event"] || "";
         if (ev !== "Issue") return { pass: false };
         return { pass: true, summary: "Linear issue: " + payload.title, channelId: ${JSON.stringify(targetChannel)} };`,
    });
    await kiko.call("workspace.write", { path: "/workspace/scripts/broken-filter.ts", content: 'throw new Error("filter_boom_123");' });

    const payloadObj = { title: "Fix edge webhook dedupe" };
    const bodyStr = JSON.stringify(payloadObj);
    const sig = await signHmacSha256(secret, bodyStr, "hex");

    const res1 = await SELF.fetch(
      `https://kiko.local/api/hooks/linear?owner=${encodeURIComponent(owner)}&filter=route-linear`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "linear-signature": sig,
          "x-linear-delivery": "lin-deliv-001",
          "x-linear-event": "Issue",
        },
        body: bodyStr,
      },
    );
    expect(res1.status).toBe(202);
    const body1 = (await res1.json()) as { accepted: boolean; queued?: boolean; deliveryId?: string };
    expect(body1).toEqual({ accepted: true, queued: true, deliveryId: "lin-deliv-001" });

    const resDup = await SELF.fetch(
      `https://kiko.local/api/hooks/linear?owner=${encodeURIComponent(owner)}&filter=route-linear`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "linear-signature": sig,
          "x-linear-delivery": "lin-deliv-001",
          "x-linear-event": "Issue",
        },
        body: bodyStr,
      },
    );
    expect(resDup.status).toBe(202);
    const bodyDup = (await resDup.json()) as { accepted: boolean; duplicate?: boolean; deliveryId?: string };
    expect(bodyDup).toEqual({ accepted: true, duplicate: true, deliveryId: "lin-deliv-001" });

    const deliver = async (payload: object, deliveryId: string, filter: string, event?: string) => {
      const body = JSON.stringify(payload);
      const res = await SELF.fetch(`https://kiko.local/api/hooks/linear?owner=${encodeURIComponent(owner)}&filter=${filter}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "linear-signature": await signHmacSha256(secret, body, "hex"),
          "x-linear-delivery": deliveryId,
          ...(event ? { "x-linear-event": event } : {}),
        },
        body,
      });
      expect(res.status).toBe(202);
    };
    const said = async (text: string) => JSON.stringify(await kiko.messages(targetChannel)).includes(text);

    await deliver({ title: "Only a comment" }, "lin-deliv-002", "route-linear", "Comment");
    await deliver({ title: "Second issue" }, "lin-deliv-003", "route-linear", "Issue");
    await deliver(payloadObj, "lin-deliv-004", "does-not-exist");
    await deliver(payloadObj, "lin-deliv-005", "broken-filter");

    await until(async () => ((await said("[webhook:linear] Linear issue: Fix edge webhook dedupe")) ? true : undefined), "the first routed issue");
    await until(async () => ((await said("[webhook:linear] Linear issue: Second issue")) ? true : undefined), "the second routed issue");
    const errors = await until(async () => {
      const listed = await stub.listWebhookErrors("linear");
      return listed.length >= 2 ? listed : undefined;
    }, "the two filter errors");
    const byDelivery = new Map(errors.map((e) => [e.deliveryId, e.error]));
    expect(byDelivery.get("lin-deliv-004")).toContain("webhook_filter_not_found:does-not-exist");
    expect(byDelivery.get("lin-deliv-005")).toContain("filter_boom_123");
    expect(await said("Only a comment")).toBe(false);
    kiko.close();
  });

  it("expires old webhook delivery deduplication rows after TTL", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("webhook-ttl@test"));
    await runInDurableObject(stub, (_instance, state) => {
      const domain = runtimeFor(state);
      const webhooks = domain.runSync(Webhooks);
      expect(domain.runSync(webhooks.recordDelivery("gh", "d1", 10_000, 60_000))).toBe(true);
      expect(domain.runSync(webhooks.recordDelivery("gh", "d1", 20_000, 60_000))).toBe(false);
      expect(domain.runSync(webhooks.recordDelivery("gh", "d1", 80_000, 60_000))).toBe(true);
    });
  });
});
