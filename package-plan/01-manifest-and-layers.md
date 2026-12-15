# 01 — Package Manifest, Bundles, Ordered Patch Layers & Data Schema

This document defines the canonical **Package** unit (deliberately named *Package* so it does not collide with Tock's existing Claude/Cursor-style skill/MCP plugins in `apps/server/src/mcp/Plugins.ts`), how packages compose via `dsh`-style layers, how versioning works, and the SQLite tables inside `TockDO`.

---

## 1. Unified Package Format (`package.json` + `"tock"`)

Every package — whether **In-Box (built-in)**, installed from **Marketplace / npm / GitHub**, or built live in **Creator Mode** — uses the exact same `package.json` structure with a `"tock"` manifest block.

A package can declare **any combination** of:
- **Skin only** (`theme`, `icons`, `fonts`) — pure declarative CSS/JSON, 0 JS
- **Frontend only** (`ui` entry + UI slots) — zero backend required
- **Backend only** (`server` entry + tools/hooks/loops/actors/webhooks/alarms) — zero UI required
- **Full-stack** (`ui` + `server` + shared reactive state)
- **Bundle / Meta-Package** (`includes` other packages + default layer patches)

```json
{
  "name": "@alex/tock-pomodoro",
  "version": "1.2.0",
  "description": "Draggable agent-aware Pomodoro timer",
  "license": "MIT",
  "tock": {
    "apiVersion": "^1.0.0",
    "kind": "package",
    "trust": "sandboxed",
    "entries": {
      "ui": "./dist/ui.js",
      "server": "./dist/server.js",
      "css": "./dist/theme.css"
    },
    "slots": {
      "additive": [
        { "slot": "chrome.overlay", "id": "pomodoro-pill", "export": "PomodoroPill" },
        { "slot": "settings.section", "id": "pomodoro-settings", "title": "Pomodoro" }
      ],
      "exclusive": []
    },
    "backend": {
      "tools": [
        {
          "name": "pomodoro_start",
          "description": "Start a focus timer visible on the user's screen",
          "parameters": {
            "type": "object",
            "properties": {
              "minutes": { "type": "number", "default": 25 },
              "label": { "type": "string" }
            }
          }
        },
        {
          "name": "pomodoro_stop",
          "description": "Stop or pause the active focus timer",
          "parameters": { "type": "object", "properties": {} }
        }
      ],
      "promptContext": { "export": "renderPromptContext", "maxChars": 400 },
      "hooks": [],
      "alarms": ["timer_complete"],
      "webhooks": [],
      "agentLoop": null
    },
    "state": {
      "schemaVersion": 1,
      "syncToClient": true,
      "default": { "running": false, "endsAt": null, "label": "" }
    },
    "settingsSchema": {
      "type": "object",
      "properties": {
        "defaultMinutes": { "type": "number", "default": 25, "title": "Default Sprint (min)" },
        "notifyAgentOnEnd": { "type": "boolean", "default": true, "title": "Wake agent when timer ends" }
      }
    },
    "permissions": {
      "storage": "own",
      "alarms": true,
      "notify": true,
      "fetch": [],
      "connect": [],
      "vault": [],
      "actors": false,
      "llm": false,
      "mcp": []
    }
  }
}
```

### Bundle / Meta-Package Manifest (`kind: "bundle"`)

Bundles compose multiple packages (and optionally other bundles) into a 1-click installable suite, just like `dsh.bundle`:

```json
{
  "name": "@community/coworkers-suite",
  "version": "1.0.0",
  "tock": {
    "apiVersion": "^1.0.0",
    "kind": "bundle",
    "includes": [
      "@community/coworkers-engine@^1.0.0",
      "@community/coworkers-sidebar@^1.0.0",
      "@community/browser-panel@^1.0.0",
      "@community/theme-studio@^1.0.0"
    ],
    "patch": {
      "disable": ["@tock/agent-pi"],
      "exclusiveSlots": {
        "agent.loop": "@community/coworkers-engine",
        "theme.tokens": "@community/theme-studio"
      },
      "config": {
        "@community/coworkers-engine": { "maxCoworkers": 5 }
      }
    }
  }
}
```

---

## 2. Ordered Layer Resolution (Zero-Fork Customization)

Borrowed directly from `dsh`'s stacked patch layers, Tock computes the effective runtime tree in deterministic order. **Later layers override earlier layers**, and overrides operate cleanly per-package / per-slot without mutating upstream code.

```mermaid
flowchart TD
    L1["Layer 1: In-Box Defaults\n(Shipped with Tock release:\n@tock/agent-pi, @tock/chat-bubbles, @tock/sidebar,\n@tock/memory, @tock/routines, @tock/theme-yuki, ...)"]
    L2["Layer 2: Installed Bundles (Flattened)\n(Ordered by user priority;\ncontributes child packages + bundle patch defaults)"]
    L3["Layer 3: Standalone External & Creator Packages\n(User-installed packages + live Creator Mode packages)"]
    L4["Layer 4: User Profile Patch Layer\n(Explicit enable/disable flags,\nexclusive slot winners, user config overrides)"]
    L5["Layer 5: Per-Channel / Per-Profile Overrides\n(Optional channel-scoped agent loop, tools, or UI mode)"]
    SAFE{"Safe Mode?\n(?safe=1 or crash recovery)"}
    RES["Resolved Runtime Graph\n(Active UI Slots + Active Tools/Hooks\n+ Exclusive Winners + Merged Configs)"]
    SAFE_RES["Safe Kernel Graph\n(Layer 1 In-Box Defaults ONLY)"]

    L1 --> L2 --> L3 --> L4 --> L5 --> SAFE
    SAFE -->|"No (normal)"| RES
    SAFE -->|"Yes"| SAFE_RES
```

### Bundle Flattening & Conflict Rules

To avoid deep `node_modules` trees and duplicate runtime instances:

```mermaid
flowchart LR
    B["Install Bundle A"] --> WALK["Traverse includes\n(max depth 4, cycle check)"]
    WALK --> DEDUP["Deduplicate by package_id\n(verify compatible SemVer range)"]
    DEDUP --> FLAT["Write flat rows into tock_packages\n+ edge rows into tock_package_deps"]
    FLAT --> APPLY["Apply Bundle A patch defaults\ninto Layer 2"]
    APPLY --> USER["User Layer 4 still wins!\n(User can disable 1 child inside Bundle A)"]
```

- **Individual control inside a bundle:** Installing `@community/coworkers-suite` installs all 4 sub-packages, yet the user can still flip `@community/theme-studio` OFF in Layer 4 without breaking the rest of the suite.
- **Clean uninstall (reference-counted):** Uninstalling Bundle A removes any child package whose `tock_package_deps` ref-count drops to `0` and wasn't explicitly pinned by the user.
- **Exclusive slot conflict rule:** If two packages both offer `chat.message`, the **latest layer** (or explicit Layer 4 winner in `tock_slot_assignments`) wins; the other stays installed and dormant, selectable from a 1-click dropdown in Settings → Packages.

---

## 3. Versioning Strategy (Three Independent Versions)

Borrowed from VS Code (`engines.vscode`) + Obsidian (`minAppVersion`):

| Version Field | Owner | Purpose & Compatibility Rule |
|---|---|---|
| `version` (`1.2.0`) | Package author | SemVer of the package itself. Users can pin exact (`1.2.0`) or track minor/patch (`^1.2.0`). |
| `tock.apiVersion` (`^1.0.0`) | Tock team | SemVer of `@tock/sdk` + `@tock/kernel`. Minor bumps (`1.0 → 1.1`) are strictly additive (never break packages). Major bumps (`2.0`) pre-warn users which installed packages are incompatible before upgrading. |
| `tock.state.schemaVersion` (`1`) | Package author | Drives idempotent migrations on the package's own `plg_<id>_*` SQLite tables via `kernel.storage.migrate()`. |

---

## 4. Durable Object SQLite Schema (`TockDO`)

All package metadata, revisions, patches, and synced state live inside the owner's existing SQLite Durable Object (`apps/server/src/storage/Schema.ts`). Large binary assets optionally spill to R2 (`env.FILES`) using the same content-addressed pattern as `apps/server/src/storage/Artifacts.ts`.

```mermaid
erDiagram
    tock_packages ||--o{ tock_package_revisions : "has versions"
    tock_packages ||--o{ tock_package_deps : "requires / included_by"
    tock_packages ||--o| tock_package_patches : "overridden by"
    tock_packages ||--o| tock_package_state : "owns live state"
    tock_packages ||--o{ tock_package_actors : "spawns actors"

    tock_packages {
        text id PK "e.g. @alex/tock-pomodoro or @tock/memory"
        text kind "in_box | package | bundle | skin"
        text source "builtin | marketplace | npm | github | local"
        text source_ref "npm:@alex/tock-pomodoro or github:..."
        text active_version "Current active semver"
        text previous_version "Cached for 1-click rollback"
        text trust "declarative | sandboxed | native"
        integer enabled "1 or 0 (effective state)"
        integer auto_update "0 default; opt-in patch/minor"
        integer failure_count "Circuit-breaker counter"
        text last_error "Last runtime/validation error"
        integer installed_at
        integer updated_at
    }

    tock_package_revisions {
        text package_id PK
        text version PK
        text sha256 "Integrity digest"
        text api_version "Required tockApi range"
        text manifest_json "Validated tock manifest"
        text permissions_json "Declared capability set"
        text files_json "Inline bundle map (or R2 blob refs)"
        integer created_at
    }

    tock_package_deps {
        text parent_id PK
        text child_id PK
        text version_range
        integer pinned_by_user "1 if explicitly installed standalone"
    }

    tock_package_patches {
        text scope PK "global or channel:<id>"
        text target_id PK "package_id or slot:<slot_name>"
        text patch_json "disabled, config overrides, slot winner, order"
        integer updated_at
    }

    tock_package_state {
        text package_id PK
        text scope PK "global or channel:<id>"
        integer version "Optimistic concurrency counter"
        text value_json "Synced live to browser over WS"
        integer updated_at
    }

    tock_package_actors {
        text actor_id PK "e.g. coworker:maya"
        text package_id "Owning package"
        text label "Display name"
        text status "active | paused | archived"
        integer created_at
    }
```

### Namespaced Package Storage Isolation
- Every package requesting `permissions.storage: "own"` gets SQLite tables strictly prefixed with `plg_<short_hash>_*` (reusing the exact table-prefix SQL rewriter already built in `apps/server/src/storage/ArtifactSql.ts`).
- Every package requesting `permissions.vault` gets encrypted secrets strictly scoped to `pkg:<package_id>:<key>` in `tock_secrets`.
- Uninstalling a package atomically drops its `plg_<short_hash>_*` tables, revokes its `pkg:<package_id>:*` vault keys, cancels its scheduled alarms, removes its webhook routes, and marks its spawned `TockActorDO` instances for cleanup.
