import { env, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { executeArtifactCommand } from "../src/do/artifact-ops.js";
import type { TockDO } from "../src/do/index.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import { ArtifactLiveStore } from "../src/storage/ArtifactLiveStore.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import { ensureArtifactTablesOnce } from "../src/storage/artifact-schema.js";
import { validateArtifactDraft } from "../src/storage/artifact-validator.js";
import { Vault } from "../src/storage/Vault.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

const withState = (body: (open: () => ReturnType<typeof makeDomainRuntime>) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`artifacts-fullstack-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) =>
    body(() => makeDomainRuntime(testSeed({ ctx: state, env: testEnv }))),
  );
};

describe("Tock Artifacts v2 full-stack platform", () => {
  it("validates regex literals with quotes/parens and auto-permits server.js exported actions", () => {
    const res = validateArtifactDraft(
      {
        entry: "app.js",
        runtimeVersion: "1",
        title: "Regex & Full-Stack App",
        permissions: { stateScopes: ["personal"], datasets: [], actions: [] },
      },
      {
        "app.js": `import { html } from "@tock/runtime"
import { actions, useCollection, useDomainEvent } from "@tock/artifacts"

const stripQuotes = (s) => s.replace(/['"()]/g, "").replace(/https?:\\/\\/[^\\s'"]+/g, "")

export default function App() {
  const col = useCollection("items")
  useDomainEvent(["mcp", "tasks"], () => col.refresh())
  return html\`<button onClick=\${() => actions.invoke("syncLive", { q: stripQuotes("hi") })}>Sync</button>\`
}`,
        "server.js": `export async function syncLive(args) {
  const clean = String(args.q || "").replace(/['"(]/g, "")
  return { clean }
}`,
      },
    );
    expect(res.ok).toBe(true);
  });

  it("supports scoped SQLite collections with filtering, sorting, optimistic locking, and event log", async () => {
    await withState(async (open) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "CRM Board",
            files: {
              "app.js": `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>CRM</div>\` }`,
            },
          }),
        ),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const artId = created.artifact.id;

      // Put records
      const p1 = (await domain.runPromise(
        executeArtifactCommand({
          op: "dbPut",
          artifactId: artId,
          collection: "deals",
          id: "d1",
          sortKey: "001",
          data: { title: "Acme", stage: "open", meta: { owner: "alice" } },
        }),
      )) as { ok: true; record: { id: string; version: number; data: Record<string, unknown> } };
      expect(p1.ok).toBe(true);
      expect(p1.record.version).toBe(1);

      await domain.runPromise(
        executeArtifactCommand({
          op: "dbPut",
          artifactId: artId,
          collection: "deals",
          id: "d2",
          sortKey: "002",
          data: { title: "Beta", stage: "won", meta: { owner: "bob" } },
        }),
      );

      // Query with nested dot-path filter
      const filtered = (await domain.runPromise(
        executeArtifactCommand({
          op: "dbQuery",
          artifactId: artId,
          collection: "deals",
          opts: { filter: { "meta.owner": "alice" } },
        }),
      )) as unknown as { ok: true; items: Array<{ id: string }>; total: number };
      expect(filtered.ok).toBe(true);
      expect(filtered.total).toBe(1);
      expect(filtered.items[0]?.id).toBe("d1");

      // Patch with optimistic concurrency check
      const conflict = (await domain.runPromise(
        executeArtifactCommand({
          op: "dbPatch",
          artifactId: artId,
          collection: "deals",
          id: "d1",
          patch: { stage: "closed" },
          expectedVersion: 99,
        }),
      )) as { ok: false; conflict: boolean; currentVersion: number };
      expect(conflict.ok).toBe(false);
      expect(conflict.conflict).toBe(true);
      expect(conflict.currentVersion).toBe(1);

      const patched = (await domain.runPromise(
        executeArtifactCommand({
          op: "dbPatch",
          artifactId: artId,
          collection: "deals",
          id: "d1",
          patch: { stage: "won" },
          expectedVersion: 1,
        }),
      )) as { ok: true; record: { version: number; data: { title: string; stage: string } } };
      expect(patched.ok).toBe(true);
      expect(patched.record.version).toBe(2);
      expect(patched.record.data.title).toBe("Acme");
      expect(patched.record.data.stage).toBe("won");

      // Collections list
      const cols = (await domain.runPromise(
        executeArtifactCommand({ op: "dbListCollections", artifactId: artId }),
      )) as unknown as { ok: true; collections: Array<{ collection: string; count: number }> };
      expect(cols.collections).toEqual([expect.objectContaining({ collection: "deals", count: 2 })]);

      // Delete & verify db events recorded in event log
      const del = (await domain.runPromise(
        executeArtifactCommand({ op: "dbDelete", artifactId: artId, collection: "deals", id: "d2" }),
      )) as { ok: true; deleted: boolean };
      expect(del.ok).toBe(true);
      expect(del.deleted).toBe(true);

      const evs = await domain.runPromise(ArtifactLiveStore.use((l) => l.listEventsAfter(artId, 0)));
      const dbOps = evs.events.filter((e) => e.payload.kind === "db").map((e) => e.payload.kind === "db" && e.payload.op);
      expect(dbOps).toEqual(["put", "put", "patch", "delete"]);
    });
  });

  it("executes server.js actions in QuickJS with full kiko.artifact + kiko.rpc access and Vault redaction", async () => {
    await withState(async (open) => {
      const domain = open();

      // Seed a secret into Vault to prove redaction on both results and errors
      const SECRET_VAL = "sk-super-secret-token-999999";
      await domain.runPromise(Vault.use((v) => v.set("TEST_API_KEY", SECRET_VAL, "test secret")));

      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "Live Ops Console",
            files: {
              "app.js": `import { html } from "@tock/runtime"
import { actions } from "@tock/artifacts"
export default function App() {
  return html\`<button onClick=\${() => actions.invoke("loadDashboard")}>Load</button>\`
}`,
              "server.js": `
export async function loadDashboard(args, ctx) {
  const mcpStatus = await kiko.rpc("mcp.list", {});
  const saved = await kiko.artifact.db.put("logs", { id: "latest", data: { tag: args.tag || "init", count: mcpStatus.servers.length } });
  await kiko.artifact.state.patch("personal", { lastRunBy: ctx.artifactId });
  const queried = await kiko.artifact.db.query("logs");
  return { serverCount: mcpStatus.servers.length, logCount: queried.total, savedId: saved.record.id };
}

export async function leakSecret() {
  return { leaked: "${SECRET_VAL}" };
}

export async function throwSecret() {
  throw new Error("boom ${SECRET_VAL}");
}

export async function tryBlockedRpc() {
  return await kiko.rpc("vault.setSecret", { name: "x", value: "y" });
}
`,
            },
          }),
        ),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const artId = created.artifact.id;

      // Auto-registered exported action names in manifest.permissions.actions
      expect(created.revision.manifest.permissions.actions).toEqual(
        expect.arrayContaining(["loadDashboard", "leakSecret", "throwSecret", "tryBlockedRpc"]),
      );

      const mockCallRpc = (tag: string) =>
        Effect.succeed(tag === "mcp.list" ? { servers: [{ name: "linear" }, { name: "github" }] } : {});

      // 1. Live action reading kiko.rpc, writing kiko.artifact.db & kiko.artifact.state
      const loadRes = (await domain.runPromise(
        executeArtifactCommand(
          { op: "invokeAction", artifactId: artId, actionName: "loadDashboard", requestId: "req-1", args: { tag: "v2" } },
          { callBackendRpc: mockCallRpc, getAppOrigin: () => "https://app.kiko.works" },
        ),
      )) as { ok: boolean; error?: string; result: { serverCount: number; logCount: number; savedId: string } };
      expect(loadRes, JSON.stringify(loadRes)).toMatchObject({ ok: true });
      expect(loadRes.result).toEqual({ serverCount: 2, logCount: 1, savedId: "latest" });

      // Idempotency: re-invoking same requestId returns cached result
      const replayRes = (await domain.runPromise(
        executeArtifactCommand(
          { op: "invokeAction", artifactId: artId, actionName: "loadDashboard", requestId: "req-1" },
          { callBackendRpc: () => Effect.die(new Error("should_not_rerun")) },
        ),
      )) as { ok: boolean; result: { serverCount: number } };
      expect(replayRes.ok).toBe(true);
      expect(replayRes.result.serverCount).toBe(2);

      // Hydrated `get` includes state written by server.js!
      const detail = (await domain.runPromise(
        executeArtifactCommand({ op: "get", artifactId: artId }),
      )) as { states: { personal: { value: { lastRunBy: string } } } } | null;
      expect(detail?.states.personal.value).toEqual({ lastRunBy: artId });

      // 2. Vault secret redaction on result AND error
      const leakRes = (await domain.runPromise(
        executeArtifactCommand({ op: "invokeAction", artifactId: artId, actionName: "leakSecret", requestId: "req-2" }),
      )) as { ok: boolean; result: { leaked: string } };
      expect(leakRes.ok).toBe(true);
      expect(leakRes.result.leaked).not.toContain(SECRET_VAL);

      const errRes = (await domain.runPromise(
        executeArtifactCommand({ op: "invokeAction", artifactId: artId, actionName: "throwSecret", requestId: "req-3" }),
      )) as { ok: boolean; error: string };
      expect(errRes.ok).toBe(false);
      expect(errRes.error).not.toContain(SECRET_VAL);

      // 3. Blocked RPC rejected inside server.js
      const blockedRes = (await domain.runPromise(
        executeArtifactCommand(
          { op: "invokeAction", artifactId: artId, actionName: "tryBlockedRpc", requestId: "req-4" },
          { callBackendRpc: mockCallRpc },
        ),
      )) as { ok: boolean; error: string };
      expect(blockedRes.ok).toBe(false);
      expect(blockedRes.error).toContain("backend_rpc_not_allowed");
    });
  });

  it("merges permissions in Artifacts.patch, guards deleted artifacts, and migrates existing DOs cleanly", async () => {
    await withState(async (open) => {
      const domain = open();

      // Create artifact first so tock_artifacts exists with real schema, then drop tock_artifact_records
      // and verify ensureArtifactTablesOnce recreates it on a fresh SqlStorage handle (simulating DO cold wake after deploy).
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "Patchable App",
            files: {
              "app.js": `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>v1</div>\` }`,
            },
          }),
        ),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      await domain.runPromise(
        DoStorage.use(({ sql }) =>
          Effect.sync(() => {
            sql.exec(`DROP TABLE IF EXISTS tock_artifact_records`);
            const freshHandle = { exec: sql.exec.bind(sql) } as unknown as SqlStorage;
            ensureArtifactTablesOnce(freshHandle);
            const row = sql
              .exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tock_artifact_records'`)
              .toArray()[0];
            expect(row?.name).toBe("tock_artifact_records");
          }),
        ),
      );

      // Patch adds server.js + manifest dataset — both must auto-merge into manifest.permissions!
      const patched = await domain.runPromise(
        Artifacts.use((a) =>
          a.patch({
            artifactId: created.artifact.id,
            ops: [
              { kind: "create", path: "server.js", content: `export async function ping() { return { pong: true } }` },
            ],
            manifestPatch: { datasets: [{ slot: "metrics" }] },
          }),
        ),
      );
      expect(patched.ok).toBe(true);
      if (patched.ok) {
        expect(patched.revision.manifest.permissions.actions).toContain("ping");
        expect(patched.revision.manifest.permissions.datasets).toContain("metrics");
      }

      // Undeclared state scope rejected by patchState
      const badScope = (await domain.runPromise(
        executeArtifactCommand({
          op: "patchState",
          artifactId: created.artifact.id,
          scope: "shared",
          value: { x: 1 },
        }),
      )) as { ok: false; error: string };
      expect(badScope.ok).toBe(false);
      expect(badScope.error).toBe("scope_not_permitted");

      // Deleted artifact returns null on get and artifact_not_found on state/db/actions
      await domain.runPromise(
        executeArtifactCommand({ op: "setLifecycle", artifactId: created.artifact.id, lifecycle: "deleted" }),
      );
      const afterDelete = await domain.runPromise(
        executeArtifactCommand({ op: "get", artifactId: created.artifact.id }),
      );
      expect(afterDelete).toBeNull();
      const dbAfterDelete = (await domain.runPromise(
        executeArtifactCommand({ op: "dbQuery", artifactId: created.artifact.id, collection: "items" }),
      )) as { ok: false; error: string };
      expect(dbAfterDelete.ok).toBe(false);
      expect(dbAfterDelete.error).toBe("artifact_not_found");
    });
  });
});
