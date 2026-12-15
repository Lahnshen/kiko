# Tock Package System — Architecture & Implementation Plan

> **Core Philosophy (borrowed from `deepseek-harness` / Cordis, adapted natively for Cloudflare Workers Free Tier):**
> Give users a tiny, unprivileged Kernel and make **everything else a swappable, composable, reversible Package** — both UI and backend — running on **each user's own Cloudflare Worker for free**, with **zero forks**, **zero artificial gates**, and **seamless upstream Tock updates**.

---

## 1. Guiding Principles

1. **No Privileged Core:** Tock's built-in features (chat bubbles, sidebar, composer, settings, memory, routines, artifacts, MCP, email, and even the default agent loop) are **In-Box Packages** built on the exact same `@tock/sdk` and `@tock/kernel` contracts available to user and community packages.
2. **Zero Artificial Gates:** Never assume or block *how* a user solves a problem. Packages can be frontend-only, backend-only, full-stack, browser-WASM, direct external WebSocket/WebRTC, external API/MCP adapters, or multi-actor agent architectures. The only hard walls are Cloudflare's platform limits — never Tock-imposed rules.
3. **Ordered Patch Layers (Zero Forks):** User choices live in a **Profile Patch Layer** in `TockDO` SQLite (`In-Box Defaults → Installed Bundles/Packages → User Patches → Channel Overrides`). When Tock ships an update, In-Box packages upgrade cleanly while every user override, disabled built-in, and external package stays intact.
4. **Instant Activation & Reversible Effects:** Turning any package on/off takes **< 100 ms with zero page reload and zero Cloudflare redeploy**. Disabling a package cleanly detaches every UI slot, tool, hook, prompt section, and alarm; uninstalling drops its namespaced data cleanly.
5. **Safety Without Paternalism:** Never brick a user's Tock. Backend hooks/loops use `effect/persistence/CircuitBreaker` + fuel caps + automatic fallback to `@tock/agent-pi`; updates are atomic with 1-click rollback.
6. **Backend-First Execution (Current Scope):** Build and prove the entire **backend package kernel, Effect v4 services, In-Box toggles, `djs` runtime, swappable agent loops, `TockActorDO`, and npm/GitHub/Marketplace installer** first — with **zero UI changes** right now. Frontend UI slots (`03-frontend-slots-and-sdk.md`) come in Phase 2, and **Creator Mode is deferred** for now.

---

## 2. System Architecture Overview

```mermaid
flowchart TB
    subgraph BROWSER["Browser (app.kiko.works — Unlimited Client Compute)"]
        BK["Frontend Kernel\n(Auth, WS Sync, Router, Safe Mode ?safe=1)"]
        REG["UI Slot & Override Registry\n(Exclusive + Additive Outlets)"]
        SKIN["Declarative Skin Engine\n(Themes, Fonts, Icons — 0 JS)"]
        NAT["Native ESM Slot Packages\n(ErrorBoundary + Auto-Fallback)"]
        IFR["Sandboxed UI Packages\n(artifact-runtime Iframe + Bridge)"]
        BBUILD["In-Browser Transpiler\n(sucrase / esbuild-wasm for Creator Mode)"]
    end

    subgraph EDGE["User's Own Cloudflare Worker (Free Tier — $0)"]
        ROUTER["HTTP / WS Edge Router\n(/ws, /api/packages/*, /api/webhooks/pkg/*)"]
        subgraph TOCKDO["TockDO — Owner Kernel (SQLite DO)"]
            KRN["@tock/kernel Runtime\n(LLM Proxy, Tool Hub, Hook Bus, Vault, Alarms)"]
            PROF[("Profile & Patch Store\n(In-Box, Installed, Patches, Lock, State)")]
            DJS["@earendil-works/djs Sandbox\n(Warm QuickJS WASM + Fuel Caps + Circuit Breaker)"]
            INBOX["In-Box Backend Packages\n(@tock/agent-pi, @tock/memory, @tock/routines, ...)"]
        end
        ACTOR["TockActorDO — Generic Reusable Actor\n(Isolated SQLite DO per Coworker / Bot / Worker)"]
    end

    subgraph DIST["Distribution & External Ecosystems"]
        MKT["Tock Marketplace\n(GitHub-backed JSON Index + SHA-256)"]
        NPM["npm Registry Tarballs\n(registry.npmjs.org — no pnpm needed)"]
        GH["GitHub Releases / Archives\n(github:owner/repo@ref)"]
        EXT["User-Brought External Services\n(MCP, Browsers, Cobalt/yt-dlp, VPS, Local Daemons)"]
    end

    BK <-->|"Hibernated WS (Live Events + State Sync)"| ROUTER
    BK --> REG
    REG --> SKIN
    REG --> NAT
    REG --> IFR
    BBUILD -->|"Pre-bundled ESM"| ROUTER
    ROUTER --> KRN
    KRN <--> PROF
    KRN <--> INBOX
    KRN <--> DJS
    KRN <-->|"kernel.actors.spawn()"| ACTOR
    KRN -->|"Fetch Tarball + Verify SHA-256"| MKT
    KRN --> NPM
    KRN --> GH
    KRN <--> EXT
    NAT -.->|"Opt-in direct WS / WebRTC / API"| EXT
```

---

## 3. Concrete Acceptance Scenarios (What Must Work End-to-End)

| Scenario | Package Shape | How It Works on Cloudflare Free | Go-Live Time |
|---|---|---|---|
| **Swap chat bubbles → streamed prose** | Frontend-only (`chat.message` exclusive slot) | Disables `@tock/chat-bubbles` in User Patch Layer; enables `@community/streamed-prose` ESM module | **< 100 ms** (no reload) |
| **Clickable, agent-aware Pomodoro timer** | Full-stack (`chrome.overlay` UI + `server.js` state/tools/prompt/alarm) | Floating overlay synced to DO SQLite over WS; injects 1-line prompt context + `pomodoro_start/stop` tools + alarm callback | **~1–2 s** from Creator Mode; **< 100 ms** toggle |
| **Swap themes, icons, fonts, settings** | Declarative Skin + `settings.section` | CSS variables + SVG icon map + JSON Schema auto-form (0 JS for skins) | **Instant** (0 reload) |
| **Multi-agent Coworkers (`fayazara/coworkers` style)** | Bundle (`agent.loop` + `sidebar.nav` + `TockActorDO`) | Disables `@tock/agent-pi`; spawns isolated `TockActorDO` per coworker with own SQLite/memory/routines; I/O-bound LLM orchestration | **< 100 ms** toggle |
| **Anime / Movie Tracker** | Full-stack (`sidebar.nav` + `server.js` AniList/TMDB tools + schedule) | Pure `fetch()` + namespaced SQLite `plg_<id>_*` + release notifications | **< 1 s** install |
| **Bring Your Own Browser / YouTube tool** | Full-stack Adapter (`rightPanel.tab` + `server.js` + opt-in direct WS/WebRTC) | Package UI connects directly to user's browser stream (noVNC/WebRTC/Steel/local) or external Cobalt/yt-dlp endpoint; agent gets tools | **< 1 s** install |
| **Disable any Tock built-in** | User Patch Layer (`disabled: true`) | Built-in tools/prompts/hooks/UI slots vanish immediately; data kept until uninstall | **< 100 ms** |
| **Upstream Tock update** | Control-Plane Worker + Web deploy | In-Box packages update; User Patch Layer & external packages remain intact on `tockApi` | Zero fork, zero data loss |

---

## 4. Cloudflare Free Tier Realities & Design Budgets

| Platform Constraint | Free Tier Limit | How This Plan Stays Safely Under It |
|---|---|---|
| Active CPU per request | **10 ms** | I/O (`fetch`, LLM streaming, DO calls) does not count; native JS declarative `when` matchers run before waking `djs`; warm sandbox reuse; strict per-hook fuel budget; heavy UI/WASM/transpilation runs in the browser |
| Dynamic `eval` / dynamic `.wasm` | **Disallowed** | Backend JS packages execute inside Tock's statically bundled `@earendil-works/djs` QuickJS WASM (already in Tock); browser handles dynamic ESM and WASM freely |
| Worker bundle size | **64 MiB uncompressed** | User packages live as data in DO SQLite / R2, never bloating the base Worker bundle |
| Durable Object classes | **Static migrations only** | Packages never declare raw DO classes; Tock Kernel ships one reusable `TockActorDO` class for unlimited isolated actors |
| Durable Object SQLite | **5 GB free** | Package code + state + namespaced `plg_<id>_*` tables live in SQLite (with R2 spill for large assets when bound) |
| Subrequests per invocation | **50** | Shared `Guards` subrequest budget + per-package capability limits |

---

## 5. Plan Document Index

| Document | Scope |
|---|---|
| [01-manifest-and-layers.md](./01-manifest-and-layers.md) | Package manifest (`package.json` + `"tock"`), package kinds, Bundles/meta-packages, `dsh`-style ordered patch layers, versioning (`tockApi`), and SQLite schema |
| [02-backend-kernel.md](./02-backend-kernel.md) | Refactoring `TockDO` into Kernel + In-Box packages, `@tock/kernel` API, `djs` execution & 10 ms CPU guardrails, swappable `agent.loop`, generic `TockActorDO`, and optional Gear-2 Worker composition |
| [03-frontend-slots-and-sdk.md](./03-frontend-slots-and-sdk.md) | Two-stage browser boot, complete UI slot inventory (exclusive vs additive), `@tock/sdk` hooks, two-tier trust model (Declarative / Sandboxed / Native ESM), Safe Mode (`?safe=1`), and Pomodoro walkthrough |
| [04-distribution-updates-and-validation.md](./04-distribution-updates-and-validation.md) | Marketplace / npm tarball / GitHub / Zip installer, 4-stage atomic validation pipeline, upstream vs third-party update flows, permission diffs, and 1-click rollback |
| [05-roadmap-and-workstreams.md](./05-roadmap-and-workstreams.md) | **Backend-first** phased milestones (M0–M4, zero UI changes), Phase 2 UI slots, exact Tock repo file map, and automated verification gates |
| [06-effect-v4-natives-and-deps.md](./06-effect-v4-natives-and-deps.md) | Verified `effect@4.2.0` native APIs (`SemVer`, `SemVerRange`, `Graph`, `Tar`, `Zip`, `Glob`, `CircuitBreaker`, `Digest`, `Cache`, `Pool`, `PartitionedSemaphore`) & zero-bloat dependency audit |
