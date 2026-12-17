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

import { SLATE_AUTHORING_GUIDE } from "./slate-authoring.generated.js";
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
  "@kiko/ui",
  "@kiko/ui/headless",
  "@kiko/behaviors",
  "@kiko/amicro",
  "@bklitui/ui/charts",
  "sonner",
  "vaul",
  "@ui-sdk/react/<module>",
] as const;

const SLATE_LAZY_PACKS = [
  { specifier: "@tanstack/react-virtual", file: "packs/tanstack-react-virtual.js", use: "Virtualized lists, tables, and scroll blocks" },
  { specifier: "@tanstack/react-table", file: "packs/tanstack-react-table.js", use: "Sorting, filtering, and pagination with TDS Table" },
  { specifier: "@tanstack/react-query", file: "packs/tanstack-react-query.js", use: "Async data fetching, caching, and mutations" },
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
      return `${SLATE_AUTHORING_GUIDE}

## Detailed contracts
Call \`slate_discover({ topic })\` for: \`document\`, \`product\`, \`server\` (env.router(), env.sql, env.fetch, env.secret, tools, prompts, events, cron, webhooks, views), or \`packs\`. ${SLATE_LAZY_PACKS.length} lazy utility packs are available through the Product import map.`;
    case "document":
      return `## Document surface (index.html)

Documents are plain semantic HTML styled by the runtime. No React, no imports, no scripts/styles/iframes/forms/controls, and no external assets are allowed. Omit head boilerplate: the runtime injects document CSS, script, and probe.

- Start with one template: \`essay\`, \`brief\`, or \`post\`.
  - Essay/post: \`<article class="doc" data-template="post">...</article>\`.
  - Brief: \`<div class="brief"><header>...</header><article class="doc" data-template="brief">...</article><aside class="summary">...</aside></div>\`.
- Allowed classes: \`brief\`, \`byline\`, \`chart\`, \`chart-key\`, \`chart-plot\`, \`chart-scroll\`, \`axis\`, \`chronology\`, \`dek\`, \`doc\`, \`facts\`, \`figures\`, \`fill-ink\`, \`fill-line\`, \`fill-quiet\`, \`input\`, \`kv\`, \`l-body\`, \`l-outset\`, \`l-page\`, \`l-screen\`, \`minor\`, \`n\`, \`note\`, \`outcome\`, \`phase\`, \`results\`, \`sn\`, \`status\`, \`steps\`, \`summary\`, \`swatch\`.
- Headings stop at h3: h1 for the title, h2 for sections, h3 for subsections. No h4-h6.
- No UI chrome: no \`details\`, no tab roles, and no card, badge, chip, pill, tag, or tab classes.
- Every \`figure\` needs a \`figcaption\` stating the takeaway. \`figure.chart\` with more than one series needs \`ul.chart-key\`. Charts stay in the page: use \`l-body\`, \`l-outset\`, or \`l-page\`, never \`l-screen\`.
- \`.chart-scroll\` needs \`role="region"\`, \`tabindex="0"\`, and an accessible name.
- Code blocks are \`<pre><code class="language-ts">\`; inline code must not carry a \`language-*\` class.
- Use semantic blocks: \`table\`, \`blockquote\`, \`ol.chronology\`, \`ol.axis\`, \`dl.figures\`, \`p.note\`, \`span.sn\`, \`span.status\`. SVG-only classes are \`hair\`, \`ink\`, \`label\`, and \`meta\`.
- Forbidden: inline event handlers, inline \`style\` attributes, unsafe URLs (\`javascript:\`/\`vbscript:\`/\`data:\`/\`file:\`), external resource URLs, and extra bundle files beyond \`index.html\` plus optional \`server.ts\`.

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

The Product page loads the Slate runtime (TDS CSS, React import map, optional studio CSS) and mounts your default export into \`#root\`. You may build TDS-native UI with \`@tempoxyz/ds\` layout primitives and components, or build an expressive custom-CSS interface with \`@kiko/ui/headless\` primitives, UI SDK, Bklit charts, Amicro motion, and relative CSS files. Compose TDS layout primitives (\`Container\`, \`AppShell\`, \`AdminShell\`, \`Stack\`, \`Inline\`, \`Grid\`, \`Inset\`, \`Separator\`) directly when using TDS; do NOT wrap the whole page in \`<Surface>\`:

\`\`\`tsx
import { Button, Container, Grid, Inline, Inset, Separator, Stack, TextInput } from "@tempoxyz/ds";

export default function App() {
  return (
    <Container render={<main />} size="wide">
      <Inset block="24">
        <Stack gap="24">
          <Inline render={<header />} align="center" justify="between" gap="16">
            <h1>App Title</h1>
            <Button>Primary action</Button>
          </Inline>
          <Separator />
          <Grid fit="large" gap="24">
            <Stack gap="16">
              <TextInput.Group>
                <TextInput.Control placeholder="Search or add..." aria-label="Search or add" />
              </TextInput.Group>
            </Stack>
            <Stack gap="16">
              <p>Secondary panel</p>
            </Stack>
          </Grid>
        </Stack>
      </Inset>
    </Container>
  );
}
\`\`\`

Allowed imports only: ${ALLOWED_PRODUCT_IMPORTS}. Relative files (components, data, and \`.css\` stylesheets) must resolve to files in the app. No external origins, scripts, images, or fonts; same-origin \`/api/*\` requests and browser storage (e.g. \`idb-keyval\`) are allowed.

Studio runtime libraries (opt-in, lazy-loaded by import):
- \`@kiko/ui/headless\`: Base UI primitives for custom-styled interfaces (Button, Input, Dialog, Menu, Popover, Select, Combobox, Tabs, Accordion, Switch, Checkbox, Slider, Progress, Toggle, RadioGroup, Tooltip, NumberField). Compound parts use dot notation.
- \`@ui-sdk/react/<module>\`: specialized UI SDK controls (rating, timeline, carousel, date-picker, color-picker, etc.). Flat named imports.
- \`@bklitui/ui/charts\`: Bklit statistical charts (BarChart, Bar, BarXAxis, Grid, ChartTooltip, AreaChart, Area, LineChart, PieChart, etc.). Use Bklit for new charts instead of Recharts; include a text summary.
- \`@kiko/amicro\`: motion/transition components (FadeUp, ZoomIn, BlurText, ScrollReveal, etc.); respect reduced motion.
- \`vaul\` (Drawer), \`sonner\` (Toaster, toast), \`cmdk\` (Command), \`@kiko/behaviors\` (useCountdown, useDebounce, useUndoRedo).
- Custom CSS files: add relative \`.css\` files and import them from app.tsx (e.g. \`import "./styles.css"\`). CSS @import and external url() are rejected. Use relative CSS files instead of authoring \`<style>\` tags.

TDS layout primitives (use these instead of custom CSS wrappers):
- \`<Container size="wide" | "medium" | "narrow" | "full" gutter render={<main />}>\` — centers content at TDS breakpoints (\`wide\` = \`1280px\` default) with responsive inline gutters (\`24px\` → \`32px\`).
- \`<AppShell.Root>\` (\`Sidebar\`, \`Main\`, \`Header\`, \`Title\`, \`Trigger\`) or \`<AdminShell>\` (from \`@tempoxyz/ds/admin\`) — full multi-view application frame with sticky sidebar and mobile drawer.
- \`<Stack gap="0|4|8|12|16|24|32|48|64">\`, \`<Inline align="..." justify="start|center|end|between" gap="..." wrap>\`, \`<Grid fit="small|medium|large" | columns={...} gap="...">\`, \`<Inset space|inline|block="...">\`, \`<Separator />\`.
- \`<Surface size="small|medium|large">\` — use ONLY for discrete cards/panels inside a \`Grid\` or \`Stack\`, NEVER to wrap the whole page.

TDS rules:
- Compose \`@tempoxyz/ds\` components and layout primitives first. Do not rebuild buttons, inputs, dialogs, menus, tables, or charts from raw HTML, and avoid custom wrapper styles.
- Many \`@tempoxyz/ds\` exports are compound namespace objects (never render the bare namespace as \`<TextInput />\`, \`<Tabs />\`, \`<Dialog />\`, \`<Select />\`, \`<Progress />\`, \`<Field />\`, etc., which throws React #130). Always use their subcomponents:
  - \`<TextInput.Group><TextInput.Control value={v} onChange={(e) => setV(e.target.value)} placeholder="..." /></TextInput.Group>\` (parts: \`Group, Control, Prefix, Suffix, Clear\`)
  - \`<Tabs.Root defaultValue="a"><Tabs.List><Tabs.Tab value="a">Tab</Tabs.Tab></Tabs.List><Tabs.Panel value="a">...</Tabs.Panel></Tabs.Root>\`
  - \`<Dialog.Root><Dialog.Trigger ... /><Dialog.Popup><Dialog.Header><Dialog.Title>...</Dialog.Title></Dialog.Header><Dialog.Body>...</Dialog.Body></Dialog.Popup></Dialog.Root>\`
  - \`<Select.Root><Select.Trigger><Select.Value /></Select.Trigger><Select.Popup><Select.Item value="a">A</Select.Item></Select.Popup></Select.Root>\`
  - \`<Progress.Root value={pct}><Progress.Track><Progress.Indicator /></Progress.Track></Progress.Root>\`
  - \`<Field.Root><Field.Label>Label</Field.Label>...<Field.Error /></Field.Root>\`
- Only use \`style({...})\` for component-specific TDS tokens when a primitive prop isn't enough:
  - Colors: \`background.primary | background.secondary | background.elevated | container.regular | container.subtle | container.strong | content.primary | content.secondary | content.tertiary | content.accent | content.positive | content.negative | content.warning | line.primary | line.secondary | line.card\`
  - Radii: \`none | 3xs | 2xs | xs | sm | md | lg | xl | 2xl | full\`
  - Typography: \`display.d1..d2 | heading.h1..h4 | body.b1..b3 | body.b1Strong..b3Strong | label.l2..l3 | mono.m1 | value.v1..v3\`
  - Spacing: \`0 | 4 | 8 | 12 | 16 | 20 | 24 | 32 | 40 | 48\`, Shadows: \`small | regular | large\`, Borders: \`thin | regular | thick\`.
- Icons from \`@tempoxyz/ds/icons\` use bare PascalCase names without an \`Icon\` suffix (e.g. \`Plus\`, \`Check\`, \`Delete\`, \`Search\`, \`Settings\`, \`Refresh\`, \`Edit\`, \`ExternalLink\`).
- Put custom colors, lengths, and layout in relative CSS files; JSX inline \`style\` attributes with raw colors or lengths are rejected. Use TDS tokens through \`style({...})\` or relative CSS classes. Use \`style()\` and TDS tokens for TDS-native components.
- Do not author \`<style>\` tags; import relative CSS files instead. Do not use \`asChild\`; use the \`render\` prop.
- Label icon-only controls with \`aria-label\`. Give every element returned from \`.map()\` a stable \`key\`.
- Crypto and Tempo-branded TDS exports are excluded. Build generic layouts instead.
- The app must statically export a default component from the entry module (\`app.tsx\`, \`App.tsx\`, \`app.ts\`, \`App.ts\`, \`app.jsx\`, \`App.jsx\`, \`app.js\`, or \`App.js\`).

Lazy utility packs are available on demand:
${lazyPacksTable()}`;
    case "server":
      return `## server.ts contract

A backend app is a single \`server.ts\` module compiled with the app. Exports are optional unless needed:

- \`config\`: \`{ hosts?: string[], secrets?: { [name]: { host, header, prefix? } }, mcpServers?: string[] }\`. \`hosts\` becomes the \`env.fetch\` allowlist and the CSP connect-src allowlist for product pages; \`secrets\` binds Vault secret names to an exact host and header; \`mcpServers\` declares MCP servers callable through \`env.mcp\`.
- \`migrations\`: ordered SQLite migration strings applied to private \`env.sql\`. Multiple statements per string are allowed and validated individually. Forbidden keywords: \`ATTACH\`, \`DETACH\`, \`PRAGMA\`, \`VACUUM\`, \`LOAD_EXTENSION\`, \`TRIGGER\`; reserved identifier prefixes: \`_tock_\`, \`tock_\`, \`slate_\`, \`sqlite_\`, \`cf_\`, \`_cf_\`, \`pragma_\`. Applied migrations are hash-locked; change SQL only in a new migration.
- \`events\`: \`{ name, description }[]\` for events emitted with \`env.emit(name, payload)\`.
- \`tools\`: \`{ name, description, readOnly?, inputSchema? }[]\` MCP tools. Handler implementations live on the default export's \`tools\` map (or named \`tool_<name>\` exports).
- \`prompts\`: \`{ name, description }[]\` MCP prompts.
- \`cron\`: \`{ name, schedule }[]\` coalesced scheduled jobs with five-field cron expressions.
- \`export default { fetch(req, env, user), tools?, prompts?, cron?, webhooks?, views? }\`. \`fetch\` handles \`/api\` routes; \`webhooks\` and \`views\` are declared separately and invoked by the platform.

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
  surface: opt(union([lit("document"), lit("product")])),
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
  limit: opt(num({ minimum: 1, maximum: 100 })),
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
