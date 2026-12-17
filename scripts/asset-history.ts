/**
 * Keeps the hashed /assets of the previous builds in each upload (plan P0.5, H9): a tab opened on build N-1 or N-2 can
 * still lazy-load its chunks after build N deploys. The live site publishes /asset-history.json, newest first.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const ASSET_GENERATIONS = 10
const DOWNLOAD_CONCURRENCY = 4

export interface AssetGeneration {
  readonly buildId: string
  readonly files: ReadonlyArray<string>
}

export const listAssets = (dist: string): string[] =>
  existsSync(join(dist, "assets")) ? readdirSync(join(dist, "assets")).map((file) => `assets/${file}`) : []

/** Downloads the live site's previous generations into dist/assets and returns the history to publish with this build. */
export async function carryPreviousAssets(dist: string, origin: string, buildId: string): Promise<ReadonlyArray<AssetGeneration>> {
  const current: AssetGeneration = { buildId, files: listAssets(dist) }
  const res = await fetch(`${origin}/asset-history.json`, { signal: AbortSignal.timeout(10_000) }).catch(() => null)
  const live = res?.ok ? ((await res.json().catch(() => [])) as AssetGeneration[]) : []
  const previous = (Array.isArray(live) ? live : []).filter((generation) => generation.buildId !== buildId).slice(0, ASSET_GENERATIONS - 1)
  const have = new Set(current.files)
  let carried = 0
  for (const generation of previous) {
    const files = [...new Set(generation.files)].filter((file) => !have.has(file) && /^assets\/[\w.-]+$/.test(file))
    const download = async (file: string) => {
      const asset = await fetch(`${origin}/${file}`, { signal: AbortSignal.timeout(20_000) })
      const type = asset.headers.get("content-type") ?? ""
      if (!asset.ok || type.startsWith("text/html")) {
        await asset.body?.cancel()
        console.warn(`  ! ${file} from build ${generation.buildId} is gone from the live site; skipped`)
        return
      }
      const target = join(dist, file)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, new Uint8Array(await asset.arrayBuffer()))
      have.add(file)
      carried += 1
    }
    for (let i = 0; i < files.length; i += DOWNLOAD_CONCURRENCY) {
      // Let every write in this batch finish before returning an error to the deployer.
      const results = await Promise.allSettled(files.slice(i, i + DOWNLOAD_CONCURRENCY).map(download))
      const failure = results.find((result) => result.status === "rejected")
      if (failure) throw failure.reason
    }
  }
  console.log(`  carried ${carried} asset(s) from ${previous.length} previous build(s): ${previous.map((g) => g.buildId).join(", ") || "none"}`)
  return [current, ...previous]
}
