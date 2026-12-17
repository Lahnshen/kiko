// @vitest-environment happy-dom
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { L0_HOLD_ATTRIBUTE, retireL0Paint } from "./l0"

/** index.html's inline L0 painter, run as the browser runs it before any module loads. */
const painter = (() => {
  const html = readFileSync(join(import.meta.dirname, "../../index.html"), "utf8")
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((match) => match[1]!)
    .find((body) => body.includes("kiko-l0"))
  if (!script) throw new Error("index.html has no L0 painter")
  return () => new Function(script)()
})()

const paint = (path = "/c/chat-1") => {
  history.replaceState(null, "", path)
  painter()
  return document.getElementById("kiko-l0")
}

afterEach(() => {
  document.getElementById("kiko-l0")?.remove()
  window.__kikoL0 = undefined
  localStorage.clear()
  document.body.innerHTML = ""
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("index.html's responsive shimmering L0 skeleton shell", () => {
  it("paints the responsive shimmering skeleton shell with chat bubbles and sidebar rows", () => {
    const l0 = paint("/c/chat-1")
    expect(l0).not.toBeNull()
    expect(window.__kikoL0).toBe(l0)
    expect(l0?.querySelector(".l0-side")).not.toBeNull()
    expect(l0?.querySelector(".l0-chat")).not.toBeNull()
    expect(l0?.querySelector(".l0-comp")).not.toBeNull()
    expect(l0?.querySelector(".l0-bub")).not.toBeNull()
    expect(l0?.querySelector(".l0-b")).not.toBeNull()
    expect(l0?.querySelector("img")?.getAttribute("src")).toBe("/brand/yuki-fuji.svg")
  })

  it("paints route-specific skeletons and honors saved sidebar width and collapsed state", () => {
    localStorage.setItem("kiko.sidebar.width.v1", "312")
    const routinesL0 = paint("/routines")
    expect(routinesL0?.querySelector(".l0-side")).not.toBeNull()
    expect(routinesL0?.querySelector(".l0-routines")).not.toBeNull()
    expect(routinesL0?.innerHTML).toContain("width:312px")

    routinesL0?.remove()
    window.__kikoL0 = undefined
    localStorage.setItem("kiko.react.workspace.v1", JSON.stringify({ state: { sidebarOpen: false } }))
    const collapsedL0 = paint("/explore")
    expect(collapsedL0?.querySelector(".l0-side")).toBeNull()
    expect(collapsedL0?.querySelector(".l0-explore")).not.toBeNull()
  })

  it("skips standalone artifact and callback routes", () => {
    expect(paint("/a/s/public-demo")).toBeNull()
    expect(paint("/mcp/oauth/callback")).toBeNull()
    expect(paint("/connect/callback")).toBeNull()
  })
})

describe("retiring the L0 paint", () => {
  it("waits while part of the screen under it still loads, then fades out via compositor opacity", () => {
    vi.useFakeTimers()
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ matches: false, media: query }) as MediaQueryList)
    const l0 = paint("/c/chat-1")!
    const loading = document.createElement("div")
    loading.setAttribute(L0_HOLD_ATTRIBUTE, "")
    document.body.appendChild(loading)
    retireL0Paint()
    expect(window.__kikoL0).toBe(l0)
    loading.remove()
    retireL0Paint()
    expect(window.__kikoL0).toBeUndefined()
    expect(l0.style.pointerEvents).toBe("none")
    expect(l0.style.opacity).toBe("0")
    vi.advanceTimersByTime(150)
    expect(l0.isConnected).toBe(false)
  })

  it("never holds the real screen back more than the hold cap", () => {
    vi.useFakeTimers()
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ matches: false, media: query }) as MediaQueryList)
    const l0 = paint("/c/chat-1")!
    const loading = document.createElement("div")
    loading.setAttribute(L0_HOLD_ATTRIBUTE, "")
    document.body.appendChild(loading)
    retireL0Paint()
    vi.advanceTimersByTime(1_200)
    expect(window.__kikoL0).toBeUndefined()
    vi.advanceTimersByTime(150)
    expect(l0.isConnected).toBe(false)
  })

  it("removes immediately with zero fade delay under prefers-reduced-motion: reduce", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ matches: query.includes("reduce"), media: query }) as MediaQueryList)
    const l0 = paint("/c/chat-1")!
    retireL0Paint(true)
    expect(l0.isConnected).toBe(false)
  })
})
