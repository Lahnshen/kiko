# 02 — Backend Kernel, `djs` Sandbox, Swappable Agent Loops & Generic Actors

This document explains how Tock's existing Durable Object (`apps/server/src/do/index.ts`) splits into a **tiny Kernel + In-Box Packages**, how external backend packages run safely within Cloudflare's **10 ms Free Tier CPU limit**, and how users can swap the entire agentic architecture (`PiHarness` default vs `x.ai/bot` planner-critic vs `fayazara/coworkers` multi-agent actors).

---

## 1. Refactoring `TockDO` Into Kernel + In-Box Packages

Today, `apps/server/src/do/index.ts` installs built-in extensions statically inside `Harness.open` (`createKikoExtension`, `createBackendAccessExtension`, `createArtifactsExtension`, `createFitImagesExtension`, `createWebFetchExtension`).

We refactor this into two clean tiers:

```mermaid
flowchart TB
    subgraph KERNEL["Tock Backend Kernel (Immutable per Tock Release)"]
        AUTH["Auth, WS Hibernation & StreamHub"]
        SQL["DO SQLite + R2 Blobs + Vault"]
        SCHED["Scheduler / Alarms & Webhook Ingress"]
        LLM["Model Registry & Native Streaming LLM Proxy"]
        PM["PackageRuntime & Layer Resolver"]
        ACT["Generic Actor Router (env.TOCK_ACTOR_DO)"]
    end

    subgraph INBOX["In-Box Backend Packages (Toggleable / Replaceable)"]
        P_LOOP["@tock/agent-pi\n(Exclusive: agent.loop)"]
        P_MEM["@tock/memory\n(Hybrid recall + compaction)"]
        P_ROUT["@tock/routines\n(Schedules + watches + morning brief)"]
        P_ART["@tock/artifacts\n(Living artifacts + server actions)"]
        P_FILES["@tock/files\n(Workspace + doc writers + downloads)"]
        P_MCP["@tock/mcp\n(Generic MCP hub + FTS5 discovery)"]
        P_MAIL["@tock/email\n(Inbound/outbound MIME)"]
        P_WEB["@tock/webfetch\n(HTTP fetch + link previews)"]
        P_SUB["@tock/subagents\n(Background subagent runs)"]
    end

    subgraph EXT["Out-of-Tree / Creator Backend Packages (djs WASM)"]
        U_POMO["@alex/tock-pomodoro\n(tools + promptContext + state + alarm)"]
        U_COW["@community/coworkers-engine\n(Exclusive: agent.loop + TockActorDO)"]
        U_XAI["@community/society-of-mind\n(Exclusive: agent.loop planner/critic)"]
        U_BR["@someone/browser-adapter\n(tools + external browser WS/API)"]
    end

    PM --> INBOX
    PM --> EXT
    INBOX --> KERNEL
    EXT --> KERNEL
```

### How Toggling Built-Ins Works With Zero Restart
Instead of registering static extensions once in `PiHarness`, `TockDO` installs **one dynamic `PackageHostExtension`** into `PiHarness` (or routes the turn through the active `agent.loop` winner):
- On every turn, `PackageRuntime` reads the cached resolved profile (invalidated immediately on any patch/toggle write):
  - **Tools:** Only exposes tools from enabled In-Box + external packages (plus lazy FTS5 tool discovery when total tool count exceeds threshold).
  - **Prompt sections:** Calls `renderPromptContext` only for enabled packages (each capped by `maxChars`).
  - **Hooks:** Evaluates native JS declarative `when` matchers first; only invokes enabled matching hooks.
  - **Alarms & Webhooks:** Checks `isEnabled(packageId)` before dispatching; disabled packages drop incoming triggers cleanly without running code.

---

## 2. The `@tock/kernel` Runtime Contract

Backend packages never import Tock internals. Inside `djs` (and inside In-Box packages), they receive a capability-gated `kernel` object matching their manifest's `permissions`:

| Capability | Exposed API (`kernel.*`) | Permission Required | Notes |
|---|---|---|---|
| **Synced State** | `state.get(scope?)`, `state.patch(value, expectedVersion?)` | `storage: "own"` | Automatically broadcasts delta over WS to frontend `pkg.useState()` |
| **Own SQLite** | `db.sql(query, params)`, `db.migrate(steps)` | `storage: "own"` | Table names rewritten & isolated to `plg_<hash>_*` |
| **Blobs & Cache** | `blobs.put/get/list/delete`, `cache.get/set` | `storage: "own"` | Uses DO SQLite or R2 (`env.FILES`) transparently |
| **Tools** | `tools.list()`, `tools.call(name, args)` | `tools` or `mcp` | Can compose built-in, MCP, or other package tools |
| **LLM Streaming** | `llm.stream(messages, opts)`, `llm.complete(messages, opts)` | `llm: true` | **Runs HTTP streaming in native V8** (0 QuickJS CPU while tokens stream) |
| **Alarms** | `alarms.schedule(name, delayOrCron, payload)`, `alarms.cancel(id)` | `alarms: true` | Backed by existing `Scheduler` in `TockDO` |
| **Notifications** | `notify(title, body, urgency)` | `notify: true` | Reuses existing Web Push + in-app toast bus |
| **Vault** | `vault.get(key)`, `vault.requestSecret(key, label)` | `vault: ["<key>"]` | Strictly scoped to `pkg:<id>:<key>` |
| **Outbound HTTP** | `fetch(url, init)` | `fetch: ["*"]` or host allowlist | Respects user-granted domains & `Guards` subrequest cap |
| **Actors** | `actors.spawn(id, pkgId, init)`, `actors.call(id, fn, args)`, `actors.list()`, `actors.destroy(id)` | `actors: true` | Routes to reusable `TockActorDO` instances |
| **Channel Stream** | `stream.emitText(delta)`, `stream.emitEvent(type, payload)` | Active `agent.loop` only | Streams tokens/tool cards live to connected chat clients |

---

## 3. Swappable Agent Loops & Generic `TockActorDO` (Multi-Agent `coworkers` / `x.ai/bot`)

Because LLM calls and tool calls are **I/O-bound** (not CPU-bound), an alternate `agent.loop` package can run cleanly inside `djs` on Cloudflare Free Tier while delegating actual token streaming and tool execution to native V8 host functions.

### Why `TockActorDO` Unlocks `fayazara/coworkers` on Cloudflare Free Tier
Cloudflare does not allow dynamic Durable Object class declarations at runtime. Instead, Tock ships **one extra generic SQLite DO class** in `wrangler.jsonc` / `alchemy.run.ts`: **`TockActorDO`**.

```mermaid
flowchart LR
    USER["Owner Chat / UI"] --> HUB["TockDO (Owner Kernel)\nActive agent.loop:\n@community/coworkers-engine"]
    HUB -->|"actors.call('coworker:maya', 'handleTask')"| A1["TockActorDO\nid: owner:pkg:coworker:maya\n(Own SQLite DB, Memory, Alarms, Tools)"]
    HUB -->|"actors.call('coworker:kai', 'handleTask')"| A2["TockActorDO\nid: owner:pkg:coworker:kai\n(Own SQLite DB, Memory, Alarms, Tools)"]
    HUB -->|"actors.call('coworker:ops', 'handleTask')"| A3["TockActorDO\nid: owner:pkg:coworker:ops\n(Own SQLite DB, Memory, Alarms, Tools)"]
    A1 -.->|"Optional external computer / browser MCP"| EXT1["User's External Sandbox / Browser"]
    A2 -.->|"Native V8 kernel.llm.stream()"| LLM["LLM Provider"]
    A1 -->|"Progress / Ask-Owner Event"| HUB
    HUB -->|"Live WS Stream"| USER
```

- **Zero Cloudflare DO migrations** whenever a user installs or uninstalls a multi-agent package.
- Each spawned actor (`coworker:maya`, `planner`, `critic`) gets its own isolated Durable Object, SQLite tables, alarms, and memory — all inside the user's **5 GB Free Tier DO SQLite allowance**.
- When an `agent.loop` package is switched back to `@tock/agent-pi`, existing conversation transcripts remain readable because the Kernel owns canonical conversation storage (`ConversationSqliteStorage`), while each loop emits standard stream events (`text_delta`, `tool_call`, `tool_result`, `ask_owner`, `done`).

---

## 4. Turn Execution Flow & 10 ms Free Tier CPU Guardrails

```mermaid
sequenceDiagram
    participant UI as Browser UI
    participant DO as TockDO Kernel (Native V8)
    participant MATCH as Native Matcher (0.05 ms)
    participant DJS as Warm djs Isolate (QuickJS WASM)
    participant LLM as LLM Provider (I/O)

    UI->>DO: chat.send (channelId, message)
    DO->>DO: Resolve active profile layer (cached in RAM)
    DO->>MATCH: Check beforeTurn hooks (declarative 'when')
    alt Hook matched
        MATCH->>DJS: Run matching hook (fuel cap: 300k)
        DJS-->>DO: Prompt additions / guard decision
    end
    DO->>DO: Assemble enabled tools + promptContext
    alt Active loop == @tock/agent-pi (In-Box)
        DO->>LLM: PiHarness native streaming turn
    else Active loop == External package (e.g. coworkers / society-of-mind)
        DO->>DJS: Invoke loop.onUserMessage(ctx)
        DJS->>DO: kernel.llm.stream(...) (I/O wait = 0 ms CPU)
        DO->>LLM: Stream HTTP in native V8
        LLM-->>DO: Token chunks
        DO-->>UI: Live WS deltas
        DJS->>DO: kernel.tools.call(name, args)
    end
    DO->>MATCH: Check beforeTool / afterTool hooks
    alt Tool hook matched
        MATCH->>DJS: Run hook (fuel cap: 200k)
        DJS-->>DO: Allow / rewrite / block
    end
    DO-->>UI: Turn settled
```

### Guardrails Against the 10 ms CPU Cap
1. **Declarative `when` matchers in native V8:** Every hook must declare a lightweight filter (e.g., `{ "tools": ["http_request", "mcp_call"] }` or `{ "channels": ["*"] }`). Non-matching hooks never touch `djs`.
2. **Warm `djs` isolate pool per DO wake:** Reuse a single compiled QuickJS WASM instance across hooks/tools in the same request (separate JS realm/context per package) instead of paying cold WASM instantiation per call.
3. **Strict fuel & memory caps:**
   - Hook invocation: `300_000` fuel (~1–2 ms max), 16 MiB memory.
   - Tool / Action / Loop step: `2_000_000` fuel, 32 MiB memory (same defaults already proven in `apps/server/src/runtime/Djs.ts`).
4. **Automatic Circuit-Breaker:**
   - Track consecutive failures / fuel-exceeded errors in `tock_packages.failure_count`.
   - At **3 consecutive faults** in a 5-minute window: auto-disable the failing package (or fall back to `@tock/agent-pi` if it was an `agent.loop`), record `last_error`, and push a non-blocking toast to the user with **"Inspect error / Rollback / Re-enable"**.

---

## 5. Future Gear-2 Upgrade Path: Native V8 Worker Composition (Optional, Still $0)

Because `apps/control-plane/src/Cloudflare.ts` already uploads multi-module ES Workers (`mainModule` + `modules[]`) directly to each user's Cloudflare account:
- Once `@tock/kernel` v1 is stable, an optional **Gear-2 Native Backend** mode can allow verified heavy backend packages to be composed into the user's Worker bundle (`[Tock Kernel modules] + [Native package modules] + [generated-registry.mjs]`) on install or Tock update (~3–6 s upload, automatic rollback on failed health probe, still $0 on Free Tier).
- **Important:** Packages authored against `@tock/kernel` work in **Gear 1 (`djs`)** on Day 1 without needing Gear 2, and gain zero-overhead native V8 speed automatically if Gear 2 (or Cloudflare Paid Dynamic Workers `worker_loaders`) is enabled later.
