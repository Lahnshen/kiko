import { readFileSync, readdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const HERE = dirname(fileURLToPath(import.meta.url))
const UI_DIR = resolve(HERE, "..")
const CSS_PATH = resolve(HERE, "../../styles/yuki-components.css")
const UI_SDK_CSS_PATH = resolve(HERE, "../../styles/yuki-ui-sdk.css")
const CSS = readFileSync(CSS_PATH, "utf8")
const UI_SDK_CSS = readFileSync(UI_SDK_CSS_PATH, "utf8")

describe("yuki-components.css token & design hygiene", () => {
  it("wraps all rules inside @layer yuki", () => {
    expect(CSS).toContain("@layer ui-sdk, yuki;")
    expect(CSS).toContain("@layer yuki {")
  })

  it("contains zero shadcn/Tailwind color tokens or raw literal colors", () => {
    const stripped = CSS.replace(/\/\*[\s\S]*?\*\//g, "")

    // Forbidden shadcn CSS variables (not prefixed with --yk-, --cds-, or --ui-)
    const forbiddenVars = [
      "--card",
      "--card-foreground",
      "--popover",
      "--popover-foreground",
      "--muted",
      "--muted-foreground",
      "--ring",
      "--foreground",
      "--background",
      "--primary",
      "--primary-foreground",
      "--secondary",
      "--secondary-foreground",
      "--destructive",
      "--destructive-foreground",
      "--accent",
      "--accent-foreground",
      "--border",
      "--input",
    ]
    for (const token of forbiddenVars) {
      const re = new RegExp(`var\\(${token}(?:\\)|\\s*,)`)
      expect(stripped, `forbidden shadcn token ${token}`).not.toMatch(re)
    }

    // Zero raw hex colors or raw rgb()/hsl()/oklch() literals
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(stripped).not.toMatch(/\b(?:rgb|rgba|hsl|hsla|oklch)\s*\(/i)
  })

  it("never uses curved-corner inset left-bar stripes or edge-to-edge zero inline padding", () => {
    expect(CSS).not.toMatch(/inset\s+\d+px\s+0\s+0/i)
    expect(UI_SDK_CSS).not.toMatch(/inset\s+\d+px\s+0\s+0/i)
    expect(CSS).not.toContain("--yk-orange")
    expect(UI_SDK_CSS).not.toContain("--yk-orange")
    expect(UI_SDK_CSS).not.toMatch(/html\[data-surface="inline"\]\s+body[^{]*\{\s*padding:\s*0\s*;?\s*\}/)
  })

  it("restricts --yk-font-mono exclusively to code and diff selectors, never kbd or general UI", () => {
    const blocks = [...CSS.matchAll(/([^{}]+)\{([^{}]+)\}/g)]
    const monoSelectors: string[] = []
    for (const [, rawSel, body] of blocks) {
      if (!rawSel || !body) continue
      if (body.includes("--yk-font-mono")) {
        monoSelectors.push(rawSel.trim())
      }
    }

    expect(monoSelectors.length).toBeGreaterThan(0)
    for (const selector of monoSelectors) {
      expect(
        /(?:code|pre|code-block|diff)/i.test(selector),
        `--yk-font-mono used outside code/diff in selector: ${selector}`,
      ).toBe(true)
      expect(selector).not.toMatch(/\bkbd\b/i)
    }

    // kbd must explicitly inherit font-family (Allo sans, never mono)
    const kbdRule = CSS.match(/\[data-slot="kbd"\]\s*\{([^}]+)\}/)
    expect(kbdRule?.[1]).toContain("font-family: inherit")
  })

  it("applies --yk-font-title to all headings and overlay/card/empty titles", () => {
    const titleBlock = CSS.match(/([^{}]+)\{[^}]*font-family:\s*var\(--yk-font-title\)[^}]*\}/)
    expect(titleBlock).toBeTruthy()
    const selector = titleBlock?.[1] ?? ""
    for (const required of [
      "h1",
      "h2",
      "h3",
      "h4",
      '[data-slot="heading"]',
      '[data-slot="card-title"]',
      '[data-slot="dialog-title"]',
      '[data-slot="alert-dialog-title"]',
      '[data-slot="drawer-title"]',
      '[data-slot="sheet-title"]',
      '[data-slot="empty-title"]',
    ]) {
      expect(selector, `missing title selector ${required}`).toContain(required)
    }
  })

  it("supports both prefers-reduced-motion media query and html[data-reduced-motion='true']", () => {
    expect(CSS).toContain("@media (prefers-reduced-motion: reduce)")
    expect(CSS).toContain('html[data-reduced-motion="true"]')
  })

  it("styles every custom non-ui-sdk data-slot rendered across src/ui/", () => {
    // Slots owned by yuki-ui-sdk.css (rendered by @ui-sdk/web custom elements)
    const uiSdkOwnedPrefixes = [
      "accordion",
      "alert-dialog-backdrop",
      "alert-dialog-close",
      "alert-dialog-content",
      "alert-dialog-description",
      "alert-dialog-trigger",
      "autocomplete",
      "avatar-fallback",
      "calendar",
      "carousel",
      "checkbox",
      "collapsible",
      "color-picker",
      "combobox",
      "command-empty",
      "command-group",
      "command-input",
      "command-item",
      "command-list",
      "command-separator",
      "command-shortcut",
      "date-input",
      "date-picker",
      "dialog-backdrop",
      "dialog-close",
      "dialog-content",
      "dialog-description",
      "dialog-trigger",
      "drawer-backdrop",
      "drawer-close",
      "drawer-content",
      "drawer-description",
      "drawer-trigger",
      "field-description",
      "field-error",
      "field-group",
      "field-label",
      "field-legend",
      "field-set",
      "file-input",
      "hover-card",
      "image-cropper",
      "input",
      "label",
      "listbox",
      "menu",
      "menubar",
      "meter-indicator",
      "meter-label",
      "meter-track",
      "meter-value",
      "navigation-menu",
      "number-input",
      "otp-input",
      "pagination",
      "password-input-toggle",
      "popover",
      "progress-indicator",
      "progress-label",
      "progress-track",
      "progress-value",
      "radio",
      "rating",
      "resizable-handle",
      "resizable-panel",
      "scroll-area",
      "segmented-control",
      "select-content",
      "select-group",
      "select-item",
      "select-list",
      "select-separator",
      "select-trigger",
      "select-value",
      "separator",
      "slider",
      "switch",
      "tabs",
      "textarea",
      "time-input",
      "timeline",
      "toast",
      "toggle",
      "token-input",
      "toolbar",
      "tooltip",
      "tree",
      "trigger-menu",
      "waterfall",
    ]
    const uiSdkExactRoots = new Set([
      "alert-dialog",
      "avatar",
      "command",
      "dialog",
      "drawer",
      "field",
      "meter",
      "native-select-optgroup",
      "native-select-option",
      "password-input",
      "progress",
      "resizable",
      "select",
    ])

    function isUiSdkSlot(slot: string): boolean {
      if (uiSdkExactRoots.has(slot)) return true
      // Explicitly styled custom sub-slots that start with a ui-sdk prefix
      if (
        slot === "command-dialog" ||
        slot === "command-input-wrapper" ||
        slot === "command-input-icon" ||
        slot === "input-group" ||
        slot.startsWith("input-group-") ||
        slot === "select-trigger-icon" ||
        slot === "resizable-handle-grip" ||
        slot === "password-input-control" ||
        slot === "field-separator" ||
        slot === "progress-header" ||
        slot === "meter-header"
      ) {
        return false
      }
      return uiSdkOwnedPrefixes.some((prefix) => slot === prefix || slot.startsWith(`${prefix}-`))
    }

    const customSlots = new Set<string>()
    for (const file of readdirSync(UI_DIR)) {
      if (!file.endsWith(".ts")) continue
      const src = readFileSync(resolve(UI_DIR, file), "utf8")
      for (const match of src.matchAll(/"data-slot":\s*"([a-z0-9-]+)"/g)) {
        const slot = match[1]
        if (slot && !isUiSdkSlot(slot)) {
          customSlots.add(slot)
        }
      }
    }

    expect(customSlots.size).toBeGreaterThan(50)
    const missing = [...customSlots].filter((slot) => !CSS.includes(`[data-slot="${slot}"]`)).sort()
    expect(missing).toEqual([])
  })
})
