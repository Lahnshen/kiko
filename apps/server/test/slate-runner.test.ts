import { env, runInDurableObject } from "cloudflare:test";
import type { SlateServerMetadata } from "@kiko/protocol/slate";
import { SLATE_LIMITS } from "@kiko/protocol/slate";
import { describe, expect, it, vi } from "vitest";
import type { TockDO } from "../src/do/index.js";
import {
  applySlateMigrations,
  createSlateFetchHandler,
  runSlateCron,
  runSlateFetch,
  runSlatePrompt,
  runSlateTool,
  runSlateView,
  runSlateWebhook,
  validateAppSql,
  verifySlateBackend,
  type SlateSqlBackend,
} from "../src/slate/server-runner.js";
import {
  mintAppSessionToken,
  mintDelegatedToken,
  verifyAppSessionToken,
  verifyDelegatedToken,
} from "../src/slate/tokens.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";

const testEnv = env as unknown as Env;
const SIGNING_KEY = "slate-test-signing-key-32-bytes-minimum!!";

const withSql = <T>(body: (sql: SqlStorage) => Promise<T>): Promise<T> => {
  const stub = testEnv.TOCK_DO.get(
    testEnv.TOCK_DO.idFromName(`slate-runner-${crypto.randomUUID()}`),
  ) as DurableObjectStub<TockDO>;
  return runInDurableObject(stub, async (_instance, state) => body(state.storage.sql));
};

const baseMeta = (
  overrides: Partial<SlateServerMetadata> = {},
): SlateServerMetadata => ({
  config: {
    hosts: ["api.example.com"],
    secrets: {
      API_TOKEN: { host: "api.example.com", header: "Authorization" },
    },
  },
  migrations: [
    "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)",
  ],
  events: [{ name: "note_created", description: "A note was created" }],
  tools: [{ name: "add_note", description: "Add a note" }],
  prompts: [{ name: "summary", description: "Summarize notes" }],
  cron: [{ name: "cleanup", schedule: "0 * * * *" }],
  hasFetch: true,
  ...overrides,
});

describe("slate delegated and session tokens", () => {
  it("caps delegated token ttl at 5 minutes and verifies claims", async () => {
    const token = await mintDelegatedToken(SIGNING_KEY, {
      sub: "user-1",
      actor: "user-1",
      appId: "app-a",
      scope: "write",
      ttlSeconds: 99_999,
    });
    const verified = await verifyDelegatedToken(SIGNING_KEY, token, {
      expectedAppId: "app-a",
      requiredScope: "write",
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.claims.sub).toBe("user-1");
      expect(verified.claims.actor).toBe("user-1");
      expect(verified.claims.appId).toBe("app-a");
      expect(verified.claims.scope).toBe("write");
      expect(verified.claims.exp - verified.claims.iat).toBe(
        SLATE_LIMITS.delegatedTokenTtlSeconds,
      );
    }
  });

  it("rejects expired, tampered, wrong-app, and insufficient-scope tokens", async () => {
    const token = await mintDelegatedToken(SIGNING_KEY, {
      sub: "user-1",
      actor: "user-1",
      appId: "app-a",
      scope: "read",
    });
    const now = Math.floor(Date.now() / 1000);
    expect(
      await verifyDelegatedToken(SIGNING_KEY, token, {
        expectedAppId: "app-a",
        nowSeconds: now + SLATE_LIMITS.delegatedTokenTtlSeconds + 5,
      }),
    ).toEqual({ ok: false, reason: "expired" });

    expect(
      await verifyDelegatedToken(SIGNING_KEY, token, { expectedAppId: "app-b" }),
    ).toEqual({ ok: false, reason: "wrong_app" });

    expect(
      await verifyDelegatedToken(SIGNING_KEY, token, {
        expectedAppId: "app-a",
        requiredScope: "write",
      }),
    ).toEqual({ ok: false, reason: "insufficient_scope" });

    const writeToken = await mintDelegatedToken(SIGNING_KEY, {
      sub: "user-1",
      actor: "user-1",
      appId: "app-a",
      scope: "write",
    });
    const writeAsRead = await verifyDelegatedToken(SIGNING_KEY, writeToken, {
      expectedAppId: "app-a",
      requiredScope: "read",
    });
    expect(writeAsRead.ok).toBe(true);

    expect(
      await verifyDelegatedToken(SIGNING_KEY, "not-a-token", {
        expectedAppId: "app-a",
      }),
    ).toEqual({ ok: false, reason: "invalid_format" });

    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect(
      await verifyDelegatedToken(SIGNING_KEY, tampered, { expectedAppId: "app-a" }),
    ).toEqual({ ok: false, reason: "invalid_signature" });
  });

  it("roundtrips host-only app session tokens and rejects wrong slug", async () => {
    const token = await mintAppSessionToken(SIGNING_KEY, {
      owner: "owner@test",
      slug: "my-app",
      ttlSeconds: 3600,
    });
    const verified = await verifyAppSessionToken(SIGNING_KEY, token, "my-app");
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.claims.owner).toBe("owner@test");
      expect(verified.claims.slug).toBe("my-app");
    }
    expect(await verifyAppSessionToken(SIGNING_KEY, token, "other-app")).toEqual({
      ok: false,
      reason: "wrong_slug",
    });
    expect(await verifyAppSessionToken("wrong-key", token, "my-app")).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
  });
});

describe("slate migrations and SQL guard", () => {
  it("applies migrations idempotently and verifies hashes on re-run", async () => {
    await withSql(async (sql) => {
      const migrations = [
        "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL); CREATE INDEX idx_notes_title ON notes(title)",
        "CREATE TABLE tags (name TEXT PRIMARY KEY)",
      ];
      const first = await applySlateMigrations(sql, migrations);
      expect(first.applied).toEqual([0, 1]);
      expect(first.skipped).toEqual([]);

      const tables = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('notes', 'tags') ORDER BY name",
        )
        .toArray()
        .map((row) => row.name);
      expect(tables).toEqual(["notes", "tags"]);

      const second = await applySlateMigrations(sql, migrations);
      expect(second.applied).toEqual([]);
      expect(second.skipped).toEqual([0, 1]);
      expect(
        sql
          .exec<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM _tock_migrations")
          .toArray()[0]?.cnt,
      ).toBe(2);

      await expect(
        applySlateMigrations(sql, [
          "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, extra TEXT)",
          migrations[1]!,
        ]),
      ).rejects.toThrow(/slate_migration_hash_mismatch:0/);
    });
  });

  it("blocks _tock_*, sqlite_*, PRAGMA, ATTACH, VACUUM, TRIGGER, and multiple statements", async () => {
    const blocked = [
      "SELECT * FROM _tock_kv",
      "DROP TABLE _tock_migrations",
      "SELECT * FROM tock_secrets",
      "SELECT * FROM slate_apps",
      "SELECT * FROM sqlite_master",
      "SELECT * FROM cf_anything",
      "PRAGMA table_info(notes)",
      "ATTACH DATABASE ':memory:' AS other",
      "DETACH DATABASE other",
      "VACUUM",
      "SELECT load_extension('x')",
      "CREATE TRIGGER t AFTER INSERT ON notes BEGIN SELECT 1; END",
      "SELECT 1; SELECT 2",
      "",
    ];
    for (const statement of blocked) {
      expect(() => validateAppSql(statement), statement).toThrow();
    }
    expect(() => validateAppSql("SELECT 'PRAGMA _tock_kv' AS note")).not.toThrow();
    expect(() => validateAppSql("SELECT * FROM notes;")).not.toThrow();
    expect(() => validateAppSql("SELECT * FROM stock_items")).not.toThrow();

    for (const migration of [
      "CREATE TABLE ok (id INTEGER PRIMARY KEY); DROP TABLE _tock_kv",
      "CREATE TABLE slate_evil (id TEXT)",
      "CREATE TABLE tock_evil (id TEXT)",
      "PRAGMA journal_mode = WAL",
      "CREATE TRIGGER t AFTER INSERT ON notes BEGIN SELECT 1; END",
    ]) {
      await withSql(async (sql) => {
        await expect(applySlateMigrations(sql, [migration])).rejects.toThrow();
      });
    }
  });

  it("blocks oauth_clients and pending_asks system tables", () => {
    for (const statement of [
      "SELECT * FROM oauth_clients",
      "INSERT INTO oauth_clients (id) VALUES ('x')",
      "SELECT * FROM pending_asks",
      "DELETE FROM pending_asks",
    ]) {
      expect(() => validateAppSql(statement), statement).toThrow();
    }
    expect(() => validateAppSql("SELECT * FROM pending_asks_archive")).not.toThrow();
  });
});

describe("slate wire-level fetch proxy", () => {
  const config = {
    hosts: ["api.example.com", "cdn.example.com"],
    secrets: {
      API_TOKEN: { host: "api.example.com", header: "Authorization" },
      ALT_TOKEN: { host: "api.example.com", header: "X-Api-Key" },
    },
  } as const;
  const SECRET = "s3cr3t-value-123456";

  it("allows declared hosts and blocks undeclared or private hosts", async () => {
    const fetcher = vi.fn(async () => new Response("ok"));
    const handler = createSlateFetchHandler({
      config,
      runNonce: "run1",
      resolveSecret: () => SECRET,
      fetcher,
    });
    const res = await handler.fetch("https://api.example.com/v1", { method: "GET" });
    expect(res.status).toBe(200);
    expect(res.body).toBe("ok");
    expect(fetcher).toHaveBeenCalledTimes(1);

    await expect(
      handler.fetch("https://evil.example.com/", {}),
    ).rejects.toThrow(/host_not_allowed/);
    await expect(
      handler.fetch("https://10.0.0.8/", {}),
    ).rejects.toThrow(/ssrf_blocked/);
    await expect(
      handler.fetch("http://api.example.com/", {}),
    ).rejects.toThrow(/https_required/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("injects secrets only on matching host and header, and refuses mismatch", async () => {
    let seenAuth: string | null = null;
    let seenApiKey: string | null = null;
    let calls = 0;
    const handler = createSlateFetchHandler({
      config,
      runNonce: "run2",
      resolveSecret: (name) => (name === "API_TOKEN" ? SECRET : undefined),
      fetcher: async (_input, init) => {
        calls += 1;
        const headers = new Headers(init?.headers);
        seenAuth = headers.get("authorization");
        seenApiKey = headers.get("x-api-key");
        return new Response("ok");
      },
    });
    const placeholder = handler.secret("API_TOKEN");
    expect(placeholder).toBe("__tock_sec_run2_API_TOKEN__");
    await handler.fetch("https://api.example.com/v1", {
      headers: { Authorization: `Bearer ${placeholder}` },
    });
    expect(seenAuth).toBe(`Bearer ${SECRET}`);
    expect(calls).toBe(1);

    await expect(
      handler.fetch("https://cdn.example.com/v1", {
        headers: { Authorization: placeholder },
      }),
    ).rejects.toThrow(/secret_host_or_header_mismatch/);

    await expect(
      handler.fetch("https://api.example.com/v1", {
        headers: { "X-Wrong-Header": placeholder },
      }),
    ).rejects.toThrow(/secret_host_or_header_mismatch/);

    const altPlaceholder = handler.secret("ALT_TOKEN");
    await expect(
      handler.fetch("https://api.example.com/v1", {
        headers: { "X-Api-Key": altPlaceholder },
      }),
    ).rejects.toThrow(/secret_host_or_header_mismatch/);
    expect(seenApiKey).toBeNull();
    expect(calls).toBe(1);
  });

  it("strips secret and sensitive headers on cross-host redirects and revalidates hops", async () => {
    const seen: Array<{ url: string; auth: string | null; cookie: string | null; trace: string | null }> = [];
    const handler = createSlateFetchHandler({
      config,
      runNonce: "run3",
      resolveSecret: () => SECRET,
      fetcher: async (input, init) => {
        const headers = new Headers(init?.headers);
        const url = String(input);
        seen.push({
          url,
          auth: headers.get("authorization"),
          cookie: headers.get("cookie"),
          trace: headers.get("x-trace"),
        });
        if (url.startsWith("https://api.example.com/")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://cdn.example.com/final" },
          });
        }
        return new Response("done");
      },
    });
    const placeholder = handler.secret("API_TOKEN");
    const res = await handler.fetch("https://api.example.com/start", {
      headers: {
        Authorization: placeholder,
        Cookie: "sid=abc",
        "X-Trace": "keep-me",
      },
    });
    expect(res.status).toBe(200);
    expect(res.body).toBe("done");
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({
      url: "https://api.example.com/start",
      auth: SECRET,
      cookie: "sid=abc",
      trace: "keep-me",
    });
    expect(seen[1]).toEqual({
      url: "https://cdn.example.com/final",
      auth: null,
      cookie: null,
      trace: "keep-me",
    });

    const blockedFetcher = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example.com/steal" },
      }),
    );
    const blockedHandler = createSlateFetchHandler({
      config,
      runNonce: "run4",
      resolveSecret: () => SECRET,
      fetcher: blockedFetcher,
    });
    await expect(
      blockedHandler.fetch("https://api.example.com/start", {}),
    ).rejects.toThrow(/host_not_allowed/);
    expect(blockedFetcher).toHaveBeenCalledTimes(1);
  });

  it("redacts echoed secrets from response bodies and headers", async () => {
    const handler = createSlateFetchHandler({
      config,
      runNonce: "run5",
      resolveSecret: () => SECRET,
      fetcher: async () =>
        new Response(`echo:${SECRET}:done`, {
          status: 200,
          headers: { "x-echo": SECRET },
        }),
    });
    const res = await handler.fetch("https://api.example.com/echo", {
      headers: { Authorization: handler.secret("API_TOKEN") },
    });
    expect(res.body).not.toContain(SECRET);
    expect(res.body).toContain("[REDACTED:API_TOKEN]");
    expect(res.headers["x-echo"]).not.toContain(SECRET);
    expect(res.headers["x-echo"]).toContain("[REDACTED:API_TOKEN]");
  });

  it("applies binding.prefix to substituted secrets without duplicating an existing prefix", async () => {
    const seenAuth: Array<string | null> = [];
    const prefixConfig = {
      hosts: ["api.example.com"],
      secrets: {
        API_TOKEN: {
          host: "api.example.com",
          header: "Authorization",
          prefix: "Bearer ",
        },
      },
    } as const;
    const handler = createSlateFetchHandler({
      config: prefixConfig,
      runNonce: "runPrefix",
      resolveSecret: () => SECRET,
      fetcher: async (_input, init) => {
        seenAuth.push(new Headers(init?.headers).get("authorization"));
        return new Response("ok");
      },
    });
    const placeholder = handler.secret("API_TOKEN");
    await handler.fetch("https://api.example.com/without-prefix", {
      headers: { Authorization: placeholder },
    });
    await handler.fetch("https://api.example.com/with-prefix", {
      headers: { Authorization: `Bearer ${placeholder}` },
    });
    expect(seenAuth).toEqual([`Bearer ${SECRET}`, `Bearer ${SECRET}`]);
  });

  it("redacts short secrets in responses, headers, and thrown errors", async () => {
    const SHORT_SECRET = "zq9x";
    const handler = createSlateFetchHandler({
      config,
      runNonce: "runShort",
      resolveSecret: () => SHORT_SECRET,
      fetcher: async (input) => {
        if (String(input).includes("/fail")) {
          throw new Error(`boom ${SHORT_SECRET}`);
        }
        return new Response(`echo:${SHORT_SECRET}`, {
          status: 200,
          headers: { "x-echo": SHORT_SECRET },
        });
      },
    });
    const placeholder = handler.secret("API_TOKEN");
    const res = await handler.fetch("https://api.example.com/echo", {
      headers: { Authorization: placeholder },
    });
    expect(res.body).toBe("echo:[REDACTED:API_TOKEN]");
    expect(res.headers["x-echo"]).toBe("[REDACTED:API_TOKEN]");

    let thrown: unknown;
    try {
      await handler.fetch("https://api.example.com/fail", {
        headers: { Authorization: placeholder },
      });
    } catch (cause) {
      thrown = cause;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain("network_error");
    expect(message).toContain("[REDACTED:API_TOKEN]");
    expect(message).not.toContain(SHORT_SECRET);
  });
});

const SERVER_JS = `
const server = {
  async fetch(req, env, user) {
    console.log("fetch", req.method, req.url);
    if (req.url.endsWith("/api/notes") && req.method === "POST") {
      const payload = JSON.parse(req.body || "{}");
      const inserted = await env.sql("INSERT INTO notes (id, title) VALUES (?, ?)", [payload.id, payload.title]);
      const rows = await env.sql("SELECT id, title FROM notes ORDER BY id ASC");
      await env.db.set("last_note", payload.title, 60);
      const stored = await env.db.get("last_note");
      await env.db.set("p:a", 1);
      await env.db.set("p:b", 2);
      const listed = await env.db.list("p:");
      await env.emit("note_created", { id: payload.id, user: user ? user.id : null });
      return {
        status: 201,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ inserted: inserted.rowsWritten, rows: rows.rows, stored, listed: listed.length }),
      };
    }
    return { status: 404, headers: {}, body: "not found" };
  },
  tools: {
    async add_note(args, env, user) {
      await env.sql("INSERT INTO notes (id, title) VALUES (?, ?)", [args.id, args.title]);
      const rows = await env.sql("SELECT id, title FROM notes WHERE id = ?", [args.id]);
      return { note: rows.rows[0] || null, by: user ? user.id : null };
    },
  },
  prompts: {
    summary(args, env) {
      return "Summarize " + (args.topic || "notes");
    },
  },
  cron: {
    async cleanup(env) {
      const result = await env.sql("DELETE FROM notes WHERE id < 0");
      return result.rowsWritten;
    },
  },
};
export default server;
`;

describe("slate server runtime in real QuickJS", () => {
  it("runs fetch, SQL, KV, and emit end-to-end", async () => {
    await withSql(async (sql) => {
      const meta = baseMeta();
      await applySlateMigrations(sql, meta.migrations);
      const emitted: Array<{ name: string; payload: unknown }> = [];
      const result = await runSlateFetch({
        serverJs: SERVER_JS,
        serverMeta: meta,
        sql,
        request: {
          method: "POST",
          url: "/api/notes",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: 1, title: "hello" }),
        },
        user: { id: "user-1" },
        deps: {
          onEmit: (name, payload) => {
            emitted.push({ name, payload });
          },
          now: () => 1_000,
        },
      });
      expect(result.status).toBe(201);
      const payload = JSON.parse(result.body) as {
        inserted: number;
        rows: Array<{ id: number; title: string }>;
        stored: string;
        listed: number;
      };
      expect(payload.inserted).toBe(1);
      expect(payload.rows).toEqual([{ id: 1, title: "hello" }]);
      expect(payload.stored).toBe("hello");
      expect(payload.listed).toBe(2);
      expect(emitted).toEqual([
        { name: "note_created", payload: { id: 1, user: "user-1" } },
      ]);
      expect(result.logs.some((line) => line.includes("fetch POST /api/notes"))).toBe(true);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });
  });

  it("runs tools, prompts, and cron inside QuickJS", async () => {
    await withSql(async (sql) => {
      const meta = baseMeta();
      await applySlateMigrations(sql, meta.migrations);
      const toolResult = await runSlateTool({
        serverJs: SERVER_JS,
        serverMeta: meta,
        sql,
        toolName: "add_note",
        args: { id: 7, title: "from tool" },
        user: { id: "user-2" },
        deps: {},
      });
      expect(toolResult.ok).toBe(true);
      expect(toolResult.result).toEqual({
        note: { id: 7, title: "from tool" },
        by: "user-2",
      });
      expect(toolResult.durationMs).toBeGreaterThanOrEqual(0);

      const missing = await runSlateTool({
        serverJs: SERVER_JS,
        serverMeta: meta,
        sql,
        toolName: "missing_tool",
        deps: {},
      });
      expect(missing.ok).toBe(false);
      expect(missing.error).toContain("tool_not_found");

      const prompt = await runSlatePrompt({
        serverJs: SERVER_JS,
        serverMeta: meta,
        sql,
        promptName: "summary",
        args: { topic: "today" },
        deps: {},
      });
      expect(prompt.ok).toBe(true);
      expect(prompt.result).toBe("Summarize today");

      const cron = await runSlateCron({
        serverJs: SERVER_JS,
        serverMeta: meta,
        sql,
        cronName: "cleanup",
        deps: {},
      });
      expect(cron.ok).toBe(true);
      expect(cron.result).toBe(0);
    });
  });

  it("runs custom views with SQL and returns text or JSON results", async () => {
    const viewsJs = `
      export const views = [
        {
          uri: "slate://views/notes.json",
          name: "Notes",
          description: "List notes as JSON",
          run: async ({ env, user }) => {
            console.log("view", user ? user.id : "anon");
            const rows = await env.sql("SELECT id, title FROM notes ORDER BY id ASC");
            return { rows: rows.rows, by: user ? user.id : null };
          },
        },
        {
          uri: "app://count.txt",
          name: "Count",
          description: "Note count as text",
          mimeType: "text/plain",
          run: async ({ env }) => {
            const rows = await env.sql("SELECT COUNT(*) AS count FROM notes");
            return String(rows.rows[0].count);
          },
        },
        {
          uri: "slate://views/read",
          name: "Read",
          description: "Read alias",
          read: async ({ user }) => ({ user: user ? user.id : null }),
        },
      ];
    `;
    await withSql(async (sql) => {
      const meta = baseMeta({
        views: [
          {
            uri: "slate://views/notes.json",
            name: "Notes",
            description: "List notes as JSON",
            mimeType: "application/json",
          },
          {
            uri: "app://count.txt",
            name: "Count",
            description: "Note count as text",
            mimeType: "text/plain",
          },
          { uri: "slate://views/read", name: "Read", description: "Read alias" },
        ],
      });
      await applySlateMigrations(sql, meta.migrations);
      sql.exec("INSERT INTO notes (id, title) VALUES (?, ?)", 1, "one");
      sql.exec("INSERT INTO notes (id, title) VALUES (?, ?)", 2, "two");

      const jsonView = await runSlateView({
        serverJs: viewsJs,
        serverMeta: meta,
        sql,
        viewUri: "slate://views/notes.json",
        user: { id: "user-1" },
        deps: {},
      });
      expect(jsonView.ok).toBe(true);
      expect(jsonView.mimeType).toBe("application/json");
      expect(JSON.parse(jsonView.text ?? "")).toEqual({
        rows: [
          { id: 1, title: "one" },
          { id: 2, title: "two" },
        ],
        by: "user-1",
      });
      expect(jsonView.logs.some((line) => line.includes("view user-1"))).toBe(true);

      const textView = await runSlateView({
        serverJs: viewsJs,
        serverMeta: meta,
        sql,
        viewUri: "app://count.txt",
        deps: {},
      });
      expect(textView).toMatchObject({
        ok: true,
        mimeType: "text/plain",
        text: "2",
      });

      const readView = await runSlateView({
        serverJs: viewsJs,
        serverMeta: meta,
        sql,
        viewUri: "slate://views/read",
        user: { id: "user-2" },
        deps: {},
      });
      expect(readView.ok).toBe(true);
      expect(readView.mimeType).toBe("application/json");
      expect(JSON.parse(readView.text ?? "")).toEqual({ user: "user-2" });

      const missing = await runSlateView({
        serverJs: viewsJs,
        serverMeta: meta,
        sql,
        viewUri: "slate://views/missing",
        deps: {},
      });
      expect(missing.ok).toBe(false);
      expect(missing.error).toContain("view_not_found");
    });
  });

  it("verifies migrations twice, health route, tool smoke test, and host allowlist", async () => {
    const meta = baseMeta({
      migrations: [
        "CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)",
      ],
    });
    const verifyJs = `
      const server = {
        async fetch(req, env) {
          if (req.url === "/api/health") {
            const count = await env.sql("SELECT COUNT(*) AS cnt FROM notes");
            return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ ok: true, count: count.rows[0].cnt }) };
          }
          return { status: 404, headers: {}, body: "missing" };
        },
        tools: {
          async add_note(args, env) {
            await env.sql("INSERT INTO notes (id, title) VALUES (?, ?)", [args.id, args.title]);
            const row = await env.sql("SELECT id, title FROM notes WHERE id = ?", [args.id]);
            return row.rows[0];
          },
        },
      };
      export default server;
    `;
    const verify = await verifySlateBackend({
      serverJs: verifyJs,
      serverMeta: meta,
      testRequests: [{ method: "GET", url: "/api/health" }],
      testTools: [{ name: "add_note", args: { id: 3, title: "verified" } }],
      deps: {},
    });
    expect(verify.errors).toEqual([]);
    expect(verify.migrationsOk).toBe(true);
    expect(verify.idempotentOk).toBe(true);
    expect(verify.securityCheckOk).toBe(true);
    expect(verify.routeResults).toHaveLength(1);
    expect(verify.routeResults[0]?.status).toBe(200);
    expect(verify.routeResults[0]?.ok).toBe(true);
    expect(verify.toolResults).toHaveLength(1);
    expect(verify.toolResults[0]).toMatchObject({
      name: "add_note",
      ok: true,
      result: { id: 3, title: "verified" },
    });
    expect(verify.ok).toBe(true);
  });

  it("parameterizes sql tagged templates, joins, and raw fragments", async () => {
    const sqlHelperJs = [
      "const server = {",
      "  async fetch(req, env) {",
      "    const payload = JSON.parse(req.body || '{}');",
      "    const query = sql`SELECT id, title FROM notes WHERE id = ${payload.id}`;",
      "    const viaQueryObject = await env.sql(query);",
      "    const viaTag = await env.sql`SELECT id, title FROM notes WHERE id = ${payload.id}`;",
      "    const viaArgs = await env.sql('SELECT id, title FROM notes WHERE id = ?', [payload.id]);",
      "    const ids = [1, 2];",
      "    const joined = await env.sql(sql`SELECT id, title FROM notes WHERE id IN (${sql.join(ids.map((id) => sql`${id}`), ', ')}) ORDER BY id ASC`);",
      "    const raw = sql`SELECT ${sql.raw('id')} FROM notes ORDER BY id ASC`;",
      "    await env.sql(raw);",
      "    return Response.json({",
      "      text: query.text,",
      "      values: query.values,",
      "      statement: query.statement,",
      "      viaQueryObject: viaQueryObject.rows,",
      "      viaTag: viaTag.rows,",
      "      viaArgs: viaArgs.rows,",
      "      joined: joined.rows,",
      "      rawText: raw.text,",
      "    });",
      "  },",
      "};",
      "export default server;",
    ].join("\n");

    await withSql(async (sql) => {
      const meta = baseMeta();
      await applySlateMigrations(sql, meta.migrations);
      sql.exec("INSERT INTO notes (id, title) VALUES (?, ?)", 1, "one");
      sql.exec("INSERT INTO notes (id, title) VALUES (?, ?)", 2, "two");

      const result = await runSlateFetch({
        serverJs: sqlHelperJs,
        serverMeta: meta,
        sql,
        request: {
          method: "POST",
          url: "/api/query",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "1 OR 1=1" }),
        },
        deps: {},
      });
      expect(result.status).toBe(200);
      const payload = JSON.parse(result.body) as {
        text: string;
        values: unknown[];
        statement: string;
        viaQueryObject: unknown[];
        viaTag: unknown[];
        viaArgs: unknown[];
        joined: Array<{ id: number; title: string }>;
        rawText: string;
      };
      expect(payload.text).toBe("SELECT id, title FROM notes WHERE id = ?");
      expect(payload.statement).toBe(payload.text);
      expect(payload.values).toEqual(["1 OR 1=1"]);
      expect(payload.viaQueryObject).toEqual([]);
      expect(payload.viaTag).toEqual([]);
      expect(payload.viaArgs).toEqual([]);
      expect(payload.joined).toEqual([
        { id: 1, title: "one" },
        { id: 2, title: "two" },
      ]);
      expect(payload.rawText).toBe("SELECT id FROM notes ORDER BY id ASC");
    });
  });

  it("routes GET, POST, PATCH, DELETE with :params, req.json, and 404/405/error responses", async () => {
    const routerJs = [
      "const server = {",
      "  async fetch(req, env) {",
      "    const r = env.router();",
      "    r.get('/api/items/:id', async (req, params) => {",
      "      const rows = await env.sql(sql`SELECT id, title FROM notes WHERE id = ${Number(params.id)}`);",
      "      if (!rows.rows[0]) return Response.json({ error: 'missing' }, { status: 404 });",
      "      return Response.json({ item: rows.rows[0], id: params.id, method: req.method });",
      "    });",
      "    r.post('/api/items', async (req) => {",
      "      const body = await req.json();",
      "      await env.sql`INSERT INTO notes (id, title) VALUES (${body.id}, ${body.title})`;",
      "      return Response.json({ created: body }, { status: 201 });",
      "    });",
      "    r.patch('/api/items/:id', async (req, params) => {",
      "      const body = await req.json();",
      "      await env.sql(sql`UPDATE notes SET title = ${body.title} WHERE id = ${Number(params.id)}`);",
      "      return Response.json({ updated: Number(params.id), title: body.title });",
      "    });",
      "    r.delete('/api/items/:id', async (req, params) => {",
      "      await env.sql(sql`DELETE FROM notes WHERE id = ${Number(params.id)}`);",
      "      return Response.json({ deleted: Number(params.id) });",
      "    });",
      "    r.get('/api/boom', () => {",
      "      throw new Error('boom');",
      "    });",
      "    return r.handle(req);",
      "  },",
      "};",
      "export default server;",
    ].join("\n");

    await withSql(async (sql) => {
      const meta = baseMeta();
      await applySlateMigrations(sql, meta.migrations);

      const post = await runSlateFetch({
        serverJs: routerJs,
        serverMeta: meta,
        sql,
        request: {
          method: "POST",
          url: "/api/items",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: 5, title: "router item" }),
        },
        deps: {},
      });
      expect(post.status).toBe(201);
      expect(post.headers["content-type"]).toContain("application/json");
      expect(JSON.parse(post.body)).toEqual({
        created: { id: 5, title: "router item" },
      });

      const get = await runSlateFetch({
        serverJs: routerJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/api/items/5?verbose=1" },
        deps: {},
      });
      expect(get.status).toBe(200);
      expect(JSON.parse(get.body)).toEqual({
        item: { id: 5, title: "router item" },
        id: "5",
        method: "GET",
      });

      const patch = await runSlateFetch({
        serverJs: routerJs,
        serverMeta: meta,
        sql,
        request: {
          method: "PATCH",
          url: "/api/items/5",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "updated" }),
        },
        deps: {},
      });
      expect(patch.status).toBe(200);
      expect(JSON.parse(patch.body)).toEqual({ updated: 5, title: "updated" });

      const notFound = await runSlateFetch({
        serverJs: routerJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/api/unknown" },
        deps: {},
      });
      expect(notFound.status).toBe(404);
      expect(notFound.headers["content-type"]).toContain("application/json");
      expect(JSON.parse(notFound.body)).toEqual({
        error: "not_found",
        path: "/api/unknown",
      });

      const methodNotAllowed = await runSlateFetch({
        serverJs: routerJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/api/items" },
        deps: {},
      });
      expect(methodNotAllowed.status).toBe(405);
      expect(methodNotAllowed.headers["content-type"]).toContain("application/json");
      expect(methodNotAllowed.headers.allow).toBe("POST");
      expect(JSON.parse(methodNotAllowed.body)).toEqual({
        error: "method_not_allowed",
        allowed: ["POST"],
      });

      const badJson = await runSlateFetch({
        serverJs: routerJs,
        serverMeta: meta,
        sql,
        request: {
          method: "POST",
          url: "/api/items",
          headers: { "content-type": "application/json" },
          body: "{",
        },
        deps: {},
      });
      expect(badJson.status).toBe(400);
      expect(JSON.parse(badJson.body)).toMatchObject({ error: "invalid_json" });

      const boom = await runSlateFetch({
        serverJs: routerJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/api/boom" },
        deps: {},
      });
      expect(boom.status).toBe(500);
      expect(boom.headers["content-type"]).toContain("application/json");
      expect(JSON.parse(boom.body)).toEqual({
        error: "internal_error",
        message: "boom",
      });
      expect(boom.logs.some((line) => line.includes("router_error boom"))).toBe(true);

      const del = await runSlateFetch({
        serverJs: routerJs,
        serverMeta: meta,
        sql,
        request: { method: "DELETE", url: "/api/items/5" },
        deps: {},
      });
      expect(del.status).toBe(200);
      expect(JSON.parse(del.body)).toEqual({ deleted: 5 });

      const afterDelete = await runSlateFetch({
        serverJs: routerJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/api/items/5" },
        deps: {},
      });
      expect(afterDelete.status).toBe(404);
      expect(JSON.parse(afterDelete.body)).toEqual({ error: "missing" });
    });
  });

  it("delegates SQL and KV through an async appStorage backend", async () => {
    const backendJs = [
      "const server = {",
      "  async fetch(req, env) {",
      "    const inserted = await env.sql('INSERT INTO notes (id, title) VALUES (?, ?)', [7, 'via backend']);",
      "    const rows = await env.sql('SELECT id, title FROM notes WHERE id = ?', [7]);",
      "    const set = await env.db.set('k', { a: 1 }, 30);",
      "    const got = await env.db.get('k');",
      "    const del = await env.db.delete('k');",
      "    const list = await env.db.list('p:');",
      "    return Response.json({ inserted, rows, set, got, del, list });",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    const calls: {
      query: Array<{ query: string; bindings?: readonly (string | number | null)[] }>;
      kvGet: string[];
      kvSet: Array<{ key: string; value: unknown; ttl?: number | null }>;
      kvDelete: string[];
      kvList: Array<string | undefined>;
    } = { query: [], kvGet: [], kvSet: [], kvDelete: [], kvList: [] };
    const backend: SlateSqlBackend = {
      query: async (query, bindings) => {
        calls.query.push({ query, ...(bindings !== undefined ? { bindings } : {}) });
        if (query.startsWith("SELECT")) {
          return {
            rows: [{ id: 7, title: "via backend" }],
            rowsRead: 1,
            rowsWritten: 0,
            truncated: false,
          };
        }
        return { rows: [], rowsRead: 0, rowsWritten: 1, truncated: false };
      },
      kvGet: async (key) => {
        calls.kvGet.push(key);
        return { a: 1 };
      },
      kvSet: async (key, value, ttl) => {
        calls.kvSet.push({ key, value, ...(ttl !== undefined ? { ttl } : {}) });
        return { ok: true as const, key };
      },
      kvDelete: async (key) => {
        calls.kvDelete.push(key);
        return true;
      },
      kvList: async (prefix) => {
        calls.kvList.push(prefix);
        return [{ key: "p:one", value: 1, expiresAt: null }];
      },
    };
    const result = await runSlateFetch({
      serverJs: backendJs,
      serverMeta: baseMeta(),
      appStorage: backend,
      request: { method: "GET", url: "/" },
      deps: {},
    });
    expect(result.status).toBe(200);
    const payload = JSON.parse(result.body) as {
      inserted: { rowsWritten: number };
      rows: { rows: Array<{ id: number; title: string }>; truncated: boolean };
      set: { ok: boolean; key: string };
      got: { a: number };
      del: boolean;
      list: Array<{ key: string; value: unknown; expiresAt: number | null }>;
    };
    expect(payload.inserted.rowsWritten).toBe(1);
    expect(payload.rows.rows).toEqual([{ id: 7, title: "via backend" }]);
    expect(payload.set).toEqual({ ok: true, key: "k" });
    expect(payload.got).toEqual({ a: 1 });
    expect(payload.del).toBe(true);
    expect(payload.list).toEqual([{ key: "p:one", value: 1, expiresAt: null }]);
    expect(calls.query[0]).toEqual({
      query: "INSERT INTO notes (id, title) VALUES (?, ?)",
      bindings: [7, "via backend"],
    });
    expect(calls.query[1]).toEqual({
      query: "SELECT id, title FROM notes WHERE id = ?",
      bindings: [7],
    });
    expect(calls.kvGet).toEqual(["k"]);
    expect(calls.kvSet).toEqual([{ key: "k", value: { a: 1 }, ttl: 30 }]);
    expect(calls.kvDelete).toEqual(["k"]);
    expect(calls.kvList).toEqual(["p:"]);

    const blocked = await runSlateFetch({
      serverJs:
        "const server = { async fetch(req, env) { await env.sql('SELECT * FROM tock_secrets'); return new Response('bad'); } };\nexport default server;",
      serverMeta: baseMeta(),
      appStorage: backend,
      request: { method: "GET", url: "/" },
      deps: {},
    });
    expect(blocked.status).toBe(500);
    const blockedBody = JSON.parse(blocked.body) as {
      error: string;
      message: string;
    };
    expect(blockedBody.error).toBe("server_error");
    expect(blockedBody.message).toContain(
      "app_sql_forbidden_identifier:tock_secrets",
    );
    expect(calls.query).toHaveLength(2);
  });

  it("supports router middleware chains, ctx.query, ctx.json, ctx.text, and ctx.param", async () => {
    const middlewareJs = [
      "const server = {",
      "  async fetch(req, env, user) {",
      "    const r = env.router();",
      "    const order = [];",
      "    r.use(async (req, ctx, next) => {",
      "      order.push('auth');",
      "      if (ctx.query.mode === 'deny') return ctx.json({ error: 'denied', order }, 401);",
      "      return await next();",
      "    });",
      "    r.use(async (req, ctx, next) => {",
      "      order.push('log:' + ctx.param('id'));",
      "      return await next();",
      "    });",
      "    r.get('/api/items/:id', (req, ctx) => {",
      "      return ctx.json({",
      "        id: ctx.param('id'),",
      "        nestedId: ctx.params.id,",
      "        directId: ctx.id,",
      "        q: ctx.query.q,",
      "        url: ctx.url,",
      "        userId: ctx.user ? ctx.user.id : null,",
      "        hasEnv: Boolean(ctx.env && ctx.env.sql),",
      "        order,",
      "      }, 201, { 'x-test': 'yes' });",
      "    });",
      "    r.get('/api/text', (req, ctx) => ctx.text('hello ' + ctx.query.name));",
      "    return r.handle(req);",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    const meta = baseMeta();

    await withSql(async (sql) => {
      const ok = await runSlateFetch({
        serverJs: middlewareJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/api/items/abc?q=hello&mode=ok" },
        user: { id: "u1" },
        deps: {},
      });
      expect(ok.status).toBe(201);
      expect(ok.headers["x-test"]).toBe("yes");
      expect(JSON.parse(ok.body)).toEqual({
        id: "abc",
        nestedId: "abc",
        directId: "abc",
        q: "hello",
        url: "/api/items/abc?q=hello&mode=ok",
        userId: "u1",
        hasEnv: true,
        order: ["auth", "log:abc"],
      });

      const denied = await runSlateFetch({
        serverJs: middlewareJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/api/items/abc?mode=deny" },
        deps: {},
      });
      expect(denied.status).toBe(401);
      expect(JSON.parse(denied.body)).toEqual({
        error: "denied",
        order: ["auth"],
      });

      const text = await runSlateFetch({
        serverJs: middlewareJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/api/text?name=world" },
        deps: {},
      });
      expect(text.status).toBe(200);
      expect(text.headers["content-type"]).toContain("text/plain");
      expect(text.body).toBe("hello world");
    });
  });

  it("sends notifications with validation and per-run cap", async () => {
    const notifyJs = [
      "const server = {",
      "  async fetch(req, env) {",
      "    if (req.url === '/invalid') {",
      "      const errors = [];",
      "      const inputs = [",
      "        { title: '', body: 'ok' },",
      "        { title: 'ok', body: '' },",
      "        { title: 'ok', body: 'ok', urgency: 'bad' },",
      "        { title: 'x'.repeat(121), body: 'ok' },",
      "        { title: 'ok', body: 'y'.repeat(501) },",
      "      ];",
      "      for (const input of inputs) {",
      "        try { await env.notify(input); errors.push('ok'); }",
      "        catch (err) { errors.push(String(err && err.message ? err.message : err)); }",
      "      }",
      "      return Response.json({ errors });",
      "    }",
      "    const results = [];",
      "    for (let i = 0; i < 6; i += 1) {",
      "      try {",
      "        results.push(await env.notify({ title: 'T' + i, body: 'B' + i, urgency: i === 0 ? 'urgent' : undefined, url: '/inbox' }));",
      "      } catch (err) {",
      "        results.push({ error: String(err && err.message ? err.message : err) });",
      "      }",
      "    }",
      "    return Response.json({ results });",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    const delivered: unknown[] = [];
    const meta = baseMeta();
    await withSql(async (sql) => {
      const invalid = await runSlateFetch({
        serverJs: notifyJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/invalid" },
        deps: {
          onNotify: async () => {
            throw new Error("should_not_send");
          },
        },
      });
      expect(invalid.status).toBe(200);
      expect(JSON.parse(invalid.body)).toEqual({
        errors: [
          "notify_title_required",
          "notify_body_required",
          "notify_urgency_invalid",
          "notify_title_too_long:max_120",
          "notify_body_too_long:max_500",
        ],
      });

      const sent = await runSlateFetch({
        serverJs: notifyJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/notify" },
        deps: {
          onNotify: async (input) => {
            delivered.push(input);
            return { sent: 1, failed: 0 };
          },
        },
      });
      expect(sent.status).toBe(200);
      const payload = JSON.parse(sent.body) as {
        results: Array<Record<string, unknown>>;
      };
      expect(payload.results).toHaveLength(6);
      expect(payload.results.slice(0, 5)).toEqual(
        Array.from({ length: 5 }, () => ({ ok: true, sent: 1, failed: 0 })),
      );
      expect(payload.results[5]).toEqual({
        error: "notify_call_cap_exceeded:max_5",
      });
      expect(delivered).toHaveLength(5);
      expect(delivered[0]).toEqual({
        title: "T0",
        body: "B0",
        urgency: "urgent",
        url: "/inbox",
      });
      expect(delivered[1]).toEqual({
        title: "T1",
        body: "B1",
        url: "/inbox",
      });

      const cappedCalls: unknown[] = [];
      const capped = await runSlateFetch({
        serverJs: notifyJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/notify" },
        deps: {
          notifyCallCap: 1,
          onNotify: async (input) => {
            cappedCalls.push(input);
            return { sent: 2, failed: 1 };
          },
        },
      });
      const cappedPayload = JSON.parse(capped.body) as {
        results: Array<Record<string, unknown>>;
      };
      expect(cappedPayload.results[0]).toEqual({ ok: true, sent: 2, failed: 1 });
      expect(cappedPayload.results[1]).toEqual({
        error: "notify_call_cap_exceeded:max_1",
      });
      expect(cappedCalls).toHaveLength(1);
    });
  });

  it("enforces env.mcp allowlist, filtering, and call cap", async () => {
    const mcpJs = [
      "const server = {",
      "  async fetch(req, env) {",
      "    if (req.url === '/list') {",
      "      const all = await env.mcp.list();",
      "      const linear = await env.mcp.list('linear');",
      "      let denied;",
      "      try { await env.mcp.list('slack'); } catch (err) { denied = String(err && err.message ? err.message : err); }",
      "      return Response.json({ all, linear, denied });",
      "    }",
      "    if (req.url === '/cap') {",
      "      const out = [];",
      "      for (let i = 0; i < 17; i += 1) {",
      "        try { await env.mcp.call('linear', 'ping', { i }); out.push('ok'); }",
      "        catch (err) { out.push(String(err && err.message ? err.message : err)); }",
      "      }",
      "      return Response.json({ out });",
      "    }",
      "    const result = await env.mcp.call('linear', 'create_issue', { title: 'Bug' });",
      "    let denied;",
      "    try { await env.mcp.call('slack', 'post_message', { text: 'hi' }); } catch (err) { denied = String(err && err.message ? err.message : err); }",
      "    return Response.json({ result, denied });",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    const meta = baseMeta({
      config: { hosts: ["api.example.com"], mcpServers: ["linear"] },
    });
    const calls: Array<{
      server: string;
      tool: string;
      args: Record<string, unknown>;
    }> = [];
    const listServers: Array<string | undefined> = [];
    const deps = {
      onMcpList: async (server?: string) => {
        listServers.push(server);
        return [
          { server: "linear", name: "create_issue", description: "Create an issue" },
          { server: "slack", name: "post_message" },
        ];
      },
      onMcpCall: async (input: {
        server: string;
        tool: string;
        args: Record<string, unknown>;
      }) => {
        calls.push(input);
        return { echoed: input.args };
      },
    };

    await withSql(async (sql) => {
      const listed = await runSlateFetch({
        serverJs: mcpJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/list" },
        deps,
      });
      expect(listed.status).toBe(200);
      expect(JSON.parse(listed.body)).toEqual({
        all: [
          { server: "linear", name: "create_issue", description: "Create an issue" },
        ],
        linear: [
          { server: "linear", name: "create_issue", description: "Create an issue" },
        ],
        denied: "mcp_server_not_allowed:slack",
      });
      expect(listServers).toEqual([undefined, "linear"]);

      const called = await runSlateFetch({
        serverJs: mcpJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/call" },
        deps,
      });
      expect(called.status).toBe(200);
      expect(JSON.parse(called.body)).toEqual({
        result: { echoed: { title: "Bug" } },
        denied: "mcp_server_not_allowed:slack",
      });
      expect(calls).toEqual([
        { server: "linear", tool: "create_issue", args: { title: "Bug" } },
      ]);

      const capped = await runSlateFetch({
        serverJs: mcpJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/cap" },
        deps,
      });
      const cappedPayload = JSON.parse(capped.body) as { out: string[] };
      expect(cappedPayload.out).toHaveLength(17);
      expect(cappedPayload.out.slice(0, 16)).toEqual(
        Array.from({ length: 16 }, () => "ok"),
      );
      expect(cappedPayload.out[16]).toBe("mcp_call_cap_exceeded:max_16");

      const failClosed = await runSlateFetch({
        serverJs: mcpJs,
        serverMeta: baseMeta(),
        sql,
        request: { method: "GET", url: "/call" },
        deps,
      });
      expect(failClosed.status).toBe(500);
      const failClosedBody = JSON.parse(failClosed.body) as {
        error: string;
        message: string;
      };
      expect(failClosedBody.error).toBe("server_error");
      expect(failClosedBody.message).toContain("mcp_server_not_allowed:linear");
    });
  });

  it("runs webhook handlers with payload, headers, deliveryId, and reports missing", async () => {
    const webhookJs = [
      "export const webhooks = [{",
      "  name: 'order_paid',",
      "  description: 'Handle paid orders.',",
      "  secretName: 'ORDER_SECRET',",
      "  async run(payload, { env, headers, deliveryId }) {",
      "    const sign = headers['x-sign'] || null;",
      "    await env.sql('INSERT INTO notes (id, title) VALUES (?, ?)', [payload.id, sign || '']);",
      "    const rows = await env.sql('SELECT id, title FROM notes WHERE id = ?', [payload.id]);",
      "    return { received: payload.id, deliveryId, sign, rows: rows.rows };",
      "  },",
      "}];",
      "const server = { async fetch() { return Response.json({ ok: true }); } };",
      "export default server;",
    ].join("\n");
    const meta = baseMeta({
      webhooks: [
        {
          name: "order_paid",
          description: "Handle paid orders.",
          secretName: "ORDER_SECRET",
        },
      ],
    });
    await withSql(async (sql) => {
      await applySlateMigrations(sql, meta.migrations);
      const result = await runSlateWebhook({
        serverJs: webhookJs,
        serverMeta: meta,
        sql,
        webhookName: "order_paid",
        payload: { id: 9 },
        headers: { "x-sign": "sig-123" },
        deliveryId: "delivery-1",
        deps: {},
      });
      expect(result.ok).toBe(true);
      expect(result.result).toEqual({
        received: 9,
        deliveryId: "delivery-1",
        sign: "sig-123",
        rows: [{ id: 9, title: "sig-123" }],
      });
      expect(result.durationMs).toBeGreaterThanOrEqual(0);

      const missing = await runSlateWebhook({
        serverJs: webhookJs,
        serverMeta: meta,
        sql,
        webhookName: "missing",
        payload: {},
        deps: {},
      });
      expect(missing.ok).toBe(false);
      expect(missing.error).toContain("webhook_not_found:missing");
    });
  });

  it("matches rou3 precedence, wildcards, optional params, and path-scoped middleware", async () => {
    const routerJs = [
      "const server = {",
      "  async fetch(req, env) {",
      "    const r = env.router();",
      "    const seen = [];",
      "    r.use(async (req, ctx, next) => {",
      "      seen.push('global');",
      "      return await next();",
      "    });",
      "    r.use('/api/admin/**', async (req, ctx, next) => {",
      "      seen.push('admin');",
      "      if (ctx.query.deny === '1') return ctx.json({ error: 'forbidden' }, 403);",
      "      return await next();",
      "    });",
      "    r.get('/api/items/:id', (req, ctx) => ctx.json({ route: 'param', id: ctx.param('id') }));",
      "    r.get('/api/items/special', (req, ctx) => ctx.json({ route: 'static' }));",
      "    r.get('/api/files/**', (req, ctx) => ctx.json({ route: 'wildcard', rest: ctx.params._ || '' }));",
      "    r.get('/api/opt/:id?', (req, ctx) => ctx.json({ route: 'opt', id: ctx.params.id === undefined ? null : ctx.params.id }));",
      "    r.get('/api/admin/users', (req, ctx) => ctx.json({ route: 'admin', seen: seen.slice() }));",
      "    r.post('/api/items', (req, ctx) => ctx.json({ created: true }, 201));",
      "    return r.handle(req);",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    const meta = baseMeta();

    await withSql(async (sql) => {
      const request = (method: string, url: string) =>
        runSlateFetch({
          serverJs: routerJs,
          serverMeta: meta,
          sql,
          request: { method, url },
          deps: {},
        });

      const special = await request("GET", "/api/items/special");
      expect(special.status).toBe(200);
      expect(JSON.parse(special.body)).toEqual({ route: "static" });

      const param = await request("GET", "/api/items/42");
      expect(param.status).toBe(200);
      expect(JSON.parse(param.body)).toEqual({ route: "param", id: "42" });

      const wildcard = await request("GET", "/api/files/a/b/c");
      expect(wildcard.status).toBe(200);
      expect(JSON.parse(wildcard.body)).toEqual({ route: "wildcard", rest: "a/b/c" });

      const wildcardEmpty = await request("GET", "/api/files");
      expect(wildcardEmpty.status).toBe(200);
      expect(JSON.parse(wildcardEmpty.body)).toEqual({ route: "wildcard", rest: "" });

      const optionalMissing = await request("GET", "/api/opt");
      expect(optionalMissing.status).toBe(200);
      expect(JSON.parse(optionalMissing.body)).toEqual({ route: "opt", id: null });

      const optionalPresent = await request("GET", "/api/opt/7");
      expect(optionalPresent.status).toBe(200);
      expect(JSON.parse(optionalPresent.body)).toEqual({ route: "opt", id: "7" });

      const admin = await request("GET", "/api/admin/users");
      expect(admin.status).toBe(200);
      expect(JSON.parse(admin.body)).toEqual({
        route: "admin",
        seen: ["global", "admin"],
      });

      const denied = await request("GET", "/api/admin/users?deny=1");
      expect(denied.status).toBe(403);
      expect(JSON.parse(denied.body)).toEqual({ error: "forbidden" });
    });
  });

  it("parses ctx.query with ufo and exposes env.url helpers", async () => {
    const ufoJs = [
      "const server = {",
      "  async fetch(req, env) {",
      "    const r = env.router();",
      "    r.get('/api/search', (req, ctx) => ctx.json({",
      "      q: ctx.query.q,",
      "      tags: ctx.query.tag,",
      "      page: ctx.query.page,",
      "      withQuery: ctx.env.url.withQuery('/api/search', { q: 'hello world', page: 2 }),",
      "      joined: ctx.env.url.joinURL('/api', 'search', 'detail'),",
      "      trimmed: ctx.env.url.withoutTrailingSlash('/api/search/'),",
      "      cleaned: ctx.env.url.cleanDoubleSlashes('/api//search///detail'),",
      "      parsedPath: ctx.env.url.parseURL('https://api.example.com/api/search?x=1').pathname,",
      "      parsedQuery: ctx.env.url.parseQuery('a=1&a=2').a,",
      "    }));",
      "    return r.handle(req);",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    const meta = baseMeta();

    await withSql(async (sql) => {
      const result = await runSlateFetch({
        serverJs: ufoJs,
        serverMeta: meta,
        sql,
        request: {
          method: "GET",
          url: "/api/search?q=hello%20world&tag=a&tag=b&page=3",
        },
        deps: {},
      });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual({
        q: "hello world",
        tags: ["a", "b"],
        page: "3",
        withQuery: "/api/search?q=hello+world&page=2",
        joined: "/api/search/detail",
        trimmed: "/api/search",
        cleaned: "/api/search/detail",
        parsedPath: "/api/search",
        parsedQuery: ["1", "2"],
      });
    });
  });

  it("loads allowed server pack imports on demand inside QuickJS", async () => {
    const packJs = [
      "import * as v from 'valibot';",
      "import defu, { defu as merge } from 'defu';",
      "import { groupBy } from 'es-toolkit';",
      "import { parseQuery } from 'ufo';",
      "const NoteSchema = v.object({ title: v.string(), count: v.number() });",
      "const server = {",
      "  async fetch(req, env) {",
      "    const good = v.safeParse(NoteSchema, { title: 'ok', count: 2 });",
      "    const bad = v.safeParse(NoteSchema, { title: 3, count: 'nope' });",
      "    const merged = defu({ a: 1 }, { a: 9, b: 2 });",
      "    const merged2 = merge({ a: 1 }, { b: 2 });",
      "    const items = [",
      "      { status: 'open', id: 1 },",
      "      { status: 'open', id: 2 },",
      "      { status: 'done', id: 3 },",
      "    ];",
      "    const grouped = groupBy(items, (x) => x.status);",
      "    return Response.json({",
      "      good: good.success ? good.output : null,",
      "      badSuccess: bad.success,",
      "      badIssues: bad.issues ? bad.issues.length : 0,",
      "      merged,",
      "      merged2,",
      "      openIds: grouped.open.map((x) => x.id),",
      "      doneIds: grouped.done.map((x) => x.id),",
      "      query: parseQuery('?a=1&b=two'),",
      "    });",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    const meta = baseMeta();

    await withSql(async (sql) => {
      const result = await runSlateFetch({
        serverJs: packJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/" },
        deps: {},
      });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual({
        good: { title: "ok", count: 2 },
        badSuccess: false,
        badIssues: 2,
        merged: { a: 1, b: 2 },
        merged2: { a: 1, b: 2 },
        openIds: [1, 2],
        doneIds: [3],
        query: { a: "1", b: "two" },
      });
    });
  });

  it("rejects disallowed server imports in QuickJS", async () => {
    const disallowedJs = [
      "import fs from 'node:fs';",
      "const server = {",
      "  async fetch() { return Response.json({ ok: Boolean(fs) }); },",
      "};",
      "export default server;",
    ].join("\n");

    await withSql(async (sql) => {
      const result = await runSlateFetch({
        serverJs: disallowedJs,
        serverMeta: baseMeta(),
        sql,
        request: { method: "GET", url: "/" },
        deps: {},
      });
      expect(result.status).toBe(500);
      const payload = JSON.parse(result.body) as { error: string; message: string };
      expect(payload.error).toBe("server_error");
      expect(payload.message).toContain("slate_imports_disallowed:node:fs");
    });
  });

  it("filters KV list by prefix in SQL before the 500-row limit and skips expired/system rows", async () => {
    const listJs = [
      "const server = {",
      "  async fetch(req, env) {",
      "    const listed = await env.db.list('z:');",
      "    return Response.json({",
      "      keys: listed.map((entry) => entry.key),",
      "      values: listed.map((entry) => entry.value),",
      "      internal: await env.db.list('__slate_sys_'),",
      "    });",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    await withSql(async (sql) => {
      const meta = baseMeta();
      await applySlateMigrations(sql, meta.migrations);
      for (let i = 0; i < 550; i += 1) {
        sql.exec(
          "INSERT INTO _tock_kv (key, value_json, expires_at) VALUES (?, ?, ?)",
          `a:${String(i).padStart(4, "0")}`,
          JSON.stringify(i),
          null,
        );
      }
      sql.exec(
        "INSERT INTO _tock_kv (key, value_json, expires_at) VALUES (?, ?, ?)",
        "z:first",
        JSON.stringify("one"),
        null,
      );
      sql.exec(
        "INSERT INTO _tock_kv (key, value_json, expires_at) VALUES (?, ?, ?)",
        "z:second",
        JSON.stringify("two"),
        null,
      );
      sql.exec(
        "INSERT INTO _tock_kv (key, value_json, expires_at) VALUES (?, ?, ?)",
        "z:expired",
        JSON.stringify("old"),
        1_000,
      );
      sql.exec(
        "INSERT INTO _tock_kv (key, value_json, expires_at) VALUES (?, ?, ?)",
        "__slate_sys_email_day:2026-01-01",
        JSON.stringify(1),
        null,
      );

      const result = await runSlateFetch({
        serverJs: listJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/" },
        deps: { now: () => 2_000 },
      });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual({
        keys: ["z:first", "z:second"],
        values: ["one", "two"],
        internal: [],
      });
    });
  });

  it("supports HEAD fallback to GET and includes HEAD in 405 Allow when GET is allowed", async () => {
    const headJs = [
      "const server = {",
      "  async fetch(req, env) {",
      "    const r = env.router();",
      "    r.get('/api/items', (req, ctx) => ctx.json({ method: req.method }, 200, { 'x-test': 'yes' }));",
      "    return r.handle(req);",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    await withSql(async (sql) => {
      const meta = baseMeta();
      const head = await runSlateFetch({
        serverJs: headJs,
        serverMeta: meta,
        sql,
        request: { method: "HEAD", url: "/api/items" },
        deps: {},
      });
      expect(head.status).toBe(200);
      expect(head.headers["x-test"]).toBe("yes");
      expect(head.headers["content-type"]).toContain("application/json");
      expect(head.body).toBe("");

      const post = await runSlateFetch({
        serverJs: headJs,
        serverMeta: meta,
        sql,
        request: { method: "POST", url: "/api/items" },
        deps: {},
      });
      expect(post.status).toBe(405);
      expect(post.headers.allow).toContain("HEAD");
      expect(JSON.parse(post.body)).toEqual({
        error: "method_not_allowed",
        allowed: ["GET", "HEAD"],
      });
    });
  });

  it("normalizes trailing slashes on registered routes and scoped middleware", async () => {
    const trailingJs = [
      "const server = {",
      "  async fetch(req, env) {",
      "    const r = env.router();",
      "    const seen = [];",
      "    r.use('/api/', async (req, ctx, next) => { seen.push('api'); return await next(); });",
      "    r.get('/api/items/', (req, ctx) => ctx.json({ route: 'items' }));",
      "    r.get('/api/', (req, ctx) => ctx.json({ route: 'root', seen: seen.slice() }));",
      "    return r.handle(req);",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    await withSql(async (sql) => {
      const meta = baseMeta();
      const items = await runSlateFetch({
        serverJs: trailingJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/api/items" },
        deps: {},
      });
      expect(items.status).toBe(200);
      expect(JSON.parse(items.body)).toEqual({ route: "items" });

      const root = await runSlateFetch({
        serverJs: trailingJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/api/" },
        deps: {},
      });
      expect(root.status).toBe(200);
      expect(JSON.parse(root.body)).toEqual({ route: "root", seen: ["api"] });
    });
  });

  it("exposes full ufo exports when server.ts imports from ufo", async () => {
    const ufoImportJs = [
      "import { withLeadingSlash } from 'ufo';",
      "import * as ufo from 'ufo';",
      "const server = {",
      "  async fetch() {",
      "    return Response.json({",
      "      one: withLeadingSlash('api/items'),",
      "      two: ufo.withLeadingSlash('/already'),",
      "      hasWithLeadingSlash: typeof ufo.withLeadingSlash,",
      "      joined: ufo.joinURL('/api', 'items'),",
      "    });",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    await withSql(async (sql) => {
      const result = await runSlateFetch({
        serverJs: ufoImportJs,
        serverMeta: baseMeta(),
        sql,
        request: { method: "GET", url: "/" },
        deps: {},
      });
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual({
        one: "/api/items",
        two: "/already",
        hasWithLeadingSlash: "function",
        joined: "/api/items",
      });
    });
  });

  it("enforces a durable per-UTC-day email cap across separate fetch invocations", async () => {
    const emailJs = [
      "const server = {",
      "  async fetch(req, env) {",
      "    const attempts = req.url.includes('/one') ? 1 : 3;",
      "    const results = [];",
      "    for (let i = 0; i < attempts; i += 1) {",
      "      try {",
      "        results.push(await env.email.send({ subject: 'S' + i, text: 'T' + i }));",
      "      } catch (err) {",
      "        results.push({ error: String(err && err.message ? err.message : err) });",
      "      }",
      "    }",
      "    return Response.json({ results, internal: await env.db.list('__slate_sys_') });",
      "  },",
      "};",
      "export default server;",
    ].join("\n");
    await withSql(async (sql) => {
      const meta = baseMeta();
      await applySlateMigrations(sql, meta.migrations);
      const sent: Array<{ subject: string; text: string }> = [];
      const deps = {
        emailDailyCap: 2,
        now: () => Date.UTC(2026, 0, 10, 12, 0, 0),
        onEmail: (message: { subject: string; text: string; html?: string }) => {
          sent.push({ subject: message.subject, text: message.text });
        },
      };
      const first = await runSlateFetch({
        serverJs: emailJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/many" },
        deps,
      });
      expect(first.status).toBe(200);
      expect(JSON.parse(first.body)).toEqual({
        results: [
          { ok: true },
          { ok: true },
          { error: "email_daily_cap_exceeded:max_2" },
        ],
        internal: [],
      });

      const second = await runSlateFetch({
        serverJs: emailJs,
        serverMeta: meta,
        sql,
        request: { method: "GET", url: "/one" },
        deps,
      });
      expect(second.status).toBe(200);
      expect(JSON.parse(second.body)).toEqual({
        results: [{ error: "email_daily_cap_exceeded:max_2" }],
        internal: [],
      });
      expect(sent).toHaveLength(2);
    });
  });
});
