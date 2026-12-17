import { ROOT_SESSION } from "agents/harness/pi";
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { slateActorDoName, type TockActorDO } from "../src/do/TockActorDO.js";
import worker from "../src/index.js";
import { bytesToBase64Url, sha256Base64Url } from "../src/lib/crypto.js";
import { signOAuthEnvelope } from "../src/mcp/McpOAuth.js";
import { signHmacSha256 } from "../src/security/webhook-auth.js";
import type { SlateApp } from "@kiko/protocol/slate";
import * as Routines from "../src/automation/Routines.js";
import {
  SLATE_PLATFORM_MCP_TOOLS,
  SlateStore,
  buildSlateHtml,
  materializePublicSlateApp,
  type SlatePublishResult,
} from "../src/slate/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const baseEnv = env as unknown as Env;

const validBriefHtml = `<!doctype html>
<html lang="en"><head><title>Weekly Brief</title></head><body>
<div class="brief">
  <header><h1>Weekly Brief</h1><p class="dek">Shipping on Friday.</p></header>
  <article class="doc" data-template="brief">
    <h2>Decision</h2>
    <p>We ship the Slate wiring this week.</p>
    <p class="note">Migrations run before the first request.</p>
  </article>
  <aside class="summary"><h2>Summary</h2><ul><li>One clear takeaway.</li></ul></aside>
</div>
</body></html>`;

const productAppSource = `import { createRoot } from "react-dom/client";
import { Button, Stack } from "@tempoxyz/ds";

export default function App() {
  return (
    <Stack gap="16">
      <h1>Notes</h1>
      <Button>Refresh</Button>
    </Stack>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
`;

const serverSource = [
  "export const config = { hosts: [] };",
  'export const migrations = ["CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)"];',
  'export const events = [{ name: "note.created", description: "A note was created." }];',
  "export const tools = [",
  '  { name: "list_notes", description: "List notes.", readOnly: true, inputSchema: { type: "object", properties: {} } },',
  '  { name: "add_note", description: "Add a note.", inputSchema: { type: "object", properties: {} } },',
  "];",
  "const router = env.router();",
  'router.get("/api/notes", async () => {',
  "  const result = await env.sql`SELECT id, body FROM notes ORDER BY id`;",
  "  return { notes: result.rows };",
  "});",
  'router.post("/api/notes", async (req) => {',
  "  const body = await req.json();",
  '  if (!body || typeof body.id !== "string" || typeof body.body !== "string") {',
  '    return Response.json({ error: "invalid_body" }, { status: 400 });',
  "  }",
  "  await env.sql(sql`INSERT INTO notes (id, body) VALUES (${body.id}, ${body.body})`);",
  '  await env.emit("note.created", { id: body.id });',
  '  return Response.json({ ok: true, id: body.id }, { status: 201 });',
  "});",
  "export default {",
  "  async fetch(req) {",
  "    return router.handle(req);",
  "  },",
  "  tools: {",
  "    async list_notes(_args, env) {",
  "      const result = await env.sql`SELECT id, body FROM notes ORDER BY id`;",
  "      return { notes: result.rows };",
  "    },",
  "    async add_note(args, env) {",
  '      if (!args || typeof args.id !== "string" || typeof args.body !== "string") {',
  '        return { ok: false, error: "invalid_args" };',
  "      }",
  "      await env.sql(sql`INSERT INTO notes (id, body) VALUES (${args.id}, ${args.body})`);",
  "      return { ok: true, id: args.id };",
  "    },",
  "  },",
  "};",
].join("\n");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function makeOwner(label: string): string {
  return `slate-e2e-${label}-${crypto.randomUUID()}@test`;
}

function tockStub(owner: string): DurableObjectStub<TockDO> {
  return baseEnv.TOCK_DO.get(baseEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;
}

async function callSlateTool(
  stub: DurableObjectStub<TockDO>,
  toolName: string,
  args: Record<string, unknown>,
  readOnlyOnly = false,
): Promise<Record<string, unknown>> {
  const result = await stub.slatePlatformMcpCall(toolName, args, readOnlyOnly);
  if (!isRecord(result)) throw new Error(`expected object result from ${toolName}`);
  return result;
}

async function publishedApp(
  result: Record<string, unknown>,
): Promise<{ readonly app: SlateApp; readonly url: string; readonly versionNumber: number }> {
  const publish = result as unknown as SlatePublishResult;
  if (!publish.ok) throw new Error(`publish failed: ${JSON.stringify(publish)}`);
  return { app: publish.app, url: publish.url, versionNumber: publish.versionNumber };
}

async function publishServerApp(
  stub: DurableObjectStub<TockDO>,
  input: {
    readonly title: string;
    readonly slug?: string;
    readonly visibility?: "private" | "public";
    readonly serverSource: string;
  },
): Promise<SlateApp> {
  const result = await callSlateTool(stub, "slate_publish", {
    title: input.title,
    ...(input.slug !== undefined ? { slug: input.slug } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    surface: "product",
    files: { "app.tsx": productAppSource, "server.ts": input.serverSource },
  });
  return (await publishedApp(result)).app;
}

async function doOwnerOf(stub: DurableObjectStub<TockDO>): Promise<string> {
  return runInDurableObject(stub, async (instance) => instance.owner);
}

async function actorRows(
  owner: string,
  appId: string,
  table: string,
): Promise<readonly Record<string, unknown>[]> {
  const ns = baseEnv.TOCK_ACTOR_DO;
  if (!ns) throw new Error("TOCK_ACTOR_DO binding is not configured");
  const stub = ns.get(ns.idFromName(slateActorDoName(owner, appId))) as unknown as DurableObjectStub<TockActorDO>;
  return runInDurableObject(stub, async (_instance, state) =>
    state.storage.sql.exec(`SELECT * FROM ${table} ORDER BY id ASC`).toArray(),
  );
}

const itemsServerSource = [
  "export const config = { hosts: [] };",
  'export const migrations = ["CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL)"];',
  "const router = env.router();",
  'router.get("/api/items", async () => {',
  "  const result = await env.sql`SELECT id, val FROM items ORDER BY id`;",
  "  return { items: result.rows };",
  "});",
  'router.post("/api/items", async (req) => {',
  "  const body = await req.json();",
  "  await env.sql('INSERT INTO items (id, val) VALUES (?, ?)', [body.id, body.val]);",
  "  return Response.json({ ok: true }, { status: 201 });",
  "});",
  "export default { fetch(req) { return router.handle(req); } };",
].join("\n");

const notifyServerSource = [
  "export const config = { hosts: [] };",
  "const router = env.router();",
  'router.post("/api/notify", async (req) => {',
  "  const body = await req.json();",
  "  return await env.notify({ title: body.title, body: body.body, urgency: 'urgent' });",
  "});",
  "export default { fetch(req) { return router.handle(req); } };",
].join("\n");

const webhookServerSource = [
  "export const config = { hosts: [] };",
  'export const migrations = ["CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL)"];',
  "export const webhooks = [{",
  "  name: 'order_paid',",
  "  description: 'Handle paid orders.',",
  "  secretName: 'ORDER_HOOK_SECRET',",
  "  run: async (payload, { env }) => {",
  "    await env.sql('INSERT INTO items (id, val) VALUES (?, ?)', [payload.id, 'paid']);",
  "    return { received: payload.id };",
  "  },",
  "}];",
  "const router = env.router();",
  'router.get("/api/items", async () => {',
  "  const result = await env.sql`SELECT id, val FROM items ORDER BY id`;",
  "  return { items: result.rows };",
  "});",
  "export default { fetch(req) { return router.handle(req); } };",
].join("\n");

const cronServerSource = [
  "export const config = { hosts: [] };",
  'export const migrations = ["CREATE TABLE ticks (id INTEGER PRIMARY KEY, note TEXT NOT NULL)"];',
  "export const cron = [{",
  "  name: 'tick',",
  "  schedule: '*/5 * * * *',",
  "  run: async (env) => {",
  "    await env.sql('INSERT INTO ticks (note) VALUES (?)', ['cron']);",
  "    const result = await env.sql('SELECT COUNT(*) AS count FROM ticks');",
  "    return result.rows[0].count;",
  "  },",
  "}];",
  "export default { fetch() { return Response.json({ ok: true }); } };",
].join("\n");

async function publishFixtureApps(
  stub: DurableObjectStub<TockDO>,
): Promise<{ readonly brief: SlateApp; readonly notes: SlateApp }> {
  const briefResult = await callSlateTool(stub, "slate_publish", {
    title: "Weekly Brief",
    description: "A clean document brief",
    surface: "document",
    visibility: "public",
    files: { "index.html": validBriefHtml },
  });
  const brief = await publishedApp(briefResult);

  const notesResult = await callSlateTool(stub, "slate_publish", {
    title: "Notes",
    description: "A full-stack product app",
    surface: "product",
    visibility: "public",
    files: { "app.tsx": productAppSource, "server.ts": serverSource },
  });
  const notes = await publishedApp(notesResult);

  return { brief: brief.app, notes: notes.app };
}

function requestFor(
  path: string,
  init: RequestInit = {},
  owner?: string,
): Request {
  const headers = new Headers(init.headers);
  if (owner !== undefined) headers.set("x-kiko-owner", owner);
  return new Request(`https://kiko.local${path}`, { ...init, headers });
}

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error("expected JSON object");
  return value;
}

async function issuePlatformToken(
  stub: DurableObjectStub<TockDO>,
  owner: string,
  scope: "read" | "write",
): Promise<string> {
  const redirectUri = "https://client.example/callback";
  const verifier = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = await sha256Base64Url(verifier);
  const client = await stub.oauthRegisterClient({
    clientName: "Slate E2E Client",
    redirectUris: [redirectUri],
  });
  const code = await stub.oauthIssueCode({
    clientId: client.clientId,
    owner,
    redirectUri,
    codeChallenge: challenge,
    scope,
    label: "Slate E2E",
  });
  const exchanged = await stub.oauthExchangeCode({
    code,
    clientId: client.clientId,
    redirectUri,
    codeVerifier: verifier,
  });
  if (!exchanged.ok) throw new Error(`oauth exchange failed: ${exchanged.error}`);
  return signOAuthEnvelope("token", owner, exchanged.accessToken, baseEnv.VAULT_MASTER_KEY);
}

async function platformMcp(
  token: string,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await worker.fetch(
    new Request("https://kiko.local/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
    }),
    baseEnv,
  );
  expect(response.status).toBe(200);
  return jsonOf(response);
}

class MemoryR2 {
  readonly objects = new Map<string, string>();

  async put(key: string, value: unknown): Promise<void> {
    this.objects.set(key, typeof value === "string" ? value : String(value));
  }

  async get(key: string): Promise<{ readonly text: () => Promise<string> } | null> {
    const value = this.objects.get(key);
    if (value === undefined) return null;
    return { text: async () => value };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  asBucket(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}

const realtimeServerSource = [
  "export const config = { hosts: [] };",
  'export const events = [{ name: "note.created", description: "A note was created." }];',
  "const router = env.router();",
  'router.post("/api/broadcast", async (req) => {',
  "  const body = await req.json();",
  '  if (!body || typeof body.topic !== "string") return Response.json({ error: "invalid_body" }, { status: 400 });',
  "  await env.broadcast(body.topic, body.payload);",
  "  return { ok: true };",
  "});",
  'router.post("/api/emit", async (req) => {',
  "  const body = await req.json();",
  '  if (!body || typeof body.name !== "string") return Response.json({ error: "invalid_body" }, { status: 400 });',
  "  await env.emit(body.name, body.payload);",
  "  return { ok: true };",
  "});",
  "export default { fetch(req) { return router.handle(req); } };",
].join("\n");

function createSseReader(reader: ReadableStreamDefaultReader<Uint8Array>, label: string) {
  const decoder = new TextDecoder();
  let text = "";
  return async (needle: string): Promise<string> => {
    const deadline = Date.now() + 5_000;
    while (!text.includes(needle)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for SSE ${label}: ${needle}; got ${text.slice(0, 300)}`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out waiting for SSE ${label}: ${needle}`)), remaining);
          }),
        ]);
        if (chunk.done) throw new Error(`SSE ${label} ended before ${needle}; got ${text.slice(0, 300)}`);
        if (chunk.value) text += decoder.decode(chunk.value, { stream: true });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    return text;
  };
}

describe("Slate v2 end-to-end wiring", () => {
  it("boots TockDO with SlateStore, registers platform tools, and enforces read-only calls", async () => {
    const owner = makeOwner("boot");
    const stub = tockStub(owner);

    await runInDurableObject(stub, async (instance) => {
      expect(instance.slate).toBeDefined();
      const store = instance.domain.runSync(SlateStore);
      expect(typeof store.get).toBe("function");
      expect(typeof instance.harness).toBe("object");
    });

    expect(
      (SLATE_PLATFORM_MCP_TOOLS as readonly { readonly name: string; readonly scope: string }[]).map(
        (tool) => tool.name,
      ),
    ).toEqual([
      "slate_discover",
      "slate_publish",
      "slate_read",
      "slate_manage",
      "slate_verify",
      "slate_logs",
    ]);

    const discover = await callSlateTool(stub, "slate_discover", { topic: "index" }, true);
    expect(discover.ok).toBe(true);
    expect(String(discover.guide)).toContain("Kiko Artifacts");

    expect(await callSlateTool(stub, "slate_publish", {}, true)).toMatchObject({
      ok: false,
      error: "write_tool_forbidden",
    });
    expect(
      await callSlateTool(stub, "slate_manage", { action: "archive", idOrSlug: "x" }, true),
    ).toMatchObject({ ok: false, error: "write_tool_forbidden" });

    const { brief, notes } = await publishFixtureApps(stub);

    const listed = await callSlateTool(stub, "slate_manage", { action: "list" }, true);
    expect(listed.ok).toBe(true);
    expect((listed.apps as readonly SlateApp[]).map((app) => app.slug).sort()).toEqual(
      [brief.slug, notes.slug].sort(),
    );

    const read = await callSlateTool(
      stub,
      "slate_read",
      { idOrSlug: notes.slug, file: "server.ts" },
      true,
    );
    expect(read.ok).toBe(true);
    expect(String(read.content)).toContain("CREATE TABLE notes");

    const verified = await callSlateTool(
      stub,
      "slate_verify",
      {
        idOrSlug: notes.slug,
        testRequests: [{ method: "GET", url: "/api/notes" }],
        testTools: [{ name: "list_notes" }],
      },
      true,
    );
    expect(verified).toMatchObject({
      ok: true,
      migrationsOk: true,
      idempotentOk: true,
      securityCheckOk: true,
    });

    const rpc = stub as unknown as {
      prepareTurnLease: (request: {
        owner: string;
        sessionId: string;
        text: string;
        model: string;
      }) => Promise<{
        leaseId: string;
        turnId: string;
        sessionId: string;
        commitToken: string;
      }>;
      executeEdgeToolBatch: (request: {
        leaseId: string;
        turnId: string;
        sessionId: string;
        commitToken: string;
        batchSeq: number;
        calls: readonly {
          id: string;
          name: string;
          arguments: string;
        }[];
      }) => Promise<
        | {
            ok: true;
            results: readonly {
              id: string;
              name: string;
              ok: boolean;
              output?: unknown;
            }[];
          }
        | { ok: false }
      >;
    };
    const lease = await rpc.prepareTurnLease({
      owner,
      sessionId: ROOT_SESSION,
      text: "discover slate",
      model: "opencode-go/deepseek-v4.1-flash",
    });
    const edgeBatch = await rpc.executeEdgeToolBatch({
      leaseId: lease.leaseId,
      turnId: lease.turnId,
      sessionId: lease.sessionId,
      commitToken: lease.commitToken,
      batchSeq: 1,
      calls: [
        {
          id: "call-slate-discover",
          name: "slate_discover",
          arguments: JSON.stringify({ topic: "index" }),
        },
      ],
    });
    expect(edgeBatch.ok).toBe(true);
    if (edgeBatch.ok) {
      expect(edgeBatch.results[0]).toMatchObject({
        id: "call-slate-discover",
        name: "slate_discover",
        ok: true,
      });
      expect(String(edgeBatch.results[0]?.output)).toContain("Kiko Artifacts");
    }
  });

  it("serves management, document HTML, product bundle, server API, and app MCP end-to-end", async () => {
    const owner = makeOwner("http");
    const stub = tockStub(owner);
    const { brief, notes } = await publishFixtureApps(stub);

    const appsResponse = await worker.fetch(
      requestFor("/api/slate/apps", {}, owner),
      baseEnv,
    );
    expect(appsResponse.status).toBe(200);
    const appsBody = await jsonOf(appsResponse);
    expect(appsBody.ok).toBe(true);
    const listedApps = appsBody.apps as readonly Record<string, unknown>[];
    expect(listedApps.map((app) => app.slug).sort()).toEqual(
      [brief.slug, notes.slug].sort(),
    );
    expect(listedApps.every((app) => app.url === `/s/${String(app.slug)}/`)).toBe(true);

    const ownerBrief = await worker.fetch(
      requestFor(`/s/${brief.slug}/`, {}, owner),
      baseEnv,
    );
    expect(ownerBrief.status).toBe(200);
    const ownerBriefHtml = await ownerBrief.text();
    expect(ownerBriefHtml).toContain("We ship the Slate wiring this week.");
    expect(ownerBriefHtml).toContain("/slate-runtime/v2/document/document.css");
    expect(ownerBriefHtml).toContain('"viewer":"owner"');

    const publicEnv = {
      ...baseEnv,
      DEV_ALLOW_ANON: undefined,
      EMAIL_OWNER: owner,
    } as unknown as Env;
    const publicBrief = await worker.fetch(
      new Request(`https://kiko.local/s/${brief.slug}/`),
      publicEnv,
    );
    expect(publicBrief.status).toBe(200);
    const publicHtml = await publicBrief.text();
    expect(publicHtml).toContain("We ship the Slate wiring this week.");
    expect(publicHtml).toContain('"viewer":"public"');

    const productHtmlResponse = await worker.fetch(
      requestFor(`/s/${notes.slug}/`, {}, owner),
      baseEnv,
    );
    expect(productHtmlResponse.status).toBe(200);
    const productHtml = await productHtmlResponse.text();
    expect(productHtml).toContain("<title>Notes</title>");
    expect(productHtml).toContain(`./_app/app.js?v=${notes.activeVersionId}`);
    expect(productHtml).toContain('"@tempoxyz/ds"');

    const appJsResponse = await worker.fetch(
      requestFor(`/s/${notes.slug}/_app/app.js?v=${notes.activeVersionId}`, {}, owner),
      baseEnv,
    );
    expect(appJsResponse.status).toBe(200);
    expect(appJsResponse.headers.get("content-type")).toContain("text/javascript");
    expect(appJsResponse.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    const appJs = await appJsResponse.text();
    expect(appJs).toContain("@tempoxyz/ds");
    expect(appJs).toContain("document.getElementById(\"root\")");

    const emptyList = await worker.fetch(
      requestFor(`/s/${notes.slug}/api/notes`, {}, owner),
      baseEnv,
    );
    expect(emptyList.status).toBe(200);
    expect(await jsonOf(emptyList)).toEqual({ notes: [] });

    const created = await worker.fetch(
      requestFor(
        `/s/${notes.slug}/api/notes`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "n1", body: "Persisted through Slate" }),
        },
        owner,
      ),
      baseEnv,
    );
    expect(created.status).toBe(201);
    expect(await jsonOf(created)).toEqual({ ok: true, id: "n1" });

    const filledList = await worker.fetch(
      requestFor(`/s/${notes.slug}/api/notes`, {}, owner),
      baseEnv,
    );
    expect(await jsonOf(filledList)).toEqual({
      notes: [{ id: "n1", body: "Persisted through Slate" }],
    });

    const mcpList = await worker.fetch(
      requestFor(
        `/s/${notes.slug}/mcp`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        },
        owner,
      ),
      baseEnv,
    );
    expect(mcpList.status).toBe(200);
    const mcpListBody = await jsonOf(mcpList);
    const mcpTools = (mcpListBody.result as { readonly tools: readonly { readonly name: string }[] }).tools;
    expect(mcpTools.map((tool) => tool.name)).toEqual(["list_notes", "add_note"]);

    const mcpCall = await worker.fetch(
      requestFor(
        `/s/${notes.slug}/mcp`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "list_notes", arguments: {} },
          }),
        },
        owner,
      ),
      baseEnv,
    );
    const mcpCallBody = await jsonOf(mcpCall);
    const callResult = mcpCallBody.result as {
      readonly content: readonly { readonly text: string }[];
    };
    expect(JSON.parse(callResult.content[0]!.text)).toEqual({
      notes: [{ id: "n1", body: "Persisted through Slate" }],
    });

    const tokenResponse = await worker.fetch(
      requestFor(
        `/api/slate/apps/${notes.id}/token`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ scope: "read", actor: "delegated-agent" }),
        },
        owner,
      ),
      baseEnv,
    );
    expect(tokenResponse.status).toBe(200);
    const token = String((await jsonOf(tokenResponse)).token);
    expect(token.length).toBeGreaterThan(0);

    const delegatedList = await worker.fetch(
      new Request(`https://kiko.local/s/${notes.slug}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      }),
      publicEnv,
    );
    expect(delegatedList.status).toBe(200);
    const delegatedListBody = await jsonOf(delegatedList);
    const delegatedTools = (
      delegatedListBody.result as { readonly tools: readonly { readonly name: string }[] }
    ).tools;
    expect(delegatedTools.map((tool) => tool.name)).toEqual(["list_notes"]);

    const forbiddenWrite = await worker.fetch(
      new Request(`https://kiko.local/s/${notes.slug}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "add_note", arguments: { id: "n2", body: "no" } },
        }),
      }),
      publicEnv,
    );
    expect(forbiddenWrite.status).toBe(200);
    expect(await jsonOf(forbiddenWrite)).toMatchObject({
      error: { code: -32003, message: "write_tool_forbidden_for_read_token" },
    });
  });

  it("serves public Slate assets from R2 and /slate-runtime assets without waking a DO", async () => {
    const owner = makeOwner("r2");
    const stub = tockStub(owner);
    const { notes } = await publishFixtureApps(stub);

    const r2 = new MemoryR2();
    await runInDurableObject(stub, async (instance) => {
      const app = await instance.domain.runPromise(instance.slate.get(notes.slug));
      if (!app) throw new Error("published app missing");
      const version = await instance.domain.runPromise(
        instance.slate.getVersion(app.id, app.activeVersionId),
      );
      if (!version) throw new Error("published version missing");
      const html = buildSlateHtml({
        app,
        version,
        viewer: "public",
        runtimeOrigin: "https://kiko.local",
      });
      await materializePublicSlateApp(r2.asBucket(), { owner, app, version, html });
    });

    const throwingNamespace = {
      idFromName: () => {
        throw new Error("durable object must not wake for cached public assets");
      },
      get: () => {
        throw new Error("durable object must not wake for cached public assets");
      },
    };
    const zeroWakeEnv = {
      ...baseEnv,
      DEV_ALLOW_ANON: undefined,
      EMAIL_OWNER: owner,
      TOCK_DO: throwingNamespace,
      FILES: r2.asBucket(),
    } as unknown as Env;

    const htmlResponse = await worker.fetch(
      new Request(`https://kiko.local/s/${notes.slug}/`),
      zeroWakeEnv,
    );
    expect(htmlResponse.status).toBe(200);
    const html = await htmlResponse.text();
    expect(html).toContain("https://kiko.local/slate-runtime/v2/tds.css");
    expect(html).toContain('"viewer":"public"');

    const assetResponse = await worker.fetch(
      new Request(`https://kiko.local/s/${notes.slug}/_app/app.js?v=${notes.activeVersionId}`),
      zeroWakeEnv,
    );
    expect(assetResponse.status).toBe(200);
    expect(assetResponse.headers.get("content-type")).toContain("text/javascript");
    expect(await assetResponse.text()).toContain("@tempoxyz/ds");

    const runtimeEnv = {
      ...baseEnv,
      ASSETS: {
        fetch: async () =>
          new Response("console.log('slate runtime')", {
            headers: { "content-type": "text/javascript" },
          }),
      },
    } as unknown as Env;
    const runtimeResponse = await worker.fetch(
      new Request("https://kiko.local/slate-runtime/v2/probe.js"),
      runtimeEnv,
    );
    expect(runtimeResponse.status).toBe(200);
    expect(runtimeResponse.headers.get("cache-control")).toBe(
      "public, max-age=300, stale-while-revalidate=86400",
    );
    expect(runtimeResponse.headers.get("access-control-allow-origin")).toBe("*");
    expect(await runtimeResponse.text()).toBe("console.log('slate runtime')");
  });

  it("lists Slate platform MCP tools with read-only filtering and routes calls", async () => {
    const owner = makeOwner("mcp");
    const stub = tockStub(owner);
    await publishFixtureApps(stub);

    const readToken = await issuePlatformToken(stub, owner, "read");
    const readList = await platformMcp(readToken, { method: "tools/list" });
    const readTools = (
      readList.result as { readonly tools: readonly { readonly name: string }[] }
    ).tools.map((tool) => tool.name);
    expect(readTools).toEqual(
      expect.arrayContaining(["slate_discover", "slate_read", "slate_verify", "slate_logs"]),
    );
    expect(readTools).not.toContain("slate_publish");
    expect(readTools).not.toContain("slate_manage");

    const readCall = await platformMcp(readToken, {
      method: "tools/call",
      params: { name: "slate_discover", arguments: { topic: "document" } },
    });
    const readCallContent = (
      readCall.result as { readonly content: readonly { readonly text: string }[] }
    ).content;
    expect(JSON.parse(readCallContent[0]!.text)).toMatchObject({
      ok: true,
      topic: "document",
    });

    const writeToken = await issuePlatformToken(stub, owner, "write");
    const writeList = await platformMcp(writeToken, { method: "tools/list" });
    const writeTools = (
      writeList.result as { readonly tools: readonly { readonly name: string }[] }
    ).tools.map((tool) => tool.name);
    expect(writeTools).toEqual(
      expect.arrayContaining([
        "slate_discover",
        "slate_publish",
        "slate_read",
        "slate_manage",
        "slate_verify",
        "slate_logs",
      ]),
    );

    const manageCall = await platformMcp(writeToken, {
      method: "tools/call",
      params: { name: "slate_manage", arguments: { action: "list" } },
    });
    const manageContent = (
      manageCall.result as { readonly content: readonly { readonly text: string }[] }
    ).content;
    const managed = JSON.parse(manageContent[0]!.text) as Record<string, unknown>;
    expect(managed.ok).toBe(true);
    expect(Array.isArray(managed.apps)).toBe(true);
  });

  it("isolates SQLite tables and data across two Slate apps' TockActorDO instances", async () => {
    const owner = makeOwner("isolation");
    const stub = tockStub(owner);
    const doOwner = await doOwnerOf(stub);
    const suffix = crypto.randomUUID().slice(0, 8);
    const appA = await publishServerApp(stub, {
      title: "Items A",
      slug: `items-a-${suffix}`,
      visibility: "private",
      serverSource: itemsServerSource,
    });
    const appB = await publishServerApp(stub, {
      title: "Items B",
      slug: `items-b-${suffix}`,
      visibility: "private",
      serverSource: itemsServerSource,
    });
    expect(appA.id).not.toBe(appB.id);
    expect(slateActorDoName(owner, appA.id)).not.toBe(slateActorDoName(owner, appB.id));

    const postItem = (slug: string, id: string, val: string) =>
      worker.fetch(
        requestFor(
          `/s/${slug}/api/items`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id, val }),
          },
          owner,
        ),
        baseEnv,
      );
    expect((await postItem(appA.slug, "a-1", "alpha")).status).toBe(201);
    expect((await postItem(appB.slug, "b-1", "beta")).status).toBe(201);

    const listA = await worker.fetch(requestFor(`/s/${appA.slug}/api/items`, {}, owner), baseEnv);
    expect(await jsonOf(listA)).toEqual({ items: [{ id: "a-1", val: "alpha" }] });
    const listB = await worker.fetch(requestFor(`/s/${appB.slug}/api/items`, {}, owner), baseEnv);
    expect(await jsonOf(listB)).toEqual({ items: [{ id: "b-1", val: "beta" }] });

    expect(await actorRows(doOwner, appA.id, "items")).toEqual([{ id: "a-1", val: "alpha" }]);
    expect(await actorRows(doOwner, appB.id, "items")).toEqual([{ id: "b-1", val: "beta" }]);
  });

  it("wires env.notify to Push.deliverOffline without error", async () => {
    const owner = makeOwner("notify");
    const stub = tockStub(owner);
    const suffix = crypto.randomUUID().slice(0, 8);
    const app = await publishServerApp(stub, {
      title: "Notify App",
      slug: `notify-${suffix}`,
      visibility: "private",
      serverSource: notifyServerSource,
    });
    const response = await worker.fetch(
      requestFor(
        `/s/${app.slug}/api/notify`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "Build finished", body: "All checks green." }),
        },
        owner,
      ),
      baseEnv,
    );
    expect(response.status).toBe(200);
    expect(await jsonOf(response)).toEqual({ ok: true, sent: 0, failed: 0 });
  });

  it("verifies signed inbound webhooks and runs private app handlers on isolated SQLite", async () => {
    const owner = makeOwner("webhook");
    const stub = tockStub(owner);
    const doOwner = await doOwnerOf(stub);
    const suffix = crypto.randomUUID().slice(0, 8);
    const app = await publishServerApp(stub, {
      title: "Webhook Private",
      slug: `hook-${suffix}`,
      visibility: "private",
      serverSource: webhookServerSource,
    });
    const secret = `hook-secret-${crypto.randomUUID()}`;
    await stub.setSecret("ORDER_HOOK_SECRET", secret);
    const payload = JSON.stringify({ id: "order-1" });
    const publicEnv = {
      ...baseEnv,
      DEV_ALLOW_ANON: undefined,
      EMAIL_OWNER: owner,
    } as unknown as Env;
    const postHook = (signature: string) =>
      worker.fetch(
        new Request(`https://kiko.local/s/${app.slug}/webhook/order_paid`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": signature,
          },
          body: payload,
        }),
        publicEnv,
      );

    const rejected = await postHook("sha256=deadbeef");
    expect(rejected.status).toBe(401);

    const validSignature = await signHmacSha256(secret, payload, "hex");
    const accepted = await postHook(`sha256=${validSignature}`);
    expect(accepted.status).toBe(200);
    expect(await jsonOf(accepted)).toEqual({ ok: true, result: { received: "order-1" } });
    expect(await actorRows(doOwner, app.id, "items")).toEqual([{ id: "order-1", val: "paid" }]);
  });

  it("syncs, runs, and skips Slate cron jobs deterministically on isolated SQLite", async () => {
    const owner = makeOwner("cron");
    const stub = tockStub(owner);
    const doOwner = await doOwnerOf(stub);
    const suffix = crypto.randomUUID().slice(0, 8);
    const app = await publishServerApp(stub, {
      title: "Cron App",
      slug: `cron-${suffix}`,
      visibility: "private",
      serverSource: cronServerSource,
    });
    const scheduled = await runInDurableObject(stub, async (instance) => instance.scheduler.list());
    const cronJobs = scheduled.filter((job) => job.callback === "runSlateCronJob");
    expect(cronJobs).toHaveLength(1);
    expect(cronJobs[0]).toMatchObject({
      callback: "runSlateCronJob",
      payload: { appId: app.id, cronName: "tick" },
      cron: "*/5 * * * *",
    });

    const first = await stub.runSlateCronJob({ appId: app.id, cronName: "tick" });
    expect(first).toMatchObject({ ok: true, result: 1 });
    const second = await stub.runSlateCronJob({ appId: app.id, cronName: "tick" });
    expect(second).toMatchObject({ ok: true, result: 2 });
    expect(await actorRows(doOwner, app.id, "ticks")).toHaveLength(2);

    await runInDurableObject(stub, async (instance) => {
      await instance.scheduler.set(new Date(Date.now() - 1_000), "runSlateCronJob", {
        appId: app.id,
        cronName: "tick",
      });
      await instance.lifecycle.alarm();
    });
    expect(await actorRows(doOwner, app.id, "ticks")).toHaveLength(3);

    const archived = await worker.fetch(
      requestFor(`/api/slate/apps/${app.id}/archive`, { method: "POST" }, owner),
      baseEnv,
    );
    expect(archived.status).toBe(200);
    const afterArchive = await runInDurableObject(stub, async (instance) => instance.scheduler.list());
    expect(afterArchive.filter((job) => job.callback === "runSlateCronJob")).toEqual([]);
    const skipped = await stub.runSlateCronJob({ appId: app.id, cronName: "tick" });
    expect(skipped).toMatchObject({ ok: true, skipped: true });
    expect(await actorRows(doOwner, app.id, "ticks")).toHaveLength(3);
  });

  it("streams live env.broadcast events on /s/:slug/events and rejects unauthenticated private apps", async () => {
    const owner = makeOwner("events-sse");
    const stub = tockStub(owner);
    const suffix = crypto.randomUUID().slice(0, 8);
    const app = await publishServerApp(stub, {
      title: "Realtime Events",
      slug: `events-${suffix}`,
      visibility: "private",
      serverSource: realtimeServerSource,
    });
    const publicEnv = { ...baseEnv, DEV_ALLOW_ANON: undefined, EMAIL_OWNER: owner } as unknown as Env;

    const rejected = await worker.fetch(new Request(`https://kiko.local/s/${app.slug}/events`), publicEnv);
    expect(rejected.status).toBe(401);

    const response = await worker.fetch(requestFor(`/s/${app.slug}/events`, {}, owner), baseEnv);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("SSE response returned no body");
    const readUntil = createSseReader(reader, "events");
    try {
      await readUntil("event: presence");
      const broadcast = await worker.fetch(
        requestFor(
          `/s/${app.slug}/api/broadcast`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ topic: "live.update", payload: { id: "evt-1" } }),
          },
          owner,
        ),
        baseEnv,
      );
      expect(broadcast.status).toBe(200);
      const frames = await readUntil("event: live.update");
      expect(frames).toContain('"topic":"live.update"');
      expect(frames).toContain('"id":"evt-1"');
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  });

  it("upgrades /s/:slug/ws to the app actor realtime socket and rejects unauthenticated private apps", async () => {
    const owner = makeOwner("ws-realtime");
    const stub = tockStub(owner);
    const suffix = crypto.randomUUID().slice(0, 8);
    const app = await publishServerApp(stub, {
      title: "Realtime WS",
      slug: `ws-${suffix}`,
      visibility: "private",
      serverSource: realtimeServerSource,
    });
    const publicEnv = { ...baseEnv, DEV_ALLOW_ANON: undefined, EMAIL_OWNER: owner } as unknown as Env;
    const rejected = await worker.fetch(
      new Request(`https://kiko.local/s/${app.slug}/ws`, { headers: { upgrade: "websocket" } }),
      publicEnv,
    );
    expect(rejected.status).toBe(401);

    const response = await worker.fetch(
      requestFor(`/s/${app.slug}/ws`, { headers: { upgrade: "websocket" } }, owner),
      baseEnv,
    );
    expect(response.status).toBe(101);
    const ws = response.webSocket;
    if (!ws) throw new Error("WS upgrade returned no socket");
    ws.accept();
    const frames: Record<string, unknown>[] = [];
    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      try {
        frames.push(JSON.parse(event.data) as Record<string, unknown>);
      } catch {
        // Ignore malformed frames.
      }
    });
    try {
      const deadline = Date.now() + 5_000;
      while (!frames.some((frame) => frame.type === "presence.state")) {
        if (Date.now() > deadline) throw new Error("timed out waiting for presence.state");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(frames.find((frame) => frame.type === "presence.state")).toMatchObject({
        type: "presence.state",
        viewers: [expect.objectContaining({ viewer: "owner" })],
      });
    } finally {
      ws.close(1000, "done");
    }
  });

  it("streams MCP JSON-RPC notifications on GET /s/:slug/mcp with a delegated token", async () => {
    const owner = makeOwner("mcp-sse");
    const stub = tockStub(owner);
    const suffix = crypto.randomUUID().slice(0, 8);
    const app = await publishServerApp(stub, {
      title: "MCP SSE",
      slug: `mcp-sse-${suffix}`,
      visibility: "private",
      serverSource: realtimeServerSource,
    });
    const tokenResponse = await worker.fetch(
      requestFor(
        `/api/slate/apps/${app.id}/token`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ scope: "read", actor: "delegated-agent" }),
        },
        owner,
      ),
      baseEnv,
    );
    expect(tokenResponse.status).toBe(200);
    const token = String((await jsonOf(tokenResponse)).token);
    const publicEnv = { ...baseEnv, DEV_ALLOW_ANON: undefined, EMAIL_OWNER: owner } as unknown as Env;

    const unauthorized = await worker.fetch(
      new Request(`https://kiko.local/s/${app.slug}/mcp`, { headers: { accept: "text/event-stream" } }),
      publicEnv,
    );
    expect(unauthorized.status).toBe(401);

    const response = await worker.fetch(
      new Request(`https://kiko.local/s/${app.slug}/mcp`, {
        headers: {
          accept: "text/event-stream",
          authorization: `Bearer ${token}`,
        },
      }),
      publicEnv,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("MCP SSE response returned no body");
    const readUntil = createSseReader(reader, "mcp-events");
    try {
      const notificationPromise = readUntil("notifications/slate/event");
      const emitted = await worker.fetch(
        requestFor(
          `/s/${app.slug}/api/emit`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "note.created", payload: { id: "note-1" } }),
          },
          owner,
        ),
        baseEnv,
      );
      expect(emitted.status).toBe(200);
      const frames = await notificationPromise;
      const dataLine = frames
        .split("\n")
        .find((line) => line.startsWith("data: ") && line.includes("notifications/slate/event"));
      expect(dataLine).toBeDefined();
      const notification = JSON.parse(dataLine!.slice("data: ".length)) as Record<string, unknown>;
      expect(notification).toMatchObject({
        jsonrpc: "2.0",
        method: "notifications/slate/event",
        params: { slug: app.slug, event: "note.created", payload: { id: "note-1" } },
      });
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  });

  it("env.emit fires subscribed routines with a 5s per-subscription cooldown", async () => {
    const owner = makeOwner("event-subs");
    const stub = tockStub(owner);
    const suffix = crypto.randomUUID().slice(0, 8);
    const app = await publishServerApp(stub, {
      title: "Event Subs",
      slug: `subs-${suffix}`,
      visibility: "private",
      serverSource: realtimeServerSource,
    });
    const routineId = await runInDurableObject(stub, async (instance) => {
      const saved = await instance.domain.runPromise(
        Routines.Routines.use((routines) =>
          routines.upsert(
            {
              name: "Event Hook",
              schedule: "0 0 * * *",
              scheduleType: "cron",
              prompt: "Handle event.",
              checkScript: "throw new Error('boom')",
              quietIfUnchanged: false,
              enabled: true,
            },
            "UTC",
          ),
        ),
      );
      return saved.id;
    });
    const subscribed = await worker.fetch(
      requestFor(
        `/api/slate/apps/${app.id}/events/subscriptions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            eventName: "note.created",
            targetKind: "routine",
            targetId: routineId,
          }),
        },
        owner,
      ),
      baseEnv,
    );
    expect(subscribed.status).toBe(200);
    const subscriptionBody = await jsonOf(subscribed);
    expect(subscriptionBody.ok).toBe(true);

    const routineRunCount = () =>
      runInDurableObject(stub, async (_instance, state) => {
        const row = state.storage.sql
          .exec("SELECT COUNT(*) AS count FROM tock_routine_runs WHERE routine_id = ?", routineId)
          .toArray()[0] as { readonly count?: unknown } | undefined;
        return Number(row?.count ?? 0);
      });
    const emitNote = (id: string) =>
      worker.fetch(
        requestFor(
          `/s/${app.slug}/api/emit`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "note.created", payload: { id } }),
          },
          owner,
        ),
        baseEnv,
      );

    expect((await emitNote("evt-1")).status).toBe(200);
    expect(await routineRunCount()).toBe(1);
    expect((await emitNote("evt-2")).status).toBe(200);
    expect(await routineRunCount()).toBe(1);
  });

  it("runSlateIdleArchive archives stale idle apps, cancels cron, and revokes public R2 copies", async () => {
    const owner = makeOwner("idle-archive");
    const stub = tockStub(owner);
    const suffix = crypto.randomUUID().slice(0, 8);
    const app = await publishServerApp(stub, {
      title: "Idle Cron App",
      slug: `idle-${suffix}`,
      visibility: "public",
      serverSource: cronServerSource,
    });
    const r2 = new MemoryR2();
    await runInDurableObject(stub, async (instance) => {
      const stored = await instance.domain.runPromise(instance.slate.get(app.id));
      if (!stored) throw new Error("published app missing");
      const version = await instance.domain.runPromise(
        instance.slate.getVersion(stored.id, stored.activeVersionId),
      );
      if (!version) throw new Error("published version missing");
      await materializePublicSlateApp(r2.asBucket(), {
        owner: instance.owner,
        app: stored,
        version,
        html: "<!doctype html><html><body>idle archive</body></html>",
      });
      try {
        const currentEnv = (instance as unknown as { readonly env: Env }).env;
        (instance as unknown as { env: Env }).env = { ...currentEnv, FILES: r2.asBucket() } as Env;
      } catch {
        // The R2 binding is unavailable in this runtime.
      }
    });
    const scheduled = await runInDurableObject(stub, (instance) => instance.scheduler.list());
    expect(scheduled.some((job) => job.callback === "runSlateIdleArchive")).toBe(true);
    expect(scheduled.some((job) => job.callback === "runSlateCronJob")).toBe(true);
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE slate_apps SET last_active_at = ? WHERE id = ?",
        Date.now() - 15 * 86_400_000,
        app.id,
      );
    });

    const archived = await stub.runSlateIdleArchive();
    expect(archived).toEqual({ archivedCount: 1 });
    const after = await runInDurableObject(stub, async (instance) => {
      const stored = await instance.domain.runPromise(instance.slate.get(app.id));
      const jobs = await instance.scheduler.list();
      return {
        lifecycle: stored?.lifecycle,
        cronJobs: jobs.filter((job) => job.callback === "runSlateCronJob").length,
      };
    });
    expect(after).toEqual({ lifecycle: "archived", cronJobs: 0 });
    const metaKey = [...r2.objects.keys()].find((key) => key.endsWith("/meta.json"));
    expect(metaKey).toBeDefined();
    const meta = JSON.parse(r2.objects.get(metaKey!) ?? "{}") as { readonly revoked?: boolean };
    expect(meta.revoked).toBe(true);
  });

  it("strips gateway credentials before app routes and gates owner-only host capabilities for public viewers", async () => {
    const owner = makeOwner("slate-isolation");
    const stub = tockStub(owner);
    const suffix = crypto.randomUUID().slice(0, 8);
    const server = [
      "export const config = { hosts: [] };",
      "const router = env.router();",
      'router.get("/api/echo-headers", async (req) => ({ headers: req.headers }));',
      'router.get("/api/owner-cap", async () => {',
      '  try { await env.email.send({ subject: "x", text: "y" }); return { available: true }; }',
      '  catch (error) { return { available: false, error: String(error && error.message ? error.message : error) }; }',
      "});",
      "export default { fetch(req) { return router.handle(req); } };",
    ].join("\n");
    const app = await publishServerApp(stub, {
      title: "Header Isolation",
      slug: `headers-${suffix}`,
      visibility: "public",
      serverSource: server,
    });
    const hardenedEnv = {
      ...baseEnv,
      DEV_ALLOW_ANON: undefined,
      EMAIL_OWNER: owner,
      KIKO_ACCESS_KEY: "test-owner-key",
    } as unknown as Env;

    const publicEcho = await worker.fetch(
      new Request(`https://kiko.local/s/${app.slug}/api/echo-headers`, {
        headers: {
          "x-kiko-slate-gateway": "test-owner-key",
          "x-kiko-slate-viewer": "public",
          "x-kiko-slate-origin": "https://a-example.kiko.works",
        },
      }),
      hardenedEnv,
    );
    expect(publicEcho.status).toBe(200);
    const parsed = (await publicEcho.json()) as { headers: Record<string, string> };
    const names = Object.keys(parsed.headers).map((name) => name.toLowerCase());
    expect(names.some((name) => name.startsWith("x-kiko-slate-"))).toBe(false);
    expect(names).not.toContain("authorization");

    const ownerEcho = await worker.fetch(
      new Request(`https://kiko.local/s/${app.slug}/api/echo-headers`, {
        headers: {
          authorization: "Bearer test-owner-key",
          "x-kiko-slate-gateway": "test-owner-key",
          "x-kiko-slate-viewer": "owner",
        },
      }),
      hardenedEnv,
    );
    expect(ownerEcho.status).toBe(200);
    const ownerParsed = (await ownerEcho.json()) as { headers: Record<string, string> };
    const ownerNames = Object.keys(ownerParsed.headers).map((name) => name.toLowerCase());
    expect(ownerNames.some((name) => name.startsWith("x-kiko-slate-"))).toBe(false);
    expect(ownerNames).not.toContain("authorization");

    const gated = await worker.fetch(
      new Request(`https://kiko.local/s/${app.slug}/api/owner-cap`, {
        headers: {
          "x-kiko-slate-gateway": "test-owner-key",
          "x-kiko-slate-viewer": "public",
        },
      }),
      hardenedEnv,
    );
    expect(gated.status).toBe(200);
    const gatedBody = (await gated.json()) as { available: boolean; error?: string };
    expect(gatedBody.available).toBe(false);
    expect(gatedBody.error).toContain("email_unavailable");
  });

});
