import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import { asyncAppStylesheet } from "../../vite/build-guards"

const BUILT =
  '<html><head><link rel="stylesheet" crossorigin href="/assets/index-abc123.css">' +
  '<script type="module" crossorigin src="/assets/index-def456.js"></script></head>' +
  '<body><script>window.__bodyScript = 1</script></body></html>'

const transform = (html: string) => {
  const plugin = asyncAppStylesheet() as unknown as {
    transformIndexHtml: { handler: (html: string) => string }
  }
  return plugin.transformIndexHtml.handler(html)
}

const loaderOf = (html: string) => {
  const matches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  return matches.at(-1)?.[1]
}

describe("build stylesheet preload", () => {
  it("preloads the stylesheet in parallel while letting the entry module execute immediately", () => {
    const out = transform(BUILT)
    expect(out).toContain(
      '<link rel="preload" as="style" crossorigin href="/assets/index-abc123.css" id="kiko-app-css" onload="this.onload=null;this.rel=\'stylesheet\'">',
    )
    expect(out).toContain('<script type="module" crossorigin src="/assets/index-def456.js"></script>')
    expect(out).not.toContain("requestAnimationFrame")

    const link = { rel: "preload" }
    runInNewContext(loaderOf(out)!, {
      document: {
        getElementById: (id: string) => (id === "kiko-app-css" ? link : null),
      },
    })
    expect(link.rel).toBe("stylesheet")
  })

  it("throws during the build if the stylesheet link is missing instead of silently dropping the preload", () => {
    expect(() => transform("<html><head></head><body></body></html>")).toThrow(/stylesheet link/)
  })
})
