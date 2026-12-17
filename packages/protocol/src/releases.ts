export interface ReleaseHighlight {
  readonly title: string
  readonly detail: string
  readonly icon: "sparkles" | "flash" | "tick"
}

export interface ReleaseNote {
  readonly version: string
  readonly releasedAt: string
  readonly headline: string
  readonly summary: string
  readonly unwrappedTitle: string
  readonly highlights: readonly ReleaseHighlight[]
}

/**
 * Single source of truth for Kiko / Yuki release notes.
 * Read by the sidebar Release Peek (Option 1 + Option 4), the control plane,
 * and Yuki's runtime context so Yuki always knows what changed in the current release.
 */
const RELEASE_CHANGELOG: readonly ReleaseNote[] = [
  {
    version: "0.3.25",
    releasedAt: "2026-12-17",
    headline: "Studio runtime in Slate: CSS apps, Bklit charts, UI SDK, Vaul, Sonner and Amicro",
    summary: "Brought the artifact studio runtime into Kiko Slate product apps: relative CSS files compile and inject cleanly, Base UI headless primitives, UI SDK modules, Bklit charts, Amicro motion, Vaul drawers, Sonner toasts and behavior hooks are available through the runtime import map, and validation knows their exports. Authoring now runs from one concise markdown guide with surface inference and no explicit modes.",
    unwrappedTitle: "What’s new in 0.3.25",
    highlights: [
      { title: "CSS apps and richer product libraries", detail: "Product apps accept relative CSS imports (compiled into style modules) and can import @kiko/ui/headless, @ui-sdk/react/*, @bklitui/ui/charts, @kiko/amicro, vaul, sonner and @kiko/behaviors alongside TDS", icon: "sparkles" },
      { title: "Intent-based authoring guide", detail: "Kiko chooses document or product output and visual direction from the request with a concise markdown guide; slate_publish infers surface from files and returns only the a-<slug>.kiko.works link", icon: "flash" },
      { title: "Static guardrails before publish", detail: "Validation checks studio module exports, CSS safety, entry aliases, document safety and stricter forbidden tags/events before anything is published", icon: "tick" },
    ],
  },
  {
    version: "0.3.24",
    releasedAt: "2026-12-17",
    headline: "Pure Tempo Slate & @tempoxyz/ds with zero custom wrapper styles",
    summary: "Deleted all custom Kiko /a/* iframe wrapper pages, stripped custom inline <style> resets and fake color-scheme scripts in favor of the verbatim @tempoxyz/ds Zyzz initializer, and switched Product Slate guides to pure TDS layout primitives (Container, AppShell, Stack, Inline, Grid, Inset, Separator).",
    unwrappedTitle: "What’s new in 0.3.24",
    highlights: [
      { title: "Zero custom wrapper styles or iframe pages", detail: "Deleted /a/$slug and /a wrapper UI plus custom HTML <style> overrides; apps run purely on https://a-<slug>.kiko.works/ with stock @tempoxyz/ds CSS", icon: "sparkles" },
      { title: "Official @tempoxyz/ds Zyzz bootstrap", detail: "Product pages now use the verbatim @tempoxyz/ds/dist/zyzz.js color-scheme initializer and standard light-first meta tags matching Tempo Slate", icon: "tick" },
      { title: "Pure TDS layout primitives", detail: "Agent guides compose Container, AppShell, AdminShell, Stack, Inline, Grid, Inset, and Separator directly instead of custom CSS wrappers", icon: "flash" },
    ],
  },
  {
    version: "0.3.23",
    releasedAt: "2026-12-17",
    headline: "Full-screen Tempo Light Slate apps on direct a-<slug>.kiko.works links",
    summary: "Switched Product Slate apps to crisp Tempo Light (#fff/#000) full-screen wide layouts (matching repo-wrapped.tmpo.site), removed user-facing /s/ and inline iframe wrapper links in favor of direct https://a-<slug>.kiko.works/ links with seamless /api/control/slate/open/:slug auto-auth & D1 sync, and added cache-busting for the Slate browser runtime.",
    unwrappedTitle: "What’s new in 0.3.23",
    highlights: [
      { title: "Direct full-screen a-<slug>.kiko.works links", detail: "Yuki now returns only the direct https://a-<slug>.kiko.works/ URL (no /s/ or iframe chrome), and browser visits auto-sync D1 + authenticate private apps seamlessly", icon: "flash" },
      { title: "Tempo Light & full-screen editorial layout", detail: "Product apps default to crisp Tempo Light (#ffffff canvas, #000000 ink) and wide centered 1200px shells instead of narrow left-aligned dark cards", icon: "sparkles" },
      { title: "Cache-busted Slate runtime", detail: "Shortened JS/CSS runtime caching with revision query strings so style token fixes take effect immediately without stale 1-year browser caches", icon: "tick" },
    ],
  },
  {
    version: "0.3.22",
    releasedAt: "2026-12-17",
    headline: "Bulletproof Slate artifacts: TDS validation, auto-mount, crash fallback & inline chat cards",
    summary: "Enforced exact @tempoxyz/ds export and compound-namespace validation at publish time, activated TDS theme tokens and auto-mount ErrorBoundary in Product apps, added forgiving semantic style token aliases, and wired inline clickable Slate artifact cards with automatic D1 subdomain sync and /s redirects.",
    unwrappedTitle: "What’s new in 0.3.22",
    highlights: [
      { title: "Zero blank-screen Slate publishes", detail: "Publish-time checks now reject bare TDS compound namespaces (like <TextInput />) and hallucinated exports/icons, while apps auto-mount inside an ErrorBoundary with a visible crash card fallback", icon: "sparkles" },
      { title: "Full TDS theme tokens & forgiving aliases", detail: "Activated TDS theme variables on live app pages, loaded probe.js before app boot, and mapped common style token guesses (surface.*, border.*, s/m/l/max radii)", icon: "tick" },
      { title: "Inline Slate chat cards & instant links", detail: "Publishing an artifact now renders a clickable card right in chat, auto-syncs a-<slug>.kiko.works in D1, and redirects /s/<slug> browser visits straight to /a/<slug>", icon: "flash" },
    ],
  },
  {
    version: "0.3.21",
    releasedAt: "2026-12-16",
    headline: "Tempo Slate artifacts on a-*.kiko.works, grouped approvals, cross-chat inbox & chat polish",
    summary: "Replaced the legacy artifact runtime with Tempo Slate v2 on isolated a-<slug>.kiko.works subdomains, added grouped approval docks, bidirectional cross-chat push and Activity Inbox, emoji pop reactions with the redesigned attachment tray, and L0 shell / instant file cache / Mermaid lightbox upgrades.",
    unwrappedTitle: "What’s new in 0.3.21",
    highlights: [
      { title: "Tempo Slate v2 artifact runtime", detail: "Clean 4-table SlateStore, 1-DO-per-app TockActorDO SQLite/WS/SSE isolation, QuickJS server.ts with rou3/ufo, bidirectional MCP + events, and a-<slug>.kiko.works subdomains (-30k LOC)", icon: "sparkles" },
      { title: "Grouped approvals & bidirectional cross-chat inbox", detail: "Added grouped approval checklists, resumable subagents, server-verified channel handoffs with callbacks/mentions/subscriptions, and the live Activity Inbox", icon: "tick" },
      { title: "Emoji pop reactions, attachment tray & instant UI", detail: "Added spring emoji reactions, Round 5 attachment tray and sent file cards, 1:1 L0 shell, instant right-sidebar file cache, and inline colored Mermaid lightbox", icon: "flash" },
    ],
  },
  {
    version: "0.3.20",
    releasedAt: "2026-12-16",
    headline: "Cloudflare Free-tier architecture, direct-to-R2 uploads & sub-50ms frontend boot",
    summary: "Re-architected the runtime around stateless edge I/O and packed Durable Object storage so TockDO sleeps during LLM, HTTP, and MCP waits, added presigned direct-to-R2 uploads, and cut web startup to frame-0 hot snapshots with cache-first service worker navigation and coarse boot chunks.",
    unwrappedTitle: "What’s new in 0.3.20",
    highlights: [
      { title: "Stateless edge agent loop & Free-tier DO storage", detail: "Moved multi-step LLM streaming, HTTP/MCP calls, and ETag polling off TockDO onto stateless edge leases and Cloudflare Workflows, paired with single-row TurnPack commits, CasR2 offloading, and unified memory budgets", icon: "sparkles" },
      { title: "Direct-to-R2 presigned uploads", detail: "Files upload directly to R2 via WebCrypto SigV4 presigned PUTs and read via 302 redirects with automatic legacy fallback and bounded metadata caching", icon: "flash" },
      { title: "Sub-50ms web boot & OPFS local collections", detail: "Added frame-0 active-thread hot snapshot hydration, cache-first service worker navigation, direct /ws dialing, coarse boot chunks (63 → 9 JS files), and an OPFS-backed local collection worker", icon: "tick" },
    ],
  },
  {
    version: "0.3.19",
    releasedAt: "2026-12-15",
    headline: "Full Package System, durable scripts, self-healing visuals & faster startup",
    summary: "Shipped Tock's full dsh-inspired Package System across Cloudflare Workers and Durable Objects (swappable agent loops, hooks, tools, isolated TockActorDO workers, UI slots, CSS skins, Safe Mode, and automated CI completeness auditing), alongside durable replayable scripts, .tockapp bundles, self-healing OpenUI visual verification, and a 35% faster edge cold start.",
    unwrappedTitle: "What’s new in 0.3.19",
    highlights: [
      { title: "Everything-is-a-Package runtime & SDK", detail: "Install, toggle, override per channel, or swap built-in capabilities, UI slots, themes, icons, and agent loops via @tock/package-sdk with sandboxed QuickJS execution, TockActorDO workers, circuit breakers, and ?safe=1 recovery", icon: "sparkles" },
      { title: "Durable scripts, .tockapp bundles & verified visuals", detail: "Added replayable durable djs scripts with interactive interrupts, portable .tockapp artifact bundles, and runtime-verified self-healing OpenUI charts and dashboards", icon: "flash" },
      { title: "Faster edge cold start & leaner web boot", detail: "Split artifact-bundle limits out of the edge startup graph (-13 ms cold start to 24.7 ms median) and enabled sideEffects:false tree-shaking in @kiko/protocol (-11 KB initial JS)", icon: "tick" },
    ],
  },
  {
    version: "0.3.18",
    releasedAt: "2026-12-14",
    headline: "Authenticated Composio toolkit discovery, custom MCP logos, and zero-blink UI stability",
    summary: "Added an edge-cached control-plane Composio catalog directory so authenticated Composio hubs immediately unlock 200+ direct-connect apps (Notion, Gmail, Slack, etc.) with live search and tools, hardened custom MCP favicon/logo resolution with multi-candidate and subdomain fallback, and eliminated global button/switch blinks and minimap jitter.",
    unwrappedTitle: "What’s new in 0.3.18",
    highlights: [
      { title: "Direct-connect Composio apps when authenticated", detail: "Added edge-cached control-plane /api/control/composio/toolkits and /tools directory routes so connecting Composio immediately surfaces and connects 200+ apps like Notion and Gmail, supports ak_ API keys and mcp.composio.dev endpoints, hydrates live-search results, and restores Add account", icon: "sparkles" },
      { title: "Reliable custom MCP logos", detail: "Upgraded /api/link/icon to try all ranked page icons before falling back to /apple-touch-icon.png, /favicon.ico, and API/MCP parent domains, raised the icon cap to 256 KiB, rejected SPA HTML masquerading as SVG, and wired custom connector URLs in Your plugins and MiniAppStack", icon: "flash" },
      { title: "Zero-blink UI & rock-solid minimap", detail: "Stopped screen-memory from mutating #app[data-skeleton-measure] on live DOM (eliminating grey-to-purple flashes across buttons and switches), fixed initial empty-state flashes on unlisted/unhydrated threads, stabilized minimap strip maps and ResizeObserver lifecycle, and removed hover/remount flickers on buttons and controls", icon: "tick" },
    ],
  },
  {
    version: "0.3.17",
    releasedAt: "2026-12-14",
    headline: "Explore 1:1 reference polish, Composio/Monid/Flovia hubs, and rate-limit-proof GitHub installs",
    summary: "Aligned Explore Home, Category, App, Skill, and Plugin pages 1:1 to the Tailwind design reference, added Composio, Monid, and Flovia connector hubs, switched GitHub plugin and recursive skill imports to Git Smart HTTP + streaming ZIP fallback, upgraded file copy morph and popup expand, and routed routines straight to RoutineDetailPage.",
    unwrappedTitle: "What’s new in 0.3.17",
    highlights: [
      { title: "1:1 Explore typography, scroll boxes & manifest-driven pages", detail: "Fixed dead CSS classes, aligned detail headers with clamped ledes and Show all/less toggles, added capped ScrollBox containers with dynamic bottom fades, rendered real plugin README/license/keywords/agent meta, hid Other/General categories, and consolidated routines onto RoutineDetailPage", icon: "sparkles" },
      { title: "Composio, Monid & Flovia hubs", detail: "Wired all three connector hubs with their real MCP endpoints, OAuth + optional API key sign-in where supported, and crisp brand logos, plus connected hubs surfaced directly under Connected", icon: "flash" },
      { title: "Rate-limit-proof GitHub installs & popup file viewer", detail: "Added Git Smart HTTP ref resolution and streaming codeload ZIP subtree extraction for large plugins (e.g. cursor/plugins pstack with 636 files) and multi-folder skills (e.g. pdf scripts), plus morphing Copy checkmark and full popup file viewer", icon: "tick" },
    ],
  },
  {
    version: "0.3.16",
    releasedAt: "2026-12-14",
    headline: "Explore unslop pass: strict Tock tokens, smart auth, full-bleed icons, and bounded file viewer",
    summary: "Removed hardcoded placeholder hubs, fake routines, and fabricated metadata from Explore, introduced a bounded elevated Skill/Plugin file viewer, smart default auth for single- and dual-auth MCPs, full-bleed raster logos with relative GitHub plugin asset resolution, and clearer BYO plugin/MCP workflows.",
    unwrappedTitle: "What’s new in 0.3.16",
    highlights: [
      { title: "Strict Tock tokens & honest upstream UI", detail: "Removed custom raw brand hexes, fake Monid/Flovia hubs, fabricated routines/prompts, fake verified badges, and broken direct-MCP account rows; raster app and plugin logos now fill rounded tiles cleanly edge-to-edge", icon: "sparkles" },
      { title: "Bounded file viewer & complete plugin controls", detail: "Rebuilt Skill and Plugin file viewing into a bounded bg-subtle workspace block with collapsed breadcrumbs, full lazy-loaded file trees, Read/Source toggle, skill search, and restored Enable/Disable, Check for updates, and compact Your plugins views", icon: "flash" },
      { title: "Smart default auth & full BYO support", detail: "Composio connects cleanly via OAuth without exposing raw URLs or API keys, known connectors show only their upstream-supported auth schemes (including dual OAuth + API key), and BYO custom MCP, GitHub plugin/subfolder import, and upload flows are all front-and-center", icon: "tick" },
    ],
  },
  {
    version: "0.3.15",
    releasedAt: "2026-12-14",
    headline: "Redesigned Explore with real brand logos, strict source validation, and faster catalog sync",
    summary: "Explore now opens dedicated App, Plugin, Skill (Files beside), and Routine pages with a unified two-column Filter, real upstream and brand logos, zero default slop skills for new workspaces, live MCP connector verification, and single-subrequest GitHub marketplace sync.",
    unwrappedTitle: "What’s new in 0.3.15",
    highlights: [
      { title: "Cleaner Explore home & dedicated detail pages", detail: "Replaced side sheets with breadcrumb detail pages for Apps, Plugins, Skills (sticky file tree beside viewer), and Routines, plus a unified two-column Filter popover and corner source badges", icon: "sparkles" },
      { title: "Real logos & zero default slop skills", detail: "Fixed substring logo collisions, wired all local brand marks plus upstream registry icons and favicon fallbacks, unified server-owned hub metadata, and stopped seeding unwanted default skills on fresh workspaces", icon: "flash" },
      { title: "Strict validation & Cloudflare/DO speedups", detail: "Validated GitHub repos, SSRF boundaries, plugin manifests, and live MCP endpoints before saving with automatic rollback, added singleflight coalescing and ETag 304 caching, and cut GitHub marketplace probes to a single Git Trees request", icon: "tick" },
    ],
  },
  {
    version: "0.3.14",
    releasedAt: "2026-12-14",
    headline: "Fixed home thread model picker & literally instant timeline minimap jumping",
    summary: "The home Yuki thread now syncs its saved model cleanly, and jumping through turns via the left timeline minimap is now instant with zero smooth-scroll crawl or lingering auto-scroll drift.",
    unwrappedTitle: "What’s new in 0.3.14",
    highlights: [
      { title: "Home thread model sync & working picker", detail: "session.list now carries mainMeta, ComposerModelPicker persists changes on the home thread, and Settings default model updates clear stale main overrides", icon: "sparkles" },
      { title: "Instant minimap & turn navigation", detail: "Clicking minimap ticks, Previous/Next turn buttons, quoted replies, or PageUp/PageDown now snaps immediately with zero smooth-scroll crawl or overshoot", icon: "flash" },
      { title: "Zero lingering auto-scroll drift", detail: "Removed the 150ms minimap wheel glide loop and guarded ResizeObserver follow-end against minimap jumps so the transcript never drifts after navigating", icon: "tick" },
    ],
  },
  {
    version: "0.3.13",
    releasedAt: "2026-12-14",
    headline: "True thread model sync, real @tock/ui app-shell artifacts, and CSP fixes",
    summary: "Fixed the thread model picker mismatch where reloaded threads silently ran their old model, upgraded artifact Sidebar/split-pane app shells and Yuki's UI craft rules, enabled https:// images and pre-bundled KaTeX CSS in artifacts, and blocked browser fetch() in the validator.",
    unwrappedTitle: "What’s new in 0.3.13",
    highlights: [
      { title: "Accurate per-thread model sync", detail: "Thread metadata now persists and broadcasts each thread's saved model and thinking level so the composer picker always matches the exact model running on the backend (no more silent fallbacks to text-only models)", icon: "sparkles" },
      { title: "Real @tock/ui app shells & anti-slop craft", detail: "Polished full-bleed 100dvh Sidebar and ResizablePanelGroup shells, added .yk-topbar/.yk-split/.yk-pane primitives, expanded discover with exact sub-exports & recipes, and instructed Yuki to compose @tock/ui + @tock/icons instead of raw HTML card soup", icon: "flash" },
      { title: "CSP guardrails, KaTeX CSS & https:// images", detail: "Validator catches browser fetch()/XHR/WebSocket calls before saving with actions.invoke() guidance, KaTeX layout CSS is pre-bundled in the sandbox, and external https:// images now render in artifacts", icon: "tick" },
    ],
  },
  {
    version: "0.3.12",
    releasedAt: "2026-12-14",
    headline: "Full-stack Artifacts: server.js backends, scoped SQLite + FTS5, live collections, and 16 new runtime libraries",
    summary: "Artifacts can now run real server.js actions on your Durable Object with full kiko.* access, query scoped SQLite tables & live collections, subscribe to live Tock domain events, and import 16 zero-boot-cost browser libraries.",
    unwrappedTitle: "What’s new in 0.3.12",
    highlights: [
      { title: "Executable server.js backends & traces", detail: "Artifacts can export async server.js actions with kiko.rpc, kiko.callMcp, kiko.fetch (with retry & fetch budgets), TTL cache, async locks, R2 blobs, Vault redaction, and Routine/Webhook triggers", icon: "sparkles" },
      { title: "Scoped SQLite + FTS5 & live bridge.db collections", detail: "Persistent per-artifact collections with multi-tab live sync plus isolated relational SQL migrations and FTS5 full-text search directly on Durable Object SQLite", icon: "flash" },
      { title: "Reactive hooks & 16 curated browser libraries", detail: "Added useCollection, useArtifactState, useDataset, useAction, and useDomainEvent plus lazy-loaded TanStack Table/Virtual, MiniSearch, SortableJS, Marked, DOMPurify, KaTeX, Sugar-High, d3-dsv, Dagre, Dayjs, RRule, Three.js, JSZip, QRCode, and Valibot", icon: "tick" },
    ],
  },
  {
    version: "0.3.11",
    releasedAt: "2026-12-14",
    headline: "Working Composio & remote MCP OAuth, smoother focus transitions, and backend hardening",
    summary: "Remote MCP OAuth callbacks now complete cleanly on app.kiko.works with instant cross-tab resume, focus/leave flashes are gone, and Responses-backed OpenAI-compatible models recover automatically from reasoning continuation errors.",
    unwrappedTitle: "What’s new in 0.3.11",
    highlights: [
      { title: "End-to-end MCP & Composio OAuth", detail: "Added the /mcp/oauth/callback same-origin gateway bridge, cross-tab completion sync, Explore API-key origin binding, and freshSignIn/reconnect fixes", icon: "sparkles" },
      { title: "No more focus/leave flashes or scroll snaps", detail: "Fixed data-skeleton-measure color flashes, transient Clerk focus flickers, query data wipes on reconnect, and unfiltered scroll input tracking", icon: "flash" },
      { title: "Backend access & Responses continuation fixes", detail: "Hardened vault/policy boundaries, added live sync across backend mutations, fixed connect_mcp resume/rollback, and patched pi-ai reasoning_details continuations", icon: "tick" },
    ],
  },
  {
    version: "0.3.10",
    releasedAt: "2026-12-14",
    headline: "Full-width artifacts, inline OAuth hydration, and key normalization",
    summary: "Standalone artifacts now render full-width with crash-proof @tock/charts and @tock/ui, while inline OAuth cards hydrate across all threads and pasted API keys normalize automatically.",
    unwrappedTitle: "What’s new in 0.3.10",
    highlights: [
      { title: "Full-width resilient artifacts", detail: "Standalone artifacts fill the viewport cleanly with unslopped error UI and crash-proof @tock/charts + @tock/ui components", icon: "sparkles" },
      { title: "Cross-thread OAuth card hydration", detail: "Inline OAuth connect cards now persist and hydrate reliably across every thread and reload", icon: "flash" },
      { title: "Smarter API key & MCP handling", detail: "Pasted API keys normalize automatically, named MCP connectors stay isolated, and key rotation preserves custom header templates", icon: "tick" },
    ],
  },
  {
    version: "0.3.9",
    releasedAt: "2026-12-13",
    headline: "Visual MCP screenshots and dynamic tool spillover",
    summary: "Yuki now sees images returned by MCP tools directly — in both mcp_call and codemode — with dynamic 50 KiB / 2,000-line spillover and safe binary handling.",
    unwrappedTitle: "What’s new in 0.3.9",
    highlights: [
      { title: "Native MCP image vision", detail: "Screenshots and images from MCP tools (standard blocks, data URIs, resources, and JSON-embedded images) now pass directly to vision models and render inline", icon: "sparkles" },
      { title: "Codemode image collection", detail: "Calling MCP screenshot tools via kiko.callMcp inside codemode automatically attaches captured images to the turn while keeping script values lightweight", icon: "flash" },
      { title: "Dynamic 50 KiB spillover & WS guards", detail: "Replaced the 8 KB spillover limit with context-aware 50 KiB / 2,000-line limits, binary-safe secret redaction, and Cloudflare frame-size guards", icon: "tick" },
    ],
  },
  {
    version: "0.3.8",
    releasedAt: "2026-12-13",
    headline: "Inline MCP connections and a bulletproof artifact runtime",
    summary: "Yuki can now connect MCP tools right inside chat with inline OAuth cards and full backend access, alongside cleaner CORS/CSP/chart handling in Tock Artifacts.",
    unwrappedTitle: "What’s new in 0.3.8",
    highlights: [
      { title: "Inline MCP & OAuth cards", detail: "Ask Yuki to connect a service and complete OAuth or API-key setup inline without leaving the thread", icon: "sparkles" },
      { title: "Full backend RPC bridge", detail: "Expanded agent capabilities with policy-checked backend access and work-log visibility", icon: "flash" },
      { title: "Artifact runtime & chart fixes", detail: "Eliminated duplicate CORS headers, aligned srcdoc CSP on artifacts.kiko.works, fixed chart sizing, and bumped runtime cache to r=3", icon: "tick" },
    ],
  },
  {
    version: "0.3.7",
    releasedAt: "2026-12-13",
    headline: "Cleaner diagrams, steadier streaming, native Excalidraw",
    summary: "Flowcharts, Mermaid diagrams, and Excalidraw drawings sit cleanly on the canvas with hairline framing, Lightbox expansion, and native Excalidraw prompting.",
    unwrappedTitle: "What’s new in 0.3.7",
    highlights: [
      { title: "Editorial diagram framing", detail: "Unboxed figures on the Lighter canvas with accurate tone hovers and Lightbox SVG expansion", icon: "sparkles" },
      { title: "Deterministic flowchart streaming", detail: "No phantom mid-token nodes, no detached arrows during layout updates, and hidden empty groups while streaming", icon: "flash" },
      { title: "Native Excalidraw prompting", detail: "Ask Yuki for an Excalidraw sketch and get an inline dark-mode drawing with full-screen editing", icon: "tick" },
    ],
  },
  {
    version: "0.3.6",
    releasedAt: "2026-12-13",
    headline: "Full-page artifacts and lighter, self-healing visuals",
    summary: "Standalone artifact links open cleanly full-page with reliable runtime loading and isolated sharing on artifacts.kiko.works, while OpenUI visuals get layered Lighter surfaces and automatic syntax repair.",
    unwrappedTitle: "What’s new in 0.3.6",
    highlights: [
      { title: "Reliable full-page artifacts", detail: "Fixed sandbox bootstrap mounting, cache-busted the artifact runtime, and isolated artifacts.kiko.works strictly to public shares", icon: "sparkles" },
      { title: "Lighter visuals & auto-repair", detail: "Crisper layered visual cards, Dusk controls, luminous loading sweep, and deterministic OpenUI repair before rendering", icon: "flash" },
      { title: "Unified Lighter theme", detail: "Standardized on Lighter + Dusk across chat, controls, and embedded HTML frames", icon: "tick" },
    ],
  },
  {
    version: "0.3.5",
    releasedAt: "2026-12-13",
    headline: "Living artifacts, streaming flowcharts, sharper charts",
    summary: "Yuki now builds interactive sandboxed artifacts you can keep updated and share, draws streaming flowcharts and Excalidraw canvases, and renders crisp OpenUI charts.",
    unwrappedTitle: "What’s new in 0.3.5",
    highlights: [
      { title: "Tock Artifacts", detail: "Versioned interactive apps with live datasets, private state, and zero-cookie share links on artifacts.kiko.works", icon: "sparkles" },
      { title: "Streaming flowcharts & Excalidraw", detail: "Interactive flowcharts with whiteboard editing and inline Excalidraw drawings that keep your edits", icon: "flash" },
      { title: "Refreshed OpenUI & charts", detail: "19 on-demand Bklit chart types and statement-by-statement visual streaming in Tock’s palette", icon: "tick" },
    ],
  },
  {
    version: "0.3.4",
    releasedAt: "2026-12-12",
    headline: "Diagrams, not drawings",
    summary: "Yuki answers a flow, a sequence or an architecture with a Mermaid diagram in your theme, never a hand-drawn picture.",
    unwrappedTitle: "What’s new in 0.3.4",
    highlights: [
      { title: "Mermaid for every diagram", detail: "Flows, sequences, state machines and timelines come as diagrams you can switch to code and copy", icon: "sparkles" },
      { title: "On theme", detail: "Diagrams use the app’s colours and four tones instead of their own", icon: "tick" },
    ],
  },
  {
    version: "0.3.3",
    releasedAt: "2026-12-12",
    headline: "Answers as they arrive, diagrams that draw",
    summary: "Replies stream in the moment they arrive, and Yuki draws diagrams you can preview, copy and download.",
    unwrappedTitle: "What’s new in 0.3.3",
    highlights: [
      { title: "Streams on arrival", detail: "No playback delay: words show up as Yuki writes them", icon: "flash" },
      { title: "Mermaid diagrams", detail: "Ask for a diagram and get a live preview, with source, copy and SVG download", icon: "sparkles" },
      { title: "Steadier live visuals", detail: "Visuals build while Yuki is still writing them", icon: "tick" },
    ],
  },
  {
    version: "0.3.2",
    releasedAt: "2026-12-12",
    headline: "Quicker to wake, delivered once",
    summary: "Your backend starts lighter, and every webhook and email reaches Yuki exactly once.",
    unwrappedTitle: "What’s new in 0.3.2",
    highlights: [
      {
        title: "Lighter wake",
        detail: "Health checks and refusals no longer load the whole agent",
        icon: "flash",
      },
      {
        title: "Delivered once",
        detail: "Repeated webhooks and retried emails start one run, not several",
        icon: "tick",
      },
      {
        title: "Fast with long history",
        detail: "The sidebar stays quick with thousands of chats",
        icon: "sparkles",
      },
    ],
  },
  {
    version: "0.3.1",
    releasedAt: "2026-12-12",
    headline: "One address, nothing to configure",
    summary: "Your browser talks only to app.kiko.works, and Yuki tells you when a model is missing.",
    unwrappedTitle: "What’s new in 0.3.1",
    highlights: [
      {
        title: "Only app.kiko.works",
        detail: "Your browser never calls your backend directly, and its key stays on the server",
        icon: "tick",
      },
      {
        title: "Explore from day one",
        detail: "Default skills load on a brand-new backend",
        icon: "sparkles",
      },
      {
        title: "Connect a model, clearly",
        detail: "Sending without a model opens the place to connect one",
        icon: "flash",
      },
    ],
  },
  {
    version: "0.3.0",
    releasedAt: "2026-12-11",
    headline: "Always loads, or says why",
    summary: "A clear reason and a way forward whenever Yuki can't reach your backend.",
    unwrappedTitle: "What’s new in 0.3.0",
    highlights: [
      {
        title: "Says why, offers a fix",
        detail: "Typed connection errors with one-click recovery instead of a spinner",
        icon: "tick",
      },
      {
        title: "Faster wake",
        detail: "Your backend answers sooner after it has been idle",
        icon: "flash",
      },
      {
        title: "Resumable setup",
        detail: "Connecting Cloudflare runs as a job you can close and come back to",
        icon: "sparkles",
      },
    ],
  },
  {
    version: "0.2.1",
    releasedAt: "2026-12-10",
    headline: "Fixed pi-ai OAuth & OpenCode Go",
    summary: "Bundled Worker OAuth flows, session-routed probes, and cleaner Settings.",
    unwrappedTitle: "What’s new in 0.2.1",
    highlights: [
      {
        title: "Worker-bundled pi-ai OAuth",
        detail: "Device-code and manual OAuth flows work cleanly inside Cloudflare Workers",
        icon: "flash",
      },
      {
        title: "OpenCode Go & model sync",
        detail: "Session-routed API key validation and strict connected-only model picker",
        icon: "tick",
      },
      {
        title: "Cleaner Settings & Sidebar",
        detail: "Fixed Settings layout, visible switches, and zero hover overlap",
        icon: "sparkles",
      },
    ],
  },
  {
    version: "0.2.0",
    releasedAt: "2026-12-10",
    headline: "Lighter with Dusk, faster routines",
    summary: "Plus direct pi-ai provider sync and 1-click Cloudflare updates.",
    unwrappedTitle: "Three things for you",
    highlights: [
      {
        title: "Lighter with Dusk",
        detail: "Calm pure-grey canvas, Telegram bubbles, smooth composer",
        icon: "sparkles",
      },
      {
        title: "Direct pi-ai sync",
        detail: "OAuth, BYOK, and live key validation in Settings",
        icon: "flash",
      },
      {
        title: "Zero-surprise updates",
        detail: "1-click Cloudflare Worker upgrades without losing state",
        icon: "tick",
      },
    ],
  },
]

export const CURRENT_RELEASE: ReleaseNote = RELEASE_CHANGELOG[0]!

/** Compact plain-text summary injected into Yuki's context when asked "What's new". */
export function formatReleaseSummaryForAgent(release: ReleaseNote = CURRENT_RELEASE): string {
  const bullets = release.highlights.map((h) => `- ${h.title}: ${h.detail}`).join("\n")
  return `Yuki v${release.version} (${release.releasedAt}) — ${release.headline}\n${bullets}`
}
