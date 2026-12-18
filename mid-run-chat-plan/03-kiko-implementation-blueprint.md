# 03 — Kiko / Tock Implementation Blueprint

Exact file-by-file plan mapped onto Kiko's current Durable Object, protocol, edge-loop, and React client architecture.

---

## 1. Durable Storage (DO SQLite)

Add a durable table initialized alongside existing DO tables (survives Cloudflare DO hibernation, evictions, page reloads, and multi-tab reconnects):

```sql
CREATE TABLE IF NOT EXISTS tock_midrun_exchanges (
  id TEXT PRIMARY KEY,              -- client operationId (natural idempotency key!)
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  run_task_id TEXT NOT NULL,        -- active pi.live.run.taskId or edge leaseId
  after_entry_id TEXT,              -- last committed EntryRecord.id at send time (chronological UI anchor)
  user_text TEXT NOT NULL,          -- raw user text (preserves @file: mentions, quotes, etc.)
  reply_text TEXT,                  -- final streamed Lane B reply (stripped of ROUTE header)
  route TEXT,                       -- 'no_action' | 'handoff' | 'urgent_steer' | 'abort'
  status TEXT NOT NULL,             -- 'answering' | 'answered' | 'pending_handoff' | 'delivered' | 'steered' | 'cancelled' | 'failed'
  delivered_turn_id TEXT,           -- consuming turn/entry id for retry-safe idempotency
  created_at INTEGER NOT NULL,
  replied_at INTEGER,
  delivered_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_midrun_session_run
  ON tock_midrun_exchanges (session_id, run_task_id, created_at);

CREATE INDEX IF NOT EXISTS idx_midrun_session_pending
  ON tock_midrun_exchanges (session_id, status, created_at);
```

- **Idempotency**: Keying `id = operationId` guarantees WebSocket retries / reconnects never create duplicate exchanges or double-run Lane B.
- **Retention**: Keep recent exchanges with the thread's history (e.g., prune alongside `ChatLog` or keep per-session cap) so reloading a completed thread preserves the exact chronological mid-run Q&A.

---

## 2. Protocol & Dual-Stream Separation

### Files
- `packages/protocol/src/schema.ts`
- `packages/protocol/src/chat.ts`
- `apps/server/src/do/streamhub-cache.ts`
- `apps/server/src/do/StreamHub.ts`
- `packages/client/src/state/chat.ts`

### Schema Changes
1. Add `MidRunExchange` schema in `packages/protocol/src/schema.ts`:
   ```ts
   export const MidRunRoute = Schema.Literals(["no_action", "handoff", "urgent_steer", "abort"])
   export const MidRunStatus = Schema.Literals([
     "answering",
     "answered",
     "pending_handoff",
     "delivered",
     "steered",
     "cancelled",
     "failed",
   ])
   export const MidRunExchange = Open({
     id: Schema.String,
     runTaskId: Schema.String,
     afterEntryId: LenientOptional(Schema.String),
     userText: Schema.String,
     replyText: LenientOptional(Schema.String),
     route: LenientOptional(MidRunRoute),
     status: MidRunStatus,
     createdAt: Schema.Number,
     repliedAt: LenientOptional(Schema.Number),
   })
   ```
2. Extend `ChatSnapshot` and `ChatUpdate` in `packages/protocol/src/chat.ts` with:
   ```ts
   midrun: LenientOptional(LenientArray(MidRunExchange)),
   ```
3. **Critical — Dual-Stream Separation on `ChatStreaming`**:
   Currently `ChatStreaming` only has one `message` per thread (`streamhub-cache.ts` tracks one `streamingEmitted` per `threadId`). If Lane A and Lane B stream tokens simultaneously, they will overwrite each other.
   - Add `midrunId: Schema.optional(Schema.String)` to `ChatStreaming` (when absent → main run stream; when present → side-responder stream for exchange `midrunId`).
   - In `packages/client/src/state/chat.ts`, store `midrunStreaming: Readonly<Record<string, AssistantMessage>>` separately from main `streaming`, and clear `midrunStreaming[id]` as soon as the committed `MidRunExchange` arrives in `ChatUpdate` or `ChatSnapshot`.

---

## 3. Server Changes (Durable Object + Edge Loop)

### A. Remove the Hard-Interrupt Default (`apps/server/src/do/handlers/chat-session.ts`)
Currently lines 82–88 (`takeOverAndFoldBacklog`) unconditionally call `SessionOps.endRun(session)` when `live.run !== undefined || pendingAsk !== undefined || state.runningSessions.has(session)`.

**Change**:
- Gate behind a feature flag / setting (`midRunRepliesEnabled`, default on once rolled out).
- In `chat.send` (`apps/server/src/do/handlers/chat.ts`):
  1. Check Layer 1 deterministic gate (idle? `answeredAsk`? slash command? explicit `forceSteer`? bare stop word?).
  2. Check if the session is actively busy (`live.run !== undefined || state.runningSessions.has(session) || activeEdgeLease !== undefined`) OR paused on a non-question `PendingAsk` (`approval | oauth | secret`).
  3. If busy and eligible for mid-run reply:
     - **Do NOT call `endRun(session)`**.
     - Call `MidRunResponder.handleMessage({ session, threadId, operationId, text, afterEntryId, runTaskId })`.
     - Return `{ ok: true, operationId, mode: "midrun" }` immediately so the client settles its optimistic local send without hanging.
- Keep `chat.steer` (`Steer now` button) and `chat.cancelQueued` (`Cancel` button) wired to also support cancelling/steering a `tock_midrun_exchanges` row by `operationId`!

### B. New Service: `apps/server/src/do/MidRunResponder.ts`
An Effect service layered into `DoInstance` with:
1. **Per-session serialization**: `Map<string, Effect.Semaphore>` (`Semaphore(1)`) so rapid-fire messages in one session never race or interleave streams.
2. **Burst coalescing**: If 2+ messages arrive while an earlier Lane B call is still running, wait for the semaphore; if multiple are queued behind it, handle them in order (with updated prior-exchanges context) or coalesce within a 150ms window.
3. **Per-session active `AbortController` map**: Tracked so `chat.abort` or `chat.steer` immediately aborts any in-flight Lane B stream.
4. **Live Snapshot Builder (`buildMidRunSnapshot`)**:
   - Reads committed conversation entries (bounded to latest compaction summary + last ~12 messages, stripping rolled-back/cancelled items).
   - **Dangling `tool_use` patcher**: Inspects the tail assistant message; for every `toolCall` block lacking a `toolResult`, appends a synthetic `toolResult` message:
     ```text
     [Tool still running — elapsed: 48s. Status: running.
     Latest output tail (untrusted):
     <untrusted_tool_output>...</untrusted_tool_output>]
     ```
   - Handles **Turn 1 (`committedEntries` has 0 assistant turns)**: builds context from the initial user message + `pi.live.generation.message` (if streaming) + running tool slots.
   - Reads `Steps` elapsed times, `pi.live.tools` status/output (capped at 2KB, redacted via `vault.redact`), active `PendingAsk` metadata (if paused on approval/OAuth/secret), and channel policy summary (`allowedMcp`, read-only mode) so Lane B never promises forbidden actions.
   - Appends prior `tock_midrun_exchanges` for this `runTaskId`.
5. **Streaming Execution**:
   - Resolves fast model via existing `SessionOps` `backgroundModel` helper (`models.registry.streamSimple`).
   - Hard timeouts: **6s first-byte timeout, 15s total timeout**.
   - Parses `ROUTE:` line 1, streams body chunks to `StreamHub.broadcastMidRunStreaming(threadId, exchangeId, msg)` coalesced on the existing 50ms window.
   - On completion: updates SQLite row (`reply_text`, `route`, `status = route === 'handoff' ? 'pending_handoff' : 'answered'`, `replied_at`), broadcasts durable `ChatUpdate` with updated `midrun` array.
   - On `ROUTE: abort`: delegates to `chat.abort` handler.
   - On `ROUTE: urgent_steer`: delegates to `chat.steer` handler.
   - **Graceful fallback on error/timeout**: Marks row `status = 'pending_handoff'` (never loses the user's message!), clears mid-run stream, and falls back to showing `"Queued · Steer now"` so Lane A still executes it!

### C. Handoff Injection into `PiHarness` (Lane A)
1. **Dynamic Prompt Section + Tool-Batch Boundary (`apps/server/src/runtime/tools/prompts.ts`)**:
   - Add a high-priority `PromptSection` (`kiko_midrun_exchanges`) rendered before every `GenerationTask` call.
   - Whenever `tock_midrun_exchanges` has rows for `(session_id, run_task_id)` with `status IN ('answered', 'pending_handoff')` and `delivered_turn_id IS NULL`:
     - Render the `<mid_run_exchanges>` XML block (verbatim user + side reply + route tag).
   - **Retry-safe delivery**: Do NOT mark rows `delivered` inside `beforeRequest`! Mark them `delivered` (with `delivered_turn_id`) inside a `GenerationTask.afterResponse` hook (only when `message.stopReason !== "error"` and not retryable) — so if a transient 502/429 triggers `transientRetries` (`apps/server/src/runtime/resilience.ts`), the handoff is automatically re-sent on retry!
2. **Settlement Safety Net (`apps/server/src/do/RunSettlement.ts`)**:
   - Inside `RunSettlement.observe`, when a run transitions from busy → idle (`!busy`):
     1. If any exchange for `(session, runTaskId)` is still `status = 'answering'`:
        - Wait up to **2.5s** for Lane B to finish classifying (or abort Lane B if 0 tokens streamed and submit directly to Lane A).
     2. Check for any remaining rows with `status = 'pending_handoff'`:
        - If found AND the run was NOT aborted by the user:
          - Do **NOT** emit final settled notifications / `routePush` yet.
          - Atomically mark those rows queued for continuation and invoke `SessionOps.wake(session, ...)` with the `<mid_run_exchanges>` continuation prompt so Lane A fulfills them immediately!
        - If only `route = 'no_action'` rows exist: settle normally with zero extra LLM calls.

### D. Handoff Injection into Stateless Edge Loop (`apps/server/src/edge/edge-loop.ts` & `apps/server/src/do/edge-lease.ts`)
- Track `activeEdgeLease` (`leaseId`, `currentHop`, `runningTools`, `startedAt`) in DO state when `acquireTurnLease` / `executeDoToolBatch` runs.
- Include `pendingMidRun?: readonly MidRunExchange[]` in the JSON response of `executeDoToolBatch` and `commitTurnSlice`.
- In `edge-loop.ts`, if `executeDoToolBatch` returns `pendingMidRun`, inject `<mid_run_exchanges>` into the next hop's prompt in `buildNextRequest`.
- If the edge turn already finished its last hop when `commitTurnSlice` runs and `pending_handoff` rows exist, the DO immediately wakes a follow-up turn via `SessionOps.wake`.

### E. Clean Abort & Cancellation (`apps/server/src/do/handlers/chat.ts`)
In `chat.abort`:
- Call `MidRunResponder.abortSession(session)` (aborts in-flight Lane B `AbortController`, marks `'answering'` and `'pending_handoff'` rows as `'cancelled'`).
- Broadcast updated `midrun` state so UI clears any spinning mid-run reply immediately.

---

## 4. Client / UI Changes (Zero New UI Design)

### Files
- `packages/client/src/state/chat.ts`
- `packages/client/src/tock/turnItems.ts`
- `apps/web/src/chat/transcript/projection.ts`
- `apps/web/src/chat/transcript/CommittedList.tsx`
- `apps/web/src/chat/composer/QueueStrip.tsx`

### Changes
1. **State (`packages/client/src/state/chat.ts`)**:
   - Store `midrun: readonly MidRunExchange[]` and `midrunStreaming: Readonly<Record<string, AssistantMessage>>`.
   - Settle `localSends` when `operationId` appears in `midrun` (same `operationId`-keyed settlement discipline as `packages/client/src/tock/pending.ts` — never count messages!).
2. **Timeline Projection (`turnItems.ts` + `projection.ts`)**:
   - Anchor each `MidRunExchange` immediately after the entry/turn-item matching `afterEntryId` (or after the currently active tool row if `afterEntryId` is the assistant message that launched that tool).
   - Render each exchange using existing `UserMessageBubble` + existing `AssistantMessageBubble` (`isStreaming = status === 'answering'`).
   - **Detached live working indicator**: When `isWorking === true` and one or more mid-run exchanges appear *after* the active tool row:
     - Keep the running tool row anchored at its original slot (shimmering label, no inline spinner).
     - Render the existing live working/elapsed indicator row as the **very last row** of `CommittedList` below the mid-run Q&A.
3. **Escape Hatch (`QueueStrip.tsx` / bubble action)**:
   - Surface `Steer now` and `Cancel` for any exchange in `status === 'answering' | 'pending_handoff'` (reusing existing `steerQueued` / `cancelQueued` RPCs).
   - Clear the action cleanly once `status === 'answered'` (`no_action`) or `status === 'delivered'`.
