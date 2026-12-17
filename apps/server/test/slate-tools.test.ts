import { env, runInDurableObject } from "cloudflare:test";
import type { SlateApp, SlateVersionDetail } from "@kiko/protocol/slate";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import type { SlateEventSubscriptionRecord } from "../src/slate/http-types.js";
import { DoEnv } from "../src/platform/DoEnv.js";
import { DoStorage } from "../src/platform/DoStorage.js";
import {
  SLATE_DISCOVER_TOPICS,
  SlateStore,
  applySlateMigrations,
  buildSlateHtml,
  createSlateExtension,
  discoverSlate,
  slateStoreLayer,
  validateSlateBundle,
  type SlateArtifactEvent,
  type SlateToolDeps,
} from "../src/slate/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;

interface SlateTestContext {
  readonly state: DurableObjectState;
  readonly store: SlateStore["Service"];
  readonly deps: SlateToolDeps;
  readonly events: SlateArtifactEvent[];
}

async function withSlate(
  name: string,
  body: (ctx: SlateTestContext) => Promise<void>,
): Promise<void> {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`${name}-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  await runInDurableObject(stub, async (_instance, state) => {
    const runtime = ManagedRuntime.make(
      slateStoreLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              DoStorage,
              DoStorage.of({ storage: state.storage, sql: state.storage.sql }),
            ),
            Layer.succeed(
              DoEnv,
              DoEnv.of({ ...(testEnv as unknown as Env), FILES: undefined } as unknown as Env),
            ),
            SecureRandom.layerWebCrypto,
          ),
        ),
      ),
    );
    try {
      const store = runtime.runSync(SlateStore);
      const events: SlateArtifactEvent[] = [];
      const deps: SlateToolDeps = {
        store,
        domain: { runPromise: (effect) => runtime.runPromise(effect) },
        emitArtifactEvent: (event) => {
          events.push(event);
        },
        applyMigrations: (migrations) => applySlateMigrations(state.storage.sql, migrations),
        serverDeps: { onEmit: () => undefined },
      };
      await body({ state, store, deps, events });
    } finally {
      await runtime.dispose();
    }
  });
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected JSON object");
  }
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  if (typeof value !== "string") throw new Error("expected string");
  return value;
}

function asRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error("expected array");
  return value.map(asRecord);
}

async function callTool(
  deps: SlateToolDeps,
  name: string,
  args: Record<string, unknown>,
): Promise<{ readonly isError: boolean; readonly data: Record<string, unknown> }> {
  const extension = createSlateExtension(deps);
  const tool = extension.tools?.find((entry) => entry.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  const result = await tool.execute(args as never, {} as never, {} as never);
  const rawOutput: unknown = "output" in result ? result.output : undefined;
  if (!Array.isArray(rawOutput) || rawOutput.length === 0) {
    throw new Error(`tool ${name} returned no output`);
  }
  const part = asRecord(rawOutput[0]);
  if (part.type !== "text" || typeof part.text !== "string") {
    throw new Error(`tool ${name} returned non-text output`);
  }
  const parsed: unknown = JSON.parse(part.text);
  return {
    isError: "isError" in result && result.isError === true,
    data: asRecord(parsed),
  };
}

const validBriefHtml = `<!doctype html>
<html lang="en"><head><title>Weekly Brief</title></head><body>
<div class="brief">
  <header><h1>Weekly Brief</h1><p class="dek">Shipping on Friday.</p></header>
  <article class="doc" data-template="brief">
    <h2>Decision</h2>
    <p>We ship the Slate tools this week.</p>
    <p class="note">Migrations run before the first request.</p>
  </article>
  <aside class="summary"><h2>Summary</h2><ul><li>One clear takeaway.</li></ul></aside>
</div>
</body></html>`;

const fullStackAppSource = `import { createRoot } from "react-dom/client";
import { Button, Stack, Surface, style } from "@tempoxyz/ds";
import useSWR from "swr";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useRef } from "react";

const page = style({ padding: "24", gap: "16", display: "grid" });

export default function App() {
  const { data } = useSWR<{ notes: Array<{ id: string; body: string }> }>("/api/notes", async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error("failed");
    return response.json();
  });
  const rows = data?.notes ?? [];
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
  });
  return (
    <Surface {...page()}>
      <Stack gap="16">
        <h1>Notes</h1>
        <div ref={scrollRef}>
          {virtualizer.getVirtualItems().map((item) => {
            const row = rows[item.index];
            if (!row) return null;
            return <div key={row.id}>{row.body}</div>;
          })}
        </div>
        <Button>Refresh</Button>
      </Stack>
    </Surface>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
`;

const fullStackServerSource = [
  'import type { SlateServerConfig } from "@kiko/protocol/slate";',
  "export const config: SlateServerConfig = { hosts: [] };",
  "export const migrations = [",
  '  "CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)",',
  "];",
  'export const events = [{ name: "note.created", description: "A note was created." }];',
  "export const tools = [",
  '  { name: "add_note", description: "Add a note.", inputSchema: { type: "object", properties: {} } },',
  '  { name: "list_notes", description: "List notes.", readOnly: true, inputSchema: { type: "object", properties: {} } },',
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
  "  return Response.json({ ok: true, id: body.id }, { status: 201 });",
  "});",
  "export default {",
  "  async fetch(req) {",
  "    return router.handle(req);",
  "  },",
  "  tools: {",
  "    async add_note(args, env) {",
  '      if (!args || typeof args.id !== "string" || typeof args.body !== "string") {',
  '        return { ok: false, error: "invalid_args" };',
  "      }",
  "      await env.sql(sql`INSERT INTO notes (id, body) VALUES (${args.id}, ${args.body})`);",
  "      return { ok: true, id: args.id };",
  "    },",
  "    async list_notes(_args, env) {",
  "      const result = await env.sql`SELECT id, body FROM notes ORDER BY id`;",
  "      return { notes: result.rows };",
  "    },",
  "  },",
  "};",
].join("\n");

const simpleProductApp = (label: string): string => `import { Button, Stack } from "@tempoxyz/ds";

export default function App() {
  return <Stack gap="16"><Button>${label}</Button></Stack>;
}
`;

const simpleProductServer = [
  "export const config = { hosts: [] };",
  'export const migrations = ["CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)"];',
  "export default {",
  '  async fetch() {',
  '    return Response.json({ ok: true });',
  "  },",
  "};",
].join("\n");

const LAZY_PACKS = [
  { specifier: "@tanstack/react-virtual", file: "packs/tanstack-react-virtual.js" },
  { specifier: "@tanstack/react-table", file: "packs/tanstack-react-table.js" },
  { specifier: "@tanstack/react-query", file: "packs/tanstack-react-query.js" },
  { specifier: "dayjs", file: "packs/dayjs.js" },
  { specifier: "@dnd-kit/core", file: "packs/dnd-kit-core.js" },
  { specifier: "@dnd-kit/sortable", file: "packs/dnd-kit-sortable.js" },
  { specifier: "@dnd-kit/utilities", file: "packs/dnd-kit-utilities.js" },
  { specifier: "zod", file: "packs/zod.js" },
  { specifier: "marked", file: "packs/marked.js" },
  { specifier: "dompurify", file: "packs/dompurify.js" },
  { specifier: "minisearch", file: "packs/minisearch.js" },
  { specifier: "d3-dsv", file: "packs/d3-dsv.js" },
  { specifier: "swr", file: "packs/swr.js" },
  { specifier: "idb-keyval", file: "packs/idb-keyval.js" },
  { specifier: "zustand", file: "packs/zustand.js" },
  { specifier: "immer", file: "packs/immer.js" },
  { specifier: "fractional-indexing", file: "packs/fractional-indexing.js" },
  { specifier: "es-toolkit", file: "packs/es-toolkit.js" },
  { specifier: "nanoid", file: "packs/nanoid.js" },
  { specifier: "motion/mini", file: "packs/motion-mini.js" },
  { specifier: "react-resizable-panels", file: "packs/react-resizable-panels.js" },
  { specifier: "cmdk", file: "packs/cmdk.js" },
  { specifier: "react-hook-form", file: "packs/react-hook-form.js" },
  { specifier: "hotkeys-js", file: "packs/hotkeys-js.js" },
  { specifier: "fflate", file: "packs/fflate.js" },
  { specifier: "diff", file: "packs/diff.js" },
] as const;

describe("slate_discover", () => {
  it("returns clean docs for every discover topic", async () => {
    await withSlate("slate-discover", async ({ deps }) => {
      const expected: Record<(typeof SLATE_DISCOVER_TOPICS)[number], readonly string[]> = {
        index: ["document", "product", "env.router()", "26 lazy utility packs"],
        document: ["data-template", "Headings stop at h3", "figcaption"],
        product: ["@tempoxyz/ds", "swr", "@tanstack/react-virtual", "style({...})"],
        server: ["env.router()", "sql", "env.fetch", "env.secret", "tools", "prompts", "events", "cron"],
        packs: LAZY_PACKS.map((pack) => pack.specifier),
      };
      for (const topic of SLATE_DISCOVER_TOPICS) {
        const called = await callTool(deps, "slate_discover", { topic });
        expect(called.isError).toBe(false);
        expect(called.data.ok).toBe(true);
        expect(called.data.topic).toBe(topic);
        expect(called.data.topics).toEqual([...SLATE_DISCOVER_TOPICS]);
        const guide = asString(called.data.guide);
        for (const needle of expected[topic]) {
          expect(guide, `${topic} guide missing ${needle}`).toContain(needle);
        }
        const direct = discoverSlate(topic);
        expect(direct.ok).toBe(true);
        expect(direct.guide).toBe(guide);
      }
    });
  });
});

describe("slate_publish validation", () => {
  it("rejects bad Document HTML with exact line and rule diagnostics", async () => {
    await withSlate("slate-publish-doc-bad", async ({ deps, events }) => {
      const html = [
        '<article class="doc" data-template="brief">',
        "  <h1>Bad</h1>",
        '  <div class="card">Card</div>',
        "</article>",
      ].join("\n");
      const result = await callTool(deps, "slate_publish", {
        title: "Bad Brief",
        surface: "document",
        files: { "index.html": html },
      });
      expect(result.isError).toBe(true);
      expect(Object.keys(result.data).sort()).toEqual(["issues", "ok"]);
      expect(result.data.ok).toBe(false);
      const issues = asRecords(result.data.issues);
      expect(issues).toContainEqual(
        expect.objectContaining({
          severity: "error",
          rule: "no-ui",
          path: "index.html",
          line: 3,
        }),
      );
      expect(issues.some((issue) => issue.line === 3 && issue.rule === "no-ui")).toBe(true);
      expect(events).toEqual([]);
    });
  });

  it("rejects bad Product TSX with exact import and component diagnostics", async () => {
    await withSlate("slate-publish-product-bad", async ({ deps, events }) => {
      const appSource = [
        'import { Dialog } from "@radix-ui/react-dialog";',
        "export default function App() {",
        "  return (",
        "    <div>",
        "      <p>{String(Dialog)}</p>",
        "      <button>Raw</button>",
        "    </div>",
        "  );",
        "}",
      ].join("\n");
      const result = await callTool(deps, "slate_publish", {
        title: "Bad Product",
        surface: "product",
        files: { "app.tsx": appSource },
      });
      expect(result.isError).toBe(true);
      expect(Object.keys(result.data).sort()).toEqual(["issues", "ok"]);
      expect(result.data.ok).toBe(false);
      const issues = asRecords(result.data.issues);
      expect(issues).toContainEqual(
        expect.objectContaining({
          severity: "error",
          rule: "imports/disallowed",
          path: "app.tsx",
          line: 1,
        }),
      );
      expect(issues).toContainEqual(
        expect.objectContaining({
          severity: "error",
          rule: "tds/prefer-component",
          path: "app.tsx",
          line: 6,
        }),
      );
      expect(events).toEqual([]);
    });
  });
});

describe("slate_publish success", () => {
  it("publishes a Document brief", async () => {
    await withSlate("slate-publish-doc", async ({ deps, events }) => {
      const result = await callTool(deps, "slate_publish", {
        title: "Weekly Brief",
        description: "A clean document brief",
        surface: "document",
        files: { "index.html": validBriefHtml },
      });
      expect(result.isError).toBe(false);
      expect(result.data.ok).toBe(true);
      const app = asRecord(result.data.app);
      expect(app.surface).toBe("document");
      expect(asString(app.slug)).toMatch(/^weekly-brief-[a-z0-9]{6}$/);
      expect(app.versionNumber).toBe(1);
      expect(result.data.versionNumber).toBe(1);
      expect(result.data.url).toBe(`https://a-${asString(app.slug)}.kiko.works/`);
      expect(result.data.warnings).toEqual([]);
      expect(events).toEqual([
        {
          kind: "published",
          appId: asString(app.id),
          slug: asString(app.slug),
          versionNumber: 1,
        },
      ]);

      const read = await callTool(deps, "slate_read", {
        idOrSlug: asString(app.slug),
        file: "index.html",
        startLine: 3,
        endLine: 4,
      });
      expect(read.data).toMatchObject({
        ok: true,
        file: "index.html",
        startLine: 3,
        endLine: 4,
      });
      expect(asString(read.data.content)).toContain('<div class="brief">');
      expect(asString(read.data.content)).toContain("<h1>Weekly Brief</h1>");
    });
  });

  it("infers surface from files and publishes a CSS studio product app", async () => {
    await withSlate("slate-publish-infer-product", async ({ deps }) => {
      const result = await callTool(deps, "slate_publish", {
        title: "Studio Board",
        files: {
          "app.tsx": `import "./styles.css";
import { Button } from "@kiko/ui/headless";
export default function App() { return <main className="board"><Button>Continue</Button></main>; }`,
          "styles.css": ".board { min-height: 100vh; background: #f6f1e7; }",
        },
      });
      expect(result.isError).toBe(false);
      expect(result.data.ok).toBe(true);
      const app = asRecord(result.data.app);
      expect(app.surface).toBe("product");
      expect(asString(result.data.url)).toMatch(/^https:\/\/a-[a-z0-9-]+\.kiko\.works\/$/);
    });
  });

  it("infers document surface from index.html", async () => {
    await withSlate("slate-publish-infer-doc", async ({ deps }) => {
      const result = await callTool(deps, "slate_publish", {
        title: "Inferred Brief",
        files: { "index.html": validBriefHtml },
      });
      expect(result.isError).toBe(false);
      expect(result.data.ok).toBe(true);
      expect(asRecord(result.data.app).surface).toBe("document");
    });
  });

  it("publishes a full-stack Product app and applies migrations idempotently", async () => {
    await withSlate("slate-publish-product", async ({ deps, events, state }) => {
      const files = {
        "app.tsx": fullStackAppSource,
        "server.ts": fullStackServerSource,
      };
      const first = await callTool(deps, "slate_publish", {
        title: "Notes",
        surface: "product",
        files,
        reason: "Initial full-stack publish",
      });
      expect(first.isError).toBe(false);
      expect(first.data.ok).toBe(true);
      const app = asRecord(first.data.app);
      const slug = asString(app.slug);
      expect(app.surface).toBe("product");
      expect(slug).toMatch(/^notes-[a-z0-9]{6}$/);
      expect(app.hasServer).toBe(true);
      expect(app.activeVersionId).toBeTruthy();
      expect(first.data.versionNumber).toBe(1);
      expect(first.data.warnings).toEqual([]);
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        kind: "published",
        appId: asString(app.id),
        slug,
        versionNumber: 1,
      });
      const tables = state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes'")
        .toArray();
      expect(tables).toHaveLength(1);

      const second = await callTool(deps, "slate_publish", {
        id: asString(app.id),
        title: "Notes",
        surface: "product",
        files,
        reason: "Republish without schema change",
      });
      expect(second.data.ok).toBe(true);
      expect(second.data.versionNumber).toBe(2);
      const migrationRows = state.storage.sql
        .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _tock_migrations")
        .toArray();
      expect(migrationRows[0]?.cnt).toBe(1);
      expect(events).toHaveLength(2);
      expect(events[1]?.versionNumber).toBe(2);

      const listing = await callTool(deps, "slate_read", { idOrSlug: slug });
      expect(listing.data.ok).toBe(true);
      expect(listing.data.files).toEqual(["app.tsx", "server.ts"]);
    });
  });
});

describe("slate_verify", () => {
  it("proves idempotent migrations, route and tool smoke tests, host rejection, and returns recent errors", async () => {
    await withSlate("slate-verify", async ({ deps }) => {
      const published = await callTool(deps, "slate_publish", {
        title: "Notes API",
        surface: "product",
        files: {
          "app.tsx": fullStackAppSource,
          "server.ts": fullStackServerSource,
        },
      });
      expect(published.data.ok).toBe(true);
      const app = asRecord(published.data.app);
      const appId = asString(app.id);
      const appSlug = asString(app.slug);
      expect(appSlug).toMatch(/^notes-api-[a-z0-9]{6}$/);
      const versionId = asString(app.activeVersionId);

      const recorded = await deps.domain.runPromise(
        deps.store.recordError({
          appId,
          versionId,
          phase: "render",
          message: "boom: render failed",
          stack: "Error: boom\n    at App",
        }),
      );
      expect(recorded.message).toBe("boom: render failed");

      const verified = await callTool(deps, "slate_verify", {
        idOrSlug: appSlug,
        testRequests: [
          {
            method: "POST",
            url: "/api/notes",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: "n1", body: "First note" }),
          },
          { method: "GET", url: "/api/notes" },
        ],
        testTools: [
          { name: "add_note", args: { id: "n2", body: "Second note" } },
          { name: "list_notes", args: {} },
        ],
      });
      expect(verified.data).toMatchObject({
        ok: true,
        migrationsOk: true,
        idempotentOk: true,
        securityCheckOk: true,
        errors: [],
      });

      const routes = asRecords(verified.data.routeResults);
      expect(routes).toHaveLength(2);
      expect(routes[0]).toMatchObject({ method: "POST", url: "/api/notes", status: 201, ok: true });
      expect(asString(routes[0]?.body)).toContain('"ok":true');
      expect(routes[1]).toMatchObject({ method: "GET", url: "/api/notes", status: 200, ok: true });
      expect(asString(routes[1]?.body)).toContain("First note");

      const tools = asRecords(verified.data.toolResults);
      expect(tools).toHaveLength(2);
      expect(tools[0]).toMatchObject({ name: "add_note", ok: true });
      expect(tools[1]).toMatchObject({ name: "list_notes", ok: true });
      expect(JSON.stringify(tools[1]?.result)).toContain("Second note");

      const recentErrors = asRecords(verified.data.recentErrors);
      expect(recentErrors).toHaveLength(1);
      expect(recentErrors[0]).toMatchObject({
        appId,
        versionId,
        phase: "render",
        message: "boom: render failed",
      });

      const logs = await callTool(deps, "slate_logs", { idOrSlug: appSlug, versionId, limit: 5 });
      expect(logs.data.ok).toBe(true);
      const errors = asRecords(logs.data.errors);
      expect(errors).toHaveLength(1);
      expect(errors[0]?.phase).toBe("render");
    });
  });
});

describe("slate_manage restore", () => {
  it("restores v1 code while preserving SQLite data", async () => {
    await withSlate("slate-restore", async ({ deps, state }) => {
      const v1 = await callTool(deps, "slate_publish", {
        title: "Restore Demo",
        surface: "product",
        files: {
          "app.tsx": simpleProductApp("Version one"),
          "server.ts": simpleProductServer,
        },
      });
      expect(v1.data).toMatchObject({ ok: true });
      const v1App = asRecord(v1.data.app);
      const appId = asString(v1App.id);
      const v1VersionId = asString(v1App.activeVersionId);

      state.storage.sql.exec(
        "INSERT INTO notes (id, body) VALUES (?, ?)",
        "keep-1",
        "survives restore",
      );

      const v2 = await callTool(deps, "slate_publish", {
        id: appId,
        title: "Restore Demo",
        surface: "product",
        files: {
          "app.tsx": simpleProductApp("Version two"),
          "server.ts": simpleProductServer,
        },
      });
      expect(v2.data.ok).toBe(true);
      expect(v2.data.versionNumber).toBe(2);
      const v2Read = await callTool(deps, "slate_read", {
        idOrSlug: appId,
        file: "app.tsx",
      });
      expect(asString(v2Read.data.content)).toContain("Version two");

      const restored = await callTool(deps, "slate_manage", {
        action: "restore",
        idOrSlug: appId,
        versionId: v1VersionId,
      });
      expect(restored.isError).toBe(false);
      expect(restored.data.ok).toBe(true);
      expect(restored.data.action).toBe("restore");
      const restoredApp = asRecord(restored.data.app);
      expect(restoredApp.versionNumber).toBe(3);
      expect(restoredApp.activeVersionId).not.toBe(v1VersionId);

      const restoredRead = await callTool(deps, "slate_read", {
        idOrSlug: appId,
        file: "app.tsx",
      });
      expect(restoredRead.data.ok).toBe(true);
      expect(asString(restoredRead.data.content)).toContain("Version one");
      expect(asString(restoredRead.data.content)).not.toContain("Version two");

      const rows = state.storage.sql
        .exec<{ body: string }>("SELECT body FROM notes WHERE id = ?", "keep-1")
        .toArray();
      expect(rows).toEqual([{ body: "survives restore" }]);

      const versions = await callTool(deps, "slate_manage", {
        action: "versions",
        idOrSlug: appId,
      });
      expect(versions.data.ok).toBe(true);
      expect(asRecords(versions.data.versions)).toHaveLength(3);
    });
  });
});

describe("slate_manage share links and event subscriptions", () => {
  it("creates and revokes version-pinned share links", async () => {
    await withSlate("slate-share", async ({ deps }) => {
      const v1 = await callTool(deps, "slate_publish", {
        title: "Share Demo",
        surface: "document",
        visibility: "private",
        files: { "index.html": validBriefHtml },
      });
      expect(v1.data.ok).toBe(true);
      const app = asRecord(v1.data.app);
      const appId = asString(app.id);
      const slug = asString(app.slug);
      const v1VersionId = asString(app.activeVersionId);

      const v2 = await callTool(deps, "slate_publish", {
        id: appId,
        title: "Share Demo",
        surface: "document",
        visibility: "private",
        files: {
          "index.html": validBriefHtml.replace("Weekly Brief", "Weekly Brief v2"),
        },
      });
      expect(v2.data.ok).toBe(true);
      expect(v2.data.versionNumber).toBe(2);

      const created = await callTool(deps, "slate_manage", {
        action: "create_share_link",
        idOrSlug: appId,
        versionId: v1VersionId,
      });
      expect(created.isError).toBe(false);
      expect(created.data.ok).toBe(true);
      expect(created.data.action).toBe("create_share_link");
      expect(created.data.pinnedVersionId).toBe(v1VersionId);
      const token = asString(created.data.shareToken);
      expect(token.startsWith("slk_")).toBe(true);
      expect(created.data.shareUrl).toBe(
        `https://a-${slug}.kiko.works/?__slate_share=${encodeURIComponent(token)}`,
      );
      expect(asRecord(created.data.app)).toMatchObject({
        id: appId,
        hasShareLink: true,
        pinnedVersionId: v1VersionId,
      });

      const revoked = await callTool(deps, "slate_manage", {
        action: "revoke_share_link",
        idOrSlug: appId,
      });
      expect(revoked.data.ok).toBe(true);
      expect(revoked.data.action).toBe("revoke_share_link");
      expect(asRecord(revoked.data.app)).toMatchObject({
        id: appId,
        hasShareLink: false,
        pinnedVersionId: null,
      });
    });
  });

  it("lists, subscribes and unsubscribes event subscriptions", async () => {
    await withSlate("slate-events", async ({ deps }) => {
      const published = await callTool(deps, "slate_publish", {
        title: "Events Demo",
        surface: "document",
        visibility: "private",
        files: { "index.html": validBriefHtml },
      });
      expect(published.data.ok).toBe(true);
      const app = asRecord(published.data.app);
      const appId = asString(app.id);
      const slug = asString(app.slug);
      const subscriptions: SlateEventSubscriptionRecord[] = [];
      const subscribeInputs: Record<string, unknown>[] = [];
      const depsWithEvents: SlateToolDeps = {
        ...deps,
        eventSubscriptions: {
          list: async (targetSlug) =>
            subscriptions.filter((entry) => entry.appSlug === targetSlug),
          subscribe: async (input) => {
            subscribeInputs.push({ ...input });
            const record: SlateEventSubscriptionRecord = {
              id: `sub_${subscriptions.length + 1}`,
              appSlug: input.appSlug,
              eventName: input.eventName,
              targetKind: input.targetKind,
              targetId: input.targetId,
              promptTemplate: input.promptTemplate ?? null,
              enabled: true,
              createdAt: 1000,
              lastFiredAt: null,
            };
            subscriptions.push(record);
            return record;
          },
          unsubscribe: async (subscriptionId) => {
            const index = subscriptions.findIndex((entry) => entry.id === subscriptionId);
            if (index === -1) return false;
            subscriptions.splice(index, 1);
            return true;
          },
        },
      };

      const empty = await callTool(depsWithEvents, "slate_manage", {
        action: "list_event_subscriptions",
        idOrSlug: appId,
      });
      expect(empty.data).toMatchObject({ ok: true, action: "list_event_subscriptions", subscriptions: [] });

      const subscribed = await callTool(depsWithEvents, "slate_manage", {
        action: "subscribe_event",
        idOrSlug: appId,
        eventName: "note.created",
        targetKind: "routine",
        targetId: "routine_1",
        promptTemplate: "Summarize {{event}}",
      });
      expect(subscribed.isError).toBe(false);
      expect(subscribed.data.ok).toBe(true);
      expect(asRecord(subscribed.data.subscription)).toMatchObject({
        id: "sub_1",
        appSlug: slug,
        eventName: "note.created",
        targetKind: "routine",
        targetId: "routine_1",
        promptTemplate: "Summarize {{event}}",
        enabled: true,
      });
      expect(subscribeInputs).toEqual([
        {
          appSlug: slug,
          eventName: "note.created",
          targetKind: "routine",
          targetId: "routine_1",
          promptTemplate: "Summarize {{event}}",
        },
      ]);

      const agentSub = await callTool(depsWithEvents, "slate_manage", {
        action: "subscribe_event",
        idOrSlug: appId,
        eventName: "note.created",
        targetKind: "agent",
        targetId: "agent_1",
      });
      expect(agentSub.data.ok).toBe(true);
      expect(asRecord(agentSub.data.subscription)).toMatchObject({
        id: "sub_2",
        targetKind: "agent",
        promptTemplate: null,
      });

      const missingEvent = await callTool(depsWithEvents, "slate_manage", {
        action: "subscribe_event",
        idOrSlug: appId,
        targetKind: "routine",
        targetId: "routine_1",
      });
      expect(missingEvent.data).toMatchObject({ ok: false, error: "event_name_required" });

      const listed = await callTool(depsWithEvents, "slate_manage", {
        action: "list_event_subscriptions",
        idOrSlug: appId,
      });
      expect(asRecords(listed.data.subscriptions)).toHaveLength(2);

      const removed = await callTool(depsWithEvents, "slate_manage", {
        action: "unsubscribe_event",
        subscriptionId: "sub_1",
      });
      expect(removed.data).toMatchObject({
        ok: true,
        action: "unsubscribe_event",
        subscriptionId: "sub_1",
      });
      expect(subscriptions.map((entry) => entry.id)).toEqual(["sub_2"]);

      const missingSubId = await callTool(depsWithEvents, "slate_manage", {
        action: "unsubscribe_event",
        idOrSlug: appId,
      });
      expect(missingSubId.data).toMatchObject({ ok: false, error: "subscription_id_required" });

      const unknown = await callTool(depsWithEvents, "slate_manage", {
        action: "unsubscribe_event",
        idOrSlug: appId,
        subscriptionId: "sub_missing",
      });
      expect(unknown.data).toMatchObject({ ok: false, error: "subscription_not_found" });

      const unavailable = await callTool(deps, "slate_manage", {
        action: "list_event_subscriptions",
        idOrSlug: appId,
      });
      expect(unavailable.data).toMatchObject({
        ok: false,
        error: "event_subscriptions_unavailable",
      });
    });
  });
});

describe("slate lazy pack sync", () => {
  it("accepts all 26 lazy packs in the validator and maps them in Product HTML", () => {
    const imports = LAZY_PACKS.map((pack, index) => `import * as pack${index} from "${pack.specifier}";`).join("\n");
    const appSource = `${imports}
export default function App() {
  return <div>{String(pack0)}</div>;
}
`;
    const validation = validateSlateBundle({
      surface: "product",
      files: { "app.tsx": appSource },
    });
    expect(validation.ok).toBe(true);
    expect(validation.issues).toEqual([]);

    const app: SlateApp = {
      id: "app_packs",
      slug: "packs",
      title: "Packs",
      description: null,
      surface: "product",
      visibility: "public",
      lifecycle: "active",
      activeVersionId: "ver_1",
      versionNumber: 1,
      sourceThreadId: null,
      hasServer: false,
      createdAt: 1,
      updatedAt: 1,
      lastActiveAt: 1,
      archivedAt: null,
    };
    const version: SlateVersionDetail = {
      id: "ver_1",
      appId: "app_packs",
      versionNumber: 1,
      createdAt: 1,
      sourceFiles: { "app.tsx": appSource },
      compiledFiles: { "app.js": validation.compiledFiles["app.js"] ?? "" },
      serverMeta: null,
    };
    const html = buildSlateHtml({ app, version, viewer: "public" });
    for (const pack of LAZY_PACKS) {
      expect(html).toContain(`/slate-runtime/v2/${pack.file}`);
    }
  });
});
