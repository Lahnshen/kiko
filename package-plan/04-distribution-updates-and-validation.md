# 04 — Distribution, Installers, Validation Pipeline, Updates & Creator Mode

This document defines how packages enter a user's Tock (Marketplace, `npm`, GitHub, Zip, or Creator Mode), how they are validated atomically before activation, how upstream Tock updates and third-party package updates propagate safely without forks, and how rollback & permissions work.

---

## 1. Unified Distribution Pipeline (No `pnpm` Needed on Cloudflare)

Every install source converges into **one pre-bundled archive format** (`package.json` + `dist/ui.js` + `dist/server.js` + optional CSS/assets) handled by a single installer inside `TockDO`:

```mermaid
flowchart LR
    S1["1. Tock Marketplace\n(GitHub-backed JSON Index\n+ Release Tarballs)"]
    S2["2. npm Registry\n(npm:@scope/pkg@ver\n-> registry.npmjs.org .tgz)"]
    S3["3. GitHub Repo / Release\n(github:owner/repo@tag\n-> Release Asset or Archive)"]
    S4["4. Local Upload\n(.zip / .tgz drag-and-drop)"]
    S5["5. Creator Mode\n(Agent writes TS/JSX ->\nBrowser sucrase/esbuild-wasm ->\nPre-bundled ESM)"]

    FETCH["Unified Package Fetcher\n(Verify SHA-256 + Size Caps)"]
    VAL["4-Stage Atomic Validator"]
    PERM{"Permissions\nApproved?"}
    COMMIT["Atomic SQLite Commit\n(tock_packages + tock_package_revisions\n+ Flatten Bundle Deps)"]
    LIVE["WS Broadcast: packages.changed\n(Live in < 100 ms, 0 reload)"]

    S1 --> FETCH
    S2 --> FETCH
    S3 --> FETCH
    S4 --> FETCH
    S5 --> VAL
    FETCH --> VAL
    VAL -->|"Errors"| REJ["Reject cleanly\n(Running version untouched)"]
    VAL -->|"Pass"| PERM
    PERM -->|"User approves\n(or Creator Mode own code)"| COMMIT
    COMMIT --> LIVE
```

### Why Supporting All 4 Sources Costs Almost Nothing
- **Marketplace:** A public GitHub repo (`tock-packages/registry`) containing `index.json` (served via CDN / R2, ~$0/mo). Authors open a PR pointing to their GitHub Release or npm package; automated CI validates the manifest, runs static checks, and computes SHA-256 digests.
- **npm without `pnpm`:** Fetching `https://registry.npmjs.org/<pkg>` returns `{ dist: { tarball, integrity } }`. `TockDO` downloads the `.tgz`, verifies integrity, and unpacks it directly inside the Worker — zero Node/CLI needed.
- **GitHub:** Reuses Tock's existing archive fetching & unzipping code (`apps/server/src/mcp/github-archive.ts` and `apps/server/src/files/zip.ts`).
- **Creator Mode:** Heavy TS/JSX bundling runs in the **user's browser** (`sucrase` or `esbuild-wasm`) so the Cloudflare Worker pays **0 ms CPU** for compilation and only receives plain, ready-to-run ESM.

---

## 2. 4-Stage Atomic Validation Pipeline

Nothing enters `tock_package_revisions` as active unless all four stages pass. Existing running versions are never mutated in place.

```mermaid
flowchart TD
    V1["Stage 1: Manifest & SemVer Gate\n- effect/Schema validates package.json + 'tock'\n- Check tock.apiVersion vs Host API SemVer\n- Validate tool parameter JSON Schemas\n- Validate settingsSchema + slot names + size caps"]
    V2["Stage 2: Static ESM & Asset Audit\n- Reuse artifact-esm-scan.ts / artifact-validator.ts\n- UI imports only allowed from @tock/sdk & pinned runtime map\n- Verify declared slot/tool/hook exports exist\n- CSS sanitization for Declarative Skins"]
    V3["Stage 3: Backend Sandbox Dry-Run (djs)\n- Compile & syntax-check dist/server.js in djs\n- Tiny fuel cap (200k), 8 MiB RAM, readOnly, 0 fetch\n- Verify declarative 'when' matchers on all hooks"]
    V4["Stage 4: Capability & Permission Diff\n- Compare requested permissions vs previously granted\n- Flag any newly added trust escalation\n  (e.g. sandboxed -> native, new vault/fetch/actors)"]
    OK["Atomic Pointer Swap\nprevious_version = active_version\nactive_version = new_version"]

    V1 --> V2 --> V3 --> V4 --> OK
```

---

## 3. Package Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> Discovered: Search / Paste Ref / Creator Prompt
    Discovered --> Validating: Fetch & Stage Bundle
    Validating --> Rejected: Schema / Static / djs Failure
    Rejected --> [*]
    Validating --> PendingApproval: New or Escalated Permissions
    Validating --> Active: Safe / Auto-Approved (Same Permissions)
    PendingApproval --> Active: Owner Approves
    PendingApproval --> Rejected: Owner Cancels

    Active --> Disabled: Owner Toggles OFF (<100ms, 0 reload)
    Disabled --> Active: Owner Toggles ON (<100ms, 0 reload)

    Active --> Degraded: 3 Consecutive Faults / Fuel Exhausted
    Degraded --> Active: Owner Fixes / Re-enables
    Degraded --> RolledBack: 1-Click Rollback to previous_version
    Active --> RolledBack: Owner Rolls Back Update
    RolledBack --> Active: Previous Version Restored

    Active --> Uninstalled: Owner Uninstalls (Atomic Cleanup)
    Disabled --> Uninstalled: Owner Uninstalls (Atomic Cleanup)
    Degraded --> Uninstalled: Owner Uninstalls (Atomic Cleanup)
    Uninstalled --> [*]
```

---

## 4. Update Propagation Flows

### A. Upstream Tock Release Update (In-Box Packages)

```mermaid
sequenceDiagram
    participant TOCK as Tock Upstream Release (v0.9)
    participant CP as Control Plane
    participant W as User's CF Worker (TockDO)
    participant UI as Browser (app.kiko.works)

    TOCK->>CP: Ship updated web assets + kiko-server.bundle
    CP->>W: Upload updated Worker bundle (In-Box packages updated)
    W->>W: Boot Kernel + Check installed packages' tock.apiVersion
    W->>W: Re-apply User Patch Layer (Layer 4) on top of new In-Box defaults
    Note over W: - Built-ins user kept (e.g. @tock/routines) -> UPGRADED<br/>- Built-ins user disabled (e.g. @tock/chat-bubbles) -> STAY DISABLED<br/>- External packages (e.g. @alex/tock-pomodoro) -> STAY ACTIVE
    W-->>UI: WS reconnect + packages.changed
    UI-->>UI: Incompatible package? Warn banner (never crash)
```

### B. Third-Party Package Update (Marketplace / npm / GitHub)

```mermaid
sequenceDiagram
    participant UI as Settings -> Packages
    participant DO as TockDO
    participant REG as Marketplace / npm / GitHub

    UI->>DO: packages.checkUpdates()
    DO->>REG: Fetch lightweight metadata JSON (~2 KB per pkg)
    REG-->>DO: Latest version + sha256 + manifest summary
    DO-->>UI: Badge: "@alex/tock-pomodoro 1.0.0 -> 1.1.0"

    alt autoUpdate == true AND patch/minor AND permissions unchanged
        DO->>REG: Fetch 1.1.0 tarball
        DO->>DO: Validate -> Atomic swap (keep 1.0.0 as previous_version)
        DO-->>UI: Toast: "Updated @alex/tock-pomodoro to 1.1.0 [Rollback]"
    else Major bump OR permissions expanded OR manual update
        UI-->>UI: Show changelog + permission diff card
        Note over UI: Owner clicks "Update"
        UI->>DO: packages.update("@alex/tock-pomodoro", "1.1.0")
        DO->>REG: Fetch 1.1.0 tarball
        DO->>DO: Validate -> Atomic swap (keep 1.0.0 as previous_version)
        DO-->>UI: WS packages.changed -> live swap in < 150 ms
    end
```

---

## 5. Creator Mode (Explicitly Deferred)

Creator Mode (in-browser TS/JSX compilation via `esbuild-wasm` + chat-driven live package authoring) is **deferred** for now so we keep the initial build focused, lean, and free of client-side bundler complexity. All packages in Phase 1 arrive pre-bundled via **Marketplace, `npm`, GitHub, or Zip/Tarball upload**. When Creator Mode is revisited later, it plugs cleanly into the exact same 4-stage validator and atomic SQLite commit path.

---

## 6. Security & Recovery Guarantees

1. **Permission Transparency, Never Silent Escalation:**
   - Every package lists its capabilities clearly (`storage`, `alarms`, `notify`, `fetch`, `connect`, `vault`, `actors`, `llm`, `mcp`, plus UI trust level: `declarative` / `sandboxed` / `native`).
   - Updates that add a new permission *always* require explicit owner confirmation.
2. **Least-Privilege Runtime Enforcement:**
   - The `kernel` object passed into `djs` only binds methods the package was granted; ungranted methods do not exist in its realm.
   - Vault keys and SQLite tables are hard-scoped per `package_id`.
3. **Unbrickable Recovery:**
   - **Frontend crash:** `<PackageErrorBoundary>` catches per-slot errors and restores the In-Box default immediately.
   - **Shell crash:** `?safe=1` boots Kernel + In-Box defaults only with a Package Recovery panel.
   - **Backend crash / CPU runaway:** Fuel cap + 3-fault circuit-breaker auto-disables the offending package (and falls back to `@tock/agent-pi` for broken loops).
   - **Bad update:** 1-click rollback restores `previous_version` immediately from local DO storage.
4. **Clean Reversible Uninstall:**
   - One transaction drops `plg_<hash>_*` SQLite tables, deletes `pkg:<id>:*` vault entries, cancels scheduled alarms, unregisters webhooks, removes UI slots, and cleans up orphaned bundle children.
