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
  document.head.innerHTML = ""
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("index.html's calm structural L0 shell", () => {
  it("paints only the honest structural surfaces with zero fake message bubbles or shimmer bars", () => {
    const l0 = paint("/c/chat-1")
    expect(l0).not.toBeNull()
    expect(window.__kikoL0).toBe(l0)
    expect(l0?.querySelector(".l0-side")).not.toBeNull()
    expect(l0?.querySelector(".l0-main")).not.toBeNull()
    expect(l0?.querySelector(".l0-comp")).not.toBeNull()
    expect(l0?.querySelectorAll(".l0-bag")).toHaveLength(0)
    expect(l0?.querySelectorAll(".l0-bme")).toHaveLength(0)
    expect(l0?.querySelectorAll(".l0-b")).toHaveLength(0)
    expect(l0?.querySelector("img")).toBeNull()
    expect(l0?.innerHTML).not.toContain("l0-shimmer")
  })

  it("mirrors an open right Files panel at the reference 1250px layout", () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1250)
    localStorage.setItem(
      "kiko.react.workspace.v1",
      JSON.stringify({ state: { sidebarOpen: true, rightSidebarOpen: true, rightSidebarWidth: 617 }, version: 1 }),
    )
    localStorage.setItem("kiko:right-panel-width", "617")
    const l0 = paint("/c/chat-1")
    expect(l0?.querySelector(".l0-side")?.getAttribute("style")).toContain("width:272px")
    expect(l0?.hasAttribute("data-files")).toBe(true)
    expect(l0?.querySelector(".l0-right")?.getAttribute("style")).toContain("width:617px")
    expect(l0?.innerHTML).toContain("border-left:1px solid rgba(255,255,255,.06)")
  })

  it("honors saved sidebar width and collapsed state, and hides right panel & composer off chat routes", () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1250)
    localStorage.setItem("kiko.sidebar.width", "312")
    localStorage.setItem(
      "kiko.react.workspace.v1",
      JSON.stringify({ state: { sidebarOpen: true, rightSidebarOpen: true } }),
    )
    const routinesL0 = paint("/routines")
    expect(routinesL0?.querySelector(".l0-side")?.getAttribute("style")).toContain("width:312px")
    expect(routinesL0?.querySelector(".l0-right")).toBeNull()
    expect(routinesL0?.querySelector(".l0-comp")).toBeNull()

    routinesL0?.remove()
    window.__kikoL0 = undefined
    localStorage.setItem("kiko.react.workspace.v1", JSON.stringify({ state: { sidebarOpen: false } }))
    const collapsedL0 = paint("/c/chat-1")
    expect(collapsedL0?.querySelector(".l0-side")).toBeNull()
    expect(collapsedL0?.querySelector(".l0-main")).not.toBeNull()
  })

  it("skips standalone artifact and callback routes", () => {
    expect(paint("/a/s/public-demo")).toBeNull()
    expect(paint("/mcp/oauth/callback")).toBeNull()
    expect(paint("/connect/callback")).toBeNull()
  })

  it("clears legacy instant-screen cache entries and never paints frozen DOM screenshots", () => {
    localStorage.setItem("kiko:screen.v1", JSON.stringify({ v: 2, html: "<div>Stale screenshot</div>" }))
    const l0 = paint("/")
    expect(localStorage.getItem("kiko:screen.v1")).toBeNull()
    expect(l0?.classList.contains("l0-instant")).toBe(false)
    expect(l0?.textContent).not.toContain("Stale screenshot")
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
    vi.advanceTimersByTime(7_999)
    expect(window.__kikoL0).toBe(l0)
    vi.advanceTimersByTime(1)
    expect(window.__kikoL0).toBeUndefined()
    vi.advanceTimersByTime(150)
    expect(l0.isConnected).toBe(false)
  })

  it("releases automatically when the last subtree holding the paint stops loading", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ matches: false, media: query }) as MediaQueryList)
    const l0 = paint("/c/chat-1")!
    const loading = document.createElement("div")
    loading.setAttribute(L0_HOLD_ATTRIBUTE, "")
    document.body.appendChild(loading)
    retireL0Paint()
    expect(window.__kikoL0).toBe(l0)
    loading.removeAttribute(L0_HOLD_ATTRIBUTE)
    await vi.waitFor(() => expect(window.__kikoL0).toBeUndefined())
    expect(l0.style.opacity).toBe("0")
  })

  it("removes immediately with zero fade delay under prefers-reduced-motion: reduce", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ matches: query.includes("reduce"), media: query }) as MediaQueryList)
    const l0 = paint("/c/chat-1")!
    retireL0Paint(true)
    expect(l0.isConnected).toBe(false)
  })
})
