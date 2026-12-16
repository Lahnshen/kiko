# Tock Artifacts v2 — Clean-Slate Slate Architecture on Cloudflare Free

Status: Active implementation plan · 16 December 2026 (based on `origin/main` `6efe5792`, PR #62)
Reference model: Tempo Slate (`beyond-artifacts`, `repo-wrapped.tmpo.site`) + `@tempoxyz/ds` (MIT).

---

## 1. Core Architectural Decisions (Locked In)

1. **Clean slate (subtract first):** Delete the entire legacy 14.6k-LOC / 17-table artifact system (Preact, `htm`, `@ui-sdk/web`, 80-family `tock-ui`, `srcdoc` + `MessageChannel` bridge, `module-linker.ts`, `ArtifactSql.ts` regex prefixing, `state`/`datasets`/`bindings`/`records`/`cache`, 32-action `artifact` tool). Zero v1 backward-compat baggage. *(Legacy inline chat `visuals` / `surfaces` remain untouched.)*
2. **Real per-app URLs (exact Slate model):**
   - Production: single-level wildcard domain `https://<slug>.tock.site/` routed through `apps/control-plane` (`*.tock.site/*` — **100% FREE Cloudflare Universal SSL** + separate registrable site from `app.kiko.works`, so host cookies can never leak and App A can never access App B).
   - Local dev / standalone fallback: identical router path-scoped at `/s/<slug>/`.
   - Inside `apps/web` chat & split pane, `ArtifactFrame` shrinks from 719 LOC (`srcdoc` + `MessageChannel`) to **~60 LOC (`<iframe src={appUrl}>`)**.
3. **Design System (`@tempoxyz/ds` as-is, MIT):**
   - **No new UI design needed:** TDS already solves responsive layouts, spacing, centering, mobile drawers, typography, light/dark schemes, and Document Mode.
   - **Two surfaces:**
     - `document`: `@tempoxyz/ds/document` — pure semantic HTML (`<article class="doc" data-template="brief | essay | post">`), zero React, zero DO, 37 KB `document.css` + 16 KB `script.js` + lazy `highlight.js`, validated on save by **`Document.lint(html)`**.
     - `product`: `@tempoxyz/ds` (~75 general components + 9 layout primitives + `AdminShell` + 304 icons + OFL Inter & JetBrains Mono fonts, excluding the 11 crypto/Tempo-branded exports) precompiled via `zyzz/esbuild` into `/artifact-runtime/v2/` static assets (0 bytes in `apps/web` Vite boot closure or Worker bundle). Re-theming to Yuki later is a single `--z-tds_2f_web-*` CSS override sheet.
4. **Publish-time compilation (matching Slate):**
   - Sucrase transpiles `.tsx`/`.ts` → `.js` **once at publish time** (~2–5 ms) on `apps/server`.
   - Store **both** the raw source tree and compiled output in PR #62’s `CasR2` (with compressed inline fallback). Instant browser boot, zero browser transpiler, and agents always read/edit clean TypeScript source.
5. **Minimal Backend Shell (3 metadata tables + PR #62 primitives):**
   - Metadata in `TockDO`: `slate_apps`, `slate_versions`, `slate_errors` (replacing 17 tables).
   - Stateful apps (`server.ts` / `migrations[]`) store private SQLite (`env.sql`), KV (`env.db`), coalesced Alarms (`cron[]`), and WebSocket Hibernation (`env.broadcast`) in per-app `TOCK_ACTOR_DO` (already migrated in `v2`!) or `VirtualActors` per `ACTOR_MODE`.
   - Outbound `env.fetch()` + `env.secret()` reuse PR #62’s `edge/http-mcp-proxy.ts` + `http-proxy-security.ts` + `io-ticket.ts` + `Vault.ts`.
   - QuickJS (`Djs`) runs acquire leases from PR #62’s `SandboxGovernor` + `IsolateMemoryBudget`.
   - Public static/document apps serve zero-wake via PR #62’s `edge/public-artifacts.ts`.
   - Single-file `server.ts` exports: `config` (`hosts`, `secrets`), `migrations`, `events`, `tools`, `prompts`, `cron`, `default { fetch(req, env, user) }`.
6. **Bidirectional MCP & 4-layer Verification ($0 on Cloudflare Free):**
   - Platform `/mcp`: `app_discover`, `app_publish`, `app_read`, `app_list`, `app_restore`, `app_archive`, `app_verify`, `app_logs`.
   - Per-app `/mcp` (on `<slug>.tock.site/mcp` and `/s/<slug>/mcp`): auto-exposes `tools`, `prompts`, `resources` with 5-minute single-app scoped delegated tokens; permanent delete refuses all delegated tokens.
   - Verification: (1) Save-time `Document.lint` / Sucrase + TDS design linter → (2) `Djs` backend migration + route/tool smoke test → (3) Connected browser mount health + lazy `modern-screenshot` visual snapshot → (4) CF Browser Rendering Free / SSR fallback.

### Explicitly out of scope
- Org SSO / group RBAC / multiplayer named guests
- Separate guest delivery network/service split (PR #62 `edge/public-artifacts.ts` already handles zero-wake public R2 delivery)
- Draft-branch / doc-suggestion preview workflow
- Cloudflare Dynamic Workers (`env.LOADER`) / `@tailwindcss/browser` / unconstrained freestyle styling

---

## 2. Clean-Slate Execution Phases

### Phase 0 — Rebase & Baseline (Done)
- Fast-forwarded to `origin/main` (`6efe5792`, PR #62) and installed dependencies.

### Phase 1 — Delete Legacy Artifact System Cleanly
- Remove all legacy artifact code, tests, scripts, protocol schemas, HTTP routes, DO ops, storage tables/modules, web views, and `packages/artifact-runtime` Preact/`htm`/`@ui-sdk/web` runtime + `apps/web/public/artifact-runtime/v1/`.
- Keep inline chat `visuals` / `surfaces` and `edge/public-artifacts.ts` (slimmed/ready for Slate).
- Gate: `bun run typecheck && bun run lint && bun run test && bun run build` green with zero legacy artifact remnants.

### Phase 2 — Build `@tempoxyz/ds` Runtime v2 Static Assets
- Rebuild `packages/artifact-runtime` around pinned `@tempoxyz/ds`, `zyzz`, `react`, `react-dom`, `modern-screenshot`, and `@tock/charts`.
- Emit `/artifact-runtime/v2/` (Document assets + precompiled `tds.js`/`tds.css`/`tds-admin.js`/`tds-icons.js` + OFL fonts + tiny token `style()` shim + minimal telemetry/screenshot helper).
- Generate trimmed progressive `AGENTS.md` + section reader (excluding the 11 crypto/Tempo-branded exports).
- Gate: `apps/web` boot closure stays unchanged (<=262 KB brotli); both Document and Product smoke fixtures render cleanly.

### Phase 3 — Clean-Slate Backend, `server.ts` Runtime & Per-App HTTP Router
- Add tiny protocol types (`packages/protocol/src/artifacts/`).
- Add 3-table store (`slate_apps`, `slate_versions`, `slate_errors`) backed by PR #62’s `CasR2` + publish-time Sucrase compilation + `Document.lint` & TDS linter.
- Implement `server.ts` runner on `Djs` + `SandboxGovernor` + `TOCK_ACTOR_DO` (`env.sql`, `env.db`, `env.fetch` + `env.secret` via `edge/http-mcp-proxy.ts`, `env.emit`, `env.broadcast`, `env.email`, `env.ai`, `cron[]` with auto-pause/auto-archive).
- Serve per-app routes (`GET /`, `/_app/*`, `ALL /api/*`, `GET /ws`, `POST /mcp`) on both `/s/<slug>/*` (direct/dev) and `*.tock.site/*` (via `apps/control-plane`), with per-app CSP `connect-src` from `config.hosts`, `ETag: W/"ver_..."`, `COOP`/`CORP`/`Permissions-Policy`, and viewer context injection.
- Gate: Unit + integration tests proving Document mode, Product mode, SQLite migrations surviving code swap/rollback, secret wire injection + unlisted host blocking, and `verify_backend`.

### Phase 4 — Host `<iframe src>` UI, Bidirectional MCP & Live Verification
- Replace host UI with clean ~60-line `<iframe src={appUrl}>` in split pane & `/a/:id` route, plus host-only session cookie exchange for private `<slug>.tock.site` frames.
- Expose ~6 clean agent tools (`discover`, `publish`, `read`, `list`/`restore`/`archive`, `verify`, `logs`) both internally and over `/mcp`.
- Mount per-app `/mcp` with 5-minute single-app scoped delegated tokens + browser-only confirmation for destructive ops.
- Wire post-mount DOM/layout health audit + on-demand `modern-screenshot` visual snapshot over WS.
- Gate: Full `bun run check` (`typecheck`, `lint`, `knip`, all tests, `build`, `budget`, `boot-closure`) green.
