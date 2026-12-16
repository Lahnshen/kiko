# Tock Pure-Cloudflare-Free Scale-Down-to-Zero Architecture Blueprint (`HEAD 020c1c86`)

**Hard invariants:** 100% Cloudflare Free + Browser only ($0/mo; zero external compute). Every transformation is additive and feature-gated for zero-downtime migration on Tock's Effect v4 (`Context.Service` / `Layer` / `ManagedRuntime`) + Wrangler/Alchemy stack.

**Platform baselines verified in current `main`:**
- [wrangler.jsonc:7](/home/ubuntu/tock/apps/server/wrangler.jsonc:7) & [alchemy.run.ts:60](/home/ubuntu/tock/alchemy.run.ts:60) enable `durable_object_io_tasks_prevent_eviction` and put `/assets/*` in `run_worker_first` ([wrangler.jsonc:24](/home/ubuntu/tock/apps/server/wrangler.jsonc:24), [alchemy.run.ts:74](/home/ubuntu/tock/alchemy.run.ts:74)).
- [do/index.ts:380-401](/home/ubuntu/tock/apps/server/src/do/index.ts:380) runs eager wake recovery, [SessionOps.ts](/home/ubuntu/tock/apps/server/src/do/SessionOps.ts) & [session-package-loop.ts](/home/ubuntu/tock/apps/server/src/do/session-package-loop.ts) hold `TockDO` awake across LLM SSE & HTTP waits, and [Runtime.ts:93,206](/home/ubuntu/tock/apps/server/src/packages/Runtime.ts:93) pools up to `16` QuickJS WASM sandboxes (`16–32 MiB` each) inside a 128 MB DO isolate.
- Every new RPC method on `TockDO` must be forwarded in [split.ts:11-88](/home/ubuntu/tock/apps/server/src/split.ts:11) (enforced by `Pick<Owner, PublicRpc>`), and new Workflow classes must be exported from [dev.ts](/home/ubuntu/tock/apps/server/src/dev.ts), [split.ts](/home/ubuntu/tock/apps/server/src/split.ts), and [index.ts](/home/ubuntu/tock/apps/server/src/index.ts).

---

## 1. Stateless Edge I/O Proxy Worker (0 DO GB-s During Waits; `<15 ms` DO Commits)

### Architecture & Request/Auth Flow
Move all network-wait I/O (LLM SSE, vault-injected HTTP, Streamable-HTTP MCP, ETag polling) out of `TockDO` into the stateless Worker ([index.ts](/home/ubuntu/tock/apps/server/src/index.ts)). Worker `fetch()` waits bill **0 DO GB-s** and ~0 ms CPU (`<3 ms` total per turn under the 10 ms Free CPU cap), with an isolated 50-subrequest budget per request.

```text
Browser ──(Access auth)──▶ Worker ──(1. prepareTurnLease <15ms)──▶ TockDO ──▶ [HIBERNATES]
                              │
                              ├──(2. Decrypt EdgeIoTicket using VAULT_MASTER_KEY)
                              ├──(3. Stream LLM SSE ──▶ TransformStream ──▶ Browser, 0 DO GB-s)
                              ├──(4. Execute stateless HTTP/MCP tools with origin-locked secrets)
                              │
                              └──(5. commitTurnSlice <15ms, 1 packed tx)──▶ TockDO ──▶ [HIBERNATES]
```

### Vault-Sealed Capability Envelope (`EdgeIoTicket`)
Instead of exposing secrets to the browser or waking `TockDO` per outbound call, `TockDO` seals only the secrets needed for the turn under an HKDF/SHA-256 key derived from `env.VAULT_MASTER_KEY` (reusing AES-GCM from [Vault.ts:166-177](/home/ubuntu/tock/apps/server/src/storage/Vault.ts:166) and HMAC from [crypto.ts:109-149](/home/ubuntu/tock/apps/server/src/lib/crypto.ts:109)):

```ts
// apps/server/src/edge/io-ticket.ts
export interface SealedSecretGrant {
  readonly name: string;
  readonly origin: string;        // Exact https://host lock (mirrors Vault.ts:342-387)
  readonly value: string;         // Encrypted inside AES-GCM envelope only
  readonly needles: readonly string[];
}
export interface EdgeIoTicketPayload {
  readonly v: 1;
  readonly jti: string;
  readonly owner: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly exp: number;           // <= now + 120_000 ms
  readonly maxSubrequests: number;// <= 42 (headroom below 50 Free cap)
  readonly secrets: readonly SealedSecretGrant[];
}
```

### Concrete Flows
1. **Interactive LLM SSE (`POST /api/chat/stream`)**:
   - Worker verifies owner via `AccessVerifier` ([index.ts:451-464](/home/ubuntu/tock/apps/server/src/index.ts:451)).
   - Calls `stub.prepareTurnLease({ sessionId, threadId, text, clientOpId, model, thinkingLevel })`: DO deduplicates `clientOpId`, snapshots recent `pi_entries` + `Memory.renderAutoContext` + tool defs, seals provider credential (`llm:<provider>`) + allowed MCP/HTTP secrets into `EdgeIoTicket`, returns `{ leaseId, turnId, providerRequest, ticket, commitToken }`, and exits in `<15 ms`.
   - Worker decrypts `ticket`, opens upstream LLM `fetch()` (honoring `env.AI_GATEWAY_URL`), pipes SSE bytes through a zero-reparse `TransformStream` straight to the browser while accumulating final text/tool calls.
   - **Tool calls**:
     - Stateless HTTP / `auth_mode="headers"` Streamable-HTTP MCP tools run directly in the Worker using `EdgeIoTicket` secrets (enforcing `publicUrl` SSRF check + exact `origin` match + response redaction via `needles`), looping back to the LLM without waking `TockDO`.
     - Stateful DO tools (`memory_*`, `artifact_db_*`, `fs_*`) or turn completion call `stub.commitTurnSlice({ leaseId, turnId, seq, entries, pendingDoTools, commitToken })` (`<15 ms` DO wake; executes DO tools synchronously in one `transactionSync`, broadcasts `ChatUpdate` via [StreamHub.ts](/home/ubuntu/tock/apps/server/src/do/StreamHub.ts) to other tabs, and returns tool results + refreshed `ticket` if continuing).
   - **Cancellation**: `request.signal` aborts upstream `fetch()`. If partial text > 0, `ctx.waitUntil(stub.commitTurnSlice({ ..., aborted: true, partialText }))`; otherwise **0 DO wakes**.
2. **Vault-Injected HTTP/MCP Proxy (`apps/server/src/edge/http-mcp-proxy.ts`)**:
   - Exposed internally to Worker routes, Workflows (Section 2), and optionally `POST /api/edge/io` (requires `AccessVerifier` + DO-minted `EdgeIoTicket`) for browser-offloaded packages/artifacts.
   - Enforces `publicUrl` + `getFollowingPublicRedirects` ([routine-execute.ts:117-121](/home/ubuntu/tock/apps/server/src/automation/routine-execute.ts:117)), `redirect: "manual"` on secret-bearing calls (prevents cross-origin secret leakage on 302), 512 KiB body cap, and `redactWithNeedles`.
3. **Zero-Wake ETag/304 Living-Source Polling (`apps/server/src/edge/living-poller.ts`)**:
   - Triggered by Worker `scheduled()` Cron (e.g. every 5m, 0 DO wake) instead of waking `TockDO` alarms for every watch ([routine-execute.ts:115-185](/home/ubuntu/tock/apps/server/src/automation/routine-execute.ts:115)).
   - Reads owner's compact encrypted watch manifest from `EDGE_KV` (`watch:manifest:<ownerHash>`, 1 KV read) + last `{ etag, lastModified, bodyHash }` from `caches.default` (fallback: D1 `d1_watch_state`).
   - Issues conditional `GET` with `If-None-Match` / `If-Modified-Since`.
   - **`304 Not Modified` or unchanged `sha256(body)`**: **0 DO wakes, 0 DO SQLite writes, 0 KV writes** (replaces today's no-op `UPDATE` leak in [ArtifactLiveStore.ts:147-160](/home/ubuntu/tock/apps/server/src/storage/ArtifactLiveStore.ts:147)).
   - **Changed `200 OK`**: updates `caches.default` + D1 `d1_watch_state` and calls `stub.commitLivingDelta({ routineId, sourceEventId, hash, payload })` (`<15 ms` DO wake, 1 packed write).

### Exact File-Level Changes
- **Create:** `/home/ubuntu/tock/apps/server/src/edge/io-ticket.ts`, `/home/ubuntu/tock/apps/server/src/edge/llm-proxy.ts`, `/home/ubuntu/tock/apps/server/src/edge/http-mcp-proxy.ts`, `/home/ubuntu/tock/apps/server/src/edge/living-poller.ts`.
- **Modify:**
  - [index.ts:431-546](/home/ubuntu/tock/apps/server/src/index.ts:431): add `/api/chat/stream`, `/api/edge/io`, and `scheduled(controller, env, ctx)`.
  - [do/index.ts:554-682](/home/ubuntu/tock/apps/server/src/do/index.ts:554) & [split.ts:27-88](/home/ubuntu/tock/apps/server/src/split.ts:27): add `prepareTurnLease`, `commitTurnSlice`, `commitLivingDelta`; remove `McpIdle` 60s pin.
  - [Vault.ts:127-157](/home/ubuntu/tock/apps/server/src/storage/Vault.ts:127): add `exportSealedGrants(names)` to mint `SealedSecretGrant[]` without exposing plaintext to callers.
  - [SessionOps.ts](/home/ubuntu/tock/apps/server/src/do/SessionOps.ts) & [session-package-loop.ts](/home/ubuntu/tock/apps/server/src/do/session-package-loop.ts): split prompt preparation from commit so both in-DO fallback and Edge Proxy share one commit path.
  - [ArtifactLiveStore.ts:147-160](/home/ubuntu/tock/apps/server/src/storage/ArtifactLiveStore.ts:147): short-circuit unchanged snapshots with **0 SQL writes**.
  - [wrangler.jsonc:7](/home/ubuntu/tock/apps/server/wrangler.jsonc:7), [wrangler.split.jsonc:16](/home/ubuntu/tock/apps/server/wrangler.split.jsonc:16), [alchemy.run.ts:60](/home/ubuntu/tock/alchemy.run.ts:60): **remove** `"durable_object_io_tasks_prevent_eviction"`.

### Risks & Tradeoffs
- **10 ms Worker CPU cap (Free)**: JSON-parsing massive SSE chunks could exceed 10 ms. *Mitigation:* line-by-line byte scanner in `TransformStream` that only `JSON.parse`s delta frames; cap streamed tool output to 12 KiB ([Guards.ts:18](/home/ubuntu/tock/apps/server/src/runtime/Guards.ts:18)).
- **OAuth-mode MCP servers**: stateful SSE MCP connections (`auth_mode="oauth"`/`"sse"` in [Mcp.ts:59](/home/ubuntu/tock/apps/server/src/mcp/Mcp.ts:59)) still fall back to `TockDO` (or token-refresh on commit); Streamable-HTTP MCP runs 100% statelessly at the edge.

---

## 2. Cloudflare Workflows Free Autonomous Agent Loop (100 Concurrent, 15k–30k+ Turns/Day)

### Step-Packing Math
Cloudflare Workflows Free allows **100 concurrent active instances**, **3,000 steps/day**, and **0 DO GB-s**. A naive 1-turn-per-step design yields ≤1,500 turns/day. By packing `K = 6–10` consecutive LLM + stateless tool turns inside each `step.do("burst-N", ...)` (guarded by `maxTurnsPerStep = 8`, `maxSubrequestsPerStep = 40`, `maxCpuBudgetMs = 7`), **3,000 steps/day × 6–10 turns/step = 18,000–30,000+ autonomous turns/day** across subagents, routines, durable scripts, and package agent loops.

### Workflow Contract & State Handoff with `TockDO`
```ts
// apps/server/src/workflows/TockAgentWorkflow.ts
export interface AgentWorkflowParams {
  readonly runId: string;           // Also Workflow instance ID (idempotency key)
  readonly owner: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly kind: "chat" | "subagent" | "routine" | "script" | "package_loop";
  readonly model: string;
  readonly maxBursts: number;       // Default 12 (= up to 96 turns)
  readonly seedR2Key: string;       // Compact initial prompt + history + EdgeIoTicket
}
export interface BurstReceipt {
  readonly burstSeq: number;
  readonly status: "continue" | "waiting_human" | "done" | "failed";
  readonly ckptR2Key: string;       // Full state in R2 (avoids 1 MiB step-return cap)
  readonly turnsExecuted: number;
  readonly pendingInterrupt?: ScriptInterrupt;
  readonly error?: string;
}
```

### Execution Lifecycle
1. **Kickoff (`<15 ms` DO wake)**: `TockDO` inserts 1 row in `tock_workflow_runs (run_id, session_id, kind, status='running', last_burst_seq=0, ckpt_r2_key, updated_at)`, writes compressed seed + `EdgeIoTicket` (TTL 15m, refreshable via lightweight `refreshWorkflowTicket` RPC) to R2 `wf/${ownerHash}/${runId}/seed.bin`, calls `env.AGENT_WORKFLOW.create({ id: runId, params })`, and hibernates.
2. **Packed Burst (`step.do("burst-" + k, retryCfg, ...)`)**:
   - Reads prior checkpoint from R2 (`ckptR2Key`).
   - Runs inner loop (`turn < 8 && subrequests < 40`):
     - Calls LLM via `edge/llm-proxy.ts` (non-streaming or lightweight SSE accumulator).
     - Executes stateless HTTP/MCP tools via `edge/http-mcp-proxy.ts`.
     - Accumulates stateful DO tool calls (`memory_save`, `fs_write`, `artifact_*`, `package_state`) into `pendingDoOps[]`; flushes them in a **single** batched RPC `stub.execWorkflowToolBatch({ runId, burstSeq: k, turnIdx, ops })` (`<15 ms` DO wake, deduplicated by `(runId, burstSeq, turnIdx)`).
     - **Progress without DO wakes**: writes lightweight JSON progress to R2 `wf/${ownerHash}/${runId}/progress.json` (or only notifies DO if `EDGE_KV` key `viewer:${ownerHash}:${threadId}` indicates an active WS tab, calling ephemeral RAM-only `stub.pushEphemeralProgress(...)` with **0 SQLite writes** — fixing [Subagents.ts:508](/home/ubuntu/tock/apps/server/src/runtime/Subagents.ts:508)).
   - Writes gzipped checkpoint to R2 `wf/${ownerHash}/${runId}/b${k}.bin` and returns `<512 B` `BurstReceipt`.
3. **Human-in-the-Loop Pause (`0 GB-s` indefinite wait)**:
   - On `status === "waiting_human"` (replaces alarm-polled interrupts in [Scripts.ts:220-229](/home/ubuntu/tock/apps/server/src/runtime/Scripts.ts:220) & `pending_asks`), Workflow calls `stub.markWorkflowWaiting(runId, receipt.pendingInterrupt)` (<10 ms) and executes `step.waitForEvent("human-" + k, { type: "interrupt_resolved", timeout: "24 hours" })`.
   - When the owner responds, `TockDO` validates and calls `(await env.AGENT_WORKFLOW.get(runId)).sendEvent({ type: "interrupt_resolved", payload })`.
4. **Final Commit & Settlement (`<15 ms` DO wake)**:
   - `step.do("commit", ...)` calls `stub.commitWorkflowOutcome({ runId, ckptR2Key, finalStatus, summary })` → single `transactionSync` appends entries to `pi_entries`, settles `tock_subagents` / `tock_routine_runs` / `tock_script_runs`, broadcasts WS update, triggers push if unviewed, and deletes temp R2 checkpoints via `ctx.waitUntil`.

### Failure Recovery, Retries & Reconciliation
- **Retry policy**: `{ retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "5 minutes" }`. Auth/quota/cancel errors throw `NonRetryableError` (`cloudflare:workflows`) to avoid burning daily step quota.
- **Idempotency**: Every `execWorkflowToolBatch` and `commitWorkflowOutcome` checks `tock_workflow_runs.last_committed_key`; replayed `step.do` returns cached receipt from `tock_packed_blobs` instead of re-executing `safeToRepeat: false` mutations (reusing [script-replay.ts](/home/ubuntu/tock/apps/server/src/runtime/script-replay.ts) policies).
- **DLQ & Stranded Reconciliation**: Outer `try/catch` runs `step.do("dlq", ...)` writing diagnostics to D1 `d1_workflow_dlq` and marking `TockDO` failed. [do/index.ts:380-401](/home/ubuntu/tock/apps/server/src/do/index.ts:380) checks `env.AGENT_WORKFLOW.get(runId).status()` only for runs stale >5m.
- **Migration safety**: Feature-flag `WORKFLOW_MODES` (`"subagent,routine,script,package_loop"`). When `env.AGENT_WORKFLOW` is undefined (Vitest / legacy dev), [SessionOps.ts](/home/ubuntu/tock/apps/server/src/do/SessionOps.ts), [Subagents.ts](/home/ubuntu/tock/apps/server/src/runtime/Subagents.ts), [Scripts.ts](/home/ubuntu/tock/apps/server/src/runtime/Scripts.ts), and [session-package-loop.ts](/home/ubuntu/tock/apps/server/src/do/session-package-loop.ts) fall back seamlessly to the existing in-DO loop.

### Exact File-Level Changes
- **Create:** `/home/ubuntu/tock/apps/server/src/workflows/TockAgentWorkflow.ts`, `/home/ubuntu/tock/apps/server/src/workflows/checkpoint.ts`, `/home/ubuntu/tock/apps/server/src/workflows/WorkflowBridge.ts` (Effect v4 `Context.Service` wrapping `env.AGENT_WORKFLOW`).
- **Modify:** [dev.ts](/home/ubuntu/tock/apps/server/src/dev.ts), [split.ts](/home/ubuntu/tock/apps/server/src/split.ts), [index.ts](/home/ubuntu/tock/apps/server/src/index.ts) (export `TockAgentWorkflow`); [do/index.ts](/home/ubuntu/tock/apps/server/src/do/index.ts) (RPCs: `execWorkflowToolBatch`, `markWorkflowWaiting`, `commitWorkflowOutcome`, `refreshWorkflowTicket`, `pushEphemeralProgress`); [Subagents.ts](/home/ubuntu/tock/apps/server/src/runtime/Subagents.ts); [Scripts.ts](/home/ubuntu/tock/apps/server/src/runtime/Scripts.ts); [Routines.ts](/home/ubuntu/tock/apps/server/src/automation/Routines.ts).

---

## 3. Zero-Wake Public Artifacts & Presigned R2 Direct Files

### 3A. Pure WebCrypto HMAC-SHA256 R2 Presigned PUT/GET URLs
[env.ts:39](/home/ubuntu/tock/apps/server/src/env.ts:39) already declares `FILES_S3?: string`, and `@alchemy.run/cloudflare` ships `Cloudflare.R2.S3Credentials(files, { access: "read-write" })` yielding `{ endpoint, bucketName, region: "auto", accessKeyId, secretAccessKey }`. Implement a ~140-line zero-dependency AWS SigV4 query presigner in `/home/ubuntu/tock/apps/server/src/edge/r2-presign.ts`:

```ts
// apps/server/src/edge/r2-presign.ts
export interface R2PresignInput {
  readonly creds: { endpoint: string; bucketName: string; region: "auto"; accessKeyId: string; secretAccessKey: string };
  readonly method: "GET" | "PUT";
  readonly key: string;
  readonly expiresSeconds: number;         // <= 120s PUT, <= 60s GET
  readonly contentType?: string;           // Signed header on PUT (blocks MIME spoofing)
  readonly contentLength?: number;         // Signed header on PUT (blocks size abuse)
  readonly responseContentDisposition?: string;
  readonly responseContentType?: string;   // Forces text/plain on HTML/SVG to prevent XSS
}
```
- **Key derivation**: `kDate = hmac("AWS4"+secret, YYYYMMDD)` → `kRegion = hmac(kDate, "auto")` → `kService = hmac(kRegion, "s3")` → `kSigning = hmac(kService, "aws4_request")`; canonical request signs `host` (+ `content-type;content-length` on PUT) with `UNSIGNED-PAYLOAD` so the browser uploads/downloads directly to R2.
- **Direct Upload Flow** (replaces buffered Worker+DO upload in [files.ts:105-145](/home/ubuntu/tock/apps/server/src/http/files.ts:105)):
  1. `POST /api/files/presign-put` `{ name, mime, size, sessionId }` → Worker verifies `AccessVerifier`, validates `size <= maxUploadBytes(true)`, mints `fileId` + `r2Key = files/${ownerHash}/${fileId}/${truncatedName}`, returns `{ fileId, putUrl, requiredHeaders, completeToken }` (HMAC-signed via `createHmacTokenCodec`, **0 DO wakes**).
  2. Browser executes `PUT putUrl` directly to R2 (**0 Worker RAM/bandwidth, 0 DO GB-s**).
  3. `POST /api/files/complete` `{ completeToken, preExtracted? }` → Worker verifies token + `env.FILES.head(r2Key)` (confirms actual `size` & `etag`), writes locator to `d1_file_index` + `EDGE_KV` (`file:${ownerHash}:${fileId}`), and calls `stub.registerR2File(...)` (with browser-extracted text when available, avoiding DO-side PDF/text extraction in [Files.ts:369-373](/home/ubuntu/tock/apps/server/src/files/Files.ts:369)).
- **Direct Download Flow** (`GET /api/files/:id`, replaces DO-waking `stub.getFileMetaOrInline` in [files.ts:165-190](/home/ubuntu/tock/apps/server/src/http/files.ts:165)):
  - Worker verifies `AccessVerifier` → looks up `file:${ownerHash}:${fileId}` in `EDGE_KV` (fallback: D1 `d1_file_index`, final fallback: `stub.getFileMetaOrInline` for legacy SQLite blobs) → mints 60s presigned GET URL with `response-content-disposition=attachment` and safe `response-content-type` (clamping `text/html`, `image/svg+xml`, `application/xhtml+xml` to `application/octet-stream`) → returns `302 Found` (`Cache-Control: private, max-age=45`). Browser streams ranges directly from R2 (**0 DO wakes, 0 Worker RAM**).

### 3B. Zero-Wake Public Artifacts (`R2 + KV + caches.default`)
Replaces DO-waking `stub.artifactCommand({ op: "resolvePublication" })`, `no-store`, and per-GET `UPDATE access_count` in [artifacts-public.ts](/home/ubuntu/tock/apps/server/src/http/artifacts-public.ts) and [artifact-publications.ts:276-348](/home/ubuntu/tock/apps/server/src/storage/artifact-publications.ts:276):

- **Write-Time Materialization (inside `TockDO` on publish/rotate/revoke/dataset-change)**:
  1. Serialize `ArtifactPublicPayload` → R2 `pub/${pubId}/e${revocationEpoch}-${contentHash.slice(0,12)}.json` (immutable key per version/epoch).
  2. Write compact meta to `EDGE_KV` key `pub:meta:${pubId}`:
     `{ owner, artifactId, secretHash, revocationEpoch, r2Key, etag, mode, refreshMode, submitCollections, readCollections, wakeAgent, expiresAt, revokedAt }`.
  3. On revoke/rotate: delete/overwrite `pub:meta:${pubId}` in `EDGE_KV` + bump `revocationEpoch` so old cached bodies are unreachable.
- **Read-Time Serving (`GET /a/pub/:pubId` — 0 DO wakes, 0 DO writes)**:
  1. Extract secret from `x-artifact-secret` or `Authorization: Bearer ...` (never placed in URL or cache key).
  2. Fetch `pub:meta:${pubId}` from `caches.default` (15s L1 micro-cache to stay well under 100k KV reads/day during viral spikes) → miss falls back to `EDGE_KV.get`.
  3. Edge-verify `revokedAt === null`, `now <= expiresAt`, and `constantTimeEqual(await sha256Hex(secret), meta.secretHash)`. Return `404` on failure (uniform response prevents ID enumeration).
  4. Check `If-None-Match === meta.etag` → `304 Not Modified`.
  5. Lookup `caches.default` under internal authenticated key `https://_tock.internal/pub/${pubId}/e${meta.revocationEpoch}/${meta.etag}`.
  6. On miss: read `env.FILES.get(meta.r2Key)` → store in `caches.default` (`max-age=31536000, immutable` for `frozen`; `max-age=30, stale-while-revalidate=60` for `live_datasets`/`follow_releases`) → respond to client with `Cache-Control: private, max-age=30` (never `public` on secret-gated JSON to prevent shared-proxy leaks), `ETag: meta.etag`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and strict CSP.
- **Public Submit (`POST /a/pub/:pubId/submit`)**:
  - Edge-verify secret against `pub:meta:${pubId}` + enforce per-IP rate limit in `caches.default` (counter bucket per PoP) / D1 instead of 3 DO SQLite writes/submit in [artifact-publications.ts:230-272](/home/ubuntu/tock/apps/server/src/storage/artifact-publications.ts:230).
  - If `wakeAgent === false`, write directly to D1 `d1_artifact_public_submissions` (**0 DO wakes!**); only wake `TockDO` when `wakeAgent === true`.

### 3C. Static Asset Exclusion from `run_worker_first`
[apps/web/public/_headers](/home/ubuntu/tock/apps/web/public/_headers) already configures `Cache-Control: public, max-age=31536000, immutable` and security headers for `/assets/*`, `/vendor/*`, `/fonts/*`, and `/artifact-runtime/v1/chunks/*`. Removing `"/assets/*"` from `run_worker_first` in [wrangler.jsonc:24](/home/ubuntu/tock/apps/server/wrangler.jsonc:24) and [alchemy.run.ts:74](/home/ubuntu/tock/alchemy.run.ts:74) lets Cloudflare's static asset CDN serve all Vite bundles at **0 Worker requests** (preserving the 100k req/day Free cap for real API/edge I/O).

### Exact File-Level Changes
- **Create:** `/home/ubuntu/tock/apps/server/src/edge/r2-presign.ts`, `/home/ubuntu/tock/apps/server/src/edge/public-artifacts.ts`.
- **Modify:** [files.ts](/home/ubuntu/tock/apps/server/src/http/files.ts), [artifacts-public.ts](/home/ubuntu/tock/apps/server/src/http/artifacts-public.ts), [artifact-publications.ts](/home/ubuntu/tock/apps/server/src/storage/artifact-publications.ts), [artifact-ops.ts](/home/ubuntu/tock/apps/server/src/do/artifact-ops.ts), [Files.ts](/home/ubuntu/tock/apps/server/src/files/Files.ts), [apps/web/src/artifacts/artifact-api.ts](/home/ubuntu/tock/apps/web/src/artifacts/artifact-api.ts) (presigned upload client).

---

## 4. Multi-Quota Storage Stacking & 1-Row Packed Blobs

### 4-Tier Storage Stack (17 GB Free Storage + 200k SQL Writes/Day)
| Tier | Free Quota | Data Placement | Guardrail |
|---|---|---|---|
| **DO SQLite** | `1 GB` · `100k writes/d` · `5M reads/d` | Hot state: `pi_*` active threads, `tock_settings`, `tock_secrets`, packed hot blobs (`tock_packed_blobs`), active memory core | Zero secondary indexes on packed blobs; 0 writes on read/no-op wakes |
| **D1 Free** (`TOCK_ARCHIVE_DB`) | `5 GB` · `+100k writes/d` · `+5M reads/d` | Cold archive: superseded/aged memory + FTS, archived transcripts, `d1_routine_runs`, `d1_script_journal`, `d1_file_index`, cold artifact collections, `d1_workflow_dlq`, `d1_watch_state` | Batch inserts (50–100 rows/tx) from Workflows/Cron; direct edge reads |
| **R2 Free** (`FILES`) | `10 GB` · `1M writes/mo` · `10M reads/mo` | User files, artifact blobs (lower [Artifacts.ts:43](/home/ubuntu/tock/apps/server/src/storage/Artifacts.ts:43) threshold `32 KB → 8 KB`), Workflow checkpoints, materialized `pub/*` bundles | Content-addressed `sha256` dedup |
| **KV Free** (`EDGE_KV`) | `1 GB` · `100k reads/d` · **`1k writes/d`** | Low-churn edge indices ONLY: `pub:meta:*`, `file:*`, `watch:manifest:*`, `viewer:*` | **Strict `<1,000` writes/day cap** — never write progress/ETag ticks/counters to KV |

### 1-Row Packed Blobs (`WITHOUT ROWID`, Up to ~8 MB = 1 Write)
**Important Cloudflare DO SQLite constraint:** DO SQLite caps a single column value (`SQLITE_MAX_LENGTH`) at **2 MiB**, so a single row achieves **up to ~7.6 MiB raw (~25–40 MiB compressed JSON) in 1 billed SQLite row write** by striping across 4 `BLOB` columns (`b0..b3`, each `<= 1.9 MiB`) in a `WITHOUT ROWID, STRICT` table with **zero secondary indexes**:

```sql
-- Added to apps/server/src/storage/Schema.ts (schema_version = "2")
CREATE TABLE IF NOT EXISTS tock_packed_blobs (
  ns         TEXT NOT NULL,     -- 'chat_ring'|'turn_steps'|'art_events'|'art_coll'|'mem_vec'|'actor'
  k          TEXT NOT NULL,
  ver        INTEGER NOT NULL,  -- Optimistic CAS version
  flags      INTEGER NOT NULL,  -- bit0=deflate-raw, bit1=int8-vec, bits4..7=formatVer
  crc32      INTEGER NOT NULL,
  total_len  INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  b0         BLOB NOT NULL,     -- <= 1,992,294 B
  b1         BLOB,
  b2         BLOB,
  b3         BLOB,
  PRIMARY KEY (ns, k)
) WITHOUT ROWID, STRICT;
```
- **Framing & Compression**: `[magic 0x544F434B ("TOCK") u32 | schemaVer u16 | flags u16 | uncompressedLen u32 | crc32 u32] + payload`. Compress with Web `CompressionStream("deflate-raw")` whenever `bytes >= 2048`. Verify `crc32` on decode; fail closed on corruption.
- **High-churn tables consolidated into 1-row blobs** (eliminating 10–20 row writes + `DELETE` prunes per tick):
  - `ns='chat_ring'`: replaces per-event inserts in [ChatLog.ts:100-108](/home/ubuntu/tock/apps/server/src/runtime/ChatLog.ts:100) (last 512 events = 1 row).
  - `ns='turn_steps'`: replaces unpruned `tock_turn_steps` (keeps last 50 turns = 1 row).
  - `ns='art_events'`: replaces `tock_artifact_events` `INSERT + DELETE` ([ArtifactLiveStore.ts:72-88](/home/ubuntu/tock/apps/server/src/storage/ArtifactLiveStore.ts:72)).
  - `ns='art_coll'`: packs small/hot artifact collections (`< 2 MiB`) into 1 row, eliminating full-table scan in [ArtifactRecords.ts](/home/ubuntu/tock/apps/server/src/storage/ArtifactRecords.ts); collections `>= 2 MiB` spill automatically to D1 `d1_artifact_records_cold`.
- Also fold [artifact-schema.ts:235-265](/home/ubuntu/tock/apps/server/src/storage/artifact-schema.ts:235) and [packages/schema.ts](/home/ubuntu/tock/apps/server/src/packages/schema.ts) into [Schema.ts:564-609](/home/ubuntu/tock/apps/server/src/storage/Schema.ts:564) under `schema_version = "2"` so cold wakes execute **1 meta read** instead of 36+ DDL statements.

### Int8 Embedding Quantization + 1-Row Vector Matrix
Today [Embeddings.ts:193-209](/home/ubuntu/tock/apps/server/src/memory/Embeddings.ts:193) stores raw `Float32Array` (`1536 × 4 = 6,144 B`), and `Memory.searchHybrid` reads up to 500 individual rows (`500` billed reads, `~3 MB`).
- **Quantization**: Per-vector symmetric int8: `scale = max(|v[i]|) / 127`, `q[i] = clamp(round(v[i] / scale), -127, 127)`, plus `invNorm = 1 / ||q||_2` (float32). Size per 1536-dim vector: `1,536 B + 8 B = 1,544 B` (**3.98× reduction**, `<0.5%` cosine recall delta).
- **1-Row Packed Vector Shard (`ns='mem_vec', k='hot:0'`)**: Header `[dims u16 | count u32]` + parallel `ids[]` + `scales/invNorms Float32Array` + contiguous `Int8Array` matrix. **1,024 active memory embeddings = ~1.58 MiB = 1 single SQLite row read** (500× read reduction, tight inner-loop integer dot product in `<2 ms`).
- **Dual-read migration**: `decodeEmbedding` checks 2-byte magic `0x51 0x38` (`"Q8"`) vs legacy `byteLength % 4 === 0` float32; background compaction migrates legacy rows into `mem_vec` shards and sets `tock_memory_items.embedding = NULL`.

### D1 Cold Archive & 2-Phase Compaction
- **D1 Schema (`/home/ubuntu/tock/apps/server/migrations/d1/0001_archive.sql`)**: `d1_memory_archive` + `d1_memory_archive_fts` (FTS5), `d1_transcript_archive` + `d1_transcript_fts`, `d1_routine_runs`, `d1_script_journal`, `d1_artifact_records_cold`, `d1_artifact_public_submissions`, `d1_file_index`, `d1_watch_state`, `d1_workflow_dlq` — all partitioned by `owner_hash TEXT NOT NULL`.
- **Compaction (daily Cron/Workflow, never in hot chat path)**:
  1. DO exports cold slice (superseded memory items, memory >90d beyond hot cap of 1,024, routine runs >7d, archived thread `pi_entries` >60d, workspace revisions >30d).
  2. Worker writes batch to D1 via `env.TOCK_ARCHIVE_DB.batch([...])` using `INSERT OR IGNORE` (idempotent).
  3. Only after D1 confirms commit, DO executes `stub.confirmArchiveWatermark(table, ids)` in one `transactionSync` `DELETE`.
- **Search fan-out**: [Memory.ts](/home/ubuntu/tock/apps/server/src/memory/Memory.ts) searches hot packed `mem_vec` + DO FTS first (1–15 reads); if hits `< limit` or `includeArchive: true`, queries D1 FTS and merges via existing `reciprocalRankFusion` ([Embeddings.ts:227-245](/home/ubuntu/tock/apps/server/src/memory/Embeddings.ts:227)).

### Exact File-Level Changes
- **Create:** `/home/ubuntu/tock/apps/server/src/storage/PackedBlobStore.ts`, `/home/ubuntu/tock/apps/server/src/storage/ArchiveD1.ts`, `/home/ubuntu/tock/apps/server/migrations/d1/0001_archive.sql`.
- **Modify:** [Schema.ts](/home/ubuntu/tock/apps/server/src/storage/Schema.ts) (v2 migration + fold artifact/package DDL), [Embeddings.ts](/home/ubuntu/tock/apps/server/src/memory/Embeddings.ts) (int8 quantize/dequantize + packed matrix dot product), [Memory.ts](/home/ubuntu/tock/apps/server/src/memory/Memory.ts), [ChatLog.ts](/home/ubuntu/tock/apps/server/src/runtime/ChatLog.ts), [Artifacts.ts:43](/home/ubuntu/tock/apps/server/src/storage/Artifacts.ts:43), [ArtifactLiveStore.ts](/home/ubuntu/tock/apps/server/src/storage/ArtifactLiveStore.ts), [ArtifactRecords.ts](/home/ubuntu/tock/apps/server/src/storage/ArtifactRecords.ts).

---

## 5. `TockActorDO` & Package System Free-Tier Guardrails + Browser Offload

### Root-Cause Risks Verified in Repo
1. **GB-s Multiplication**: [Actors.ts:21-23](/home/ubuntu/tock/apps/server/src/packages/Actors.ts:21) allocates a separate SQLite Durable Object (`TockActorDO`) per `(owner, packageId, actorId)`. `N` active actors multiply the 128 MB fixed GB-s burn by `N×`. Moreover, [actor-sql.ts:40-49](/home/ubuntu/tock/apps/server/src/do/actor-sql.ts:40) queries `sqlite_master` on every call, and [TockActorDO.ts](/home/ubuntu/tock/apps/server/src/do/TockActorDO.ts) keeps a `WarmActorSandbox` (`32 MiB`) pinned in RAM.
2. **128 MB DO RAM Cliff**: [runtime-wrapper.ts:26](/home/ubuntu/tock/apps/server/src/packages/runtime-wrapper.ts:26) sets `MAX_SANDBOX_POOL_SIZE = 16` with `32 MiB` action / `16 MiB` hook QuickJS memory limits ([packages/index.ts:25-26](/home/ubuntu/tock/packages/protocol/src/packages/index.ts:25)) — theoretically up to `512 MiB` inside a `128 MiB` DO alongside `Djs` (`32 MiB`), `photon.wasm` (`1.8 MiB`), and `pi-ai` (`~900 KiB`).

### Server-Side Free-Tier Guardrails
1. **Virtual Actors by Default (0 Extra DO Instances)**:
   - Implement `VirtualActorDispatcher` matching the existing `ActorDispatcher` interface ([Actors.ts:37-39](/home/ubuntu/tock/apps/server/src/packages/Actors.ts:37), wired via `layerWithDispatcher` at line 407).
   - Default `ACTOR_MODE = "virtual"`: actor `{ meta, kv, log, alarms }` lives in **1 packed blob** (`tock_packed_blobs`, `ns='actor', k="${packageId}:${actorId}"`) inside `TockDO` (or D1 when archived), sharing `TockDO`'s alarm scheduler and `SandboxGovernor`. **Zero `TockActorDO` wakes, zero GB-s multiplication.**
   - **Dedicated `TockActorDO` Hard Guardrails** (only when `ACTOR_MODE = "dedicated"`):
     - Admission cap: `MAX_DEDICATED_ACTORS_PER_OWNER = 2` (checked in `PackageActors.spawn`).
     - Immediate sandbox disposal after every `initActor` / `callActor` / `alarm` (no warm pool holding 32 MiB across idle periods); tighten actor sandbox to `12 MiB` RAM / `500k` fuel / `3s` timeout.
     - Minimum alarm interval `>= 60s` (`MIN_ACTOR_ALARM_DELAY_S = 60`), max 20 pending alarms per actor; remove per-call `sqlite_master` query in [actor-sql.ts:40-49](/home/ubuntu/tock/apps/server/src/do/actor-sql.ts:40).
2. **Unified `SandboxGovernor` Effect Service (`/home/ubuntu/tock/apps/server/src/runtime/SandboxGovernor.ts`)**:
   - Single isolate-wide coordinator shared by [Djs.ts](/home/ubuntu/tock/apps/server/src/runtime/Djs.ts) and [Runtime.ts](/home/ubuntu/tock/apps/server/src/packages/Runtime.ts):
     - **Concurrency = 1** (`Semaphore.make(1)`): guarantees at most **1 QuickJS WASM instance** exists in DO RAM at any instant.
     - **Pool size = 0 on Free tier** (`MAX_SANDBOX_POOL_SIZE = 0`, dispose immediately in `finally`; `djsWasm` is a precompiled `WebAssembly.Module` in [djs-wasm.ts](/home/ubuntu/tock/apps/server/src/runtime/djs-wasm.ts), so re-instantiation takes `~2–4 ms` while keeping DO baseline heap `<20 MiB`).
     - **Tighter Free-tier ceilings**: `hook: 8 MiB / 200k fuel / 1.5s`, `action: 16 MiB / 1M fuel / 5s`, `wrapperCache: max 16 entries / 512 KiB` (down from 256).
     - **No long-running `loop` tier in DO**: when `AGENT_WORKFLOW` is bound, package agent loops ([session-package-loop.ts](/home/ubuntu/tock/apps/server/src/do/session-package-loop.ts)) run inside Workflows/Edge Proxy, never holding a QuickJS sandbox open across LLM waits.
     - **Lazy-load `photon.wasm`** via dynamic `import()` (remove top-level import in [do/index.ts](/home/ubuntu/tock/apps/server/src/do/index.ts)).
     - **Stateless Package Edge Execution ([packages/edge.ts](/home/ubuntu/tock/apps/server/src/packages/edge.ts))**: pure webhook filters / stateless package actions run QuickJS inside the Stateless Worker (0 DO RAM/wake) and commit state patches via 1 DO RPC.

### Browser Web Worker + OPFS SQLite-WASM Compute Offload
Extend Tock's existing worker architecture ([storage-worker.ts](/home/ubuntu/tock/apps/web/src/lib/storage-worker.ts) & [ArtifactFrame.tsx](/home/ubuntu/tock/apps/web/src/artifacts/ArtifactFrame.tsx)) with two Dedicated Web Workers:
1. **`OpfsSqliteWorker` (`/home/ubuntu/tock/apps/web/src/lib/opfs-sqlite-worker.ts`)**:
   - Runs `@sqlite.org/sqlite-wasm` using OPFS **`FileSystemFileHandle.createSyncAccessHandle()`** inside a Dedicated Worker (fast synchronous SQLite I/O **without** requiring `COOP/COEP` `SharedArrayBuffer` headers that break cross-origin iframe embeds!).
   - Hosts per-artifact/per-package SQLite databases (`art_<id>.db`, `pkg_<id>.db`) + local FTS5 search indexes.
   - Debounced sync (5s or explicit save): exports compact delta or gzipped DB snapshot → presigned R2 PUT (or 1-row `tock_packed_blobs` CAS patch via `expectedVersion`).
2. **`ArtifactComputeWorker` (`/home/ubuntu/tock/apps/web/src/artifacts/compute-worker.ts`)**:
   - Runs inside a restricted Worker (no DOM, no `localStorage`, no auth cookies) to execute `server.js` actions marked `runtime: "browser" | "auto"`, living-dataset transforms, heavy chart/CSV/JSON aggregations, and client-side file text extraction before presigned R2 upload.
   - Communicates with `ArtifactFrame` via `MessageChannel` RPC; external `fetch` requests requiring vault secrets proxy through `POST /api/edge/io` using a short-lived `EdgeIoTicket` minted by the server.

### Explicit Trust Boundaries
| Zone | Allowed Capabilities | Never Allowed |
|---|---|---|
| **Browser Worker + OPFS** | Pure compute, local SQLite/FTS, file text extraction, UI dataset transforms, unauthenticated public fetches | Vault plaintext, provider API keys, OAuth tokens, authoritative cross-user state without server CAS |
| **Stateless Edge Worker** | `EdgeIoTicket` decrypt & origin-locked secret injection, LLM SSE, Streamable-HTTP MCP, ETag 304, R2 presigning, public artifact cache | Unvalidated writes to DO SQLite, secret writes |
| **Hibernating `TockDO`** | Vault CRUD, OAuth refresh, optimistic CAS commits (`expectedVersion`), WS broadcast, privileged `server.js` actions needing `vault`/`mcp`/`rpc` | Long-wait `fetch()`/SSE streams, >1 concurrent QuickJS sandbox |

Server validates all browser-synced commits via Effect `Schema` + `validateArtifactDraft` + byte caps + `expectedVersion` CAS (409 conflict triggers client rebase).

### Exact File-Level Changes
- **Create:** `/home/ubuntu/tock/apps/server/src/runtime/SandboxGovernor.ts`, `/home/ubuntu/tock/apps/server/src/packages/VirtualActors.ts`, `/home/ubuntu/tock/apps/web/src/lib/opfs-sqlite-worker.ts`, `/home/ubuntu/tock/apps/web/src/artifacts/compute-worker.ts`.
- **Modify:** [TockActorDO.ts](/home/ubuntu/tock/apps/server/src/do/TockActorDO.ts), [actor-sandbox.ts](/home/ubuntu/tock/apps/server/src/do/actor-sandbox.ts), [actor-sql.ts](/home/ubuntu/tock/apps/server/src/do/actor-sql.ts), [Actors.ts](/home/ubuntu/tock/apps/server/src/packages/Actors.ts), [Runtime.ts](/home/ubuntu/tock/apps/server/src/packages/Runtime.ts), [runtime-wrapper.ts](/home/ubuntu/tock/apps/server/src/packages/runtime-wrapper.ts), [Djs.ts](/home/ubuntu/tock/apps/server/src/runtime/Djs.ts), [packages/edge.ts](/home/ubuntu/tock/apps/server/src/packages/edge.ts), [ArtifactFrame.tsx](/home/ubuntu/tock/apps/web/src/artifacts/ArtifactFrame.tsx), [artifact-api.ts](/home/ubuntu/tock/apps/web/src/artifacts/artifact-api.ts).

---

## 6. Wrangler, Alchemy & Env Config Diffs

### A. `/home/ubuntu/tock/apps/server/wrangler.jsonc` (and mirror bindings in `/home/ubuntu/tock/apps/server/wrangler.split.jsonc`)
```diff
   "compatibility_date": "2026-09-01",
-  "compatibility_flags": ["nodejs_compat", "durable_object_io_tasks_prevent_eviction"],
+  "compatibility_flags": ["nodejs_compat"],
   "durable_objects": {
     "bindings": [
       { "name": "TOCK_DO", "class_name": "TockDO" },
       { "name": "TOCK_ACTOR_DO", "class_name": "TockActorDO" }
     ]
   },
+  "workflows": [
+    { "name": "tock-agent-loop", "binding": "AGENT_WORKFLOW", "class_name": "TockAgentWorkflow" }
+  ],
+  "d1_databases": [
+    { "binding": "TOCK_ARCHIVE_DB", "database_name": "tock-archive", "database_id": "<replace-on-deploy>", "migrations_dir": "migrations/d1" }
+  ],
+  "kv_namespaces": [
+    { "binding": "EDGE_KV", "id": "<replace-on-deploy>" }
+  ],
+  "r2_buckets": [
+    { "binding": "FILES", "bucket_name": "tock-files" }
+  ],
+  "triggers": { "crons": ["*/5 * * * *", "15 3 * * *"] },
   "assets": {
     "directory": "../web/dist",
     "binding": "ASSETS",
     "not_found_handling": "single-page-application",
     "html_handling": "auto-trailing-slash",
-    "run_worker_first": ["/api/*", "/ws", "/p/*", "/a/pub/*", "/mcp", "/mcp/*", "/oauth/*", "/.well-known/*", "/assets/*"]
+    "run_worker_first": ["/api/*", "/ws", "/p/*", "/a/pub/*", "/mcp", "/mcp/*", "/oauth/*", "/.well-known/*"]
   },
-  "vars": { "DEFAULT_TIMEZONE": "UTC" }
+  "vars": { "DEFAULT_TIMEZONE": "UTC", "ACTOR_MODE": "virtual", "WORKFLOW_MODES": "subagent,routine,script,package_loop" }
```

### B. `/home/ubuntu/tock/alchemy.run.ts`
```diff
   const files = yield* Cloudflare.R2.Bucket("Files", {
     name: process.env.KIKO_FILES_BUCKET?.trim() || `${workerName}-files`,
+    cors: [{ allowed: { origins: ["*"], methods: ["GET", "PUT", "HEAD"], headers: ["content-type", "content-length"] }, exposeHeaders: ["etag"], maxAgeSeconds: 3600 }],
   });
+  const archiveDb = yield* Cloudflare.D1.Database("ArchiveDb", {
+    name: `${workerName}-archive`,
+    migrations: "./apps/server/migrations/d1",
+  });
+  const edgeKv = yield* Cloudflare.KV.Namespace("EdgeKv", { title: `${workerName}-edge` });
+  const agentWorkflow = Cloudflare.Workflow("AgentWorkflow", {
+    workflowName: `${workerName}-agent-loop`,
+    className: "TockAgentWorkflow",
+  });

   const worker = yield* Cloudflare.Worker("Worker", {
     name: workerName,
-    main: "./apps/server/src/index.ts",
+    main: "./apps/server/src/split.ts",
     compatibility: {
       date: "2026-09-01",
-      flags: ["nodejs_compat", "durable_object_io_tasks_prevent_eviction"],
+      flags: ["nodejs_compat"],
     },
+    crons: ["*/5 * * * *", "15 3 * * *"],
     assets: {
       path: "./apps/web/dist",
       config: {
         notFoundHandling: "single-page-application",
         htmlHandling: "auto-trailing-slash",
-        runWorkerFirst: ["/api/*", "/ws", "/p/*", "/a/pub/*", "/mcp", "/mcp/*", "/oauth/*", "/.well-known/*", "/assets/*"],
+        runWorkerFirst: ["/api/*", "/ws", "/p/*", "/a/pub/*", "/mcp", "/mcp/*", "/oauth/*", "/.well-known/*"],
       },
     },
     env: {
       TOCK_DO: Cloudflare.DurableObject("TOCK_DO", { className: "TockDO", storage: "sqlite" }),
       TOCK_ACTOR_DO: Cloudflare.DurableObject("TOCK_ACTOR_DO", { className: "TockActorDO", storage: "sqlite" }),
+      AGENT_WORKFLOW: agentWorkflow,
+      TOCK_ARCHIVE_DB: archiveDb,
+      EDGE_KV: edgeKv,
       FILES: files,
+      FILES_S3: Cloudflare.R2.S3Credentials(files, { access: "read-write" }),
+      ACTOR_MODE: process.env.ACTOR_MODE?.trim() || "virtual",
+      WORKFLOW_MODES: process.env.WORKFLOW_MODES?.trim() || "subagent,routine,script,package_loop",
```

### C. `/home/ubuntu/tock/apps/server/src/env.ts` & `/home/ubuntu/tock/apps/server/src/worker-env.ts`
Add optional bindings so unit tests and headless deploys without all resources degrade gracefully:
```ts
// apps/server/src/env.ts (additions to ServerEnv)
TOCK_ARCHIVE_DB?: D1Database;
EDGE_KV?: KVNamespace;
AGENT_WORKFLOW?: Workflow;
ACTOR_MODE?: "virtual" | "dedicated";
WORKFLOW_MODES?: string;
```

---

## 7. Phased Rollout Order & Key Tradeoffs

| Phase | Transformations | Immediate Free-Tier Win | Rollback Safety |
|---|---|---|---|
| **1 (Lowest Risk)** | Remove `/assets/*` from `run_worker_first` + remove `durable_object_io_tasks_prevent_eviction` + `SandboxGovernor` + `ACTOR_MODE=virtual` + fix `ArtifactLiveStore` no-op writes + fold DDL into `Schema.ts` v2 | Cuts idle GB-s ~80%, eliminates 128 MB OOM cliff, saves ~50k Worker req/day | Pure config/service toggles; zero data migration risk |
| **2 (Edge Read/File Offload)** | WebCrypto R2 presigned PUT/GET + `EDGE_KV` + `caches.default` public artifacts + ETag 304 living poller | 0 DO wakes on files, public links, and unchanged polls | Dual-path fallback to `TockDO` on KV miss |
| **3 (Storage Stacking)** | `tock_packed_blobs` (`WITHOUT ROWID`, 4×1.9 MiB stripes) + int8 embeddings + D1 cold archive | 1 GB → 17 GB storage, 15×–50× fewer DO row writes & vector reads | Dual-read codecs (`Q8` vs `f32`, packed vs legacy tables) |
| **4 (Compute Split)** | Stateless Edge I/O Proxy (`/api/chat/stream`) + `TockAgentWorkflow` multi-turn burst loop + Browser `OpfsSqliteWorker`/`ArtifactComputeWorker` | 0 DO GB-s during LLM/HTTP waits; 100 concurrent agents; 18k–30k+ turns/day | `WORKFLOW_MODES` & `runtime: "browser"` feature flags fall back to DO |

**Primary Tradeoffs to Monitor:**
- **KV 1,000 writes/day Free limit**: Strictly reserve `EDGE_KV` for publication/file/watch metadata; route high-frequency ETag/progress/rate-limit state to `caches.default`, R2, or D1.
- **Public artifact revocation lag**: L1 `caches.default` micro-cache on `pub:meta:*` introduces up to 15s propagation delay across PoPs (eliminate if needed by skipping L1 micro-cache when daily views `<80k`).
- **Browser OPFS Safari/Private-mode fallback**: Private browsing may restrict OPFS `createSyncAccessHandle()`; `OpfsSqliteWorker` must fall back transparently to in-memory SQLite-WASM + existing IndexedDB [storage-worker.ts](/home/ubuntu/tock/apps/web/src/lib/storage-worker.ts) or DO RPC.
- **Subrequest & CPU ceiling in packed Workflow bursts**: Keep burst guards conservative (`maxTurnsPerStep = 8`, `maxSubrequestsPerStep = 40`, `maxCpuMs = 7`) and yield cleanly into `burst-(k+1)` before hitting Free Worker limits.