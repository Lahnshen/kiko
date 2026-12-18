#!/usr/bin/env bun
/**
 * Packs Kiko's backend for computers that run it themselves, as the setup script (`/install.sh`) downloads it:
 *
 *   kiko/
 *     kiko-selfhost.mjs   the runner, bundled into one file (its relay frames from @kiko/protocol included)
 *     server/             the code-split backend Worker (apps/server/.split-dist)
 *     package.json        the runner's two runtime dependencies, installed on the computer with npm
 *     bundle.json         what this is: the release and wire protocol
 *
 * Usage (after `bun run --cwd apps/server build`):
 *   bun apps/selfhost/scripts/pack.ts                  → apps/web/dist/selfhost/{kiko-selfhost.tar.gz,.sha256,install.sh}
 *   bun apps/selfhost/scripts/pack.ts --out <dir>      → the same into <dir>
 *   bun apps/selfhost/scripts/pack.ts --layout <dir>   → the unpacked kiko/ layout into <dir> (the Docker image)
 */
import { CURRENT_RELEASE, KIKO_PROTOCOL } from "@kiko/protocol"
import { createHash } from "node:crypto"
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const SELFHOST = resolve(import.meta.dir, "..")
const ROOT = resolve(SELFHOST, "../..")
const SERVER_BUILD = join(ROOT, "apps/server/.split-dist")
const ARCHIVE = "kiko-selfhost.tar.gz"

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`)
  return at === -1 ? undefined : process.argv[at + 1]
}

function fail(message: string): never {
  console.error(`✗ ${message}`)
  process.exit(1)
}

if (!existsSync(join(SERVER_BUILD, "index.js"))) fail(`no backend build at ${SERVER_BUILD}: run \`bun run --cwd apps/server build\` first`)

const runnerPackage = JSON.parse(readFileSync(join(SELFHOST, "package.json"), "utf8")) as {
  dependencies: Record<string, string>
  engines: { node: string }
}
/** Only what the bundled runner imports at run time; @kiko/protocol is bundled in. */
const RUNTIME_DEPENDENCIES = ["miniflare", "ws"] as const

async function stage(into: string): Promise<void> {
  rmSync(into, { recursive: true, force: true })
  mkdirSync(into, { recursive: true })
  const built = await Bun.build({
    entrypoints: [join(SELFHOST, "src/main.ts")],
    target: "node",
    format: "esm",
    external: [...RUNTIME_DEPENDENCIES],
    naming: "kiko-selfhost.mjs",
    outdir: into,
  })
  if (!built.success) fail(`could not bundle the runner:\n${built.logs.join("\n")}`)
  cpSync(SERVER_BUILD, join(into, "server"), { recursive: true })
  const dependencies = Object.fromEntries(
    RUNTIME_DEPENDENCIES.map((name) => {
      const version = runnerPackage.dependencies[name]
      if (!version || !/^\d/.test(version)) fail(`apps/selfhost/package.json must pin ${name} to an exact version`)
      return [name, version]
    }),
  )
  writeFileSync(
    join(into, "package.json"),
    `${JSON.stringify(
      { name: "kiko-selfhost", version: CURRENT_RELEASE.version, private: true, type: "module", engines: runnerPackage.engines, dependencies },
      null,
      2,
    )}\n`,
  )
  writeFileSync(join(into, "bundle.json"), `${JSON.stringify({ version: CURRENT_RELEASE.version, protocol: KIKO_PROTOCOL }, null, 2)}\n`)
}

const layout = flag("layout")
if (layout) {
  await stage(resolve(layout))
  console.log(`✓ self-host layout ${CURRENT_RELEASE.version} in ${resolve(layout)}`)
  process.exit(0)
}

const out = resolve(flag("out") ?? join(ROOT, "apps/web/dist/selfhost"))
const work = mkdtempSync(join(tmpdir(), "kiko-pack-"))
try {
  await stage(join(work, "kiko"))
  mkdirSync(out, { recursive: true })
  // COPYFILE_DISABLE keeps macOS tar from adding ._ resource-fork files to the archive. The owner flags keep the
  // archive free of the packer machine's user and group names.
  const version = Bun.spawnSync(["tar", "--version"], { stdout: "pipe", stderr: "pipe" })
  const tarName = `${version.stdout.toString()} ${version.stderr.toString()}`.toLowerCase()
  const ownerArgs = tarName.includes("bsdtar")
    ? ["--uid", "0", "--gid", "0"]
    : tarName.includes("gnu tar")
      ? ["--owner=0", "--group=0", "--numeric-owner"]
      : fail(`could not tell which tar is installed (bsdtar or GNU tar) from: ${tarName.trim()}`)
  const tar = Bun.spawnSync(["tar", "-czf", join(out, ARCHIVE), ...ownerArgs, "-C", work, "kiko"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    stderr: "inherit",
  })
  if (tar.exitCode !== 0) fail("tar failed")
  const digest = createHash("sha256").update(readFileSync(join(out, ARCHIVE))).digest("hex")
  writeFileSync(join(out, `${ARCHIVE}.sha256`), `${digest}  ${ARCHIVE}\n`)
  copyFileSync(join(SELFHOST, "install.sh"), join(out, "install.sh"))
  copyFileSync(join(SELFHOST, "install.ps1"), join(out, "install.ps1"))
  const megabytes = (Bun.file(join(out, ARCHIVE)).size / 1024 / 1024).toFixed(1)
  console.log(`✓ self-host bundle ${CURRENT_RELEASE.version}: ${join(out, ARCHIVE)} (${megabytes} MiB, sha256 ${digest.slice(0, 12)}…)`)
} finally {
  rmSync(work, { recursive: true, force: true })
}
