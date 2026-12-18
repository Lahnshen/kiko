#!/usr/bin/env bun
/**
 * The one way to deploy app.kiko.works (plan P0.5 / C5). Every gate runs, in order, and the first failure stops the
 * deploy:
 *   typecheck → lint → knip → tests → web build (chunk-cycle guard) → budget → boot closure denylist
 *   → headless backend bundle → backend startup budget → D1 migrations → deploy → live check
 *   → production walk as a real signed-in user (bun run verify:prod), rolled back to the previous version if
 *     it fails
 * D1 migrations are not rolled back, so each one must leave the previous version working (expand, then contract).
 * The upload keeps the hashed /assets of the previous builds, so tabs opened on those builds can still lazy-load
 * their chunks (H9). Only the newest ASSET_GENERATIONS builds are kept, tracked in /asset-history.json.
 *
 * Usage: bun scripts/deploy.ts [--dry-run]
 *   --dry-run runs every local gate and assembles dist, then stops before anything touches Cloudflare.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { carryPreviousAssets, listAssets, type AssetGeneration } from "./asset-history"

const ROOT = join(import.meta.dir, "..")
const DIST = join(ROOT, "apps/web/dist")
const CONTROL_PLANE = join(ROOT, "apps/control-plane")
const ORIGIN = process.env.KIKO_APP_ORIGIN ?? "https://app.kiko.works"
const dryRun = process.argv.includes("--dry-run")

// Known before any gate runs: a deploy that cannot be verified does not start.
if (!dryRun && (!process.env.CLERK_SECRET_KEY?.trim() || !process.env.PROD_WALK_USER_ID?.trim())) {
  console.error("✗ CLERK_SECRET_KEY and PROD_WALK_USER_ID are required: the production walk verifies every deploy.")
  process.exit(1)
}

function step(name: string, command: ReadonlyArray<string>, cwd = ROOT): void {
  const started = performance.now()
  console.log(`\n▶ ${name}: ${command.join(" ")}`)
  const proc = Bun.spawnSync([...command], { cwd, stdout: "inherit", stderr: "inherit", env: process.env })
  const seconds = ((performance.now() - started) / 1000).toFixed(1)
  if (proc.exitCode !== 0) {
    console.error(`\n✗ ${name} failed after ${seconds} s. Nothing was deployed.`)
    process.exit(1)
  }
  console.log(`✓ ${name} (${seconds} s)`)
}

step("typecheck", ["bun", "run", "typecheck"])
step("lint", ["bun", "run", "lint"])
step("knip", ["bun", "run", "knip:check:files"])
step("web tests", ["bun", "run", "--cwd", "apps/web", "test"])
step("package tests", ["bun", "run", "test"])
step("web build (chunk-cycle guard)", ["bun", "run", "build"])
step("budget", ["bun", "run", "budget"])
step("boot closure denylist", ["bun", "run", "boot-closure"])
step("headless backend bundle", ["bun", "run", "--cwd", "apps/server", "build:headless"])
// The setup command's download (/install.sh and selfhost/kiko-selfhost.tar.gz), from the backend build just made.
step("self-host bundle", ["bun", "apps/selfhost/scripts/pack.ts"])
step("backend startup budget", ["bun", "scripts/startup-budget.ts"])

const buildMeta = JSON.parse(readFileSync(join(DIST, "build-meta.json"), "utf8")) as { buildId?: string }
const buildId = buildMeta.buildId ?? "unknown"

if (dryRun) {
  const history: AssetGeneration[] = [{ buildId, files: listAssets(DIST) }]
  writeFileSync(join(DIST, "asset-history.json"), JSON.stringify(history))
  console.log(`\n✓ dry run: every gate passed for build ${buildId}. Stopped before D1 migrations and wrangler deploy.`)
  process.exit(0)
}

const history = await carryPreviousAssets(DIST, ORIGIN, buildId)
writeFileSync(join(DIST, "asset-history.json"), JSON.stringify(history))
step("control-plane master key present", ["bash", "-c", "npx wrangler secret list | grep -q CONTROL_PLANE_MASTER_KEY"], CONTROL_PLANE)
step("D1 migrations", ["npx", "wrangler", "d1", "migrations", "apply", "kiko-auth", "--remote"], CONTROL_PLANE)
const DeploymentStatus = (text: string) => JSON.parse(text) as { versions?: Array<{ version_id: string; percentage: number }> }
const live = Bun.spawnSync(["npx", "wrangler", "deployments", "status", "--json"], { cwd: CONTROL_PLANE, env: process.env, stderr: "inherit" })
const previousVersion = DeploymentStatus(live.stdout.toString()).versions?.find((version) => version.percentage === 100)?.version_id
if (live.exitCode !== 0 || !previousVersion) {
  console.error("✗ could not read the live version, so a failed walk could not roll back. Nothing was deployed.")
  process.exit(1)
}
console.log(`\nlive version before this deploy: ${previousVersion}`)
step("deploy", ["npx", "wrangler", "deploy"], CONTROL_PLANE)

const health = (await (await fetch(`${ORIGIN}/api/control/health`, { signal: AbortSignal.timeout(10_000) })).json()) as {
  latestServerVersion?: string
}
console.log(`\n✓ deployed build ${buildId}; live control plane reports server ${health.latestServerVersion}`)

const walk = Bun.spawnSync(["bun", "run", "verify:prod", "--origin", ORIGIN], { cwd: ROOT, stdout: "inherit", stderr: "inherit", env: process.env })
if (walk.exitCode !== 0) {
  console.error(`\n✗ the production walk failed on build ${buildId}. Rolling back to ${previousVersion}.`)
  const rollback = Bun.spawnSync(["npx", "wrangler", "rollback", previousVersion, "--message", `production walk failed on ${buildId}`, "-y"], {
    cwd: CONTROL_PLANE,
    stdout: "inherit",
    stderr: "inherit",
    env: process.env,
  })
  console.error(
    rollback.exitCode === 0
      ? `✓ rolled back to ${previousVersion}.`
      : `✗ the rollback failed (a Durable Object migration cannot be rolled back): fix forward now.`,
  )
  process.exit(1)
}
console.log(`\n✓ build ${buildId} verified on production by a signed-in user`)
