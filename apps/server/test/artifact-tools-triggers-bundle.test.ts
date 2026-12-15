import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { reconcileArtifactTriggers } from "../src/automation/artifact-triggers.js";
import { Routines } from "../src/automation/Routines.js";
import { Webhooks } from "../src/automation/Webhooks.js";
import { executeArtifactCommand } from "../src/do/artifact-ops.js";
import type { TockDO } from "../src/do/index.js";
import {
  exportArtifactBundle,
  importArtifactBundle,
  isInvalidArtifactBundle,
} from "../src/files/artifact-bundle.js";
import { unzipFiltered, zipEntries } from "../src/files/zip.js";
import { base64ToBytes, bytesToBase64 } from "../src/lib/crypto.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import {
  buildArtifactToolCatalog,
  runArtifactServerAction,
} from "../src/runtime/artifact-tool-registry.js";
import { Djs } from "../src/runtime/Djs.js";
import { createArtifactsExtension } from "../src/runtime/tools/artifacts.js";
import type { KikoToolsDeps } from "../src/runtime/tools/helpers.js";
import { ArtifactLiveStore } from "../src/storage/ArtifactLiveStore.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import { validateArtifactDraft } from "../src/storage/artifact-validator.js";
import { Vault } from "../src/storage/Vault.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";
import { connect } from "./support/rpc.js";
import { SELF } from "./support/self.js";

const testEnv = env as unknown as WorkerEnv;

const MINIMAL_APP_JS = `import { html } from "@tock/runtime"
export default function App() {
  return html\`<div>Mini App</div>\`
}`;

const withState = (body: (open: () => ReturnType<typeof makeDomainRuntime>) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`artifact-phase4-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) =>
    body(() => makeDomainRuntime(testSeed({ ctx: state, env: testEnv }))),
  );
};

async function mintOAuthToken(owner: string, scope: "read" | "write"): Promise<string> {
  const regRes = await SELF.fetch("https://kiko.local/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: `Test ${scope} MCP Client`,
      redirect_uris: ["https://client.example/cb"],
    }),
  });
  expect(regRes.status).toBe(201);
  const { client_id } = (await regRes.json()) as { client_id: string };

  const verifier = `pkce-verifier-${scope}-${crypto.randomUUID()}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const consentHtml = await (
    await SELF.fetch(
      `https://kiko.local/oauth/authorize?client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent("https://client.example/cb")}&code_challenge=${encodeURIComponent(challenge)}&scope=${scope}`,
      { headers: { "x-kiko-owner": owner } },
    )
  ).text();
  const form = new FormData();
  form.set("csrf_token", /name="csrf_token" value="([^"]+)"/.exec(consentHtml)?.[1] ?? "");
  form.set("client_id", client_id);
  form.set("redirect_uri", "https://client.example/cb");
  form.set("code_challenge", challenge);
  form.set("scope", scope);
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

async function mcpRpc(
  token: string,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const res = await SELF.fetch("https://kiko.local/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

function parseToolJson(toolResult: {
  output: Array<{ type: string; text?: string }>;
}): Record<string, unknown> {
  const text = toolResult.output.find((o) => o.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

describe("Phase 4: Artifacts-as-First-Class-Tools, Bundled Manifest Triggers, and Portable .tockapp.zip Bundles", () => {
  it("discovers server.js actions and invokes them via agent tools, RPC, and inbound OAuth /mcp with scope enforcement", async () => {
    const owner = `phase4-tools-${crypto.randomUUID()}@test`;
    const serverJs = `
export async function getStatus(args) {
  const list = await kiko.artifact.db.query("notes", { limit: 20 });
  return { count: list.items.length, filter: args.filter || null, items: list.items.map((r) => r.data) };
}

export async function addNote(args) {
  const saved = await kiko.artifact.db.put("notes", {
    data: { text: String(args.text || ""), tag: String(args.tag || "general") },
  });
  return { id: saved.record.id, text: saved.record.data.text };
}
`;

    // 1. Create active artifact via authenticated HTTP API
    const createRes = await SELF.fetch("https://kiko.local/api/artifacts", {
      method: "POST",
      headers: { "content-type": "application/json", "x-kiko-owner": owner },
      body: JSON.stringify({
        title: "Quick Notes",
        description: "Personal note pad Mini-App",
        manifest: {
          slug: "quick-notes",
          actions: [
            {
              name: "getStatus",
              description: "Read note count and list",
              readOnly: true,
              inputSchema: { type: "object", properties: { filter: { type: "string" } } },
            },
            {
              name: "addNote",
              description: "Persist a new note",
              readOnly: false,
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" }, tag: { type: "string" } },
                required: ["text"],
              },
            },
          ],
        },
        files: {
          "app.js": MINIMAL_APP_JS,
          "server.js": serverJs,
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { ok: true; artifact: { id: string } };
    expect(created.ok).toBe(true);
    const artifactId = created.artifact.id;

    // 2. Discover & invoke via WebSocket RPC (artifact.tools + artifact.callTool)
    const rpc = await connect(owner);
    const rpcListed = (await rpc.call("artifact.tools", { query: "quick-notes" })) as {
      tools: Array<{
        toolName: string;
        readOnly: boolean;
        description: string;
        inputSchema: Record<string, unknown>;
      }>;
    };
    expect(rpcListed.tools.map((t) => t.toolName).sort()).toEqual([
      "app.quick-notes.addNote",
      "app.quick-notes.getStatus",
    ]);
    const statusTool = rpcListed.tools.find((t) => t.toolName === "app.quick-notes.getStatus")!;
    expect(statusTool.readOnly).toBe(true);
    expect(statusTool.description).toBe("Read note count and list");

    const rpcAdd = (await rpc.call("artifact.callTool", {
      toolName: "app.quick-notes.addNote",
      args: { text: "hello from rpc", tag: "work" },
    })) as { ok: boolean; result: { id: string; text: string } };
    expect(rpcAdd.ok).toBe(true);
    expect(rpcAdd.result.text).toBe("hello from rpc");
    await rpc.close();

    // 3. Discover & invoke via agent tools (`list_artifact_tools`, `call_artifact_tool`, and `artifact` tool)
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(owner),
    ) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const deps = {
        domain,
        artifacts: await domain.runPromise(Artifacts.use((s) => Effect.succeed(s))),
        artifactLive: await domain.runPromise(ArtifactLiveStore.use((s) => Effect.succeed(s))),
        djs: await domain.runPromise(Djs.use((s) => Effect.succeed(s))),
        vault: await domain.runPromise(Vault.use((s) => Effect.succeed(s))),
        onArtifactEvent: () => Effect.void,
        getChannelForSession: () => Effect.undefined,
        getAppOrigin: () => "https://kiko.local",
      } as unknown as KikoToolsDeps;

      const ext = createArtifactsExtension(deps);
      const listTool = ext.tools!.find((t) => t.name === "list_artifact_tools")!;
      const callTool = ext.tools!.find((t) => t.name === "call_artifact_tool")!;
      const artifactTool = ext.tools!.find((t) => t.name === "artifact")!;
      expect(listTool).toBeDefined();
      expect(callTool).toBeDefined();

      const fakeApi = { conversationId: "root" } as never;
      const fakeCtx = {} as never;
      const listed = parseToolJson(
        (await listTool.execute({ slug: "quick-notes" }, fakeApi, fakeCtx)) as never,
      ) as {
        ok: boolean;
        tools: Array<{ toolName: string }>;
      };
      expect(listed.ok).toBe(true);
      expect(listed.tools.map((t) => t.toolName).sort()).toEqual([
        "app.quick-notes.addNote",
        "app.quick-notes.getStatus",
      ]);

      const agentAdd = parseToolJson(
        (await callTool.execute(
          { artifactId, action: "addNote", args: { text: "hello from agent tool", tag: "ideas" } },
          fakeApi,
          fakeCtx,
        )) as never,
      ) as { ok: boolean; result: { text: string } };
      expect(agentAdd.ok).toBe(true);
      expect(agentAdd.result.text).toBe("hello from agent tool");

      const agentStatus = parseToolJson(
        (await artifactTool.execute(
          {
            action: "call_tool",
            slug: "quick-notes",
            actionName: "getStatus",
            actionArgs: { filter: "all" },
          },
          fakeApi,
          fakeCtx,
        )) as never,
      ) as { ok: boolean; result: { count: number; filter: string } };
      expect(agentStatus.ok).toBe(true);
      expect(agentStatus.result.count).toBe(2);
      expect(agentStatus.result.filter).toBe("all");
    });

    // 4. Inbound OAuth-protected /mcp: read-only scope vs write scope
    const readToken = await mintOAuthToken(owner, "read");
    const writeToken = await mintOAuthToken(owner, "write");

    const readList = await mcpRpc(readToken, "tools/list");
    const readToolNames = ((readList.result?.tools ?? []) as Array<{ name: string }>).map(
      (t) => t.name,
    );
    expect(readToolNames).toContain("list_artifact_tools");
    expect(readToolNames).toContain("call_artifact_tool");
    expect(readToolNames).toContain("app.quick-notes.getStatus");
    expect(readToolNames).not.toContain("app.quick-notes.addNote");

    // Read-only token can call readOnly action directly AND via call_artifact_tool
    const readStatusCall = await mcpRpc(readToken, "tools/call", {
      name: "app.quick-notes.getStatus",
      arguments: { filter: "mcp-read" },
    });
    expect(readStatusCall.result?.isError).toBeUndefined();
    const readStatusContent = (readStatusCall.result?.content ?? []) as Array<{ text: string }>;
    const readStatusPayload = JSON.parse(readStatusContent[0]?.text ?? "{}") as {
      ok: boolean;
      result: { count: number; filter: string };
    };
    expect(readStatusPayload.ok).toBe(true);
    expect(readStatusPayload.result.count).toBe(2);
    expect(readStatusPayload.result.filter).toBe("mcp-read");

    // Read-only token MUST be blocked from invoking non-readOnly write action
    const readWriteAttempt = await mcpRpc(readToken, "tools/call", {
      name: "app.quick-notes.addNote",
      arguments: { text: "should fail" },
    });
    expect(readWriteAttempt.result?.isError).toBe(true);

    // Write-scoped token sees and invokes both read and write actions
    const writeList = await mcpRpc(writeToken, "tools/list");
    const writeToolNames = ((writeList.result?.tools ?? []) as Array<{ name: string }>).map(
      (t) => t.name,
    );
    expect(writeToolNames).toContain("app.quick-notes.addNote");

    const writeCall = await mcpRpc(writeToken, "tools/call", {
      name: "app.quick-notes.addNote",
      arguments: { text: "hello from external MCP client", tag: "mcp" },
    });
    expect(writeCall.result?.isError).toBeUndefined();
    const writeContent = (writeCall.result?.content ?? []) as Array<{ text: string }>;
    const writePayload = JSON.parse(writeContent[0]?.text ?? "{}") as {
      ok: boolean;
      result: { text: string };
    };
    expect(writePayload.ok).toBe(true);
    expect(writePayload.result.text).toBe("hello from external MCP client");

    // Also verify `list_artifact_tools` and `call_artifact_tool` meta-tools on /mcp
    const metaList = await mcpRpc(writeToken, "tools/call", {
      name: "list_artifact_tools",
      arguments: { slug: "quick-notes" },
    });
    const metaListContent = (metaList.result?.content ?? []) as Array<{ text: string }>;
    const metaListParsed = JSON.parse(metaListContent[0]?.text ?? "[]") as Array<{
      toolName: string;
    }>;
    expect(metaListParsed.map((t) => t.toolName).sort()).toEqual([
      "app.quick-notes.addNote",
      "app.quick-notes.getStatus",
    ]);

    const metaCall = await mcpRpc(writeToken, "tools/call", {
      name: "call_artifact_tool",
      arguments: { slug: "quick-notes", action: "getStatus" },
    });
    const metaCallContent = (metaCall.result?.content ?? []) as Array<{ text: string }>;
    const metaCallParsed = JSON.parse(metaCallContent[0]?.text ?? "{}") as {
      ok: boolean;
      result: { count: number };
    };
    expect(metaCallParsed.ok).toBe(true);
    expect(metaCallParsed.result.count).toBe(3);
  });

  it("reconciles manifest triggers idempotently across create/patch/archive/delete and executes crons & webhooks at 0 LLM tokens", async () => {
    // 0. Manifest validator rejects invalid / duplicate trigger keys
    const badTriggers = validateArtifactDraft(
      {
        entry: "app.js",
        runtimeVersion: "1",
        title: "Bad Triggers",
        triggers: {
          crons: [
            { key: "dup", schedule: "*/5 * * * *", action: "sync" },
            { key: "dup", schedule: "0 * * * *", action: "sync" },
            { key: "../bad", schedule: "", action: "123invalid" },
          ],
        },
        permissions: { stateScopes: ["personal"], datasets: [], actions: [] },
      },
      { "app.js": MINIMAL_APP_JS },
    );
    expect(badTriggers.ok).toBe(false);
    if (!badTriggers.ok) {
      expect(badTriggers.issues.some((i) => i.message.includes("Duplicate cron trigger key"))).toBe(
        true,
      );
    }

    await withState(async (open) => {
      const domain = open();

      const serverJs = `
export async function runSync(args) {
  const rec = await kiko.artifact.db.put("runs", {
    data: { kind: "cron", source: args.source || "scheduled", ts: Date.now() },
  });
  return { recorded: rec.record.id, source: args.source || "scheduled" };
}

export async function onWebhook(args) {
  const rec = await kiko.artifact.db.put("events", {
    data: { kind: "webhook", event: args.event || "unknown", value: args.value || 0 },
  });
  return { stored: rec.record.id };
}

export async function runDigest(args) {
  return { ok: true, mode: args.mode || "daily" };
}
`;

      // 1. Create artifact with 1 cron + 1 webhook via executeArtifactCommand (auto-reconciles)
      const created = (await domain.runPromise(
        executeArtifactCommand({
          op: "create",
          title: "Metrics Collector",
          manifest: {
            slug: "metrics",
            triggers: {
              crons: [
                {
                  key: "sync",
                  schedule: "*/15 * * * *",
                  action: "runSync",
                  input: { source: "cron-v1" },
                },
              ],
              webhooks: [
                { key: "ingest", action: "onWebhook", description: "Ingest metric events" },
              ],
            },
          },
          files: { "app.js": MINIMAL_APP_JS, "server.js": serverJs },
        }),
      )) as { ok: true; artifact: { id: string } };
      expect(created.ok).toBe(true);
      const artId = created.artifact.id;

      const [routines1, hooks1, bindings1] = await domain.runPromise(
        Effect.all([
          Routines.use((r) => r.list()),
          Webhooks.use((w) => w.listHooks()),
          ArtifactLiveStore.use((l) => l.listBindings(artId)),
        ]),
      );
      const cronRoutineId = `artcron:${artId}:sync`;
      const hookId = `artwh_${artId}_ingest`;
      expect(routines1.filter((r) => r.id === cronRoutineId)).toHaveLength(1);
      expect(routines1.find((r) => r.id === cronRoutineId)?.enabled).toBe(true);
      expect(hooks1.filter((w) => w.id === hookId)).toHaveLength(1);
      expect(hooks1.find((w) => w.id === hookId)?.enabled).toBe(true);
      expect(bindings1).toHaveLength(2);
      const originalSecretName = hooks1.find((w) => w.id === hookId)!.secretName;

      // 2. Idempotent re-reconciliation: exact same IDs, same secretName, zero duplicates/removals
      const idem = await domain.runPromise(reconcileArtifactTriggers(artId));
      expect(idem.crons).toHaveLength(1);
      expect(idem.webhooks).toHaveLength(1);
      expect(idem.webhooks[0]?.secretName).toBe(originalSecretName);
      expect(idem.removedRoutines).toEqual([]);
      expect(idem.removedWebhooks).toEqual([]);
      expect(idem.removedBindings).toEqual([]);

      // 3. Execute managed cron -> runs server.js directly at 0 LLM tokens!
      const cronExec = await domain.runPromise(Routines.use((r) => r.execute(cronRoutineId, true)));
      expect(cronExec.ran).toBe(true);
      expect(cronExec.wokeModel).toBe(false);

      const cronRows = await domain.runPromise(
        ArtifactLiveStore.use((l) => l.dbQuery(artId, "runs")),
      );
      expect(cronRows.total).toBe(1);
      const firstCronRow = cronRows.items[0]?.data as { source?: string } | undefined;
      expect(firstCronRow?.source).toBe("cron-v1");

      // 4. Execute managed webhook -> runs server.js directly at 0 LLM tokens!
      const hookRecord = hooks1.find((w) => w.id === hookId)!;
      const hookSecret = await domain.runPromise(Vault.use((v) => v.resolve(originalSecretName)));
      expect(hookSecret).toBeTruthy();
      const delivery = await domain.runPromise(
        Webhooks.use((w) =>
          w.enqueue({
            hookId,
            deliveryId: "deliv-1",
            token: hookSecret!,
            headers: { "content-type": "application/json" },
            rawBody: new TextEncoder().encode(JSON.stringify({ event: "order.paid", value: 42 })),
            payload: { event: "order.paid", value: 42 },
            verifiedAtEdge: false,
          }),
        ),
      );
      expect(delivery.accepted).toBe(true);
      await domain.runPromise(
        Webhooks.use((w) =>
          w.processQueued({
            hookId,
            deliveryId: "deliv-1",
            headers: { "content-type": "application/json" },
            payload: { event: "order.paid", value: 42 },
            filterPlugin: hookRecord.filterScript ?? undefined,
          }),
        ),
      );

      const webhookRows = await domain.runPromise(
        ArtifactLiveStore.use((l) => l.dbQuery(artId, "events")),
      );
      expect(webhookRows.total).toBe(1);
      expect(webhookRows.items[0]?.data as { event: string; value: number }).toMatchObject({
        event: "order.paid",
        value: 42,
      });

      // 5. Patch artifact: update `sync` schedule, add `digest` cron, replace webhook `ingest` with `alerts`
      const patched = (await domain.runPromise(
        executeArtifactCommand({
          op: "patch",
          artifactId: artId,
          ops: [],
          manifestPatch: {
            triggers: {
              crons: [
                {
                  key: "sync",
                  schedule: "0 * * * *",
                  action: "runSync",
                  input: { source: "cron-v2" },
                },
                {
                  key: "digest",
                  schedule: "0 9 * * *",
                  action: "runDigest",
                  input: { mode: "morning" },
                },
              ],
              webhooks: [{ key: "alerts", action: "onWebhook", description: "Alerts webhook" }],
            },
          },
        }),
      )) as { ok: boolean };
      expect(patched.ok).toBe(true);

      const [routines2, hooks2, bindings2] = await domain.runPromise(
        Effect.all([
          Routines.use((r) => r.list()),
          Webhooks.use((w) => w.listHooks()),
          ArtifactLiveStore.use((l) => l.listBindings(artId)),
        ]),
      );
      expect(routines2.find((r) => r.id === `artcron:${artId}:sync`)?.schedule).toBe("0 * * * *");
      expect(routines2.find((r) => r.id === `artcron:${artId}:digest`)?.enabled).toBe(true);
      expect(hooks2.find((w) => w.id === `artwh_${artId}_ingest`)).toBeUndefined();
      expect(hooks2.find((w) => w.id === `artwh_${artId}_alerts`)?.enabled).toBe(true);
      expect(bindings2).toHaveLength(3);

      // 6. Archive artifact -> disables managed routines (cancels alarms), webhooks, and bindings
      await domain.runPromise(
        executeArtifactCommand({ op: "setLifecycle", artifactId: artId, lifecycle: "archived" }),
      );
      const [routinesArch, hooksArch, bindingsArch] = await domain.runPromise(
        Effect.all([
          Routines.use((r) => r.list()),
          Webhooks.use((w) => w.listHooks()),
          ArtifactLiveStore.use((l) => l.listBindings(artId)),
        ]),
      );
      for (const r of routinesArch.filter((x) => x.id.startsWith(`artcron:${artId}:`))) {
        expect(r.enabled).toBe(false);
        expect(r.schedulerJobId).toBeNull();
      }
      for (const w of hooksArch.filter((x) => x.id.startsWith(`artwh_${artId}_`))) {
        expect(w.enabled).toBe(false);
      }
      for (const b of bindingsArch) {
        expect(b.enabled).toBe(false);
        expect(b.pausedReason).toBe("artifact_archived");
      }

      // 7. Delete artifact -> deletes all managed routines, webhooks, and bindings
      await domain.runPromise(
        executeArtifactCommand({ op: "setLifecycle", artifactId: artId, lifecycle: "deleted" }),
      );
      const [routinesDel, hooksDel, bindingsDel] = await domain.runPromise(
        Effect.all([
          Routines.use((r) => r.list()),
          Webhooks.use((w) => w.listHooks()),
          ArtifactLiveStore.use((l) => l.listBindings(artId)),
        ]),
      );
      expect(routinesDel.filter((x) => x.id.startsWith(`artcron:${artId}:`))).toHaveLength(0);
      expect(hooksDel.filter((x) => x.id.startsWith(`artwh_${artId}_`))).toHaveLength(0);
      expect(bindingsDel).toHaveLength(0);
    });
  });

  it("round-trips .tockapp.zip export/import/fork without leaking secrets or user data, detects missingRequirements, and rejects zip-slip", async () => {
    const owner = `phase4-bundle-${crypto.randomUUID()}@test`;
    const SECRET_VALUE = "sk_live_DO_NOT_EXPORT_SECRET_987654321";
    const PRIVATE_STATE_VALUE = "private_owner_note_never_export_xyz";
    const PRIVATE_DB_ROW = "private_customer_ssn_never_export_abc";

    const serverJs = `
export async function initSchema() {
  await kiko.artifact.migrate([
    "CREATE TABLE IF NOT EXISTS {{items}} (id TEXT PRIMARY KEY, label TEXT NOT NULL)",
  ]);
  await kiko.artifact.sql("INSERT OR REPLACE INTO {{items}} (id, label) VALUES (?, ?)", ["row1", "${PRIVATE_DB_ROW}"]);
  return { ok: true };
}

export async function syncExternal() {
  // References declared requirements without embedding real credentials
  const keyTemplate = "{{secret:STRIPE_API_KEY}}";
  if (false) {
    await kiko.callMcp("linear", "list_issues", {});
  }
  return { keyTemplate };
}
`;

    // 1. Seed vault secret, create artifact with triggers + requirements + private state + SQL table + rows
    const stub = testEnv.TOCK_DO.get(
      testEnv.TOCK_DO.idFromName(owner),
    ) as DurableObjectStub<TockDO>;
    await stub.setSecret("STRIPE_API_KEY", SECRET_VALUE, "Stripe key");

    const createRes = await SELF.fetch("https://kiko.local/api/artifacts", {
      method: "POST",
      headers: { "content-type": "application/json", "x-kiko-owner": owner },
      body: JSON.stringify({
        title: "Revenue Tracker",
        description: "Portable revenue tracker Mini-App",
        manifest: {
          slug: "revenue-tracker",
          triggers: {
            crons: [{ key: "hourly", schedule: "0 * * * *", action: "syncExternal" }],
            webhooks: [{ key: "stripe", action: "syncExternal", description: "Stripe events" }],
          },
          requirements: {
            mcpServers: ["linear", "github"],
            secrets: ["STRIPE_API_KEY", "SLACK_WEBHOOK_SECRET"],
          },
        },
        files: {
          "app.js": MINIMAL_APP_JS,
          "server.js": serverJs,
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { ok: true; artifact: { id: string } };
    const sourceId = created.artifact.id;

    // Seed private personal state, private collection DB row, and SQL table with private row
    await SELF.fetch(`https://kiko.local/api/artifacts/${sourceId}/state/personal`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-kiko-owner": owner },
      body: JSON.stringify({ value: { secretNote: PRIVATE_STATE_VALUE } }),
    });
    await SELF.fetch(`https://kiko.local/api/artifacts/${sourceId}/db/customers`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-kiko-owner": owner },
      body: JSON.stringify({ id: "c1", data: { ssn: PRIVATE_DB_ROW } }),
    });
    const initRes = await SELF.fetch(
      `https://kiko.local/api/artifacts/${sourceId}/actions/initSchema`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-kiko-owner": owner },
        body: JSON.stringify({ requestId: "init-1" }),
      },
    );
    expect(initRes.status).toBe(200);

    // 2. Export via HTTP GET /api/artifacts/:id/export.tockapp.zip?includeSchemaMigrations=true
    const exportRes = await SELF.fetch(
      `https://kiko.local/api/artifacts/${sourceId}/export.tockapp.zip?includeSchemaMigrations=true`,
      { headers: { "x-kiko-owner": owner } },
    );
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get("content-type")).toBe("application/zip");
    expect(exportRes.headers.get("content-disposition")).toContain("revenue-tracker.tockapp.zip");

    const zipBytes = new Uint8Array(await exportRes.arrayBuffer());
    expect(zipBytes.byteLength).toBeGreaterThan(50);

    // 3. Inspect raw ZIP entries and verify ZERO secret or private state leakage!
    const rawZipAscii = new TextDecoder("latin1").decode(zipBytes);
    expect(rawZipAscii).not.toContain(SECRET_VALUE);
    expect(rawZipAscii).not.toContain(PRIVATE_STATE_VALUE);

    const unzipped = await Effect.runPromise(
      unzipFiltered(zipBytes, { maxTotalBytes: 2 * 1024 * 1024 }),
    );
    expect(Object.keys(unzipped).sort()).toEqual([
      "files/app.js",
      "files/server.js",
      "tockapp.json",
    ]);

    const manifestJson = JSON.parse(new TextDecoder().decode(unzipped["tockapp.json"])) as {
      format: string;
      version: number;
      title: string;
      triggers: { crons?: unknown[]; webhooks?: unknown[] };
      requirements: { mcpServers: string[]; secrets: string[] };
      schemaMigrations?: { statements: string[] };
    };
    expect(manifestJson.format).toBe("tockapp.v1");
    expect(manifestJson.version).toBe(1);
    expect(manifestJson.title).toBe("Revenue Tracker");
    expect(manifestJson.triggers.crons).toHaveLength(1);
    expect(manifestJson.triggers.webhooks).toHaveLength(1);
    expect(manifestJson.requirements.mcpServers).toEqual(["github", "linear"]);
    expect(manifestJson.requirements.secrets).toEqual(["SLACK_WEBHOOK_SECRET", "STRIPE_API_KEY"]);
    expect(manifestJson.schemaMigrations?.statements.some((s) => s.includes("{{items}}"))).toBe(
      true,
    );

    // Verify neither tockapp.json nor any file leaked the actual vault secret or personal state
    for (const [entryName, entryBytes] of Object.entries(unzipped)) {
      const content = new TextDecoder().decode(entryBytes);
      expect(content).not.toContain(SECRET_VALUE);
      expect(content).not.toContain(PRIVATE_STATE_VALUE);
      if (entryName === "tockapp.json") {
        expect(content).not.toContain(PRIVATE_DB_ROW);
      }
    }

    // 4. Import / Fork via HTTP POST /api/artifacts/import (binary upload, default paused triggers)
    const importRes = await SELF.fetch(
      `https://kiko.local/api/artifacts/import?title=${encodeURIComponent("Revenue Tracker Fork")}&forkFrom=${encodeURIComponent(sourceId)}`,
      {
        method: "POST",
        headers: { "content-type": "application/zip", "x-kiko-owner": owner },
        body: zipBytes,
      },
    );
    expect(importRes.status).toBe(201);
    const imported = (await importRes.json()) as {
      ok: true;
      artifact: { id: string; title: string };
      revision: { files: Record<string, string> };
      triggers: {
        crons: Array<{ enabled: boolean }>;
        webhooks: Array<{ enabled: boolean }>;
      };
      missingRequirements: { mcpServers: string[]; secrets: string[] };
    };
    expect(imported.ok).toBe(true);
    expect(imported.artifact.id).not.toBe(sourceId);
    expect(imported.artifact.title).toBe("Revenue Tracker Fork");
    expect(Object.keys(imported.revision.files).sort()).toEqual(["app.js", "server.js"]);
    // Default import keeps bundled triggers paused until activated!
    expect(imported.triggers.crons[0]?.enabled).toBe(false);
    expect(imported.triggers.webhooks[0]?.enabled).toBe(false);
    // STRIPE_API_KEY is in Vault -> not missing; SLACK_WEBHOOK_SECRET is missing; both MCP servers are missing
    expect(imported.missingRequirements.secrets).toEqual(["SLACK_WEBHOOK_SECRET"]);
    expect(imported.missingRequirements.mcpServers).toEqual(["github", "linear"]);

    // Verify schema migration created the forked artifact's own empty {{items}} table!
    await runInDurableObject(stub, async (_instance, state) => {
      const domain = makeDomainRuntime(testSeed({ ctx: state, env: testEnv }));
      const { sql } = await domain.runPromise(DoStorage.use((s) => Effect.succeed(s)));
      const { artifactTablePrefix } = await import("../src/storage/ArtifactSql.js");
      const forkedPrefix = artifactTablePrefix(imported.artifact.id);
      const tables = sql
        .exec<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
          `${forkedPrefix}items`,
        )
        .toArray();
      expect(tables).toHaveLength(1);
      // Forked table must have ZERO rows from source!
      const rowCount = sql
        .exec<{ c: number }>(`SELECT COUNT(*) AS c FROM "${forkedPrefix}items"`)
        .one();
      expect(Number(rowCount.c)).toBe(0);
    });

    // 5. Connect "linear" MCP server, then round-trip via RPC artifact.exportBundle + artifact.importBundle (with activateTriggers: true)
    const rpc = await connect(owner);
    await rpc.call("mcp.upsert", { name: "linear", url: "https://linear.example.com/mcp" });
    const rpcExport = (await rpc.call("artifact.exportBundle", { artifactId: sourceId })) as {
      ok: true;
      contentBase64: string;
      filename: string;
    };
    expect(rpcExport.ok).toBe(true);
    expect(base64ToBytes(rpcExport.contentBase64).byteLength).toBeGreaterThan(50);

    const rpcImport = (await rpc.call("artifact.importBundle", {
      contentBase64: rpcExport.contentBase64,
      title: "Active Imported App",
      activateTriggers: true,
    })) as {
      ok: true;
      artifact: { id: string };
      triggers: { crons: Array<{ enabled: boolean }>; webhooks: Array<{ enabled: boolean }> };
      missingRequirements: { mcpServers: string[]; secrets: string[] };
    };
    expect(rpcImport.ok).toBe(true);
    expect(rpcImport.artifact.id).not.toBe(sourceId);
    expect(rpcImport.triggers.crons[0]?.enabled).toBe(true);
    expect(rpcImport.triggers.webhooks[0]?.enabled).toBe(true);
    // "linear" is now connected, so only "github" remains missing!
    expect(rpcImport.missingRequirements.mcpServers).toEqual(["github"]);
    expect(rpcImport.missingRequirements.secrets).toEqual(["SLACK_WEBHOOK_SECRET"]);
    await rpc.close();

    // 6. Zip-slip, unexpected entry, and invalid artifact validation rejection
    const validManifest = JSON.stringify({
      format: "tockapp.v1",
      version: 1,
      exportedAt: new Date().toISOString(),
      title: "Evil Bundle",
      description: "",
      entry: "app.js",
      layout: "auto",
      runtimeVersion: "1",
      manifest: {
        entry: "app.js",
        runtimeVersion: "1",
        title: "Evil Bundle",
        permissions: { stateScopes: ["personal"], datasets: [], actions: [] },
      },
      triggers: {},
      requirements: { mcpServers: [], secrets: [] },
    });

    // Helper to patch a placeholder filename inside a raw ZIP archive (local header + central dir)
    // so we can test hostile absolute paths that Effect's own Zip.encode() refuses to emit.
    const patchZipFilename = (zip: Uint8Array, from: string, to: string): Uint8Array => {
      expect(from.length).toBe(to.length);
      const out = new Uint8Array(zip);
      const fromBytes = new TextEncoder().encode(from);
      const toBytes = new TextEncoder().encode(to);
      for (let i = 0; i <= out.length - fromBytes.length; i += 1) {
        let match = true;
        for (let j = 0; j < fromBytes.length; j += 1) {
          if (out[i + j] !== fromBytes[j]) {
            match = false;
            break;
          }
        }
        if (match) {
          out.set(toBytes, i);
          i += fromBytes.length - 1;
        }
      }
      return out;
    };

    const zipSlipCases: Array<{
      name: string;
      build: () => Promise<Uint8Array>;
      expectedCode: string;
    }> = [
      {
        name: "parent traversal at root",
        build: () =>
          Effect.runPromise(zipEntries({ "tockapp.json": validManifest, "../pwn.js": "alert(1)" })),
        expectedCode: "zip_slip",
      },
      {
        name: "parent traversal inside files/",
        build: () =>
          Effect.runPromise(
            zipEntries({ "tockapp.json": validManifest, "files/../../escape.js": "alert(1)" }),
          ),
        expectedCode: "zip_slip",
      },
      {
        name: "absolute path patched into raw ZIP",
        build: async () =>
          patchZipFilename(
            await Effect.runPromise(
              zipEntries({ "tockapp.json": validManifest, "xetc/passwd": "root:x:0:0" }),
            ),
            "xetc/passwd",
            "/etc/passwd",
          ),
        expectedCode: "zip_slip",
      },
      {
        name: "backslash traversal",
        build: async () =>
          patchZipFilename(
            await Effect.runPromise(
              zipEntries({ "tockapp.json": validManifest, "files/xx/evil.js": "alert(1)" }),
            ),
            "files/xx/evil.js",
            "files\\..\\evil.js",
          ),
        expectedCode: "zip_slip",
      },
      {
        name: "unexpected non-files entry",
        build: () =>
          Effect.runPromise(
            zipEntries({
              "tockapp.json": validManifest,
              "extra.txt": "nope",
              "files/app.js": MINIMAL_APP_JS,
            }),
          ),
        expectedCode: "invalid_entry_path",
      },
      {
        name: "CSP-violating app.js rejected by artifact-validator",
        build: () =>
          Effect.runPromise(
            zipEntries({
              "tockapp.json": validManifest,
              "files/app.js": `import { html } from "@tock/runtime"\nexport default function App() { fetch("https://evil.example"); return html\`<div>x</div>\` }`,
            }),
          ),
        expectedCode: "validation_failed",
      },
    ];

    for (const tc of zipSlipCases) {
      const evilZip = await tc.build();
      // Test via HTTP POST /api/artifacts/import (both binary and JSON)
      const res = await SELF.fetch("https://kiko.local/api/artifacts/import", {
        method: "POST",
        headers: { "content-type": "application/json", "x-kiko-owner": owner },
        body: JSON.stringify({ contentBase64: bytesToBase64(evilZip) }),
      });
      expect(res.status, tc.name).toBe(400);
      const body = (await res.json()) as { ok: false; error: string };
      expect(body.ok, tc.name).toBe(false);
      expect(body.error, tc.name).toContain(tc.expectedCode);

      // Also verify typed InvalidArtifactBundle directly in domain runtime
      await withState(async (open) => {
        const domain = open();
        const result = await domain.runPromise(
          importArtifactBundle(evilZip).pipe(
            Effect.map(() => ({ ok: true as const })),
            Effect.catch((err) => Effect.succeed({ ok: false as const, err })),
          ),
        );
        expect(result.ok, tc.name).toBe(false);
        if (!result.ok) {
          expect(isInvalidArtifactBundle(result.err), tc.name).toBe(true);
          if (isInvalidArtifactBundle(result.err)) {
            expect(result.err.code, tc.name).toBe(tc.expectedCode);
          }
        }
      });
    }

    // Sanity-check unit helpers directly too
    await withState(async (open) => {
      const domain = open();
      const missingExport = await domain.runPromise(exportArtifactBundle("art_does_not_exist"));
      expect(missingExport).toBeNull();
      const catalog = await domain.runPromise(
        buildArtifactToolCatalog({
          artifacts: await domain.runPromise(Artifacts.use((s) => Effect.succeed(s))),
        }),
      );
      expect(catalog).toEqual([]);
      const missingCall = await domain.runPromise(
        runArtifactServerAction(
          {
            artifacts: await domain.runPromise(Artifacts.use((s) => Effect.succeed(s))),
            artifactLive: await domain.runPromise(ArtifactLiveStore.use((s) => Effect.succeed(s))),
            djs: await domain.runPromise(Djs.use((s) => Effect.succeed(s))),
            vault: await domain.runPromise(Vault.use((s) => Effect.succeed(s))),
          },
          { toolName: "app.nope.missing" },
        ),
      );
      expect(missingCall.ok).toBe(false);
      expect(missingCall.error).toBe("artifact_tool_not_found");
    });
  });
});
