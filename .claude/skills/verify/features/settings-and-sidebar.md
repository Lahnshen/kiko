# Settings Dialog & Left Sidebar

## Sub-features
- SettingsDialog side-by-side layout on desktop (`flex-row max-md:flex-col`) and top strip on mobile
- General tab: Theme cards, editable Timezone `<select>`, clearable quiet hours / morning brief, visible `Switch` off-state track, 28px subagent targets
- Maintenance tab: `.zip` backup export, honest Diagnostics loading/error states, SW-clearing cache reset
- LeftSidebar sections: `0` count swaps cleanly to `...` on hover/focus/popup-open without permanent overlap

## How to get to it (user POV)
- Click gear icon in LeftSidebar footer (or `Cmd/Ctrl+,`) for Settings
- Hover section folders and chat rows in LeftSidebar

## Driving it with verify-v3-ui and Chromium
```bash
export PATH="$HOME/.bun/bin:$PATH"
bun scripts/verify-v3-ui.ts
bun test apps/web/src/typography.test.ts apps/web/src/components/ui/ui.test.ts
```
Observable end state:
- `verify-v3-ui.ts` prints `PASSED`
- `typography.test.ts` and `ui.test.ts` pass with 0 violations
- Visually on desktop (`>= 768px`), `[data-settings-dialog]` renders `aside` on the left and main pane on the right (never stacked vertically), and section row `...` triggers stay hidden (`opacity: 0`) when not hovered.

## Gotchas
- Never use `group-has-[[aria-expanded=true]]/row` on `rowEnd` in `LeftSidebar.tsx` — the section folder toggle itself has `aria-expanded={!collapsed}`, which would force `...` visible permanently on every open section.
- `DialogPopup` defaults to `flex-col`; inner multi-column layouts must explicitly set `flex-row max-md:flex-col`.
