# Tock Artifacts

Proposal · 13 December 2026 · source audit at `ba66ded8` · no deployment or UI implementation

## Product decision

Give an artifact one identity independent of a conversation. Make a small result easy to keep and a substantial app easy to change. The most important interaction is **“Keep this updated.”** It should be as easy to turn a useful answer into a living tool as it is to bookmark a page.

Imagine asking for a release board from connected issue and repository tools. Tock shows a working board beside the chat, initially private. Drag a card into a personal shortlist. Ask “add a timeline” and keep the shortlist, scroll position and selected release. Pin it. Tomorrow a webhook moves a PR to merged while the app is closed. The board updates without a model call. A routine only asks the agent to explain a newly blocked release. Share a link with the team showing milestones and dates. Private notes and issue bodies never enter that view. Freeze Friday’s version for the weekly report. Both links still work after Monday’s redesign.

Use this as the acceptance scenario across engineering, design and cost testing.

## What to borrow

- [Claude sharing](https://support.claude.com/en/articles/9547008-share-artifacts) provides a useful mental model for a private creation becoming shareable. Distinguish who supplies the connection and whose data a reader sees. Make “what exactly will they see?” answerable before publishing.
- [Plannotator Artifact Server](https://github.com/plannotator/artifact-server) separates trusted review from versioned untrusted content. Borrow version-specific discussion, staged upload, digest verification and [one permission model across MCP and API](https://github.com/plannotator/artifact-server/blob/main/docs/mcp.md). Tock already supplies identity, storage and orchestration. Running a second collaboration server adds another account and permission system.
- [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/llms.txt) provides Git-compatible project storage. Use its [shallow forks and push events](https://developers.cloudflare.com/artifacts/platform/changelog/) for templates, external edits and portability. Tock owns presentation, sharing, live state and actions.
- [UI SDK Web](https://ui-sdk.dev/web.md) provides the complete accessible custom-element layer directly (no custom Tock UI kit or bespoke wrapper components). Tock supplies Yuki v3 token/part CSS styling and composition examples while keeping the React application as the host.

## Source audit and boundaries

| Area | Evidence in this checkout | Decision |
| --- | --- | --- |
| Deployment | [Control plane](../apps/control-plane/wrangler.jsonc) serves app.kiko.works. [Gateway](../apps/control-plane/src/Gateway.ts) forwards signed-in API and WS requests to a registered workers.dev backend with credentials replaced. [Provisioner](../apps/control-plane/src/Cloudflare.ts) deploys TOCK_DO and optional FILES. [Alchemy](../alchemy.run.ts) also deploys a standalone Worker. | Support both deployment paths. Measure shared gateway and owner account separately. Feature-detect older servers and optional bindings. |
| Inline HTML | [Protocol](../packages/protocol/src/html-render.ts) caps HTML at 160,000 bytes and targets a 728px column. [Frame](../apps/web-react/src/chat/cards/HtmlRenderFrame.tsx) already handles transparent content, sizing, pre-paint theme and expansion. [Visuals](../apps/server/src/storage/Visuals.ts) increments a version while replacing the current row and retaining its share nonce. | Preserve old chats. Offer “Save as artifact” using an audited copy. A version counter alone cannot recover history. |
| Direct links | [Server](../apps/server/src/index.ts) handles signed /p/ links before authentication and /api/visuals/ for signed-in views. /p/ is outside the app gateway’s forwarded paths. | Preserve old URLs. Create a separate publication route and resolver. Avoid returning raw generated HTML at the trusted viewer origin. |
| Existing chat visuals | [VisualRenderer](../apps/web-react/src/visual/VisualRenderer.tsx), [visual store](../apps/web-react/src/visual/visual-store.ts), [tool provider](../apps/web-react/src/visual/tool-provider.ts) already stream, merge and act on legacy inline chat visuals. [Surfaces](../apps/server/src/storage/Surfaces.ts) has versioned data patches and open/closed retention limits. | Keep legacy inline chat visuals untouched for quick replies, and allow promoting them into full code artifacts. Do not add a structured authoring mode for artifacts. Closing a panel can never prune a saved artifact. Keep privileged React tool access outside generated code. |
| Files and prompts | [Prompts](../apps/server/src/runtime/tools/prompts.ts) currently route standalone work to workspace files. [Files](../apps/server/src/files/Files.ts) supports SQLite or R2. [Protocol](../packages/protocol/src/backend.ts) buffers 4 MiB or 30 MiB uploads respectively. | Workspace for editable input, immutable release copies for viewing. Reuse file references after ownership checks. Add explicit artifact routing and resumable asset upload later. |
| Automation | [Routine execution](../apps/server/src/automation/routine-execute.ts) supports URL, MCP, script and check inputs, change detection, surface patches and optional wake. [Watch parser](../apps/server/src/automation/routine-watch.ts) limits URL input to 16,000 bytes. [DJS](../apps/server/src/runtime/Djs.ts) provides a read-only mode and powerful host methods. | Extend routine targets with artifact dataset IDs. Give transforms a narrower pure input/output environment. The trusted host validates and commits their proposed changes. Use paginated connectors for larger data. |
| Events and approvals | [Webhooks](../apps/server/src/automation/Webhooks.ts), [pipelines](../apps/server/src/automation/Pipelines.ts), [stream hub](../apps/server/src/do/StreamHub.ts) and [subscriptions](../apps/server/src/do/socket-subscriptions.ts) provide delivery, channel/approval steps and session transport. | Add typed artifact events, subscriptions and action receipts. An artifact target, cross-owner collaboration and public subscriptions are new work. |
| Recovery and UI | [Backup](../apps/server/src/files/backup-export.ts) includes routines with surface references. [Router](../apps/web-react/src/router.tsx), [sidebar](../apps/web-react/src/shell/LeftSidebar.tsx) and [tokens](../apps/web-react/src/tokens.css) give us native navigation and Yuki v3. | Extend export/import explicitly. Add a lazy route, pins, search and recent items. Test host and embedded content against the same token inventory. |

This is a source and documentation audit. No live account permissions, deployment quotas, domain ownership beyond repository configuration or browser performance were verified.

## Product behavior

**Create.** For a one-off answer, keep the present inline tools. For reusable, independently addressable, shareable, stateful or scheduled work, create a private artifact. Let users promote older HTML, structured visuals, Markdown, workspaces and files without regenerating them. Preserve the original and show provenance. Ask only for missing permissions. Never publish on creation.

**Open.** Small widgets can run inline. For documents and apps, show a compact real preview with title and freshness, opening beside the conversation on wide screens and as a full page on phones. One click or keyboard activation opens it. A separate open-in-tab affordance copies or follows the canonical URL. Support browser back, focus return, resizable split, full window, presentation mode, deep links to a view or selection, command palette and sidebar pins that open full screen. One runtime per active view. Moving between layouts preserves state. Offscreen transcript entries show a static preview.

**Edit.** Select a region, row, chart mark or text range and ask for a change. Attach stable component and record IDs, revision, bounded context and the user’s instruction. Offer visual and source diffs, undo, redo, named checkpoints, preview before publish, compare two data dates, restore as a new revision and fork. Anchor comments to revision and selection, flag detached anchors after edits. Never let a routine replace code while a user edits it.

**Keep current.** A subtle freshness indicator opens sources, last success, last attempt, next run, recent changes, pause/resume, retry and diagnostics. “Explain this change” sends selected differences to the agent on demand. Show stale values with their actual timestamp. Distinguish a successful check with unchanged values from a failed refresh.

**Own.** Search by title, thread, source, tag and last opened. Pin, move, duplicate, archive, export, delete and recover. Deleting a chat leaves explicitly saved artifacts accessible with a detached provenance marker. Deleting an artifact revokes links, cancels updates and handles dependent views before garbage collection. Backups include source, manifests, referenced assets, schema, chosen data and routine definitions. Restore with remapped IDs, automations paused and credentials, live grants and public links excluded.

## URLs and trust

| Proposed URL | Purpose |
| --- | --- |
| `app.kiko.works/a/<id>` | Private canonical deep link. Sign in and return to the requested view, independent of chat. |
| `artifacts.kiko.works/<publication>#<secret>` | Branded, minimal, trusted link viewer. Open directly without an interstitial or account when link sharing permits. Use a non-secret slug only for intentionally public publications. |
| `artifacts.kiko.works/<publication>/v/<release>` | Immutable public release. Private links still need a grant. A frozen release pins data, assets and runtime too. |
| Separate registrable site controlled by Tock | Sandboxed execution of generated content. Keep it separate from all kiko.works cookies and application APIs. No user-facing detour. |

The branded domain is worth using. A sibling subdomain is a different origin but still same-site. Serve only trusted shell code there, use host-only credentials, audit Clerk cookie scope and keep private editing on the existing app. For the first prototype, a dedicated cookie-free Worker origin on an independent site can serve a static sandbox bootstrap. Verify site isolation, DNS, TLS and embedding in real browsers before public launch.

**Resolve shares.** The signed-in control plane registers an opaque publication ID mapped to an existing verified backend and publication handle. Store no owner dataset or general access credential in the viewer. Exchange the fragment secret for a short-lived scoped viewer session, strip the fragment from history, and support “Copy link” explicitly. Hash bearer secrets at rest. Redact logs and analytics. For standalone deployments support a local resolver and exportable links. No viewer-supplied upstream URLs, redirects or forwarding of gateway credentials. Define backend migration, unlink, expiration and removal behavior. Return a generic unavailable view to unauthorized visitors. Never cache private responses publicly.

**Three distinct promises.**

1. **Frozen copy** is the default. Publish an explicit projection of safe fields and required assets. Bundle only reader-safe code. Inspect the actual output as an anonymous viewer. Interactive filters and simulations still run locally. No owner actions.
2. **Live data** pins reviewed code and follows a named published dataset projection. Added private fields never flow through automatically. Validate each update and retain the last valid projection. A link cannot trigger an owner query or billable refresh.
3. **Follow releases** moves only when the owner promotes a reviewed release. Show permission and data changes before promotion. An external Git push, private draft or agent patch never republishes by itself.

Offer expiry, rotate, revoke, access history, explicit download/remix controls and a pause switch. Revocation stops new fetches and subscriptions, with a bounded session lifetime and immediate server-side checks on writes. Already downloaded material cannot be recalled. A public app’s client code is inspectable. Never embed secrets. Keep public indexing and unfurl metadata off by default. For private invitations add authenticated viewer identity and object-level ACLs before roles, comments or shared writes.

## Implementation architecture

### Durable records

Use the owner’s existing SQLite Durable Object as the first transaction boundary. Add a separate per-artifact object only for measured fan-out, contention or storage pressure. Keep hot rows small.

| Record | Key contents |
| --- | --- |
| Artifact | ID, owner, title, source thread, kind, draft head, promoted head, lifecycle, timestamps |
| Revision | Immutable parent, manifest digest, file tree, entry point, runtime and token versions, data schema requirements, optional Git commit, author and reason |
| Blob | Tenant-scoped digest, bytes, media type, storage locator and reachability. Deduplicate within an owner. |
| Dataset | ID, schema version, sequence, current snapshot, source cursor, last check and success, freshness objective |
| State | Artifact, scope, principal, schema, version and bounded value. Separate temporary UI, personal preferences, shared records and derived data. |
| Binding | Source, transform version, allowed output, cadence, grant, run budget and failure policy |
| Event and receipt | Monotonic sequence, actor, cause, idempotency key, expected version, redacted result, retry status and correlation ID |
| Publication | Immutable release plus projection, audience, refresh mode, grant hash, expiry, revocation epoch |
| Library item | Principal, artifact, pin order, recent view and optional last position |

**Save path.** Stream editable source into a draft. Stage changed blobs, normalize paths, verify sizes, media and digests, resolve dependencies, validate the draft structure. Commit the manifest, compare-and-swap the expected head and enqueue event delivery in one SQLite transaction. Failed validation preserves the running version. On conflict, rebase disjoint edits or present a diff. Clean unreferenced staged blobs after a grace period. External storage and Git are outside the SQLite transaction. Reconcile through durable jobs with idempotency keys.

**State path.** Use separate counters for source, dataset and each writable state scope. Stable record IDs preserve focus, local filters, sort, selection, zoom and scroll. An update never silently overwrites dirty fields. Apply disjoint field changes automatically and offer explicit resolution for colliding edits. Use optimistic UI for reversible actions. For offline use, retain local drafts when policy allows, queue idempotent edits and reconfirm expired or external actions on reconnect. Never persist sensitive shared payloads in a public service worker cache.

**Schema changes.** Pin the schema contract on each release. Dry-run migrations against copies, validate invariants, save a recovery snapshot and switch compatible pointers atomically. Restoring code leaves newer data intact when compatible. Otherwise open a read-only historical view or fork and migrate. Restoring data is a separate deliberate action.

### Rendering and capabilities

Use one manifest across all artifacts. Each declares entry, files, runtime version, layout hints, data slots, commands, permissions and fallback. Flexibility is the default: every artifact is authored directly as composable code running in the isolated sandbox—no separate structured JSON schema mode or locked-down native renderer. All generated JS, CSS, SVG and custom compositions run inside the sandbox with Preact, Preact Signals, HTM, `@ui-sdk/web`, CSS transitions and `motion/mini` pre-bundled in the versioned runtime. Add optional vetted third-party packs later for charts, diagrams, math, maps, editors, canvas, WebGL, Web Audio or WASM as needed. Feature-detect device support and provide accessible alternate views.

### Runtime stack and authoring model

Artifacts default to full composability with zero artificial gates. Keep Preact inside the artifact sandbox and React in the existing host.

| Layer | Locked-in choice | Role |
| --- | --- | --- |
| UI framework | [Preact](https://github.com/preactjs/preact) + `preact/hooks` | Full component model, hooks, refs, context, portals and arbitrary composition. |
| Reactive state | [Preact Signals](https://preactjs.com/guide/v10/signals/) (`@preact/signals`) | Fine-grained reactive local and derived state without boilerplate. |
| Templating | [HTM](https://preactjs.com/guide/v10/getting-started/) (`html` tagged templates) | Author plain ES modules with zero JSX compilation or build step. |
| UI components | [`@ui-sdk/web`](https://ui-sdk.dev/web.md) | Complete accessible Web Components catalog used directly—no custom Tock UI library. |
| Motion | CSS transitions + [`motion/mini`](https://motion.dev/docs/animate) | Tokenized CSS transitions for state feedback and `motion/mini` for cancellable JS/SVG animations. |
| Styling | Yuki v3 CSS tokens + `@ui-sdk/web` theme stylesheet | Cohesive default appearance for `@ui-sdk/web` elements and base typography without blocking custom CSS, SVG or Canvas. |

Ship this stack as a pinned, self-hosted ES module runtime served from static assets. Supply a thin bootstrap entry that mounts the artifact's default export and handles cleanup, theme sync and error boundaries. No per-artifact `npm install` or build service in v1.

Agents have full, unblocked access to Preact and `@ui-sdk/web`. Use [Preact custom element interop](https://preactjs.com/guide/v10/web-components/) directly. Register `@ui-sdk/web` custom elements before mounting so properties and upgrades resolve cleanly. [UI SDK Web](https://ui-sdk.dev/web.md) emits lowercase, non-bubbling change events—attach directly to the emitting element and read `event.detail.value` (or use refs with cleanup). Let `@ui-sdk/web` own keyboard navigation, focus management, ARIA and overlay dismissal. Keep shared view state in Preact / Signals with stable keyed records, and persist selected fields through the Tock bridge. A signal is ephemeral until persisted. For high-frequency canvas, SVG simulation or audio loops, drive frame updates outside the component tree and compose `@ui-sdk/web` + Preact controls around it.

Acceptance fixture for the runtime spike — a filter popover, two synchronized views and a partially edited row built directly with Preact, Signals, HTM and `@ui-sdk/web`. Change filters by keyboard, receive a live patch, move into full screen, then reload. Check focus, draft preservation, event delivery exactly once, cleanup, theme and motion preferences.

### Component policy — zero custom Tock UI

Do not build custom Tock HTML buttons, custom controls or a proprietary `@tock/ui` component library. Never wrap or hide `@ui-sdk/web` behind custom Preact wrappers that restrict what agents can compose.

- **Direct `@ui-sdk/web` by default.** Pre-register the `@ui-sdk/web` catalog in the pinned runtime and style its parts and state attributes with Yuki v3 CSS. Agents compose `<ui-*>` elements, native HTML, SVG, Canvas and Preact components freely.
- **No custom UI shit.** If a control or widget is needed, use `@ui-sdk/web` (or another vetted open-source library pack later), never hand-rolled custom button/dialog/select primitives maintained by Tock.
- **No structured mode.** Do not introduce a JSON component-tree schema or dual structured/programmable authoring split. Agents always compose directly in code using the full Preact + Signals + HTM + `@ui-sdk/web` surface.
- **Deferred integrations.** Keep `@ui-sdk/react`, `preact/compat` and `shadcn/ui` out of the default runtime. Only add another pinned library pack later when a concrete capability (e.g., charting, diagrams, code editor) warrants it. Never resolve arbitrary packages from an agent prompt during save.

**Responsibilities.** The frontend build produces static versioned runtime assets (Preact, Signals, HTM, `@ui-sdk/web`, `motion/mini`, Yuki theme CSS and host bridge) plus a machine-readable export/element manifest for agent discovery. The backend records the runtime version, validates the artifact envelope and enforces grants and data boundaries. It needs no React renderer, package manager or UI component logic.

The trusted host owns theme, identity, routing, grants, state and transport. The frame gets a versioned `@tock/artifacts` bridge with a deliberately small platform surface (data, state, actions, lifecycle—zero UI components).

| Proposed operation | Meaning |
| --- | --- |
| `context()`, `onTheme()`, `onVisibility()` | Layout, locale, time zone, motion preference and semantic tokens |
| `data.read(slot, query)`, `data.subscribe(slot, cursor)` | Validated pages and changes from declared datasets |
| `state.get(scope)`, `state.patch(changes, expectedVersion)` | Namespaced personal or shared values with conflict reporting |
| `actions.invoke(name, args, requestId)` | Typed host command, permission check, approval when required and receipt |
| `files.pick()`, `export()`, `navigate()`, `askAgent(selection)` | Explicit user-mediated host operations |
| `ready()`, `resize()`, `reportError()`, `dispose()` | Bounded lifecycle and recovery |

Keep data scope independent of rendering freedom. An artifact can compose any UI freely while receiving only the fields explicitly projected and granted to it. Enforce confidentiality at the host data-projection and grant boundary—never pass unprojected private fields or secrets into sandboxed code.

**Isolation requirements.** Start with [iframe sandbox](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe) allowing scripts only and an equivalent [response CSP sandbox](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox) for direct loads. Disable ambient network, forms, popups, nested frames, downloads, top navigation, device access and arbitrary external imports. Bundle approved assets and dependency hashes. Use strict CSP, no-referrer, nosniff, restricted frame ancestors and Permissions Policy. Verify UI SDK style injection with its documented CSP nonce or constructed stylesheets. Test fonts and module loading under an opaque origin.

Transfer a fresh MessageChannel only to the expected bootstrap window. Bind it to the frame instance, release and viewer session with a single-use handshake. Opaque frames can report a null origin. Never authorize by origin string alone. Validate schemas, lengths, rates and grants on every request, closing ports on navigation or replacement. Treat all frame messages as hostile. Keep consent UI in the trusted host. Restrict external destinations and recheck permissions server-side. No raw fetch proxy, generic MCP call, vault key, privileged Code Mode, unrestricted file access or direct model credentials. Treat imported text as data during agent edits.

Explicitly test self-navigation and other outbound channels. A sandbox and CSP do not make arbitrary code safe for secrets—keep secrets and raw credentials strictly on the host and pass only explicitly projected fields. Add a host stop button, crash fallback, bounded retries and a static alternative. Move expensive loops into terminable workers where possible. A browser frame has no dependable hard CPU quota. External builds and heavy transforms need an isolated execution provider with resource limits, timeouts, optional egress and no production bindings. Never deploy generated code to the owner’s privileged Worker.

### Authoring experience for agents

Expose the same operations through typed internal tools, a restricted Code Mode wrapper and later the existing MCP endpoint. Return concise handles, structured errors and changed ranges. Keep whole file transfers outside model context when possible.

1. Discover runtime features, remaining budget, Yuki token contract and `@ui-sdk/web` element catalog/examples on demand. Choose an existing template or blank project.
2. Create from a prompt, workspace tree, selected files, prior visual, dataset or approved Git revision. Reserve an ID early so the same preview survives retries.
3. Read a file range. Patch files against a base revision using precise replacements, creates, deletes and renames. Stage larger uploads with checksums. Reject traversal, links escaping the tree, collisions, unsupported active media and unbounded archives.
4. Submit the draft once. Return a saved revision or precise structural errors in the same response. Never execute partially streamed scripts.
5. Commit, diff, restore, fork, bind or request publication. Keep approval for widening access, spending, external writes and publishing in Tock.
6. Let a user point at a control and say “make this optional.” Store stable semantic IDs for selection and accessibility.

### Predictable generation without a verification workflow

No Playwright, no agent-driven browser, no synthetic interactions, no screenshots, no agent bridge and no separate verification model run. Keep routine and webhook execution independent of artifact authoring.

- **Predictable defaults, full freedom.** Tock owns runtime initialization, mounting, cleanup, Yuki v3 token injection, `@ui-sdk/web` element registration and theme CSS, and the `@tock/artifacts` data/state/actions bridge. Agents never reinvent boilerplate or hand-roll accessible controls, while retaining complete freedom to compose Preact, Signals, HTM, `@ui-sdk/web`, CSS transitions and `motion/mini`.
- **One lightweight save check.** Validate at save time without executing generated UI: JS/ESM syntax, allowed pinned imports, declared entry export, manifest shape, referenced dataset slots, permissions and file path/size limits. Return concise, actionable errors in the same tool response so the agent fixes mistakes in-flow. Enforce security in the sandbox and host regardless of static checks.
- **Keep data and state predictable.** Apply pure transformations to explicit inputs. Specify stable keys, sort tie-breakers, locale, time zone and timestamps where relevant. Pin runtime dependencies by version and digest.
- **Fail locally and recover cleanly.** Reject invalid drafts without replacing the saved head. On normal user open, a runtime error boundary catches crashes, retains the last valid data and offers instant restore to the previous working revision. No autonomous repair loop.

Platform engineering tests for shared runtime releases are completely separate from generating an individual artifact.

### Living artifacts

**Provider independence is a core invariant.** The release board is a test fixture. The runtime must contain no provider switches, vendor-specific tool names or fixed business entities. Discover tools and input schemas from authorized MCP servers, workspace, routines, webhook and execution capabilities. The agent supplies the mapping for each artifact as versioned configuration and scripts. Keep reusable recipes portable through named inputs and example data.

A binding declares a trigger, source reference, input schema, selected fields, transform, output schema, destination slot, command grants, retry policy and budget. The host checks the references and runs only approved steps. The agent tests its transform against redacted examples, malformed input and duplicates. Use pure DJS for small transformations, approved Code Mode operations for orchestration and a bounded external executor for heavier jobs. Only the host writes validated results. A UI event can invoke a named command with validated arguments. It cannot submit a new script to run under the owner’s identity.

**Portability test.** Build a view against a fixture of records with stable IDs, dates and amounts. Swap a CSV for an MCP query, then a signed webhook stream. Only the binding and transform change. The UI, permissions enforcement and storage code stay identical. Refactor or replace the Preact + `@ui-sdk/web` view without touching the data producer. Detect schema drift, preserve the last good output and let the agent propose a repair in a draft.

A trigger produces a typed input. A bounded transform proposes changes. The owner backend authorizes, validates, compares and commits. A durable event updates interested viewers and downstream consumers. Model inference is optional.

| Trigger | Native behavior and extension |
| --- | --- |
| Open, explicit refresh, scheduled routine | Freshness window, one in-flight job per dataset, conditional request, jitter and change hash. A private owner can refresh. Anonymous views read published values. |
| Signed webhook | Authenticate and deduplicate before work. Coalesce bursts by record, reject old source versions, reconcile gaps with a scheduled read. |
| URL, MCP or workspace script | Reuse routine watches. Add typed result adapters, pagination and pure DJS transforms of selected fields. Keep credentials in the host. |
| File change, task change, new message or pipeline result | Add explicit event subscriptions with a source filter, redaction and stable IDs. Never subscribe to all conversations by default. |
| User input or another artifact | Local computation first. Use named server commands for persistent changes. Share datasets across views with separate grants and reject dependency cycles. |
| Git push | Validate repo, branch and commit. Stage as a draft, test and show differences. Ignore mirrored commits already recorded by Tock. |
| Model or remote executor | Use only for semantic work, e.g. explain a threshold crossing, classify new text or rebuild a large report. Cap calls and spend per binding. |

**Delivery.** Add artifact topics to the existing authenticated socket. Send snapshot plus sequence, then small patches. Detect gaps, replay a bounded event window or fetch the latest snapshot. Subscribe only while visible. Use conditional reads for published views first. Introduce separate fan-out objects for hot public feeds if measured. Never open a dedicated always-running backend per idle artifact.

**Correctness.** Deduplicate by source event and command ID. Persist side-effect receipts. Retry transient failures with backoff and jitter. If an external write times out without an idempotency guarantee, reconcile or ask before trying again. Quarantine bad payloads, redact diagnostics, support replay against a copy and pause failing bindings. Carry cause IDs, depth and rate limits through chains. Keep an automation kill switch at artifact and account level.

**Example.** A release webhook updates one PR status. The receiver checks the signature and delivery ID, transforms only release ID, PR ID, status and source timestamp, and rejects stale timestamps. The owner object updates the matching record and aggregate counts once. Private clients get the row change, public clients get only the new milestone count. A blocked-state transition can trigger a single explanatory agent run. Replaying the event changes nothing. An unrelated dirty note remains untouched.

## Native design contract

Use [Yuki v3](../apps/web-react/src/tokens.css) as the single source. Generate a versioned semantic CSS subset, token autocomplete and a validator from it. Include typography, font assets, density, spacing, radii, icon sizes, focus, surfaces, state layers, chart roles, motion and accessible contrast. Review font redistribution rights. Lighter and Moss are both dark themes in this checkout. Preserve Dusk accent and the Haze primary action recipe. No parallel palette or hardcoded design constants. Derive missing chart roles in the central token system after review.

Use [`@ui-sdk/web`](https://ui-sdk.dev/docs/web-components/llms.txt) directly and maximally—pin the tested release and self-host the required modules. Skip its optional default appearance and style its parts and state attributes with Yuki v3 CSS. Never build a parallel custom Tock UI component library or custom HTML button wrappers. Verify custom element registration, focus scopes, popovers, portals, CSP and reduced motion in the actual sandbox. Keep Yuki tokens aligned with the host [React controls](../apps/web-react/src/components/ui) through shared token definitions.

**Background decision.** Transparent root inside chat and the split pane. Host paints one continuous surface and owns gutters. Standalone links paint the matching Yuki page ground before first paint. Separate content with space and hierarchy. Use a surface only for a meaningful layer, a floating control, a selected region or a canvas requiring its own background. Allow deliberate content colors in art, imagery, diagrams, simulation and brand mockups. Default `@ui-sdk/web` controls to Yuki styling out of the box without blocking agents from custom styling or creative composition.

### Design pass for host UX and Yuki styling

Keep host chrome and Yuki theme styling of `@ui-sdk/web` coherent across Lighter and Moss themes. Keep credentials out of documents and source. We are not building a custom component library; review complete host flows and verify how Yuki v3 CSS styles `@ui-sdk/web` elements across Lighter and Moss themes.

| Board | Frames and interactions |
| --- | --- |
| 01 Ground and density | Same real data inline, in split, standalone and mobile. Compare transparent and lightly surfaced. Include Lighter and Moss, long titles, compact and touch spacing. |
| 02 Creation and navigation | Streaming placeholder, valid preview, open, resize, expand, return to chat, pin, sidebar reorder, command search, library and mobile back. |
| 03 Living board | Release table, chart brush, filter, detail sheet, select-to-edit, dirty field during update, highlight one changed row, stale and recovered states. |
| 04 Creative range | A quiet long-form briefing with footnotes, a manipulable simulation with SVG/canvas, a small multi-step tool and the same controls in a narrow widget. |
| 05 Publishing | Recipient preview, projection picker, frozen vs live, permission diff, copy, expiry, revoked link, viewer on a phone, fork and export. |
| 06 History and reliability | Compare revisions, source panel, restore, conflict, migration preview, source health, pause, retry, reconnect, quota pressure and runtime error. |
| 07 `@ui-sdk/web` Yuki theme sheet | Yuki v3 token mapping, part/state styling, keyboard focus rings, dark variants and motion tokens for `@ui-sdk/web` elements. |

**Styling coverage for `@ui-sdk/web`.** Provide clean Yuki v3 CSS stylesheets covering `@ui-sdk/web` parts and states (buttons, toggles, dialogs, drawers, popovers, menus, tooltips, tabs, accordions, inputs, textareas, number/date/file inputs, checkboxes, radios, switches, selects, comboboxes, sliders, progress, meters, scroll areas, toasts, trees, pagination, separators, toolbars, commands) alongside base typography and table/surface tokens. Keep share, permissions, activity, history, source picker and approvals host-owned in React.

**State matrix.** Style rest, hover, focus-visible, pressed, selected, mixed, disabled, read-only, invalid, pending, success and error states on `@ui-sdk/web` elements via Yuki CSS. For host screens cover first load, partial, empty, no match, saving, saved, queued offline, syncing, stale, paused, expired permission, unavailable source, rate limit, conflict, crash and recovery. Include long translations, right-to-left, keyboard-only, screen reader labels, high contrast, reduced motion, touch, zoom and virtual keyboard.

**Motion.** Use the existing fast 80 ms token for pressed feedback, base 150 ms for menus and changed-value emphasis, slow 300 ms for pane travel when needed. Reference token names in code. Use Yuki out and snap curves. Keep direct manipulation attached to the pointer, interruptible and reversible. Preserve geometry during refresh. Never animate the entire dashboard for one changed value. Avoid stealing focus or reordering a row being edited. Announce a concise update summary, pause background animation when hidden and show final states immediately with reduced motion. Provide keyboard alternatives to drag, escape and focus restoration for overlays, and a table equivalent to every meaningful chart.

### Motion primitives available to agents

Expose CSS transitions (backed by Yuki duration/easing tokens) and [`motion/mini`](https://motion.dev/docs/animate) directly in the pinned runtime so agents can animate HTML, SVG and `@ui-sdk/web` elements freely without being boxed into a closed animation wrapper.

| Pattern | Typical interaction | Driver |
| --- | --- | --- |
| Tactile press / hover | Immediate feedback on active/hover states | CSS transitions with Yuki tokens (`--yk-dur-fast`, `--yk-ease-snap`) |
| Overlay reveal / exit | Menu, dialog or popover enters/exits cleanly | `@ui-sdk/web` presence/state attributes + CSS transitions |
| Active indicator switch | Tab or selection indicator moves to active item | CSS transitions or `motion/mini` measured transforms |
| Value change highlight | Briefly emphasize an updated cell without shifting layout | CSS overlay opacity transition |
| List reorder | Animate displaced visible rows with stable keys | Measure before/after + `motion/mini` `animate()` |
| Direct scrub / gesture | Follow pointer directly and settle on release | Frame-batched DOM writes + optional `motion/mini` settle |
| Pane expand | Move inline preview to split/full pane preserving runtime | Trusted host layout |

Prefer explicit `transform` and `opacity` transitions with Yuki tokens. Avoid `transition: all`, blanket layer promotion and per-frame Preact re-renders. Expose `motion/mini` directly (not React bindings) for cancellable Web Animations, and respect `prefers-reduced-motion` globally in the base stylesheet and helper examples. Keep meaning visible without animation.

## Cloudflare strategy and economics

Treat “unlimited” as freedom to compose and zero scheduled work for idle static artifacts. Publish measured limits for active workloads. Never promise unlimited compute, storage, model calls or public traffic. The following published allowances are shared with other usage on the same account. Check again before rollout.

| Service | Documented Free envelope | Design consequence |
| --- | --- | --- |
| [Artifacts pricing](https://developers.cloudflare.com/artifacts/platform/pricing/) and [limits](https://developers.cloudflare.com/artifacts/platform/limits/) | 100 MB total, 32 MB per repo, 1,000 repos, 1,000 operations/day. A push, pull, creation, deletion or fork costs one operation. 100 content reads or five token operations count as one. | Git for significant source checkpoints, template forks and external collaboration. Keep generated bundles, live data, binary files and runtime packs outside Git. |
| [R2 Standard](https://developers.cloudflare.com/r2/pricing/) | 10 GB-month, 1 million Class A and 10 million Class B requests/month, free direct egress | Store immutable assets, snapshots, exports and large deltas by digest. Free egress still incurs request and gateway work. |
| [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [limits](https://developers.cloudflare.com/durable-objects/platform/limits/) | 100,000 requests, 13,000 GB-s, 5 million rows read and 100,000 rows written/day. 5 GB account storage. Budget conservatively for 1 GB per Free object per the limit page’s storage warning. | Store heads, compact state, receipts and indexes. Contain row and index write amplification. Monitor actual quota and keep headroom for conversations. |
| [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) | 100,000 requests/day and 10 ms CPU per HTTP request | Make reads cheap. Measure owner and gateway independently. Avoid in-request bundling, large Git operations and heavy DJS transforms on Free. |
| [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) | Free unlimited static asset requests when served directly | Use for the viewer shell and versioned SDK packs. API, authenticated, Worker-first and runtime-generated R2 responses have different accounting. |

**Git integration.** Test the [Workers binding](https://developers.cloudflare.com/artifacts/api/workers-binding/) in a local and a real opt-in owner deployment. Verify provisioning support, upgrade preservation and [auth scopes](https://developers.cloudflare.com/artifacts/guides/authentication/) in both deployment paths. Use binding reads, history, token issuance and shallow forks. Use a real Git client with a short-lived repo-specific token for pushes. Benchmark small pushes on Free before choosing in-Worker Git. If expensive, use a connected executor or explicit user Git sync. Avoid any requirement for an always-on build machine. A namespace is organizational. Authorize every repo operation independently.

Start with a curated template repository and opt-in per-project mirrors for serious multi-file work. Record pending, synced, diverged, quota blocked and retryable states. Detect Git divergence before overwriting. External edits become candidate drafts. Git failure leaves Tock saves intact. If the binding is unavailable offer source ZIP export and local history. Never silently discard history. Paid Artifacts currently includes 10,000 operations/month and 1 GB, then $0.15 per 1,000 operations and $0.50 per GB-month. Repository-count billing is announced separately and has not started according to the pricing page. Recheck before enabling broad mirroring.

**Sizing examples, not benchmarks.**

- A project averaging 200 KB of distinct Git objects across its history would fill the 100 MB allowance at roughly 500 projects, before overhead. A single image-heavy project could hit the per-repo cap first. Measure actual repository growth.
- A hundred dashboards polling every minute generate 144,000 checks/day. With separate request-triggered checks that already exceeds one Free Worker’s daily request allowance. If all use one common 15-minute source, refresh the shared dataset 96 times/day, then let each view filter locally. This assumes identical access and freshness requirements. Webhooks further reduce idle work.
- 1,000 dashboards each checking hourly generate 24,000 checks/day. Four billed row writes per check would consume 96,000 writes/day before other Tock work. Skip no-op writes where possible, batch cursors, coalesce notifications and compact audit records. Count index updates, alarms and retries in real measurements.
- 10,000 public visits/day at five dynamic requests per visit consume 50,000 gateway requests/day even if the owner has abundant capacity. A static shell helps only if the dynamic path is small. Aim for one authorized manifest and initial projection response, then cache safe immutable assets. Test hot-link abuse separately.
- 1,000 artifacts with 20 full 100 KB releases each use about 2 GB before assets. At 100 KB initially and 19 changes of 5 KB per artifact, distinct chunks total about 195 MB before metadata. Achieving this requires chunk or module reuse, not simply hashing each whole bundle.

**Cost controls.** Track per-owner, per-binding and shared-service usage. Show recent cost drivers, projected exhaustion, last successful snapshot and recovery options. Meter CPU, storage, request fan-out, writes, network calls, model tokens and external provider charges separately. Estimate work before enabling a schedule. Prioritize interactive saves and revocations over background jobs. Reduce cadence with notice, pause optional mirroring and stop expensive automation before limits. Avoid billing upgrades without consent. Quota exhaustion can still cause hard failures. Offer export and last cached safe content where access permits. Protect public endpoints with per-link and account rate limits, abuse reporting, takedown, bounded payloads and a global emergency stop.

**Retention.** Keep named and published checkpoints and referenced blobs. Compact draft autosaves and dataset history under an explained policy. Preview cleanup before deleting user-visible history. Use mark and sweep across releases, drafts, exports, active readers and backups. Apply owner-specific deletion, restore and orphan-repair tests. Start with bounded SQLite storage when R2 is off. Show capacity and an enable-R2 path before the owner runs out.

## Roadmap and proof

| Stage | Deliverable | Exit test |
| --- | --- | --- |
| 0. Feasibility and theme spike | Bundle Preact, Signals, HTM, `@ui-sdk/web`, `motion/mini` and Yuki v3 theme CSS. Verify opaque-origin iframe sandbox, CSP, `MessageChannel` handshake, `@ui-sdk/web` registration and Preact interop, Git binding, owner provisioning, no-R2 path and public routing. | Working sandbox fixture with `@ui-sdk/web` + Preact + Signals + HTM + `motion/mini`. Written measurements for cold open, press response, bundle size and Free CPU. Document any unavailable binding or scope. |
| 1. Private vertical slice | Composable Preact + Signals + HTM + `@ui-sdk/web` + CSS/`motion/mini` artifacts (single-file and multi-file). Agent create/read/patch with lightweight save validation, chat preview, split and full `/a/<id>` route, durable personal state, history, rollback, export and search. | Create an interactive app using `@ui-sdk/web` + Signals, save state, patch layout, reload direct URL, recover from a broken revision and open it from another device. Older chats and backend versions still work. |
| 2. Links and source portability | Branded viewer, isolated runtime, frozen projections, expiry, revoke, anonymous preview, optional Git checkpoints and template forks. | Open the link signed out on a phone. Prove future edits cannot change it. Test removal and restore, inspect the bytes for private fields, simulate quota and Git failure. |
| 3. Living release board | Routine target, webhook adapters, DJS transformations, cursor replay, private live subscriptions, freshness and pause. Add live publication only after projection tests. | Replay duplicate, old and malformed events, disconnect a client and edit a note concurrently. One correct update, no lost draft, no default model call. |
| 4. Workbench | Sidebar pins, named commands, approvals, select-to-edit, comments, remixes, chart and document packs, authenticated collaboration. | A user can safely approve one scoped action, revoke access, fork without credentials and open a pin without loading a conversation. |
| 5. Advanced workloads | Optional builds, WASM and graphics packs, cross-artifact datasets, larger assets, offline drafts, public scaling and coediting if demand warrants. | Add each capability only with a measured workload, bounded permission set, fallback, recovery test and cost ceiling. |

**Initial performance targets to validate.** On a representative midrange phone and throttled connection, target a usable small artifact within 2.5 seconds cold and 1 second warm, local control feedback within 100 ms and smooth pane transitions at the device refresh rate. Instrument time to first useful content, mount time, patch-to-paint, dropped frames, idle CPU, bytes, memory, approval latency, stale duration, wake rate and model calls. Keep the SDK out of the initial chat bundle. Test a transcript with 100 artifacts and verify inactive entries run no timers. Establish baselines before setting hard release budgets.

**Shared platform engineering checks, separate from artifact generation.** Unit-test schema and permission checks, patch determinism, grants, quota accounting and restore. Integrate against real Worker bindings in a disposable test deployment and against missing bindings. Exercise reconnect, event gaps, partial writes, cleanup, gateway upgrades, deleted source files and cross-owner denial. Test mobile Safari, Chromium and Firefox, keyboard-only navigation, reduced motion, dark variants, zoom, screen reader announcements, huge text, slow networks and offline recovery. Verify the viewer never receives unprojected fields, secrets or upstream credentials. Require permission regression tests for every new bridge method. Release behind owner capability flags with independent switches for custom code, live data, publication and Git sync.

**Later opportunities.** A personal morning briefing with one-click provenance, a decision simulator with saved scenarios, course exercises with per-reader progress, a reviewable invoice queue with external approvals, a project atlas backed by linked files, a timeline that can replay historical data, a slide deck generated from the same snapshot as a report, and a template gallery with synthetic fixtures. A useful composition test is one dataset powering an inline KPI, a pinned workspace and a sanitized external status page with one upstream read.

## Locked decisions and remaining owner choices

**Locked in:**
- **Runtime stack:** Preact, `@preact/signals`, `htm`, `@ui-sdk/web`, `motion/mini` and CSS transitions styled with Yuki v3 tokens.
- **Authoring model:** Flexibility by default—no structured JSON mode. Agents use Preact and `@ui-sdk/web` maximally and compose freely.
- **Zero custom Tock UI library:** No custom HTML buttons or bespoke `@tock/ui` wrappers. Style `@ui-sdk/web` with Yuki v3 CSS; add other vetted libraries later as pinned packs if needed.
- **No browser verification loop:** No Playwright, headless browser or screenshot verification during artifact generation. Rely on lightweight save-time static validation, runtime error boundaries and instant rollback.

**Remaining choices to confirm:**
1. **Sharing audience.** Recommend private by default, anonymous frozen links first, then explicit live projections. Bring authenticated invites forward if confidential teamwork is the first real use case.
2. **Hosting.** Recommend branded links (`artifacts.kiko.works`) with owner-hosted data and a separate execution site. If links must survive an owner disconnecting Cloudflare, add an explicit Tock-hosted frozen copy with a separate retention and cost agreement.
3. **First milestone proof.** Recommend building the Phase 0 runtime spike + Phase 1 private vertical slice directly (with the filter-popover + live-patch fixture), keeping visual styling decoupled so Yuki CSS drops straight in.

See [PLAN.md](./PLAN.md) for the concrete phased implementation plan.
