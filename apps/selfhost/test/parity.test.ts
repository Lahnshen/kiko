import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import {
  ASSET_CONFIG,
  COMPATIBILITY_DATE,
  COMPATIBILITY_FLAGS,
  DEPLOYED_VARS,
  DURABLE_OBJECTS,
  RUN_WORKER_FIRST,
} from "../src/runtime.ts"

/** Comments out, strings intact (a `//` inside a URL stays). */
function parseJsonc(raw: string): Record<string, unknown> {
  let out = ""
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch === '"') {
      const end = raw.indexOf('"', i + 1)
      let close = end
      while (close > 0 && raw[close - 1] === "\\") close = raw.indexOf('"', close + 1)
      out += raw.slice(i, close + 1)
      i = close
    } else if (ch === "/" && raw[i + 1] === "/") {
      while (i < raw.length && raw[i] !== "\n") i++
      out += "\n"
    } else if (ch === "/" && raw[i + 1] === "*") {
      i = raw.indexOf("*/", i + 2) + 1
    } else {
      out += ch
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as Record<string, unknown>
}

const serverDir = resolve(import.meta.dir, "../../server")
const deployed = parseJsonc(readFileSync(resolve(serverDir, "wrangler.split.jsonc"), "utf8")) as {
  compatibility_date: string
  compatibility_flags: string[]
  durable_objects: { bindings: Array<{ name: string; class_name: string }> }
  migrations: Array<{ new_sqlite_classes?: string[] }>
  vars: Record<string, string>
}
const dev = parseJsonc(readFileSync(resolve(serverDir, "wrangler.jsonc"), "utf8")) as {
  assets: { run_worker_first: string[]; html_handling: string; not_found_handling: string }
}

/** The self-hosted backend runs the shape the Cloudflare deploy runs; these fail when one moves without the other. */
describe("parity with the deployed Worker", () => {
  it("uses the same compatibility date and flags", () => {
    expect(COMPATIBILITY_DATE).toBe(deployed.compatibility_date)
    expect([...COMPATIBILITY_FLAGS]).toEqual(deployed.compatibility_flags)
  })

  it("binds the same Durable Objects, all on SQLite storage", () => {
    expect(DURABLE_OBJECTS).toEqual(Object.fromEntries(deployed.durable_objects.bindings.map((b) => [b.name, b.class_name])))
    const sqlite = new Set(deployed.migrations.flatMap((m) => m.new_sqlite_classes ?? []))
    for (const className of Object.values(DURABLE_OBJECTS)) expect(sqlite.has(className)).toBe(true)
  })

  it("sets the same vars", () => {
    expect(DEPLOYED_VARS).toEqual(deployed.vars)
  })

  it("routes the same paths to the Worker before assets", () => {
    expect([...RUN_WORKER_FIRST]).toEqual(dev.assets.run_worker_first)
    const configured: Record<string, string> = { ...ASSET_CONFIG }
    expect(configured).toEqual({ html_handling: dev.assets.html_handling, not_found_handling: dev.assets.not_found_handling })
  })
})
