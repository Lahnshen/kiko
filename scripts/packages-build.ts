import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import * as Bytes from "effect/Bytes"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Tar from "effect/encoding/Tar"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { decodeArchiveTextFiles, unpackPackageArchive } from "../apps/server/src/packages/TarArchive.ts"
import { isApiVersionCompatible, PackageManifest } from "../packages/protocol/src/packages/index.ts"

const SERVER_EXTERNALS = ["@tock/kernel"]
const UI_EXTERNALS = [
  "react",
  "react/jsx-runtime",
  "@tock/sdk",
  "@tock/package-sdk",
  "@tock/package-sdk/client",
]
const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/
const IMPORT_SPEC_RE =
  /(?:(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g
const FORBIDDEN_IMPORT_RE = /(?:^|\/)apps(?:\/|$)|^@kiko\/(?:server|web)(?:\/|$)/

const decodeManifestJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PackageManifest))
const utf8 = new TextEncoder()

interface BuiltPackageReport {
  readonly id: string
  readonly version: string
  readonly archivePath: string
  readonly sha256: string
  readonly tgzBytes: number
  readonly serverBytes: number | null
  readonly uiBytes: number | null
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/(?<![:\\])\/\/[^\n]*/g, "")
}

function walkSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full))
    } else if (SOURCE_EXT_RE.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

function assertZeroAppsImports(pkgDir: string, repoRoot: string): void {
  const violations: string[] = []
  for (const file of walkSourceFiles(pkgDir)) {
    const cleaned = stripComments(readFileSync(file, "utf8"))
    for (const match of cleaned.matchAll(IMPORT_SPEC_RE)) {
      const spec = match[1]
      if (spec && FORBIDDEN_IMPORT_RE.test(spec)) {
        violations.push(`${relative(repoRoot, file)} imports forbidden specifier "${spec}"`)
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`Registry isolation check failed:\n  - ${violations.join("\n  - ")}`)
  }
}

async function bundleEntry(entrypoint: string, external: string[]): Promise<string> {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: "browser",
    format: "esm",
    external,
    minify: false,
    sourcemap: "none",
    define: { "process.env.NODE_ENV": '"production"' },
    jsx: { development: false, runtime: "automatic" },
  })
  if (!result.success) {
    const logs = result.logs.map((log) => log.message).join("\n")
    throw new Error(`Bun.build failed for ${entrypoint}:\n${logs}`)
  }
  const output = result.outputs[0]
  if (!output) {
    throw new Error(`Bun.build produced no output for ${entrypoint}`)
  }
  return output.text()
}

async function packTgz(files: Readonly<Record<string, string>>): Promise<Uint8Array<ArrayBuffer>> {
  const entries = Object.entries(files)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, content]) => Tar.file(`package/${path}`, content))

  const tarBytes = await Effect.runPromise(
    Stream.fromIterable(entries).pipe(
      Stream.pipeThroughChannel(Tar.encode()),
      Stream.runCollect,
      Effect.map((chunks) => Bytes.concat(chunks)),
    ),
  )

  const gzStream = new Blob([tarBytes]).stream().pipeThrough(new CompressionStream("gzip"))
  return new Uint8Array(await new Response(gzStream).arrayBuffer())
}

async function computeSha256(bytes: Uint8Array): Promise<string> {
  return Effect.runPromise(
    Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, bytes)).pipe(
      Effect.provide(Digest.layerWebCrypto),
    ),
  )
}

function normalizeEntryPath(raw: string): string {
  return raw.trim().replace(/^\.\//, "").replace(/^\/+/, "")
}

async function validatePackedArchive(tgzBytes: Uint8Array): Promise<PackageManifest> {
  const unpacked = await Effect.runPromise(unpackPackageArchive(tgzBytes))
  const files = decodeArchiveTextFiles(unpacked)
  const manifestRaw = files["package.json"]
  if (!manifestRaw) {
    throw new Error("Unpacked archive is missing root package.json")
  }
  const manifest = await Effect.runPromise(decodeManifestJson(manifestRaw))
  if (!isApiVersionCompatible(manifest.tock.apiVersion)) {
    throw new Error(`Incompatible tock.apiVersion "${manifest.tock.apiVersion}" in ${manifest.name}`)
  }

  const scanner = new Bun.Transpiler({ loader: "js" })

  if (manifest.tock.entries?.server) {
    const serverPath = normalizeEntryPath(manifest.tock.entries.server)
    const serverCode = files[serverPath]
    if (!serverCode) {
      throw new Error(`${manifest.name}: missing declared server entry "${serverPath}"`)
    }
    const { imports, exports } = scanner.scan(serverCode)
    for (const imp of imports) {
      if (imp.path !== "@tock/kernel") {
        throw new Error(`${manifest.name}: disallowed server import "${imp.path}" in "${serverPath}"`)
      }
    }
    const exportNames = new Set(exports)
    for (const tool of manifest.tock.backend?.tools ?? []) {
      const target = tool.export ?? tool.name
      if (!exportNames.has(target)) {
        throw new Error(`${manifest.name}: missing server export "${target}" for tool "${tool.name}"`)
      }
    }
    if (manifest.tock.backend?.promptContext && !exportNames.has(manifest.tock.backend.promptContext.export)) {
      throw new Error(`${manifest.name}: missing promptContext export "${manifest.tock.backend.promptContext.export}"`)
    }
    if (manifest.tock.backend?.agentLoop && !exportNames.has(manifest.tock.backend.agentLoop.export)) {
      throw new Error(`${manifest.name}: missing agentLoop export "${manifest.tock.backend.agentLoop.export}"`)
    }
    for (const alarm of manifest.tock.backend?.alarms ?? []) {
      if (!exportNames.has(alarm) && !exportNames.has("onAlarm")) {
        throw new Error(`${manifest.name}: missing alarm export "${alarm}"`)
      }
    }
  }

  if (manifest.tock.entries?.ui) {
    const uiPath = normalizeEntryPath(manifest.tock.entries.ui)
    const uiCode = files[uiPath]
    if (!uiCode) {
      throw new Error(`${manifest.name}: missing declared ui entry "${uiPath}"`)
    }
    const { imports: uiImports, exports } = scanner.scan(uiCode)
    const allowedUi = new Set(UI_EXTERNALS)
    for (const imp of uiImports) {
      if (!allowedUi.has(imp.path)) {
        throw new Error(`${manifest.name}: disallowed ui import "${imp.path}" in "${uiPath}"`)
      }
    }
    const exportNames = new Set(exports)
    for (const slot of manifest.tock.slots?.additive ?? []) {
      if (slot.export && !exportNames.has(slot.export)) {
        throw new Error(`${manifest.name}: missing additive slot export "${slot.export}"`)
      }
    }
    for (const slot of manifest.tock.slots?.exclusive ?? []) {
      if (slot.slot !== "agent.loop" && slot.export && !exportNames.has(slot.export)) {
        throw new Error(`${manifest.name}: missing exclusive slot export "${slot.export}"`)
      }
    }
  }

  return manifest
}

function resolveOutDir(repoRoot: string, argv: readonly string[]): string {
  const outIdx = argv.indexOf("--out")
  if (outIdx >= 0 && argv[outIdx + 1]) {
    return resolve(repoRoot, argv[outIdx + 1]!)
  }
  const envOut = process.env.TOCK_REGISTRY_OUT_DIR
  if (envOut && envOut.trim().length > 0) {
    return resolve(repoRoot, envOut.trim())
  }
  return join(repoRoot, ".tmp", "registry-dist")
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(2)} KB (${bytes} B)` : `${bytes} B`
}

async function main(): Promise<void> {
  const repoRoot = resolve(import.meta.dir, "..")
  const registryRoot = join(repoRoot, "registry")
  const outDir = resolveOutDir(repoRoot, process.argv.slice(2))

  if (!existsSync(registryRoot)) {
    throw new Error(`Registry directory not found: ${registryRoot}`)
  }

  const pkgDirs = readdirSync(registryRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(registryRoot, entry.name, "package.json")))
    .map((entry) => join(registryRoot, entry.name))
    .sort()

  if (pkgDirs.length === 0) {
    throw new Error(`No packages found under ${registryRoot}`)
  }

  mkdirSync(outDir, { recursive: true })
  const reports: BuiltPackageReport[] = []

  for (const pkgDir of pkgDirs) {
    assertZeroAppsImports(pkgDir, repoRoot)

    const manifestRaw = readFileSync(join(pkgDir, "package.json"), "utf8")
    const manifest = await Effect.runPromise(decodeManifestJson(manifestRaw))
    const archiveFiles: Record<string, string> = {
      "package.json": manifestRaw,
    }

    let serverBytes: number | null = null
    let uiBytes: number | null = null

    const serverSrc = join(pkgDir, "server.ts")
    if (manifest.tock.entries?.server || existsSync(serverSrc)) {
      if (!existsSync(serverSrc)) {
        throw new Error(`${manifest.name}: declared server entry but missing server.ts`)
      }
      const serverPath = normalizeEntryPath(manifest.tock.entries?.server ?? "dist/server.js")
      const serverCode = await bundleEntry(serverSrc, SERVER_EXTERNALS)
      archiveFiles[serverPath] = serverCode
      serverBytes = utf8.encode(serverCode).byteLength
    }

    const uiSrc = join(pkgDir, "ui.tsx")
    if (manifest.tock.entries?.ui || existsSync(uiSrc)) {
      if (!existsSync(uiSrc)) {
        throw new Error(`${manifest.name}: declared ui entry but missing ui.tsx`)
      }
      const uiPath = normalizeEntryPath(manifest.tock.entries?.ui ?? "dist/ui.js")
      const uiCode = await bundleEntry(uiSrc, UI_EXTERNALS)
      archiveFiles[uiPath] = uiCode
      uiBytes = utf8.encode(uiCode).byteLength
    }

    const tgzBytes = await packTgz(archiveFiles)
    const validated = await validatePackedArchive(tgzBytes)
    const sha256 = await computeSha256(tgzBytes)
    const safeName = validated.name.replace(/^@/, "").replace(/\//g, "-")
    const archivePath = join(outDir, `${safeName}-${validated.version}.tgz`)
    writeFileSync(archivePath, tgzBytes)

    reports.push({
      id: validated.name,
      version: validated.version,
      archivePath: relative(repoRoot, archivePath),
      sha256,
      tgzBytes: tgzBytes.byteLength,
      serverBytes,
      uiBytes,
    })
  }

  console.log(`Built, packed, and validated ${reports.length} registry package(s) -> ${relative(repoRoot, outDir)}`)
  for (const report of reports) {
    const parts = [
      report.serverBytes !== null ? `server=${formatBytes(report.serverBytes)}` : null,
      report.uiBytes !== null ? `ui=${formatBytes(report.uiBytes)}` : null,
      `tgz=${formatBytes(report.tgzBytes)}`,
    ].filter((part): part is string => part !== null)
    console.log(`  - ${report.id}@${report.version}`)
    console.log(`    file:   ${report.archivePath}`)
    console.log(`    sizes:  ${parts.join(", ")}`)
    console.log(`    sha256: ${report.sha256}`)
  }
}

await main()
