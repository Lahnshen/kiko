# Cloudflare Free-Tier Limits & Capacity Model (Verified Against Live Docs)

All limits below were verified directly against Cloudflare's live documentation (`developers.cloudflare.com/*/llms.txt` and linked markdown pages) and cross-checked against Tock's backend at `HEAD 020c1c86`.

---

## 1. Verified Cloudflare Free Plan Quotas

### Workers Free
- **Requests:** `100,000` / day
- **CPU time:** `10 ms` / invocation
- **Memory:** `128 MB` / isolate
- **Subrequests:** `50` external / `1,000` internal per invocation (updated Feb 2026)
- **Simultaneous outgoing connections:** `6` waiting for response headers (streaming bodies stop occupying a slot once headers arrive)
- **Bundle size / startup:** `64 MiB` uncompressed, `1 s` startup ceiling
- **Duration billing:** **$0 / 0 GB-s** (unlimited streaming wall-clock time!)
- **Static Assets:** **Unlimited & free** (0 Worker requests) when NOT matched by `run_worker_first`

### Durable Objects Free (SQLite-Backed — Supported on Free!)
- **Requests:** `100,000` / day
  - WebSocket incoming messages billed at **20:1** (`20` WS messages = `1` billed request)
  - WebSocket outgoing messages & `setWebSocketAutoResponse` pings = **0 requests, 0 wake**
- **Duration:** **`13,000 GB-s` / day**
  - Fixed memory charge: `128 MB` (`0.125 GB`) per active DO instance
  - `13,000 / 0.125 = 104,000` active DO-seconds/day = **`28.88` DO-hours/day**
  - **Shared across all concurrent work inside 1 DO** (10 sessions inside 1 DO = 1× duration; 10 separate DOs = 10× duration)
- **CPU:** `30 s` active CPU per request/alarm
- **Alarm wall time:** up to `15 min` per alarm
- **SQLite Rows Read:** `5,000,000` / day
- **SQLite Rows Written:** **`100,000` / day** (tightest ceiling for chatty apps)
  - A single row up to ~8 MB counts as **1 row write** (note: DO SQLite `SQLITE_MAX_LENGTH` is `2 MiB` per column, so multi-column BLOB striping reaches ~7.6 MiB in 1 row)
  - Every secondary index update, FTS5 token index update, `DELETE`, and alarm write counts as written rows
- **Storage:** `1 GB` per SQLite DO (`5 GB` total across account)
- **Important compat flag:** `durable_object_io_tasks_prevent_eviction` (Oct 2026 change) keeps any DO with pending `setTimeout`, `setInterval`, or `waitUntil` I/O tasks **awake and billing GB-s** for up to 15 min per pending task.

### Cloudflare Workflows Free (Included on Free!)
- **Concurrent active instances:** **`100`** (`waiting` / `step.sleep` / `step.waitForEvent` instances do NOT count toward the 100 active cap; up to `100,000` queued)
- **Wall-clock time per step:** **Unlimited** (0 DO GB-s!)
- **CPU per step:** `10 ms` (Free)
- **External subrequests:** `50` per Workflow instance
- **Steps per instance:** `1,024`
- **State per instance:** `100 MB` (`1 GB-mo` account)
- **Daily step allowance:** **`3,000` steps / day** on Free (billing effective Aug 10, 2026)
  - *Key multiplier:* packing `K = 6–10` consecutive LLM + stateless HTTP/MCP turns into 1 `step.do` turns `3,000` steps/day into **`18,000–30,000+` turns/day**.

### D1 Free (Independent Quota from DO SQLite!)
- **Databases:** `10` × `500 MB` = **`5 GB` total**
- **Rows written:** **`+100,000` / day**
- **Rows read:** **`+5,000,000` / day**

### R2 Free
- **Storage:** **`10 GB`-mo**
- **Class A (writes/lists):** `1,000,000` / month (~`33,000` / day)
- **Class B (reads):** `10,000,000` / month (~`333,000` / day)
- **Egress:** **`$0` / unlimited**

### Workers KV Free
- **Storage:** `1 GB`
- **Reads:** `100,000` / day
- **Writes:** **`1,000` / day** (strictly for low-churn metadata: publication pointers, file locators, watch manifests — NEVER counters/progress/ETags)

### Cloudflare Artifacts (Git Product — Distinct from Tock Artifacts)
- Free tier: `1,000` ops/day, `1,000` repos, `32 MB`/repo, `100 MB`/account.
- **Note:** Tock does **not** bind Cloudflare's Git Artifacts product. Tock Artifacts are stored in DO SQLite + R2 and execute in `djs.wasm` (QuickJS) + sandboxed browser Preact/`@ui-sdk/web` iframes.

---

## 2. Why Today's Tock Hits a Wall at ~2–3 Heavy Concurrent Sessions (The Catch-22)

Today, all agent LLM streams, MCP tool calls, subagents, artifact actions, and package hooks execute **inside a single `TockDO` (128 MB)**:

1. **Packed-1-DO Wall (Today):**
   - **128 MB RAM ceiling:** `TockDO` boots `photon.wasm` (`1.8 MB`) + `djs.wasm` (now eagerly imported via PR #60 `N7`) + 53+ Effect services + up to 16 pooled QuickJS sandboxes (`16–32 MB` each in `PackageRuntime`) + `PiHarness` transcripts + `Memory` 500-row float32 scans (`~3 MB`/query). 2–3 heavy concurrent sessions + artifacts/packages risk isolate OOM & eviction loops.
   - **6 simultaneous connection-header slots:** All sessions inside 1 DO share the same 6-slot outbound header-wait pool.
   - **100k SQLite writes/day ceiling:** Chatty per-token/400 ms subagent writes, no-op living-artifact updates, public GET `access_count` writes, unconditional `persistAppOrigin` & `actor_meta` writes, and multi-row index fanout burn tens of thousands of writes/day even with modest usage.
2. **Naive Sharded-N-DO Wall (Why just sharding into N DOs fails on Free):**
   - Each active DO bills `0.125 GB-s/s`. Running `N = 10` DOs continuously = `10 × 0.125 × 86,400 = 108,000 GB-s/day` — **8.3× over the `13,000 GB-s/day` Free limit** (exhausted in ~2.9 hours).
   - PR #60's `TockActorDO` runs directly into this trap when multiple actors stay active or re-arm frequent alarms (`N1`).

---

## 3. Breaking the Catch-22 (100% Pure Cloudflare Free)

The only way to achieve **100+ concurrent sessions continuously all day on $0 Cloudflare Free** is **compute/state separation + ruthless zero-cost idling**:

1. **Never keep `TockDO` awake waiting on network I/O.**
   - Network waits (LLM SSE, HTTP/MCP tools, ETag polls) belong in **Stateless Workers** (`0 GB-s`, unlimited wall time) and **Cloudflare Workflows Free** (`100` concurrent active instances, `0 GB-s`).
   - `TockDO` wakes only for **`<15 ms` micro-commits** (lease prep, batched state commit, WS broadcast) and hibernates immediately.
   - *Math:* `10,000` turns/day × `30 ms` total DO wake = `300` active DO-seconds/day = **`37.5 GB-s/day`** (**0.29%** of the `13,000 GB-s/day` Free quota!).
2. **Never waste DO wakes, Worker requests, or SQLite writes on reads, no-ops, or static files.**
   - Static `/assets/*` -> CF Static Assets (`0` Worker reqs).
   - Public artifacts & package UI assets & files -> R2 + KV + `caches.default` + Presigned URLs (`0` DO wakes, `0` SQLite writes).
   - Unchanged living polls -> Stateless ETag `304` (`0` DO wakes, `0` SQLite writes).
3. **Pack rows and stack all 4 Free storage quotas.**
   - `WITHOUT ROWID` 4-column striped packed blobs turn 20 row writes/tick into **1 row write**.
   - Int8 quantization shrinks embeddings `4×` and packs 1,024 vectors into **1 row read**.
   - Stacking `DO (1 GB)` + `D1 (5 GB)` + `R2 (10 GB)` + `KV (1 GB)` = **`17 GB`** storage and **`~233k` writes/day**.
4. **Offload pure artifact/package compute to Browser Web Workers + OPFS SQLite-WASM.**
   - Zero Cloudflare RAM, CPU, or subrequest consumption for client-side queries, transforms, and text extraction.
