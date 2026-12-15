import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const oxlint = join(import.meta.dirname, "../../../node_modules/.bin/oxlint")
const RULE = "kiko-web/no-unreasoned-state-sync"

let dir = ""

const lint = (name: string, code: string): ReadonlyArray<{ readonly code: string; readonly message: string }> => {
  writeFileSync(join(dir, name), code)
  const run = spawnSync(oxlint, ["-c", join(dir, ".oxlintrc.json"), "--format", "json", join(dir, name)], { encoding: "utf8" })
  return JSON.parse(run.stdout).diagnostics
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "kiko-web-lint-"))
  writeFileSync(
    join(dir, ".oxlintrc.json"),
    JSON.stringify({ jsPlugins: [join(import.meta.dirname, "../lint/index.ts")], rules: { "no-unused-vars": "off", [RULE]: "error" } }),
  )
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe(RULE, () => {
  it("reports every effect hook, including member calls", () => {
    const found = lint(
      "Panel.tsx",
      `import React, { useEffect } from "react"
export function Panel() {
  useEffect(() => {}, [])
  React.useLayoutEffect(() => {})
  React.useInsertionEffect(() => {})
  return null
}
`,
    )
    expect(found.filter((d) => d.code.includes("no-unreasoned-state-sync"))).toHaveLength(3)
  })

  it("ignores comments, strings and lookalike names", () => {
    const found = lint(
      "Quiet.tsx",
      `// useEffect(() => {})
const label = "useEffect(() => {})"
const pipeline = Effect.matchCauseEffect(effect, {})
const alias = useEffect
export { label, pipeline, alias }
`,
    )
    expect(found).toHaveLength(0)
  })

  it("accepts an effect whose suppression names what it syncs with", () => {
    const found = lint(
      "Kept.tsx",
      `import { useEffect } from "react"
export function Kept() {
  // oxlint-disable-next-line ${RULE} -- resize listener on window while mounted
  useEffect(() => {}, [])
  return null
}
`,
    )
    expect(found).toHaveLength(0)
  })

  it("rejects a suppression without a reason", () => {
    const found = lint(
      "Bare.tsx",
      `import { useEffect } from "react"
export function Bare() {
  // oxlint-disable-next-line ${RULE}
  useEffect(() => {}, [])
  return null
}
`,
    )
    expect(found.map((d) => d.message)).toEqual([expect.stringContaining("Say what this effect keeps in step")])
  })
})
