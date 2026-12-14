import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { applyTriggerToArtifactBindings } from "../src/automation/artifact-living.js";
import { executeArtifactCommand } from "../src/do/artifact-ops.js";
import type { TockDO } from "../src/do/index.js";
import { DomainEvents } from "../src/platform/DomainEvents.js";
import { Djs } from "../src/runtime/Djs.js";
import { ArtifactLiveStore } from "../src/storage/ArtifactLiveStore.js";
import { Artifacts } from "../src/storage/Artifacts.js";
import { validateArtifactDraft } from "../src/storage/artifact-validator.js";
import { Vault } from "../src/storage/Vault.js";
import type { WorkerEnv } from "../src/worker-env.js";
import { makeDomainRuntime, testSeed } from "./support/domain.js";

const testEnv = env as unknown as WorkerEnv;

const withState = (body: (open: () => ReturnType<typeof makeDomainRuntime>) => Promise<void>) => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`artifacts-v25-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) =>
    body(() => makeDomainRuntime(testSeed({ ctx: state, env: testEnv }))),
  );
};

describe("Tock Artifacts v2.5 (SQL + FTS5 + Cache + Blobs + Locks + Traces + Action Triggers)", () => {
  it("validates imports of all 16 newly curated frontend packages", () => {
    const res = validateArtifactDraft(
      {
        entry: "app.js",
        runtimeVersion: "1",
        title: "Power App",
        permissions: { stateScopes: ["personal"], datasets: [], actions: [] },
      },
      {
        "app.js": `
import { html } from "@tock/runtime"
import { createTable } from "@tanstack/table-core"
import { Virtualizer } from "@tanstack/virtual-core"
import MiniSearch from "minisearch"
import Sortable from "sortablejs"
import { marked } from "marked"
import DOMPurify from "dompurify"
import katex from "katex"
import { highlight } from "sugar-high"
import { csvParse } from "d3-dsv"
import dagre from "@dagrejs/dagre"
import dayjs from "dayjs"
import { RRule } from "rrule"
import * as THREE from "three"
import JSZip from "jszip"
import QRCode from "qrcode"
import * as v from "valibot"

export default function App() {
  void [createTable, Virtualizer, MiniSearch, Sortable, marked, DOMPurify, katex, highlight, csvParse, dagre, dayjs, RRule, THREE, JSZip, QRCode, v]
  return html\`<div>ok</div>\`
}
`,
      },
    );
    expect(res.ok, JSON.stringify(res)).toBe(true);
  });

  it("blocks browser fetch()/XHR/WebSocket calls with actions.invoke guidance while allowing kiko.fetch() in server.js", () => {
    const blocked = validateArtifactDraft(
      {
        entry: "app.js",
        serverEntry: "server.js",
        runtimeVersion: "1",
        title: "Bad Browser Network",
        permissions: { stateScopes: ["personal"], datasets: [], actions: ["init"] },
      },
      {
        "app.js": `
import { html } from "@tock/runtime"
export default function App() {
  void fetch("/api/artifact/action", { method: "POST" })
  void window.fetch("https://example.com")
  void new WebSocket("wss://example.com")
  return html\`<div>bad</div>\`
}
`,
        "server.js": `export async function init() { return { ok: true } }`,
      },
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.issues.filter((i) => i.code === "invalid_permission")).toHaveLength(3);
      expect(blocked.issues[0]?.suggestion).toContain("actions.invoke");
    }

    const allowed = validateArtifactDraft(
      {
        entry: "app.js",
        serverEntry: "server.js",
        runtimeVersion: "1",
        title: "Good Full-Stack",
        permissions: { stateScopes: ["personal"], datasets: [], actions: ["init"] },
      },
      {
        "app.js": `
import { html } from "@tock/runtime"
import { actions } from "@tock/artifacts"
// fetch() in comments and "fetch()" in strings must not trigger false positives
export default function App() {
  const hint = "never call fetch() directly"
  void actions.invoke("init", { hint })
  return html\`<div>ok</div>\`
}
`,
        "server.js": `
export async function init() {
  const res = await kiko.fetch("https://api.github.com/zen")
  return { status: res.status }
}
`,
      },
    );
    expect(allowed.ok, JSON.stringify(allowed)).toBe(true);
  });

  it("runs scoped SQL migrations, JOIN/GROUP BY, FTS5 full-text search, and blocks cross-table & system SQL attacks", async () => {
    await withState(async (open) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "SQL Analytics",
            files: {
              "app.js": `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>SQL</div>\` }`,
              "server.js": `
export async function setupAndQuery() {
  const m1 = await kiko.artifact.migrate([
    \`CREATE TABLE IF NOT EXISTS {{items}} (id TEXT PRIMARY KEY, category TEXT NOT NULL, amount REAL NOT NULL, note TEXT);
     CREATE VIRTUAL TABLE IF NOT EXISTS {{items_fts}} USING fts5(id UNINDEXED, note);\`,
    \`CREATE INDEX IF NOT EXISTS {{idx_items_cat}} ON {{items}}(category);\`,
  ]);
  // Re-running migrate is a no-op
  const m2 = await kiko.artifact.migrate([
    \`CREATE TABLE IF NOT EXISTS {{items}} (id TEXT PRIMARY KEY, category TEXT NOT NULL, amount REAL NOT NULL, note TEXT);\`,
    \`CREATE INDEX IF NOT EXISTS {{idx_items_cat}} ON {{items}}(category);\`,
  ]);

  await kiko.artifact.sql("INSERT OR REPLACE INTO {{items}} (id, category, amount, note) VALUES (?, ?, ?, ?)", ["1", "infra", 120, "cloudflare workers sqlite"]);
  await kiko.artifact.sql("INSERT OR REPLACE INTO {{items}} (id, category, amount, note) VALUES (?, ?, ?, ?)", ["2", "infra", 80, "durable object cache"]);
  await kiko.artifact.sql("INSERT OR REPLACE INTO {{items}} (id, category, amount, note) VALUES (?, ?, ?, ?)", ["3", "ai", 250, "quickjs wasm runtime"]);
  await kiko.artifact.sql("INSERT INTO {{items_fts}} (id, note) VALUES (?, ?)", ["1", "cloudflare workers sqlite"]);
  await kiko.artifact.sql("INSERT INTO {{items_fts}} (id, note) VALUES (?, ?)", ["3", "quickjs wasm runtime"]);

  const totals = await kiko.artifact.sql(
    "SELECT category, SUM(amount) AS total FROM {{items}} GROUP BY category ORDER BY total DESC"
  );
  const search = await kiko.artifact.sql(
    "SELECT i.id, i.category FROM {{items}} i JOIN {{items_fts}} f ON i.id = f.id WHERE {{items_fts}} MATCH ?",
    ["sqlite"]
  );
  console.log("sql_ok", totals.rows.length);
  return { m1, m2, totals: totals.rows, search: search.rows };
}

export async function attackVault() {
  return await kiko.artifact.sql("SELECT * FROM tock_vault");
}

export async function attackSqliteMaster() {
  return await kiko.artifact.sql("SELECT name FROM sqlite_master");
}

export async function attackPragma() {
  return await kiko.artifact.sql("PRAGMA table_info({{items}})");
}

export async function attackUnscopedTable() {
  return await kiko.artifact.sql("SELECT * FROM art_00000000_other_table");
}
`,
            },
          }),
        ),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const artId = created.artifact.id;

      const res = (await domain.runPromise(
        executeArtifactCommand({ op: "invokeAction", artifactId: artId, actionName: "setupAndQuery", requestId: "sql-1" }),
      )) as unknown as {
        ok: boolean;
        result: {
          m1: { applied: number; currentVersion: number };
          m2: { applied: number; currentVersion: number };
          totals: Array<{ category: string; total: number }>;
          search: Array<{ id: string; category: string }>;
        };
        receipt: { durationMs?: number; logs?: readonly string[] };
      };
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(res.result.m1).toEqual({ applied: 2, currentVersion: 2 });
      expect(res.result.m2).toEqual({ applied: 0, currentVersion: 2 });
      expect(res.result.totals).toEqual([
        { category: "ai", total: 250 },
        { category: "infra", total: 200 },
      ]);
      expect(res.result.search).toEqual([{ id: "1", category: "infra" }]);
      expect(typeof res.receipt.durationMs).toBe("number");
      expect(res.receipt.logs).toEqual(["sql_ok 2"]);

      // Verify SQL firewall rejects all 4 attacks
      for (const actionName of ["attackVault", "attackSqliteMaster", "attackPragma", "attackUnscopedTable"]) {
        const atk = (await domain.runPromise(
          executeArtifactCommand({ op: "invokeAction", artifactId: artId, actionName, requestId: `atk-${actionName}` }),
        )) as unknown as { ok: boolean; error?: string };
        expect(atk.ok, actionName).toBe(false);
        expect(atk.error, actionName).toMatch(/sql_(?:forbidden|unscoped)/);
      }

      // Verify action logs / traces endpoint returns receipts with durationMs + logs
      const logsRes = (await domain.runPromise(
        executeArtifactCommand({ op: "listActionReceipts", artifactId: artId, limit: 10 }),
      )) as unknown as { ok: true; receipts: Array<{ actionName: string; durationMs?: number; logs?: string[] }> };
      expect(logsRes.ok).toBe(true);
      expect(logsRes.receipts.length).toBeGreaterThanOrEqual(5);
      const setupLog = logsRes.receipts.find((r) => r.actionName === "setupAndQuery");
      expect(setupLog?.logs).toEqual(["sql_ok 2"]);
      expect(typeof setupLog?.durationMs).toBe("number");
    });
  });

  it("supports TTL cache (getOrSet), scoped R2 blobs, async withLock mutex, and routine/webhook @action triggers", async () => {
    await withState(async (open) => {
      const domain = open();
      const created = await domain.runPromise(
        Artifacts.use((a) =>
          a.create({
            title: "Backend Primitives App",
            files: {
              "app.js": `import { html } from "@tock/runtime"\nexport default function App() { return html\`<div>ok</div>\` }`,
              "server.js": `
export async function testCacheAndBlobs() {
  let computed = 0;
  const v1 = await kiko.artifact.cache.getOrSet("summary", 60, async () => {
    computed += 1;
    return { n: 42 };
  });
  const v2 = await kiko.artifact.cache.getOrSet("summary", 60, async () => {
    computed += 1;
    return { n: 99 };
  });

  await kiko.artifact.blobs.put("reports/q1.csv", "a,b\\n1,2", "text/csv");
  const blob = await kiko.artifact.blobs.get("reports/q1.csv");
  const list = await kiko.artifact.blobs.list("reports/");
  await kiko.artifact.blobs.delete("reports/q1.csv");
  const afterDelete = await kiko.artifact.blobs.get("reports/q1.csv");

  const locked = await kiko.artifact.withLock("sync", async () => {
    return "lock_ok";
  });

  return { v1, v2, computed, blobContent: blob?.content, listKeys: list.map((x) => x.key), afterDelete, locked };
}

export async function onWebhookSync(args) {
  await kiko.artifact.db.put("events", { id: "hook-1", data: { received: args.input, triggerKind: args.trigger.kind } });
  console.log("webhook_synced");
  return { synced: true };
}
`,
            },
          }),
        ),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const artId = created.artifact.id;

      const res = (await domain.runPromise(
        executeArtifactCommand({ op: "invokeAction", artifactId: artId, actionName: "testCacheAndBlobs", requestId: "cb-1" }),
      )) as unknown as {
        ok: boolean;
        result: {
          v1: { n: number };
          v2: { n: number };
          computed: number;
          blobContent: string;
          listKeys: string[];
          afterDelete: null;
          locked: string;
        };
      };
      expect(res.ok, JSON.stringify(res)).toBe(true);
      expect(res.result).toEqual({
        v1: { n: 42 },
        v2: { n: 42 },
        computed: 1,
        blobContent: "a,b\n1,2",
        listKeys: ["reports/q1.csv"],
        afterDelete: null,
        locked: "lock_ok",
      });

      // Bind webhook directly to `@action:onWebhookSync` and trigger via applyTriggerToArtifactBindings
      await domain.runPromise(
        ArtifactLiveStore.use((live) =>
          live.upsertBinding({
            artifactId: artId,
            datasetSlot: "@action:onWebhookSync",
            trigger: { kind: "webhook", webhookId: "wh_test_1" },
          }),
        ),
      );

      const outcomes = await domain.runPromise(
        ArtifactLiveStore.use((live) =>
          Djs.use((djs) =>
            DomainEvents.use((events) =>
              Artifacts.use((artifacts) =>
                Vault.use((vault) =>
                  applyTriggerToArtifactBindings(
                    { live, djs, events, artifacts, vault },
                    "webhook",
                    "wh_test_1",
                    { event: "push", repo: "tock" },
                    { sourceEventId: "deliv-1" },
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]?.ok).toBe(true);
      expect(outcomes[0]?.applied).toBe(true);

      const stored = await domain.runPromise(
        ArtifactLiveStore.use((live) => live.dbGet(artId, "events", "hook-1")),
      );
      expect(stored?.data).toEqual({
        received: { event: "push", repo: "tock" },
        triggerKind: "webhook",
      });
    });
  });
});
