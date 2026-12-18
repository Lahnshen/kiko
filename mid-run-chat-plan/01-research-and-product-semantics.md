# 01 — Research & Product Semantics

## 1. What Claude Engineers Actually Shipped (Frame-by-Frame Video Analysis)

Inspecting the Claude Code Desktop recording frame-by-frame (`3840x2160`, 60fps, 14.6s) reveals that this feature is **not** merely `/btw` without a slash command. It combines instant read-only answers **and** non-interrupting task additions inside one unified inline transcript:

### Observed Timeline in the Video
- **Main task starts**: User asks *"add New arrivals to the homepage"*. Agent replies *"I'll run the full test suite first."* and kicks off `Running the full test suite >` (runs uninterrupted from `0:00` to `2:14`).
- **Mid-run message #1 (status check, `48s`)**:
  - User: *"how's it going?"*
  - Instant reply: *"Going well! Just running the tests first."*
- **Mid-run message #2 (task addition, `51s`)**:
  - User: *"also make the hero button green"*
  - Instant reply: *"Sure! I'll do that right after the new section."*
- **Mid-run message #3 (plan/scope question, `53s`)**:
  - User: *"does this change the nav?"*
  - Instant reply: *"No, just the homepage."*
- **Tool completes (`2m 14s`)**:
  - `Running the full test suite >` flips **in place** (above the 3 mid-run Q&As) to `Ran the full test suite >`.
  - Main agent resumes **below** the 3 mid-run Q&As: *"All tests pass. Starting on the section now."*
  - **Key contrast vs. "Before" side**:
    - *Before*: Claude had to answer all 3 queued messages in a lump after the tool finished (*"All tests pass. The nav stays the same, and I'll make the hero button green after the new section."*).
    - *Now*: Claude does **not** re-answer the nav question, does **not** awkwardly re-acknowledge the hero button request, **stays consistent** with what was already said, edits both `Home.tsx` and `Hero.tsx`, and finishes with *"New arrivals is in, and the hero button is green."*

### Observed UI Choreography
- Before mid-run chat: `[spinner] Running the full test suite 46s >`.
- After a mid-run message is sent: `Running the full test suite >` stays anchored in place (shimmering text, no spinner), while `[spinner] 48s` detaches to the **bottom** of the transcript below the mid-run Q&A.
- While a mid-run message is being handled, a subtle `Send now` escape hatch appears so the user can force-steer/interrupt if they want.
- No new tabs, no right panel, no floating modal, no separate `/btw` syntax required.

---

## 2. Comparison Across Three Approaches

| Dimension | Claude CLI `/btw` | `pingdotgg/t3code` Side Chat (`#26901`) | Claude Desktop Inline Mid-Run (Our Target) |
|---|---|---|---|
| **Trigger** | Explicit `/btw <q>` | Explicit `/side <q>`, `/btw <q>`, or right-panel `+` | Automatic — just type in the normal composer while busy |
| **UI Surface** | Dismissible overlay (ephemeral) | Hidden forked thread in right-panel tab with own composer | **Inline in main transcript — zero new UI design** |
| **Main Task Mutation** | Never (strictly read-only, dropped from history) | Manual **Bring back** button (disabled while parent runs) | Automatic real-time routing (`no_action` / `handoff` / `interrupt`) |
| **Tool Access** | Zero tools (`maxTurns: 1`) | Full agent (supervised first turn; shares worktree → disables parent file rewind) | Strictly **read-only / zero mutating tools** |
| **Live Parent State** | Snapshot via `CacheSafeParams` | Static fork point + 8KB in-progress digest + `t3_thread_read` tool for fresh state | Fresh live snapshot (`pi.live` + `Steps` + stdout tail) on every mid-run send |
| **Best Use Case** | One-off lookup from session memory | Deep multi-turn tangent / "Ask about a passage" without polluting main history | Seamless mid-flight conversation, status checks, and adding constraints/tasks |

### Key Takeaways From `pingdotgg/t3code#26901` & Claude CLI `/btw`
1. **From Claude CLI `/btw`**:
   - Reusing the exact prompt prefix (`CacheSafeParams`: byte-identical `systemPrompt` + `tools` + `thinkingConfig` + committed messages) gives huge cache hits — **but** changing `tools` or `thinkingConfig` on Anthropic immediately busts the cache.
2. **From `pingdotgg/t3code#26901` (12 rounds of review + behavioral evals)**:
   - **Autoregressive task-continuation trap**: When a side context ends with *"Next I'll run the full test suite"*, models instinctively try to resume/execute the main task instead of just answering the user's question (`evals/mcp-tool-use/cases/side-chats.ndjson`).
   - **First-turn mid-run (`sourceRun === null`)**: A user can send a mid-run question during Turn 1 before *any* prior turn has completed — context must work from the in-progress run digest alone (capped at ~8KB).
   - **No native fork of a running session**: Neither Claude, OpenCode, nor Pi supports natively forking an actively executing session — portable context snapshots are mandatory.
   - **Carry-forward durability**: Pending context handoffs must survive transient failures, retries, and cancelled runs rather than vanishing on first dispatch attempt.
   - **Zero lineage pollution**: Mid-run side calls must never trigger thread auto-naming, push notifications, PR-watch updates, or recursive side chats inside subagents.

---

## 3. Product Contract for Kiko / Tock

### Goals
1. **Zero-friction default**: Typing in the composer while Kiko is working answers immediately without interrupting active tools.
2. **Zero new UI design**: Reuse `UserMessageBubble`, `AssistantMessageBubble`, `QueueStrip` (`Steer now` / `Cancel`), and the existing live activity row.
3. **One unified persona**: Mid-run replies speak in the same concise first-person voice (*"Going well! Just running the tests first."*), never *"I am a separate side bot checking on the main agent."*
4. **Full fidelity**: Never drop a promised task addition, never re-answer an already-answered question, and never corrupt the transcript on reload or reconnect.
5. **Always escapable**: Explicit `Steer now` / `Stop` always overrides automatic routing immediately.

### Non-Goals (For v1)
- Building a separate split-pane `/side` thread UI (can be added later on top of the exact same live-snapshot engine if desired).
- Giving the mid-run responder write/shell/MCP tools (strictly tool-free in v1 for sub-second latency and zero workspace race conditions).
- Running mid-run replies on automated background triggers (routines, webhooks, inter-channel handoffs).
