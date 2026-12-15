# Round 2 Deep Forensic Audit ("Nirvana Pass")

**Audited branch:** `feat/cf-free-nirvana` (post Wave 1–3, 40 workstreams merged) vs `main` (`020c1c86`)
**Sources:** Independent main-agent forensic pass + 4 parallel Round 2 audit subagents (`A1` Devin Neon High, `A2` Frontend/Client, `A3` Edge/Control-Plane CPU, `A4` CI Ship-Readiness Gate).
**Constraint:** 100% pure Cloudflare Free + Browser only ($0/mo, zero BYO companion node, zero paid plan upgrades).

---

## Executive Summary

Wave 1–3 already achieved 63%–99% reductions across bundle size, artifact pagination, package reads/writes, embeddings, living polls, and public artifact serving. Round 2 hunted deeper across **untouched subsystems, upstream `agents@0.34.0` internals, SQLite schema write amplification, live `kiko-app` 23.91 ms p99 CPU spikes, frontend request storms, and CI ship-readiness gates**.

Round 2 uncovered **27 net-new concrete bottlenecks** and **23 CI gate blockers** — all mapped directly to Wave 4 workstreams (`W46`–`W64`), with **9 already merged** and the rest actively executing.

---

## Pillar 1 — Warm Turn Write Budget: `14 (+2 idle = 16)` → `<= 4` SQLite Writes/Turn (A1 + Main)

| Bucket | Before (`writes.test.ts`) | Root Cause | Target After Wave 4 | Workstream |
|---|---:|---|---:|---|
| `agents@0.34.0` Scheduler (`cf_agents_jobs`) | **5** (+2 idle = **7**) | `PiHarness._admit` calls `_wake()` twice in 2 ms and forces every in-process warm turn through a 2-alarm `cf_agents_jobs` SQLite cycle (`push → markRunning → reschedule → push → markRunning → delete`) even though `pi_conv_state` already durably records `active = 1`. | **0–1** (+0 idle) | `W57` (Devin Neon High) |
| Pi Storage (`pi_entries` + `pi_conv_state` + FTS5) | **6** | Partial index `idx_pi_conv_state_active` flips on every warm turn for a `<100`-row table; `pi_conv_state` flushes twice per turn; `tock_transcript_fts` runs synchronously on every turn finish (3–10+ real CF SQLite shadow rows on merge). | **2–3** | Post-`W22` follow-up |
| App State (`tock_*`) | **3** | `RunSettlement.settle` updates `tock_threads` then writes `settled_turn:<sid>` to `tock_meta` 13 lines later; `ChatLog` writes duplicate entries already durable in `pi_entries`. | **1** | Post-`W57` follow-up |
| **Total Warm Turn** | **14 (+2 idle = 16)** | **~6,250 turns/day on 100k Free writes/day cap** | **3–4 (~25k–33k turns/day, 4× headroom)** | — |

---

## Pillar 2 — SQLite Schema Write Amplification & Cold-Wake DDL (A1 + Main)

| Finding | Location | Cost Eliminated | Status |
|---|---|---|---|
| Cold-wake `CREATE TABLE IF NOT EXISTS tock_meta` DDL before version read | `apps/server/src/storage/Schema.ts:567` | 0 DDL statements on cold wake (1 PK row probe) | **Merged (`W49`)** |
| 5 exact duplicate indexes (`idx_artifact_revisions_artifact`, `idx_artifact_datasets_artifact`, `idx_artifact_events_artifact_seq`, `idx_artifact_mcp_grants_artifact`, `idx_tock_package_patches_scope`) | `artifact-schema.ts`, `packages/schema.ts` | -1 billed write on every insert/update/delete | **Merged (`W49`)** |
| `actor_log` `AUTOINCREMENT` + duplicate `idx_actor_log_seq` | `apps/server/src/do/actor-sql.ts:22,35` | 3 billed rows → 1 row per log (-67%) | Dispatched (`W62`) |
| 8 unused/tiny-table indexes (`idx_script_journal_run`, `idx_html_visuals_share_token`, `idx_memory_failures_created`, `idx_reported_at`, `idx_memory_items_topic`, `idx_notif_queue_created`, `idx_webhooks_created`, `idx_plugins_updated`) + cache expires indexes | `Schema.ts`, `artifact-schema.ts`, `packages/schema.ts`, `script-journal.ts` | -1 billed write on every mutation across 10 tables | Dispatched (`W60`, `W62`) |
| 6 full indexes converted to partial indexes (`tock_memory_items` ×2, `tock_routine_runs` ×2, `tock_threads`, `tock_artifact_records`, plus `idx_email_threads_message_id`) | `Schema.ts`, `artifact-schema.ts` | Eliminates 80%–99% of index row churn on NULL / completed rows | Dispatched (`W62`) |
| 14 composite/TEXT-PK tables converted to `WITHOUT ROWID` (`tock_meta`, `tock_script_journal`, `actor_kv`, 5 artifact tables, 7 package tables) | `Schema.ts`, `artifact-schema.ts`, `packages/schema.ts`, `actor-sql.ts` | Cuts base write cost 2 → 1 row (-50%) by removing hidden `sqlite_autoindex` | Dispatched (`W62`) |
| Cold-start `ensureScriptSchema` running 5 DDL + throwing `ALTER TABLE` | `apps/server/src/runtime/script-journal.ts:49` | 0 DDL on cold wake (`WeakSet` + `LIMIT 0` probe) | **Merged (`W60`)** |

---

## Pillar 3 — Untouched Server Subsystems: N+1 Hydration, RAM OOM Bombs & Hidden Reads/Writes (A1 + Main)

| Finding | Location | Real-World Impact | Status |
|---|---|---|---|
| Per-streaming-delta `tock_subagents` SQLite `SELECT` on every normal chat turn + uncached `runningCount()` | `RunSettlement.ts:118`, `Subagents.ts:417` | 30–200 wasted SQLite reads per chat turn + 2 reads per `getHealth()` → **0 reads** | **Merged (`W51`)** |
| 15 read-only `TockDO` RPCs + read-only `artifactCommand` ops calling `this.started(...)` | `apps/server/src/do/index.ts:653-712` | Skips full `lifecycle.start()` + `recoverAfterWake()` on cold read wakes | **Merged (`W52`)** |
| Static `es-module-lexer` import in `VirtualActors.ts` | `apps/server/src/packages/VirtualActors.ts:2` | Prevented pulling lexer back into `TockDO` cold-wake bundle after `W27` | **Merged (`W50`)** |
| Uncached `Plugins.list()` + `Catalog.listSources()` | `Plugins.ts`, `Catalog.ts` | 0 warm SQLite reads + no-op toggle skip | **Merged (`W50`)** |
| `artifact-tool-registry.ts` N+1 hydration of up to 200 active artifacts + `listEventsAfter(0)` scan on every action call | `runtime/artifact-tool-registry.ts:115,319` | -95% to -99% SQLite reads + R2 subrequests on `artifact.callTool` | Dispatched (`W58`) |
| `Visuals.ts` eager full-table load of all 100 full HTML visuals into DO RAM on first `get()` | `storage/Visuals.ts:294-317` | Saves **10–25 MiB DO RAM** (prevents OOM resets) via 8-entry bounded LRU | Dispatched (`W58`) |
| `chat-session.ts` decoding entire thread (`messages()`) on every `chat.send` + full decode in `chat.toolOutput` + unbounded `sendLocks` | `do/handlers/chat-session.ts:47`, `chat.ts:41,162` | 300-entry thread decode → **1 O(1) lookup** per `chat.send` & `toolOutput` | **Merged (`W59`)** |
| `Models.ts` uncached `credentials.list()` doing 2 full `tock_secrets` scans + N× AES-GCM decrypts per turn | `runtime/Models.ts:81` | **0 SQLite scans / 0 decrypts** on warm turns | **Merged (`W59`)** |
| `Push.listDevices` writing `last_seen_at` on a read RPC + uncached VAPID key/JWT + unbounded `tock_notification_queue` | `automation/Push.ts:116,152,193` | 0 writes on repeat UI opens, 10h JWT cache, 100-row queue cap | **Merged (`W60`)** |
| `Email.ts` hibernation-broken `inserts % 64` pruning + double `findByMessageId` scan | `channels/Email.ts:95,188,195` | Deterministic 250-row cap surviving DO hibernation + single lookup | **Merged (`W60`)** |
| `ArtifactSql.ts` unconditional `DELETE FROM tock_artifact_cache` on every write | `storage/ArtifactSql.ts:346` | Throttled to 1/32 writes via `WeakMap` | **Merged (`W60`)** |
| `HostActions.ts` unbounded `res.text` RAM OOM + `Djs.ts` 100× `vault.redact` lock thrash + `McpOAuth.verifyToken` uncached + `Backup` `sqlite_master` scan | `HostActions.ts`, `Djs.ts`, `McpOAuth.ts`, `backup-{export,import}.ts` | 2 MiB stream cap, batched redaction, 60s OAuth LRU, 0 `sqlite_master` scans | Dispatched (`W61`) |

---

## Pillar 4 — Control Plane (`kiko-app` Live 23.91 ms p99 CPU) & Edge HTTP (A3 + Main)

Live Cloudflare telemetry (`tock-audits/live-cf-baseline-7d.json`) showed `kiko-app` running at **`cpu_p99 = 23.91 ms`** (**239% of the 10 ms Free CPU cap**). Round 2 pinned down the exact causes:

| Finding | Location | Root Cause & Savings | Status |
|---|---|---|---|
| **2–3× full 5–15 MiB server bundle byte-copy on every deploy** | `packages/protocol/src/server-bundle.ts:69`, `apps/control-plane/src/Cloudflare.ts:122-170` | `bytes.slice()` + `copyBytes()` + `Blob` copies 10–45 MiB in JS (**5–20 ms CPU** right in the p99 tail). Replaced with zero-copy `subarray` views. | Dispatched (`W63`) |
| **Uncached 2048-bit RSA `RS256` verification on every control-plane request** | `apps/control-plane/src/ClerkVerifier.ts:77-103` | 256-entry LRU keyed by `(jwksUrl, issuer, sha256(token))` capped at `min(exp, now + 60s)`. | **Merged (`W47`)** |
| **Uncached `SHA-256` + `crypto.subtle.importKey("AES-GCM")` per request** | `GatewaySession.ts:27`, `Backends.ts:67` | Cached `CryptoKey` per `masterKey` + hoisted encoders/regex. | **Merged (`W47`)** |
| **Uncached D1 publication lookup + `.text()` body buffering** | `apps/control-plane/src/Publications.ts:122,162,225` | 256-entry 60s per-DB handle cache + zero-copy `response.body` streaming. | **Merged (`W47`)** |
| **Server `AccessVerifier` per-request `accessKeyDigest` + uncached Access RS256 JWT** | `apps/server/src/security/AccessVerifier.ts:88,103` | Cached static access-key digest + 256-entry 60s RS256 LRU. | **Merged (`W48`)** |
| **Webhook HMAC re-import, CORS env re-parse, `links.ts` 256 KiB miss CPU, unbounded `/mcp` body** | `webhook-auth.ts`, `cors.ts`, `http/links.ts`, `http/mcp.ts` | Cached HMAC keys & CORS set, 64 KiB HTML cap + 3 icons, 1 MiB `/mcp` body cap. | Dispatched (`W63`) |

---

## Pillar 5 — Frontend Request & DO-Wake Amplification (A2 + Main)

| Finding | Location | Savings | Status |
|---|---|---|---|
| `BackendSync` polling `/api/control/health` every 60s + every tab switch | `apps/web/src/backend/BackendSync.ts:18,83-86` | Raised to 15 min + 5 min visibility cooldown (**-93% control-plane health traffic**, ~450–1,400 req/day saved). | **Merged (`W46`)** |
| `ConnectionSupervisor.probeLiveness` waking hibernated `TockDO` via `owner.get` RPC after 15s hidden | `apps/web/src/backend/ConnectionSupervisor.ts:414,488` | Now sends zero-wake `{"_tag":"Ping"}` answered by `setWebSocketAutoResponse` (**0 DO wakes**) + 60s threshold. | **Merged (`W46`)** |
| Unthrottled artifact `state.patch` firing 1 HTTP + 1 DO wake + 2 SQLite writes per change | `apps/web/src/artifacts/ArtifactFrame.tsx` | 350 ms trailing coalesce/debounce + cached `state.get` (**-85% wakes & writes** during editing). | Dispatched (`W64`) |
| Redundant `listEventsAfter(0)` on artifact open + duplicate `workspace.list` query key + Ping wire-format guard test | `ArtifactPage.tsx`, `apps/web/src/backend/ping-wire-format.test.ts` | Eliminates extra DO wake per artifact open, eliminates duplicate `workspace.list` RPCs, and permanently guards `{"_tag":"Ping"}` exact byte format. | Dispatched (`W64`) |

---

## Pillar 6 — CI Ship-Readiness Gate (`bun run lint` & `knip:check:files`) (A4 + Main)

- `oxlint --deny-warnings`: **0 warnings / 0 errors** across the entire repo.
- `bun run knip:check:files`: **Fixed & Green** (`b318e9fc` added `scripts/cf-free-verify.test.ts` to root `test` script).
- **3 architecture rules in `packages/lint/check.ts`:** **ALL 3 FIXED & MERGED** (`W51` fixed `Subagents.ts` `DoInstance` import + `ChatLog.ts` `PRUNE_EVERY`; `W53` fixed `do/edge-lease.ts` `worker-env.ts` import).
- **19 files over the 700-line ceiling:** **8 already split & merged** (`W50`, `W51`, `W52`, `W53`, `W55`); remaining **11 actively splitting** in `W54` & `W56`.
