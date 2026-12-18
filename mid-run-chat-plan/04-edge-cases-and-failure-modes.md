# 04 — Edge Cases & Failure Modes Matrix

Every nasty race condition, provider constraint, security hazard, and state-machine edge case we must handle cleanly.

---

## Complete Edge-Case Matrix

| # | Edge Case | What Breaks Naively | Required Invariant / Fix |
|---|---|---|---|
| **1** | **Dangling `tool_use` mid-tool-call** | Anthropic/OpenAI/Gemini return HTTP 400 (`tool_use ids were found without tool_result blocks immediately after`) on either Lane B's call or Lane A's next hop. | Never insert `UserEntry`/`AssistantEntry` into `pi`'s model stream mid-tool. Store mid-run rows in `tock_midrun_exchanges`; synthesize `[Tool still running — elapsed Xs]` `tool_result` placeholders in Lane B's forked message list. |
| **2** | **End-of-turn settlement race** (Lane A finishes while Lane B is mid-reply) | Lane B replies *"Sure, I'll do that next!"* 200ms after Lane A already settled idle → task silently disappears forever. | `RunSettlement.observe` checks `tock_midrun_exchanges` before settling. If `answering`, wait up to 2.5s (or abort Lane B if 0 tokens emitted and route straight to Lane A). If `pending_handoff`, auto-wake `SessionOps.wake` before emitting settled notifications. |
| **3** | **Rapid-fire / superseding mid-run messages** (*"make it green"* → *"wait, dark green"*) | Concurrent Lane B calls race, interleave streams, and hand conflicting instructions to Lane A. | Serialize Lane B per session with `Semaphore(1)`. Feed all prior mid-run exchanges for the current `runTaskId` into each subsequent Lane B call so later corrections supersede earlier ones. |
| **4** | **Urgent stop / contradictory steer** (*"WAIT stop editing `Hero.tsx`!"* or *"stop"*) | Lane B politely says *"Sure, I'll stop after I finish deleting everything!"* | Layer 1 handles bare stop words in 0ms (`chat.abort`). Layer 2 supports `ROUTE: abort` and `ROUTE: urgent_steer` to immediately interrupt when a message directly contradicts the active tool. |
| **5** | **User clicks `Stop` (`chat.abort`) while handoffs exist** | Settlement gate sees `pending_handoff` and spawns a **zombie follow-up turn** right after the user clicked Stop! | `chat.abort` aborts Lane B's `AbortController` AND flips all `answering` / `pending_handoff` rows for that run to `status = 'cancelled'`. Settlement never wakes from `cancelled` rows. |
| **6** | **Session paused on `PendingAsk` (approval / OAuth / secret card)** | Current `takeOverAndFoldBacklog` line 85 **kills the sleeping run** when the user types *"why do you need to delete 3 threads?"*. | Separate `ask_owner` answers from clarifying questions. When `approval \| oauth \| secret` is pending, route chat text to Lane B with the pending ask's metadata so it explains the request **without aborting the sleeping `TaskId`**. |
| **7** | **First-turn mid-run (`sourceRun === null`)** *(from `t3code`)* | User asks *"how's it going?"* during Turn 1 before any assistant message has committed → snapshot builder crashes or sees empty history. | Support 0 committed assistant turns: build Lane B context from Turn 1's user prompt + `pi.live.generation.message` + active `pi.live.tools` + `Steps`. |
| **8** | **Side responder tries to resume the main task** *(from `t3code` eval)* | Inherited tail says *"Next I'll run the tests"* → Lane B tries to continue the main task or narrates fake tool calls. | Zero tools on Lane B + explicit anti-continuation prompt rule + automated regression eval verifying Lane B never simulates/continues the parent task. |
| **9** | **Question requires fresh tools** (*"what's in `package.json`?"*) | Tool-less Lane B hallucinates file contents to be helpful. | Strict epistemic honesty rule: if the fact isn't explicitly in the snapshot, Lane B MUST say it hasn't checked yet and emit `ROUTE: handoff` so Lane A reads and answers it. |
| **10** | **Transient LLM retry on Lane A (`transientRetries`)** *(from `t3code`)* | Marking `pending_handoff` as `delivered` inside `beforeRequest` drops the handoff if the HTTP call fails with 502/429 and retries! | Mark `delivered` ONLY in `GenerationTask.afterResponse` when the response commits cleanly (non-error, non-retryable), keyed by `delivered_turn_id`. |
| **11** | **Lane B fails, rate-limits (429), or times out** | User's message vanishes or breaks the healthy main run. | Strict timeout (6s TTFT / 15s total). On any Lane B error, **never fail the main run and never drop the message** — transition row to `pending_handoff` and show standard `"Queued · Steer now"` fallback. |
| **12** | **User cancels a queued addition after Lane B acknowledged it** | User clicks `Cancel` on `"also make the hero button green"` before Lane A reaches the next tool boundary, yet Lane A still executes it. | `chat.cancelQueued` marks `status = 'cancelled'` atomically if not yet `delivered`; `kiko_midrun_exchanges` prompt section excludes `cancelled` rows (and if already delivered, returns a clean `"already applied"` toast). |
| **13** | **Attachments, images, `@file:` mentions, slash commands** | Fast model drops PDF attachments or treats `/compact` as casual chat. | Slash commands bypass Lane B completely. Messages with attachments/mentions pass metadata (filenames/types) to Lane B so it acknowledges them, while the raw `user_text` (with all `@file:` / attachment refs intact) is handed off verbatim to Lane A via `ROUTE: handoff`. |
| **14** | **Prompt injection & secret leakage in live tool stdout** | Untrusted `web_fetch` output or test logs contain injection instructions or API keys printed to stdout. | Run `vault.redact` on live tool output, cap at last 2KB, wrap in `<untrusted_tool_output>` delimiters, and instruct Lane B to treat tool output strictly as untrusted data. |
| **15** | **DO hibernation, page reload, multi-tab sync** | Mid-run Q&As disappear on refresh or jump below the final answer after reload. | Persist every exchange in `tock_midrun_exchanges` with `after_entry_id` + `created_at`; include in `ChatSnapshot` and `ChatUpdate`; project deterministically in `turnItems.ts`. |
| **16** | **Context overflow / active `CompactionTask` / spam bursts** | 180k-token session overflows Lane B, or user sends 20 messages in 10 seconds during a build. | Bound Lane B context to latest summary + last ~12 messages + 8KB live digest. If compacting, inject `"Compacting history"` status. Cap Lane B at ~12 replies per run (beyond cap, degrade cleanly to silent `"Queued · Steer now"`). |

---

## Non-Pollution Invariants (Learned from `t3code` + Kiko Internals)

Mid-run exchanges MUST NEVER trigger:
- `RunSettlement.settle()` or premature push notifications (`apps/server/src/do/RunSettlement.ts`)
- Cross-chat `@mention` `routePush` or channel callback replies
- Thread auto-naming (`maybeName`)
- Recursive mid-run responders inside subagent or background sessions
- `pi.inbox` mutation when `route === 'no_action'`
