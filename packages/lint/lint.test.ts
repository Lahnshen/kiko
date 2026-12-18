import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { checkClientArchitecture, checkServerVersionDrift } from "./check"
import { auditPackageCompleteness, formatPackageAuditReport } from "./package-audit"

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

describe("server version drift (packages/lint/check.ts)", () => {
  it("reports no problem when the control plane matches the newest release", () => {
    expect(
      checkServerVersionDrift(
        `const RELEASE_CHANGELOG = [\n  { version: "0.3.25" },\n  { version: "0.3.24" },\n]`,
        `// comments are allowed in wrangler.jsonc\n{ "vars": { "KIKO_SERVER_VERSION": "0.3.25" } }`,
      ),
    ).toBeNull()
  })

  it("reports a problem when the versions differ", () => {
    expect(
      checkServerVersionDrift(
        `const RELEASE_CHANGELOG = [{ version: "0.3.26" }]`,
        `{ "vars": { "KIKO_SERVER_VERSION": "0.3.25" } }`,
      ),
    ).toBe(
      "apps/control-plane/wrangler.jsonc: KIKO_SERVER_VERSION (0.3.25) must equal the newest release in packages/protocol/src/releases.ts (0.3.26)",
    )
  })

  it("reports a problem when either version is missing", () => {
    expect(checkServerVersionDrift(`const RELEASE_CHANGELOG = []`, `{ "vars": { "KIKO_SERVER_VERSION": "0.3.25" } }`)).toBe(
      "apps/control-plane/wrangler.jsonc: KIKO_SERVER_VERSION (0.3.25) must equal the newest release in packages/protocol/src/releases.ts (missing)",
    )
    expect(checkServerVersionDrift(`const RELEASE_CHANGELOG = [{ version: "0.3.25" }]`, `{ "vars": {} }`)).toBe(
      "apps/control-plane/wrangler.jsonc: KIKO_SERVER_VERSION (missing) must equal the newest release in packages/protocol/src/releases.ts (0.3.25)",
    )
  })
})

describe("package completeness audit (packages/lint/package-audit.ts)", () => {
  const writeFiles = (root: string, files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content, "utf8")
    }
  }

  const withFixture = (overrides: Record<string, string> | undefined, run: (root: string) => void) => {
    const root = mkdtempSync(join(tmpdir(), "kiko-pkg-audit-"))
    try {
      const base: Record<string, string> = {
        "packages/protocol/src/index.ts": `export const FOLLOWUPS_TOOL = "suggest_followups"\n`,
        "packages/protocol/src/html-render.ts": `export const HTML_RENDER_TOOL_NAME = "html_render"\n`,
        "packages/protocol/src/packages/index.ts": [
          `export const ExclusiveSlotName = Schema.Literals([`,
          `  "agent.loop",`,
          `  "chat.message",`,
          `  "theme.tokens",`,
          `  "fonts.pack",`,
          `  "icons.pack",`,
          `])`,
          `export const AdditiveSlotName = Schema.Literals([`,
          `  "sidebar.nav",`,
          `  "message.blockRenderer",`,
          `])`,
        ].join("\n"),
        "packages/protocol/src/packages/builtins.ts": [
          `export const BUILTIN_PACKAGE_SPECS = [`,
          `  defineBuiltinPackage({ id: "@tock/agent-pi", exclusiveSlots: [{ slot: "agent.loop" }] }),`,
          `  defineBuiltinPackage({ id: "@tock/memory", tools: ["memory_search"], rpcHandlers: ["memory"] }),`,
          `  defineBuiltinPackage({ id: "@tock/files", tools: ["file_read"], rpcHandlers: ["files"] }),`,
          `  defineBuiltinPackage({ id: "@tock/visuals", tools: ["html_render", "suggest_followups"] }),`,
          `  defineBuiltinPackage({ id: "@tock/chat-bubbles", exclusiveSlots: [{ slot: "chat.message" }] }),`,
          `  defineBuiltinPackage({ id: "@tock/theme-yuki", exclusiveSlots: [{ slot: "theme.tokens" }] }),`,
          `  defineBuiltinPackage({ id: "@tock/fonts-yuki", exclusiveSlots: [{ slot: "fonts.pack" }] }),`,
          `  defineBuiltinPackage({ id: "@tock/icons-huge", exclusiveSlots: [{ slot: "icons.pack" }] }),`,
          `]`,
          `export const KERNEL_CORE_TOOLS = new Set(["ask_owner"])`,
          `export const KERNEL_RPC_HANDLERS = new Set(["chat"])`,
        ].join("\n"),
        "apps/server/src/runtime/tools/ui.ts": [
          `import { FOLLOWUPS_TOOL } from "@kiko/protocol"`,
          `import { HTML_RENDER_TOOL_NAME } from "@kiko/protocol/html-render"`,
          `export const tools = [`,
          `  defineTool({ name: "memory_search", description: "search" }),`,
          `  defineTool({ name: "file_read", description: "read" }),`,
          `  defineTool({ name: "ask_owner", description: "ask" }),`,
          `  defineTool({ name: FOLLOWUPS_TOOL, description: "followups" }),`,
          `  defineTool({ name: HTML_RENDER_TOOL_NAME, description: "html" }),`,
          `]`,
        ].join("\n"),
        "apps/server/src/do/handlers/memory.ts": [
          `import { requireInBoxEnabled } from "./inbox-gate"`,
          `export const run = () => requireInBoxEnabled("@tock/memory")`,
        ].join("\n"),
        "apps/server/src/do/handlers/files.ts": `export const run = (reg: any) => reg.isEnabled("@tock/files", "global")\n`,
        "apps/server/src/do/handlers/chat.ts": `export const chatHandlers = {}\n`,
        "apps/server/src/do/handlers/inbox-gate.ts": `export const requireInBoxEnabled = (id: string) => id\n`,
        "apps/web/src/packages/runtime/skins.ts": [
          `const SKIN_SLOT_TIER = {`,
          `  "theme.tokens": 0,`,
          `  "fonts.pack": 1,`,
          `}`,
        ].join("\n"),
        "apps/web/src/chat/Message.tsx": [
          `export function View() {`,
          `  const blocks = useAdditiveSlotEntries("message.blockRenderer")`,
          `  const icon = useIconOverride("search")`,
          `  return (`,
          `    <ExclusiveSlot`,
          `      name="chat.message"`,
          `    >`,
          `      <AdditiveSlot name="sidebar.nav" />`,
          `    </ExclusiveSlot>`,
          `  )`,
          `}`,
        ].join("\n"),
        "registry/hello-world/package.json": `{"name":"@tock-ext/hello-world"}\n`,
        "registry/hello-world/src/helper.ts": `export const label = "hello"\n`,
        "registry/hello-world/src/index.ts": [
          `import { definePackage } from "@tock/package-sdk"`,
          `import type { PackageId } from "@kiko/protocol/packages"`,
          `import { useState } from "react"`,
          `import * as Effect from "effect/Effect"`,
          `import { label } from "./helper"`,
          `export const pkg = definePackage({ label, useState, Effect })`,
        ].join("\n"),
      }
      writeFiles(root, { ...base, ...overrides })
      run(root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it("passes on a fully compliant fixture and resolves tool constants", () => {
    withFixture(undefined, (root) => {
      const report = auditPackageCompleteness(root, { enforceSlotMounts: true, enforceRpcGates: true })
      expect(report.ok).toBe(true)
      expect(report.errors).toEqual([])
      expect(report.warnings).toEqual([])
      expect(report.tools.map((t) => `${t.name}:${t.owner}`).sort()).toEqual([
        "ask_owner:kernel",
        "file_read:@tock/files",
        "html_render:@tock/visuals",
        "memory_search:@tock/memory",
        "suggest_followups:@tock/visuals",
      ])
      expect(report.rpcHandlers.map((h) => h.handler)).toEqual(["chat", "files", "memory"])
      expect(report.registryPresent).toBe(true)
      expect(report.registryFilesScanned).toBe(2)
      const formatted = formatPackageAuditReport(report)
      expect(formatted).toContain("Tool Ownership")
      expect(formatted).toContain("Result: PASS (0 errors, 0 warnings)")
    })
  })

  it("catches orphan tools and unresolved tool name constants", () => {
    withFixture(
      {
        "apps/server/src/runtime/tools/extra.ts": [
          `export const extra = [`,
          `  defineTool({ name: "rogue_orphan_tool", description: "bad" }),`,
          `  defineTool({ name: MISSING_CONST, description: "unresolved" }),`,
          `]`,
        ].join("\n"),
      },
      (root) => {
        const report = auditPackageCompleteness(root, { enforceSlotMounts: false, enforceRpcGates: false })
        expect(report.ok).toBe(false)
        expect(report.errors.some((e) => e.category === "tools" && e.subject === "rogue_orphan_tool")).toBe(true)
        expect(report.errors.some((e) => e.category === "tools" && e.subject === "MISSING_CONST")).toBe(true)
      },
    )
  })

  it("catches missing exclusive slot owners and unmounted exclusive/additive slots", () => {
    withFixture(
      {
        "packages/protocol/src/packages/index.ts": [
          `export const ExclusiveSlotName = Schema.Literals(["agent.loop", "chat.message", "chat.header", "theme.tokens", "fonts.pack", "icons.pack"])`,
          `export const AdditiveSlotName = Schema.Literals(["sidebar.nav", "message.blockRenderer", "header.action"])`,
        ].join("\n"),
        "apps/web/src/chat/Ignored.test.tsx": `const x = <ExclusiveSlot name="chat.header" />\nconst y = <AdditiveSlot name="header.action" />\n`,
        "apps/web/src/chat/Commented.tsx": `// <ExclusiveSlot name="chat.header" />\n/* <AdditiveSlot name="header.action" /> */\n`,
      },
      (root) => {
        const strict = auditPackageCompleteness(root, { enforceSlotMounts: true, enforceRpcGates: true })
        expect(strict.ok).toBe(false)
        expect(strict.errors.some((e) => e.category === "exclusiveSlots" && e.message.includes("no default owner") && e.subject === "chat.header")).toBe(true)
        expect(strict.errors.some((e) => e.category === "exclusiveSlots" && e.message.includes("no mount") && e.subject === "chat.header")).toBe(true)
        expect(strict.errors.some((e) => e.category === "additiveSlots" && e.subject === "header.action")).toBe(true)

        const relaxed = auditPackageCompleteness(root, { enforceSlotMounts: false, enforceRpcGates: true })
        expect(relaxed.errors.some((e) => e.category === "exclusiveSlots" && e.message.includes("no default owner"))).toBe(true)
        expect(relaxed.warnings.some((w) => w.category === "exclusiveSlots" && w.subject === "chat.header")).toBe(true)
        expect(relaxed.warnings.some((w) => w.category === "additiveSlots" && w.subject === "header.action")).toBe(true)
      },
    )
  })

  it("catches unowned and ungated DO RPC handlers", () => {
    withFixture(
      {
        "apps/server/src/do/handlers/rogue.ts": `export const rogueHandlers = {}\n`,
        "apps/server/src/do/handlers/memory.ts": `// requireInBoxEnabled("@tock/memory")\nexport const memoryHandlers = {}\n`,
        "apps/server/src/do/handlers/files.ts": `export const run = () => requireInBoxEnabled("@tock/wrong")\n`,
      },
      (root) => {
        const strict = auditPackageCompleteness(root, { enforceSlotMounts: true, enforceRpcGates: true })
        expect(strict.ok).toBe(false)
        expect(strict.errors.some((e) => e.category === "rpcHandlers" && e.subject === "rogue")).toBe(true)
        expect(strict.errors.some((e) => e.category === "rpcHandlers" && e.subject === "memory")).toBe(true)
        expect(strict.errors.some((e) => e.category === "rpcHandlers" && e.subject === "files")).toBe(true)

        const relaxed = auditPackageCompleteness(root, { enforceSlotMounts: true, enforceRpcGates: false })
        expect(relaxed.errors.some((e) => e.category === "rpcHandlers" && e.subject === "rogue")).toBe(true)
        expect(relaxed.errors.some((e) => e.category === "rpcHandlers" && e.subject === "memory")).toBe(false)
        expect(relaxed.warnings.some((w) => w.category === "rpcHandlers" && w.subject === "memory")).toBe(true)
        expect(relaxed.warnings.some((w) => w.category === "rpcHandlers" && w.subject === "files")).toBe(true)
      },
    )
  })

  it("catches registry/ boundary violations importing apps/ or disallowed modules", () => {
    withFixture(
      {
        "registry/bad-pkg/package.json": `{"name":"@tock-ext/bad-pkg"}\n`,
        "registry/bad-pkg/src/index.ts": [
          `import { env } from "../../../apps/server/src/env"`,
          `import { other } from "../../hello-world/src/helper"`,
          `import fs from "node:fs"`,
          `export const leaked = [env, other, fs]`,
        ].join("\n"),
      },
      (root) => {
        const report = auditPackageCompleteness(root, { enforceSlotMounts: true, enforceRpcGates: true })
        expect(report.ok).toBe(false)
        expect(report.registryViolations.length).toBe(3)
        expect(report.registryViolations.some((v) => v.specifier.includes("apps/server") && v.reason.includes("apps/"))).toBe(true)
        expect(report.registryViolations.some((v) => v.specifier.includes("hello-world") && v.reason.includes("escapes own package root"))).toBe(true)
        expect(report.registryViolations.some((v) => v.specifier === "node:fs")).toBe(true)
      },
    )
  })
})
