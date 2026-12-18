/**
 * The structural checks oxlint can't express. Run by `bun run lint` / `bun run check`.
 * - 4-tier client DAG (zero cycles) and packages/client dead-file reachability from apps/web/src and apps/server/src.
 * - Server layer direction, zero local import cycles and the per-file line ceiling.
 */
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, normalize } from "node:path"
import { auditPackageCompleteness } from "./package-audit"

export const stripComments = (source: string) =>
  source
    .replace(/(?<!\\)\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/(?<![:\\])\/\/[^\n]*/g, "")

const CLIENT_LOCAL_IMPORT = /(?:from|import\s*\(|import)\s*["'](\.[^"']+)["']/g
const CLIENT_WORKER_URL = /new\s+URL\(\s*["'](\.[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g

/**
 * 4-tier client architecture DAG:
 * - Tier 0: contracts/*, stubs/*, i18n.ts -> may only import Tier 0
 * - Tier 1: shared/*, lib/*, root utilities (*.ts) -> may import Tier 0..1
 * - Tier 2: state/*, work-log/* -> may import Tier 0..2
 * - Tier 3: timeline/*, chat/*, kiko/* -> may import Tier 0..3
 */
export function clientTierOf(file: string): number {
  const rel = file.slice("packages/client/src/".length)
  if (rel === "i18n.ts" || rel.startsWith("contracts/") || rel.startsWith("stubs/")) return 0
  if (rel.startsWith("shared/") || rel.startsWith("lib/") || !rel.includes("/")) return 1
  if (rel.startsWith("state/") || rel.startsWith("work-log/")) return 2
  return 3
}

export function checkClientArchitecture(
  clientFiles: ReadonlyMap<string, string>,
  consumerFiles: ReadonlyMap<string, string>,
): string[] {
  const problems: string[] = []
  const fileSet = new Set([...clientFiles.keys()].filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts") && !f.endsWith(".test.ts")))
  const edges = new Map<string, string[]>()

  const resolveClient = (fromFile: string, spec: string): string | null => {
    const base = normalize(join(dirname(fromFile), spec.replace(/\.(?:js|ts)$/, "")))
    for (const candidate of [base, `${base}.ts`, `${base}/index.ts`]) {
      if (fileSet.has(candidate)) return candidate
    }
    return null
  }

  for (const file of fileSet) {
    const cleaned = stripComments(clientFiles.get(file)!)
    const targets: string[] = []
    const fromTier = clientTierOf(file)
    for (const match of cleaned.matchAll(CLIENT_LOCAL_IMPORT)) {
      const resolved = resolveClient(file, match[1]!)
      if (!resolved) continue
      targets.push(resolved)
      const toTier = clientTierOf(resolved)
      if (toTier > fromTier) {
        problems.push(`${file}: client tier-${fromTier} module must not import tier-${toTier} module ${resolved}.`)
      }
    }
    for (const match of cleaned.matchAll(CLIENT_WORKER_URL)) {
      const resolved = resolveClient(file, match[1]!)
      if (resolved) targets.push(resolved)
    }
    edges.set(file, targets)
  }

  // Zero-cycle check
  const state = new Map<string, 1 | 2>()
  const stack: string[] = []
  const visit = (node: string) => {
    state.set(node, 1)
    stack.push(node)
    for (const next of edges.get(node) ?? []) {
      const s = state.get(next)
      if (s === 1) {
        const start = stack.indexOf(next)
        problems.push(`client import cycle: ${[...stack.slice(start), next].join(" -> ")}`)
      } else if (!s) {
        visit(next)
      }
    }
    stack.pop()
    state.set(node, 2)
  }
  for (const file of fileSet) if (!state.get(file)) visit(file)

  // Reachability check from apps/web/src and apps/server/src (closing knip's "./*" export loophole)
  const CONSUMER_CLIENT_IMPORT = /@kiko\/client\/([^"']+)/g
  const roots = new Set<string>()
  for (const [consumerFile, raw] of consumerFiles) {
    if (consumerFile.endsWith(".test.ts")) continue
    const cleaned = stripComments(raw)
    for (const match of cleaned.matchAll(CONSUMER_CLIENT_IMPORT)) {
      const sub = match[1]!.replace(/\.(?:js|ts)$/, "")
      for (const candidate of [`packages/client/src/${sub}`, `packages/client/src/${sub}.ts`, `packages/client/src/${sub}/index.ts`]) {
        if (fileSet.has(candidate)) roots.add(candidate)
      }
    }
  }
  const reachable = new Set<string>()
  const queue = [...roots]
  while (queue.length > 0) {
    const current = queue.pop()!
    if (reachable.has(current)) continue
    reachable.add(current)
    for (const next of edges.get(current) ?? []) queue.push(next)
  }
  for (const file of [...fileSet].sort()) {
    if (file.endsWith("/test-fixtures.ts")) continue
    if (!reachable.has(file)) {
      problems.push(`${file}: dead client file — unreachable from apps/web/src or apps/server/src (hidden by package.json "./*" export). Delete or import it.`)
    }
  }

  return problems
}

export function checkServerVersionDrift(releasesSource: string, wranglerSource: string): string | null {
  const newest = /\bversion:\s*"([^"]+)"/.exec(releasesSource)?.[1]
  const configured = /"KIKO_SERVER_VERSION"\s*:\s*"([^"]+)"/.exec(wranglerSource)?.[1]
  if (newest !== undefined && configured !== undefined && newest === configured) return null
  return `apps/control-plane/wrangler.jsonc: KIKO_SERVER_VERSION (${configured ?? "missing"}) must equal the newest release in packages/protocol/src/releases.ts (${newest ?? "missing"})`
}

export function runRepoChecks(repoRoot: string): string[] {
  const read = (path: string) => readFileSync(join(repoRoot, path), "utf8")
  const problems: string[] = []

  const walk = (dir: string): string[] =>
    readdirSync(join(repoRoot, dir), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
    )

  // 4-tier client DAG + zero cycles + reachability (consumers: apps/web/src and apps/server/src)
  const clientMap = new Map<string, string>()
  for (const file of walk("packages/client/src")) {
    if (file.endsWith(".ts") && !file.endsWith(".d.ts") && !file.endsWith(".test.ts")) {
      clientMap.set(file, read(file))
    }
  }
  const consumerMap = new Map<string, string>()
  for (const file of walk("apps/web/src")) {
    if (/[.]tsx?$/.test(file) && !file.endsWith(".test.ts")) consumerMap.set(file, read(file))
  }
  for (const file of walk("apps/server/src")) {
    if (file.endsWith(".ts") && !file.endsWith(".test.ts")) consumerMap.set(file, read(file))
  }
  problems.push(
    ...checkClientArchitecture(clientMap, consumerMap),
  )

  // Server architecture invariants: zero local import cycles, strict 6-tier layer direction,
  // resolved relative imports (static + dynamic), 700-line ceiling, and no copy-pasted lib/sql.ts helpers.
  {
    const serverFiles = walk("apps/server/src").filter((file) => file.endsWith(".ts"))
    const serverSet = new Set(serverFiles)
    const edges = new Map<string, string[]>()
    const LOCAL_IMPORT = /(?:from|import\s*\(|import)\s*["'](\.[^"']+)["']/g
    const LINE_CAPS: Record<string, number> = {
      "apps/server/src/storage/conversation-storage.ts": 1400,
    }
    const TIER0_ZERO_LOCAL = new Set(["apps/server/src/env.ts", "apps/server/src/types.ts"])
    const TIER2_DIRS = ["apps/server/src/security/", "apps/server/src/storage/"]
    // platform/ holds the base services every domain service depends on (tier 1, like lib/), plus the module that
    // composes all of them (DomainLayer), which sits with do/ at the top.
    const PLATFORM_TOP = new Set(["apps/server/src/platform/DomainLayer.ts"])
    const isPlatformBase = (path: string) => path.startsWith("apps/server/src/platform/") && !PLATFORM_TOP.has(path)
    const DOMAIN_DIRS = [
      "apps/server/src/files/",
      "apps/server/src/memory/",
      "apps/server/src/channels/",
      "apps/server/src/mcp/",
      "apps/server/src/automation/",
      "apps/server/src/runtime/",
    ]
    const resolveServerTarget = (fromFile: string, spec: string): string | null => {
      const base = normalize(join(dirname(fromFile), spec.replace(/\.(?:js|ts)$/, "")))
      for (const candidate of [base, `${base}.ts`, `${base}/index.ts`]) {
        if (serverSet.has(candidate)) return candidate
      }
      return null
    }

    for (const file of serverFiles) {
      const text = read(file)
      const lines = text.split("\n").length
      const cap = LINE_CAPS[file] ?? 700
      if (lines > cap) {
        problems.push(`${file}: ${lines} lines exceeds the ${cap}-line ceiling. Split responsibilities into focused modules.`)
      }
      if (file !== "apps/server/src/lib/sql.ts") {
        if (/\bfunction\s+sanitizeFtsQuery\b|\bconst\s+sanitizeFtsQuery\s*=/.test(text)) {
          problems.push(`${file}: re-declares sanitizeFtsQuery. Import it from lib/sql.ts.`)
        }
        if (/\bconst\s+PRUNE_EVERY\s*=/.test(text)) {
          problems.push(`${file}: re-declares PRUNE_EVERY. Use pruneByCutoff from lib/sql.ts.`)
        }
      }

      const targets: string[] = []
      const cleaned = stripComments(text)
      for (const match of cleaned.matchAll(LOCAL_IMPORT)) {
        const spec = match[1]!
        const resolved = resolveServerTarget(file, spec)
        if (!resolved) {
          if (/\.(?:js|ts)$/.test(spec) || !/\.[a-z0-9]+$/i.test(spec)) {
            problems.push(`${file}: unresolved relative server import "${spec}".`)
          }
          continue
        }
        targets.push(resolved)

        if (TIER0_ZERO_LOCAL.has(file)) {
          problems.push(`${file}: must have zero local imports (found ${resolved}).`)
        }
        if (file.startsWith("apps/server/src/lib/") && !resolved.startsWith("apps/server/src/lib/")) {
          problems.push(`${file}: lib/ must only import lib/ (found ${resolved}).`)
        }
        if (
          isPlatformBase(file) &&
          !TIER0_ZERO_LOCAL.has(resolved) &&
          !resolved.startsWith("apps/server/src/lib/") &&
          !isPlatformBase(resolved)
        ) {
          problems.push(`${file}: platform/ base services may only import env.ts, types.ts, lib/* or other platform base services (found ${resolved}).`)
        }
        const tier2Dir = TIER2_DIRS.find((dir) => file.startsWith(dir))
        if (
          tier2Dir &&
          !TIER0_ZERO_LOCAL.has(resolved) &&
          !resolved.startsWith("apps/server/src/lib/") &&
          !isPlatformBase(resolved) &&
          !resolved.startsWith(tier2Dir)
        ) {
          problems.push(`${file}: ${tier2Dir.replace("apps/server/src/", "")} may only import env.ts, types.ts, lib/*, platform/ base services, or own directory (found ${resolved}).`)
        }
        if (
          DOMAIN_DIRS.some((dir) => file.startsWith(dir)) &&
          (resolved.startsWith("apps/server/src/do/") ||
            resolved.startsWith("apps/server/src/http/") ||
            resolved === "apps/server/src/worker-env.ts" ||
            resolved === "apps/server/src/index.ts")
        ) {
          problems.push(`${file}: domain modules must not import ${resolved}. Inject callbacks or depend on env.ts/types.ts.`)
        }
        if (
          file.startsWith("apps/server/src/do/") &&
          (resolved.startsWith("apps/server/src/http/") ||
            resolved === "apps/server/src/worker-env.ts" ||
            resolved === "apps/server/src/index.ts")
        ) {
          problems.push(`${file}: do/ must not import ${resolved}.`)
        }
        if (
          resolved.startsWith("apps/server/src/http/") &&
          file !== "apps/server/src/index.ts" &&
          !file.startsWith("apps/server/src/http/")
        ) {
          problems.push(`${file}: only index.ts and http/* may import ${resolved}.`)
        }
      }
      edges.set(file, targets)
    }

    const state = new Map<string, 1 | 2>()
    const stack: string[] = []
    const visit = (node: string) => {
      state.set(node, 1)
      stack.push(node)
      for (const next of edges.get(node) ?? []) {
        const s = state.get(next)
        if (s === 1) {
          const start = stack.indexOf(next)
          problems.push(`server import cycle: ${[...stack.slice(start), next].join(" -> ")}`)
        } else if (!s) {
          visit(next)
        }
      }
      stack.pop()
      state.set(node, 2)
    }
    for (const file of serverFiles) if (!state.get(file)) visit(file)
  }

  problems.push(
    ...auditPackageCompleteness(repoRoot, { enforceSlotMounts: true, enforceRpcGates: true }).problems,
  )

  const versionDrift = checkServerVersionDrift(
    read("packages/protocol/src/releases.ts"),
    read("apps/control-plane/wrangler.jsonc"),
  )
  if (versionDrift !== null) problems.push(versionDrift)

  return problems
}

if (import.meta.main) {
  const root = join(import.meta.dir, "../..")
  const problems = runRepoChecks(root)
  if (problems.length) {
    console.error(problems.join("\n"))
    process.exit(1)
  }
  console.log("structure: ok")
}
