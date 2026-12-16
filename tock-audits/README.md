# Tock Cloudflare Free-Tier Audits, Architecture & Execution Plans

**Audited commit:** `020c1c86cdb0766db77c4774459f05128cf4032d` (`main`, post-PR #59 OpenUI Visuals & PR #60 Cloudflare-Native Package System)
**Constraint:** **100% pure Cloudflare Free + Browser only** ($0/mo — no paid plan, no BYO companion node, no external servers).

---

## Documents in This Folder

| File | What's Inside |
|---|---|
| [01-main-and-pr60-audit.md](./01-main-and-pr60-audit.md) | Complete codebase audit of HEAD `020c1c86`: **10 NEW leaks introduced in PR #60** (`N1`–`N10`) plus **re-verification of all 10 prior leaks** (`#1`–`#10`) with exact `file:line` references, quantified Cloudflare Free-tier impact, and concrete fix specs. |
| [02-cloudflare-free-limits-and-capacity.md](./02-cloudflare-free-limits-and-capacity.md) | Verified Cloudflare Free-tier limits (from live `developers.cloudflare.com/*/llms.txt` docs), the Packed-1-DO vs. Sharded-N-DO Catch-22 math, and honest Before vs. Phase-1 vs. Full-Architecture capacity estimates. |
| [03-architecture-blueprints.md](./03-architecture-blueprints.md) | Detailed implementation blueprints for the 5 complex pure-Cloudflare-Free scale-down transformations: Stateless Edge I/O Proxy Worker, Cloudflare Workflows Free packed multi-turn agent loops, Presigned R2 + Zero-Wake Public Artifacts, 4-Tier Quota Stacking (DO + D1 + R2 + KV) + 1-Row Packed Blobs + Int8 Embeddings, and Virtual Actors + Browser OPFS SQLite-WASM offload. |
| [04-execution-plan-10-workstreams.md](./04-execution-plan-10-workstreams.md) | The 10 disjoint, conflict-free implementation workstreams (`W1`–`W10`) executed concurrently across 10 `opencode` `deepseek-v4.1-flash` (`high`) agents to eliminate all immediate Free-tier leaks without breaking existing contracts. |
| [05-benchmark-estimated-vs-actual.md](./05-benchmark-estimated-vs-actual.md) | Real `workerd` + `.split-dist` A/B benchmark (`main` `020c1c86` vs `feat/cf-free-nirvana`) comparing `< Estimated >` vs `< Actual >` across SQLite rows read/written, bundle bytes, latency, and live Cloudflare telemetry. |
| [06-round2-deep-audit.md](./06-round2-deep-audit.md) | Combined Round 2 deep forensic audit (`A1`–`A4` + main-agent pass): warm turn 16 → 3–4 row plan, SQLite `WITHOUT ROWID`/partial index cleanup, untouched subsystem OOM/N+1 bombs, live `kiko-app` 23.91 ms p99 CPU root causes, frontend wake storms, and CI gate audit. |
| [live-cf-baseline-7d.json](./live-cf-baseline-7d.json) | Live 7-day Cloudflare GraphQL & REST telemetry baseline captured from account `fd317a5802334ffaae0cc7d6d4efba63` via `scripts/cf-free-verify.ts`. |
| [cloudflare-free-visual.html](./cloudflare-free-visual.html) | Standalone interactive visual comparing Today vs. Pure Cloudflare Free Scale-Down-to-Zero architecture, leaks, capacity bars, and 6-primitive quota stacking. |

---

## Executive Summary: Biggest Findings on `020c1c86`

PR #60 added Tock's full Cloudflare-native Package System (`PackageRegistry`, `PackageRuntime`, `PackageActors`, `TockActorDO`, `PackageInstaller`, `PackageValidator`, `packages/edge.ts`), which is a huge capability leap — and also introduced **critical Free-tier regressions** alongside the 10 pre-existing leaks:

1. **Eager WASM regression (`N7` + `#8`):** Static imports of `djs-wasm.js` in `packages/Runtime.ts:13` and `packages/Validator.ts:25` (plus `es-module-lexer` and top-level `photon.wasm` in `do/index.ts:99`) force **two WASM modules** + **53+ Effect services** to initialize on every cold `TockDO` wake.
2. **128 MB DO RAM OOM cliff (`N2`):** `PackageRuntime` pools up to **`MAX_SANDBOX_POOL_SIZE = 16`** QuickJS WASM instances (16–32 MB each = up to 512 MB theoretical!) inside a 128 MB DO, while `TockActorDO` spawns uncapped concurrent `makeIsolated` 32 MB sandboxes.
3. **GB-s Multiplication & Hibernation Pinning (`N1`, `#1`, `#2`):**
   - `TockActorDO` has no per-owner/per-package cap, allows `delaySeconds = 0` alarm loops (2 actors every 10s = `22,118 GB-s/day`, 170% of the entire `13,000 GB-s/day` Free cap!), and `PackageHost.alarms.schedule` allows 1s alarms.
   - `McpIdle.ts` pins `TockDO` awake for +60s (+7.5 GB-s) per MCP turn under `durable_object_io_tasks_prevent_eviction`.
   - `TockDO.onStart()` runs unconditional wake recovery + `1_000 ms` timer + eager `lifecycle.start()` on read-only RPCs + unconditional `persistAppOrigin()` SQLite write on every cold HTTP wake.
4. **Massive SQLite Read/Write Amplification (`N3`, `N4`, `N5`, `N6`, `#3`–`#7`, `#9`):**
   - `PackageManager.trackRuntimeOutcome` calls `resetFailures()` -> 4 SQLite reads + full manifest Schema decode on **every** successful package call (even when `failure_count === 0`).
   - `PackageRegistry.getFile()` reads and Schema-validates the **entire `files_json` blob** (up to 12 MB / 500 files) on every call, with uncached `ensureReady()` & `ensurePackageTablesOnce()` probes.
   - `TockActorDO.callActor` writes `UPDATE actor_meta` on every read-only call, probes `sqlite_master` on every call, never prunes `actor_log`, and both `actor-sandbox.ts` and `SqlSandbox.ts` call `cursor.toArray().slice(0, MAX)` (billing every discarded row read).
   - `artifact-schema.ts` runs 36 DDL statements on every cold artifact wake; `ArtifactLiveStore` writes SQLite on unchanged polls; `ArtifactRecords` has no SQL `LIMIT` and breaks index order with `COALESCE(sort_key, '')`; `Subagents.ts` writes SQLite every 400 ms; `Steps.ts` never prunes; `ChatLog.ts` runs `LIKE '%"entries":%'`; `Memory.ts` scans 500 float32 BLOBs (~3 MB) per query.
5. **Wasted Worker & DO Requests on Immutable Assets (`N9`, `#10`):**
   - `/assets/*` sits in `run_worker_first` (burning the 100k Worker req/day cap on Vite chunks even though `apps/web/public/_headers` already configures immutable caching).
   - `/api/packages/pkg/:id/:ver/*` and `/api/files/:id` wake `TockDO` + boot `lifecycle.start()` without checking `caches.default`.

---

## Expected Trajectory (100% Pure Cloudflare Free)

| Metric | Today (`020c1c86`) | After Phase 1 (W1–W10 Verified Fixes) | After Full Pure-CF-Free Blueprint |
|---|---|---|---|
| **Concurrent heavy sessions** | 2–3 (128 MB DO RAM / 6-conn cap) | 6–10 (RAM cliff & hot-loop waste removed) | **100+** (Workflows Free + stateless Edge Proxy) |
| **Daily sustained turns** | ~500–1,500 (write/GB-s exhaustion) | ~3,000–6,000 (10×–30× fewer writes/reads) | **15,000–30,000+** (packed Workflow bursts + `<15 ms` DO commits) |
| **Idle wake / no-op poll cost** | 10–15 SQLite writes + 36 DDLs + 1s recovery + 60s MCP pin | **0 writes**, 0 DDLs, 0 recovery on clean read wakes | **0 DO wakes** (ETag `304` + KV + Edge Cache) |
| **Free storage stacked** | 1 GB DO SQLite (most blobs inline) | 1 GB DO + R2 offload + int8 embeddings (4× vector density) | **17 GB** (1 GB DO + 5 GB D1 + 10 GB R2 + 1 GB KV) |
| **Public artifact / static views** | 1 DO wake + 1 SQLite write per view (`no-store`) | Buffered writes + Edge Cache for frozen pubs + 0 Worker reqs on `/assets/*` | **Millions/day** at 0 DO wakes (R2 + KV + `caches.default`) |
