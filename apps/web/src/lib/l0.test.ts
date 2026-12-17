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
  document.getElementById("kiko-instant-style")?.remove()
  document.getElementById("app")?.removeAttribute("inert")
  document.getElementById("app")?.removeAttribute("aria-hidden")
  window.__kikoL0 = undefined
  localStorage.clear()
  document.body.innerHTML = ""
  document.head.innerHTML = ""
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("index.html's reference 1:1 L0 skeleton shell", () => {
  it("paints the shimmering sidebar, chat bubbles and composer bars from the design reference", () => {
    const l0 = paint("/c/chat-1")
    expect(l0).not.toBeNull()
    expect(window.__kikoL0).toBe(l0)
    expect(l0?.querySelector(".l0-side")).not.toBeNull()
    expect(l0?.querySelector(".l0-main")).not.toBeNull()
    expect(l0?.querySelector(".l0-comp")).not.toBeNull()
    expect(l0?.querySelectorAll(".l0-bag")).toHaveLength(2)
    expect(l0?.querySelectorAll(".l0-bme")).toHaveLength(2)
    expect(l0?.querySelector("img")).toBeNull()
    expect(l0?.querySelectorAll(".l0-side .l0-b").length).toBeGreaterThan(20)
    expect(l0?.querySelectorAll(".l0-main .l0-b").length).toBeGreaterThan(25)
    expect(l0?.innerHTML).toContain("#ffffff14")
    expect(l0?.innerHTML).toContain("#ffffff1a")
    expect(l0?.innerHTML).toContain("animation:l0-shimmer 1.8s ease-in-out infinite")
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
    expect(l0?.querySelector(".l0-right")?.getAttribute("style")).toContain("width:617px")
    expect(l0?.querySelectorAll(".l0-right .l0-b").length).toBeGreaterThan(20)
    expect(l0?.innerHTML).toContain("border-left:1px solid rgba(255,255,255,.06)")
  })

  it("honors saved sidebar width and collapsed state, and hides the right panel off chat routes", () => {
    vi.spyOn(window, "innerWidth", "get").mockReturnValue(1250)
    localStorage.setItem("kiko.sidebar.width.v1", "312")
    localStorage.setItem(
      "kiko.react.workspace.v1",
      JSON.stringify({ state: { sidebarOpen: true, rightSidebarOpen: true } }),
    )
    const routinesL0 = paint("/routines")
    expect(routinesL0?.querySelector(".l0-side")?.getAttribute("style")).toContain("width:312px")
    expect(routinesL0?.querySelector(".l0-right")).toBeNull()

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

  it("paints the cached real screen synchronously for the same owner, build, route and viewport", () => {
    document.head.innerHTML = '<link id="kiko-app-css" href="/assets/index-test.css">'
    localStorage.setItem(
      "kiko.backend.config.v1",
      JSON.stringify({ backendOrigin: "https://backend.test", clerkUserId: "user_1" }),
    )
    localStorage.setItem(
      "kiko:screen.v1",
      JSON.stringify({
        v: 1,
        savedAt: Date.now(),
        owner: "https://backend.test|user_1",
        path: "/",
        w: window.innerWidth,
        h: window.innerHeight,
        cssHref: "/assets/index-test.css",
        bubbles: "",
        html: '<div style="width:100%;height:100%;background-color:rgb(20,20,20)"><p>Real cached screen</p><script>bad()</script></div>',
      }),
    )
    history.replaceState(null, "", "/")
    painter()
    const l0 = document.getElementById("kiko-l0")
    expect(l0).not.toBeNull()
    expect(window.__kikoL0).toBe(l0)
    expect(l0?.classList.contains("l0-instant")).toBe(true)
    expect(l0?.textContent).toContain("Real cached screen")
    expect(l0?.querySelector("script")).toBeNull()
    expect(l0?.querySelector(".l0-side")).toBeNull()
    expect(document.getElementById("kiko-instant-style")).not.toBeNull()
    if (document.getElementById("app")) {
      expect(document.getElementById("app")?.hasAttribute("inert")).toBe(true)
    }
  })

  it("removes the snapshot stylesheet and frees the app when the paint retires", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ matches: query.includes("reduce"), media: query }) as MediaQueryList)
    document.head.innerHTML = '<link id="kiko-app-css" href="/assets/index-test.css">'
    localStorage.setItem(
      "kiko.backend.config.v1",
      JSON.stringify({ backendOrigin: "https://backend.test", clerkUserId: "user_1" }),
    )
    localStorage.setItem(
      "kiko:screen.v1",
      JSON.stringify({
        v: 1,
        savedAt: Date.now(),
        owner: "https://backend.test|user_1",
        path: "/",
        w: window.innerWidth,
        h: window.innerHeight,
        cssHref: "/assets/index-test.css",
        bubbles: "",
        html: "<div>screen</div>",
      }),
    )
    history.replaceState(null, "", "/")
    painter()
    const l0 = document.getElementById("kiko-l0")!
    retireL0Paint(true)
    expect(l0.isConnected).toBe(false)
    expect(document.getElementById("kiko-instant-style")).toBeNull()
    if (document.getElementById("app")) {
      expect(document.getElementById("app")?.hasAttribute("inert")).toBe(false)
    }
  })

  it("does not restore a snapshot captured for different query parameters", () => {
    document.head.innerHTML = '<link id="kiko-app-css" href="/assets/index-test.css">'
    localStorage.setItem(
      "kiko.backend.config.v1",
      JSON.stringify({ backendOrigin: "https://backend.test", clerkUserId: "user_1" }),
    )
    localStorage.setItem(
      "kiko:screen.v1",
      JSON.stringify({
        v: 1,
        savedAt: Date.now(),
        owner: "https://backend.test|user_1",
        path: "/?tab=other",
        w: window.innerWidth,
        h: window.innerHeight,
        cssHref: "/assets/index-test.css",
        bubbles: "",
        html: "<div>Other query screen</div>",
      }),
    )
    history.replaceState(null, "", "/")
    painter()
    const l0 = document.getElementById("kiko-l0")
    expect(l0?.classList.contains("l0-instant")).toBe(false)
    expect(l0?.textContent).not.toContain("Other query screen")
  })

  it("falls back to the skeleton when the cached screen owner or viewport no longer matches", () => {
    document.head.innerHTML = '<link id="kiko-app-css" href="/assets/index-test.css">'
    localStorage.setItem(
      "kiko.backend.config.v1",
      JSON.stringify({ backendOrigin: "https://backend.test", clerkUserId: "user_2" }),
    )
    localStorage.setItem(
      "kiko:screen.v1",
      JSON.stringify({
        v: 1,
        savedAt: Date.now(),
        owner: "https://backend.test|user_1",
        path: "/",
        w: window.innerWidth,
        h: window.innerHeight,
        cssHref: "/assets/index-test.css",
        bubbles: "",
        html: "<div>Other user's chat</div>",
      }),
    )
    history.replaceState(null, "", "/")
    painter()
    const l0 = document.getElementById("kiko-l0")
    expect(l0?.querySelector(".l0-side")).not.toBeNull()
    expect(l0?.textContent).not.toContain("Other user's chat")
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

  it("removes instant real-screen snapshots immediately with zero fade ghosting once the real screen is ready", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ matches: false, media: query }) as MediaQueryList)
    document.head.innerHTML = '<link id="kiko-app-css" href="/assets/index-test.css">'
    localStorage.setItem(
      "kiko.backend.config.v1",
      JSON.stringify({ backendOrigin: "https://backend.test", clerkUserId: "user_1" }),
    )
    localStorage.setItem(
      "kiko:screen.v1",
      JSON.stringify({
        v: 1,
        savedAt: Date.now(),
        owner: "https://backend.test|user_1",
        path: "/",
        w: window.innerWidth,
        h: window.innerHeight,
        cssHref: "/assets/index-test.css",
        bubbles: "",
        html: "<div>Instant screen</div>",
      }),
    )
    history.replaceState(null, "", "/")
    painter()
    const l0 = document.getElementById("kiko-l0")!
    expect(l0.classList.contains("l0-instant")).toBe(true)
    retireL0Paint(true)
    expect(l0.isConnected).toBe(false)
    expect(document.getElementById("kiko-instant-style")).toBeNull()
  })

  it("removes immediately with zero fade delay under prefers-reduced-motion: reduce", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ matches: query.includes("reduce"), media: query }) as MediaQueryList)
    const l0 = paint("/c/chat-1")!
    retireL0Paint(true)
    expect(l0.isConnected).toBe(false)
  })
})
