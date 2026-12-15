# Cloudflare Free-Tier Scale-Down Audit — Tock `main` (`020c1c86`)

Read-only audit of HEAD `020c1c86cdb0766db77c4774459f05128cf4032d` (post-PR #59 / PR #60).

**Cloudflare Workers + DO SQLite Free-tier ceilings used for quantification:**
- **Workers:** 100,000 req/day, 10 ms CPU/invocation
- **Durable Objects:** 100,000 req/day, **13,000 GB-s/day** (= 104,000 active DO-seconds/day at 128 MB = 0.125 GB/DO), **5,000,000 SQLite rows read/day**, **100,000 SQLite rows written/day** (tightest ceiling), 5 GB SQLite storage
- **R2:** 10 GB storage, 1M Class A writes/mo, 10M Class B reads/mo, $0 egress

---

## Part 1 — NEW Scale-Down Leaks Introduced in PR #60

### A. DO GB-s & Hibernation Pinning

#### [N1] CRITICAL — `TockActorDO` 128 MB GB-s multiplication, uncapped actor/alarm rate, and 256 MB concurrent billing
- **Citations:**
  - [wrangler.jsonc:10-16](/home/ubuntu/tock/apps/server/wrangler.jsonc:10), [wrangler.split.jsonc:18-25](/home/ubuntu/tock/apps/server/wrangler.split.jsonc:18), [alchemy.run.ts:87-94](/home/ubuntu/tock/alchemy.run.ts:87)
  - [Actors.ts:162-236](/home/ubuntu/tock/apps/server/src/packages/Actors.ts:162) (`spawn` — no actor count limit)
  - [Actors.ts:194-211](/home/ubuntu/tock/apps/server/src/packages/Actors.ts:194), [Actors.ts:260-273](/home/ubuntu/tock/apps/server/src/packages/Actors.ts:260) (`TockDO` synchronously awaits `TockActorDO` RPC)
  - [actor-sandbox.ts:380-400](/home/ubuntu/tock/apps/server/src/do/actor-sandbox.ts:380) (`__actor.alarmSchedule` accepts `delaySeconds >= 0`)
  - [manager-host.ts:211-223](/home/ubuntu/tock/apps/server/src/packages/manager-host.ts:211) (`PackageHost.alarms.schedule` clamps to `Math.max(1, Math.floor(delaySeconds))`)
- **Mechanism & CF Free-tier impact:**
  1. Each `TockActorDO` is an independent SQLite DO billed at **128 MB (0.125 GB)** per active second. `PackageActors.spawn()` enforces zero per-package or per-owner actor cap.
  2. `__actor.alarmSchedule` permits `rawDelaySeconds = 0` (immediate re-arm loop) with no minimum interval, no max pending alarms, and no wake quota. Because Cloudflare keeps a DO warm ~10 s after an alarm completes, **2 actors firing every 10 s pin 256 MB continuously = 22,118 GB-s/day** (170% of the entire 13,000 GB-s/day Free cap) + **17,280 DO requests/day**.
  3. Similarly, `PackageHost.alarms.schedule` allows 1-second alarms on `TockDO` with no cap (up to **86,400 DO requests/day + 10,800 GB-s/day** from one package).
  4. While `TockDO` awaits `stub.initActor()` or `stub.callActor()`, **both** `TockDO` (128 MB) and `TockActorDO` (128 MB) stay resident simultaneously (**256 MB = 0.25 GB-s/s**).
- **Fix spec:**
  - Enforce hard Free-tier ceilings in `PACKAGE_LIMITS`: `maxActorsPerPackage = 4`, `maxActorsPerOwner = 8`, `minAlarmDelaySeconds = 60` (for both `actor-sandbox.ts:384` and `manager-host.ts:217`), `maxPendingAlarmsPerActor = 16`, `maxPendingAlarmsPerPackage = 16`.
  - Default `TockActorDO` to optional/opt-in or coalesce lightweight package actors into `TockDO`'s `tock_package_state` + `DoTasks` unless dedicated isolation is strictly required.

#### [N2] HIGH — Unbounded/un-evicted QuickJS WASM sandbox pools pin RAM inside 128 MB DOs
- **Citations:**
  - [Runtime.ts:93](/home/ubuntu/tock/apps/server/src/packages/Runtime.ts:93), [Runtime.ts:144-229](/home/ubuntu/tock/apps/server/src/packages/Runtime.ts:144), [runtime-wrapper.ts:26](/home/ubuntu/tock/apps/server/src/packages/runtime-wrapper.ts:26) (`MAX_SANDBOX_POOL_SIZE = 16`)
  - [TockActorDO.ts:73-74](/home/ubuntu/tock/apps/server/src/do/TockActorDO.ts:73), [actor-sandbox.ts:431](/home/ubuntu/tock/apps/server/src/do/actor-sandbox.ts:431), [actor-sandbox.ts:472-525](/home/ubuntu/tock/apps/server/src/do/actor-sandbox.ts:472) (`warmSandbox` + uncapped `makeIsolated` on concurrency)
  - [packages/index.ts:25-26](/home/ubuntu/tock/packages/protocol/src/packages/index.ts:25) (`maxHookMemoryBytes = 16 MB`, `maxActionMemoryBytes = 32 MB`)
- **Mechanism & CF Free-tier impact:**
  - `PackageRuntime` pools up to **16 live QuickJS WASM instances** inside `TockDO` (`poolKey = ${packageId}|${tier}|${caps.key}`) with **16–32 MB memory limits each** and **no idle disposal** (only disposed on DO scope finalization or pool overflow). Even 3–4 pooled sandboxes alongside PiHarness + Photon + Effect runtime push `TockDO` toward the **128 MB isolate OOM ceiling**, triggering crash-eviction + cold-wake loops.
  - `TockActorDO`'s `warmSandbox` retains a 32 MB sandbox indefinitely, and concurrent `callActor` calls spawn uncapped `makeIsolated` 32 MB sandboxes (`actor-sandbox.ts:473-475`).
- **Fix spec:**
  - Reduce `MAX_SANDBOX_POOL_SIZE` from `16` to `2` (or `1` on Free tier), reduce `maxHookMemoryBytes` to `8 MB` and `maxActionMemoryBytes` to `16 MB`, and dispose pooled sandboxes after execution (or via an LRU/memory-pressure cap) rather than holding them across idle periods.
  - Serialize `TockActorDO` `warmSandbox` calls via a single `Semaphore.make(1)` instead of spawning uncapped concurrent `makeIsolated` sandboxes.

---

### B. SQLite Row Read/Write Amplification

#### [N3] CRITICAL — `PackageManager.trackRuntimeOutcome` runs 4 SQLite reads + full manifest Schema decode on EVERY successful package execution
- **Citations:**
  - [Manager.ts:370-381](/home/ubuntu/tock/apps/server/src/packages/Manager.ts:370) (`Effect.tap(() => registry.resetFailures(packageId))`)
  - [registry-lifecycle.ts:331-348](/home/ubuntu/tock/apps/server/src/packages/registry-lifecycle.ts:331) (`resetFailures` early return still calls `readPackageById(id)!`)
  - [registry-sql.ts:207-221](/home/ubuntu/tock/apps/server/src/packages/registry-sql.ts:207) (`readPackageByIdSql` LEFT JOIN + `mapPackageRow` Schema decode)
- **Mechanism & CF Free-tier impact:**
  - Every successful `callAction`, `invokeTool`, `renderActivePromptContexts`, `dispatchHooks`, `dispatchAlarm`, `dispatchWebhook`, and `runAgentLoop` calls `registry.resetFailures(packageId)`.
  - Even when `failure_count === 0` (99.9% of calls), `resetFailures` runs:
    1. `ensureReady()` -> `SELECT value FROM tock_meta ...` (1 row read)
    2. `SELECT failure_count, last_error FROM tock_packages WHERE id = ?` (1 row read)
    3. `readPackageById(id)` -> `tock_packages LEFT JOIN tock_package_revisions` (2 rows read + `Schema.decodeUnknownOption(PackageManifest)` + `decodePermissionsJson`) — and `Effect.tap` **immediately discards the return value**.
  - With 1 external package using hooks + `promptContext`, a single 5-tool chat turn runs ~14 package invocations = **56 wasted SQLite row reads + 14 redundant full manifest parses per turn**.
- **Fix spec:**
  - Track `knownFailureCount` in `PackageRegistry`'s in-memory cache (`CachedScopeEntry` / `Map<PackageId, number>`), and in `trackRuntimeOutcome` skip `resetFailures(packageId)` entirely when `entry.failureCount === 0` (or add a `clearFailuresIfNonZero(id): Effect<void>` that returns `void` without calling `readPackageById`).

#### [N4] CRITICAL — `PackageRegistry.getFile()` / `getRevision()` reads & Schema-parses the entire `files_json` blob (up to 12 MB / 500 files) on EVERY call, plus uncached `ensureReady()` & `ensurePackageTablesOnce()` probes
- **Citations:**
  - [Registry.ts:148-152](/home/ubuntu/tock/apps/server/src/packages/Registry.ts:148) (`ensureReady` queries `tock_meta` on every call — no in-memory `ready` boolean)
  - [Registry.ts:238-277](/home/ubuntu/tock/apps/server/src/packages/Registry.ts:238) (`getRevision` + `getFile`), [registry-sql.ts:169-182](/home/ubuntu/tock/apps/server/src/packages/registry-sql.ts:169) (`mapRevisionRow` decodes ALL `files_json`, `manifest_json`, `permissions_json`)
  - [Manager.ts:272](/home/ubuntu/tock/apps/server/src/packages/Manager.ts:272), [Manager.ts:463](/home/ubuntu/tock/apps/server/src/packages/Manager.ts:463), [Manager.ts:517](/home/ubuntu/tock/apps/server/src/packages/Manager.ts:517) (every tool/action/hook/promptContext calls `registry.getFile`)
  - [packages/schema.ts:100-109](/home/ubuntu/tock/apps/server/src/packages/schema.ts:100) (`ensurePackageTablesOnce` runs `SELECT 1 FROM tock_packages LIMIT 1` on every `SqlSandbox` & `PackageActors` call — no `WeakSet`/boolean guard)
- **Mechanism & CF Free-tier impact:**
  - `tock_package_revisions.files_json` stores **all files of a package** (up to 12 MB / 500 files per `PACKAGE_LIMITS` at [packages/index.ts:15-17](/home/ubuntu/tock/packages/protocol/src/packages/index.ts:15)) in one JSON column.
  - Because `getFile()` has **zero in-memory cache** and calls `getRevision()`, every hook invocation, tool call, prompt-context render, and HTTP asset request reads the entire `files_json` column from SQLite and runs `Schema.Record(Schema.String, Schema.String)` validation over all 500 files just to pluck 1 file!
  - Meanwhile `ensureReady()` executes `SELECT value FROM tock_meta WHERE key = 'packages_seed_v' LIMIT 1` on every uncached registry call, and `ensurePackageTablesOnce()` executes `SELECT 1 FROM tock_packages LIMIT 1` on every `execPackageSql`, `packageCacheGet/Set/Delete`, `packageBlobGet/Put/List/Delete`, and `PackageActors.*` call.
- **Fix spec:**
  - Add an in-memory `let ready = false` flag in `PackageRegistry` (reset on error) and a `WeakSet<SqlStorage>` fast-path in `ensurePackageTablesOnce` (cleared on `deleteAll` / backup import) so warm calls do **0 SQL probes**.
  - Store individual package files in a dedicated `tock_package_files(package_id, version, path, sha256, bytes, r2_key, inline_content)` table (with R2 offload for files >= 32 KB, matching `tock_artifact_blobs`), and add a bounded in-memory LRU cache (`max 32 entries / 4 MB`) for `server.js` keyed by `${packageId}@${version}:${path}` invalidated on `commitRevision`/`rollback`/`uninstall`.

#### [N5] HIGH — `TockActorDO` SQLite amplification: `sqlite_master` probe on every call, unconditional `UPDATE actor_meta` on read-only calls, unpruned `actor_log`, `COUNT(*)` scans, and JS-side `toArray().slice()`
- **Citations:**
  - [actor-sql.ts:38-54](/home/ubuntu/tock/apps/server/src/do/actor-sql.ts:38) (`ensureActorTablesOnce` runs `SELECT name FROM sqlite_master ...` even when `ensuredActorSql.has(sql)` is true, AND runs all 6 DDL statements on every cold wake)
  - [TockActorDO.ts:226-234](/home/ubuntu/tock/apps/server/src/do/TockActorDO.ts:226) (`callActor` unconditionally executes `UPDATE actor_meta SET updated_at = ? WHERE id = 1`)
  - [actor-sandbox.ts:316-345](/home/ubuntu/tock/apps/server/src/do/actor-sandbox.ts:316) (`__actor.logAppend` inserts into `actor_log` with zero pruning)
  - [TockActorDO.ts:266-268](/home/ubuntu/tock/apps/server/src/do/TockActorDO.ts:266), [TockActorDO.ts:405](/home/ubuntu/tock/apps/server/src/do/TockActorDO.ts:405), [actor-sandbox.ts:227-231](/home/ubuntu/tock/apps/server/src/do/actor-sandbox.ts:227) (`SELECT COUNT(*) FROM actor_kv / actor_log / actor_alarms`)
  - [actor-sandbox.ts:372-373](/home/ubuntu/tock/apps/server/src/do/actor-sandbox.ts:372) and [SqlSandbox.ts:450-453](/home/ubuntu/tock/apps/server/src/packages/SqlSandbox.ts:450) (`cursor.toArray().slice(0, MAX_*_SQL_ROWS)`)
- **Mechanism & CF Free-tier impact:**
  - **Every single `callActor` (even pure reads)** burns **1 SQLite write** (`UPDATE actor_meta SET updated_at = ?`), **1 `sqlite_master` scan** (reads every schema entry in `sqlite_master`), and on cold wake **6 DDL statements**.
  - `actor_log` grows forever -> `getStatus()`'s `SELECT COUNT(*) FROM actor_log` scans all historical log rows (linearly growing row-read cost).
  - `cursor.toArray().slice(0, 500)` in both `actor-sandbox.ts:373` and `SqlSandbox.ts:451-453` pulls **all matching rows** out of SQLite (charging all rows read against the 5M/day cap and allocating them in V8) before discarding everything past row 500.
- **Fix spec:**
  - Remove the `sqlite_master` query when `ensuredActorSql.has(sql)` is true (since `destroyActor` already calls `ensuredActorSql.delete(storage.sql)` at [TockActorDO.ts:330](/home/ubuntu/tock/apps/server/src/do/TockActorDO.ts:330)), and on cold wake probe `SELECT 1 FROM actor_meta LIMIT 1` before running the 6 DDLs.
  - Remove the unconditional `UPDATE actor_meta SET updated_at = ?` at [TockActorDO.ts:233](/home/ubuntu/tock/apps/server/src/do/TockActorDO.ts:233) (only update when `source !== meta.serverSource`).
  - Cap `actor_log` to the newest 500 rows (prune every 50 inserts via `DELETE FROM actor_log WHERE seq <= ?`).
  - Iterate `for (const row of cursor)` and `break` at `MAX_SQL_ROWS + 1` instead of calling `cursor.toArray().slice(0, MAX_SQL_ROWS)` so SQLite stops stepping early!

#### [N6] MEDIUM-HIGH — Per-channel full `tock_packages` JOIN repeat, eager cache-expiry `DELETE` on every `packageCacheSet`, non-sargable `substr()` in `packageBlobList`, 5 MB blobs in SQLite, and no-op `toggle`/`patchState` writes
- **Citations:**
  - [Registry.ts:191-226](/home/ubuntu/tock/apps/server/src/packages/Registry.ts:191), [registry-sql.ts:192-205](/home/ubuntu/tock/apps/server/src/packages/registry-sql.ts:192) (each channel scope re-runs 21+ package JOIN = 42+ row reads + 21+ Schema decodes)
  - [SqlSandbox.ts:583-586](/home/ubuntu/tock/apps/server/src/packages/SqlSandbox.ts:583), [packages/schema.ts:92](/home/ubuntu/tock/apps/server/src/packages/schema.ts:92) (`packageCacheSet` runs `DELETE ... WHERE package_id = ? AND expires_at <= ?` on EVERY write; index is on `(expires_at)`, not `(package_id, expires_at)`)
  - [SqlSandbox.ts:663](/home/ubuntu/tock/apps/server/src/packages/SqlSandbox.ts:663) (`WHERE package_id = ? AND substr(blob_key, 1, ?) = ?` prevents PK range seek)
  - [SqlSandbox.ts:10](/home/ubuntu/tock/apps/server/src/packages/SqlSandbox.ts:10), [SqlSandbox.ts:605-627](/home/ubuntu/tock/apps/server/src/packages/SqlSandbox.ts:605), [packages/schema.ts:70-78](/home/ubuntu/tock/apps/server/src/packages/schema.ts:70) (up to 5 MB blobs stored inline in DO SQLite `tock_package_blobs.content_text`, never R2)
  - [Registry.ts:341-361](/home/ubuntu/tock/apps/server/src/packages/Registry.ts:341) (`toggle` writes unconditionally even if `disabled === !enabled`) and [registry-lifecycle.ts:248-277](/home/ubuntu/tock/apps/server/src/packages/registry-lifecycle.ts:248) (`patchState` writes + increments version even if `value_json` is unchanged)
- **Fix spec:**
  - Cache `packages` + `bundleChildIds` once per `epoch` in `PackageRegistry` (only query `readPatchesForScope(scope)` on channel scope miss), AND skip decoding `in_box` manifest JSON from SQLite by using the static `IN_BOX_BY_ID` map in memory (**cuts cold-wake reads from 42+ to ~2 when no external packages exist**).
  - Run expired-cache cleanup in `packageCacheSet` probabilistically / every N writes (e.g. 1-in-32) and change `idx_tock_package_cache_expires` to `(package_id, expires_at)`.
  - Replace `substr(blob_key, 1, ?) = ?` with `blob_key >= ? AND blob_key < ?` (using lexicographic prefix upper bound) so SQLite uses the `(package_id, blob_key)` PK B-tree directly.
  - Offload `tock_package_blobs` payloads >= 32 KB to R2 (`env.FILES`), mirroring `Artifacts.ts:43,141-145`.
  - Short-circuit no-op `toggle` and `patchState` before writing SQLite.

---

### C. Cold-Wake RAM / CPU Bloat & Bundle Size

#### [N7] CRITICAL — Static top-level imports of `djs-wasm.js` in `packages/Runtime.ts` and `packages/Validator.ts` re-introduce eager QuickJS WASM loading on EVERY `TockDO` cold wake!
- **Citations:**
  - [packages/Runtime.ts:13](/home/ubuntu/tock/apps/server/src/packages/Runtime.ts:13): `import { createDjsSandbox } from "../runtime/djs-wasm.js";`
  - [packages/Validator.ts:25](/home/ubuntu/tock/apps/server/src/packages/Validator.ts:25): `import { createDjsSandbox } from "../runtime/djs-wasm.js";`
  - [packages/Validator.ts:19-24](/home/ubuntu/tock/apps/server/src/packages/Validator.ts:19): static `import { init, parse } from "es-module-lexer/minimal/js"`
  - Pulled into `TockDO` cold-start chunk via [DomainLayer.ts:35-36](/home/ubuntu/tock/apps/server/src/platform/DomainLayer.ts:35) -> [do/runtime.ts:5](/home/ubuntu/tock/apps/server/src/do/runtime.ts:5) -> [do/index.ts:95](/home/ubuntu/tock/apps/server/src/do/index.ts:95)
- **Mechanism & CF Free-tier impact:**
  - Both [runtime/Djs.ts:327](/home/ubuntu/tock/apps/server/src/runtime/Djs.ts:327) and [do/actor-sandbox.ts:245](/home/ubuntu/tock/apps/server/src/do/actor-sandbox.ts:245) deliberately used dynamic `await import("../runtime/djs-wasm.js")` so `djs.wasm` stayed in a lazy chunk under `wrangler.split.jsonc`.
  - PR #60's static imports in `Runtime.ts:13` and `Validator.ts:25` **collapse `djs.wasm` and `es-module-lexer` directly into the `TockDO` cold-wake bundle**, forcing WASM compilation + memory allocation on **every** `TockDO` cold wake (even simple health checks, WebSocket reconnects, or pure-chat turns with zero packages installed!).
- **Fix spec:**
  - Replace both static imports with dynamic `await import("../runtime/djs-wasm.js")` inside `acquireSandbox` ([Runtime.ts:168](/home/ubuntu/tock/apps/server/src/packages/Runtime.ts:168)) and `acquireDryRunSandbox` ([Validator.ts:89](/home/ubuntu/tock/apps/server/src/packages/Validator.ts:89)).
  - Dynamically import `es-module-lexer/minimal/js` inside `ensureLexerReady` ([Validator.ts:54-56](/home/ubuntu/tock/apps/server/src/packages/Validator.ts:54)) and `prepareActorModule` ([actor-sandbox.ts:157](/home/ubuntu/tock/apps/server/src/do/actor-sandbox.ts:157)).

#### [N8] HIGH — 6 new eager Package Effect services in `TockDO` constructor (now 45 domain / 53+ total services) + `alchemy.run.ts` skips split bundle
- **Citations:**
  - [DomainLayer.ts:31-36](/home/ubuntu/tock/apps/server/src/platform/DomainLayer.ts:31), [DomainLayer.ts:93-102](/home/ubuntu/tock/apps/server/src/platform/DomainLayer.ts:93) (`PackageRegistry`, `PackageValidator`, `PackageRuntime` + `CircuitBreaker.layerStoreMemory()`, `PackageActors`, `PackageInstaller` + 3 Effect `Cache`s, `PackageManager`)
  - [do/index.ts:256-301](/home/ubuntu/tock/apps/server/src/do/index.ts:256) (synchronous `this.domain.runSync` builds all 53+ services in `TockDO` constructor)
  - [alchemy.run.ts:57](/home/ubuntu/tock/alchemy.run.ts:57) (`main: "./apps/server/src/index.ts"` vs [wrangler.split.jsonc:7-10](/home/ubuntu/tock/apps/server/wrangler.split.jsonc:7) `.split-dist/index.js` + `no_bundle: true`)
  - [Extension.ts:131-325](/home/ubuntu/tock/apps/server/src/packages/Extension.ts:131) + [session-package-loop.ts:228-235](/home/ubuntu/tock/apps/server/src/do/session-package-loop.ts:228) (per-turn / per-tool `resolve()` & `getChannelIdForSession()` overhead even when 0 external packages are installed)
- **Mechanism & CF Free-tier impact:**
  - Every `TockDO` cold wake synchronously instantiates `PackageValidator`, `PackageInstaller` (3 Effect Caches + schemas), `PackageRuntime` (in-memory `CircuitBreaker` store + finalizer), `PackageActors`, `PackageRegistry` (`PartitionedSemaphore` + `SubscriptionRef`), and `PackageManager` — even though `PackageValidator` and `PackageInstaller` are **only used during rare install/update calls**.
  - On the very first RPC/alarm/tool call after wake, `requireInBoxEnabled` ([inbox-gate.ts:37-53](/home/ubuntu/tock/apps/server/src/do/handlers/inbox-gate.ts:37)) or `whenInBox` ([do/index.ts:180-184](/home/ubuntu/tock/apps/server/src/do/index.ts:180)) loads and decodes all **21 built-in In-Box package manifests** from SQLite.
  - Furthermore, in `Extension.ts`, every turn invokes `kiko_packages_context`, `beforeRequest`, `afterResponse`, `onYield`, plus `beforeTool`/`afterTool` per tool call — calling `getChannelIdForSession` + `registry.resolve(channelScope)` repeatedly even when zero external packages exist.
- **Fix spec:**
  - Lazy-construct `PackageInstaller` and `PackageValidator` via dynamic `import()` inside `installFromRef`/`installFromBytes`/`checkUpdates`/`update`.
  - Maintain a fast `hasExternalPackages: boolean` flag in `PackageRegistry` so `Extension.ts` hooks (`beforeTool` external path, `afterTool`, `beforeTurn`, `onMessage`, `afterTurn`, `beforeCompact`, `kiko_packages_context`) and `session-package-loop.ts` short-circuit in **O(1) without resolving channel scopes** when no external packages are installed.
  - Align `alchemy.run.ts` with the split build output (`.split-dist/index.js` + `no_bundle`) so dynamic imports (`split.ts`, `djs-wasm.js`, `photon.wasm`, `PackageInstaller`) actually split in production Alchemy deploys.

---

### D. Edge / Worker / Cache / R2 Bypass Opportunities

#### [N9] HIGH — `packages/edge.ts` wakes `TockDO` + runs `lifecycle.start()` + parses full `files_json` + recomputes SHA-256 on EVERY package UI asset request
- **Citations:**
  - [packages/edge.ts:18](/home/ubuntu/tock/apps/server/src/packages/edge.ts:18), [packages/edge.ts:316-371](/home/ubuntu/tock/apps/server/src/packages/edge.ts:316) (`handlePackageAssetRequest`)
  - [do/index.ts:676-678](/home/ubuntu/tock/apps/server/src/do/index.ts:676) (`getPackageFile` wrapped in `this.started(...)` -> eager `this.lifecycle.start()`)
- **Mechanism & CF Free-tier impact:**
  - `/api/packages/pkg/:id/:ver/*` sets `cache-control: private, max-age=31536000, immutable` (`edge.ts:18`), but **never checks `caches.default`**, **never reads from R2**, and calls `stub.getPackageFile()` (`edge.ts:342`) on every cache-cold browser load or conditional `If-None-Match` request.
  - Inside `TockDO`, `this.started(...)` boots `PiHarness` + `Scheduler` + `McpClient`, reads and Schema-parses the entire multi-MB `files_json` row from SQLite, sends the file back over RPC, and then `edge.ts:348` computes `sha256Hex(fileContent)` **before** checking `If-None-Match` (`edge.ts:360`) — even though the asset URL is already immutable by `(:id, :ver, :path)`!
  - Loading 2 UI packages with 10 assets each on a fresh device = **20 DO requests + 20 full `files_json` parses + 20 SHA-256 hashes + 1 full `TockDO` cold wake**.
- **Fix spec:**
  - Store package UI/CSS assets in R2 at `packages/${owner}/${packageId}/${version}/${relPath}` during `commitRevision` (and return direct R2 `env.FILES.get(...)` from the Worker after auth, **zero DO wake**!).
  - Cache immutable responses in `caches.default` keyed by `(owner, packageId, version, relPath)` (since the route is already behind `AccessVerifier.verify()`).
  - For the SQLite fallback (when R2 is absent), remove `this.started(...)` from `getPackageFile` (read-only SQLite query does not need `lifecycle.start()`!) and derive the ETag directly from `rev.sha256` without hashing every file per request.

#### [N10] MEDIUM — `session-package-loop.ts` bypasses 50 ms streaming coalescing, sending 2 WebSocket frames per LLM token delta
- **Citations:**
  - [session-package-loop.ts:292-310](/home/ubuntu/tock/apps/server/src/do/session-package-loop.ts:292) (`emitTextDelta` calls `hub.queueStreaming()` immediately followed by `hub.flushStreaming()` + `hub.announce("package.loop.delta", ...)`)
  - Contrast with [StreamHub.ts:41](/home/ubuntu/tock/apps/server/src/do/StreamHub.ts:41) (`STREAMING_WINDOW_MS = 50`)
- **Mechanism & CF Free-tier impact:**
  - For any external `agent.loop` package streaming a 1,000-token response, `emitTextDelta` sends **2,000 WebSocket frames** (including quadratic O(N²) re-serialization of `accumulatedText` in `hub.flushStreaming` on every token!) instead of ~40 coalesced frames — burning DO CPU and active wall-clock GB-s.
- **Fix spec:**
  - Remove the synchronous `yield* hub.flushStreaming(input.threadId)` inside `emitTextDelta` (let `StreamHub`'s 50 ms timer coalesce frames, flushing only on `emitDone`/tool call) and throttle/coalesce `package.loop.delta` announcements to the same 50 ms window.

---

## Part 2 — Re-Verification of the 10 Prior Leaks on HEAD `020c1c86`

| # | Prior Leak | Status on `020c1c86` | Current Exact `file:line` | Quantified CF Free-Tier Impact | Concrete Fix Spec |
|---|---|---|---|---|---|
| **1** | `McpIdle.ts` 60s sleep + `durable_object_io_tasks_prevent_eviction` | **STILL PRESENT (unchanged)** | [McpIdle.ts:11](/home/ubuntu/tock/apps/server/src/do/McpIdle.ts:11), [McpIdle.ts:68-72](/home/ubuntu/tock/apps/server/src/do/McpIdle.ts:68); [wrangler.jsonc:7](/home/ubuntu/tock/apps/server/wrangler.jsonc:7), [wrangler.split.jsonc:16](/home/ubuntu/tock/apps/server/wrangler.split.jsonc:16), [alchemy.run.ts:60](/home/ubuntu/tock/alchemy.run.ts:60) | Pins 128 MB `TockDO` awake **+60 s (+7.5 GB-s)** after every settled turn with open MCP connections; prevents DO eviction while sleeping. 100 turns/day = **750 GB-s/day** wasted. | Close idle MCP connections immediately on turn settle (or schedule a DO alarm at +60 s instead of `Effect.sleep(60_000)`), and remove `durable_object_io_tasks_prevent_eviction` once background runs use alarms/streams properly (or shorten grace to 5 s max). |
| **2** | `do/index.ts` `onStart` 1s timer + `recoverAfterWake` + `persistAppOrigin` + eager `lifecycle.start()` | **STILL PRESENT (lines shifted)** | [do/index.ts:104](/home/ubuntu/tock/apps/server/src/do/index.ts:104), [do/index.ts:367-401](/home/ubuntu/tock/apps/server/src/do/index.ts:367), [do/index.ts:411-413](/home/ubuntu/tock/apps/server/src/do/index.ts:411), [do/index.ts:435-438](/home/ubuntu/tock/apps/server/src/do/index.ts:435); [session-meta.ts:14-15](/home/ubuntu/tock/apps/server/src/do/session-meta.ts:14) | Every cold wake: (a) `setTimeout(..., 1000)` + `ctx.waitUntil` holds DO open; (b) `recoverAfterWake()` reads up to 200 routine runs + busy sessions + restores watches + `syncBuiltins` + `recoverStrandedRuns`; (c) `this.appOrigin` resets to `""` on wake, causing **1 redundant SQLite write** on every first HTTP request; (d) `this.started()` boots `PiHarness`/`Scheduler`/`McpClient` even for read-only RPCs (`getFileMetaOrInline`, `getPackageFile`, `getHealth`). | Compare `nextOrigin` against `persistedAppOrigin(sql)` before calling `persistAppOrigin` (0 writes when unchanged). Split `this.started()` into `readOnly()` (no `lifecycle.start()`) vs `withLifecycle()`. Gate `recoverAfterWake()` behind a persisted dirty flag (`had_active_runs`) so clean wakes do 0 recovery queries and no 1 s timer. |
| **3** | `artifact-schema.ts` RAM `WeakSet` running 36 DDL statements on every cold wake | **STILL PRESENT (unchanged)** | [artifact-schema.ts:1-265](/home/ubuntu/tock/apps/server/src/storage/artifact-schema.ts:1) (`ensuredStorage` WeakSet at [L224](/home/ubuntu/tock/apps/server/src/storage/artifact-schema.ts:224), 17 tables + 3 `PRAGMA table_info` + 16 indexes = **36 SQL statements** at [L235-265](/home/ubuntu/tock/apps/server/src/storage/artifact-schema.ts:235)) | **36 SQL statements + `sqlite_master` reads** on first artifact call of every cold wake, despite [Schema.ts:560-577](/home/ubuntu/tock/apps/server/src/storage/Schema.ts:560) already proving the persisted `tock_meta` version-gate pattern. | Persist `artifact_schema_v` in `tock_meta` (or fold into `Schema.ts` `SCHEMA_VERSION` bump) + keep RAM `WeakSet` so cold wakes pay **1 row read** (or 0 if unified with `Schema.ts`) instead of 36 DDLs. |
| **4** | `ArtifactLiveStore.ts` + `artifact-living.ts` no-op updates still writing SQLite | **STILL PRESENT (unchanged)** | [ArtifactLiveStore.ts:147-160](/home/ubuntu/tock/apps/server/src/storage/ArtifactLiveStore.ts:147) (`upsertDatasetSnapshot` unchanged branch still `UPDATE`s `tock_artifact_datasets`); [artifact-living.ts:192-203](/home/ubuntu/tock/apps/server/src/automation/artifact-living.ts:192), [artifact-living.ts:246](/home/ubuntu/tock/apps/server/src/automation/artifact-living.ts:246) -> [ArtifactLiveStore.ts:387-400](/home/ubuntu/tock/apps/server/src/storage/ArtifactLiveStore.ts:387) (`recordBindingResult` always `UPDATE`s `tock_artifact_bindings`) | **2 SQLite writes per binding per unchanged routine/webhook tick**. E.g. 5 bindings on a 5-min routine = **2,880 wasted writes/day** (~2.9% of Free write cap from idle dashboards alone). | On unchanged snapshot (`String(existingRow.snapshot_json) === encoded` and `last_error === null` and `cursor` unchanged), skip the SQLite `UPDATE` (keep `lastCheckedAt` in memory or update at most once/hour). In `recordBindingResult({ ok: true })`, skip `UPDATE` when `binding.failureCount === 0 && binding.lastError === null` (or throttle `last_run_at` writes to >= 15 min). |
| **5** | `ArtifactRecords.ts` unbounded query + `COALESCE(sort_key, '')` | **STILL PRESENT (unchanged)** | [ArtifactRecords.ts:439-477](/home/ubuntu/tock/apps/server/src/storage/ArtifactRecords.ts:439) (`publicListArtifactRecords`: `ORDER BY COALESCE(sort_key, '') ASC, updated_at DESC`, no `LIMIT`/`OFFSET`, JS `.slice()` at [L474](/home/ubuntu/tock/apps/server/src/storage/ArtifactRecords.ts:474)) | Disables `idx_artifact_records_collection` ([artifact-schema.ts:215](/home/ubuntu/tock/apps/server/src/storage/artifact-schema.ts:215)), forcing a **full collection scan + temp B-tree sort + full materialization** on every public page request. A 10,000-row collection burns **10,000 rows read per request** (500 views = entire 5M/day read cap). | Normalize `sort_key` to `''` on write (`NOT NULL DEFAULT ''`), order by `sort_key ASC, updated_at DESC`, push `LIMIT ? OFFSET ?` into SQL (use `COUNT(*)` or `LIMIT limit + 1` for `hasMore`), and push simple equality filters into SQL. |
| **6** | `artifact-publications.ts` + `http/artifacts-public.ts` + `artifact-state-library.ts` public GET `access_count` write + `no-store` + `markOpened` | **STILL PRESENT (unchanged)** | [artifact-publications.ts:307-314](/home/ubuntu/tock/apps/server/src/storage/artifact-publications.ts:307) (`UPDATE ... SET access_count = access_count + 1`); [artifacts-public.ts:8-12](/home/ubuntu/tock/apps/server/src/http/artifacts-public.ts:8) (`"cache-control": "no-store"`); [artifact-state-library.ts:141-163](/home/ubuntu/tock/apps/server/src/storage/artifact-state-library.ts:141) + [http/artifacts.ts:527-536](/home/ubuntu/tock/apps/server/src/http/artifacts.ts:527) (`markOpened` unthrottled read + upsert) | **Every public artifact GET wakes `TockDO` and performs 1 SQLite write** — a viral link (10k views) burns 10,000 DO requests + 10,000 SQLite writes + GB-s because `no-store` disables all CDN/browser caching. Every UI artifact open fires an unthrottled SQLite write. | Buffer `access_count` increments in RAM and flush periodically/at most once per 60 s (or drop per-hit writes on Free tier). For `refreshMode === "frozen"` public GETs, serve `public, max-age=300, stale-while-revalidate=3600` + `caches.default` (keyed by publication ID + `revocation_epoch`). Debounce `markOpened` in SQLite (skip write if `last_opened_at` is within 5 min and `last_view` unchanged). |
| **7** | `Subagents.ts` 400ms SQLite progress writes + `RunSettlement.ts` unconditional `persistSettledTurnMarker` | **STILL PRESENT (unchanged)** | [Subagents.ts:17](/home/ubuntu/tock/apps/server/src/runtime/Subagents.ts:17) (`PROGRESS_THROTTLE_MS = 400`), [Subagents.ts:483-520](/home/ubuntu/tock/apps/server/src/runtime/Subagents.ts:483) (`SELECT` on every delta + `UPDATE` every 400 ms); [RunSettlement.ts:82-83](/home/ubuntu/tock/apps/server/src/do/RunSettlement.ts:82) (`persistSettledTurnMarker` called unconditionally even when `alreadySettled === true`) | Up to **2.5 SQLite writes/sec (150 writes/min) + 1 SELECT per streamed token** per active subagent, plus 1 unnecessary SQLite write per session on every post-wake reconcile. | Keep subagent `progress` strictly in memory (push over WS via `DomainEvents`, only persist final status/summary to SQLite on state transitions; or throttle SQLite persistence to >= 5 s using an in-memory map so deltas do 0 `SELECT`s). Guard [RunSettlement.ts:83](/home/ubuntu/tock/apps/server/src/do/RunSettlement.ts:83) with `if (!alreadySettled) persistSettledTurnMarker(sql, sessionId, marker);`. |
| **8** | `do/index.ts` eager `photon.wasm` + 37+ eager Effect services + `conversation-storage.ts` `#scanUnloadedConvStates` | **WORSE IN PR #60** (now **45 domain / 53+ total services** + **eager `djs.wasm`**!) | [do/index.ts:6](/home/ubuntu/tock/apps/server/src/do/index.ts:6), [do/index.ts:99](/home/ubuntu/tock/apps/server/src/do/index.ts:99) (`photonImages` top-level); [do/index.ts:256-301](/home/ubuntu/tock/apps/server/src/do/index.ts:256) + [DomainLayer.ts:50-114](/home/ubuntu/tock/apps/server/src/platform/DomainLayer.ts:50) + [do/runtime.ts:28-47](/home/ubuntu/tock/apps/server/src/do/runtime.ts:28); [conversation-storage.ts:663-685](/home/ubuntu/tock/apps/server/src/storage/conversation-storage.ts:663) (`#scanUnloadedConvStates`) | Cold wake compiles **two WASM modules** (`photon.wasm` + `djs.wasm` via N7) and constructs **53+ Effect services** synchronously. `#scanUnloadedConvStates` reads and decodes **every row** of `pi_conv_state` when an unknown ID misses cache. | Lazy-init `photonImages` on first image resize inside the fit-images adapter (dynamic `import`). Split rarely-used services (`Backup`, `PackageInstaller`, `PackageValidator`, `Extract`, `Email`, `McpOAuth`) out of eager `TockDO` constructor. Add a lightweight `pi_record_owners(id INTEGER PRIMARY KEY, conversation_id INTEGER, kind TEXT)` lookup table (or index) to eliminate `#scanUnloadedConvStates` full-table blob scans. |
| **9** | `Steps.ts` unpruned `tock_turn_steps` + `ChatLog.ts` `LIKE` scan + `Memory.ts` 500-row float32 vector scan | **STILL PRESENT (unchanged)** | [Steps.ts:120-125](/home/ubuntu/tock/apps/server/src/runtime/Steps.ts:120), [Steps.ts:138-144](/home/ubuntu/tock/apps/server/src/runtime/Steps.ts:138); [ChatLog.ts:156-166](/home/ubuntu/tock/apps/server/src/runtime/ChatLog.ts:156) (`LIKE '%"entries":%'`); [Memory.ts:287-296](/home/ubuntu/tock/apps/server/src/memory/Memory.ts:287) (`LIMIT 500` float32 embeddings) | `Steps.list()` scans & JSON-parses **every historical turn ever** for a session on every subscribe (unbounded growth). `ChatLog.lastEntry()` scans up to 512 JSON blobs via leading-wildcard `LIKE` on every wake. `Memory.searchHybrid()` reads **500 rows + ~3 MB of float32 BLOBs** per search. | Prune `tock_turn_steps` to last 100 turns/session (and add `created_at` + `LIMIT` in `Steps.list`). Maintain `sent_entry` directly in `tock_chat_streams` on `append()` (eliminating `lastEntry()` `LIKE` scan completely). Pre-filter vector candidates via FTS/recency (`LIMIT 100`) or use quantized int8 / in-memory LRU cache of recent vectors in `Memory.ts`. |
| **10** | `http/files.ts` / `Artifacts.ts` proxying files + `wrangler.jsonc` `/assets/*` in `run_worker_first` | **PARTIALLY FIXED (`http/files.ts` R2 stream exists) / STILL PRESENT elsewhere** | [http/files.ts:69-115](/home/ubuntu/tock/apps/server/src/http/files.ts:69) (streams R2 at Worker, but still wakes `TockDO` via `getFileMetaOrInline` at [L69](/home/ubuntu/tock/apps/server/src/http/files.ts:69) + [do/index.ts:590-600](/home/ubuntu/tock/apps/server/src/do/index.ts:590)); [http/files.ts:133-166](/home/ubuntu/tock/apps/server/src/http/files.ts:133) (workspace raw); [Artifacts.ts:161-184](/home/ubuntu/tock/apps/server/src/storage/Artifacts.ts:161) (`hydrateFilesFromDigests` reads R2 **inside `TockDO`**); [wrangler.jsonc:24](/home/ubuntu/tock/apps/server/wrangler.jsonc:24) + [alchemy.run.ts:83](/home/ubuntu/tock/alchemy.run.ts:83) (`"/assets/*"` in `run_worker_first`) | Every `/assets/*` hashed JS/CSS/font load burns a Worker invocation (20–40 reqs/page load -> up to 40% of Free Worker quota on busy days). Every `/api/files/:id` download wakes `TockDO` + runs `lifecycle.start()` even for immutable R2 files. `Artifacts.getRevision` proxies R2 blobs through `TockDO` memory + RPC. | Remove `"/assets/*"` from `run_worker_first` / `runWorkerFirst` and set `Cache-Control: public, max-age=31536000, immutable` in `apps/web/public/_headers` (CF Static Assets serves `/assets/*` **free without invoking the Worker**). Cache `fileId -> { meta, r2Key }` in `caches.default` (or deterministic R2 key `files/${owner}/${id}` + R2 customMetadata) so `/api/files/:id` skips `TockDO` completely! Return R2 digest locators from `Artifacts.getRevision` and hydrate at the Worker edge. |

---

## Part 3 — Prioritized Remediation Order (Highest CF Free-Tier Impact First)

1. **Eliminate WASM & service cold-wake bloat (`N7`, `#8`):** Dynamic-import `djs-wasm.js` in `packages/Runtime.ts:13` & `packages/Validator.ts:25`, `es-module-lexer` in `Validator.ts:19` & `actor-sandbox.ts:2`, and `photonImages` in `do/index.ts:99`; align `alchemy.run.ts` with split output.
2. **Stop GB-s hibernation pinning (`#1`, `N1`, `#2`):** Replace `McpIdle` 60 s `Effect.sleep` with immediate close or DO alarm; cap `TockActorDO` count + enforce `minAlarmDelaySeconds >= 60` on both actors and packages; split `readOnly()` RPCs from `lifecycle.start()`; fix `persistAppOrigin` no-op write & gate `recoverAfterWake()`.
3. **Slash SQLite write burn (`#4`, `#6`, `#7`, `N5`, `N6`):** Eliminate no-op writes in `ArtifactLiveStore`/`artifact-living`, `TockActorDO.callActor` (`UPDATE actor_meta`), `RunSettlement.ts:83`, `Subagents.ts:483` (in-memory progress), `artifact-publications.ts:307` (`access_count`), and `artifact-state-library.ts:141` (`markOpened`).
4. **Slash SQLite read & parse amplification (`N3`, `N4`, `#3`, `#5`, `N5`, `#9`):** Short-circuit `resetFailures` when `failureCount === 0`; cache `ensureReady` / `ensurePackageTablesOnce` / `ensureActorTablesOnce` / `getFile` (and move package files to per-file table + R2); persist `artifact_schema_v`; fix `ArtifactRecords` SQL pagination + `sort_key`; break early on `SqlSandbox`/`actor-sandbox` cursors; prune `tock_turn_steps` & `actor_log`; eliminate `ChatLog.lastEntry` `LIKE` scan.
5. **Move static & immutable bytes off `TockDO` & Worker (`#10`, `N9`, `N2`, `N10`):** Remove `"/assets/*"` from `run_worker_first`; serve `/api/packages/pkg/:id/:ver/*` and `/api/files/:id` from R2 + `caches.default` without waking `TockDO`; cap `PackageRuntime` `sandboxPool` to `<= 2`; remove synchronous `flushStreaming` per token in `session-package-loop.ts:304`.