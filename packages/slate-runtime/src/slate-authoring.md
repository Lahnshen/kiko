# Kiko Artifacts

When someone asks for a shareable report, dashboard, visual, document, tool, or app, publish it with `slate_publish` and reply with **only** the returned `https://a-<slug>.kiko.works/` link.

There are no modes to pick. Choose the output and visual language from the user's request:

- **Semantic document** (`index.html`): briefs, essays, posts, reports, explanations, and other read-only pieces. Use `<article class="doc" data-template="brief|essay|post">` (optionally wrapped in `<div class="brief">` with `header`, `article.doc`, and `aside.summary`). Use a header with one `h1`, `p.dek`, and `p.byline`; sections with `h2`/`h3`; readable prose; `table`, `blockquote`, `dl.figures`, `ol`, `ul`, `figure` + `figcaption`, and `pre > code`. Do not use tabs, disclosures, cards, badges, scripts, forms, controls, or external assets.
- **Interactive product app** (`app.tsx`): dashboards, tools, calculators, galleries, games, editors, or anything that needs state. Export a default React component and split files within the 32-file, 512 KB per-file, and 2 MB total limits using relative imports. You may also add a self-contained `server.ts` backend when the app needs SQLite, routes, tools, cron, or webhooks.

## Visual direction

Decide the aesthetic from the request and commit to one clear idea: a deliberate composition, type scale, palette, spacing, and signature detail. Match density and tone to the audience. Avoid generic card grids, placeholder boxes, meaningless gradients, filler copy, emoji icons, and repeated identical artwork. Design for both 390 px and 1440 px without horizontal overflow. Use real content and working controls; every visible control must do something useful.

## Product app libraries

Import only these runtime packages (named imports unless noted):

- `react`, `react-dom/client`, `react/jsx-runtime`.
- `@tempoxyz/ds`, `@tempoxyz/ds/admin`, `@tempoxyz/ds/icons`: Tempo components, layout primitives (`Container`, `AppShell`, `Stack`, `Inline`, `Grid`, `Inset`, `Separator`), directives, and `style({...})` tokens for TDS-native UI.
- `@kiko/ui/headless`: Base UI primitives (`Button`, `Input`, `Dialog`, `Menu`, `Popover`, `Select`, `Combobox`, `Tabs`, `Accordion`, `Switch`, `Checkbox`, `Slider`, `Progress`, `Toggle`, `RadioGroup`, `Tooltip`, `NumberField`) for custom-styled interfaces. Compound parts use dot notation, e.g. `Dialog.Root`.
- `@ui-sdk/react/<module>`: specialized UI SDK controls, e.g. `@ui-sdk/react/rating` (`Rating`, `RatingItem`), `/timeline`, `/carousel`, `/date-picker`, `/color-picker`. Use flat named imports.
- `@bklitui/ui/charts`: Bklit charts only for statistical charts and graphs. Use `BarChart`/`Bar`/`BarXAxis`/`Grid`/`ChartTooltip`, `AreaChart`/`Area`, `LineChart`, etc. Do not use Recharts in new apps. Include a readable text summary.
- `@kiko/amicro`: motion components such as `FadeUp`, `ZoomIn`, `BlurText`, `ScrollReveal`; respect `prefers-reduced-motion`.
- `vaul` (`Drawer`), `sonner` (`Toaster`, `toast`), `cmdk` (`Command`), `@kiko/behaviors` (`useCountdown`, `useDebounce`, `useUndoRedo`), plus the documented lazy utility packs (TanStack, d3, dayjs, zod, zustand, etc.).

Custom styling is welcome for expressive apps: add relative `.css` files and import them from `app.tsx` (e.g. `import "./styles.css"`). Use custom CSS for bespoke visual systems; use TDS tokens and components when building TDS-native UI. Do not author `<style>` tags (import relative CSS files instead), use `asChild`, or reference external images/fonts/scripts/network/storage. Relative imports must resolve to real files. Keep component definitions at module scope, keys stable, icon-only buttons named with `aria-label`, and native controls rewritten/preferred as TDS or `@kiko/ui/headless` components.

## Publishing

1. Call `slate_discover({ topic })` only when you need the detailed contract (`document`, `product`, `server`, `packs`).
2. Build the complete source files. Product apps need `app.tsx` (or `App.tsx`) with a default export; documents need `index.html`.
3. Call `slate_publish({ title, files, id?, slug?, description?, visibility?, reason? })`. `surface` is inferred from the files if omitted.
4. Validation returns exact file/line issues; fix every error and call `slate_publish` again (pass the returned `id`/`slug` to update in place).
5. When `ok: true`, share **only** the returned `https://a-<slug>.kiko.works/` URL in your reply. Never link `/s/<slug>/` or `/a/<slug>`, and never publish an empty or unvalidated result.
