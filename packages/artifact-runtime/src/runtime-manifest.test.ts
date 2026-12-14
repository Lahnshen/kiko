import { describe, expect, it } from "vitest"
import { RUNTIME_EXPORT_MANIFEST } from "./runtime-manifest.js"

describe("RUNTIME_EXPORT_MANIFEST stays 100% synced with real runtime modules", () => {
  const cases: ReadonlyArray<readonly [string, () => Promise<Record<string, unknown>>]> = [
    ["@tock/runtime", () => import("./runtime-entry.js")],
    ["@tock/artifacts", () => import("./artifacts-entry.js")],
    ["@tock/ui", () => import("./ui/index.js")],
    ["@tock/charts", () => import("./charts/index.js")],
    ["@tock/icons", () => import("./icons/index.js")],
    ["preact", () => import("preact")],
    ["preact/hooks", () => import("preact/hooks")],
    ["@preact/signals", () => import("@preact/signals")],
    ["motion/mini", () => import("motion/mini")],
  ]

  for (const [spec, load] of cases) {
    it(`matches every export of ${spec}`, async () => {
      const mod = await load()
      const actualNamed = Object.keys(mod)
        .filter((k) => k !== "default" && !k.startsWith("__"))
        .sort()
      const specEntry = RUNTIME_EXPORT_MANIFEST[spec]
      expect(specEntry).toBeDefined()
      expect([...specEntry!.named].sort()).toEqual(actualNamed)
    })
  }
})
