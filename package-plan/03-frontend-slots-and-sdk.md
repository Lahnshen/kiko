# 03 — Frontend Kernel, Two-Stage Boot, UI Slots & Two-Tier Trust

This document details how `apps/web-react` evolves into a `dsh`-inspired **Frontend Kernel + UI Slot Registry** where users can replace *any* part of the UI (chat bubbles → streamed prose, custom sidebar, themes, icons, fonts, settings) and add live, interactive, agent-aware overlays (like a clickable floating Pomodoro timer or live browser panel) with **zero reload**.

---

## 1. Two-Stage Browser Boot (Borrowed from `dsh-client-modules`)

To guarantee that a broken package can never prevent Tock from loading, the browser boots in two clean stages:

```mermaid
flowchart TD
    START["Browser opens app.kiko.works"] --> SAFE_Q{"URL has ?safe=1\nor recent boot crash?"}
    SAFE_Q -->|"Yes"| SAFE_BOOT["Stage 1 (Safe Mode)\nBoot Frontend Kernel + In-Box UI Packages ONLY\nShow Recovery Banner (Disable / Rollback Packages)"]
    SAFE_Q -->|"No"| S1["Stage 1: Boot Frontend Kernel\n(Clerk Auth, WS Connection, Router, Query Store,\nRegister In-Box Slot Defaults)"]
    S1 --> FETCH["Receive Resolved Package Manifest\n(from TockDO over initial WS boot payload)"]
    FETCH --> SKIN["Apply Layer 1-4 Declarative Skins\n(CSS custom properties, fonts, icon map — 0 JS)"]
    SKIN --> S2["Stage 2: Load Enabled Client Packages\n(Lazy ESM import via /api/packages/pkg/:id/:ver/ui.js\nwith browser Import Map for @tock/sdk + UI libs)"]
    S2 --> MOUNT["Mount Outlets\n(Exclusive Winners + Additive Slots)\nEvery slot wrapped in PackageErrorBoundary"]
    MOUNT --> LIVE["Live WS Subscription (packages.changed)\nToggle / Update -> Mount, Unmount, or Swap in < 100 ms"]
```

- **Crash Loop Protection:** Before entering Stage 2, the kernel writes a short-lived `sessionStorage` boot marker (`tock_booting_packages`). If an uncaught error crashes the shell before Stage 2 settles, the next load automatically offers **Safe Mode (`?safe=1`)** so the user is never locked out.

---

## 2. Complete UI Slot Inventory (Exclusive vs. Additive)

Every major region in `apps/web-react/src/shell/AppShell.tsx`, `LeftSidebar.tsx`, `ThreadScreen.tsx`, `SettingsDialog.tsx`, and `CommandPalette.tsx` renders through a `<SlotOutlet name="..." />` primitive:

### Exclusive Slots (1 Active Winner — Swappable & Replaceable)

| Slot Name | Default In-Box Package | What Replacing It Unlocks |
|---|---|---|
| `chat.transcript` | `@tock/chat-transcript` | Replace entire thread scroll/layout (e.g., terminal view, canvas/branching chat, doc view) |
| `chat.message` | `@tock/chat-bubbles` | Swap chat bubbles for minimalist streamed prose, compact IRC style, or split user/AI columns |
| `chat.composer` | `@tock/chat-composer` | Custom prompt input, voice-first composer, Vim-mode input |
| `chrome.sidebar` | `@tock/sidebar` | Minimalist rail, coworker-centric team sidebar, tree-view workspace |
| `theme.tokens` | `@tock/theme-yuki` | Complete color/surface/radius skin (pure CSS variables, 0 JS) |
| `icons.pack` | `@tock/icons-hugeicons` | Swap icon pack (Lucide, Phosphor, Tabler, minimal ASCII) |
| `fonts.pack` | `@tock/fonts-default` | Swap UI & monospace fonts |

### Additive Slots (Multiple Packages Active Simultaneously)

| Slot Name | Mounted In | What Packages Add Here |
|---|---|---|
| `chrome.overlay` | `AppShell` root portal (z-indexed layer) | Persistent floating widgets (draggable **Pomodoro timer**, mini audio player, ambient status pill) — mirrors `dsh`'s `shell.overlay` |
| `sidebar.nav` | `LeftSidebar` navigation list | New full-page routes (`/p/<packageId>/*`, e.g., Anime Watchlist, CRM, Coworkers Hub) |
| `rightPanel.tab` | `ChatRightPanel` tabs | Side-by-side live tools (Live Browser viewer, SQLite inspector, live scratchpad) |
| `message.blockRenderer` | `ChatMarkdown` fence dispatcher | Custom fenced code blocks (` ```chord `, ` ```chess `, ` ```anime `) |
| `tool.callView` | Transcript tool card renderer | Rich custom UI for specific tool calls (mirrors `dsh`'s `tool.call.toolview`) |
| `composer.action` | `Composer` toolbar | Quick buttons, slash commands, attachment sources |
| `settings.section` | `SettingsDialog` nav | Auto-generated settings form (from `settingsSchema`) or custom settings tab |
| `commandPalette.action` | `CommandPalette` (`Cmd+K`) | Custom global actions & keyboard shortcuts |

---

## 3. Two-Tier Trust & Execution Model

Packages choose the lightest execution tier that fits their job:

```mermaid
flowchart LR
    PKG["Client Package"] --> T0{"Kind / Trust?"}
    T0 -->|"1. Declarative Skin\n(theme / icons / fonts /\nJSON settings)"| D0["Zero JS Execution\nValidated CSS Variables +\nSVG Map + Schema Form\n(100% Safe, Instant)"]
    T0 -->|"2. Sandboxed UI\n(default for marketplace\npanels, pages, widgets)"| D1["artifact-runtime Iframe\nStrict CSP + Preact/@tock/ui\nTyped postMessage Bridge\n(No DOM / Cookie Access)"]
    T0 -->|"3. Native ESM Slot\n(replacing chat.message,\nchrome.overlay, sidebar)"| D2["In-Realm ESM Module\nShared @tock/sdk + React/Preact\nPackageErrorBoundary + Auto-Fallback\nExplicit 'Full UI Access' Badge"]
```

- **Why keep both Sandboxed and Native tiers:**
  - **Sandboxed (`artifact-runtime`)** is ideal for standalone pages, right-panel apps, and community widgets — zero risk to host cookies/DOM, reuses `packages/artifact-runtime` verbatim.
  - **Native ESM** is what makes replacing `chat.message` (zero iframe jank across 100 scrolling messages!) and rendering a crisp draggable `chrome.overlay` Pomodoro pill feel indistinguishable from first-party Tock. Every native slot sits inside a `<PackageErrorBoundary>` that catches throws, displays a one-line recovery pill, and renders the In-Box fallback immediately.

---

## 4. The `@tock/sdk` Frontend Contract

Packages never import internal `~/state/*` or `~/components/*` paths. They import strictly from `@tock/sdk` (mapped via browser Import Map):

```ts
// Stable, semver-governed frontend SDK (tockApi ^1.0.0)
export interface TockClientSdk {
  // Core reactive read/write hooks (host-managed)
  useActiveThread(): { id: string; title: string; channelId: string } | null
  useMessages(threadId?: string): readonly TockMessage[]
  useStreamingState(threadId?: string): { busy: boolean; streamingText: string }
  sendMessage(text: string, opts?: { threadId?: string }): Promise<void>
  navigate(path: string): void
  toast(msg: string, kind?: "info" | "success" | "warning" | "error"): void

  // Package-scoped full-stack bridge (automatically bound to calling packageId)
  usePackageState<T>(scope?: "global" | "channel"): {
    value: T
    version: number
    patch: (next: Partial<T> | ((prev: T) => T)) => Promise<void>
  }
  usePackageSettings<T>(): T
  callServer<R = unknown>(action: string, args?: Record<string, unknown>): Promise<R>
  onServerEvent<E = unknown>(eventName: string, handler: (payload: E) => void): () => void

  // Shared UI tokens & primitives (re-exported so packages match active theme automatically)
  ui: TockUiPrimitives
  icons: TockIconResolver
}
```

- **Direct External Connections (No Forced Backend Hop):**
  If a frontend package needs direct WebRTC/WebSocket/HTTP access (e.g., a live browser noVNC stream, local `http://localhost:*` tool, or public CORS API), it declares `"connect": ["wss://..."]` in `permissions`. Once approved by the user, the iframe CSP / native permission guard allows direct browser connections without routing media frames through Cloudflare.

---

## 5. End-to-End Walkthrough: Clickable, Agent-Aware Pomodoro Timer

```mermaid
sequenceDiagram
    participant U as User (Screen)
    participant PILL as PomodoroPill (chrome.overlay)
    participant WS as Tock WebSocket
    participant DO as TockDO Kernel
    participant DJS as pomodoro/server.js (djs)
    participant LLM as Agent Turn

    Note over U,PILL: User clicks "Start 25m" on floating widget
    U->>PILL: Click Start ("Deep work")
    PILL->>WS: pkg.call("@alex/tock-pomodoro", "start", { minutes: 25, label: "Deep work" })
    WS->>DO: Dispatch server action
    DO->>DJS: start({ minutes: 25, label: "Deep work" })
    DJS->>DO: kernel.state.patch({ running: true, endsAt, label: "Deep work" })
    DJS->>DO: kernel.alarms.schedule("timer_complete", 1500)
    DO-->>WS: Broadcast package.state.changed
    WS-->>PILL: Live state update -> timer ticks on screen

    Note over U,LLM: 5 minutes later, user asks agent "what am I supposed to be doing?"
    U->>DO: chat.send("what am I supposed to be doing?")
    DO->>DJS: renderPromptContext(state)
    DJS-->>DO: "Active Pomodoro: 20m remaining on 'Deep work'"
    DO->>LLM: System prompt includes active Pomodoro line
    LLM-->>U: "You're 5 minutes into a 25m 'Deep work' sprint — 20 minutes left!"

    Note over U,LLM: User says "extend it by 10 mins"
    LLM->>DO: Tool call: pomodoro_extend({ minutes: 10 })
    DO->>DJS: extend({ minutes: 10 })
    DJS->>DO: kernel.state.patch({ endsAt: +10m }) + reschedule alarm
    DO-->>WS: Broadcast package.state.changed
    WS-->>PILL: Floating timer jumps +10:00 live on screen (0 reload)
```
