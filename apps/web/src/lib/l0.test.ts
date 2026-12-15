// @vitest-environment happy-dom
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { L0_HOLD_ATTRIBUTE, REMEMBERED_SCREEN_KEY, retireL0Paint } from "./l0"

/** index.html's inline L0 painter, run as the browser runs it before any module loads. */
const painter = (() => {
  const html = readFileSync(join(import.meta.dirname, "../../index.html"), "utf8")
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!).find((body) => body.includes("kiko:skeleton:v1"))
  if (!script) throw new Error("index.html has no L0 painter")
  return () => new Function(script)()
})()

const screen = (overrides: Record<string, unknown> = {}) => ({
  v: 2,
  u: "user_a",
  p: "/c/chat-1",
  w: window.innerWidth,
  h: window.innerHeight,
  at: Date.now(),
  bg: "rgb(20, 20, 20)",
  base: "rgb(7, 7, 7)",
  hi: "rgb(40, 40, 40)",
  sweep: "2.6s",
  reveal: "0.15s",
  ease: "cubic-bezier(0.165, 0.84, 0.44, 1)",
  s: ["background:rgb(33, 33, 33)", "img:/brand/yuki-fuji.svg", "img://evil.example/x.svg"],
  r: [
    [0, 0, 272, 900, "0px", 0, 0],
    [20, 140, 120, 10, "4px", -1, 0],
    [320, 600, 480, 10, "4px", -1, 1],
    [188, 620, 62, 62, "0px", 1, 0],
    [0, 0, 10, 10, "0px", 2, 0],
  ],
  ...overrides,
})

const paint = (remembered: unknown, path = "/c/chat-1") => {
  history.replaceState(null, "", path)
  localStorage.setItem(REMEMBERED_SCREEN_KEY, JSON.stringify(remembered))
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

describe("index.html's paint of the last screen", () => {
  it("draws every remembered shape where it was: surfaces with their colour, text as skeleton bars", () => {
    const l0 = paint(screen())
    const shapes = [...(l0?.querySelectorAll("i") ?? [])]
    expect(shapes).toHaveLength(4)
    expect([...(l0?.querySelectorAll("img") ?? [])].map((img) => img.getAttribute("src"))).toEqual(["/brand/yuki-fuji.svg"])
    expect(shapes[0]?.getAttribute("style")).toContain("background:rgb(33, 33, 33)")
    expect(shapes[1]?.className).toBe("b")
    expect(shapes[2]?.getAttribute("style")).toContain("left:320px;top:600px;width:480px;height:10px")
    expect(window.__kikoL0).toBe(l0)
  })

  it("leaves the route's own content out when the page opens somewhere else", () => {
    const l0 = paint(screen(), "/routines")
    expect(l0?.querySelectorAll("i")).toHaveLength(3)
  })

  it("paints nothing for a window of another size, an old screen or an unknown shape", () => {
    expect(paint(screen({ w: window.innerWidth + 200 }))).toBeNull()
    expect(paint(screen({ at: Date.now() - 8 * 24 * 3_600_000 }))).toBeNull()
    expect(paint({ ...screen(), v: 1 })).toBeNull()
  })
})

describe("retiring the L0 paint", () => {
  const still = () => vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ matches: query.includes("reduce"), media: query }) as MediaQueryList)

  it("waits while part of the screen under it still loads, then gives way", () => {
    vi.useFakeTimers()
    still()
    const l0 = paint(screen())!
    const loading = document.createElement("div")
    loading.setAttribute(L0_HOLD_ATTRIBUTE, "")
    document.body.appendChild(loading)
    retireL0Paint()
    expect(window.__kikoL0).toBe(l0)
    loading.remove()
    retireL0Paint()
    expect(window.__kikoL0).toBeUndefined()
    expect(l0.style.pointerEvents).toBe("none")
    vi.advanceTimersByTime(200)
    expect(l0.isConnected).toBe(false)
  })

  it("never holds the real screen back more than a moment", () => {
    vi.useFakeTimers()
    still()
    const l0 = paint(screen())!
    const loading = document.createElement("div")
    loading.setAttribute(L0_HOLD_ATTRIBUTE, "")
    document.body.appendChild(loading)
    retireL0Paint()
    vi.advanceTimersByTime(1_200)
    expect(window.__kikoL0).toBeUndefined()
    vi.advanceTimersByTime(200)
    expect(l0.isConnected).toBe(false)
  })

  it("sweeps away behind one diagonal front when motion is welcome", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ matches: false, media: query }) as MediaQueryList)
    const l0 = paint(screen())!
    let swept: Keyframe[] = []
    l0.animate = ((frames: Keyframe[]) => {
      swept = frames
      return { finished: Promise.resolve() } as unknown as Animation
    }) as typeof l0.animate
    retireL0Paint(true)
    expect(l0.style.maskImage || l0.style.getPropertyValue("mask-image")).toContain("linear-gradient(110deg")
    expect(swept.map((frame) => frame.maskPosition)).toEqual(["100% 0", "0% 0"])
    await Promise.resolve()
    await Promise.resolve()
    expect(l0.isConnected).toBe(false)
  })
})
