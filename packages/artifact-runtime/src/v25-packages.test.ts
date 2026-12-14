import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { buildRuntimeImportMap } from "./sandbox-html.js"

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const RUNTIME_DIR = join(REPO_ROOT, "apps/web-react/public/artifact-runtime/v1")

describe("Artifacts v2.5 curated browser packages", () => {
  it("loads and executes every newly added curated ESM bundle cleanly", async () => {
    const { imports } = buildRuntimeImportMap("https://app.kiko.works/artifact-runtime/v1")
    const loadBuilt = async <T = Record<string, unknown>>(spec: string): Promise<T> => {
      const url = imports[spec]
      expect(url, `missing import map entry for ${spec}`).toBeDefined()
      const file = new URL(url!).pathname.replace(/^\/artifact-runtime\/v1\//, "")
      return (await import(join(RUNTIME_DIR, file))) as T
    }

    const markedMod = await loadBuilt<{ marked: { parse: (s: string) => string } }>("marked")
    expect(markedMod.marked.parse("**hi**")).toContain("<strong>hi</strong>")

    const purifyMod = await loadBuilt<{ default: { sanitize: (s: string) => string } }>("dompurify")
    const sanitized = purifyMod.default.sanitize('<img src=x onerror=alert(1)><b>ok</b>')
    expect(sanitized).toContain("<b>ok</b>")
    expect(sanitized).not.toContain("onerror")

    const katexMod = await loadBuilt<{ renderToString: (s: string, o?: object) => string }>("katex")
    expect(katexMod.renderToString("x^2 + y^2", { output: "mathml" })).toContain("<math")

    const sugarMod = await loadBuilt<{ highlight: (s: string) => string }>("sugar-high")
    expect(sugarMod.highlight("const x = 1")).toContain("const")

    const dsvMod = await loadBuilt<{ csvParse: (s: string) => Array<Record<string, string>> }>("d3-dsv")
    expect(dsvMod.csvParse("a,b\n1,2")[0]).toEqual({ a: "1", b: "2" })

    const miniMod = await loadBuilt<{
      default: new (o: { fields: string[]; storeFields: string[] }) => {
        addAll: (docs: Array<{ id: number; text: string }>) => void
        search: (q: string, opts?: { prefix?: boolean }) => Array<{ id: number }>
      }
    }>("minisearch")
    const ms = new miniMod.default({ fields: ["text"], storeFields: ["text"] })
    ms.addAll([{ id: 1, text: "Tock artifacts engine" }])
    expect(ms.search("artifact", { prefix: true })[0]?.id).toBe(1)

    const dayjsMod = await loadBuilt<{ default: (s: string) => { format: (f: string) => string } }>("dayjs")
    expect(dayjsMod.default("2026-01-15").format("YYYY/MM")).toBe("2026/01")

    const rruleMod = await loadBuilt<{ RRule: { DAILY: number } & (new (o: object) => { all: () => Date[] }) }>("rrule")
    const rule = new rruleMod.RRule({ freq: rruleMod.RRule.DAILY, count: 2, dtstart: new Date(Date.UTC(2026, 0, 1)) })
    expect(rule.all()).toHaveLength(2)

    const dagreMod = await loadBuilt<{ graphlib: { Graph: new () => unknown }; layout: (g: unknown) => void }>("@dagrejs/dagre")
    expect(typeof dagreMod.layout).toBe("function")

    const tableMod = await loadBuilt<{ createTable: unknown }>("@tanstack/table-core")
    expect(typeof tableMod.createTable).toBe("function")

    const virtMod = await loadBuilt<{ Virtualizer: unknown }>("@tanstack/virtual-core")
    expect(typeof virtMod.Virtualizer).toBe("function")

    const sortableMod = await loadBuilt<{ default: unknown }>("sortablejs")
    expect(typeof sortableMod.default).toBe("function")

    const threeMod = await loadBuilt<{ Vector3: new (x: number, y: number, z: number) => { length: () => number } }>("three")
    expect(new threeMod.Vector3(3, 4, 0).length()).toBe(5)

    const zipMod = await loadBuilt<{ default: new () => { file: (n: string, c: string) => void; generateAsync: (o: { type: string }) => Promise<string> } }>("jszip")
    const zip = new zipMod.default()
    zip.file("a.txt", "hello")
    expect((await zip.generateAsync({ type: "base64" })).length).toBeGreaterThan(10)

    const qrMod = await loadBuilt<{ toString: (t: string, o?: object) => Promise<string> }>("qrcode")
    expect(await qrMod.toString("https://kiko.works", { type: "svg" })).toContain("<svg")

    const valibotMod = await loadBuilt<{ object: (s: unknown) => unknown; string: () => unknown; parse: (s: unknown, d: unknown) => unknown }>("valibot")
    const schema = valibotMod.object({ name: valibotMod.string() })
    expect(valibotMod.parse(schema, { name: "tock" })).toEqual({ name: "tock" })
  })
})
