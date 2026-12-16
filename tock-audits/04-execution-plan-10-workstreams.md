# Execution Plan: 10 Concurrent Verified Scale-Down Workstreams (`W1`–`W10`)

These 10 workstreams fix all immediate, verified, low-risk Cloudflare Free-tier leaks discovered in [01-main-and-pr60-audit.md](./01-main-and-pr60-audit.md) on `main` (`020c1c86`). Each workstream owns a **strictly disjoint set of files** so all 10 run concurrently in isolated worktrees on **`opencode` / `opencode-go/deepseek-v4.1-flash` (`variant: "high"`)** with zero merge conflicts.

> **Complex Phase 2–4 Shifts** (Stateless Edge I/O Proxy, Cloudflare Workflows Free agent loops, Presigned R2 + KV public artifact publishing, D1 cold archive) are preserved in [03-architecture-blueprints.md](./03-architecture-blueprints.md) for staged rollout after these foundational leaks are sealed.

---

## Workstream Ownership Matrix (Zero File Overlap)

| ID | Focus | Audit Items | Exclusive Files Owned |
|---|---|---|---|
| **W1** | Lazy WASM (`djs-wasm`, `es-module-lexer`) & QuickJS Sandbox Pool Caps | `N7`, `N2` (Runtime) | `apps/server/src/packages/Runtime.ts`, `apps/server/src/packages/runtime-wrapper.ts`, `apps/server/src/packages/Validator.ts`, `packages/protocol/src/packages/index.ts`, `apps/server/test/packages-runtime.test.ts` |
| **W2** | `TockActorDO` & Actor Sandbox Hardening (actor caps, 60s alarm floor, no `sqlite_master` on warm calls, no-op `UPDATE actor_meta` fix, `actor_log` pruning, early cursor break, single-sandbox semaphore, dynamic `es-module-lexer`) | `N1` (actors), `N2` (actors), `N5`, `N7` (actor-sandbox) | `apps/server/src/do/TockActorDO.ts`, `apps/server/src/do/actor-sandbox.ts`, `apps/server/src/do/actor-sql.ts`, `apps/server/src/packages/Actors.ts`, `apps/server/test/packages-actor-do.test.ts` |
| **W3** | `PackageRegistry` & `PackageManager` Read/Write Elimination (`resetFailures` fast-path, `ensureReady` + `ensurePackageTablesOnce` caches, bounded `getFile` LRU cache, no-op `toggle`/`patchState`, 60s `PackageHost` alarm floor, `hasExternalPackages` hook short-circuit) | `N1` (host), `N3`, `N4`, `N6` (registry), `N8` (hooks) | `apps/server/src/packages/Registry.ts`, `apps/server/src/packages/registry-lifecycle.ts`, `apps/server/src/packages/registry-sql.ts`, `apps/server/src/packages/Manager.ts`, `apps/server/src/packages/manager-host.ts`, `apps/server/src/packages/Extension.ts`, `apps/server/src/packages/schema.ts` |
| **W4** | `SqlSandbox` Cursor Early-Break, Sargable Blob Prefix Seek & Throttled Cache Expiry | `N5` (SqlSandbox), `N6` (SqlSandbox) | `apps/server/src/packages/SqlSandbox.ts`, `apps/server/test/packages-security-sql-actor.test.ts` |
| **W5** | `TockDO` Cold-Wake, `McpIdle`, `RunSettlement`, Lazy `photonImages` & `session-package-loop` Streaming Coalescing | `#1`, `#2`, `#7` (settlement), `#8` (photon), `N10` | `apps/server/src/do/McpIdle.ts`, `apps/server/src/do/index.ts`, `apps/server/src/do/session-meta.ts`, `apps/server/src/do/RunSettlement.ts`, `apps/server/src/do/session-package-loop.ts` |
| **W6** | Artifact Schema Persistence (`tock_meta` version gate) & Living Artifact No-Op Write Elimination | `#3`, `#4` | `apps/server/src/storage/artifact-schema.ts`, `apps/server/src/storage/ArtifactLiveStore.ts`, `apps/server/src/automation/artifact-living.ts` |
| **W7** | `ArtifactRecords` Indexed SQL Pagination + Public Publication `access_count` Buffering, Frozen Edge Caching & `markOpened` Debounce | `#5`, `#6` | `apps/server/src/storage/ArtifactRecords.ts`, `apps/server/src/storage/artifact-publications.ts`, `apps/server/src/storage/artifact-state-library.ts`, `apps/server/src/http/artifacts-public.ts` |
| **W8** | Subagents In-Memory/Throttled Progress + `Steps` Pruning + `ChatLog` `LIKE`-Scan Elimination | `#7` (Subagents), `#9` (`Steps`, `ChatLog`) | `apps/server/src/runtime/Subagents.ts`, `apps/server/src/runtime/Steps.ts`, `apps/server/src/runtime/ChatLog.ts` |
| **W9** | Memory Int8 Embedding Quantization (Dual-Read `Q8`/Float32) & Bounded Vector Candidate Scan | `#9` (`Memory`), Blueprint §4 | `apps/server/src/memory/Embeddings.ts`, `apps/server/src/memory/Memory.ts` |
| **W10** | Zero-Wake Package Edge Asset Caching (`caches.default`), File Download Edge Caching & Removing `/assets/*` from `run_worker_first` | `N9`, `#10` | `apps/server/src/packages/edge.ts`, `apps/server/src/http/files.ts`, `apps/server/wrangler.jsonc`, `apps/server/wrangler.split.jsonc`, `alchemy.run.ts` |

---

## Verification Gate (Per Workstream + Integrated)
1. Every workstream runs targeted `bun run --cwd apps/server test <suite>` and `bun run typecheck` inside its isolated worktree.
2. After all 10 workstreams complete, merge into an integration worktree created via `git twig new`, run full `bun run typecheck && bun run lint && bun run test`, and review any edge cases with a **Devin Neon High** reviewer if needed before landing.
