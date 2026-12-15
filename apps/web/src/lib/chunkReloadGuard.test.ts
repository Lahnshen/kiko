import { createElement, Suspense } from "react"
import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { lazyChunk, preloadChunk } from "./chunkReloadGuard"

vi.stubGlobal("__KIKO_WEB_BUILD_ID__", "test")

const Palette = () => createElement("p", null, "palette")
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const shown = (component: ReturnType<typeof lazyChunk>) => {
  const html = renderToString(createElement(Suspense, { fallback: createElement("p", null, "loading") }, createElement(component)))
  return html.includes("<p>palette</p>") ? "the surface" : html.includes("<p>loading</p>") ? "the loading fallback" : html
}

describe("a lazy surface", () => {
  it("renders at once, without its loading fallback, when idle prefetch already loaded its chunk", async () => {
    const loadPalette = vi.fn(async () => ({ CommandPalette: Palette }))
    const LazyPalette = lazyChunk(loadPalette, (m) => m.CommandPalette)
    preloadChunk(loadPalette)
    await settle()
    expect(shown(LazyPalette)).toBe("the surface")
    expect(loadPalette).toHaveBeenCalledTimes(1)
  })

  it("shows its loading fallback when nothing loaded its chunk yet", () => {
    const LazySettings = lazyChunk(async () => ({ SettingsDialog: Palette }), (m) => m.SettingsDialog)
    expect(shown(LazySettings)).toBe("the loading fallback")
  })

  it("loads normally when the idle prefetch failed", async () => {
    let fail = true
    const loadRoutines = vi.fn(async () => {
      if (fail) throw new Error("offline")
      return { ScheduledTasksPage: Palette }
    })
    const LazyRoutines = lazyChunk(loadRoutines, (m) => m.ScheduledTasksPage)
    preloadChunk(loadRoutines)
    await settle()
    fail = false
    expect(shown(LazyRoutines)).toBe("the loading fallback")
    expect(loadRoutines).toHaveBeenCalledTimes(2)
  })
})
