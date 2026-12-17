/** Zero-dependency metadata for Slate platform MCP tools, kept separate so Worker startup never loads Sucrase/QuickJS. */

export const SLATE_DISCOVER_TOPICS = ["index", "document", "product", "server", "packs"] as const;
export type SlateDiscoverTopic = (typeof SLATE_DISCOVER_TOPICS)[number];

export const SLATE_TOOL_DESCRIPTIONS = {
  discover:
    "Read the concise Tock Slate authoring guide. Topics: index (surfaces, workflow, guidance), document (HTML contract and lint rules), product (React/CSS rules, TDS and studio runtime libraries, allowed imports), server (server.ts contract with env.router(), sql tagged templates, env.fetch/secret, tools/prompts/events/cron/webhooks/views), packs (all 26 lazy utility packs).",
  publish:
    "Validate, compile, and publish a Slate app. Document apps take index.html; Product apps take app.tsx (or App.tsx) with a default export and may include relative components/CSS and server.ts. surface is optional and inferred from files (do not include both index.html and a product entry). New apps automatically receive a collision-free hybrid `<name>-<shortId>` slug (e.g. `tasks-7x4k9m` for `a-tasks-7x4k9m.kiko.works`); pass the returned `id` or full `slug` to publish a new version in place. Invalid bundles return { ok: false, issues } with file and rule diagnostics (line/column where applicable): fix every issue and publish again until ok is true. After publishing, share only the returned https://a-<slug>.kiko.works/ link, never /s/<slug>/ or /a/<slug>. Server migrations are applied idempotently when an applyMigrations callback is configured.",
  read:
    "Read a Slate app by id or slug. Omit file to return app metadata plus the sorted source file list; pass file (and optional 1-based inclusive startLine/endLine) to read an exact source line range. Pass versionId to inspect a historical version instead of the active one.",
  manage:
    'Manage Slate apps: action "list" (optional lifecycle/query filters), "versions" (idOrSlug), "restore" (idOrSlug + versionId), "archive"/"unarchive" (idOrSlug), "visibility" (idOrSlug + visibility), "create_share_link" (idOrSlug + optional versionId), "revoke_share_link" (idOrSlug), "subscribe_event" (idOrSlug + eventName + targetKind + targetId + optional promptTemplate), "unsubscribe_event" (optional idOrSlug + subscriptionId), or "list_event_subscriptions" (idOrSlug).',
  verify:
    "Run the Slate backend verifier on a server-backed app's active server.js: applies migrations twice to prove idempotency, runs supplied testRequests/testTools in an isolated database (or a GET /api/health probe when fetch is exported), confirms unlisted hosts are rejected, and returns recent recorded client/server errors from slate_errors.",
  logs:
    "List recent Slate client/server errors recorded for an app, optionally filtered by versionId and bounded by limit (default 20, max 100).",
} as const;

export const SLATE_PLATFORM_MCP_TOOLS = [
  {
    name: "slate_discover",
    description: SLATE_TOOL_DESCRIPTIONS.discover,
    scope: "read",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", enum: [...SLATE_DISCOVER_TOPICS] },
      },
    },
  },
  {
    name: "slate_publish",
    description: SLATE_TOOL_DESCRIPTIONS.publish,
    scope: "write",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        slug: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        surface: { type: "string", enum: ["document", "product"], description: "Optional; inferred from files (index.html => document, app.tsx => product)." },
        visibility: { type: "string", enum: ["private", "public"] },
        files: { type: "object", additionalProperties: { type: "string" } },
        reason: { type: "string" },
      },
      required: ["title", "files"],
    },
  },
  {
    name: "slate_read",
    description: SLATE_TOOL_DESCRIPTIONS.read,
    scope: "read",
    inputSchema: {
      type: "object",
      properties: {
        idOrSlug: { type: "string" },
        file: { type: "string" },
        startLine: { type: "number" },
        endLine: { type: "number" },
        versionId: { type: "string" },
      },
      required: ["idOrSlug"],
    },
  },
  {
    name: "slate_manage",
    description: SLATE_TOOL_DESCRIPTIONS.manage,
    scope: "write",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "versions",
            "restore",
            "archive",
            "unarchive",
            "visibility",
            "create_share_link",
            "revoke_share_link",
            "subscribe_event",
            "unsubscribe_event",
            "list_event_subscriptions",
          ],
        },
        idOrSlug: { type: "string" },
        versionId: { type: "string" },
        visibility: { type: "string", enum: ["private", "public"] },
        lifecycle: { type: "string", enum: ["active", "archived"] },
        query: { type: "string" },
        eventName: { type: "string" },
        targetKind: { type: "string", enum: ["routine", "agent"] },
        targetId: { type: "string" },
        promptTemplate: { type: "string" },
        subscriptionId: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "slate_verify",
    description: SLATE_TOOL_DESCRIPTIONS.verify,
    scope: "read",
    inputSchema: {
      type: "object",
      properties: {
        idOrSlug: { type: "string" },
        testRequests: {
          type: "array",
          items: {
            type: "object",
            properties: {
              method: { type: "string" },
              url: { type: "string" },
              headers: { type: "object", additionalProperties: { type: "string" } },
              body: { type: "string" },
            },
            required: ["url"],
          },
        },
        testTools: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              args: {},
            },
            required: ["name"],
          },
        },
      },
      required: ["idOrSlug"],
    },
  },
  {
    name: "slate_logs",
    description: SLATE_TOOL_DESCRIPTIONS.logs,
    scope: "read",
    inputSchema: {
      type: "object",
      properties: {
        idOrSlug: { type: "string" },
        versionId: { type: "string" },
        limit: { type: "number" },
      },
      required: ["idOrSlug"],
    },
  },
] as const;
