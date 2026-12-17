import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { carryPreviousAssets } from "./asset-history"

const history = [
  { buildId: "b3", files: ["assets/index-b3.js", "assets/shared.css"] },
  { buildId: "b2", files: ["assets/index-b2.js", "assets/lazy-b2.js", "assets/gone-b2.js"] },
  { buildId: "b1", files: ["assets/index-b1.js"] },
]

let server: ReturnType<typeof Bun.serve>
let dist = ""

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname
      if (path === "/asset-history.json") return Response.json(history)
      // The SPA fallback answers a missing asset with HTML: that must never be saved as a chunk.
      if (path === "/assets/gone-b2.js") return new Response("<!doctype html>", { headers: { "content-type": "text/html" } })
      return new Response(`// ${path}`, { headers: { "content-type": "text/javascript" } })
    },
  })
  dist = mkdtempSync(join(tmpdir(), "kiko-assets-"))
  mkdirSync(join(dist, "assets"))
  writeFileSync(join(dist, "assets/index-b4.js"), "// new build")
  writeFileSync(join(dist, "assets/shared.css"), "/* same hash in b3 and b4 */")
})

afterAll(() => {
  server.stop()
  rmSync(dist, { recursive: true, force: true })
})

describe("carryPreviousAssets", () => {
  it("limits concurrent downloads and skips duplicate hashes across generations", async () => {
    const files = Array.from({ length: 12 }, (_, i) => `assets/prior-${i}.js`)
    let active = 0
    let peak = 0
    let calls = 0
    const prior = Bun.serve({
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname === "/asset-history.json") {
          return Response.json([{ buildId: "p2", files: [...files, ...files] }, { buildId: "p1", files }])
        }
        calls++
        peak = Math.max(peak, ++active)
        await Bun.sleep(15)
        active--
        return new Response("// prior")
      },
    })
    const target = mkdtempSync(join(tmpdir(), "prior-assets-"))
    try {
      await carryPreviousAssets(target, `http://localhost:${prior.port}`, "p3")
      expect(peak).toBeGreaterThan(1)
      expect(peak).toBeLessThanOrEqual(4)
      expect(calls).toBe(files.length)
      expect(files.every((file) => existsSync(join(target, file)))).toBe(true)
    } finally {
      prior.stop()
      rmSync(target, { recursive: true, force: true })
    }
  })

  it("keeps the previous builds' assets and HTML fallbacks out, and publishes ten generations", async () => {
    const next = await carryPreviousAssets(dist, `http://localhost:${server.port}`, "b4")
    expect(next.map((g) => g.buildId)).toEqual(["b4", "b3", "b2", "b1"])
    for (const file of ["index-b4.js", "index-b3.js", "index-b2.js", "lazy-b2.js", "index-b1.js", "shared.css"]) {
      expect(existsSync(join(dist, "assets", file))).toBe(true)
    }
    expect(existsSync(join(dist, "assets/gone-b2.js"))).toBe(false)
  })

  it("truncates history to ten generations and never downloads the same file twice", async () => {
    const live = Array.from({ length: 12 }, (_, i) => ({
      buildId: `g${12 - i}`,
      files: [`assets/index-g${12 - i}.js`, "assets/shared.js"],
    }))
    let downloads = 0
    const prior = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        if (path === "/asset-history.json") return Response.json(live)
        downloads += 1
        return new Response(`// ${path}`, { headers: { "content-type": "text/javascript" } })
      },
    })
    const target = mkdtempSync(join(tmpdir(), "prior-assets-cap-"))
    writeFileSync(join(target, "index-g13.js"), "// new")
    mkdirSync(join(target, "assets"))
    writeFileSync(join(target, "assets/index-g13.js"), "// new")
    writeFileSync(join(target, "assets/shared.js"), "// already here")
    try {
      const next = await carryPreviousAssets(target, `http://localhost:${prior.port}`, "g13")
      expect(next).toHaveLength(10)
      expect(next.map((g) => g.buildId)).toEqual(["g13", ...Array.from({ length: 9 }, (_, i) => `g${12 - i}`)])
      expect(existsSync(join(target, "assets/index-g4.js"))).toBe(true)
      expect(existsSync(join(target, "assets/index-g3.js"))).toBe(false)
      // 9 previous builds × one unique new file each; shared.js is already in this build.
      expect(downloads).toBe(9)
    } finally {
      prior.stop()
      rmSync(target, { recursive: true, force: true })
    }
  })
})
