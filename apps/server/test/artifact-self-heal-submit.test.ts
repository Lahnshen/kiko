import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { executeArtifactCommand } from "../src/do/artifact-ops.js";
import { artifactHandlers } from "../src/do/handlers/artifacts.js";
import type { TockDO } from "../src/do/index.js";
import { handlePublicArtifactRequest } from "../src/http/artifacts.js";
import { Mcp } from "../src/mcp/Mcp.js";
import type { McpClientCapability } from "../src/platform/DoMcpClient.js";
import { createArtifactTool } from "../src/runtime/tools/artifacts.js";
import { OwnerAnswer, type KikoToolsDeps } from "../src/runtime/tools/helpers.js";
import { ArtifactLiveStore } from "../src/storage/ArtifactLiveStore.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed, type TestSeedOverrides } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

function makeFakeMcpClient(calls: Array<{ serverId: string; name: string; args: Record<string, unknown> }>) {
  const mcpConnections: Record<string, { connectionState: string }> = {};
  const manager = {
    mcpConnections,
    waitForConnections: () => Promise.resolve(),
    registerServer: (id: string) => {
      mcpConnections[id] = { connectionState: "ready" };
      return Promise.resolve();
    },
    connectToServer: (id: string) => {
      mcpConnections[id] = { connectionState: "ready" };
      return Promise.resolve({ state: "ready" });
    },
    discoverIfConnected: () => Promise.resolve({ success: true }),
    closeConnection: (id: string) => {
      delete mcpConnections[id];
      return Promise.resolve();
    },
    listTools: () => [
      { serverId: Object.keys(mcpConnections)[0] ?? "srv", name: "list_issues", description: "List issues", inputSchema: {} },
      { serverId: Object.keys(mcpConnections)[0] ?? "srv", name: "delete_issue", description: "Delete issue", inputSchema: {} },
    ],
    callTool: (req: { serverId: string; name: string; arguments: Record<string, unknown> }) => {
      calls.push({ serverId: req.serverId, name: req.name, args: req.arguments });
      return Promise.resolve({
        content: [{ type: "text", text: JSON.stringify({ ok: true, tool: req.name, args: req.arguments }) }],
      });
    },
  };
  return {
    load: () => Promise.resolve(manager),
    loaded: () => manager,
  } as unknown as McpClientCapability;
}

const withState = (
  overrides: Omit<TestSeedOverrides, "ctx" | "env">,
  body: (open: () => ReturnType<typeof makeDomainRuntime>, state: DurableObjectState) => Promise<void>,
) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`artifact-phase2-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) =>
    body(() => makeDomainRuntime(testSeed({ ctx: state, env: testEnv, ...overrides })), state),
  );
};

describe("Artifact Phase 2: Self-Healing, Public Submit Mode, and Scoped MCP Grants", () => {
  it("deduplicates _error per revision, rejects stale revisions, caps at 5, queues self-heal, and broadcasts reload on patch", async () => {
    const wakes: Array<{ sessionId: string; text: string; background?: boolean; entry?: { kind: string } }> = [];
    const announced: Array<[string, unknown]> = [];

    await withState(
      {
        events: announced,
        sessions: {
          wake: async (opts) => {
            wakes.push(opts);
            return { session: opts.sessionId, accepted: true, status: "started", operationId: `op-${wakes.length}` } as const;
          },
        },
      },
      async (open) => {
        const domain = open();

        // Create v1 artifact with a source thread so self-heal targets it cleanly
        const created = await domain.runPromise(
          Artifacts.use((a) =>
            a.create({
              title: "Broken Chart",
              sourceThreadId: "chan_self_heal",
              files: {
                "app.js": `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>v1</div>\` }`,
              },
            }),
          ),
        );
        expect(created.ok).toBe(true);
        if (!created.ok) return;
        const artId = created.artifact.id;
        const rev1 = created.revision;

        // First error on rev 1 -> accepted and queues background self-heal
        const e1 = (await domain.runPromise(
          executeArtifactCommand({
            op: "reportError",
            artifactId: artId,
            message: "TypeError: Cannot read properties of undefined (reading 'map')",
            stack: "TypeError: ...\n  at App (app.js:12:4)",
            phase: "runtime",
            source: "window.error",
            revisionId: rev1.id,
            revisionNumber: rev1.revisionNumber,
          }),
        )) as { ok: true; accepted: boolean; duplicate?: boolean; selfHealQueued?: boolean };
        expect(e1.ok).toBe(true);
        expect(e1.accepted).toBe(true);
        expect(e1.selfHealQueued).toBe(true);
        expect(wakes).toHaveLength(1);
        expect(wakes[0]?.background).toBe(true);
        expect(wakes[0]?.entry?.kind).toBe("kiko.artifact.self_heal");
        expect(wakes[0]?.text).toContain("revision #1");
        expect(wakes[0]?.text).toContain("window.error");
        expect(wakes[0]?.text).toContain("at App (app.js:12:4)");

        // Identical duplicate message on rev 1 -> deduplicated, no extra wake
        const e1Dup = (await domain.runPromise(
          executeArtifactCommand({
            op: "reportError",
            artifactId: artId,
            message: "TypeError: Cannot read properties of undefined (reading 'map')",
            phase: "runtime",
            revisionId: rev1.id,
            revisionNumber: rev1.revisionNumber,
          }),
        )) as { ok: true; accepted: boolean; duplicate?: boolean; ignored?: string };
        expect(e1Dup.accepted).toBe(false);
        expect(e1Dup.duplicate).toBe(true);
        expect(wakes).toHaveLength(1);

        // Add 4 more unique messages (total 5) -> accepted, 6th hits per-revision cap of 5
        for (let i = 2; i <= 5; i++) {
          const r = (await domain.runPromise(
            executeArtifactCommand({
              op: "reportError",
              artifactId: artId,
              message: `Unique runtime error #${i}`,
              revisionId: rev1.id,
              revisionNumber: 1,
            }),
          )) as { ok: true; accepted: boolean };
          expect(r.accepted).toBe(true);
        }
        const e6 = (await domain.runPromise(
          executeArtifactCommand({
            op: "reportError",
            artifactId: artId,
            message: "Unique runtime error #6",
            revisionId: rev1.id,
            revisionNumber: 1,
          }),
        )) as { ok: true; accepted: boolean; ignored?: string };
        expect(e6.accepted).toBe(false);
        expect(e6.ignored).toBe("revision_error_cap_reached");

        // Patch artifact to rev 2 and broadcast reload
        const patched = await domain.runPromise(
          Artifacts.use((a) =>
            a.patch({
              artifactId: artId,
              ops: [
                {
                  kind: "replace",
                  path: "app.js",
                  content: `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>v2 fixed</div>\` }`,
                },
              ],
              reason: "self-heal fix",
            }),
          ),
        );
        expect(patched.ok).toBe(true);
        if (!patched.ok) return;
        expect(patched.revision.revisionNumber).toBe(2);

        const reloadEv = await domain.runPromise(
          ArtifactLiveStore.use((live) =>
            live.broadcastReload(artId, {
              revisionId: patched.revision.id,
              revisionNumber: patched.revision.revisionNumber,
              reason: "self-heal fix",
            }),
          ),
        );
        expect(reloadEv.payload).toMatchObject({
          kind: "reload",
          revisionId: patched.revision.id,
          revisionNumber: 2,
          reason: "self-heal fix",
        });

        // Verify reload event was both logged in ArtifactLiveStore and announced over DomainEvents
        const evLog = await domain.runPromise(ArtifactLiveStore.use((l) => l.listEventsAfter(artId, 0)));
        expect(evLog.events.some((e) => e.payload.kind === "reload" && e.payload.revisionNumber === 2)).toBe(true);
        expect(
          announced.some(
            ([ev, payload]) =>
              ev === "artifact.event" &&
              (payload as { payload?: { kind?: string; revisionNumber?: number } }).payload?.kind === "reload" &&
              (payload as { payload?: { revisionNumber?: number } }).payload?.revisionNumber === 2,
          ),
        ).toBe(true);

        // Stale revision #1 error reported after rev #2 is live -> rejected with stale_revision, no wake!
        const wakesBeforeStale = wakes.length;
        const stale = (await domain.runPromise(
          executeArtifactCommand({
            op: "reportError",
            artifactId: artId,
            message: "Late error from old tab",
            revisionId: rev1.id,
            revisionNumber: 1,
          }),
        )) as { ok: true; accepted: boolean; ignored?: string };
        expect(stale.accepted).toBe(false);
        expect(stale.ignored).toBe("stale_revision");
        expect(wakes).toHaveLength(wakesBeforeStale);

        // Fresh error on rev #2 -> accepted cleanly
        const rev2Err = (await domain.runPromise(
          executeArtifactCommand({
            op: "reportError",
            artifactId: artId,
            message: "Brand new rev2 error",
            revisionId: patched.revision.id,
            revisionNumber: 2,
          }),
        )) as { ok: true; accepted: boolean };
        expect(rev2Err.accepted).toBe(true);

        // Persisted errors queryable
        const stored = await domain.runPromise(ArtifactLiveStore.use((l) => l.listErrors(artId, { limit: 20 })));
        expect(stored.length).toBe(6);
      },
    );
  });

  it("enforces public submit create-only, private receipt IDs, per-IP and per-publication 429 rate limits, and wakeAgent on/off", async () => {
    const wakes: Array<{ sessionId: string; text: string; background?: boolean; entry?: { kind: string } }> = [];

    await withState(
      {
        sessions: {
          wake: async (opts) => {
            wakes.push(opts);
            return { session: opts.sessionId, accepted: true, status: "started", operationId: `op-${wakes.length}` } as const;
          },
        },
      },
      async (open) => {
        const domain = open();

        const created = await domain.runPromise(
          Artifacts.use((a) =>
            a.create({
              title: "Public RSVP Form",
              files: {
                "app.js": `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>RSVP</div>\` }`,
              },
            }),
          ),
        );
        expect(created.ok).toBe(true);
        if (!created.ok) return;
        const artId = created.artifact.id;

        // Helper to invoke the real HTTP public router against our test domain
        const fakeStub = {
          artifactCommand: (cmd: Parameters<typeof executeArtifactCommand>[0]) =>
            domain.runPromise(executeArtifactCommand(cmd)),
        } as unknown as DurableObjectStub<TockDO>;
        const pubFetch = (urlPath: string, init?: RequestInit) => {
          const req = new Request(`https://worker.test${urlPath}`, init);
          return Effect.runPromise(handlePublicArtifactRequest(req, new URL(req.url), () => fakeStub));
        };

        // 1. Default "view" publication remains backwards-compatible and rejects POST writes
        const viewPub = (await domain.runPromise(
          executeArtifactCommand({
            op: "createPublication",
            artifactId: artId,
            refreshMode: "frozen",
            projections: [],
          }),
        )) as { ok: true; publication: { id: string; mode: string }; secret: string };
        expect(viewPub.ok).toBe(true);
        expect(viewPub.publication.mode).toBe("view");

        const blockedOnView = await pubFetch(`/a/pub/owner/${viewPub.publication.id}/db/rsvps`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-artifact-secret": viewPub.secret },
          body: JSON.stringify({ data: { name: "Blocked" } }),
        });
        expect(blockedOnView?.status).toBe(403);

        // 2. "submit" publication with wakeAgent: false -> silently accumulates without waking agent
        const silentPub = (await domain.runPromise(
          executeArtifactCommand({
            op: "createPublication",
            artifactId: artId,
            refreshMode: "frozen",
            mode: "submit",
            submitCollections: ["rsvps"],
            readCollections: ["rsvps"],
            wakeAgent: false,
            projections: [],
          }),
        )) as { ok: true; publication: { id: string; mode: string }; secret: string };
        expect(silentPub.ok).toBe(true);
        expect(silentPub.publication.mode).toBe("submit");

        // Disallowed collection rejected
        const badCol = await pubFetch(`/a/pub/owner/${silentPub.publication.id}/db/secrets`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-artifact-secret": silentPub.secret, "cf-connecting-ip": "1.1.1.1" },
          body: JSON.stringify({ data: { x: 1 } }),
        });
        expect(badCol?.status).toBe(403);

        // Visitor A submits record with explicit id
        const subA = await pubFetch(`/a/pub/owner/${silentPub.publication.id}/db/rsvps`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-artifact-secret": silentPub.secret, "cf-connecting-ip": "1.1.1.1" },
          body: JSON.stringify({ id: "guest_alice", data: { name: "Alice", guests: 2 } }),
        });
        expect(subA?.status).toBe(201);
        const bodyA = (await subA?.json()) as { ok: true; receiptId: string; record: { id: string; receiptId?: string; data: { name: string } } };
        expect(bodyA.ok).toBe(true);
        expect(bodyA.receiptId).toMatch(/^rcpt_[a-f0-9]{32}$/);
        expect(bodyA.record.id).toBe("guest_alice");

        // Visitor B cannot overwrite Visitor A's record (create-only -> 409)
        const overwrite = await pubFetch(`/a/pub/owner/${silentPub.publication.id}/db/rsvps`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-artifact-secret": silentPub.secret, "cf-connecting-ip": "2.2.2.2" },
          body: JSON.stringify({ id: "guest_alice", data: { name: "Mallory", guests: 99 } }),
        });
        expect(overwrite?.status).toBe(409);

        // Visitor B submits their own record
        const subB = await pubFetch(`/a/pub/owner/${silentPub.publication.id}/db/rsvps`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-artifact-secret": silentPub.secret, "cf-connecting-ip": "2.2.2.2" },
          body: JSON.stringify({ data: { name: "Bob", guests: 1 } }),
        });
        expect(subB?.status).toBe(201);
        const bodyB = (await subB?.json()) as { ok: true; receiptId: string; record: { id: string } };
        expect(bodyB.receiptId).toMatch(/^rcpt_[a-f0-9]{32}$/);
        expect(bodyB.receiptId).not.toBe(bodyA.receiptId);

        // wakeAgent: false -> zero LLM wakes!
        expect(wakes).toHaveLength(0);

        // Public list without receipt header strips ALL receiptIds
        const listAnon = await pubFetch(`/a/pub/owner/${silentPub.publication.id}/db/rsvps`, {
          headers: { "x-artifact-secret": silentPub.secret },
        });
        expect(listAnon?.status).toBe(200);
        const anonJson = (await listAnon?.json()) as { ok: true; items: Array<{ id: string; receiptId?: string }> };
        expect(anonJson.items).toHaveLength(2);
        for (const item of anonJson.items) {
          expect(item.receiptId).toBeUndefined();
        }

        // Public list WITH Visitor A's receipt header exposes ONLY Visitor A's receiptId, never Visitor B's
        const listAsA = await pubFetch(`/a/pub/owner/${silentPub.publication.id}/db/rsvps`, {
          headers: { "x-artifact-secret": silentPub.secret, "x-artifact-receipt": bodyA.receiptId },
        });
        const listAsAJson = (await listAsA?.json()) as { ok: true; items: Array<{ id: string; receiptId?: string }> };
        const aliceItem = listAsAJson.items.find((i) => i.id === "guest_alice");
        const bobItem = listAsAJson.items.find((i) => i.id === bodyB.record.id);
        expect(aliceItem?.receiptId).toBe(bodyA.receiptId);
        expect(bobItem?.receiptId).toBeUndefined();

        // Visitor A can GET their own record by receipt ID; invalid receipt returns 404
        const getOwn = await pubFetch(`/a/pub/owner/${silentPub.publication.id}/db/rsvps/${bodyA.receiptId}`, {
          headers: { "x-artifact-secret": silentPub.secret },
        });
        expect(getOwn?.status).toBe(200);
        const ownJson = (await getOwn?.json()) as { ok: true; record: { id: string; receiptId: string; data: { name: string } } };
        expect(ownJson.record.id).toBe("guest_alice");
        expect(ownJson.record.data.name).toBe("Alice");
        expect(ownJson.record.receiptId).toBe(bodyA.receiptId);

        const getWrong = await pubFetch(`/a/pub/owner/${silentPub.publication.id}/db/rsvps/rcpt_00000000000000000000000000000000`, {
          headers: { "x-artifact-secret": silentPub.secret },
        });
        expect(getWrong?.status).toBe(404);

        // 3. Per-IP sliding-window rate limit (10/min -> 11th returns 429 with Retry-After)
        for (let i = 0; i < 10; i++) {
          const okRes = await pubFetch(`/a/pub/owner/${silentPub.publication.id}/db/rsvps`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-artifact-secret": silentPub.secret, "cf-connecting-ip": "9.9.9.9" },
            body: JSON.stringify({ data: { seq: i } }),
          });
          expect(okRes?.status).toBe(201);
        }
        const ipLimited = await pubFetch(`/a/pub/owner/${silentPub.publication.id}/db/rsvps`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-artifact-secret": silentPub.secret, "cf-connecting-ip": "9.9.9.9" },
          body: JSON.stringify({ data: { seq: 11 } }),
        });
        expect(ipLimited?.status).toBe(429);
        expect(Number(ipLimited?.headers.get("retry-after") ?? "0")).toBeGreaterThan(0);

        // 4. Per-publication sliding-window rate limit (60/min across distinct IPs -> 61st returns 429)
        const pubLimitPub = (await domain.runPromise(
          executeArtifactCommand({
            op: "createPublication",
            artifactId: artId,
            refreshMode: "frozen",
            mode: "submit",
            submitCollections: ["votes"],
            readCollections: [],
            wakeAgent: false,
            projections: [],
          }),
        )) as { ok: true; publication: { id: string }; secret: string };

        for (let i = 0; i < 60; i++) {
          const res = await pubFetch(`/a/pub/owner/${pubLimitPub.publication.id}/db/votes`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-artifact-secret": pubLimitPub.secret,
              "cf-connecting-ip": `10.0.${Math.floor(i / 250)}.${(i % 250) + 1}`,
            },
            body: JSON.stringify({ data: { vote: i } }),
          });
          expect(res?.status).toBe(201);
        }
        const pubLimited = await pubFetch(`/a/pub/owner/${pubLimitPub.publication.id}/db/votes`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-artifact-secret": pubLimitPub.secret,
            "cf-connecting-ip": "10.9.9.9",
          },
          body: JSON.stringify({ data: { vote: 61 } }),
        });
        expect(pubLimited?.status).toBe(429);
        expect(Number(pubLimited?.headers.get("retry-after") ?? "0")).toBeGreaterThan(0);

        // 5. wakeAgent: true -> queues concise background notification turn for Yuki
        const wakingPub = (await domain.runPromise(
          executeArtifactCommand({
            op: "createPublication",
            artifactId: artId,
            refreshMode: "frozen",
            mode: "submit",
            submitCollections: ["leads"],
            readCollections: [],
            wakeAgent: true,
            projections: [],
          }),
        )) as { ok: true; publication: { id: string }; secret: string };

        const wakeSub = await pubFetch(`/a/pub/owner/${wakingPub.publication.id}/db/leads`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-artifact-secret": wakingPub.secret, "cf-connecting-ip": "3.3.3.3" },
          body: JSON.stringify({ data: { email: "lead@example.com" } }),
        });
        expect(wakeSub?.status).toBe(201);
        expect(wakes).toHaveLength(1);
        expect(wakes[0]?.entry?.kind).toBe("kiko.artifact.submit");
        expect(wakes[0]?.background).toBe(true);
        expect(wakes[0]?.text).toContain("leads");

        // 6. Public /_error endpoint works via publication secret
        const pubErr = await pubFetch(`/a/pub/owner/${wakingPub.publication.id}/_error`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-artifact-secret": wakingPub.secret },
          body: JSON.stringify({ message: "Public form render crash", phase: "render", revisionNumber: 1 }),
        });
        expect(pubErr?.status).toBe(200);
        const pubErrJson = (await pubErr?.json()) as { ok: boolean; accepted: boolean };
        expect(pubErrJson.ok).toBe(true);
        expect(pubErrJson.accepted).toBe(true);
      },
    );
  });

  it("enforces opt-in scoped MCP grants for artifact server.js (ungranted rejected, granted succeeds, revoked rejected)", async () => {
    const mcpCalls: Array<{ serverId: string; name: string; args: Record<string, unknown> }> = [];
    const fakeMcp = makeFakeMcpClient(mcpCalls);

    await withState({ mcpClient: fakeMcp }, async (open) => {
      const domain = open();

      // Register a mock MCP server in Mcp storage
      await domain.runPromise(
        Mcp.use((m) => m.upsertServer("linear", "https://mcp.linear.app/sse", undefined, "sse")),
      );

      // Create an artifact whose manifest declares allowedMcp: [{ server: "linear", tools: ["list_issues"] }]
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "Linear Triage",
            manifest: { allowedMcp: [{ server: "linear", tools: ["list_issues"] }] },
            files: {
              "app.js": `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>Triage</div>\` }`,
              "server.js": `
export async function listIssues(args) {
  return await kiko.artifact.mcp.call("linear", "list_issues", { team: args.team || "ENG" });
}
export async function deleteIssue(args) {
  return await kiko.artifact.mcp.call("linear", "delete_issue", { id: args.id });
}
export async function callUndeclared() {
  return await kiko.artifact.mcp.call("github", "list_repos", {});
}
`,
            },
          }),
        ),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const artId = created.artifact.id;
      expect(created.revision.manifest.allowedMcp).toEqual([{ server: "linear", tools: ["list_issues"] }]);

      // 1. Ungranted MCP tool call is rejected even though declared in manifest
      const ungranted = (await domain.runPromise(
        executeArtifactCommand({
          op: "invokeAction",
          artifactId: artId,
          actionName: "listIssues",
          requestId: "mcp-1",
          args: { team: "ENG" },
        }),
      )) as { ok: boolean; error?: string };
      expect(ungranted.ok).toBe(false);
      expect(ungranted.error).toContain("mcp_grant_required");
      expect(mcpCalls).toHaveLength(0);

      // 2. Owner explicitly approves grant via RPC handler
      const approved = (await domain.runPromise(
        artifactHandlers["artifact.mcpGrants.approve"]({
          artifactId: artId,
          server: "linear",
          tools: ["list_issues"],
        }),
      )) as { ok: true; grant: { server: string; tools: readonly string[] | null; revokedAt: number | null } };
      expect(approved.ok).toBe(true);
      expect(approved.grant.server).toBe("linear");
      expect(approved.grant.tools).toEqual(["list_issues"]);
      expect(approved.grant.revokedAt).toBeNull();

      // List RPC returns active grant
      const listed = await domain.runPromise(
        artifactHandlers["artifact.mcpGrants.list"]({ artifactId: artId }),
      );
      expect(listed.grants).toHaveLength(1);

      // 3. Granted tool succeeds inside QuickJS server.js!
      const grantedRes = (await domain.runPromise(
        executeArtifactCommand({
          op: "invokeAction",
          artifactId: artId,
          actionName: "listIssues",
          requestId: "mcp-2",
          args: { team: "CORE" },
        }),
      )) as { ok: boolean; result?: unknown; error?: string };
      expect(grantedRes, JSON.stringify(grantedRes)).toMatchObject({ ok: true });
      expect(mcpCalls).toHaveLength(1);
      expect(mcpCalls[0]).toMatchObject({ name: "list_issues", args: { team: "CORE" } });

      // 4. Out-of-scope tool on same server is rejected
      const wrongTool = (await domain.runPromise(
        executeArtifactCommand({
          op: "invokeAction",
          artifactId: artId,
          actionName: "deleteIssue",
          requestId: "mcp-3",
          args: { id: "ENG-1" },
        }),
      )) as { ok: boolean; error?: string };
      expect(wrongTool.ok).toBe(false);
      expect(wrongTool.error).toContain("mcp_not_declared_in_manifest");
      expect(mcpCalls).toHaveLength(1);

      // 5. Undeclared server is rejected even if a DB grant exists
      await domain.runPromise(
        artifactHandlers["artifact.mcpGrants.approve"]({ artifactId: artId, server: "github", tools: ["list_repos"] }),
      );
      const undeclared = (await domain.runPromise(
        executeArtifactCommand({
          op: "invokeAction",
          artifactId: artId,
          actionName: "callUndeclared",
          requestId: "mcp-4",
        }),
      )) as { ok: boolean; error?: string };
      expect(undeclared.ok).toBe(false);
      expect(undeclared.error).toMatch(/mcp_manifest|mcp_not_declared/);

      // 6. Untrusted/public invocation is NEVER allowed to call MCP even when granted
      const untrusted = (await domain.runPromise(
        executeArtifactCommand(
          { op: "invokeAction", artifactId: artId, actionName: "listIssues", requestId: "mcp-5" },
          { trusted: false },
        ),
      )) as { ok: boolean; error?: string };
      expect(untrusted.ok).toBe(false);
      expect(untrusted.error).toContain("untrusted");
      expect(mcpCalls).toHaveLength(1);

      // 7. Owner revokes grant via RPC handler -> subsequent call rejected
      const revoked = await domain.runPromise(
        artifactHandlers["artifact.mcpGrants.revoke"]({ artifactId: artId, server: "linear" }),
      );
      expect(revoked.revoked).toBe(true);

      const afterRevoke = (await domain.runPromise(
        executeArtifactCommand({
          op: "invokeAction",
          artifactId: artId,
          actionName: "listIssues",
          requestId: "mcp-6",
        }),
      )) as { ok: boolean; error?: string };
      expect(afterRevoke.ok).toBe(false);
      expect(afterRevoke.error).toContain("mcp_grant_required");
      expect(mcpCalls).toHaveLength(1);

      // 8. Artifact tool mcp_grant_approve blocks background sessions and requires owner OwnerAnswer approval
      const asks: unknown[] = [];
      const artifactLive = await domain.runPromise(ArtifactLiveStore.use(Effect.succeed));
      const artifactsSvc = await domain.runPromise(Artifacts.use(Effect.succeed));
      const toolDeps = {
        domain,
        artifacts: artifactsSvc,
        artifactLive,
        isBackgroundSession: (s: string) => s === "bg-sess",
        onAsk: (_s: string, _t: unknown, ask: unknown) => Effect.sync(() => void asks.push(ask)),
      } as unknown as KikoToolsDeps;
      const tool = createArtifactTool(toolDeps);

      // Background session blocked
      const bgBlocked = (await tool.execute(
        { action: "mcp_grant_approve", artifactId: artId, mcpServer: "linear", mcpTools: ["list_issues"] } as never,
        { conversationId: "bg-sess", taskId: "t1", readSignal: async () => undefined } as never,
        BACKGROUND_CONTEXT,
      )) as { isError?: boolean; output?: Array<{ text: string }> };
      expect(bgBlocked.isError).toBe(true);
      expect(bgBlocked.output?.[0]?.text).toContain("blocked during background");

      // Interactive session without answer parks on OwnerAnswer
      const parked = (await tool.execute(
        { action: "mcp_grant_approve", artifactId: artId, mcpServer: "linear", mcpTools: ["list_issues"] } as never,
        { conversationId: "owner-sess", taskId: "t2", readSignal: async () => undefined } as never,
        BACKGROUND_CONTEXT,
      )) as { kind?: string };
      expect(parked.kind).toBe("sleep");
      expect(asks).toHaveLength(1);

      // Interactive session with owner "Approve" persists grant
      const grantedByTool = (await tool.execute(
        { action: "mcp_grant_approve", artifactId: artId, mcpServer: "linear", mcpTools: ["list_issues"] } as never,
        {
          conversationId: "owner-sess",
          taskId: "t2",
          readSignal: async (sig: unknown) => (sig === OwnerAnswer ? { kind: "value", value: { answer: "Approve" } } : undefined),
        } as never,
        BACKGROUND_CONTEXT,
      )) as { output?: Array<{ text: string }> };
      expect(JSON.parse(grantedByTool.output?.[0]?.text ?? "{}")).toMatchObject({ ok: true });
    });
  });
});
