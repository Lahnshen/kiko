import { describe, expect, it } from "vitest";
import type {
  SlateApp,
  SlateDelegatedTokenClaims,
  SlateErrorRecord,
  SlateLifecycle,
  SlateServerMetadata,
  SlateVersionDetail,
  SlateVersionSummary,
  SlateVisibility,
} from "@kiko/protocol/slate";
import {
  materializePublicSlateApp,
  servePublicSlateApp,
  unpublishPublicSlateApp,
  publicSlateEtag,
  type PublicSlateMeta,
} from "../src/slate/edge-public.js";
import {
  handleSlateRequest,
  type SlateErrorInput,
  type SlateOwnedApp,
  type SlateRouterDeps,
  type SlateRuntimeUser,
} from "../src/slate/http-router.js";

class FakeR2 {
  readonly objects = new Map<string, string>();
  readonly metadata = new Map<string, unknown>();
  readonly reads: string[] = [];

  async get(key: string): Promise<{ readonly text: () => Promise<string> } | null> {
    this.reads.push(key);
    const value = this.objects.get(key);
    if (value === undefined) return null;
    return { text: async () => value };
  }

  async put(key: string, value: unknown, options?: unknown): Promise<void> {
    this.objects.set(key, typeof value === "string" ? value : String(value));
    this.metadata.set(key, options);
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  asBucket(): R2Bucket {
    return this as unknown as R2Bucket;
  }

  readCount(key: string): number {
    return this.reads.filter((entry) => entry === key).length;
  }
}

interface CacheEntry {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
}

class FakeCache {
  readonly entries = new Map<string, CacheEntry>();
  readonly puts: string[] = [];

  private keyOf(input: RequestInfo | URL): string {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.toString();
    return input.url;
  }

  async match(input: RequestInfo | URL): Promise<Response | null> {
    const entry = this.entries.get(this.keyOf(input));
    if (!entry) return null;
    return new Response(entry.body, { status: entry.status, headers: new Headers(entry.headers) });
  }

  async put(input: RequestInfo | URL, response: Response): Promise<void> {
    const key = this.keyOf(input);
    this.puts.push(key);
    const body = await response.clone().text();
    this.entries.set(key, { status: response.status, headers: new Headers(response.headers), body });
  }

  async delete(input: RequestInfo | URL): Promise<boolean> {
    return this.entries.delete(this.keyOf(input));
  }
}

function makeServerMeta(overrides: Partial<SlateServerMetadata> = {}): SlateServerMetadata {
  return {
    config: { hosts: ["api.example.com", "https://events.example.com"] },
    migrations: ["CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)"],
    events: [{ name: "note.created", description: "A note was created" }],
    tools: [
      {
        name: "list_notes",
        description: "List notes",
        readOnly: true,
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "create_note",
        description: "Create a note",
        readOnly: false,
        inputSchema: { type: "object", properties: { body: { type: "string" } } },
      },
    ],
    prompts: [{ name: "summarize", description: "Summarize notes" }],
    cron: [],
    hasFetch: true,
    ...overrides,
  };
}

function makeApp(overrides: Partial<SlateApp> = {}): SlateApp {
  return {
    id: "app_1",
    slug: "notes",
    title: "Notes",
    description: "A notes app",
    surface: "document",
    visibility: "public",
    lifecycle: "active",
    activeVersionId: "v1",
    versionNumber: 1,
    sourceThreadId: null,
    hasServer: true,
    createdAt: 1,
    updatedAt: 2,
    lastActiveAt: 3,
    archivedAt: null,
    ...overrides,
  };
}

function makeVersion(overrides: Partial<SlateVersionDetail> = {}): SlateVersionDetail {
  return {
    id: "v1",
    appId: "app_1",
    versionNumber: 1,
    createdAt: 10,
    sourceFiles: {
      "index.html": '<article class="doc" data-template="brief"><h1>Hello</h1><p>Body</p></article>',
      "app.tsx": "export const App = () => <div>Hello</div>;",
    },
    compiledFiles: {
      "app.js": "console.log('slate app')",
      "styles.css": "body { color: black; }",
    },
    serverMeta: null,
    ...overrides,
  };
}

interface TestCalls {
  readonly restore: Array<{ readonly owner: string; readonly appId: string; readonly versionId: string }>;
  readonly lifecycle: Array<{ readonly owner: string; readonly appId: string; readonly lifecycle: SlateLifecycle }>;
  readonly visibility: Array<{ readonly owner: string; readonly appId: string; readonly visibility: SlateVisibility }>;
  readonly deleted: Array<{ readonly owner: string; readonly appId: string }>;
  readonly errors: SlateErrorInput[];
  readonly runFetch: Array<{
    readonly appId: string;
    readonly path: string;
    readonly method: string;
    readonly user: SlateRuntimeUser;
  }>;
  readonly toolCalls: string[];
  readonly prompts: string[];
}

interface TestState {
  readonly appsById: Map<string, SlateOwnedApp>;
  readonly versionsByApp: Map<string, SlateVersionDetail[]>;
  readonly errors: SlateErrorRecord[];
  readonly tokens: Map<string, SlateDelegatedTokenClaims>;
  readonly calls: TestCalls;
  readonly r2: FakeR2;
  nowMs: number;
}

function createTestEnv(options?: { readonly r2?: FakeR2; readonly nowMs?: number }) {
  const r2 = options?.r2 ?? new FakeR2();
  const state: TestState = {
    appsById: new Map(),
    versionsByApp: new Map(),
    errors: [],
    tokens: new Map(),
    calls: {
      restore: [],
      lifecycle: [],
      visibility: [],
      deleted: [],
      errors: [],
      runFetch: [],
      toolCalls: [],
      prompts: [],
    },
    r2,
    nowMs: options?.nowMs ?? 1_000_000_000_000,
  };

  const deps: SlateRouterDeps = {
    resolveOwner: (request) => request.headers.get("x-test-owner"),
    getAppBySlug: async (slug) => {
      for (const owned of state.appsById.values()) {
        if (owned.app.slug === slug) return owned;
      }
      return null;
    },
    listApps: async (owner) =>
      [...state.appsById.values()].filter((owned) => owned.owner === owner).map((owned) => owned.app),
    getApp: async (owner, idOrSlug) => {
      for (const owned of state.appsById.values()) {
        if (owned.owner === owner && (owned.app.id === idOrSlug || owned.app.slug === idOrSlug)) {
          return owned.app;
        }
      }
      return null;
    },
    getVersion: async (_owner, app, versionId) =>
      state.versionsByApp.get(app.id)?.find((version) => version.id === versionId) ?? null,
    listVersions: async (_owner, app): Promise<readonly SlateVersionSummary[]> =>
      (state.versionsByApp.get(app.id) ?? []).map((version) => ({
        id: version.id,
        appId: version.appId,
        versionNumber: version.versionNumber,
        createdAt: version.createdAt,
      })),
    listErrors: async (_owner, app, limit) =>
      state.errors.filter((error) => error.appId === app.id).slice(-(limit ?? 50)),
    restoreVersion: async (owner, app, versionId) => {
      state.calls.restore.push({ owner, appId: app.id, versionId });
      const found = state.versionsByApp.get(app.id)?.find((version) => version.id === versionId);
      if (!found) return null;
      const updated: SlateApp = {
        ...app,
        activeVersionId: found.id,
        versionNumber: found.versionNumber,
        updatedAt: state.nowMs,
      };
      state.appsById.set(updated.id, { owner, app: updated });
      return updated;
    },
    setLifecycle: async (owner, app, lifecycle) => {
      state.calls.lifecycle.push({ owner, appId: app.id, lifecycle });
      const updated: SlateApp = {
        ...app,
        lifecycle,
        archivedAt: lifecycle === "archived" ? state.nowMs : null,
        updatedAt: state.nowMs,
      };
      state.appsById.set(updated.id, { owner, app: updated });
      return updated;
    },
    setVisibility: async (owner, app, visibility) => {
      state.calls.visibility.push({ owner, appId: app.id, visibility });
      const updated: SlateApp = { ...app, visibility, updatedAt: state.nowMs };
      state.appsById.set(updated.id, { owner, app: updated });
      return updated;
    },
    deleteApp: async (owner, app) => {
      state.calls.deleted.push({ owner, appId: app.id });
      state.appsById.delete(app.id);
    },
    recordError: async (_owner, app, input) => {
      state.calls.errors.push(input);
      const record: SlateErrorRecord = {
        id: `err_${state.errors.length + 1}`,
        appId: app.id,
        versionId: input.versionId,
        phase: input.phase,
        message: input.message,
        stack: input.stack,
        createdAt: state.nowMs,
      };
      state.errors.push(record);
      return record;
    },
    runFetch: async (app, _version, request, user) => {
      const url = new URL(request.url);
      state.calls.runFetch.push({
        appId: app.id,
        path: url.pathname,
        method: request.method,
        user,
      });
      const body =
        request.method === "GET" || request.method === "HEAD" ? null : await request.text();
      return Response.json({
        ok: true,
        path: url.pathname,
        method: request.method,
        user,
        body,
        contentType: request.headers.get("content-type"),
      });
    },
    verifyDelegatedToken: async (token, appId) => {
      const claims = state.tokens.get(token);
      if (!claims) return null;
      const nowSeconds = Math.floor(state.nowMs / 1000);
      if (claims.appId !== appId || claims.exp <= nowSeconds) return null;
      return claims;
    },
    signDelegatedToken: async (claims) => {
      const token = `tok_${state.tokens.size + 1}_${claims.appId}_${claims.scope}`;
      state.tokens.set(token, claims);
      return token;
    },
    callTool: async (input) => {
      state.calls.toolCalls.push(input.name);
      return {
        content: [{ type: "text", text: `called:${input.name}` }],
        structuredContent: { name: input.name, arguments: input.arguments },
      };
    },
    getPrompt: async (input) => {
      state.calls.prompts.push(input.name);
      return {
        description: `prompt:${input.name}`,
        messages: [{ role: "user", content: { type: "text", text: `prompt:${input.name}` } }],
      };
    },
    r2: r2.asBucket(),
    now: () => state.nowMs,
  };

  return {
    deps,
    state,
    addApp(owner: string, app: SlateApp, versions: readonly SlateVersionDetail[] = [makeVersion()]) {
      state.appsById.set(app.id, { owner, app });
      state.versionsByApp.set(app.id, [...versions]);
      for (const version of versions) {
        const existing = state.versionsByApp.get(app.id) ?? [];
        if (!existing.some((entry) => entry.id === version.id)) existing.push(version);
      }
    },
    request(path: string, init?: RequestInit): Request {
      return new Request(`https://tock.test${path}`, init);
    },
  };
}

async function jsonObject(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected JSON object");
  }
  return value as Record<string, unknown>;
}

function postJson(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`https://tock.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function mcpRequest(
  slug: string,
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return postJson(`/s/${slug}/mcp`, body, headers);
}

function parseMetaJson(raw: string | undefined): PublicSlateMeta {
  if (!raw) throw new Error("missing meta");
  return JSON.parse(raw) as PublicSlateMeta;
}

const OWNER = "owner@example.test";

describe("public Slate edge store", () => {
  it("materializes immutable HTML, assets and compact meta then serves with security headers", async () => {
    const r2 = new FakeR2();
    const cache = new FakeCache();
    const app = makeApp({ surface: "product", slug: "calc", id: "app_calc" });
    const version = makeVersion({
      id: "v1",
      appId: "app_calc",
      serverMeta: makeServerMeta(),
      compiledFiles: { "app.js": "console.log('calc')", "styles.css": "main{}" },
    });
    const html =
      '<!doctype html><html><head><meta name="tock-slate" content=\'{"viewer":"public"}\'></head><body><script type="module" src="./_app/app.js?v=v1"></script><link rel="stylesheet" href="/slate-runtime/v2/tds.css"></body></html>';

    const meta = await materializePublicSlateApp(r2.asBucket(), {
      owner: OWNER,
      app,
      version,
      html,
    });
    expect(meta).toEqual({
      slug: "calc",
      appId: "app_calc",
      versionId: "v1",
      etag: 'W/"ver_v1"',
      hosts: ["api.example.com", "https://events.example.com"],
      surface: "product",
      revoked: false,
      assets: ["app.js", "styles.css"],
    });
    const keys = [...r2.objects.keys()];
    expect(keys.some((key) => key.endsWith("/meta.json"))).toBe(true);
    expect(keys.some((key) => key.endsWith("/index.html"))).toBe(true);
    expect(keys.some((key) => key.endsWith("/_app/app.js"))).toBe(true);
    expect(keys.some((key) => key.endsWith("/_app/styles.css"))).toBe(true);
    expect(keys.every((key) => key.startsWith("slate/public/"))).toBe(true);

    const first = await servePublicSlateApp(
      new Request("https://calc.tock.site/"),
      r2.asBucket(),
      { owner: OWNER, slug: "calc", subpath: "/", cache: cache as unknown as Cache },
    );
    expect(first).not.toBeNull();
    expect(first!.status).toBe(200);
    expect(await first!.text()).toBe(html);
    expect(first!.headers.get("etag")).toBe(publicSlateEtag("v1"));
    expect(first!.headers.get("cache-control")).toBe("public, no-cache");
    expect(first!.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(first!.headers.get("content-security-policy")).toContain(
      "connect-src 'self' https://api.example.com https://events.example.com",
    );
    expect(first!.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(first!.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(first!.headers.get("referrer-policy")).toBe("no-referrer");
    expect(first!.headers.get("x-content-type-options")).toBe("nosniff");
    expect(first!.headers.get("x-robots-tag")).toBe("noindex");
    expect(first!.headers.get("permissions-policy")).toContain("camera=()");

    const notModified = await servePublicSlateApp(
      new Request("https://calc.tock.site/", { headers: { "if-none-match": 'W/"ver_v1"' } }),
      r2.asBucket(),
      { owner: OWNER, slug: "calc", subpath: "/", cache: cache as unknown as Cache },
    );
    expect(notModified!.status).toBe(304);
    expect(await notModified!.text()).toBe("");
    expect(notModified!.headers.get("etag")).toBe('W/"ver_v1"');

    const htmlKey = [...r2.objects.keys()].find((key) => key.endsWith("/index.html"))!;
    expect(r2.readCount(htmlKey)).toBe(1);

    const asset = await servePublicSlateApp(
      new Request("https://calc.tock.site/_app/app.js?v=v1"),
      r2.asBucket(),
      { owner: OWNER, slug: "calc", subpath: "/_app/app.js", cache: cache as unknown as Cache },
    );
    expect(asset!.status).toBe(200);
    expect(await asset!.text()).toBe("console.log('calc')");
    expect(asset!.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(asset!.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(asset!.headers.get("cross-origin-resource-policy")).toBe("same-origin");

    const assetKey = [...r2.objects.keys()].find((key) => key.endsWith("/_app/app.js"))!;
    expect(r2.readCount(assetKey)).toBe(1);
    const assetAgain = await servePublicSlateApp(
      new Request("https://calc.tock.site/_app/app.js?v=v1"),
      r2.asBucket(),
      { owner: OWNER, slug: "calc", subpath: "/_app/app.js", cache: cache as unknown as Cache },
    );
    expect(assetAgain!.status).toBe(200);
    expect(r2.readCount(assetKey)).toBe(1);

    const unversioned = await servePublicSlateApp(
      new Request("https://calc.tock.site/_app/styles.css"),
      r2.asBucket(),
      { owner: OWNER, slug: "calc", subpath: "/_app/styles.css", cache: cache as unknown as Cache },
    );
    expect(unversioned!.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(unversioned!.headers.get("cache-control")).toBe("public, no-cache");

    const rewritten = await servePublicSlateApp(
      new Request("https://calc.tock.site/"),
      r2.asBucket(),
      {
        owner: OWNER,
        slug: "calc",
        subpath: "/",
        runtimeOrigin: "https://app.kiko.works",
        cache: cache as unknown as Cache,
      },
    );
    expect(await rewritten!.text()).toContain('"https://app.kiko.works/slate-runtime/v2/tds.css"');

    const missed = await servePublicSlateApp(
      new Request("https://calc.tock.site/_app/missing.js"),
      r2.asBucket(),
      { owner: OWNER, slug: "calc", subpath: "/_app/missing.js", cache: cache as unknown as Cache },
    );
    expect(missed!.status).toBe(404);

    const stale = await servePublicSlateApp(
      new Request("https://calc.tock.site/_app/removed.js?v=v1"),
      r2.asBucket(),
      { owner: OWNER, slug: "calc", subpath: "/_app/removed.js", cache: null },
    );
    expect(stale?.status).toBe(404);

    const passthrough = await servePublicSlateApp(
      new Request("https://calc.tock.site/api/notes"),
      r2.asBucket(),
      { owner: OWNER, slug: "calc", subpath: "/api/notes", cache: cache as unknown as Cache },
    );
    expect(passthrough).toBeNull();
  });

  it("marks the edge meta revoked on unpublish so the edge falls through", async () => {
    const r2 = new FakeR2();
    const app = makeApp({ surface: "document", slug: "brief", id: "app_brief" });
    const version = makeVersion({ id: "v9", appId: "app_brief", serverMeta: makeServerMeta() });
    const meta = await materializePublicSlateApp(r2.asBucket(), {
      owner: OWNER,
      app,
      version,
      html: "<!doctype html><html><body>hello</body></html>",
    });
    expect(meta.revoked).toBe(false);

    await unpublishPublicSlateApp(r2.asBucket(), { owner: OWNER, slug: "brief" });
    const metaKey = [...r2.objects.keys()].find((key) => key.endsWith("/meta.json"))!;
    const revoked = parseMetaJson(r2.objects.get(metaKey));
    expect(revoked.revoked).toBe(true);

    const served = await servePublicSlateApp(
      new Request("https://brief.tock.site/"),
      r2.asBucket(),
      { owner: OWNER, slug: "brief", subpath: "/", cache: null },
    );
    expect(served).toBeNull();
  });

  it("returns null when no public meta exists", async () => {
    const r2 = new FakeR2();
    const served = await servePublicSlateApp(
      new Request("https://missing.tock.site/"),
      r2.asBucket(),
      { owner: OWNER, slug: "missing", subpath: "/", cache: null },
    );
    expect(served).toBeNull();
  });
});

describe("Slate per-app router", () => {
  it("serves Document mode HTML with per-app CSP, viewer meta and 304 revalidation", async () => {
    const env = createTestEnv();
    const version = makeVersion({ id: "v1", serverMeta: makeServerMeta() });
    env.addApp(OWNER, makeApp({ surface: "document", visibility: "public" }), [version]);

    const response = await handleSlateRequest(env.request("/s/notes/"), env.deps);
    expect(response).not.toBeNull();
    expect(response!.status).toBe(200);
    const html = await response!.text();
    expect(html).toContain('<article class="doc" data-template="brief">');
    expect(html).toContain("/slate-runtime/v2/document/document.css");
    expect(html).toContain("/slate-runtime/v2/document/script.js");
    expect(html).toContain("/slate-runtime/v2/probe.js");
    expect(html).toContain(`<meta name="tock-slate" content='{"viewer":"public"}'>`);
    expect(html).not.toContain("cdn.jsdelivr.net");

    expect(response!.headers.get("etag")).toBe('W/"ver_v1"');
    expect(response!.headers.get("cache-control")).toBe("no-cache");
    expect(response!.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const csp = response!.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).toContain("script-src 'self' 'sha256-");
    expect(csp).toContain("frame-ancestors 'self' https://app.kiko.works");
    expect(response!.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(response!.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(response!.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response!.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response!.headers.get("x-robots-tag")).toBe("noindex");
    expect(response!.headers.get("permissions-policy")).toContain("camera=()");

    const notModified = await handleSlateRequest(
      env.request("/s/notes/", { headers: { "if-none-match": 'W/"ver_v1"' } }),
      env.deps,
    );
    expect(notModified!.status).toBe(304);
    expect(await notModified!.text()).toBe("");
    expect(notModified!.headers.get("content-security-policy")).toContain("connect-src");

    const privateEnv = createTestEnv();
    privateEnv.addApp(OWNER, makeApp({ surface: "document", visibility: "private" }), [version]);
    const anon = await handleSlateRequest(privateEnv.request("/s/notes/"), privateEnv.deps);
    expect(anon!.status).toBe(401);
    const otherOwner = await handleSlateRequest(
      privateEnv.request("/s/notes/", { headers: { "x-test-owner": "other@example.test" } }),
      privateEnv.deps,
    );
    expect(otherOwner!.status).toBe(403);
    const owner = await handleSlateRequest(
      privateEnv.request("/s/notes/", { headers: { "x-test-owner": OWNER } }),
      privateEnv.deps,
    );
    expect(owner!.status).toBe(200);
    expect(await owner!.text()).toContain(`<meta name="tock-slate" content='{"viewer":"owner"}'>`);

    const noSlash = await handleSlateRequest(env.request("/s/notes"), env.deps);
    expect(noSlash!.status).toBe(200);
    expect(await noSlash!.text()).toContain('<base href="/s/notes/">');
  });

  it("serves Product mode HTML with importmap, zyzz pre-paint script and compiled assets", async () => {
    const env = createTestEnv();
    const version = makeVersion({
      id: "v1",
      serverMeta: makeServerMeta(),
      compiledFiles: {
        "app.js": "export const boot = true;",
        "styles.css": "body { margin: 0; }",
        "chunks/extra.js": "export const extra = 1;",
      },
    });
    env.addApp(OWNER, makeApp({ surface: "product", visibility: "public" }), [version]);

    const response = await handleSlateRequest(env.request("/s/notes/"), env.deps);
    expect(response!.status).toBe(200);
    const html = await response!.text();
    expect(html).toContain(`<meta name="tock-slate" content='{"viewer":"public"}'>`);
    expect(html).toContain('localStorage.getItem("zyzz")');
    expect(html).toContain('<meta name="color-scheme" content="light">');
    expect(html).not.toContain("<style>");
    expect(html).toContain('rel="stylesheet" href="/slate-runtime/v2/tds.css');
    expect(html).toContain('<script type="importmap">');
    expect(html).toContain("/slate-runtime/v2/tds.js");
    expect(html).toContain("/slate-runtime/v2/react.js");
    expect(html).toContain("./_app/app.js?v=v1");
    expect(html).toContain("/slate-runtime/v2/probe.js");
    expect(html).toContain('<div id="root"></div>');

    const ownerPage = await handleSlateRequest(
      env.request("/s/notes/", { headers: { "x-test-owner": OWNER } }),
      env.deps,
    );
    expect(await ownerPage!.text()).toContain(`<meta name="tock-slate" content='{"viewer":"owner"}'>`);

    const appJs = await handleSlateRequest(env.request("/s/notes/_app/app.js?v=v1"), env.deps);
    expect(appJs!.status).toBe(200);
    expect(await appJs!.text()).toBe("export const boot = true;");
    expect(appJs!.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(appJs!.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(appJs!.headers.get("x-content-type-options")).toBe("nosniff");

    const staleVersion = await handleSlateRequest(env.request("/s/notes/_app/app.js?v=old"), env.deps);
    expect(staleVersion!.headers.get("cache-control")).toBe("no-cache");

    const nested = await handleSlateRequest(env.request("/s/notes/_app/chunks/extra.js"), env.deps);
    expect(nested!.status).toBe(200);
    expect(await nested!.text()).toBe("export const extra = 1;");

    const css = await handleSlateRequest(env.request("/s/notes/_app/styles.css"), env.deps);
    expect(css!.headers.get("content-type")).toBe("text/css; charset=utf-8");

    const missing = await handleSlateRequest(env.request("/s/notes/_app/missing.js"), env.deps);
    expect(missing!.status).toBe(404);

    const traversal = await handleSlateRequest(env.request("/s/notes/_app/../styles.css"), env.deps);
    expect(traversal!.status).toBe(404);

    const sourceAsset = await handleSlateRequest(env.request("/s/notes/_app/app.tsx"), env.deps);
    expect(sourceAsset!.status).toBe(404);
    const serverSource = await handleSlateRequest(env.request("/s/notes/_app/server.ts"), env.deps);
    expect(serverSource!.status).toBe(404);
  });

  it("forwards /api requests with app-relative URLs and viewer auth", async () => {
    const env = createTestEnv();
    const version = makeVersion({ id: "v1", serverMeta: makeServerMeta() });
    env.addApp(OWNER, makeApp({ visibility: "public", hasServer: true }), [version]);

    const publicGet = await handleSlateRequest(env.request("/s/notes/api/items?limit=2"), env.deps);
    expect(publicGet!.status).toBe(200);
    const publicBody = await jsonObject(publicGet!);
    expect(publicBody.path).toBe("/api/items");
    expect(publicBody.method).toBe("GET");
    expect(publicBody.user).toEqual({ viewer: "public", owner: null });
    expect(publicBody.body).toBeNull();
    expect(env.state.calls.runFetch[0]?.path).toBe("/api/items");

    const publicPost = await postJson("/s/notes/api/items", { title: "new" });
    const rejected = await handleSlateRequest(publicPost, env.deps);
    expect(rejected!.status).toBe(401);

    const ownerPost = await handleSlateRequest(
      postJson("/s/notes/api/items", { title: "new" }, { "x-test-owner": OWNER }),
      env.deps,
    );
    expect(ownerPost!.status).toBe(200);
    const ownerBody = await jsonObject(ownerPost!);
    expect(ownerBody.method).toBe("POST");
    expect(ownerBody.user).toEqual({ viewer: "owner", owner: OWNER });
    expect(ownerBody.body).toBe('{"title":"new"}');
    expect(ownerBody.contentType).toBe("application/json");

    const wrongOwner = await handleSlateRequest(
      postJson("/s/notes/api/items", { title: "new" }, { "x-test-owner": "other@example.test" }),
      env.deps,
    );
    expect(wrongOwner!.status).toBe(403);

    const privateEnv = createTestEnv();
    privateEnv.addApp(OWNER, makeApp({ visibility: "private" }), [version]);
    const privateAnon = await handleSlateRequest(privateEnv.request("/s/notes/api/items"), privateEnv.deps);
    expect(privateAnon!.status).toBe(401);
    const privateOwner = await handleSlateRequest(
      privateEnv.request("/s/notes/api/items", { headers: { "x-test-owner": OWNER } }),
      privateEnv.deps,
    );
    expect(privateOwner!.status).toBe(200);
  });

  it("caps and records /_error reports for apps the viewer can access", async () => {
    const env = createTestEnv();
    const version = makeVersion({ id: "v1", serverMeta: makeServerMeta() });
    env.addApp(OWNER, makeApp({ visibility: "public" }), [version]);

    const ok = await handleSlateRequest(
      postJson("/s/notes/_error", {
        phase: "render",
        message: "  boom  ",
        stack: "Error: boom\n    at App",
        versionId: "v1",
      }),
      env.deps,
    );
    expect(ok!.status).toBe(200);
    expect(await jsonObject(ok!)).toEqual({ ok: true, id: "err_1" });
    expect(env.state.calls.errors).toEqual([
      { versionId: "v1", phase: "render", message: "boom", stack: "Error: boom\n    at App" },
    ]);

    const tooLarge = await handleSlateRequest(
      postJson("/s/notes/_error", { message: "x".repeat(5000) }),
      env.deps,
    );
    expect(tooLarge!.status).toBe(413);

    const missingMessage = await handleSlateRequest(postJson("/s/notes/_error", { phase: "runtime" }), env.deps);
    expect(missingMessage!.status).toBe(400);

    const invalidPhase = await handleSlateRequest(
      postJson("/s/notes/_error", { message: "boom", phase: "unknown" }),
      env.deps,
    );
    expect(invalidPhase!.status).toBe(400);

    const invalidJson = await handleSlateRequest(
      new Request("https://tock.test/s/notes/_error", { method: "POST", body: "{" }),
      env.deps,
    );
    expect(invalidJson!.status).toBe(400);
    expect(env.state.calls.errors).toHaveLength(1);
  });

  it("supports per-app MCP with owner auth and read/write scoped delegated tokens", async () => {
    const env = createTestEnv();
    const version = makeVersion({ id: "v1", serverMeta: makeServerMeta() });
    env.addApp(OWNER, makeApp({ id: "app_1", slug: "notes", visibility: "private" }), [version]);

    const init = await handleSlateRequest(
      mcpRequest(
        "notes",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18" },
        },
        { "x-test-owner": OWNER },
      ),
      env.deps,
    );
    expect(init!.status).toBe(200);
    const initBody = await jsonObject(init!);
    expect(initBody.jsonrpc).toBe("2.0");
    expect(initBody.id).toBe(1);
    const initResult = initBody.result as Record<string, unknown>;
    expect(initResult.protocolVersion).toBe("2025-06-18");
    expect(initResult.serverInfo).toEqual({ name: "notes", version: "1" });

    const initialized = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { "x-test-owner": OWNER },
      ),
      env.deps,
    );
    expect(initialized!.status).toBe(202);
    expect(await initialized!.text()).toBe("");

    const minted = await handleSlateRequest(
      postJson("/api/slate/apps/app_1/token", { scope: "read", actor: "agent" }, { "x-test-owner": OWNER }),
      env.deps,
    );
    expect(minted!.status).toBe(200);
    const mintedBody = await jsonObject(minted!);
    const readToken = mintedBody.token;
    expect(typeof readToken).toBe("string");
    expect(mintedBody.scope).toBe("read");
    expect(mintedBody.expiresIn).toBe(300);
    const claims = mintedBody.claims as SlateDelegatedTokenClaims;
    expect(claims).toMatchObject({ sub: OWNER, actor: "agent", appId: "app_1", scope: "read" });
    expect(claims.exp - claims.iat).toBe(300);

    const mintedWrite = await handleSlateRequest(
      postJson("/api/slate/apps/app_1/token", { scope: "write" }, { "x-test-owner": OWNER }),
      env.deps,
    );
    const writeToken = (await jsonObject(mintedWrite!)).token;
    expect(typeof writeToken).toBe("string");

    const ownerTools = await handleSlateRequest(
      mcpRequest("notes", { jsonrpc: "2.0", id: 2, method: "tools/list" }, { "x-test-owner": OWNER }),
      env.deps,
    );
    const ownerToolNames = ((await jsonObject(ownerTools!)).result as { tools: Array<{ name: string }> }).tools.map(
      (tool) => tool.name,
    );
    expect(ownerToolNames).toEqual(["list_notes", "create_note"]);

    const readTools = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 3, method: "tools/list" },
        { authorization: `Bearer ${String(readToken)}` },
      ),
      env.deps,
    );
    const readToolNames = ((await jsonObject(readTools!)).result as { tools: Array<{ name: string }> }).tools.map(
      (tool) => tool.name,
    );
    expect(readToolNames).toEqual(["list_notes"]);

    const writeTools = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 4, method: "tools/list" },
        { authorization: `Bearer ${String(writeToken)}` },
      ),
      env.deps,
    );
    const writeToolNames = ((await jsonObject(writeTools!)).result as { tools: Array<{ name: string }> }).tools.map(
      (tool) => tool.name,
    );
    expect(writeToolNames).toEqual(["list_notes", "create_note"]);

    const readCallWrite = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "create_note", arguments: { body: "x" } } },
        { authorization: `Bearer ${String(readToken)}` },
      ),
      env.deps,
    );
    expect(readCallWrite!.status).toBe(200);
    const readCallWriteBody = await jsonObject(readCallWrite!);
    expect((readCallWriteBody.error as { code: number; message: string }).code).toBe(-32003);
    expect((readCallWriteBody.error as { message: string }).message).toBe(
      "write_tool_forbidden_for_read_token",
    );
    expect(env.state.calls.toolCalls).toEqual([]);

    const readCallRead = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "list_notes", arguments: {} } },
        { authorization: `Bearer ${String(readToken)}` },
      ),
      env.deps,
    );
    const readCallReadResult = (await jsonObject(readCallRead!)).result as {
      content: Array<{ text: string }>;
    };
    expect(readCallReadResult.content[0]?.text).toBe("called:list_notes");
    expect(env.state.calls.toolCalls).toEqual(["list_notes"]);

    const writeCallWrite = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "create_note", arguments: { body: "x" } } },
        { authorization: `Bearer ${String(writeToken)}` },
      ),
      env.deps,
    );
    expect((await jsonObject(writeCallWrite!)).result).toBeDefined();
    expect(env.state.calls.toolCalls).toEqual(["list_notes", "create_note"]);

    const promptsList = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 8, method: "prompts/list" },
        { authorization: `Bearer ${String(readToken)}` },
      ),
      env.deps,
    );
    expect((await jsonObject(promptsList!)).result).toEqual({
      prompts: [{ name: "summarize", description: "Summarize notes" }],
    });

    const promptGet = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 9, method: "prompts/get", params: { name: "summarize", arguments: { range: "week" } } },
        { authorization: `Bearer ${String(readToken)}` },
      ),
      env.deps,
    );
    expect((await jsonObject(promptGet!)).result).toEqual({
      description: "prompt:summarize",
      messages: [{ role: "user", content: { type: "text", text: "prompt:summarize" } }],
    });
    expect(env.state.calls.prompts).toEqual(["summarize"]);

    const resourcesList = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 10, method: "resources/list" },
        { authorization: `Bearer ${String(readToken)}` },
      ),
      env.deps,
    );
    const resources = ((await jsonObject(resourcesList!)).result as { resources: Array<{ uri: string }> }).resources;
    expect(resources.map((resource) => resource.uri)).toEqual([
      "slate://manifest",
      "slate://schema",
      "slate://events",
    ]);

    const manifestRead = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 11, method: "resources/read", params: { uri: "slate://manifest" } },
        { authorization: `Bearer ${String(readToken)}` },
      ),
      env.deps,
    );
    const manifestResult = (await jsonObject(manifestRead!)).result as {
      contents: Array<{ uri: string; text: string }>;
    };
    const manifestJson = JSON.parse(manifestResult.contents[0]!.text) as Record<string, unknown>;
    expect(manifestJson.app).toMatchObject({ id: "app_1", slug: "notes", surface: "document" });
    expect(manifestJson.files).toEqual({
      source: ["app.tsx", "index.html"],
      compiled: ["app.js", "styles.css"],
    });

    const schemaRead = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 12, method: "resources/read", params: { uri: "slate://schema" } },
        { authorization: `Bearer ${String(readToken)}` },
      ),
      env.deps,
    );
    const schemaResult = (await jsonObject(schemaRead!)).result as {
      contents: Array<{ uri: string; text: string }>;
    };
    const schemaJson = JSON.parse(schemaResult.contents[0]!.text) as {
      migrations: string[];
      tools: Array<{ name: string }>;
    };
    expect(schemaJson.migrations).toEqual(["CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)"]);
    expect(schemaJson.tools.map((tool) => tool.name)).toEqual(["list_notes", "create_note"]);

    const unknownResource = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 13, method: "resources/read", params: { uri: "slate://nope" } },
        { authorization: `Bearer ${String(readToken)}` },
      ),
      env.deps,
    );
    expect((await jsonObject(unknownResource!)).error).toMatchObject({ code: -32602 });

    const noAuth = await handleSlateRequest(
      mcpRequest("notes", { jsonrpc: "2.0", id: 14, method: "tools/list" }),
      env.deps,
    );
    expect(noAuth!.status).toBe(401);

    const otherEnv = createTestEnv();
    otherEnv.addApp("other@example.test", makeApp({ id: "app_other", slug: "other" }), [version]);
    const otherMint = await handleSlateRequest(
      postJson(
        "/api/slate/apps/app_other/token",
        { scope: "read" },
        { "x-test-owner": "other@example.test" },
      ),
      otherEnv.deps,
    );
    if (!otherMint) throw new Error("expected token response");
    const otherToken = (await jsonObject(otherMint)).token;
    env.state.tokens.set(String(otherToken), otherEnv.state.tokens.get(String(otherToken))!);
    const wrongApp = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 15, method: "tools/list" },
        { authorization: `Bearer ${String(otherToken)}` },
      ),
      env.deps,
    );
    expect(wrongApp!.status).toBe(403);

    const badJson = await handleSlateRequest(
      mcpRequest("notes", { nope: true }, { "x-test-owner": OWNER }),
      env.deps,
    );
    expect(badJson!.status).toBe(400);
    expect((await jsonObject(badJson!)).error).toMatchObject({ code: -32600 });
  });

  it("handles owner management APIs, edge visibility sync and delegated delete refusal", async () => {
    const env = createTestEnv();
    const v2 = makeVersion({ id: "v2", versionNumber: 2, serverMeta: makeServerMeta() });
    const v1 = makeVersion({ id: "v1", versionNumber: 1, serverMeta: makeServerMeta() });
    env.addApp(
      OWNER,
      makeApp({ id: "app_1", slug: "notes", surface: "product", visibility: "private" }),
      [v1, v2],
    );
    env.state.errors.push({
      id: "err_seed",
      appId: "app_1",
      versionId: "v1",
      phase: "runtime",
      message: "seed",
      stack: null,
      createdAt: 1,
    });

    const unauthorized = await handleSlateRequest(env.request("/api/slate/apps"), env.deps);
    expect(unauthorized!.status).toBe(401);

    const list = await handleSlateRequest(
      env.request("/api/slate/apps", { headers: { "x-test-owner": OWNER } }),
      env.deps,
    );
    const listBody = await jsonObject(list!);
    expect((listBody.apps as Array<{ id: string; url: string }>)[0]).toMatchObject({
      id: "app_1",
      url: "/s/notes/",
    });

    const detail = await handleSlateRequest(
      env.request("/api/slate/apps/notes", { headers: { "x-test-owner": OWNER } }),
      env.deps,
    );
    const detailBody = await jsonObject(detail!);
    expect(detailBody.liveUrl).toBe("/s/notes/");
    expect((detailBody.versions as unknown[]).length).toBe(2);
    expect((detailBody.errors as Array<{ id: string }>).map((error) => error.id)).toEqual(["err_seed"]);

    const restore = await handleSlateRequest(
      postJson("/api/slate/apps/app_1/restore", { versionId: "v1" }, { "x-test-owner": OWNER }),
      env.deps,
    );
    expect(restore!.status).toBe(200);
    expect((await jsonObject(restore!)).app).toMatchObject({ activeVersionId: "v1", versionNumber: 1 });
    expect(env.state.calls.restore).toEqual([{ owner: OWNER, appId: "app_1", versionId: "v1" }]);

    const restoreMissing = await handleSlateRequest(
      postJson("/api/slate/apps/app_1/restore", { versionId: "nope" }, { "x-test-owner": OWNER }),
      env.deps,
    );
    expect(restoreMissing!.status).toBe(404);

    const publish = await handleSlateRequest(
      postJson("/api/slate/apps/app_1/visibility", { visibility: "public" }, { "x-test-owner": OWNER }),
      env.deps,
    );
    expect(publish!.status).toBe(200);
    const publishBody = await jsonObject(publish!);
    expect(publishBody.app).toMatchObject({ visibility: "public" });
    expect(publishBody.meta).toMatchObject({ revoked: false, etag: publicSlateEtag("v1") });
    const metaKey = [...env.state.r2.objects.keys()].find((key) => key.endsWith("/meta.json"))!;
    expect(parseMetaJson(env.state.r2.objects.get(metaKey)).revoked).toBe(false);
    const edgePage = await servePublicSlateApp(
      new Request("https://a-notes.kiko.works/"),
      env.state.r2.asBucket(),
      { owner: OWNER, slug: "notes", subpath: "/", cache: null },
    );
    expect(edgePage!.status).toBe(200);
    expect(await edgePage!.text()).toContain('./_app/app.js?v=v1');

    const detailPublic = await handleSlateRequest(
      env.request("/api/slate/apps/app_1", { headers: { "x-test-owner": OWNER } }),
      env.deps,
    );
    expect((await jsonObject(detailPublic!)).liveUrl).toBe("https://a-notes.kiko.works/");

    const archive = await handleSlateRequest(
      postJson("/api/slate/apps/app_1/archive", {}, { "x-test-owner": OWNER }),
      env.deps,
    );
    expect(archive!.status).toBe(200);
    expect((await jsonObject(archive!)).app).toMatchObject({ lifecycle: "archived" });
    expect(parseMetaJson(env.state.r2.objects.get(metaKey)).revoked).toBe(true);

    const archivedList = await handleSlateRequest(
      env.request("/api/slate/apps?lifecycle=archived", { headers: { "x-test-owner": OWNER } }),
      env.deps,
    );
    expect((await jsonObject(archivedList!)).apps).toHaveLength(1);

    const unarchive = await handleSlateRequest(
      postJson("/api/slate/apps/app_1/unarchive", {}, { "x-test-owner": OWNER }),
      env.deps,
    );
    expect(unarchive!.status).toBe(200);
    expect((await jsonObject(unarchive!)).app).toMatchObject({ lifecycle: "active" });
    expect(parseMetaJson(env.state.r2.objects.get(metaKey)).revoked).toBe(false);

    const makePrivate = await handleSlateRequest(
      postJson("/api/slate/apps/app_1/visibility", { visibility: "private" }, { "x-test-owner": OWNER }),
      env.deps,
    );
    expect(makePrivate!.status).toBe(200);
    expect(parseMetaJson(env.state.r2.objects.get(metaKey)).revoked).toBe(true);
    const privateEdge = await servePublicSlateApp(
      new Request("https://a-notes.kiko.works/"),
      env.state.r2.asBucket(),
      { owner: OWNER, slug: "notes", subpath: "/", cache: null },
    );
    expect(privateEdge).toBeNull();

    const tokenResponse = await handleSlateRequest(
      postJson("/api/slate/apps/app_1/token", { scope: "write" }, { "x-test-owner": OWNER }),
      env.deps,
    );
    const tokenBody = await jsonObject(tokenResponse!);
    const token = String(tokenBody.token);
    expect(tokenBody.scope).toBe("write");

    const delegatedDelete = await handleSlateRequest(
      new Request("https://tock.test/api/slate/apps/app_1", {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      }),
      env.deps,
    );
    expect(delegatedDelete!.status).toBe(403);
    expect(await jsonObject(delegatedDelete!)).toEqual({
      ok: false,
      error: "delegated_token_forbidden_for_delete",
    });

    const delegatedDeleteWithOwner = await handleSlateRequest(
      new Request("https://tock.test/api/slate/apps/app_1", {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}`, "x-test-owner": OWNER },
      }),
      env.deps,
    );
    expect(delegatedDeleteWithOwner!.status).toBe(403);

    const ownerDelete = await handleSlateRequest(
      new Request("https://tock.test/api/slate/apps/app_1", {
        method: "DELETE",
        headers: { "x-test-owner": OWNER },
      }),
      env.deps,
    );
    expect(ownerDelete!.status).toBe(200);
    expect(await jsonObject(ownerDelete!)).toEqual({ ok: true, deleted: true });
    expect(env.state.calls.deleted).toEqual([{ owner: OWNER, appId: "app_1" }]);
  });

  it("exposes custom MCP views, slate://events and share/event management APIs", async () => {
    const env = createTestEnv();
    const version = makeVersion({
      id: "v1",
      serverMeta: makeServerMeta({
        events: [{ name: "note.created", description: "A note was created" }],
        webhooks: [{ name: "incoming", description: "Incoming hook", secretName: "HOOK" }],
        views: [
          {
            uri: "slate://views/notes",
            name: "notes-view",
            description: "Notes view",
            mimeType: "application/json",
          },
        ],
      }),
      compiledFiles: { "app.js": "console.log('v1')", "styles.css": "body{}" },
    });
    env.addApp(OWNER, makeApp({ id: "app_1", slug: "notes", visibility: "private" }), [version]);

    const readViewCalls: Array<Record<string, unknown>> = [];
    const subscriptions: Array<{
      id: string;
      appSlug: string;
      eventName: string;
      targetKind: "routine" | "agent";
      targetId: string;
      promptTemplate: string | null;
      enabled: boolean;
      createdAt: number;
      lastFiredAt: number | null;
    }> = [];
    const subscribeInputs: Array<Record<string, unknown>> = [];
    const shareCalls: Array<{ versionId: string | undefined }> = [];
    const deps: SlateRouterDeps = {
      ...env.deps,
      readView: async (input) => {
        readViewCalls.push({
          owner: input.owner,
          appId: input.app.id,
          versionId: input.version.id,
          uri: input.uri,
          user: input.user,
        });
        return { ok: true, mimeType: "application/json", text: JSON.stringify({ notes: ["n1"] }) };
      },
      createShareLink: async (_owner, app, versionId) => {
        shareCalls.push({ versionId });
        const pinnedVersionId = versionId ?? app.activeVersionId;
        const updated = { ...app, hasShareLink: true, pinnedVersionId };
        env.state.appsById.set(app.id, { owner: OWNER, app: updated });
        return { app: updated, token: "slk_test", pinnedVersionId };
      },
      revokeShareLink: async (_owner, app) => {
        const updated = { ...app, hasShareLink: false, pinnedVersionId: null };
        env.state.appsById.set(app.id, { owner: OWNER, app: updated });
        return updated;
      },
      listEventSubscriptions: async (_owner, slug) =>
        subscriptions.filter((entry) => entry.appSlug === slug),
      subscribeEvent: async (_owner, input) => {
        subscribeInputs.push({ ...input });
        const record = {
          id: `sub_${subscriptions.length + 1}`,
          appSlug: input.appSlug,
          eventName: input.eventName,
          targetKind: input.targetKind,
          targetId: input.targetId,
          promptTemplate: input.promptTemplate ?? null,
          enabled: true,
          createdAt: env.state.nowMs,
          lastFiredAt: null,
        };
        subscriptions.push(record);
        return record;
      },
      unsubscribeEvent: async (_owner, subscriptionId) => {
        const index = subscriptions.findIndex((entry) => entry.id === subscriptionId);
        if (index === -1) return false;
        subscriptions.splice(index, 1);
        return true;
      },
    };
    const ownerHeaders = { "x-test-owner": OWNER };

    const init = await handleSlateRequest(
      mcpRequest("notes", { jsonrpc: "2.0", id: 1, method: "initialize" }, ownerHeaders),
      deps,
    );
    const initCapabilities = ((await jsonObject(init!)).result as { capabilities: Record<string, unknown> })
      .capabilities;
    expect(initCapabilities.resources).toEqual({ subscribe: true, listChanged: false });
    expect(initCapabilities.experimental).toEqual({ slateEvents: true });

    const resourcesList = await handleSlateRequest(
      mcpRequest("notes", { jsonrpc: "2.0", id: 2, method: "resources/list" }, ownerHeaders),
      deps,
    );
    const resources = ((await jsonObject(resourcesList!)).result as {
      resources: Array<Record<string, unknown>>;
    }).resources;
    expect(resources.map((resource) => resource.uri)).toEqual([
      "slate://manifest",
      "slate://schema",
      "slate://events",
      "slate://views/notes",
    ]);
    expect(resources[3]).toEqual({
      uri: "slate://views/notes",
      name: "notes-view",
      description: "Notes view",
      mimeType: "application/json",
    });

    const eventsRead = await handleSlateRequest(
      mcpRequest(
        "notes",
        { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "slate://events" } },
        ownerHeaders,
      ),
      deps,
    );
    const eventsContents = ((await jsonObject(eventsRead!)).result as {
      contents: Array<{ uri: string; text: string }>;
    }).contents;
    expect(JSON.parse(eventsContents[0]!.text)).toEqual({
      slug: "notes",
      events: [{ name: "note.created", description: "A note was created" }],
    });

    const viewRead = await handleSlateRequest(
      mcpRequest(
        "notes",
        {
          jsonrpc: "2.0",
          id: 4,
          method: "resources/read",
          params: { uri: "slate://views/notes" },
        },
        ownerHeaders,
      ),
      deps,
    );
    const viewContents = ((await jsonObject(viewRead!)).result as {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    }).contents;
    expect(viewContents).toEqual([
      {
        uri: "slate://views/notes",
        mimeType: "application/json",
        text: JSON.stringify({ notes: ["n1"] }),
      },
    ]);
    expect(readViewCalls).toEqual([
      {
        owner: OWNER,
        appId: "app_1",
        versionId: "v1",
        uri: "slate://views/notes",
        user: { viewer: "owner", owner: OWNER },
      },
    ]);

    const noViewRuntime = await handleSlateRequest(
      mcpRequest(
        "notes",
        {
          jsonrpc: "2.0",
          id: 5,
          method: "resources/read",
          params: { uri: "slate://views/notes" },
        },
        ownerHeaders,
      ),
      env.deps,
    );
    expect((await jsonObject(noViewRuntime!)).error).toMatchObject({
      code: -32601,
      message: "view_runtime_unavailable",
    });

    const share = await handleSlateRequest(
      postJson("/api/slate/apps/app_1/share", { versionId: "v1" }, ownerHeaders),
      deps,
    );
    expect(share!.status).toBe(200);
    const shareBody = await jsonObject(share!);
    expect(shareBody).toMatchObject({
      ok: true,
      token: "slk_test",
      pinnedVersionId: "v1",
      shareUrl: "/s/notes/?__slate_share=slk_test",
      app: { id: "app_1", hasShareLink: true, pinnedVersionId: "v1" },
    });
    expect(shareCalls).toEqual([{ versionId: "v1" }]);

    const shareMissing = await handleSlateRequest(
      postJson("/api/slate/apps/app_1/share", {}, ownerHeaders),
      {
        ...deps,
        createShareLink: async () => null,
      },
    );
    expect(shareMissing!.status).toBe(404);

    const revoke = await handleSlateRequest(
      new Request("https://tock.test/api/slate/apps/app_1/share", {
        method: "DELETE",
        headers: ownerHeaders,
      }),
      deps,
    );
    expect(revoke!.status).toBe(200);
    expect(await jsonObject(revoke!)).toMatchObject({
      ok: true,
      app: { id: "app_1", hasShareLink: false, pinnedVersionId: null },
    });

    const webhooks = await handleSlateRequest(
      env.request("/api/slate/apps/app_1/webhooks", { headers: ownerHeaders }),
      env.deps,
    );
    expect(webhooks!.status).toBe(200);
    expect(await jsonObject(webhooks!)).toEqual({
      ok: true,
      webhooks: [
        {
          name: "incoming",
          description: "Incoming hook",
          secretName: "HOOK",
          path: "/s/notes/webhook/incoming",
        },
      ],
    });
    const webhooksUnauthorized = await handleSlateRequest(
      env.request("/api/slate/apps/app_1/webhooks"),
      env.deps,
    );
    expect(webhooksUnauthorized!.status).toBe(401);

    const subscribe = await handleSlateRequest(
      postJson(
        "/api/slate/apps/app_1/events/subscriptions",
        {
          eventName: "note.created",
          targetKind: "routine",
          targetId: "routine_1",
          promptTemplate: "Summarize {{event}}",
        },
        ownerHeaders,
      ),
      deps,
    );
    expect(subscribe!.status).toBe(200);
    const subscribeBody = await jsonObject(subscribe!);
    const subscription = subscribeBody.subscription as Record<string, unknown>;
    expect(subscription).toMatchObject({
      id: "sub_1",
      appSlug: "notes",
      eventName: "note.created",
      targetKind: "routine",
      targetId: "routine_1",
      promptTemplate: "Summarize {{event}}",
      enabled: true,
      lastFiredAt: null,
    });
    expect(subscribeInputs).toEqual([
      {
        appSlug: "notes",
        eventName: "note.created",
        targetKind: "routine",
        targetId: "routine_1",
        promptTemplate: "Summarize {{event}}",
      },
    ]);

    const listSubscriptions = await handleSlateRequest(
      env.request("/api/slate/apps/app_1/events/subscriptions", { headers: ownerHeaders }),
      deps,
    );
    expect(await jsonObject(listSubscriptions!)).toMatchObject({
      ok: true,
      subscriptions: [{ id: "sub_1" }],
    });

    const unsubscribe = await handleSlateRequest(
      new Request("https://tock.test/api/slate/apps/app_1/events/subscriptions/sub_1", {
        method: "DELETE",
        headers: ownerHeaders,
      }),
      deps,
    );
    expect(unsubscribe!.status).toBe(200);
    expect(await jsonObject(unsubscribe!)).toEqual({ ok: true, removed: true });
    expect(subscriptions).toEqual([]);

    const unsubscribeMissing = await handleSlateRequest(
      new Request("https://tock.test/api/slate/apps/app_1/events/subscriptions/sub_missing", {
        method: "DELETE",
        headers: ownerHeaders,
      }),
      deps,
    );
    expect(unsubscribeMissing!.status).toBe(404);
    expect((await jsonObject(unsubscribeMissing!)).error).toBe("subscription_not_found");
  });

  it("serves version-pinned share links read-only and rejects invalid or revoked tokens", async () => {
    const env = createTestEnv();
    const v1 = makeVersion({
      id: "v1",
      versionNumber: 1,
      serverMeta: makeServerMeta(),
      sourceFiles: {
        "index.html": '<article class="doc" data-template="brief"><h1>Version one</h1><p>Body</p></article>',
      },
      compiledFiles: { "app.js": "console.log('v1')", "styles.css": "body{}" },
    });
    const v2 = makeVersion({
      id: "v2",
      versionNumber: 2,
      serverMeta: makeServerMeta(),
      sourceFiles: {
        "index.html": '<article class="doc" data-template="brief"><h1>Version two</h1><p>Body</p></article>',
      },
      compiledFiles: { "app.js": "console.log('v2')", "styles.css": "body{}" },
    });
    env.addApp(
      OWNER,
      makeApp({
        id: "app_1",
        slug: "notes",
        surface: "document",
        visibility: "private",
        activeVersionId: "v2",
        versionNumber: 2,
      }),
      [v1, v2],
    );
    let activeToken: string | null = "share-token-1";
    const deps: SlateRouterDeps = {
      ...env.deps,
      verifyShareToken: async (_owner, appIdOrSlug, token) => {
        if (token !== activeToken || (appIdOrSlug !== "app_1" && appIdOrSlug !== "notes")) {
          return { valid: false };
        }
        const app = env.state.appsById.get("app_1")?.app;
        if (!app) return { valid: false };
        return { valid: true, app, pinnedVersionId: "v1" };
      },
    };

    const sharePage = await handleSlateRequest(
      env.request("/s/notes/?__slate_share=share-token-1"),
      deps,
    );
    expect(sharePage!.status).toBe(200);
    const shareHtml = await sharePage!.text();
    expect(shareHtml).toContain("Version one");
    expect(shareHtml).not.toContain("Version two");
    expect(shareHtml).toContain(`<meta name="tock-slate" content='{"viewer":"share"}'>`);
    expect(sharePage!.headers.get("etag")).toBe(publicSlateEtag("v1"));

    const shareAsset = await handleSlateRequest(
      env.request("/s/notes/_app/app.js?__slate_share=share-token-1"),
      deps,
    );
    expect(shareAsset!.status).toBe(200);
    expect(await shareAsset!.text()).toBe("console.log('v1')");

    const shareApi = await handleSlateRequest(
      env.request("/s/notes/api/items", { headers: { "x-slate-share-token": "share-token-1" } }),
      deps,
    );
    expect(shareApi!.status).toBe(200);
    expect(await jsonObject(shareApi!)).toMatchObject({
      method: "GET",
      user: { viewer: "share", owner: null },
    });

    const shareWrite = await handleSlateRequest(
      postJson("/s/notes/api/items?__slate_share=share-token-1", { title: "blocked" }),
      deps,
    );
    expect(shareWrite!.status).toBe(403);
    expect(await jsonObject(shareWrite!)).toEqual({
      ok: false,
      error: "share_link_read_only",
    });

    const invalidToken = await handleSlateRequest(
      env.request("/s/notes/?__slate_share=wrong-token"),
      deps,
    );
    expect(invalidToken!.status).toBe(401);
    expect(await jsonObject(invalidToken!)).toEqual({
      ok: false,
      error: "invalid_share_token",
    });

    const ownerPage = await handleSlateRequest(
      env.request("/s/notes/?__slate_share=share-token-1", { headers: { "x-test-owner": OWNER } }),
      deps,
    );
    const ownerHtml = await ownerPage!.text();
    expect(ownerHtml).toContain("Version two");
    expect(ownerHtml).toContain(`<meta name="tock-slate" content='{"viewer":"owner"}'>`);

    activeToken = null;
    const revoked = await handleSlateRequest(
      env.request("/s/notes/?__slate_share=share-token-1"),
      deps,
    );
    expect(revoked!.status).toBe(401);
    expect(await jsonObject(revoked!)).toEqual({ ok: false, error: "invalid_share_token" });
  });

  it("returns null for non-Slate routes", async () => {
    const env = createTestEnv();
    const response = await handleSlateRequest(env.request("/api/status"), env.deps);
    expect(response).toBeNull();
  });
});
