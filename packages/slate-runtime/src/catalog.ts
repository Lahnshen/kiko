import manifest from "./generated-manifest.json";
import { SLATE_LAZY_PACKS } from "./lazy-packs";
export { TDS_EXCLUDED_EXPORTS } from "./excluded";

export const TDS_ALLOWED_IMPORTS: ReadonlySet<string> = new Set([
  "react",
  "react-dom/client",
  "react/jsx-runtime",
  "@tempoxyz/ds",
  "@tempoxyz/ds/admin",
  "@tempoxyz/ds/icons",
  "recharts",
  ...SLATE_LAZY_PACKS.map((pack) => pack.specifier),
]);

export interface TdsExportManifest {
  readonly version: string;
  readonly web: readonly string[];
  readonly admin: readonly string[];
  readonly icons: readonly string[];
}

export const TDS_EXPORT_MANIFEST: TdsExportManifest = {
  version: manifest.version,
  web: manifest.web,
  admin: manifest.admin,
  icons: manifest.icons,
};

const SLATE_DOC_SECTIONS = {
  product: `## Product surface (app.tsx)

The Product page loads \`/slate-runtime/v2/tds.css\`, an import map, and your entry module in crisp Tempo Light (\`#fff\` canvas, \`#000\` ink). Mount React yourself into \`#root\`:

\`\`\`tsx
import { createRoot } from "react-dom/client";
import { Button, Stack, style } from "@tempoxyz/ds";

const shell = style({
  maxWidth: "1200px !custom",
  marginInline: "auto !custom",
  paddingInline: "32px !custom",
  paddingBlock: "24px !custom",
  display: "grid",
  gap: "32",
});
const topbar = style({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  paddingBottom: "20",
  borderBottom: "1px solid rgba(0, 0, 0, 0.12) !custom",
});

function App() {
  return (
    <div {...shell()}>
      <header {...topbar()}>
        <h1>Workspace</h1>
        <Button>New item</Button>
      </header>
      <main>
        <Stack gap="16">
          <p>Full-screen editorial layout on the open canvas.</p>
        </Stack>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
\`\`\`

Allowed imports only: ${[...TDS_ALLOWED_IMPORTS].join(", ")}. No other packages, CSS files, or external scripts.

Components available from @tempoxyz/ds: ${manifest.web.join(", ")}.

Rules:
- Full-screen wide layout first: NEVER wrap the whole app in a \`<Surface>\` box or narrow left-aligned card. Center a wide \`1200px\`–\`1280px\` editorial shell directly on the clean white canvas with generous whitespace, hairline dividers, and multi-column desktop grids (\`repeat(auto-fit, ...)\` or \`1.2fr 0.8fr\`).
- Compose TDS components and layout primitives first. Do not rebuild buttons, inputs, dialogs, menus, tables, or charts from raw HTML.
- Compound TDS namespaces (never render the bare namespace directly, which causes React #130): \`TextInput\` (\`<TextInput.Group><TextInput.Control /></TextInput.Group>\`), \`Tabs\` (\`Root/List/Tab/Panel\`), \`Dialog\` (\`Root/Trigger/Popup/Header/Title/Body/Close\`), \`Select\` (\`Root/Trigger/Value/Popup/Item\`), \`Progress\` (\`Root/Track/Indicator\`), \`Field\` (\`Root/Label/Error\`), \`Empty\` (\`Root/Title/Description/Actions\`), \`Accordion\`, \`Popover\`, \`Menu\`, \`Drawer\`, \`Tooltip\`, \`Slider\`, \`RadioGroup\`, \`NumberField\`, \`DatePicker\`, \`Fieldset\`, \`AppShell\`, \`AdminShell\`.
- Use \`style({...})\` for app-specific layout and typography. The runtime shim resolves TDS tokens to CSS variables; no Zyzz compiler step is needed.
- Token values are written without the category prefix: \`padding: "24"\`, \`color: "content.primary"\`, \`borderRadius: "xs"\`, \`boxShadow: "regular"\`, \`typography: "body.b2"\` (and \`mono.m1\` for dates/counts/indices). Use \`!custom\` for a literal value (for example \`"12px !custom"\`).
- Keep one primary action per section, label icon-only controls with aria-label, and preserve native semantics.
- Crypto and Tempo-branded TDS exports are intentionally unavailable. Build generic layouts instead.`,

  document: `## Document surface (index.html)

Documents are plain semantic HTML styled by \`/slate-runtime/v2/document/document.css\` and enhanced by \`script.js\` (with lazy \`highlight.js\`). No React and no JavaScript imports are allowed.

Start from one of the templates: \`essay\`, \`brief\`, or \`post\` (\`<article class="doc" data-template="post">\`). Wrap \`brief\` in \`<div class="brief">\` with header, article, and \`aside.summary\`.

Allowed classes: \`${["brief", "byline", "chart", "chart-key", "chart-plot", "chart-scroll", "axis", "chronology", "dek", "doc", "facts", "figures", "fill-ink", "fill-line", "fill-quiet", "input", "kv", "l-body", "l-outset", "l-page", "l-screen", "minor", "n", "note", "outcome", "phase", "results", "sn", "status", "steps", "summary", "swatch"].join(", ")}\`.

Rules:
- Headings stop at h3: use h1 for the title, h2 for sections, h3 for subsections. No h4-h6.
- Every \`figure\` needs a \`figcaption\` that states the takeaway; \`figure.chart\` with more than one series needs \`ul.chart-key\`.
- Use semantic blocks: table, blockquote, pre > code.language-*, ol.chronology, ol.axis, dl.figures, p.note, span.sn, span.status.
- Charts stay inside the page width; \`.chart-scroll\` needs role="region", tabindex="0", and an accessible name.
- No UI chrome in documents: no tabs, disclosures (\`details\`), badges, chips, cards, or pills.
- Code blocks use \`<pre><code class="language-ts">\`; the script highlights them when they approach the viewport.
- Validate the HTML before saving with \`Document.lint(html, { page: true })\` from \`@kiko/slate-runtime/document-lint\`.`,

  styling: `## Runtime style shim

\`style(definition)\` returns a callable that produces React props: \`<section {...styles.panel()} />\`. Declarations may include literal CSS values or TDS token keys; tokens resolve to \`var(--z-tds_2f_web-...)\`.

\`\`\`ts
import { style } from "@tempoxyz/ds";
const card = style({
  display: "grid",
  gap: "16",
  padding: "24",
  color: "content.primary",
  backgroundColor: "background.elevated",
  borderRadius: "xs",
  borderWidth: "thin",
  boxShadow: "regular",
  typography: "body.b2",
});
\`\`\`

Supported token categories: color, spacing, radius, typography, borderWidth, transitionDuration, ease, shadow, plus fontSize, fontFamily, opacity, outlineOffset, outlineWidth, zIndex, aspect, scale. Mark literal values with \`!custom\` when a value could be mistaken for a token key. Pass \`{ className, style }\` to the callable to merge overrides.`,

  server: `## server.ts contract

A backend app is a single \`server.ts\` module. Exports are optional unless needed:

- \`config\`: \`{ hosts?: string[], secrets?: string[] | Record<string, { host, header, prefix? }>, mcpServers?: string[] }\`. \`hosts\` becomes the CSP connect-src allowlist and \`env.fetch\` allowlist; \`secrets\` declares Vault secret names exposed through \`env.secret(name)\`; \`mcpServers\` lists the MCP servers \`env.mcp.call\`/\`env.mcp.list\` may use.
- \`migrations\`: ordered SQLite migration strings applied once to this app's private SQLite.
- \`events\`: \`{ name, description }[]\` for events emitted with \`env.emit(name, payload)\`, which wakes subscribed Tock routines and automations (subscribe with \`slate_manage\` action \`subscribe_event\`).
- \`tools\`: MCP tools with name, description, input schema, and handler.
- \`prompts\`: MCP prompts.
- \`export const views = [{ uri: "slate://views/...", name, description, mimeType?, run }]\`: custom MCP resources served by \`/mcp\`; \`run\` resolves the resource contents for the requested URI.
- \`export const webhooks = [...]\`: inbound webhooks (\`{ name, description, secretName?, run }\`). Each is served at signed \`POST /s/:slug/webhook/:name\`; the handler receives \`(payload, { env, headers, deliveryId })\`.
- \`export const cron = [...]\`: \`{ name, schedule }\` five-field cron jobs. The deterministic Durable Object scheduler runs them directly on time with zero LLM calls.
- \`export default { async fetch(req, env, user) }\`: HTTP routes (including \`/api/*\`), WebSocket upgrades, and server-rendered responses.

Version-pinned revocable share links: \`slate_manage\` actions \`create_share_link\` and \`revoke_share_link\` mint and revoke a link for a private app, pinned to a specific version. Share URLs use \`?__slate_share=<token>\`; the edge forwards them with \`x-kiko-slate-viewer: share\` and the backend serves the pinned version read-only.

Runtime environment bindings: \`env.router()\`, \`env.url\`, \`env.sql\` (private per-app SQLite), \`env.db\` (private KV), \`env.fetch(url, init)\` (only to declared hosts), \`env.secret(name)\` (declared secrets), \`env.emit(event, data)\`, \`env.broadcast(channel, message)\`, \`env.email(...)\`, \`env.ai(...)\`, \`env.notify({ title, body, urgency? })\`, and \`env.mcp.call(server, tool, args)\` / \`env.mcp.list(server)\`.

### Router (\`env.router()\`, rou3 + ufo)

\`env.router()\` returns a route builder with \`get\`, \`post\`, \`patch\`, \`put\`, \`delete\`, \`use\`, and \`handle(req)\`. Register routes with \`const r = env.router(); r.get("/api/items/:id", handler); return r.handle(req);\`.

- Patterns support named params (\`:id\`), optional segments (\`/items/:id?\`), and rou3 wildcards (\`/files/**\`).
- \`r.use(handler)\` attaches global middleware; \`r.use("/api/admin/**", handler)\` scopes middleware to matching paths. Middleware receives \`(req, ctx, next)\`.
- Handlers receive \`(req, ctx)\` where \`ctx.params\` holds path params (also on \`ctx.param(name)\`), \`ctx.query\` holds the parsed query object, \`ctx.url\`, \`ctx.user\`, and \`ctx.env\`.
- Return a \`Response\` or plain JSON value, or use \`ctx.json(data, status?)\` / \`ctx.text(body, status?)\` for explicit responses. Unknown methods return 405 with \`Allow\`, unmatched paths return 404.
- \`env.url\` is the \`ufo\` URL helper (\`parseURL\`, \`withQuery\`, \`joinURL\`, \`encodeURL\`, and friends) for building and normalizing URLs inside \`server.ts\`.

### On-demand server imports

\`server.ts\` may statically import these server helper packs on demand: \`valibot\`, \`defu\`, \`es-toolkit\`, and \`ufo\`. Import only the functions you need. No other bare package imports are allowed.

### Notifications, MCP, webhooks, cron

- \`await env.notify({ title, body, urgency? })\` sends a workspace notification; \`urgency\` is \`"low"\`, \`"normal"\`, or \`"urgent"\` (default \`"normal"\`).
- \`await env.mcp.list(server)\` lists tools on an allowed MCP server, and \`await env.mcp.call(server, tool, args)\` invokes one. The server must be declared in \`config.mcpServers\`; undeclared servers throw \`mcp_server_not_allowed\`.
- \`await env.emit(name, payload)\` announces a declared event and wakes subscribed Tock routines and automations (managed through \`slate_manage\` action \`subscribe_event\`).
- \`export const views = [{ uri: "slate://views/...", name, description, mimeType?, run }]\` exposes custom resources through the app's \`/mcp\` server alongside tools and prompts.
- \`export const webhooks = [{ name, description, secretName?, run }]\` registers signed inbound webhooks at \`POST /s/:slug/webhook/:name\`. Handlers run as \`run(payload, { env, headers, deliveryId })\`; verify or rely on the platform signature check when \`secretName\` is set.
- \`export const cron = [{ name, schedule }]\` registers five-field cron jobs. The deterministic Durable Object scheduler invokes the handler directly when due with zero LLM calls; implement \`cron: { async <name>(env) { ... } }\` or a matching named export.

### Live updates & presence

- \`new WebSocket("/ws")\`: Hibernatable WebSockets with per-app presence. Clients receive \`presence.state\`, \`presence.join\`, and \`presence.leave\` frames; server code fans events out to sockets and SSE subscribers with \`env.broadcast(topic, payload)\`.
- \`new EventSource("/events")\`: Server-Sent Events (SSE) stream with \`Last-Event-ID\` catch-up. Each broadcast arrives as \`id:\`, \`event: <topic>\`, and JSON \`data:\` frames that reconnect cleanly from the last seen id.

### Version-pinned share links

Private apps can mint a revocable, version-pinned share link with \`slate_manage\` action \`create_share_link\` (\`idOrSlug\`, optional \`versionId\`) and revoke it with \`revoke_share_link\`. Share URLs carry \`?__slate_share=<token>\` (or the \`x-slate-share-token\` header); the router forwards read-only GET/HEAD requests with \`x-kiko-slate-viewer: share\` so the backend can serve the pinned version.

### Storage isolation

Every app gets its own deterministic \`TockActorDO\` instance (\`slate:<owner>:<appId>\`) backed by Durable Object SQLite. \`env.sql\` and \`env.db\` are isolated per app: app A cannot read or write app B's tables or KV, and migrations are hashed and applied idempotently per app. Protected identifiers (\`_tock_*\`, \`tock_*\`, \`slate_*\`, \`sqlite_*\`, etc.) and \`PRAGMA\`/\`ATTACH\` are rejected.

Rules:
- Return explicit error responses; never swallow failures or fake success.
- Read bounds and parse external input at the boundary.
- Store durable state in \`env.sql\`; keep request handlers idempotent.
- Client code never sees secrets; call your own \`/api/*\` routes from the page.`,

  icons: `## Icons (@tempoxyz/ds/icons)

Icons are 1em SVG React components inheriting \`currentColor\`. Import individually from \`@tempoxyz/ds/icons\`:

\`\`\`tsx
import { ArrowRight, Check, Search } from "@tempoxyz/ds/icons";
<Search aria-label="Search" />
\`\`\`

Available icons: ${manifest.icons.join(", ")}.

Decorative icons are aria-hidden automatically; pass \`aria-label\` when an icon carries meaning. Icon-only buttons need \`aria-label\`.`,

  admin: `## Admin shell (@tempoxyz/ds/admin)

Exports: ${manifest.admin.join(", ")}.

\`AdminShell\` provides sidebar, top bar, breadcrumbs, and content chrome for internal consoles. \`Spotlight\` provides a keyboard palette. Import from \`@tempoxyz/ds/admin\` and keep app-specific pages inside the shell content area.`,
} as const;

export type SlateDocTopic = keyof typeof SLATE_DOC_SECTIONS;

export const SLATE_DOC_TOPICS: readonly SlateDocTopic[] = Object.keys(
  SLATE_DOC_SECTIONS,
) as SlateDocTopic[];

export function getSlateDocsIndex(): string {
  return `# Tock Slate guide

Tock Slate publishes small apps on two surfaces. Pick one surface per app.

## Choose the surface
- **document**: plain semantic HTML articles, briefs, and posts. No React, no build step, no server code. Styled by TDS Document Mode.
- **product**: interactive React 19 app compiled from \`app.tsx\`. Uses the curated TDS Web Product design system and may pair with a \`server.ts\` backend.

## Product quick start
- \`app.tsx\` is the entry module. Mount into \`#root\` with \`createRoot\` from \`react-dom/client\`.
- Import only from: ${[...TDS_ALLOWED_IMPORTS].join(", ")}.
- The Product HTML already loads \`tds.css\`, the React import map, \`tds.js\`, \`tds-admin.js\`, \`tds-icons.js\`, and the runtime probe. Do not add separate stylesheets, fonts, or utility CSS.
- Compose the TDS components first; build custom layouts with \`style({...})\`. The runtime shim resolves token strings such as \`"content.primary"\`, \`"24"\`, and \`"body.b2"\` to CSS variables, so no Zyzz compiler step is needed.
- Crypto/Tempo-branded exports are excluded from this runtime. Use generic component patterns and plain labels.

## Lazy utility packs
Import on demand through the Product import map; nothing is downloaded until imported.

| Import | Use for |
| --- | --- |
| \`@tanstack/react-virtual\` | Virtualized 10k+ row lists, tables, and scroll blocks |
| \`@tanstack/react-table\` | Sorting, filtering, and pagination paired with TDS \`Table\` |
| \`@tanstack/react-query\` | Server-state fetching, caching, and mutations |
| \`dayjs\` | Calendar and date arithmetic |
| \`@dnd-kit/core\` | Drag-and-drop context, sensors, and primitives |
| \`@dnd-kit/sortable\` | Kanban and sortable list reordering |
| \`@dnd-kit/utilities\` | dnd-kit CSS and ref helpers |
| \`zod\` | Form and schema validation |
| \`marked\` | Markdown parsing |
| \`dompurify\` | Safe rich-text and HTML sanitization |
| \`minisearch\` | Client-side fuzzy full-text search |
| \`d3-dsv\` | CSV and TSV import and export |

## Document quick start
- Write one HTML document using \`<article class="doc" data-template="essay|brief|post">\` (or \`<div class="brief">\` around article + summary).
- Link nothing external; the runtime serves the stylesheet, script, highlighter, and fonts.
- Validate before publishing with \`Document.lint(html, { page: true })\`.
- Use semantic HTML plus the document classes only; no UI chrome, tabs, cards, or disclosures.

## server.ts quick start
- Export \`config\` (\`hosts\`, \`secrets\`, \`mcpServers\`), optional \`migrations\`, \`events\`, \`tools\`, \`prompts\`, \`webhooks\`, \`cron\`, and a default \`{ fetch(req, env, user) }\` handler.
- Use \`env.router()\` (rou3 + ufo) for routes: \`r.get\`/\`post\`/\`patch\`/\`put\`/\`delete\`/\`use\`, \`**\` wildcards, optional \`:id?\`, path-scoped \`r.use("/api/admin/**", ...)\`, and \`ctx.params\`, \`ctx.query\`, \`ctx.json()\`, \`ctx.text()\`.
- \`env.url\` exposes \`ufo\` helpers; \`server.ts\` can statically import \`valibot\`, \`defu\`, \`es-toolkit\`, and \`ufo\` on demand.
- Use \`env.sql\` for durable SQLite, \`env.db\` for KV, \`env.fetch\` for declared hosts, \`env.secret\` for declared secrets, \`env.broadcast\` for live channels, \`env.notify({ title, body, urgency? })\` for notifications, and \`env.mcp.call\`/\`env.mcp.list\` with \`config.mcpServers\`.
- Each app runs on its own \`TockActorDO\` SQLite store, so \`env.sql\` and \`env.db\` are isolated per app.
- \`export const webhooks = [...]\` serves signed \`POST /s/:slug/webhook/:name\` endpoints; \`export const cron = [...]\` runs on the deterministic DO scheduler with zero LLM calls.
- Live updates & presence: \`new WebSocket("/ws")\` (Hibernatable WebSockets, \`presence.state\`/\`presence.join\`/\`presence.leave\`) and \`new EventSource("/events")\` (SSE with \`Last-Event-ID\` catch-up), fanned out with \`env.broadcast(topic, payload)\`.
- \`export const views = [{ uri: "slate://views/...", name, description, mimeType?, run }]\` serves custom \`/mcp\` resources; \`env.emit(name, payload)\` wakes subscribed routines (\`slate_manage\` \`subscribe_event\`); \`slate_manage\` \`create_share_link\`/\`revoke_share_link\` manage version-pinned revocable share links.
- Every \`/api/*\` failure must return an explicit status; the page probe reports failed API responses automatically.

## Read a section
Call \`readSlateDocSection(topic)\` for details. Topics:
${SLATE_DOC_TOPICS.map((topic) => `- \`${topic}\``).join("\n")}

## Verification
- Document: \`Document.lint(html, { page: true })\` must return no diagnostics.
- Product: the runtime probe posts \`{ type: "slate:health", audit }\` about 300 ms after mount. Fix \`blank_root\`, \`horizontal_overflow\`, \`zero_height_svg\`, and \`broken_image\` before saving.
- Visual snapshot and scripted interaction are available on demand through the host message bridge (\`slate:snapshot\`, \`slate:act\`).`;
}

export function readSlateDocSection(topic: string): string | undefined {
  const key = topic.trim().toLowerCase();
  if (Object.hasOwn(SLATE_DOC_SECTIONS, key)) {
    return SLATE_DOC_SECTIONS[key as SlateDocTopic];
  }
  return undefined;
}
