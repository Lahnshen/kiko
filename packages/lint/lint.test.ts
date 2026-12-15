import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { checkClientArchitecture } from "./check"

type OxlintDiagnostic = { code: string; message: string; filename: string }

const repoRoot = join(import.meta.dir, "../..")
const oxlintBin = join(repoRoot, "node_modules/.bin/oxlint")
const pluginPath = join(import.meta.dir, "index.ts")

describe("kiko/effect-run-at-boundary", () => {
  let workDir = ""
  const diagnosticsByFile = new Map<string, OxlintDiagnostic[]>()

  const writeFixture = (relPath: string, code: string) => {
    const full = join(workDir, relPath)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, code, "utf8")
  }

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "kiko-lint-test-"))
    const configPath = join(workDir, ".oxlintrc.json")
    writeFileSync(
      configPath,
      JSON.stringify({
        jsPlugins: [pluginPath],
        rules: { "no-unused-vars": "off", "kiko/effect-run-at-boundary": "error" },
        overrides: [{ files: ["**/*.test.ts"], rules: { "kiko/effect-run-at-boundary": "off" } }],
      }),
    )
    writeFixture(
      "src/service.ts",
      [
        'import * as Effect from "effect/Effect"',
        'import * as Scope from "effect/Scope"',
        "export const a = () => Effect.runPromise(Effect.void)",
        "export const b = () => Effect.runSync(Effect.void)",
        "export const c = () => Effect.runFork(Effect.void)",
        "export const d = () => Effect.runPromiseExit(Effect.void)",
        "export const e = () => Scope.makeUnsafe()",
      ].join("\n"),
    )
    writeFixture(
      "src/boundary.ts",
      [
        'import * as Effect from "effect/Effect"',
        "declare const runtime: { runPromise: (e: unknown) => Promise<void> }",
        "export const handler = () => runtime.runPromise(Effect.void)",
        "export const program = Effect.gen(function* () { yield* Effect.void })",
        "export const runner = { run: () => 1 }.run()",
      ].join("\n"),
    )
    writeFixture("src/service.test.ts", 'import * as Effect from "effect/Effect"\nEffect.runSync(Effect.void)')
    const proc = Bun.spawnSync([oxlintBin, "-c", configPath, "--format=json", join(workDir, "src")], {
      cwd: workDir,
      stdout: "pipe",
      stderr: "pipe",
    })
    const parsed = JSON.parse(proc.stdout.toString("utf8").trim()) as { diagnostics?: OxlintDiagnostic[] }
    for (const diag of parsed.diagnostics ?? []) {
      const rel = diag.filename.replace(/\\/g, "/").replace(`${workDir}/`, "")
      diagnosticsByFile.set(rel, [...(diagnosticsByFile.get(rel) ?? []), diag])
    }
  })

  afterAll(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true })
  })

  it("reports every Effect.run* and Scope.makeUnsafe call with the fix in the message", () => {
    const diags = diagnosticsByFile.get("src/service.ts") ?? []
    expect(diags.map((d) => d.code)).toEqual(Array(5).fill("kiko(effect-run-at-boundary)"))
    expect(diags.filter((d) => d.message.includes("ManagedRuntime")).length).toBe(5)
  })

  it("allows runtime.runPromise, Effect.gen and unrelated .run calls", () => {
    expect(diagnosticsByFile.get("src/boundary.ts") ?? []).toEqual([])
  })

  it("is off where the config turns it off", () => {
    expect(diagnosticsByFile.get("src/service.test.ts") ?? []).toEqual([])
  })
})

describe("kiko/rpc-failure-through-typed-helper", () => {
  it("reports Effect.mapError(toRpcFailure) with the fix in the message, and allows asRpcFailure and other mappers", () => {
    const workDir = mkdtempSync(join(tmpdir(), "kiko-lint-rpc-"))
    try {
      writeFileSync(
        join(workDir, ".oxlintrc.json"),
        JSON.stringify({ jsPlugins: [pluginPath], rules: { "no-unused-vars": "off", "kiko/rpc-failure-through-typed-helper": "error" } }),
      )
      mkdirSync(join(workDir, "src"))
      writeFileSync(
        join(workDir, "src/handler.ts"),
        [
          'import * as Effect from "effect/Effect"',
          "declare const toRpcFailure: (e: unknown) => Error",
          "declare const asRpcFailure: <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.Effect<A, Error, R>",
          "declare const other: (e: unknown) => Error",
          "export const bad = Effect.fail(1).pipe(Effect.mapError(toRpcFailure))",
          "export const good = Effect.fail(1).pipe(asRpcFailure)",
          "export const elsewhere = Effect.fail(1).pipe(Effect.mapError(other))",
        ].join("\n"),
      )
      const proc = Bun.spawnSync([oxlintBin, "-c", join(workDir, ".oxlintrc.json"), "--format=json", join(workDir, "src")], { cwd: workDir, stdout: "pipe" })
      const diags = (JSON.parse(proc.stdout.toString("utf8").trim()) as { diagnostics?: OxlintDiagnostic[] }).diagnostics ?? []
      expect(diags.map((d) => d.code)).toEqual(["kiko(rpc-failure-through-typed-helper)"])
      expect(diags[0]?.message).toContain("asRpcFailure")
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  })
})

describe("kiko/self-through-support", () => {
  it("reports SELF imported straight from cloudflare:test, with the support module in the message", () => {
    const workDir = mkdtempSync(join(tmpdir(), "kiko-lint-self-"))
    try {
      writeFileSync(
        join(workDir, ".oxlintrc.json"),
        JSON.stringify({ jsPlugins: [pluginPath], rules: { "no-unused-vars": "off", "kiko/self-through-support": "error" } }),
      )
      mkdirSync(join(workDir, "test"))
      writeFileSync(join(workDir, "test/direct.test.ts"), ['import { env, SELF } from "cloudflare:test"', "export const used = [env, SELF]"].join("\n"))
      writeFileSync(join(workDir, "test/through-support.test.ts"), ['import { env } from "cloudflare:test"', 'import { SELF } from "./support/self.js"', "export const used = [env, SELF]"].join("\n"))
      const proc = Bun.spawnSync([oxlintBin, "-c", join(workDir, ".oxlintrc.json"), "--format=json", join(workDir, "test")], { cwd: workDir, stdout: "pipe" })
      const diags = (JSON.parse(proc.stdout.toString("utf8").trim()) as { diagnostics?: OxlintDiagnostic[] }).diagnostics ?? []
      expect(diags.map((d) => d.code)).toEqual(["kiko(self-through-support)"])
      expect(diags[0]?.message).toContain("./support/self.js")
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  })
})

describe("client architecture (packages/lint/check.ts)", () => {
  it("enforces the 4-tier client DAG, zero cycles and dead-file reachability", () => {
    const badClient = new Map([
      ["packages/client/src/contracts/a.ts", `import { x } from "../state/b"`],
      ["packages/client/src/state/b.ts", `export const x = 1`],
      ["packages/client/src/dead.ts", `export const unused = true`],
    ])
    const consumers = new Map([["apps/web/src/app.tsx", `import "@kiko/client/contracts/a"`]])
    const errors = checkClientArchitecture(badClient, consumers)
    expect(errors.some((e) => e.includes("client tier-0 module must not import tier-2"))).toBe(true)
    expect(errors.some((e) => e.includes("packages/client/src/dead.ts: dead client file"))).toBe(true)

    const cyclicClient = new Map([
      ["packages/client/src/shared/a.ts", `import { b } from "./b"\nexport const a = () => b()`],
      ["packages/client/src/shared/b.ts", `import { a } from "./a"\nexport const b = () => a()`],
    ])
    expect(
      checkClientArchitecture(cyclicClient, new Map([["apps/web/src/app.tsx", `import "@kiko/client/shared/a"`]])).some((e) =>
        e.includes("client import cycle:"),
      ),
    ).toBe(true)

    const cleanClient = new Map([
      ["packages/client/src/contracts/a.ts", `export type A = string`],
      ["packages/client/src/lib/decode.ts", `const w = new Worker(new URL("./decode.worker.ts", import.meta.url))`],
      ["packages/client/src/lib/decode.worker.ts", `export const worker = true`],
      ["packages/client/src/timeline/t.ts", `import type { A } from "../contracts/a"\nimport "../lib/decode"\nexport const t: A = "ok"`],
    ])
    const cleanConsumers = new Map([["apps/web/src/app.tsx", `import "@kiko/client/timeline/t"`]])
    expect(checkClientArchitecture(cleanClient, cleanConsumers)).toEqual([])
  })
})
