#!/usr/bin/env bun
/**
 * Deterministically syncs the Yuki v3 token subset needed by sandboxed artifacts
 * directly from apps/web-react/src/tokens.css (Lighter theme, Dusk accent,
 * typography, radii, spacing, control heights, motion, and chart palette).
 *
 * Run directly (`bun scripts/sync-yuki-tokens.ts`) or imported by tests to assert zero drift.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ALLOWED_VAR_PREFIXES = [
  "--yk-n-",
  "--yk-a-",
  "--yk-green",
  "--yk-blue",
  "--yk-amber",
  "--yk-red",
  "--yk-white",
  "--yk-black",
  "--yk-viz-",
  "--yk-tint-",
  "--yk-bg-",
  "--yk-state-",
  "--yk-fill-",
  "--yk-menu-",
  "--yk-skeleton",
  "--yk-group-band",
  "--yk-edge-top",
  "--yk-text-",
  "--yk-line",
  "--yk-accent",
  "--yk-caret",
  "--yk-success",
  "--yk-info",
  "--yk-warning",
  "--yk-danger",
  "--yk-haze-",
  "--yk-btn-",
  "--yk-switch-",
  "--yk-focus",
  "--yk-shadow-",
  "--yk-font-",
  "--yk-radius-",
  "--yk-hairline",
  "--yk-space-",
  "--yk-control",
  "--yk-icon",
  "--yk-badge",
  "--yk-dur-",
  "--yk-ease-",
  "--yk-z-",
  "--cds-font-size-",
  "--cds-leading-",
  "--cds-tracking-",
  "--cds-chart-",
] as const

const EXCLUDED_VARS = new Set([
  "--yk-font-serif",
  "--yk-btn-disabled-opacity",
])

function shouldKeepVar(name: string): boolean {
  if (EXCLUDED_VARS.has(name)) return false
  return ALLOWED_VAR_PREFIXES.some((prefix) => name.startsWith(prefix))
}

interface CssBlock {
  readonly selector: string
  readonly decls: readonly string[]
}

function extractTopLevelBlocks(css: string): readonly CssBlock[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "")
  const blocks: CssBlock[] = []
  let i = 0
  const n = withoutComments.length

  while (i < n) {
    while (i < n && /\s/.test(withoutComments[i]!)) i++
    if (i >= n) break

    const headerStart = i
    while (i < n && withoutComments[i] !== "{") i++
    if (i >= n) break
    const selector = withoutComments.slice(headerStart, i).trim().replace(/\s+/g, " ")
    i++ // skip '{'

    let depth = 1
    const bodyStart = i
    while (i < n && depth > 0) {
      if (withoutComments[i] === "{") depth++
      else if (withoutComments[i] === "}") depth--
      i++
    }
    const body = withoutComments.slice(bodyStart, i - 1)

    // Skip @media / @theme / @keyframes blocks; we only want top-level token selector blocks
    if (selector.startsWith("@")) continue
    if (
      selector !== ":root, [data-theme=\"lighter\"]" &&
      selector !== ":root, [data-accent=\"dusk\"]" &&
      selector !== ":root" &&
      selector !== ":root, [data-theme], [data-accent]"
    ) {
      continue
    }

    const decls: string[] = []
    for (const rawDecl of body.split(";")) {
      const trimmed = rawDecl.trim().replace(/\s+/g, " ")
      if (!trimmed.startsWith("--")) continue
      const colonIdx = trimmed.indexOf(":")
      if (colonIdx === -1) continue
      const varName = trimmed.slice(0, colonIdx).trim()
      if (!shouldKeepVar(varName)) continue
      decls.push(`${trimmed};`)
    }
    if (decls.length > 0) {
      blocks.push({ selector, decls })
    }
  }

  return blocks
}

export function generateYukiTokensCss(tokensCssSource: string): string {
  const blocks = extractTopLevelBlocks(tokensCssSource)
  const sections: string[] = [
    "/* AUTO-GENERATED from apps/web-react/src/tokens.css via packages/artifact-runtime/scripts/sync-yuki-tokens.ts */",
    "/* Do not edit by hand — run `bun --cwd packages/artifact-runtime run sync-tokens` to regenerate. */",
    "",
    "@layer ui-sdk, yuki;",
    "",
    "@layer yuki {",
  ]

  for (const block of blocks) {
    sections.push(`${block.selector} {`)
    for (const decl of block.decls) {
      sections.push(`  ${decl}`)
    }
    sections.push("}")
    sections.push("")
  }

  // Derived artifact tokens & @ui-sdk/core token bridge (100% derived from synced --yk-* tokens, zero literal colors)
  sections.push(`:root, [data-theme], [data-accent] {
  color-scheme: dark;
  --yk-orange: var(--yk-tint-orange);
  --yk-artifact-measure: 720px;
  --yk-focus-ring: 0 0 0 1px var(--yk-line-stronger);

  /* @ui-sdk/core token bridge — every ui-sdk component reads these and inherits Yuki automatically */
  --ui-background: transparent;
  --ui-foreground: var(--yk-text-primary);
  --ui-muted: var(--yk-state-hover);
  --ui-muted-foreground: var(--yk-text-muted);
  --ui-border: var(--yk-line);
  --ui-input: transparent;
  --ui-primary: var(--yk-text-primary);
  --ui-primary-foreground: var(--yk-n-1);
  --ui-destructive: var(--yk-danger);
  --ui-ring: var(--yk-line-stronger);
  --ui-ring-border: var(--yk-line-stronger);
  --ui-overlay: var(--yk-bg-scrim);
  --ui-shadow: var(--yk-edge-top), var(--yk-shadow-overlay);
  --ui-radius: var(--yk-radius-card);
  --ui-spacing: var(--yk-space-1);
  --ui-font-size: var(--cds-font-size-body);
  --ui-line-height: calc(20 / 14);
  --ui-font-sans: var(--yk-font-sans);
  --ui-font-mono: var(--yk-font-mono);
  --ui-icon-size: var(--yk-icon);
}`)
  sections.push("}")
  sections.push("")

  return sections.join("\n")
}

const THIS_FILE = fileURLToPath(import.meta.url)
const IS_MAIN = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(THIS_FILE)

if (IS_MAIN) {
  const pkgDir = join(dirname(THIS_FILE), "..")
  const repoRoot = join(pkgDir, "../..")
  const sourcePath = join(repoRoot, "apps/web-react/src/tokens.css")
  const outPath = join(pkgDir, "src/styles/yuki-tokens.css")
  const source = readFileSync(sourcePath, "utf8")
  const generated = generateYukiTokensCss(source)
  writeFileSync(outPath, generated, "utf8")
  console.log(`Synced Yuki tokens -> ${outPath} (${generated.length} bytes)`)
}
