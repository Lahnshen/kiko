# 05 — Backend-First Implementation Roadmap, Repo Touchpoints & Verification

> **Current Scope:** **Backend-only first (M0 → M4) — ZERO UI changes right now.** Creator Mode is deferred. Every backend subsystem is built Effect-first using verified `effect@4.2.0` native modules (see [06-effect-v4-natives-and-deps.md](./06-effect-v4-natives-and-deps.md)). Frontend UI slots & Settings UI move cleanly to **Phase 2 (M5)** once the backend package engine is battle-tested via unit, DO, and RPC/backend-tool tests.

---

## 1. Milestone Dependency Flow (Backend-First)

```mermaid
flowchart LR
    subgraph P1["Phase 1: Backend Only (Zero UI Changes)"]
        M0["M0: Protocol Schemas,\nSQLite Tables & Layer Resolver\n(Schema, SemVer, Graph)"]
        M1["M1: Backend Kernel &\nToggleable In-Box Packages\n(PackageHostExtension)"]
        M2["M2: Executable djs Runtime,\nValidator & CircuitBreaker\n(Glob, Pool, es-module-lexer/minimal/js)"]
        M3["M3: Swappable Agent Loops\n& Generic TockActorDO\n(kernel.llm + kernel.actors)"]
        M4["M4: Unified Installer &\nUpdate / Rollback Engine\n(Tar, Zip, Digest, HttpClient)"]
    end

    subgraph P2["Phase 2: Frontend (Later — Not Now)"]
        M5["M5: Frontend Kernel,\nUI Slots, Skins & Safe Mode"]
    end

    M0 --> M1 --> M2 --> M3
    M2 --> M4
    M3 -.->|"After backend verified"| M5
    M4 -.->|"After backend verified"| M5
```

---

## 2. Phase 1 Detailed Milestones (Backend Only, Effect v4 Native)

### M0 — Protocol, Manifest Schema, SQLite Tables & Pure Layer Resolver
- **Protocol (`packages/protocol/src/packages/`):**
  - Canonical `"tock"` manifest & patch schemas via `effect/Schema`.
  - SemVer & `tockApi` compatibility checks via native **`effect/SemVer`** + **`effect/SemVerRange`**.
  - Typed RPC tags (`packages.list`, `packages.get`, `packages.toggle`, `packages.patch`, `packages.stateGet`, `packages.statePatch`, `packages.call`, `packages.install`, `packages.checkUpdates`, `packages.update`, `packages.rollback`, `packages.uninstall`) added to `UnaryProtocol` + `DomainEvents` (`packages.changed`, `package.state.changed`).
  - Typed `Schema.TaggedError` domain failures (`PackageInvalid`, `PackageNotFound`, `PackageConflict`, `PackageFetchError`, `PackageSandboxError`, `PackageCircuitOpen`).
- **Storage (`apps/server/src/storage/Schema.ts`):**
  - Add `tock_packages`, `tock_package_revisions`, `tock_package_deps`, `tock_package_patches`, `tock_package_state`, `tock_package_actors`.
- **Pure Resolver (`apps/server/src/packages/Resolver.ts`):**
  - 5-layer precedence resolver (`In-Box → Bundles → External → User Patch → Channel Override`).
  - Bundle flattening, cycle detection, and install order using native **`effect/Graph`** (`Graph.directed`, `Graph.isAcyclic`, `Graph.topo`).
  - Zero runtime dependencies beyond `effect@4.2.0`.

### M1 — Backend Kernel & Toggleable In-Box Packages
- **In-Box Catalog (`apps/server/src/packages/InBox.ts`):**
  - Model Tock's existing backend features as first-party In-Box Packages (`@tock/agent-pi`, `@tock/memory`, `@tock/routines`, `@tock/artifacts`, `@tock/files`, `@tock/mcp`, `@tock/email`, `@tock/webfetch`, `@tock/subagents`, `@tock/visuals`).
- **`PackageRegistry` service (`apps/server/src/packages/Registry.ts`):**
  - `Context.Service` + `Layer.effect`, hot resolved profile cached in `SubscriptionRef` / `Ref` and invalidated atomically on write, serialized per package via `effect/PartitionedSemaphore`.
- **Dynamic `PiHarness` wiring (`apps/server/src/do/index.ts` & `apps/server/src/runtime/tools/`):**
  - Replace static built-in tool/section/hook installation with a dynamic `PackageHostExtension` that reads enabled packages on each turn.
  - Gate alarms and webhooks by `registry.isEnabled(packageId)`.
  - Wire RPC handlers in `apps/server/src/do/handlers/packages.ts` (reachable via `backend_call` and RPC tests — zero UI changes).

### M2 — Executable `djs` Package Runtime, 4-Stage Validator & CircuitBreaker
- **`PackageValidator` service (`apps/server/src/packages/Validator.ts`):**
  - Stage 1: `effect/Schema` manifest + `effect/SemVerRange` `tockApi` check + `effect/JsonSchema` validation.
  - Stage 2: Static ESM import/export audit using **`es-module-lexer/minimal/js`** (pure JS/asm.js, zero WASM, CF Workers safe).
  - Stage 3: `djs` syntax/dry-run check (200k fuel, 8 MiB RAM, `readOnly: true`, 0 fetch).
  - Stage 4: Capability & permission diff against previously granted permissions.
- **`PackageRuntime` service (`apps/server/src/packages/Runtime.ts`):**
  - Capability-gated `kernel` bridge inside `djs` (`state`, `db` via `ArtifactSql` `plg_<hash>_*` prefixing, `blobs`, `cache`, `tools`, `alarms`, `notify`, `vault` scoped to `pkg:<id>:*`, `fetch` via `HttpClient` with timeout + allowlist).
  - Native V8 declarative `when` hook matching using **`effect/Glob`** (non-matching hooks never wake `djs`).
  - Fault isolation via native **`effect/persistence/CircuitBreaker`** (`CircuitBreaker.consecutive(3)` per `packageId`) + `djs` fuel caps.
  - Expose `/api/packages/pkg/:id/:ver/*` and `/api/webhooks/pkg/:id/*` in `apps/server/src/index.ts`.

### M3 — Swappable Agent Loops & Generic `TockActorDO`
- **Generic Actor DO (`apps/server/src/do/TockActorDO.ts`):**
  - Add reusable `TockActorDO` SQLite Durable Object to `wrangler.jsonc`, `wrangler.split.jsonc`, `alchemy.run.ts`, and `apps/control-plane/src/Cloudflare.ts` migrations.
  - Expose `kernel.actors.{spawn,call,list,destroy}` (backed by `tock_package_actors` + `env.TOCK_ACTOR_DO.idFromName(...)`).
- **Exclusive `agent.loop` dispatch (`apps/server/src/do/SessionOps.ts`):**
  - Expose native V8 `kernel.llm.stream()` / `kernel.llm.complete()` and `kernel.stream.emit*()` to the active `agent.loop` winner.
  - Default winner: `@tock/agent-pi`; circuit-breaker trip automatically falls back to `@tock/agent-pi`.
  - Prove via automated tests with two test packages: a **Planner-Critic loop** and a **Multi-Actor Coworkers loop** spawning isolated `TockActorDO` instances.

### M4 — Unified Pre-Bundled Installer, Updates & Atomic Rollback
- **`PackageInstaller` service (`apps/server/src/packages/Installer.ts`):**
  - Single streaming archive unpacker using native **`effect/encoding/Tar`** (+ `DecompressionStream("gzip")`) and **`effect/encoding/Zip`** with byte, entry-count, and compression-ratio bomb limits.
  - Integrity verification via native **`effect/crypto/Digest`** (`Digest.sha256` / SRI).
  - Outbound fetches via **`effect/http/HttpClient`** (`filterStatusOk`, `Effect.timeout`, `HttpClient.retryTransient`) + metadata TTL caching via **`effect/Cache`**.
  - Supports **Marketplace JSON index**, **`npm:<pkg>@<ver>`** (`registry.npmjs.org` `.tgz`), **`github:owner/repo@<ref>`**, and **raw `.zip`/`.tgz` upload**.
  - Atomic revision swap (`previous_version = active_version`), permission-escalation gate on update, 1-click `packages.rollback`, and transactional `packages.uninstall` (drops `plg_<hash>_*` tables, `pkg:<id>:*` vault keys, alarms, actors, and orphaned bundle deps).

---

## 3. Exact Backend Repository Touchpoint Map (Phase 1 — Zero Frontend Files Touched)

| Location | New / Modified | Responsibility |
|---|---|---|
| `packages/protocol/src/packages/` | **New** | Manifest, patch, state, and RPC/event `effect/Schema` definitions |
| `packages/package-sdk/` | **New** | `@tock/kernel` TypeScript types + `.d.ts` contract (backend first; `@tock/sdk` frontend added in Phase 2) |
| `apps/server/src/packages/Resolver.ts` | **New** | Pure 5-layer resolver & `effect/Graph` bundle flattener |
| `apps/server/src/packages/InBox.ts` | **New** | First-party In-Box package catalog & capability gates |
| `apps/server/src/packages/Registry.ts` | **New** | `Context.Service` for package SQLite CRUD, patches, state, rollback, uninstall |
| `apps/server/src/packages/Validator.ts` | **New** | 4-stage validator (`Schema`, `SemVerRange`, `es-module-lexer/minimal/js`, `djs` dry-run) |
| `apps/server/src/packages/Runtime.ts` | **New** | Capability-gated `djs` runner, `effect/Glob` hook matcher, `CircuitBreaker`, `kernel.llm` & `kernel.actors` |
| `apps/server/src/packages/Installer.ts` | **New** | Streaming `Tar`/`Zip` + `Digest.sha256` + `HttpClient` installer (Marketplace / npm / GitHub / upload) |
| `apps/server/src/do/TockActorDO.ts` | **New** | Generic reusable SQLite Durable Object for multi-agent / stateful packages |
| `apps/server/src/do/handlers/packages.ts` | **New** | Thin `RpcProtocol` handlers (decode → service call → map error) |
| `apps/server/src/do/index.ts` & `SessionOps.ts` | **Modified** | Dynamic `PackageHostExtension`, `agent.loop` routing, package alarms |
| `apps/server/src/platform/DomainLayer.ts` | **Modified** | Wire package services into `DomainLayer` |
| `apps/server/src/storage/Schema.ts` | **Modified** | Add `tock_packages*` tables |
| `apps/server/src/index.ts` | **Modified** | Add `/api/packages/pkg/*` & `/api/webhooks/pkg/*` edge routes |
| `apps/server/wrangler*.jsonc`, `alchemy.run.ts`, `apps/control-plane/src/Cloudflare.ts` | **Modified** | Register `TockActorDO` SQLite DO binding & migration |

---

## 4. Phase 1 Backend Verification Gates

All Phase 1 gates run via Vitest + `@cloudflare/vitest-plugin` + `bun run check` (no browser/UI changes required):

| Gate | What It Proves |
|---|---|
| **Layer & Graph Suite** | 5-layer precedence, bundle flattening, `effect/Graph` cycle rejection, individual child override inside a bundle, ref-counted uninstall. |
| **In-Box Toggle Gate** | Disabling `@tock/memory`, `@tock/routines`, or `@tock/files` immediately removes their tools, prompt sections, hooks, and alarms in `< 50 ms` while preserving data; re-enabling restores them cleanly. |
| **Executable Full-Stack Backend Gate** | Installing a Pomodoro test package exposes `pomodoro_start`/`pomodoro_stop`, updates `tock_package_state`, injects `renderPromptContext`, fires its scheduled alarm, and isolates its `plg_<hash>_*` SQLite tables & `pkg:<id>:*` vault keys. |
| **10 ms CPU & CircuitBreaker Gate** | 10 installed packages with non-matching `effect/Glob` hooks add `< 0.5 ms` overhead; infinite-loop package hits fuel limit and trips `effect/persistence/CircuitBreaker` after 3 faults without breaking chat. |
| **Swappable Loop & `TockActorDO` Gate** | Switching `agent.loop` runs a custom multi-actor loop spawning 2 isolated `TockActorDO` instances; tripping the custom loop falls back automatically to `@tock/agent-pi`. |
| **Installer, Update & Rollback Gate** | Streaming `.tgz` (`effect/encoding/Tar`) and `.zip` (`effect/encoding/Zip`) verify `Digest.sha256`, reject tar/zip bombs, block silent permission escalation on update, roll back atomically to `previous_version`, and purge all package tables/secrets on uninstall. |
| **Repo Health Gate** | `bun run check` (`typecheck` with `effect-tsgo`, `lint`, `knip`, all existing tests, `budget`, `boot-closure`) passes with zero regressions. |
