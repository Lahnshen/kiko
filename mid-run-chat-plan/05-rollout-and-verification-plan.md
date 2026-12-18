# 05 — Rollout, Verification Plan & Open Thoughts

## 1. Phased Rollout Plan

Each phase is shippable, testable, and behind a feature flag (`midRunRepliesEnabled`) so we can verify every invariant before turning it on globally.

### Phase 1 — Schema, Protocol & Non-Interrupting Gate
- Add `tock_midrun_exchanges` table to DO SQLite.
- Add `MidRunExchange`, `ChatSnapshot.midrun`, `ChatUpdate.midrun`, and `ChatStreaming.midrunId` in `packages/protocol`.
- Gate `takeOverAndFoldBacklog` in `apps/server/src/do/handlers/chat-session.ts` so busy interactive sends no longer call `endRun(session)` when `midRunRepliesEnabled` is on.
- **Verification**: Existing `chat.send`, `chat.steer`, `chat.abort`, and `ask.answer` test suites remain 100% green.

### Phase 2 — `MidRunResponder` (Lane B) + Live Snapshot Builder
- Implement `apps/server/src/do/MidRunResponder.ts` with:
  - Per-session `Semaphore(1)` + `AbortController` tracking.
  - `buildMidRunSnapshot` (dangling `tool_use` patcher, first-turn support, 8KB live digest, `PendingAsk` awareness, `vault.redact`, `<untrusted_tool_output>` wrapping).
  - Prefix-streamed `ROUTE:` parser (`no_action | handoff | urgent_steer | abort`) over `backgroundModel` (`streamSimple`).
  - Dual-stream broadcasting via `StreamHub` (`midrunId`) + graceful timeout/error fallback to `pending_handoff`.
- **Verification**: Unit tests for snapshot construction across all 4 wire formats (zero dangling `tool_use`), prefix parser edge cases (chunked across packets, malformed header fallback), and timeout fallback.

### Phase 3 — Atomic Handoff into `PiHarness`, `edge-loop.ts` & `RunSettlement`
- Add `kiko_midrun_exchanges` prompt section in `apps/server/src/runtime/tools/prompts.ts` + retry-safe `afterResponse` delivery marking.
- Add settlement safety net in `apps/server/src/do/RunSettlement.ts` (2.5s `answering` grace wait + auto-wake on undelivered `handoff`).
- Wire `pendingMidRun` return payload in `apps/server/src/do/edge-lease.ts` and injection into `apps/server/src/edge/edge-loop.ts`.
- Wire `chat.abort` and `chat.cancelQueued` to cancel active/pending mid-run rows cleanly.
- **Verification**: Deterministic concurrency tests for all race conditions (see Section 2).

### Phase 4 — Client State & Timeline Projection (Zero New UI Design)
- Update `packages/client/src/state/chat.ts` to maintain `midrun` + `midrunStreaming` separately from main `streaming`.
- Update `packages/client/src/tock/turnItems.ts` and `apps/web/src/chat/transcript/projection.ts` to anchor mid-run bubbles at `afterEntryId` and keep the live working indicator pinned at the bottom of `CommittedList`.
- Wire `QueueStrip` / `Steer now` / `Cancel` for `answering` and `pending_handoff` exchanges.
- **Verification**: Snapshot/projection tests proving live-streamed ordering === post-reload ordering; verify scroll-follow / `ScrollPill` doesn't jump when scrolled up.

### Phase 5 — Behavioral Evals & Soak Testing
- Add real-model behavioral evals (inspired by `t3code`'s `side-chats.ndjson`) verifying:
  1. Status question (`"how's it going?"`) → `ROUTE: no_action`, accurate live tool mention, main agent does NOT repeat answer.
  2. Task addition (`"also make the hero button green"`) → `ROUTE: handoff`, concise ack, main agent executes it without re-acknowledging.
  3. Unknown fact (`"what's in package.json?"`) → `ROUTE: handoff`, honest *"haven't checked yet"*, zero hallucination.
  4. Anti-continuation trap (inherited tail says *"Next I'll run tests"*) → Lane B answers question ONLY, does not simulate running tests.
  5. Approval pause (`"why are you deleting those?"`) → Lane B explains from pending ask metadata, approval card stays alive and functional.
  6. Urgent contradiction (`"WAIT wrong file, use Banner.tsx!"`) → `ROUTE: urgent_steer`.

---

## 2. Concurrency & Race-Condition Test Matrix

| Test Scenario | Expected Assertion |
|---|---|
| Send mid-run msg while `ToolTask` is blocked; inspect Lane B payload | Every open `toolCall` has a synthetic `toolResult` immediately following it; HTTP 400 impossible |
| Main run finishes 50ms *before* Lane B emits `ROUTE: handoff` | Settlement waits up to 2.5s, sees `handoff`, wakes follow-up turn; task is NOT dropped |
| Main run finishes 50ms *before* Lane B emits `ROUTE: no_action` | Settlement completes normally; ZERO extra main LLM turn spawned |
| User clicks `Stop` while Lane B is streaming + 2 `pending_handoff` rows exist | Lane B aborted immediately; all rows marked `cancelled`; ZERO zombie turns wake |
| 3 rapid messages sent within 200ms (`"green"` → `"actually dark green"` → `"does this touch nav?"`) | Serialized via `Semaphore(1)`; zero overlapping stream chunks; final handoff preserves full sequence |
| Lane A hits transient 502 retry on the hop that reads `<mid_run_exchanges>` | Rows stay `pending_handoff` until non-error commit; retried hop still receives the handoff |
| Client disconnects mid-Lane-B-stream and reconnects / reloads page | `ChatSnapshot.midrun` restores exact bubbles in identical chronological slot |
| Lane B times out after 6s TTFT | Main run unaffected; message moves to `pending_handoff` and appears in `QueueStrip` |
| Duplicate `chat.send` with identical `operationId` (WS retry) | Deduplicated by SQLite primary key; Lane B runs exactly once |
| Automated `kiko.routine` or `kiko.handoff` arrives during busy run | Bypasses Lane B completely; queues via `pi.inbox` |

---

## 3. My Engineering Thoughts & Open Tradeoffs

1. **Keep the default 100% invisible (no mode picker)**:
   - Adding a toggle like `[Ask | Queue | Steer]` on the composer creates cognitive load and ruins the magic. The whole reason Claude's video resonated so strongly is that you just **talk to your agent while it works** and it does the right thing. Keep `Steer now` + `Cancel` as quiet escape hatches for the ~5% of cases where the user wants to override routing.
2. **Start with Fast-Model (`backgroundModel`), add Cache-Safe Fork only if needed**:
   - Getting sub-500ms TTFT is the #1 factor that makes mid-run replies feel alive. A cache-safe fork on a reasoning model with `thinking: high` feels sluggish (3–8s). Fast model + bounded 8KB live digest works uniformly across every provider Kiko supports on Day 1. We can measure recall gaps from real usage before adding provider-specific `CacheSafeParams` complexity.
3. **Verbatim handoff > summarized directives**:
   - Earlier drafts considered having Lane B emit a separate `<directive>...</directive>` summary tag. Passing the verbatim `(user, side_reply)` pairs with just the 3-way `ROUTE:` signal (`no_action | handoff | interrupt`) is **simpler, faster to parse, and lossless** — and avoids an entire class of paraphrasing bugs (e.g., Lane B accidentally dropping a flag or filename).
4. **The shared `buildMidRunSnapshot` pays double dividends**:
   - If Kiko ever wants a traditional `t3code`-style `/side` right-panel tangent later (e.g., *"Ask about this passage"*), 80% of the hard work (portable busy-parent snapshot, first-turn digest, secret redaction, rolled-back filtering) is already built and battle-tested here.
5. **Biggest real-world risk to watch during dogfooding**:
   - **Tone & over-promising**: Fast small models (Haiku / Flash) sometimes get overly chatty or say *"Done, I've updated the hero button!"* when they only queued it. Keep Lane B's system prompt razor-sharp with 4–5 few-shot examples showing the exact tense (*"Sure! I'll do that right after the tests finish"* — future tense, 1 sentence, never claiming an action is already done).
