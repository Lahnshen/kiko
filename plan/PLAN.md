# Tock Artifacts — Implementation Plan

Concrete build plan companion to [artifacts.md](./artifacts.md).

---

## 1. Locked decisions (non-negotiable)

| Area | Decision |
| --- | --- |
| **Runtime stack** | **Preact** (`preact`, `preact/hooks`), **Preact Signals** (`@preact/signals`), **HTM** (`htm`), **`@ui-sdk/web`**, **`motion/mini`**, **CSS transitions** (Yuki v3 tokens). |
| **Authoring model** | **Flexibility by default.** No structured JSON schema mode or locked-down dual-mode renderer. Every artifact is plain composable ES module code. |
| **UI component policy** | **Zero custom Tock UI components.** No custom HTML buttons, no `@tock/ui` wrapper kit, no bespoke control re-implementations. Agents use `@ui-sdk/web` and Preact directly and maximally, with Yuki v3 CSS styling `@ui-sdk/web` parts/states and base tokens. |
| **Verification** | **No Playwright, headless browser, screenshot or multi-turn agent verification.** Only lightweight save-time static checks (syntax, allowed pinned imports, manifest/slots/grants, path/size bounds) + runtime error boundary + instant rollback to the previous working revision. |
| **Host boundary** | React stays the host app (`apps/web-react`). Preact + `@ui-sdk/web` runs strictly inside the isolated artifact sandbox. No per-artifact `npm install` or build server in v1. |

---

## 2. Authoring surface exposed to agents

The pinned static runtime exposes an import map (or pre-bundled ESM entrypoints) with **zero custom UI wrappers**:

```js
// Full Preact + Signals + HTM (unblocked)
import { h, render, Fragment, createContext } from "preact"
import { useState, useEffect, useRef, useMemo, useCallback, useContext } from "preact/hooks"
import { signal, computed, effect, batch, useSignal, useComputed } from "@preact/signals"
import htm from "htm"
// Convenience pre-bound helper (htm.bind(h)) so agents don't repeat boilerplate
import { html } from "@tock/runtime"

// Full @ui-sdk/web custom elements (pre-registered before mount, or granularly importable)
// Agents compose <ui-button>, <ui-dialog>, <ui-tabs>, <ui-select>, <ui-popover>,
// <ui-combobox>, <ui-switch>, <ui-slider>, <ui-tooltip>, <ui-menu>, etc. directly in HTM.

// Motion Mini (direct, unblocked)
import { animate, stagger } from "motion/mini"

// Platform bridge ONLY (data, state, actions, lifecycle — zero UI components)
import { context, data, state, actions, files, host } from "@tock/artifacts"
```

### What Tock supplies automatically in the sandbox bootstrap
1. **Mount & cleanup:** Imports the artifact's `default` export (`export default function App()`), mounts into `#root` inside a Preact error boundary, and runs cleanup on unmount/reload.
2. **`@ui-sdk/web` registration:** Registers the `@ui-sdk/web` custom elements before first mount so Preact custom-element property/event interop works cleanly.
3. **Yuki v3 theme CSS:** Injects Yuki v3 design tokens (`Lighter` / `Moss`, `Dusk` accent, typography, spacing, radii, `--yk-dur-*`, `--yk-ease-*`, `prefers-reduced-motion`) and a clean stylesheet styling `@ui-sdk/web` parts/states. Transparent root in chat/split; Yuki ground in standalone links.
4. **Bridge transport:** Single-use `MessageChannel` handshake bound to frame instance + revision + viewer session.

---

## 3. Target repository layout

| Package / App | Responsibility |
| --- | --- |
| `packages/protocol/src/artifacts/` | Shared Effect/Zod schemas: artifact manifest, revision metadata, patch ops, save-time validation errors, host↔sandbox bridge protocol messages, WS artifact events, publication/projection types. |
| `packages/artifact-runtime/` *(new)* | Self-hosted versioned sandbox bundle: Preact, `@preact/signals`, `htm`, `@ui-sdk/web`, `motion/mini`, Yuki v3 `@ui-sdk/web` CSS stylesheet (derived from `apps/web-react/src/tokens.css`), bootstrap entry, error boundary, `@tock/artifacts` client bridge, and generated machine-readable export/element manifest for agent prompts. |
| `apps/server/src/artifacts/` | Durable Object SQLite tables (`artifacts`, `artifact_revisions`, `artifact_blobs`, `artifact_state`, `artifact_datasets`, `artifact_bindings`, `artifact_events`, `artifact_publications`, `artifact_library`), R2/SQLite blob staging, lightweight save validator, agent tools (`artifact_create`, `artifact_read`, `artifact_patch`, `artifact_list`, `artifact_restore`), routine/webhook adapters, WS topics. |
| `apps/web-react/src/artifacts/` | Host React integration: `ArtifactFrame` (sandbox iframe + `MessageChannel` host bridge), inline chat card, resizable split pane, full-page route `/a/$artifactId`, revision history & rollback drawer, freshness popover, share/publish modal, sidebar pins & search. |
| `apps/control-plane/` | Publication registry (`artifacts.kiko.works/<pub>` → verified owner backend handle), fragment-secret → short-lived viewer session exchange, static sandbox shell serving on an independent cookie-free origin. |

---

## 4. Phased execution plan

### Phase 0 — Runtime & sandbox feasibility spike
**Goal:** Prove the exact runtime stack works cleanly under strict sandbox + CSP before wiring backend persistence or UI chrome.

- [ ] Create `packages/artifact-runtime` and build pinned ESM assets:
  - `preact`, `preact/hooks`, `@preact/signals`, `htm`, `@ui-sdk/web`, `motion/mini`
  - Yuki v3 semantic tokens + `@ui-sdk/web` part/state CSS derived from [tokens.css](../apps/web-react/src/tokens.css)
  - Thin bootstrap mounting `export default function App()` with error boundary and `MessageChannel` handshake
- [ ] Verify opaque-origin `<iframe sandbox="allow-scripts">` + strict CSP (`default-src 'none'`, pinned module assets, no ambient `fetch`, `no-referrer`):
  - Confirm `@ui-sdk/web` custom element registration, popovers/dialogs/portals, keyboard navigation, focus scopes, style injection / constructed stylesheets and `prefers-reduced-motion` under CSP
  - Confirm Preact + Signals + HTM custom-element interop (object props + lowercase non-bubbling `@ui-sdk/web` events + cleanup)
  - Confirm `motion/mini` animations and CSS transitions cancel/cleanup properly on unmount
- [ ] Build the spike acceptance fixture directly in Preact + Signals + HTM + `@ui-sdk/web`:
  - Filter popover + two synchronized views + partially edited row
  - Measure cold open time, bundle size, press response, and verify focus + dirty-draft preservation across state patches and layout move
- [ ] Check Cloudflare environment constraints in a disposable test:
  - No-R2 SQLite storage path vs R2 blob path
  - Independent cookie-free execution origin & CSP headers
  - Cloudflare Artifacts Git binding availability (defer mirroring if unavailable; never block Phase 1)

**Exit gate:** Working local sandbox harness running the fixture with zero custom Tock UI components, passing CSP/focus/interop checks, and recorded bundle/boot measurements.

---

### Phase 1 — Private vertical slice
**Goal:** End-to-end private artifacts in Tock — create, inspect, patch, persist state, open in chat / split / full page, recover from errors, and keep older chats working untouched.

- [ ] **Protocol (`packages/protocol/src/artifacts/`):**
  - Manifest schema (`entry`, `files`, `runtimeVersion`, `title`, `layout`, `permissions`)
  - Bridge RPC schemas (`context`, `state.get/patch`, `ready`, `resize`, `reportError`)
  - Structured save-time validation error schema
- [ ] **Storage & save pipeline (`apps/server/src/artifacts/`):**
  - SQLite DO tables for `artifacts`, `artifact_revisions`, `artifact_blobs`, `artifact_state`, `artifact_library`
  - Content-addressed blob staging (SQLite fallback when `FILES` R2 binding is absent, R2 when present)
  - Lightweight non-browser save validator:
    - Parse JS/ESM syntax
    - Verify all imports resolve to either artifact-local relative files or the pinned runtime import map (reject unresolved bare specifiers / dynamic external URLs)
    - Verify default export exists on entry file
    - Validate manifest schema, path safety (no traversal), file/byte budgets and declared permissions
  - Atomic revision commit (CAS on expected head) — failed saves never overwrite the active head
- [ ] **Agent tools (`apps/server/src/runtime/tools/`):**
  - `artifact_discover` (returns pinned runtime exports, `@ui-sdk/web` element catalog & concise usage examples, Yuki CSS tokens)
  - `artifact_create`, `artifact_read` (file ranges), `artifact_patch` (targeted edits/creates/deletes/renames against base revision), `artifact_restore`, `artifact_list`
  - One-way promotion helper from existing inline HTML / legacy visuals / workspace files into a new artifact (preserving provenance)
- [ ] **Host UI (`apps/web-react/src/artifacts/`):**
  - `ArtifactFrame`: opaque sandbox iframe, `MessageChannel` handshake, theme/resize sync, error boundary fallback with one-click "Restore previous revision" and host stop button
  - Chat inline preview card (compact preview + title, opens in split pane on desktop / full page on mobile; static preview when offscreen so inactive entries run zero timers)
  - Split pane + dedicated `/a/$artifactId` route (preserving one live runtime instance across inline ↔ split ↔ full-screen moves)
  - Revision history drawer (diff + restore), search, export (ZIP/files), and delete/recover
  - Extend backup export/import ([backup-export.ts](../apps/server/src/files/backup-export.ts)) to cover artifacts

**Exit gate:** User asks Tock for an interactive multi-file tool built with Preact + Signals + HTM + `@ui-sdk/web` → persists personal state → patches layout without losing state → reloads `/a/<id>` directly → breaks a draft and gets clean save validation or instant rollback → opens from another device. Existing chats and `/p/` visual links remain unaffected.

---

### Phase 2 — Branded links, projections & source portability
**Goal:** Safe, explicit sharing (`artifacts.kiko.works`) with frozen projections first, plus opt-in source portability.

- [ ] **Publication model & control-plane resolver:**
  - `artifact_publications` table (pinned revision, explicit field projection, audience, hashed bearer secret, expiry, revocation epoch)
  - Control-plane route `artifacts.kiko.works/<pub>#<secret>` and `/v/<release>`
  - Fragment-secret → short-lived scoped viewer session exchange (strip fragment from browser history, redact logs, generic unavailable page for invalid/revoked links)
  - Separate registrable cookie-free execution origin for sandboxed viewer frames
- [ ] **Frozen copy publishing (default):**
  - Projection picker + "Preview as anonymous viewer" using the actual serialized projection bytes
  - Expiry, secret rotation, immediate revoke, access history, opt-in download/remix switch
- [ ] **Source portability:**
  - Source ZIP export + optional Cloudflare Artifacts Git mirror (opt-in per artifact, recorded sync state, divergence detection; Git failures never block Tock saves)

**Exit gate:** Open a frozen link signed out on mobile, verify zero unprojected private fields in network payloads, verify subsequent private edits cannot alter the frozen link, and verify revoke immediately blocks new loads.

---

### Phase 3 — Living artifacts (live data, routines & webhooks)
**Goal:** "Keep this updated" — provider-independent datasets, webhooks, routines and live patches without default model calls.

- [ ] **Datasets & bindings (`apps/server/src/artifacts/`):**
  - `artifact_datasets`, `artifact_bindings`, `artifact_events` (monotonic sequence + idempotency/dedupe keys)
  - Extend [routine-execute.ts](../apps/server/src/automation/routine-execute.ts) and [Webhooks.ts](../apps/server/src/automation/Webhooks.ts) with artifact dataset targets
  - Pure DJS transform runner (explicit selected input fields → validated output schema; host validates and commits; bad payloads quarantined while retaining last good snapshot)
- [ ] **Live delivery & freshness UX:**
  - Typed artifact WS topics on [StreamHub.ts](../apps/server/src/do/StreamHub.ts) (snapshot + sequence + small patches + gap replay; subscribe only while visible)
  - `@tock/artifacts` `data.read()` / `data.subscribe()` bridge methods
  - Freshness indicator popover (sources, last success, last attempt, next run, pause/resume, retry, "Explain this change" on demand)
  - Live publication mode (explicit opt-in after projection tests; added private fields never flow through automatically; viewer cannot trigger owner queries)

**Exit gate:** Release-board acceptance scenario passes — duplicate/stale/malformed webhooks handled idempotently, dirty local user edits preserved during live patches, zero model calls on routine updates, optional single agent wake on blocked-state transition.

---

### Phase 4 — Workbench, scoped actions & optional packs
**Goal:** Turn artifacts into daily workspace tools with safe actions and richer editing.

- [ ] Sidebar pins, recents and command-palette search (open full screen without loading chat)
- [ ] Named server commands (`actions.invoke(name, args, requestId)`) with host-owned approval UI and durable receipts
- [ ] Select-to-edit (attach stable semantic/record IDs + bounded context to an agent edit prompt) and revision-anchored comments
- [ ] Fork/remix without copying owner credentials or grants
- [ ] Optional pinned third-party packs (e.g. charts, diagrams, math, code viewer) loaded lazily — never hand-rolled custom UI

**Exit gate:** User pins a living artifact, safely approves one scoped host action, revokes access, and remixes without leaking credentials.

---

### Phase 5 — Scale & advanced workloads (measured only)
Add only when real usage justifies the complexity and cost:
- Dedicated per-artifact DOs for hot public fan-out
- Resumable large asset uploads
- Offline draft queues (never caching sensitive shared payloads in public service workers)
- Isolated external executor for heavy builds/transforms

---

## 5. Remaining open decisions

1. **Sharing priority:** Start Phase 2 with anonymous frozen links (recommended), or pull authenticated private invites forward first?
2. **Offline-owner links:** Should `artifacts.kiko.works` always resolve to the owner's Cloudflare backend (recommended for v1), or do we also need a Tock-hosted frozen fallback if an owner disconnects Cloudflare?
3. **Visual & Yuki CSS handoff:** Visual direction and `plan/yuki-ui-sdk.css` are handled in parallel by design and dropped cleanly into `packages/artifact-runtime/` without blocking engineering phases.
