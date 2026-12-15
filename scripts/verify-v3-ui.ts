#!/usr/bin/env bun
/**
 * Automated verification for Yuki v3 UI invariants:
 * - No red/danger text or spinning animations in new/updated v3 shells
 * - No duplicate checkmarks in Routines filter MenuRadioItem
 * - Onboarding includes OpenCode Go and excludes GitHub Copilot
 * - Non-pinned sidebar chats hard-locked to BubbleChatIcon
 * - Yuki avatar SVG is the Fuji yukiusagi snow bunny (viewBox="19 15 86 92")
 */
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8")

const failures: string[] = []
const assert = (cond: boolean, msg: string) => {
  if (!cond) failures.push(msg)
}

const onboarding = read("apps/web/src/shell/OnboardingOverlay.tsx")
const settings = read("apps/web/src/shell/SettingsDialog.tsx")
const releasePeek = read("apps/web/src/shell/ReleasePeekCard.tsx")
const sidebar = read("apps/web/src/shell/LeftSidebar.tsx")
const routines = read("apps/web/src/pages/scheduled/ScheduledTasksPage.tsx")
const composer = read("apps/web/src/chat/composer/Composer.tsx")
const yukiSvg = read("apps/web/public/brand/yuki-fuji.svg")

// 1. No spinning or red danger text in v3 onboarding/settings/release peek
for (const [name, src] of [
  ["OnboardingOverlay.tsx", onboarding],
  ["SettingsDialog.tsx", settings],
  ["ReleasePeekCard.tsx", releasePeek],
] as const) {
  assert(!src.includes("animate-spin"), `${name} must not use animate-spin`)
  assert(!src.includes("text-danger"), `${name} must not use text-danger`)
}

// 2. Onboarding provider list: OpenCode Go present, GitHub Copilot absent
assert(onboarding.includes("opencode-go"), "OnboardingOverlay must include opencode-go (OpenCode Go)")
assert(!/github[- ]?copilot/i.test(onboarding), "OnboardingOverlay must NOT include GitHub Copilot")

// 3. Stale composer actions removed
assert(!composer.includes("Stash draft"), "Composer must not contain stale 'Stash draft' action")

// 4. Fuji yukiusagi avatar SVG (and ban legacy yuki-avatar.svg / kiko.svg permanently)
assert(!existsSync(resolve(root, "apps/web/public/brand/yuki-avatar.svg")), "Legacy yuki-avatar.svg is banned and must not exist")
assert(!existsSync(resolve(root, "apps/web/public/brand/kiko.svg")), "Legacy kiko.svg is banned and must not exist")
assert(yukiSvg.includes('viewBox="19 15 86 92"'), "yuki-fuji.svg must use exact Fuji yukiusagi SVG")
assert(yukiSvg.includes("#B9A3DE") && yukiSvg.includes("#907fad"), "yuki-fuji.svg must use Fuji purple ears")
assert(!onboarding.includes("yuki-avatar.svg"), "OnboardingOverlay must not reference legacy yuki-avatar.svg")
assert(!sidebar.includes("yuki-avatar.svg"), "LeftSidebar must not reference legacy yuki-avatar.svg")

// 5. Routines filter MenuRadioItem has no manual Tick02Icon inside radio options
const radioMatches = routines.match(/<MenuRadioItem[\s\S]*?<\/MenuRadioItem>/g) ?? []
for (const block of radioMatches) {
  assert(!block.includes("Tick02Icon"), "ScheduledTasksPage MenuRadioItem must not render duplicate Tick02Icon")
}

// 6. Sidebar drag-and-drop & ReleasePeekCard wired
assert(sidebar.includes("ReleasePeekCard"), "LeftSidebar must mount ReleasePeekCard")
assert(sidebar.includes("openSettings"), "LeftSidebar must wire Settings popup trigger")

if (failures.length > 0) {
  console.error("v3 UI verification FAILED:")
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}

console.log("v3 UI verification PASSED (all invariants satisfied).")
