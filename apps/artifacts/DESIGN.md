# Artifact Design Lab

The only deployment target is kiko-artifacts on artifacts.kiko.works. Keep the existing v2 assets read-only. The gallery uses the official Zyzz esbuild plugin during the lab build. The live playground retains its v2 browser transform. The brief builder is a local prompt editor. The three studies are authored references.

## Experiment design

Use a saved brief, fixture data, viewport and random seed as one case. Record model version, prompt revision, source files, compiler version, diagnostics, screenshots, interaction results and elapsed time per run. Compare four runs side by side at the same viewport.

1. Existing v2 playground and current instructions.
2. Same source through esbuild and Zyzz. Compare computed layout and screenshots to isolate compiler effects.
3. Regenerate with the selected profile, component signatures, a worked example and the same fixture.
4. Give the agent screenshots and failed assertions. Allow two repairs, preserving each previous revision.

Keep independent controls for compiler and prompt. Rerun generation with multiple seeds before drawing conclusions. Show failures as results. Allow downloading source and the test record.

## Remaining service work

- Studio stores briefs and drafts locally first. Add authenticated generation on a separate lab Worker with per-user budgets before enabling model calls. Keep credentials outside generated code. No Kiko session, database or production tools.
- A disposable build environment accepts a size-limited virtual file tree, uses pinned dependencies and fixed plugins, and denies network, lifecycle scripts and project-supplied build config. Return structured file and line diagnostics from TypeScript, TDS lint and the compiler.
- Serve each build on an isolated preview origin with restricted CSP. Allow only approved data fixtures by default. Validate messages by source and per-run token. Never render generated scripts in the studio origin.
- Static verification checks syntax, imports, canonical exports, policy rules, banned APIs and document lint in the Worker. Pixel and interaction verification are intentionally out of scope for the server pipeline.
- Publishing requires explicit selection of a reviewed, immutable build. Keep source private and allow rollback by changing the active build pointer.

## Reference cases and acceptance

| Case | Required behavior |
| --- | --- |
| Repository | Weekly activity changes artwork, playback can pause, export matches preview, shared snapshot survives reload |
| Music | Timeline scrubs, rankings settle without overlap, motion preference respected |
| Finance | Totals reconcile with fixture, filter updates chart and accessible table |
| Travel | Images have fallbacks, captions remain readable on mobile |
| Calendar | Keyboard reschedule, undo and persistent state survive refresh |
| Research | Source annotations, readable narrative and print layout |

Review visual hierarchy, originality, typography and usefulness separately from automated checks. Require a human selection before promoting any change to Kiko.

## Studio deployment

The default route is Studio. The gallery remains at #lab. The lab Worker serves POST /api/generate using OpenCode Go iceman-contributor-free with a Worker-only OPENCODE_GO_KEY and a separate STUDIO_ACCESS bearer secret. Rotate it with wrangler secret put STUDIO_ACCESS in apps/artifacts. Never put it in the frontend bundle or a shared link. OpenCode may use prompts, supplied source, diagnostics and completions for training. Do not submit confidential information. No paid fallback is configured. One submission can make up to three calls. Closing or stopping the browser request may leave an already submitted inference running.

The browser sends the brief, profile, current project or document source and repair diagnostics to the model. Keep private data out of source. The client transpiles legacy single modules with Sucrase and builds multi-file projects using esbuild WASM and a memory-only resolver. Both load shared runtime modules in an opaque sandbox. This does not perform semantic type checking. It checks initial render, page overflow, a limited repeated SVG pattern and some unnamed buttons in temporary frames. It cannot judge aesthetics or guarantee subsequent interactions. Generation responses pass through src/validate.ts in the Worker, with up to two automatic static repairs before returning source. Run bun run check:artifacts to validate the published examples.

The latest 25 successful revisions are local to the browser. Compare opens an earlier build alongside the active one. Share embeds a compressed copy of the checked source in the URL fragment. Anyone holding the URL can recover the code. Links are not revocable, may exceed messaging limits and do not persist application data. Only open sources you trust. Sandbox restrictions do not prevent browser resource exhaustion.

Before wider release, replace the shared access code with individual accounts, quota controls and audit logs. Move hostile-code execution to dedicated isolated infrastructure. Keep durable app state separate from these local project revisions.

## Primitive policy in Studio

The generation prompt and Primitives panel read src/registry.ts. The lab build uses those entries to bundle Base UI and all public UI SDK React modules alongside the copied v2 assets. Kiko's original runtime stays unchanged. The lab exposes @kiko/ui as a TDS alias, @kiko/ui/headless for named Base UI imports and @kiko/behaviors for countdown, debounce and bounded undo history. UI SDK uses its own @ui-sdk/react subpaths. The SDK is pinned to a beta version.

New generations and Run checks pass through src/policy.ts. It parses TSX, rewrites ordinary buttons and text-like inputs with collision-safe aliases, and reports likely reimplemented controls, unstable keys and nested component declarations. Reported issues go back through the existing repair loop for generated code. Specialized native inputs, forms, links and custom drawing surfaces stay available. Older links bypass rewriting to preserve existing behavior. This policy catches common JSX patterns and is not an execution security boundary.

Temporary preview frames dispatch one input event on the first suitable empty field and check its identity after 1.2 seconds. Visible and shared frames never run the probe. React form handlers run under allow-forms with form-action 'none' blocking outbound submission.

The UI SDK catalog is generated from the pinned React package's public JS exports and component documentation. Run `bun scripts/sdk-catalog.ts` after upgrading the package and `bun scripts/sdk-catalog.ts --check` to verify the checked-in registry. Modules load on demand with shared chunks. The Studio smoke test imports every module in the browser sandbox and checks each runtime export, then exercises representative controls. Availability of a helper does not grant access to browser capabilities blocked by the sandbox.

## Multi-file projects and visual checks

The editor packs App.tsx and its siblings using reserved line markers of the form `// @file components/Card.tsx`. Use relative imports. The browser resolver accepts available Studio packages, TS/TSX, JS/JSX, CSS, JSON and generated WebP modules. No external dependency installation. The first project build downloads the esbuild WASM runtime. ZIP exports contain source and assets, not a runnable standalone distribution. Projects allow 32 files and up to 1.2 million characters including images. Generation requests have a separate 100 KB limit. Asset names go to the generator, image bytes are retained locally and included in source exports and share links. Large links may exceed browser or messaging limits.

Review captures fresh initial DOM renders at 390 and 1440 pixels wide by 900 high. This is a rasterized DOM snapshot and can differ from native browser rendering, especially for web fonts, animations and GPU content. AI review sends snapshots to Gemma 4 via Workers AI only when requested. Optional automatic review can spend two vision calls and one of the two repair attempts. It skips critique on the last attempt. AI images use FLUX.1 Schnell. Local print generation and snapshot capture work without credentials. Generation, AI images and review share the account allowance.

## Kiko backend boundary

Kiko's server runner handles server.ts, env.sql, env.db, migrations, declared-host env.fetch and server-side secret substitution. TockActorDO is bound in the server configurations. The fallback path uses the host's SQL storage and does not provide equivalent per-app isolation. The lab Worker has only its static assets, access secret and Workers AI. No Kiko credentials, migrations, app state, remote fetch proxy or database have been exposed to the browser playground.

## UI library selection and document output

New generated charts use @bklitui/ui/charts. The legacy runtime import map still resolves old Recharts links, but new source checks reject direct Recharts and TDS chart imports. The command palette uses cmdk, drawers use Vaul, toasts use Sonner, transitions use @kiko/amicro, and navigation uses Tempo AppShell and SidebarMenu. Studio presents the preferred subset of UI SDK in its agent prompt and inspector without breaking older runtime imports.

The pinned upstream snapshots and licenses are listed in vendor/NOTICE. Refresh from extracted repositories with bun scripts/vendor-ui.ts /path/to/bklit-ui /path/to/Amicro--Micro-transitions-. The script bundles the chart entry and registry TSX components, maps framer-motion imports to motion/react, emits utility styles and lists named exports. Verify published examples with bun run check:artifacts and check generated export manifests with bun scripts/sdk-catalog.ts --check and bun scripts/tds-catalog.ts --check.

Output also supports article fragments using the three Tempo document templates (brief, essay, post). Document mode sanitizes content, checks it with the Tempo document linter, and loads the official stylesheet and enhancer. Use React app mode for interactive code. Image creation and opt-in screenshot review remain separate Workers AI services. Iceman accepts text only.
