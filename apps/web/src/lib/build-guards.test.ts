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

function runLoader(visibility: "visible" | "hidden") {
  const appended: Array<Record<string, unknown>> = []
  const frames: Array<() => void> = []
  const timers: Array<{ readonly fn: () => void; readonly delay: number }> = []
  const preloaded: string[] = []
  const link = { rel: "" }
  let cleared = 0
  runInNewContext(loaderOf(transform(BUILT))!, {
    document: {
      visibilityState: visibility,
      body: { appendChild: (element: Record<string, unknown>) => appended.push(element) },
      head: { insertAdjacentHTML: (_position: string, html: string) => preloaded.push(html) },
      getElementById: (id: string) => (id === "kiko-app-css" ? link : null),
      createElement: () => ({}),
      addEventListener: () => undefined,
    },
    requestAnimationFrame: (callback: () => void) => frames.push(callback),
    setTimeout: (callback: () => void, delay: number) => {
      timers.push({ fn: callback, delay })
      return timers.length
    },
    clearTimeout: () => {
      cleared += 1
    },
  })
  return { appended, frames, timers, link, preloaded, cleared: () => cleared }
}

describe("build paint fence", () => {
  it("preloads the stylesheet/entry and defers module execution until after the first frame", () => {
    const out = transform(BUILT)
    expect(out).toContain('<link crossorigin href="/assets/index-abc123.css" id="kiko-app-css">')
    expect(out).not.toContain('rel="modulepreload"')
    expect(out).not.toContain('rel="preload" as="style"')
    expect(out).not.toContain('<script type="module" crossorigin src="/assets/index-def456.js"></script>')
    expect(out.indexOf("window.__bodyScript")).toBeLessThan(out.lastIndexOf("<script>"))

    const run = runLoader("visible")
    expect(run.appended).toHaveLength(0)
    expect(run.link.rel).toBe("")
    run.frames.shift()!()
    expect(run.appended).toHaveLength(0)
    run.frames.shift()!()
    expect(run.appended).toHaveLength(0)
    expect(run.link.rel).toBe("")
    const postPaint = run.timers.find((timer) => timer.delay === 0)
    expect(postPaint).toBeDefined()
    postPaint!.fn()
    expect(run.link.rel).toBe("stylesheet")
    expect(run.preloaded.join("")).toContain('rel="modulepreload"')
    expect(run.preloaded.join("")).toContain("/assets/index-def456.js")
    expect(run.appended).toEqual([{ type: "module", crossOrigin: "", src: "/assets/index-def456.js" }])
    expect(run.cleared()).toBe(1)
  })

  it("boots immediately when the tab is hidden", () => {
    const run = runLoader("hidden")
    expect(run.link.rel).toBe("stylesheet")
    expect(run.appended).toEqual([{ type: "module", crossOrigin: "", src: "/assets/index-def456.js" }])
  })

  it("throws during the build if the expected tags are missing instead of silently dropping the fence", () => {
    expect(() => transform("<html><head></head><body></body></html>")).toThrow(/stylesheet link/)
    expect(() =>
      transform(
        '<html><head><link rel="stylesheet" crossorigin href="/assets/index-abc123.css"></head><body></body></html>',
      ),
    ).toThrow(/entry module script/)
  })
})
