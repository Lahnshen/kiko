---
name: verify
description: "Drive and verify Kiko (Yuki web app at https://app.kiko.works, Cloudflare BYO Worker backend, and @earendil-works/pi-ai provider/OAuth integration) end-to-end before declaring any change done. Use whenever verifying UI, Settings, Models & Providers, Onboarding, Cloudflare deploys, or backend RPC behavior."
---

# Verify Kiko / Yuki

This skill drives the real Kiko application across four layers: static/UI invariants, `@earendil-works/pi-ai` provider/OAuth runtime, real Cloudflare Worker deploy matrix, and live Chromium browser verification.

## Launch

Ensure Bun is on `PATH` in every shell invocation:

```bash
export PATH="$HOME/.bun/bin:$PATH"
```

### Build both frontend and headless Cloudflare Worker bundle
```bash
bun run --cwd apps/web build && bun run --cwd apps/server build:headless
```
Ready when Vite exits 0 and `[package-headless] Packaged kiko-server.mjs + ...` is printed.

### Local dev stack (when verifying before deploying)
- Server (Wrangler DO): `bun run --cwd apps/server dev` (port `8787`, ready on `Ready on http://localhost:8787`)
- Web UI (Vite): `bun run --cwd apps/web dev` (port `8851`, ready on `Local: http://localhost:8851/`)
- Only one `wrangler dev` instance per worktree should bind `8787`; pass `--port <n>` if isolating parallel runs.

## Doctor

Run this read-only check before driving or whenever anything looks off:

```bash
export PATH="$HOME/.bun/bin:$PATH"
bun run --cwd packages/protocol typecheck && \
bun run --cwd packages/client typecheck && \
bun run --cwd apps/server typecheck && \
bun run --cwd apps/control-plane typecheck && \
bun run --cwd apps/web typecheck && \
bunx oxlint --deny-warnings apps packages scripts alchemy.run.ts && \
bun scripts/verify-v3-ui.ts && \
bun run --cwd apps/web test && \
bun test packages/lint/lint.test.ts
```

For production (`https://app.kiko.works`), also check that `/_bundles/*` is blocked publicly (must return `404`):
```bash
curl -sI https://app.kiko.works/_bundles/kiko-server.mjs | head -n 5
```

## Drive

Run the scripted harnesses that exercise real user paths:

1. **pi-ai providers, OAuth loaders, and API-key probes (`verify:pi-ai`):**
   ```bash
   bun run verify:pi-ai
   ```
   Verifies live enumeration of all `@earendil-works/pi-ai` providers, bundled OAuth flow registration (`registerBunOAuthFlows()` — no `import.meta.url.endsWith` crash), all 9 OAuth providers starting cleanly, `sessionId` injection for `opencode-go` (`x-opencode-session`), and rejection of invalid API keys without persisting to Vault.

2. **Live Chromium browser checks (`verify:browser`):**
   ```bash
   bun run verify:browser
   ```
   Drives real headless Chromium against `https://app.kiko.works` (or `TARGET_URL=http://localhost:8851 bun run verify:browser`): cold boot paint `< 3s` with `0` console/page errors, Clerk CDN blocked resilience, stale localStorage pre-auth isolation, and `/connect/callback?code=...` non-hanging render.

3. **Real Cloudflare canary (`apps/control-plane canary`):**
   ```bash
   CLOUDFLARE_ACCOUNT_ID="<id>" CLOUDFLARE_API_TOKEN="<token>" bun run --cwd apps/control-plane canary
   ```
   Runs the control plane's Worker and ConnectJob locally and deploys the headless bundle (build it first) to throwaway `kiko-canary-ryz-*` Workers on real Cloudflare: a fresh connect job to protocol 4, an in-place upgrade that keeps the access key, a v3 backend refusing a v4 client then updating in place, the socket during an upgrade, an existing Worker with another Durable Object class (never deleted), and a cold isolate against the base bundle. `CANARY_BASE_BUNDLES` and `CANARY_PREVIOUS_BUNDLES` point at the base and previous-protocol `_bundles` directories. Its `afterAll` deletes every canary it created.
   **NEVER delete `hbanalytics`, `stats`, or `xeffect`-related Cloudflare resources.**

4. **Feature map:** read [features/README.md](features/README.md) and follow the feature file matching your change before marking work complete.

## Evidence

Save verification logs/screenshots to `/tmp/kiko-verify/` (or the conversation artifact directory) — never commit scratch screenshots (e.g. `3.png`) into the repo.

Proof standards:
- Exercise the real user path (live Chromium DOM/screenshots, real `@earendil-works/pi-ai` provider calls, real Cloudflare API deploys), never mocks that skip the failing boundary.
- Report exact command exit codes, pass/fail counts, deployed Cloudflare Version ID, and any console/network errors observed.

## Cleanup

- The canary deletes its `kiko-canary-ryz-*` workers in `afterAll`; list the account's scripts afterwards to confirm none remain.
- If you launched local `wrangler dev` or `vite`, stop only the PID you started (never `pkill` by name).
- Keep proof artifacts in `/tmp/kiko-verify/`; remove only temporary server processes.

## Helpers

| Command | Script | What it proves |
| --- | --- | --- |
| `bun run verify:pi-ai` | `apps/server/scripts/verify-pi-ai.ts` | Bundled pi-ai OAuth loaders, all 9 OAuth flows, `x-opencode-session` probe, invalid key rejection |
| `bun run verify:browser` | `scripts/verify-live-browser.ts` | Live Chromium boot, Clerk-blocked fallback, pre-auth isolation, OAuth callback route |
| `bun run --cwd apps/control-plane canary` | `apps/control-plane/canary/deploy.canary.ts` | 6 real Cloudflare connect, upgrade, protocol, legacy-class and cold-isolate scenarios |
| `bun scripts/verify-v3-ui.ts` | `scripts/verify-v3-ui.ts` | V3 token, typography, and structural UI invariants |
