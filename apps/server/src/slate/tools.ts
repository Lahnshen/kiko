import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { arr, lit, map, num, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import * as Effect from "effect/Effect";
import { resultJson } from "../runtime/tools/helpers.js";
import {
  listSlateLogs,
  manageSlateApp,
  publishSlateApp,
  readSlateApp,
  verifySlateApp,
  type SlateToolDeps,
} from "./tools-handlers.js";

export {
  listSlateLogs,
  manageSlateApp,
  publishSlateApp,
  readSlateApp,
  verifySlateApp,
  type SlateArtifactEvent,
  type SlateCallbackResult,
  type SlateEventSubscriptionsDeps,
  type SlateHelperDeps,
  type SlateLogsArgs,
  type SlateLogsResult,
  type SlateManageAction,
  type SlateManageArgs,
  type SlateManageFailure,
  type SlateManageResult,
  type SlateManageSuccess,
  type SlatePublishArgs,
  type SlatePublishError,
  type SlatePublishIssuesFailure,
  type SlatePublishResult,
  type SlateReadArgs,
  type SlateReadContent,
  type SlateReadFailure,
  type SlateReadListing,
  type SlateReadResult,
  type SlateToolDeps,
  type SlateToolRunner,
  type SlateVerifyArgs,
  type SlateVerifyFailure,
  type SlateVerifyResult,
  type SlateVerifySuccess,
  type SlateVersionRef,
} from "./tools-handlers.js";

import {
  SLATE_DISCOVER_TOPICS,
  SLATE_PLATFORM_MCP_TOOLS,
  SLATE_TOOL_DESCRIPTIONS,
  type SlateDiscoverTopic,
} from "./platform-mcp-meta.js";

export { SLATE_DISCOVER_TOPICS, SLATE_PLATFORM_MCP_TOOLS, type SlateDiscoverTopic };

const SLATE_BASE_IMPORTS = [
  "react",
  "react-dom/client",
  "react/jsx-runtime",
  "@tempoxyz/ds",
  "@tempoxyz/ds/admin",
  "@tempoxyz/ds/icons",
  "recharts",
] as const;

const SLATE_LAZY_PACKS = [
  { specifier: "@tanstack/react-virtual", file: "packs/tanstack-react-virtual.js", use: "Virtualized lists, tables, and scroll blocks" },
  { specifier: "@tanstack/react-table", file: "packs/tanstack-react-table.js", use: "Sorting, filtering, and pagination with TDS Table" },
  { specifier: "dayjs", file: "packs/dayjs.js", use: "Dates, durations, and calendar arithmetic" },
  { specifier: "@dnd-kit/core", file: "packs/dnd-kit-core.js", use: "Drag-and-drop context, sensors, and primitives" },
  { specifier: "@dnd-kit/sortable", file: "packs/dnd-kit-sortable.js", use: "Sortable lists and Kanban reordering" },
  { specifier: "@dnd-kit/utilities", file: "packs/dnd-kit-utilities.js", use: "dnd-kit CSS and ref helpers" },
  { specifier: "zod", file: "packs/zod.js", use: "Form and schema validation" },
  { specifier: "marked", file: "packs/marked.js", use: "Markdown parsing" },
  { specifier: "dompurify", file: "packs/dompurify.js", use: "HTML sanitization for rich text" },
  { specifier: "minisearch", file: "packs/minisearch.js", use: "Client-side fuzzy full-text search" },
  { specifier: "d3-dsv", file: "packs/d3-dsv.js", use: "CSV and TSV import and export" },
  { specifier: "swr", file: "packs/swr.js", use: "Data fetching, caching, and revalidation" },
  { specifier: "idb-keyval", file: "packs/idb-keyval.js", use: "IndexedDB key-value persistence" },
  { specifier: "zustand", file: "packs/zustand.js", use: "Lightweight client state stores" },
  { specifier: "immer", file: "packs/immer.js", use: "Immutable state updates" },
  { specifier: "fractional-indexing", file: "packs/fractional-indexing.js", use: "Ordering keys for reorderable lists" },
  { specifier: "es-toolkit", file: "packs/es-toolkit.js", use: "Typed utility helpers" },
  { specifier: "nanoid", file: "packs/nanoid.js", use: "Compact unique IDs" },
  { specifier: "motion/mini", file: "packs/motion-mini.js", use: "Lightweight UI animation" },
  { specifier: "react-resizable-panels", file: "packs/react-resizable-panels.js", use: "Resizable split panes" },
  { specifier: "cmdk", file: "packs/cmdk.js", use: "Command palette and quick switcher" },
  { specifier: "react-hook-form", file: "packs/react-hook-form.js", use: "Form state and validation" },
  { specifier: "hotkeys-js", file: "packs/hotkeys-js.js", use: "Keyboard shortcuts" },
  { specifier: "fflate", file: "packs/fflate.js", use: "In-browser compression and zip files" },
  { specifier: "diff", file: "packs/diff.js", use: "Text diffing and change summaries" },
] as const;

const ALLOWED_PRODUCT_IMPORTS = [
  ...SLATE_BASE_IMPORTS,
  ...SLATE_LAZY_PACKS.map((pack) => pack.specifier),
].join(", ");

function lazyPacksTable(): string {
  const rows = SLATE_LAZY_PACKS.map(
    (pack) => `| \`${pack.specifier}\` | \`${pack.file}\` | ${pack.use} |`,
  );
  return ["| Import | Runtime pack | Use for |", "| --- | --- | --- |", ...rows].join("\n");
}

function discoverGuide(topic: SlateDiscoverTopic): string {
  switch (topic) {
    case "index":
      return `# Tock Slate guide

Slate publishes small apps on two surfaces. Pick one surface per app.

## Surfaces
- **document**: semantic HTML article, brief, or post. No React, no imports, no build step. Validated by the Slate document linter.
- **product**: React 19 app compiled from \`app.tsx\` using \`@tempoxyz/ds\` plus an optional full-stack \`server.ts\`.

## Workflow
1. Call \`slate_discover({ topic })\` for the exact contract: \`document\`, \`product\`, \`server\`, or \`packs\`.
2. Build the source files. Document apps need \`index.html\`; Product apps need \`app.tsx\` with a default export mounting into \`#root\`.
3. Call \`slate_publish({ title, surface, files, ... })\` to validate, compile, store, and publish. Invalid bundles return \`{ ok: false, issues }\` with exact line diagnostics.
4. Call \`slate_verify({ idOrSlug, testRequests, testTools })\` for server-backed apps to prove migrations, routes, tools, and security checks.
5. Use \`slate_read\`, \`slate_logs\`, and \`slate_manage\` to inspect source, read recorded errors, list versions, restore, archive, or change visibility.

## Product TDS rules
- Import only: ${ALLOWED_PRODUCT_IMPORTS}.
- Compose TDS components first. Raw \`<button>\`, \`<input>\`, \`<table>\`, \`<select>\`, \`<details>\`, and similar controls are rejected; use \`Button\`, \`TextInput\`, \`Table\`, \`Select\`, \`Accordion\`, and friends.
- Use \`style({...})\` with TDS tokens (\`padding: "24"\`, \`color: "content.primary"\`, \`typography: "body.b2"\`) instead of raw colors or pixel lengths. Mark literals with \`!custom\`.
- Never render \`<style>\` tags or use \`asChild\`; use the \`render\` prop. Icon-only buttons need \`aria-label\`. Repeated elements in \`.map()\` need \`key\`.
- ${SLATE_LAZY_PACKS.length} lazy utility packs are available through the Product import map; nothing downloads until imported.

## Document rules
- Use \`<article class="doc" data-template="essay|brief|post">\` or a \`brief\` wrapper with header, article, and \`aside.summary\`.
- Headings stop at h3. No tabs, disclosures, cards, badges, chips, or pills. Every figure needs a figcaption with the takeaway.
- Validate with \`slate_publish\`; the same document lint rules run before saving.

## server.ts contract
Export \`config\` (\`hosts\`, \`secrets\`), optional \`migrations\`, \`events\`, \`tools\`, \`prompts\`, \`cron\`, and a default \`{ fetch(req, env, user) }\`. Inside \`server.ts\`:
- \`env.router()\` builds routes with \`get\`, \`post\`, \`patch\`, \`put\`, \`delete\`, and \`handle(req)\`.
- \`env.sql\` is private SQLite; use the \`sql\` tagged template for safe parameters: \`\`env.sql(sql\`SELECT * FROM notes WHERE id = \${id}\`)\`\` or \`\`env.sql\`...\`\`.
- \`env.db\` is private KV; \`env.fetch\` reaches declared \`hosts\`; \`env.secret(name)\` resolves declared secrets; \`env.emit\`, \`env.broadcast\`, \`env.email\`, and \`env.ai\` cover events and integrations.
- Store durable state in \`env.sql\`, keep handlers idempotent, and return explicit error statuses.`;
    case "document":
      return `## Document surface (index.html)

Documents are plain semantic HTML styled by the runtime. No React, no imports, and no script tags are allowed.

- Start with one template: \`essay\`, \`brief\`, or \`post\`.
  - Essay/post: \`<article class="doc" data-template="post">...</article>\`.
  - Brief: \`<div class="brief"><header>...</header><article class="doc" data-template="brief">...</article><aside class="summary">...</aside></div>\`.
- Allowed classes: \`brief\`, \`byline\`, \`chart\`, \`chart-key\`, \`chart-plot\`, \`chart-scroll\`, \`axis\`, \`chronology\`, \`dek\`, \`doc\`, \`facts\`, \`figures\`, \`fill-ink\`, \`fill-line\`, \`fill-quiet\`, \`input\`, \`kv\`, \`l-body\`, \`l-outset\`, \`l-page\`, \`l-screen\`, \`minor\`, \`n\`, \`note\`, \`outcome\`, \`phase\`, \`results\`, \`sn\`, \`status\`, \`steps\`, \`summary\`, \`swatch\`.
- Headings stop at h3: h1 for the title, h2 for sections, h3 for subsections. No h4-h6.
- No UI chrome: no \`details\`, no tab roles, and no card, badge, chip, pill, tag, or tab classes.
- Every \`figure\` needs a \`figcaption\` stating the takeaway. \`figure.chart\` with more than one series needs \`ul.chart-key\`. Charts stay in the page: use \`l-body\`, \`l-outset\`, or \`l-page\`, never \`l-screen\`.
- \`.chart-scroll\` needs \`role="region"\`, \`tabindex="0"\`, and an accessible name.
- Code blocks are \`<pre><code class="language-ts">\`; inline code must not carry a \`language-*\` class.
- Use semantic blocks: \`table\`, \`blockquote\`, \`ol.chronology\`, \`ol.axis\`, \`dl.figures\`, \`p.note\`, \`span.sn\`, \`span.status\`.

Minimal brief:
\`\`\`html
<div class="brief">
  <header><h1>Weekly Brief</h1><p class="dek">One-sentence takeaway.</p></header>
  <article class="doc" data-template="brief">
    <h2>Decision</h2>
    <p>Body copy with a <span class="status">clear outcome</span>.</p>
    <p class="note">Caveat.</p>
  </article>
  <aside class="summary"><h2>Summary</h2><ul><li>Point one.</li></ul></aside>
</div>
\`\`\``;
    case "product":
      return `## Product surface (app.tsx)

The Product page renders full-screen on a crisp Tempo Light canvas (\`#ffffff\` background, \`#000000\` primary ink, Inter + JetBrains Mono fonts) and auto-mounts your default export inside an ErrorBoundary. Build wide, full-viewport layouts — NEVER wrap the whole page in a single \`<Surface>\` card or a narrow left-aligned box:

\`\`\`tsx
import { Button, Separator, Stack, TextInput, style } from "@tempoxyz/ds";

const shell = style({ minHeight: "100dvh !custom", backgroundColor: "background.primary", color: "content.primary" });
const inner = style({ maxWidth: "1200px !custom", marginInline: "auto !custom", paddingInline: "32" });
const topbar = style({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "16",
  paddingBlock: "20",
  borderBottom: "1px solid var(--z-tds_2f_web-color-line-primary) !custom",
});
const mainGrid = style({
  display: "grid",
  gridTemplateColumns: "minmax(0, 1.35fr) minmax(0, 1fr) !custom",
  gap: "40",
  paddingBlock: "32",
  alignItems: "start",
});
const monoLabel = style({ typography: "mono.m1", color: "content.secondary" });

export default function App() {
  return (
    <div {...shell()}>
      <div {...inner()}>
        <header {...topbar()}>
          <strong {...style({ typography: "heading.h3" })()}>App Title</strong>
          <Button>Primary action</Button>
        </header>
        <main {...mainGrid()}>
          <Stack gap="20">
            <span {...monoLabel()}>SECTION · LIVE</span>
            <TextInput.Group>
              <TextInput.Control placeholder="Search or add..." aria-label="Search or add" />
            </TextInput.Group>
          </Stack>
          <Stack gap="16">
            <Separator />
          </Stack>
        </main>
      </div>
    </div>
  );
}
\`\`\`

Allowed imports only: ${ALLOWED_PRODUCT_IMPORTS}. No other packages, CSS files, or external scripts. Relative imports must resolve to a file in the app.

Layout & visual craft rules (Tempo editorial standard):
- Always build **full-screen, centered wide layouts** (\`maxWidth: "1200px !custom"\`, \`marginInline: "auto !custom"\`, generous \`paddingInline: "32"\` or \`<AppShell.Root>\` for multi-view tools). NEVER wrap the entire app in \`<Surface>\` (which renders a bordered card) and NEVER left-align a narrow \`maxWidth\` block.
- Use whitespace, hairline \`<Separator />\` dividers, crisp typography (\`heading.h1..h3\`, \`body.b1..b2\`), and tabular monospace (\`typography: "mono.m1"\`) for counts, dates, and indices instead of nesting gray boxes inside gray boxes. Use \`<Surface>\` only for discrete secondary panels or hero cards.
- Default canvas is crisp Tempo Light (\`#ffffff\`, pure black primary buttons, high-contrast ink). Use responsive multi-column grids on desktop (e.g. controls/list on the left, visual/chart/summary on the right) that collapse cleanly on mobile.

TDS rules:
- Compose \`@tempoxyz/ds\` components and layout primitives first. Do not rebuild buttons, inputs, dialogs, menus, tables, or charts from raw HTML.
- Many \`@tempoxyz/ds\` exports are compound namespace objects (never render the bare namespace as \`<TextInput />\`, \`<Tabs />\`, \`<Dialog />\`, \`<Select />\`, \`<Progress />\`, \`<Field />\`, etc., which throws React #130). Always use their subcomponents:
  - \`<TextInput.Group><TextInput.Control value={v} onChange={(e) => setV(e.target.value)} placeholder="..." /></TextInput.Group>\` (parts: \`Group, Control, Prefix, Suffix, Clear\`)
  - \`<Tabs.Root defaultValue="a"><Tabs.List><Tabs.Tab value="a">Tab</Tabs.Tab></Tabs.List><Tabs.Panel value="a">...</Tabs.Panel></Tabs.Root>\`
  - \`<Dialog.Root><Dialog.Trigger ... /><Dialog.Popup><Dialog.Header><Dialog.Title>...</Dialog.Title></Dialog.Header><Dialog.Body>...</Dialog.Body></Dialog.Popup></Dialog.Root>\`
  - \`<Select.Root><Select.Trigger><Select.Value /></Select.Trigger><Select.Popup><Select.Item value="a">A</Select.Item></Select.Popup></Select.Root>\`
  - \`<Progress.Root value={pct}><Progress.Track><Progress.Indicator /></Progress.Track></Progress.Root>\`
  - \`<Field.Root><Field.Label>Label</Field.Label>...<Field.Error /></Field.Root>\`
- Use \`style({...})\` for app-specific layout and typography. Write real TDS tokens without the category prefix:
  - Colors: \`background.primary | background.secondary | background.elevated | container.regular | container.subtle | container.strong | content.primary | content.secondary | content.tertiary | content.accent | content.positive | content.negative | content.warning | line.primary | line.secondary | line.card\`
  - Radii: \`none | 3xs | 2xs | xs | sm | md | lg | xl | 2xl | full\` (not \`s\`, \`m\`, or \`max\`)
  - Typography: \`display.d1..d2 | heading.h1..h4 | body.b1..b3 | body.b1Strong..b3Strong | label.l2..l3 | mono.m1 | value.v1..v3\`
  - Spacing: \`0 | 4 | 8 | 12 | 16 | 20 | 24 | 32 | 40 | 48\`, Shadows: \`small | regular | large\`, Borders: \`thin | regular | thick\`. Use \`!custom\` for literal values such as \`"12px !custom"\`.
- Icons from \`@tempoxyz/ds/icons\` use bare PascalCase names without an \`Icon\` suffix (e.g. \`Plus\`, \`Check\`, \`Delete\`, \`Search\`, \`Settings\`, \`Refresh\`, \`Edit\`, \`ExternalLink\`).
- Do not use inline \`style\` with raw colors or lengths. Use \`style()\` and tokens.
- Do not render \`<style>\` tags. Do not use \`asChild\`; use the \`render\` prop.
- Label icon-only controls with \`aria-label\`. Give every element returned from \`.map()\` a stable \`key\`.
- Crypto and Tempo-branded TDS exports are excluded. Build generic layouts instead.
- The app must statically export a default component from the entry module (\`app.tsx\`, \`app.ts\`, \`app.jsx\`, or \`app.js\`).

Lazy utility packs are available on demand:
${lazyPacksTable()}`;
    case "server":
      return `## server.ts contract

A backend app is a single \`server.ts\` module compiled with the app. Exports are optional unless needed:

- \`config\`: \`{ hosts?: string[], secrets?: { [name]: { host, header, prefix? } } }\`. \`hosts\` becomes the CSP connect-src allowlist and \`env.fetch\` allowlist; \`secrets\` binds Vault secret names to an exact host and header.
- \`migrations\`: ordered SQLite migration strings applied once to private \`env.sql\`. Never reference \`_tock_*\`, \`sqlite_*\`, \`PRAGMA\`, \`ATTACH\`, \`TRIGGER\`, or multiple statements in one migration.
- \`events\`: \`{ name, description }[]\` for events emitted with \`env.emit(name, payload)\`.
- \`tools\`: \`{ name, description, readOnly?, inputSchema? }[]\` MCP tools. Handler implementations live on the default export's \`tools\` map (or named \`tool_<name>\` exports).
- \`prompts\`: \`{ name, description }[]\` MCP prompts.
- \`cron\`: \`{ name, schedule }[]\` coalesced scheduled jobs with five-field cron expressions.
- \`export default { fetch(req, env, user), tools?, prompts?, cron? }\`.

Runtime environment inside \`server.ts\`:
- \`env.router()\`: route builder with \`get\`, \`post\`, \`patch\`, \`put\`, \`delete\`, and \`handle(request)\`. Handlers receive \`(req, params)\` and may return a value (JSON), a string, a \`Response\`, or throw an error with \`status\` and \`code\`.
- \`env.sql\`: private SQLite. Use the \`sql\` tagged template to bind values safely, for example \`\`await env.sql(sql\`INSERT INTO notes (id, body) VALUES (\${id}, \${body})\`)\`\` or \`\`await env.sql\`SELECT * FROM notes\`\`. Query results expose \`{ rows, rowsRead, rowsWritten, truncated }\`.
- \`env.db\`: private KV with \`get(key)\`, \`set(key, value, ttlSeconds?)\`, \`delete(key)\`, \`list(prefix)\`.
- \`env.fetch(url, init)\`: HTTPS fetch only to declared \`config.hosts\`, with SSRF protection and response caps.
- \`env.secret(name)\`: origin-locked secret placeholder for declared secrets; inject it only into the bound host and header.
- \`env.emit(name, payload)\`, \`env.broadcast(topic, payload)\`, \`env.email.send({ subject, text, html? })\`, \`env.ai.complete({ prompt, model? })\`.

Rules: return explicit error responses, parse external input at the boundary, store durable state in \`env.sql\`, keep request handlers idempotent, and never expose secrets to client code.

Example:
\`\`\`ts
export const config = { hosts: [] };
export const migrations = [
  "CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)",
];
export const events = [{ name: "note.created", description: "A note was created." }];
export const tools = [
  { name: "list_notes", description: "List notes.", readOnly: true, inputSchema: { type: "object", properties: {} } },
];
export const prompts = [{ name: "summary", description: "Summarize notes." }];
export const cron = [{ name: "cleanup", schedule: "0 9 * * *" }];

const router = env.router();

router.get("/api/notes", async () => {
  const result = await env.sql\`SELECT id, body FROM notes ORDER BY id\`;
  return { notes: result.rows };
});

router.post("/api/notes", async (req) => {
  const body = await req.json();
  if (!body || typeof body.id !== "string" || typeof body.body !== "string") {
    return Response.json({ error: "invalid_body" }, { status: 400 });
  }
  await env.sql(sql\`INSERT INTO notes (id, body) VALUES (\${body.id}, \${body.body})\`);
  await env.emit("note.created", { id: body.id });
  return Response.json({ ok: true, id: body.id }, { status: 201 });
});

export default {
  fetch(req, env) {
    return router.handle(req);
  },
  tools: {
    async list_notes(_args, env) {
      const result = await env.sql\`SELECT id, body FROM notes ORDER BY id\`;
      return { notes: result.rows };
    },
  },
};
\`\`\``;
    case "packs":
      return `## Lazy utility packs (${SLATE_LAZY_PACKS.length})

Product apps import these through the pinned import map. Each pack loads only when imported, so keep imports static and only pull what the UI uses.

${lazyPacksTable()}

All of these specifiers are already allowed by the Slate product validator and mapped in the Product HTML import map. No other package is available.`;
  }
}

export interface SlateDiscoverResult {
  readonly ok: boolean;
  readonly topic: string;
  readonly topics: readonly SlateDiscoverTopic[];
  readonly guide?: string;
  readonly error?: string;
}

export function discoverSlate(topic?: SlateDiscoverTopic): SlateDiscoverResult {
  if (topic !== undefined && !(SLATE_DISCOVER_TOPICS as readonly string[]).includes(topic)) {
    return {
      ok: false,
      error: "unknown_topic",
      topic: String(topic),
      topics: SLATE_DISCOVER_TOPICS,
    };
  }
  const resolved = topic ?? "index";
  return {
    ok: true,
    topic: resolved,
    topics: SLATE_DISCOVER_TOPICS,
    guide: discoverGuide(resolved),
  };
}

const SlateDiscoverParams = obj({
  topic: opt(union([lit("index"), lit("document"), lit("product"), lit("server"), lit("packs")])),
});

const SlatePublishParams = obj({
  id: opt(str({ minLength: 1 })),
  slug: opt(str({ minLength: 1 })),
  title: str({ minLength: 1 }),
  description: opt(str()),
  surface: union([lit("document"), lit("product")]),
  visibility: opt(union([lit("private"), lit("public")])),
  files: map(str()),
  reason: opt(str()),
});

const SlateReadParams = obj({
  idOrSlug: str({ minLength: 1 }),
  file: opt(str({ minLength: 1 })),
  startLine: opt(num({ minimum: 1 })),
  endLine: opt(num({ minimum: 1 })),
  versionId: opt(str({ minLength: 1 })),
});

const SlateManageParams = obj({
  action: union([
    lit("list"),
    lit("versions"),
    lit("restore"),
    lit("archive"),
    lit("unarchive"),
    lit("visibility"),
    lit("create_share_link"),
    lit("revoke_share_link"),
    lit("subscribe_event"),
    lit("unsubscribe_event"),
    lit("list_event_subscriptions"),
  ]),
  idOrSlug: opt(str({ minLength: 1 })),
  versionId: opt(str({ minLength: 1 })),
  visibility: opt(union([lit("private"), lit("public")])),
  lifecycle: opt(union([lit("active"), lit("archived")])),
  query: opt(str()),
  eventName: opt(str({ minLength: 1 })),
  targetKind: opt(union([lit("routine"), lit("agent")])),
  targetId: opt(str({ minLength: 1 })),
  promptTemplate: opt(str()),
  subscriptionId: opt(str({ minLength: 1 })),
});

const SlateVerifyRequestParam = obj({
  method: opt(str()),
  url: str({ minLength: 1 }),
  headers: opt(map(str())),
  body: opt(str()),
});

const SlateVerifyToolParam = obj({
  name: str({ minLength: 1 }),
  args: opt(unknown()),
});

const SlateVerifyParams = obj({
  idOrSlug: str({ minLength: 1 }),
  testRequests: opt(arr(SlateVerifyRequestParam)),
  testTools: opt(arr(SlateVerifyToolParam)),
});

const SlateLogsParams = obj({
  idOrSlug: str({ minLength: 1 }),
  versionId: opt(str({ minLength: 1 })),
  limit: opt(num({ minimum: 1, maximum: 200 })),
});

export function createSlateExtension(deps: SlateToolDeps): Extension {
  const run = <A, E>(effect: Effect.Effect<A, E, never>): Promise<A> =>
    deps.domain.runPromise(effect);

  const discoverTool = defineTool({
    name: "slate_discover",
    description: SLATE_TOOL_DESCRIPTIONS.discover,
    parameters: SlateDiscoverParams,
    replay: "safe",
    execute: async (args) => resultJson(discoverSlate(args.topic)),
  });

  const publishTool = defineTool({
    name: "slate_publish",
    description: SLATE_TOOL_DESCRIPTIONS.publish,
    parameters: SlatePublishParams,
    execute: async (args) => resultJson(await run(publishSlateApp(deps, args))),
  });

  const readTool = defineTool({
    name: "slate_read",
    description: SLATE_TOOL_DESCRIPTIONS.read,
    parameters: SlateReadParams,
    replay: "safe",
    execute: async (args) => resultJson(await run(readSlateApp(deps, args))),
  });

  const manageTool = defineTool({
    name: "slate_manage",
    description: SLATE_TOOL_DESCRIPTIONS.manage,
    parameters: SlateManageParams,
    execute: async (args) => resultJson(await run(manageSlateApp(deps, args))),
  });

  const verifyTool = defineTool({
    name: "slate_verify",
    description: SLATE_TOOL_DESCRIPTIONS.verify,
    parameters: SlateVerifyParams,
    replay: "safe",
    execute: async (args) => resultJson(await run(verifySlateApp(deps, args))),
  });

  const logsTool = defineTool({
    name: "slate_logs",
    description: SLATE_TOOL_DESCRIPTIONS.logs,
    parameters: SlateLogsParams,
    replay: "safe",
    execute: async (args) => resultJson(await run(listSlateLogs(deps, args))),
  });

  return defineExtension({
    name: "kiko.slate",
    tools: [discoverTool, publishTool, readTool, manageTool, verifyTool, logsTool],
  });
}
