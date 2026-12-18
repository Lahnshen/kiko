# 02 — Architecture & Decision Engine

## 1. Two-Lane Unified Agent Model

Treat the active session as **one agent with two coordinated execution lanes** connected by a durable SQLite handoff bridge:

```text
User sends message while session is BUSY
               │
               ▼
   ┌──────────────────────────────────────────────────────────┐
   │  LAYER 1: Deterministic Gate (0ms, zero LLM calls)       │
   │  - Idle session?              -> normal Lane A send      │
   │  - Explicit Steer / Stop?     -> chat.steer / chat.abort │
   │  - Slash cmd / automated msg? -> normal control / inbox  │
   │  - Pending ask_owner answer?  -> ask.answer              │
   │  - Bare "stop"/"cancel"?      -> immediate chat.abort    │
   └──────────────────────────┬───────────────────────────────┘
                              │ interactive human mid-run message
                              ▼
     Persist to `tock_midrun_exchanges` (status = 'answering', id = operationId)
     Broadcast user bubble immediately via StreamHub
                              │
                              ▼
   ┌──────────────────────────────────────────────────────────┐
   │  LAYER 2: Lane B — Fast Side-Responder                   │
   │  (per-session Semaphore(1); read-only; maxTurns = 1)     │
   │                                                          │
   │  Input:                                                  │
   │   - Bounded conversation history + synthetic in-flight   │
   │     tool_result placeholders (no dangling tool_use!)     │
   │   - Fresh live snapshot: pi.live tools, Steps elapsed,   │
   │     last 2KB redacted stdout tail, pending approval meta │
   │   - Prior mid-run exchanges from this run                │
   │                                                          │
   │  Single streaming LLM call:                              │
   │   Line 1 (~30ms): ROUTE: no_action | handoff |           │
   │                          urgent_steer | abort            │
   │   Lines 2..N:     Streamed verbatim to UI on dedicated   │
   │                   `midrun` streaming channel             │
   └──────────────────────────┬───────────────────────────────┘
                              │
        ┌─────────────────────┼──────────────────┬────────────────┐
        ▼                     ▼                  ▼                ▼
    no_action              handoff          urgent_steer        abort
 (status='answered',   (status='pending_   (trigger steer /   (chat.abort +
  no wake needed)       handoff')           interrupt now)     cancel all)
                              │
                              ▼
   ┌──────────────────────────────────────────────────────────┐
   │  LANE A: Main Agent Loop (PiHarness or Edge Loop)        │
   │  - Uninterrupted while current tool call executes        │
   │  - At NEXT safe boundary (after current tool_results     │
   │    commit, BEFORE next LLM call) OR at RunSettlement:    │
   │      Inject verbatim mid-run (user, side_reply) pairs    │
   │      framed as already-replied context + pending asks    │
   │      Mark rows 'delivered' ONLY once consuming turn      │
   │      commits (survives retries!)                         │
   └──────────────────────────────────────────────────────────┘
```

---

## 2. The 3-Layer Decision Pipeline

### Layer 1 — Deterministic Gate (0ms)
Plain code handles every non-ambiguous case before any model call:
1. **Session idle** → normal main send.
2. **Explicit force-steer (`chat.steer`) or abort (`chat.abort`)** → execute immediately.
3. **Slash commands** (`/compact`, `/clear`, plugin commands) → bypass Lane B; queue/execute on control path.
4. **Non-interactive traffic** (`background`, `kiko.handoff`, `kiko.routine`, `kiko.webhook`, `kiko.email`) → normal `pi.inbox` queueing; never generate conversational side replies.
5. **Open `ask_owner` question card** → route to existing `ask.answer` flow. *(Crucial distinction: if an `approval`, `oauth`, or `secret` card is open and the user types a clarifying question instead of clicking Approve/Deny, let it enter Layer 2 so Lane B can explain the pending action without aborting the waiting `TaskId`!)*
6. **Exact bare stop utterance** (`trim().toLowerCase()` matching `stop | cancel | abort | nevermind | never mind` with no trailing instruction) → immediate `chat.abort` (0ms).

### Layer 2 — Single-Call Prefix-Streamed Classification + Reply
Do **not** chain `[Classifier LLM] -> [Responder LLM]`. That doubles latency and burns an extra round-trip. Instead, emit a 1-line routing header at token 1, then stream the reply directly:

```text
ROUTE: handoff
Sure! I'll do that right after the new section.
```

```text
ROUTE: no_action
Going well! Just running the tests first.
```

- **Server stream parser**:
  - Buffers only until the first `\n` (~30ms, 3–4 tokens).
  - Parses `ROUTE: <mode>` (fallback to `handoff` if malformed — safe failure bias!).
  - If `ROUTE: abort`: immediately triggers `chat.abort`, cancels pending handoffs, streams/emits *"Stopped."*
  - If `ROUTE: urgent_steer`: triggers immediate steer/interrupt and streams acknowledgement.
  - Otherwise streams everything after the first `\n` directly to the browser on the `midrun` stream channel with zero buffering.

### Layer 3 — Asymmetric Calibration Rules (Handling Ambiguity)
The 4 route values have **asymmetric error costs**:
- **Worst error**: Classifying a task addition as `no_action` → user's request is silently dropped if the main run finishes next.
- **Second-worst error**: False positive on `abort` / `urgent_steer` → needlessly kills a 2-minute build or test run.
- **Mild error**: Classifying a gray-area note as `handoff` → main agent reads it once and continues.

Therefore, calibrate the Lane B prompt with strict, explicit decision rules:
1. **`no_action`**: Pure status or context questions whose exact answer is **already visible** in the snapshot (*"how's it going?"*, *"does this change the nav?"*, *"why did you pick Zod?"*).
2. **`handoff`**:
   - Any new requirement, constraint, or follow-up task (*"also make the hero button green"*, *"add tests after"*, *"don't forget dark mode"*).
   - **Epistemic honesty (`needs_tools`)**: Any question whose factual answer is **NOT** in the snapshot (*"what's in `package.json`?"*, *"is staging up?"*). Lane B must NEVER guess — it says *"I haven't checked `package.json` yet — I'll look right after the tests finish"* and outputs `ROUTE: handoff`.
   - Any message containing file attachments or `@file:` mentions (Lane B acknowledges receipt; raw attachment refs are preserved in the handoff).
3. **`urgent_steer`**: High bar — ONLY when the user explicitly asks to change direction *now* OR directly contradicts the specific tool/file currently running (*"WAIT wrong file, don't edit `Hero.tsx`!"*). When unsure between `urgent_steer` and `handoff`, pick `handoff` (the user always has 1-click `Steer now`).
4. **`abort`**: High bar — ONLY explicit abandonment of the active task (*"actually forget this whole thing, stop"*).
5. **Anti-continuation rule (learned from `t3code`)**: *"Answer only the user's new message in 1–3 concise sentences. NEVER attempt to continue, finish, or simulate executing the main agent's unfinished task or tools."*

---

## 3. Verbatim Handoff Protocol (Why Verbatim Beats Summarized `<directive>`)

Rather than having Lane B rewrite a lossy summary, inject the **exact verbatim `(user, side_reply)` pairs** into Lane A at the next safe boundary:

```xml
<mid_run_exchanges>
  <exchange route="no_action">
    <user>how's it going?</user>
    <your_instant_reply>Going well! Just running the tests first.</your_instant_reply>
  </exchange>
  <exchange route="handoff">
    <user>also make the hero button green</user>
    <your_instant_reply>Sure! I'll do that right after the new section.</your_instant_reply>
  </exchange>
  <exchange route="no_action">
    <user>does this change the nav?</user>
    <your_instant_reply>No, just the homepage.</your_instant_reply>
  </exchange>
  Instructions:
  - These messages arrived while your tool was running, and you already sent the instant replies above.
  - Do NOT re-answer items with route="no_action"; stay consistent with what you already told the user.
  - Carry out every item with route="handoff" without re-acknowledging it unless the plan or outcome changed.
</mid_run_exchanges>
```

**Why this is strictly better**:
- **Zero information loss**: Exact filenames, code snippets, hex colors, URLs, and `@file:` references survive untouched.
- **No split-brain**: Lane A sees what Lane B told the user (*"No, just the homepage"*), so Lane A won't contradict it.
- **Solves the end-of-turn race**: Because each exchange still carries `route="no_action" | "handoff"`, the settlement gate knows with 100% precision whether to wake Lane A if no more tool hops remain.

---

## 4. Latency, Cost & Prompt Caching Strategy

### Why Not Always Use Cache-Safe Fork (Claude CLI `/btw` Style)?
On Anthropic, `tools`, `system`, and `thinking` are all part of the prompt cache key:
- If the main run uses `thinkingLevel: "high"` or `"max"`, keeping `thinking` identical forces Lane B to burn reasoning tokens (3–10s latency — feels slow!).
- On Turn 1 (before the first LLM response finishes), the cache write isn't committed yet → a parallel fork cache-misses and double-bills full prefill.
- Kiko uses `@earendil-works/pi-ai` across Anthropic, OpenAI, Gemini, OpenRouter, etc., where cache-prefix rules vary per provider.

### Recommended Strategy: Hybrid (Fast-Model Default)
1. **Default — Dedicated Fast Model + Bounded Snapshot**:
   - Use Kiko's existing `backgroundModel` resolution (Haiku / Gemini Flash / GPT-4o-mini).
   - Send: short Lane B system prompt + latest compaction summary (if any) + last ~12 committed messages (patched for in-flight `tool_use`) + 8KB live run digest (`pi.live` + `Steps` + pending asks) + prior mid-run exchanges for this run.
   - Delivers **250–600ms TTFT** across every provider regardless of main model's thinking level, with near-zero cost (~4–12K input tokens).
2. **Optional Optimization — Cache-Safe Fork**:
   - Enable only when: provider is Anthropic/OpenAI, at least 1 prior hop in this run already completed (warm cache), AND main model `thinkingLevel` is `off | minimal | low`.
   - When active: reuse byte-identical `system`, `tools`, `thinking`, and committed prefix; append synthetic in-flight `tool_result` + trailing side-question wrapper at the tail; enforce `maxTurns = 1` and discard if the model emits any `tool_use` block.
