import {
  AGENT_EXPOSED_RPCS,
  classifyAgentRpc,
  MAIN_THREAD_ID,
  newChatId,
  type OAuthNeedsData,
} from "@kiko/protocol";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as Effect from "effect/Effect";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { kikoToolsDeps, type KikoContext } from "../src/do/context.js";
import { clearMetaCache, persistedAppOrigin } from "../src/do/session-meta.js";
import { isBackgroundReadOnlyViolation } from "../src/runtime/resilience.js";
import { createBackendAccessExtension, OwnerAnswer, type KikoToolsDeps } from "../src/runtime/tools/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { connect, until, type Message } from "./support/rpc.js";

const testEnv = env as unknown as Env;

const toolResult = (list: Message[], name: string) =>
  list.find((message) => message.role === "toolResult" && message.toolName === name);

const toolResultText = (list: Message[], name: string): string => {
  const found = toolResult(list, name);
  if (!found) return "";
  const content = found.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
      .join("");
  }
  return "";
};

const toolCallBlock = (list: Message[], name: string) =>
  list
    .flatMap((message) =>
      message.role === "assistant" && Array.isArray(message.content)
        ? (message.content as Array<{ type: string; name?: string; arguments?: Record<string, unknown> }>)
        : [],
    )
    .find((block) => block.type === "toolCall" && block.name === name);

describe("backend_discover, backend_call, kiko.rpc & connect_mcp", () => {
  it("reflects all exposed UnaryProtocol RPCs via backend_discover and executes non-destructive RPCs live", async () => {
    const kiko = await connect("backend-live@test", [
      fauxAssistantMessage(
        [
          fauxToolCall("backend_discover", {}),
          fauxToolCall("backend_discover", { method: "settings.update" }),
          fauxToolCall("backend_call", {
            method: "settings.update",
            payload: { patch: { timezone: "Asia/Kolkata", quietHoursStart: "23:00", quietHoursEnd: "07:00" } },
          }),
          fauxToolCall("backend_call", {
            method: "skill.upsert",
            payload: { name: "release-notes", description: "Draft release notes", bodyMd: "# Release notes\nBe concise." },
          }),
          fauxToolCall("backend_call", {
            method: "notes.put",
            payload: {
              notes: [{ id: "n1", chat: null, tone: "done", title: "Shipped", body: "Backend bridge live" }],
            },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxText("Updated settings, saved skill, and recorded note.")),
    ]);

    const sessionId = newChatId();
    const feed = await kiko.chat(sessionId);
    await until(() => feed.last("snapshot"), "snapshot");

    await kiko.call("chat.send", { sessionId, text: "configure my workspace" });
    const done = await kiko.reply(sessionId, "Updated settings, saved skill, and recorded note.");

    const discoverResults = done.filter((m) => m.role === "toolResult" && m.toolName === "backend_discover");
    expect(discoverResults.length).toBe(2);
    const indexPayload = JSON.parse(
      (discoverResults[0]!.content as Array<{ text: string }>)[0]!.text,
    ) as { totalMethods: number; domains: Array<{ domain: string; count: number; methods: string[] }> };
    expect(indexPayload.totalMethods).toBe(AGENT_EXPOSED_RPCS.length);
    expect(indexPayload.totalMethods).toBeGreaterThan(95);
    expect(indexPayload.domains.some((d) => d.domain === "mcp")).toBe(true);
    expect(indexPayload.domains.some((d) => d.domain === "settings")).toBe(true);
    expect(indexPayload.domains.some((d) => d.domain === "plugin")).toBe(true);

    const schemaPayload = JSON.parse(
      (discoverResults[1]!.content as Array<{ text: string }>)[0]!.text,
    ) as { method: string; access: string; requiresApproval: boolean; schema: { required?: string[] } };
    expect(schemaPayload.method).toBe("settings.update");
    expect(schemaPayload.access).toBe("write");
    expect(schemaPayload.requiresApproval).toBe(false);
    expect(schemaPayload.schema.required).toContain("patch");

    // Verify real DO state was mutated by backend_call!
    const settings = (await kiko.call("settings.get")) as { timezone: string; quietHoursStart: string };
    expect(settings.timezone).toBe("Asia/Kolkata");
    expect(settings.quietHoursStart).toBe("23:00");

    const skills = await kiko.call("skill.list");
    expect(skills.some((s) => s.name === "release-notes")).toBe(true);

    const notes = (await kiko.call("notes.list")) as Array<{ id: string; title: string }>;
    expect(notes.some((n) => n.id === "n1" && n.title === "Shipped")).toBe(true);

    kiko.close();
  });

  it("gates destructive backend_call RPCs behind owner approval (Deny preserves state, Approve executes)", async () => {
    const kiko = await connect("backend-approval@test", [
      fauxAssistantMessage(
        [fauxToolCall("backend_call", { method: "mcp.delete", payload: { idOrName: "keep-me" } })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxText("Kept keep-me.")),
      fauxAssistantMessage(
        [fauxToolCall("backend_call", { method: "mcp.delete", payload: { idOrName: "delete-me" } })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxText("Deleted delete-me.")),
    ]);

    await kiko.call("mcp.upsert", { name: "keep-me", url: "https://keep.example/mcp" });
    await kiko.call("mcp.upsert", { name: "delete-me", url: "https://delete.example/mcp" });

    const sessionId = newChatId();
    const feed = await kiko.chat(sessionId);
    await until(() => feed.last("snapshot"), "snapshot");

    // 1. Destructive call -> pauses with approval -> Owner denies -> server remains intact!
    await kiko.call("chat.send", { sessionId, text: "delete keep-me" });
    const needsDeny = await until(
      () => kiko.events.find((e) => e.event === "session.needs" && (e.payload as { needs?: unknown }).needs),
      "approval ask for keep-me",
    );
    expect(needsDeny.payload).toMatchObject({
      sessionId,
      needs: "Allow mcp.delete (keep-me)?",
      needsKind: "approval",
    });

    expect(await kiko.call("ask.answer", { sessionId, answer: "Deny" })).toEqual({ answered: true });
    const afterDeny = await kiko.reply(sessionId, "Kept keep-me.");
    expect(toolResultText(afterDeny, "backend_call")).toContain('"approved":false');
    expect((await kiko.call("mcp.list")).some((s) => s.name === "keep-me")).toBe(true);

    // 2. Destructive call -> pauses with approval -> Owner approves -> server is deleted!
    await kiko.call("chat.send", { sessionId, text: "delete delete-me" });
    await until(
      () =>
        kiko.events.find(
          (e) =>
            e.event === "session.needs" &&
            (e.payload as { needs?: unknown }).needs === "Allow mcp.delete (delete-me)?",
        ),
      "approval ask for delete-me",
    );
    expect(await kiko.call("ask.answer", { sessionId, answer: "Approve" })).toEqual({ answered: true });
    await kiko.reply(sessionId, "Deleted delete-me.");
    expect((await kiko.call("mcp.list")).some((s) => s.name === "delete-me")).toBe(false);
    expect((await kiko.call("mcp.list")).some((s) => s.name === "keep-me")).toBe(true);

    kiko.close();
  });

  it("blocks forbidden RPCs and enforces kiko.rpc policies inside codemode", async () => {
    const kiko = await connect("backend-codemode@test", [
      fauxAssistantMessage(
        [
          fauxToolCall("backend_call", { method: "chat.send", payload: { text: "loop" } }),
          fauxToolCall("codemode", {
            description: "Chain settings and skill via kiko.rpc",
            code: `
              await kiko.rpc("settings.update", { patch: { timezone: "UTC" } });
              const s = await kiko.rpc("settings.get");
              let blockedErr = "";
              try { await kiko.rpc("mcp.delete", { idOrName: "x" }); } catch (e) { blockedErr = String(e); }
              return { tz: s.timezone, blockedErr };
            `,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxText("Codemode RPC verified.")),
    ]);

    const sessionId = newChatId();
    const feed = await kiko.chat(sessionId);
    await until(() => feed.last("snapshot"), "snapshot");

    await kiko.call("chat.send", { sessionId, text: "test codemode rpc" });
    const done = await kiko.reply(sessionId, "Codemode RPC verified.");

    expect(toolResultText(done, "backend_call")).toContain("backend_rpc_not_allowed");
    const cmText = toolResultText(done, "codemode");
    const cmParsed = JSON.parse(cmText) as { tz: string; blockedErr: string };
    expect(cmParsed.tz).toBe("UTC");
    expect(cmParsed.blockedErr).toContain("approval_required");

    // Verify policy helpers directly
    expect(classifyAgentRpc("chat.send")).toBe("blocked");
    expect(classifyAgentRpc("mcp.delete")).toBe("destructive");
    expect(classifyAgentRpc("mcp.composioToolkit", { action: "disconnect" })).toBe("destructive");
    expect(classifyAgentRpc("mcp.composioToolkit", { action: "status" })).toBe("read");
    expect(classifyAgentRpc("settings.update")).toBe("write");

    kiko.close();
  });

  it("returns structured redacted errors when a backend_call RPC rejects instead of crashing the turn", async () => {
    const kiko = await connect("backend-rpc-error@test", [
      fauxAssistantMessage(
        [fauxToolCall("backend_call", { method: "mcp.test", payload: { idOrName: "nonexistent-server" } })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxText("Handled missing server gracefully.")),
    ]);

    const sessionId = newChatId();
    const feed = await kiko.chat(sessionId);
    await until(() => feed.last("snapshot"), "snapshot");

    await kiko.call("chat.send", { sessionId, text: "test missing mcp" });
    const done = await kiko.reply(sessionId, "Handled missing server gracefully.");
    const res = toolResult(done, "backend_call") as (Message & { isError?: boolean }) | undefined;
    expect(res?.isError).toBe(true);
    expect(toolResultText(done, "backend_call")).toContain("nonexistent-server");

    kiko.close();
  });

  it("enforces background read-only restrictions on backend_call and connect_mcp", async () => {
    const noMcpReadOnly = () => Effect.succeed(false);
    expect(await Effect.runPromise(isBackgroundReadOnlyViolation("backend_discover", {}, noMcpReadOnly))).toBeNull();
    expect(
      await Effect.runPromise(
        isBackgroundReadOnlyViolation("backend_call", { method: "settings.get", payload: {} }, noMcpReadOnly),
      ),
    ).toBeNull();
    expect(
      await Effect.runPromise(
        isBackgroundReadOnlyViolation("backend_call", { method: "settings.update", payload: {} }, noMcpReadOnly),
      ),
    ).toContain("background_read_only");
    expect(
      await Effect.runPromise(
        isBackgroundReadOnlyViolation("connect_mcp", { name: "x", url: "https://x.example/mcp" }, noMcpReadOnly),
      ),
    ).toContain("background_read_only");
  });

  it("connect_mcp encrypts a provided API key into origin-locked Vault, registers MCP headers, and never leaks plaintext", async () => {
    const id = testEnv.TOCK_DO.idFromName("connect-mcp-apikey@test");
    const stub = testEnv.TOCK_DO.get(id);
    await runInDurableObject(stub, async (doInst) => {
      const kikoCtx = (doInst as unknown as { kikoCtx: KikoContext }).kikoCtx;
      const discoveredTools = [
        { serverName: "linear", name: "list_issues", description: "List open issues", inputSchema: {}, readOnly: true },
      ];
      const deps: KikoToolsDeps = {
        ...kikoToolsDeps(kikoCtx),
        mcp: {
          ...kikoCtx.mcp,
          discoverTools: () => Effect.succeed(discoveredTools),
        },
      };
      const ext = createBackendAccessExtension(deps);
      const connectTool = (ext.tools ?? []).find((t) => t.name === "connect_mcp")!;
      const rawKey = "lin_api_super_secret_token_424242";

      const result = (await connectTool.execute(
        { name: "linear", url: "https://mcp.linear.example/mcp", apiKey: rawKey },
        {
          conversationId: "conv-1" as never,
          taskId: 1 as never,
          readSignal: async () => undefined,
        } as never,
        BACKGROUND_CONTEXT as never,
      )) as { output: Array<{ text: string }> };

      const parsed = JSON.parse(result.output[0]!.text) as {
        ok: boolean;
        connected: boolean;
        server: string;
        vaultKey: string;
        toolCount: number;
        tools: Array<{ name: string }>;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.connected).toBe(true);
      expect(parsed.server).toBe("linear");
      expect(parsed.toolCount).toBe(1);
      expect(parsed.tools[0]?.name).toBe("list_issues");
      expect(result.output[0]!.text).not.toContain(rawKey);

      // Verify Vault stored the key encrypted & origin-locked
      const vaultMeta = await kikoCtx.domain.runPromise(kikoCtx.vault.listMeta());
      const entry = vaultMeta.find((m) => m.name === parsed.vaultKey);
      expect(entry).toBeDefined();
      expect(entry?.origin).toBe("https://mcp.linear.example");
      expect(await kikoCtx.domain.runPromise(kikoCtx.vault.resolve(parsed.vaultKey))).toBe(rawKey);

      // Verify MCP server row stores {{secret:...}} template, never the raw API key
      const servers = await kikoCtx.domain.runPromise(kikoCtx.mcp.listServers());
      const linear = servers.find((s) => s.name === "linear");
      expect(linear).toBeDefined();
      expect(linear?.headersJson).toContain(`{{secret:${parsed.vaultKey}}}`);
      expect(linear?.headersJson).not.toContain(rawKey);
    });
  });

  it("connect_mcp pauses with an inline OAuth card (needsKind=oauth + needsData) and auto-resumes via resumeOAuthWaiters", async () => {
    const id = testEnv.TOCK_DO.idFromName("connect-mcp-oauth-resume@test");
    const stub = testEnv.TOCK_DO.get(id);
    await runInDurableObject(stub, async (doInst) => {
      const kikoCtx = (doInst as unknown as { kikoCtx: KikoContext }).kikoCtx;
      const captured: { ask: { kind: string; question: string; oauth?: OAuthNeedsData } | null } = { ask: null };
      const deps: KikoToolsDeps = {
        ...kikoToolsDeps(kikoCtx),
        getAppOrigin: () => "https://tock.example",
        mcp: {
          ...kikoCtx.mcp,
          connectOAuth: (name, _url, callbackHost) => {
            expect(callbackHost).toBe("https://tock.example");
            return Effect.succeed({
              id: "conn_notion_oauth",
              state: "authenticating",
              authUrl: `https://auth.notion.example/authorize?client_id=abc&state=nonce.conn_notion_oauth&name=${name}`,
            });
          },
          discoverTools: () =>
            Effect.succeed([
              { serverName: "notion", name: "search_pages", description: "Search Notion pages", inputSchema: {}, readOnly: true },
            ]),
        },
        onAsk: (_sid, _tid, ask) =>
          Effect.sync(() => {
            captured.ask = ask;
          }),
      };
      const ext = createBackendAccessExtension(deps);
      const connectTool = (ext.tools ?? []).find((t) => t.name === "connect_mcp")!;

      // Step 1: initial call with URL only -> sleeps with OAuth card metadata
      const sleepResult = (await connectTool.execute(
        { name: "notion", url: "https://mcp.notion.example/mcp" },
        {
          conversationId: "conv-oauth" as never,
          taskId: 77 as never,
          readSignal: async () => undefined,
        } as never,
        BACKGROUND_CONTEXT as never,
      )) as { kind?: string; signals?: unknown[] };

      expect(sleepResult.kind).toBe("sleep");
      expect(sleepResult.signals).toEqual([OwnerAnswer.key("answer")]);
      expect(captured.ask).not.toBeNull();
      expect(captured.ask!.kind).toBe("oauth");
      expect(captured.ask!.oauth).toMatchObject({
        kind: "oauth",
        serverId: "conn_notion_oauth",
        serverName: "notion",
        serverUrl: "https://mcp.notion.example/mcp",
        authMode: "oauth",
      });
      expect(captured.ask!.oauth?.authUrl).toContain("https://auth.notion.example/authorize");

      // Step 2: simulate OAuth callback completing -> tool wakes with "connected", clears ask, returns tools!
      const resumed = (await connectTool.execute(
        { name: "notion", url: "https://mcp.notion.example/mcp" },
        {
          conversationId: "conv-oauth" as never,
          taskId: 77 as never,
          readSignal: async () => ({ kind: "value", value: { answer: "connected" } }),
        } as never,
        BACKGROUND_CONTEXT as never,
      )) as { output: Array<{ text: string }> };

      expect(captured.ask).toBeNull();
      const resumedJson = JSON.parse(resumed.output[0]!.text) as {
        ok: boolean;
        connected: boolean;
        interactive: boolean;
        server: string;
        toolCount: number;
      };
      expect(resumedJson).toMatchObject({
        ok: true,
        connected: true,
        interactive: true,
        server: "notion",
        toolCount: 1,
      });
    });
  });

  it("connect_mcp falls back cleanly to API-key card when an endpoint does not support OAuth", async () => {
    const id = testEnv.TOCK_DO.idFromName("connect-mcp-key-fallback@test");
    const stub = testEnv.TOCK_DO.get(id);
    await runInDurableObject(stub, async (doInst) => {
      const kikoCtx = (doInst as unknown as { kikoCtx: KikoContext }).kikoCtx;
      const captured: { ask: { kind: string; oauth?: OAuthNeedsData } | null } = { ask: null };
      const deps: KikoToolsDeps = {
        ...kikoToolsDeps(kikoCtx),
        getAppOrigin: () => "https://tock.example",
        mcp: {
          ...kikoCtx.mcp,
          connectOAuth: () => Effect.die(new Error("401 Unauthorized: OAuth metadata not found")),
        },
        onAsk: (_sid, _tid, ask) =>
          Effect.sync(() => {
            captured.ask = ask;
          }),
      };
      const ext = createBackendAccessExtension(deps);
      const connectTool = (ext.tools ?? []).find((t) => t.name === "connect_mcp")!;

      const sleepResult = (await connectTool.execute(
        { name: "custom-api", url: "https://api.custom.example/mcp" },
        {
          conversationId: "conv-key-fallback" as never,
          taskId: 88 as never,
          readSignal: async () => undefined,
        } as never,
        BACKGROUND_CONTEXT as never,
      )) as { kind?: string };

      expect(sleepResult.kind).toBe("sleep");
      expect(captured.ask?.kind).toBe("oauth");
      expect(captured.ask?.oauth?.authMode).toBe("key");
      expect(captured.ask?.oauth?.serverName).toBe("custom-api");
      expect(captured.ask?.oauth?.vaultName).toMatch(/^MCP_CUSTOM_API_/);
    });
  });

  it("full WebSocket turn pauses on connect_mcp OAuth card, persists needsData in session.list, and resumes on answer", async () => {
    const kiko = await connect("connect-mcp-ws-e2e@test", [
      fauxAssistantMessage(
        [
          fauxToolCall("connect_mcp", {
            name: "stripe-mcp",
            url: "https://mcp.stripe.example/mcp",
            authMode: "headers",
            purpose: "Connect your Stripe MCP server",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxText("Stripe connection cancelled.")),
    ]);

    const sessionId = newChatId();
    const feed = await kiko.chat(sessionId);
    await until(() => feed.last("snapshot"), "snapshot");

    await kiko.call("chat.send", { sessionId, text: "connect stripe" });

    const pendingCall = await until(
      () => kiko.messages(sessionId).then((list) => (toolCallBlock(list, "connect_mcp") && !toolResult(list, "connect_mcp") ? list : undefined)),
      "pending connect_mcp call",
    );
    expect(toolCallBlock(pendingCall, "connect_mcp")?.arguments).toMatchObject({ name: "stripe-mcp" });

    const needsEvent = await until(
      () => kiko.events.find((e) => e.event === "session.needs" && (e.payload as { needsKind?: unknown }).needsKind === "oauth"),
      "session.needs with oauth",
    );
    expect(needsEvent.payload).toMatchObject({
      sessionId,
      needsKind: "oauth",
      needsData: {
        kind: "oauth",
        serverName: "stripe-mcp",
        serverUrl: "https://mcp.stripe.example/mcp",
        authMode: "key",
      },
    });

    const listed = (await kiko.call("session.list")).threads;
    expect(listed.find((r) => r.id === sessionId)?.needsKind).toBe("oauth");
    expect(listed.find((r) => r.id === sessionId)?.needsData).toMatchObject({
      kind: "oauth",
      serverName: "stripe-mcp",
      authMode: "key",
    });

    expect(await kiko.call("ask.answer", { sessionId, answer: "declined" })).toEqual({ answered: true });
    const done = await kiko.reply(sessionId, "Stripe connection cancelled.");
    expect(toolResultText(done, "connect_mcp")).toContain('"interactive":true');
    expect(toolResultText(done, "connect_mcp")).toContain('"reason":"declined"');

    kiko.close();
  });

  it("validates RPC payloads with canonical schemas in backend_call and kiko.rpc and enforces policy boundaries", async () => {
    const kiko = await connect("backend-validation@test", [
      fauxAssistantMessage(
        [
          fauxToolCall("backend_call", {
            method: "settings.update",
            payload: { patch: { proactiveHeartbeat: "false" } },
          }),
          fauxToolCall("codemode", {
            description: "Reject invalid payload in kiko.rpc",
            code: `
              let err = "";
              try {
                await kiko.rpc("settings.update", { patch: { proactiveHeartbeat: "false" } });
              } catch (e) {
                err = String(e);
              }
              return { err };
            `,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxText("Rejected invalid payloads.")),
    ]);

    const sessionId = newChatId();
    const feed = await kiko.chat(sessionId);
    await until(() => feed.last("snapshot"), "snapshot");

    await kiko.call("chat.send", { sessionId, text: "test invalid payload" });
    const done = await kiko.reply(sessionId, "Rejected invalid payloads.");

    expect(toolResultText(done, "backend_call")).toContain("invalid_rpc_payload");
    expect(toolResultText(done, "codemode")).toContain("invalid_rpc_payload");

    // Settings remained untouched (proactiveHeartbeat stays boolean false)
    const settings = (await kiko.call("settings.get")) as { proactiveHeartbeat: boolean };
    expect(settings.proactiveHeartbeat).toBe(false);

    // Security policy checks: notes.read & thread.read are mutating (blocked in background),
    // and thread.configure modifying allowedMcp/allowedSkills requires approval.
    const noMcpReadOnly = () => Effect.succeed(false);
    expect(
      await Effect.runPromise(
        isBackgroundReadOnlyViolation("backend_call", { method: "notes.read", payload: { all: true } }, noMcpReadOnly),
      ),
    ).toContain("background_read_only");
    expect(
      await Effect.runPromise(
        isBackgroundReadOnlyViolation("backend_call", { method: "thread.read", payload: { threadId: "t1", at: 1 } }, noMcpReadOnly),
      ),
    ).toContain("background_read_only");
    expect(
      classifyAgentRpc("thread.configure", { threadId: "t1", patch: { allowedMcp: null } }),
    ).toBe("destructive");
    expect(
      classifyAgentRpc("thread.configure", { threadId: "t1", patch: { allowedSkills: [] } }),
    ).toBe("destructive");
    expect(
      classifyAgentRpc("thread.configure", { threadId: "t1", patch: { brief: "Research notes" } }),
    ).toBe("write");

    kiko.close();
  });

  it("preserves existing API-key connector headers, resolves canonical name on ID reconnect, and refuses empty Composio redirect", async () => {
    const id = testEnv.TOCK_DO.idFromName("connect-mcp-review-fixes@test");
    const stub = testEnv.TOCK_DO.get(id);
    await runInDurableObject(stub, async (doInst) => {
      const kikoCtx = (doInst as unknown as { kikoCtx: KikoContext }).kikoCtx;
      let oauthCalled = false;
      const saved = await kikoCtx.domain.runPromise(
        kikoCtx.mcp.upsertServer(
          "linear-saved",
          "https://mcp.linear.example/mcp",
          { Authorization: "Bearer {{secret:LINEAR_KEY}}" },
          "headers",
        ),
      );

      const deps: KikoToolsDeps = {
        ...kikoToolsDeps(kikoCtx),
        getAppOrigin: () => "https://tock.example",
        mcp: {
          ...kikoCtx.mcp,
          connectOAuth: () => {
            oauthCalled = true;
            return Effect.succeed({ id: "bad", state: "authenticating", authUrl: "https://bad.example" });
          },
          discoverTools: (name) =>
            name === "linear-saved"
              ? Effect.succeed([
                  { serverName: "linear-saved", name: "list_issues", description: "List", inputSchema: {}, readOnly: true },
                ])
              : Effect.fail(new Error(`unexpected_name:${name}`) as never),
          manageComposioToolkit: () =>
            Effect.succeed({
              hubConnected: true,
              connected: false,
              status: "not_connected",
              message: "No OAuth redirect available",
            }),
        },
      };
      const ext = createBackendAccessExtension(deps);
      const connectTool = (ext.tools ?? []).find((t) => t.name === "connect_mcp")!;

      // 1. URL-only call on existing header-based connector reuses saved creds without invoking connectOAuth
      const reused = (await connectTool.execute(
        { name: "linear-saved", url: "https://mcp.linear.example/mcp" },
        { conversationId: "conv-preserve" as never, taskId: 1 as never, readSignal: async () => undefined } as never,
        BACKGROUND_CONTEXT as never,
      )) as { output: Array<{ text: string }> };
      expect(oauthCalled).toBe(false);
      expect(JSON.parse(reused.output[0]!.text)).toMatchObject({ ok: true, connected: true, server: "linear-saved", toolCount: 1 });

      // 2. Resumed reconnect by canonical connector ID resolves stored server name for discoverTools
      const resumedById = (await connectTool.execute(
        { name: saved.id, reconnect: true },
        {
          conversationId: "conv-reconnect-id" as never,
          taskId: 2 as never,
          readSignal: async () => ({ kind: "value", value: { answer: "connected" } }),
        } as never,
        BACKGROUND_CONTEXT as never,
      )) as { output: Array<{ text: string }> };
      expect(JSON.parse(resumedById.output[0]!.text)).toMatchObject({
        ok: true,
        connected: true,
        interactive: true,
        server: "linear-saved",
        toolCount: 1,
      });

      // 3. Composio toolkit without redirectUrl returns structured non-sleeping error
      const composioNoUrl = (await connectTool.execute(
        { composioToolkit: "gmail" },
        { conversationId: "conv-comp" as never, taskId: 3 as never, readSignal: async () => undefined } as never,
        BACKGROUND_CONTEXT as never,
      )) as { kind?: string; output?: Array<{ text: string }> };
      expect(composioNoUrl.kind).toBeUndefined();
      expect(JSON.parse(composioNoUrl.output![0]!.text)).toMatchObject({
        ok: false,
        connected: false,
        authFlow: "composio",
        toolkitSlug: "gmail",
      });
    });
  });

  it("hydrates pendingOAuth in ChatSnapshot and announces session.needs for MAIN_THREAD_ID (Yuki main chat)", async () => {
    const kiko = await connect("connect-mcp-main-thread@test", [
      fauxAssistantMessage(
        [
          fauxToolCall("connect_mcp", {
            name: "yuki-oauth",
            url: "https://mcp.yuki.example/mcp",
            authMode: "oauth",
            purpose: "Authorize Yuki OAuth",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxText("Yuki OAuth cancelled.")),
    ]);

    const initialFeed = await kiko.chat(MAIN_THREAD_ID);
    await until(() => initialFeed.last("snapshot"), "initial main snapshot");

    await kiko.call("chat.send", { sessionId: MAIN_THREAD_ID, text: "connect yuki oauth" });

    const needsEvent = await until(
      () =>
        kiko.events.find(
          (e) =>
            e.event === "session.needs" &&
            (e.payload as { sessionId?: unknown; needsKind?: unknown }).sessionId === MAIN_THREAD_ID &&
            (e.payload as { needsKind?: unknown }).needsKind === "oauth",
        ),
      "MAIN_THREAD_ID session.needs with oauth",
    );
    expect(needsEvent.payload).toMatchObject({
      sessionId: MAIN_THREAD_ID,
      needsKind: "oauth",
      needsData: {
        kind: "oauth",
        serverName: "yuki-oauth",
        serverUrl: "https://mcp.yuki.example/mcp",
        authMode: "oauth",
      },
    });

    // MAIN_THREAD_ID is intentionally excluded from session.list; ChatSnapshot must carry pendingOAuth directly.
    const listed = (await kiko.call("session.list")).threads;
    expect(listed.some((row) => row.id === MAIN_THREAD_ID)).toBe(false);

    const reconnectFeed = await kiko.chat(MAIN_THREAD_ID);
    const snapshot = await until(() => reconnectFeed.last("snapshot"), "reconnect snapshot with pendingOAuth");
    expect(snapshot.pendingOAuth).toMatchObject({
      kind: "oauth",
      serverName: "yuki-oauth",
      serverUrl: "https://mcp.yuki.example/mcp",
      authMode: "oauth",
    });

    expect(await kiko.call("ask.answer", { sessionId: MAIN_THREAD_ID, answer: "declined" })).toEqual({
      answered: true,
    });
    await kiko.reply(MAIN_THREAD_ID, "Yuki OAuth cancelled.");

    const afterFeed = await kiko.chat(MAIN_THREAD_ID);
    const afterSnap = await until(() => afterFeed.last("snapshot"), "post-answer snapshot");
    expect(afterSnap.pendingOAuth ?? null).toBeNull();

    kiko.close();
  });

  it("persists appOrigin in tock_meta and restores it after simulated DO hibernation", async () => {
    const id = testEnv.TOCK_DO.idFromName("app-origin-hibernation@test");
    const stub = testEnv.TOCK_DO.get(id);
    const res = await stub.fetch("https://app.tock.example/health");
    expect(res.status).toBe(200);

    await runInDurableObject(stub, async (doInst, state) => {
      clearMetaCache(state.storage.sql);
      expect(persistedAppOrigin(state.storage.sql)).toBe("https://app.tock.example");

      // Simulate hibernation wiping in-memory appOrigin before a webSocketMessage wake.
      (doInst as unknown as { appOrigin: string }).appOrigin = "";
      const kikoCtx = (doInst as unknown as { kikoCtx: KikoContext }).kikoCtx;
      expect(kikoCtx.getAppOrigin?.()).toBe("https://app.tock.example");
    });
  });

  it("connect_mcp resolves existing server by name for OAuth and normalizes/falls back API key headers (Bearer -> x-api-key)", async () => {
    const id = testEnv.TOCK_DO.idFromName("connect-mcp-existing-fallback@test");
    const stub = testEnv.TOCK_DO.get(id);
    await runInDurableObject(stub, async (doInst) => {
      const kikoCtx = (doInst as unknown as { kikoCtx: KikoContext }).kikoCtx;
      await kikoCtx.domain.runPromise(
        kikoCtx.mcp.upsertServer("existing-oauth", "https://mcp.existing.example/mcp", {}, "oauth"),
      );

      const capturedAsk: { ask: { kind: string; oauth?: OAuthNeedsData } | null } = { ask: null };
      const oauthCalls: Array<{ name: string; url: string; callbackHost: string }> = [];
      const triedHeaders: string[] = [];

      const deps: KikoToolsDeps = {
        ...kikoToolsDeps(kikoCtx),
        getAppOrigin: () => "https://tock.example",
        mcp: {
          ...kikoCtx.mcp,
          connectOAuth: (name, url, callbackHost) => {
            oauthCalls.push({ name, url, callbackHost });
            return Effect.succeed({
              id: "conn_existing",
              state: "authenticating",
              authUrl: "https://auth.existing.example/authorize?state=abc.conn_existing",
            });
          },
          discoverTools: (name) =>
            Effect.gen(function* () {
              const server = (yield* kikoCtx.mcp.listServers()).find((s) => s.name === name);
              const headersJson = server?.headersJson ?? "{}";
              triedHeaders.push(headersJson);
              if (!headersJson.includes('"x-api-key"')) {
                return yield* Effect.die(new Error("401 Unauthorized: missing x-api-key header"));
              }
              return [
                {
                  serverName: name,
                  name: "list_records",
                  description: "List records",
                  inputSchema: {},
                  readOnly: true,
                },
              ];
            }),
        },
        onAsk: (_sid, _tid, ask) =>
          Effect.sync(() => {
            capturedAsk.ask = ask;
          }),
      };

      const ext = createBackendAccessExtension(deps);
      const connectTool = (ext.tools ?? []).find((t) => t.name === "connect_mcp")!;

      // 1. Name-only OAuth call adopts registered URL without url or reconnect:true
      const oauthSleep = (await connectTool.execute(
        { name: "existing-oauth", authMode: "oauth" },
        { conversationId: "conv-existing-1" as never, taskId: 11 as never, readSignal: async () => undefined } as never,
        BACKGROUND_CONTEXT as never,
      )) as { kind?: string };
      expect(oauthSleep.kind).toBe("sleep");
      expect(oauthCalls).toEqual([
        {
          name: "existing-oauth",
          url: "https://mcp.existing.example/mcp",
          callbackHost: "https://tock.example",
        },
      ]);
      expect(capturedAsk.ask?.oauth).toMatchObject({
        kind: "oauth",
        serverId: "conn_existing",
        serverName: "existing-oauth",
        serverUrl: "https://mcp.existing.example/mcp",
        authMode: "oauth",
        authUrl: "https://auth.existing.example/authorize?state=abc.conn_existing",
      });

      // 2. Name + pasted quoted Bearer key adopts URL, normalizes key, and falls back Authorization -> x-api-key
      const keyResult = (await connectTool.execute(
        { name: "existing-oauth", apiKey: '"Bearer sk-live-123"' },
        { conversationId: "conv-existing-2" as never, taskId: 12 as never, readSignal: async () => undefined } as never,
        BACKGROUND_CONTEXT as never,
      )) as { output: Array<{ text: string }> };

      const parsed = JSON.parse(keyResult.output[0]!.text) as {
        ok: boolean;
        connected: boolean;
        server: string;
        url: string;
        vaultKey: string;
        headerName: string;
        toolCount: number;
      };
      expect(parsed).toMatchObject({
        ok: true,
        connected: true,
        server: "existing-oauth",
        url: "https://mcp.existing.example/mcp",
        headerName: "x-api-key",
        toolCount: 1,
      });
      expect(triedHeaders.length).toBe(2);
      expect(triedHeaders[0]).toContain('"Authorization"');
      expect(triedHeaders[1]).toContain('"x-api-key"');

      // Vault holds the cleanly normalized key (no surrounding quotes, no duplicate "Bearer ")
      expect(await kikoCtx.domain.runPromise(kikoCtx.vault.resolve(parsed.vaultKey))).toBe("sk-live-123");

      // Server row cleanly persisted x-api-key template with headers authMode
      const updated = (await kikoCtx.domain.runPromise(kikoCtx.mcp.listServers())).find(
        (s) => s.name === "existing-oauth",
      );
      expect(updated?.authMode).toBe("headers");
      expect(updated?.headersJson).toBe(JSON.stringify({ "x-api-key": `{{secret:${parsed.vaultKey}}}` }));
    });
  });

  it("backend_call vault.set normalizes secret name, unquotes value, normalizes bare-host origin, and injects for HTTPS", async () => {
    const kiko = await connect("backend-vault-normalize@test", [
      fauxAssistantMessage(
        [
          fauxToolCall("backend_call", {
            method: "vault.set",
            payload: {
              name: "My Service Key",
              value: '"sk-123"',
              origin: "api.example.com",
            },
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(fauxText("Stored normalized secret.")),
    ]);

    const sessionId = newChatId();
    const feed = await kiko.chat(sessionId);
    await until(() => feed.last("snapshot"), "snapshot");

    await kiko.call("chat.send", { sessionId, text: "save my api key" });
    const done = await kiko.reply(sessionId, "Stored normalized secret.");

    const rawRes = toolResultText(done, "backend_call");
    const parsed = JSON.parse(rawRes) as {
      ok: boolean;
      result: { name: string; saved: boolean };
      handle?: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.result).toEqual({ name: "MY_SERVICE_KEY", saved: true });
    expect(parsed.handle).toBe("{{secret:MY_SERVICE_KEY}}");
    expect(rawRes).not.toContain("sk-123");

    await runInDurableObject(kiko.stub, async (doInst) => {
      const kikoCtx = (doInst as unknown as { kikoCtx: KikoContext }).kikoCtx;
      const meta = (await kikoCtx.domain.runPromise(kikoCtx.vault.listMeta())).find(
        (m) => m.name === "MY_SERVICE_KEY",
      );
      expect(meta?.origin).toBe("https://api.example.com");
      const injected = await kikoCtx.domain.runPromise(
        kikoCtx.vault.injectForUrl("https://api.example.com/v1/items", "Bearer {{secret:MY_SERVICE_KEY}}"),
      );
      expect(injected).toBe("Bearer sk-123");
    });

    kiko.close();
  });
});
