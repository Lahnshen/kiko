// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { captureInstantScreenNow } from "./instant-screen"
import { clearInstantScreen, INSTANT_SCREEN_KEY } from "./instant-screen-key"

const OWNER_CONFIG = JSON.stringify({
  backendOrigin: "https://backend.test",
  clerkUserId: "user_1",
})

let originalRect: PropertyDescriptor | undefined

beforeEach(() => {
  localStorage.clear()
  document.head.innerHTML = '<link id="kiko-app-css" href="/assets/index-test.css"><meta name="kiko-build" content="build-1">'
  document.body.innerHTML = '<div id="app"><div class="root"><p>Hello</p></div></div>'
  localStorage.setItem("kiko.backend.config.v1", OWNER_CONFIG)
  ;(window as unknown as { __kikoBooted?: boolean }).__kikoBooted = true
  history.replaceState(null, "", "/c/chat-1")
  originalRect = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "getBoundingClientRect")
  Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", {
    configurable: true,
    value(this: HTMLElement) {
      const width = this.classList?.contains("root") ? window.innerWidth : 100
      const height = this.classList?.contains("root") ? window.innerHeight : 20
      return {
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        width,
        height,
        right: width,
        bottom: height,
        toJSON: () => ({}),
      } as DOMRect
    },
  })
})

afterEach(() => {
  localStorage.clear()
  document.head.innerHTML = ""
  document.body.innerHTML = ""
  ;(window as unknown as { __kikoBooted?: boolean; __kikoScreenSuspended?: boolean }).__kikoBooted = false
  ;(window as unknown as { __kikoScreenSuspended?: boolean }).__kikoScreenSuspended = false
  vi.restoreAllMocks()
  if (originalRect) Object.defineProperty(HTMLElement.prototype, "getBoundingClientRect", originalRect)
  else delete (HTMLElement.prototype as unknown as { getBoundingClientRect?: unknown }).getBoundingClientRect
})

const saved = () => {
  const raw = localStorage.getItem(INSTANT_SCREEN_KEY)
  expect(raw).not.toBeNull()
  return JSON.parse(raw!) as {
    v: number
    owner: string
    build: string
    path: string
    w: number
    h: number
    cssHref: string
    bubbles: string
    html: string
  }
}

describe("instant real-screen capture", () => {
  it("stores the owner, build, route/search, viewport and css link with the real DOM", () => {
    history.replaceState(null, "", "/c/chat-1?tab=active")
    expect(captureInstantScreenNow()).toBe(true)
    const snap = saved()
    expect(snap).toMatchObject({
      v: 2,
      owner: "https://backend.test|user_1",
      build: "build-1",
      path: "/c/chat-1?tab=active",
      w: window.innerWidth,
      h: window.innerHeight,
      cssHref: "/assets/index-test.css",
    })
    expect(snap.html).toContain("Hello")
  })

  it("never serializes input values, password values or editable drafts", () => {
    document.body.innerHTML =
      '<div id="app"><div class="root">' +
      '<input type="password" value="super-secret-token" placeholder="API key">' +
      '<textarea placeholder="Message Yuki">unsent private draft</textarea>' +
      '<div contenteditable="true" data-placeholder="Write here">secret editable draft</div>' +
      "</div></div>"
    expect(captureInstantScreenNow()).toBe(true)
    const raw = saved()
    expect(raw.html).not.toContain("super-secret-token")
    expect(raw.html).not.toContain("unsent private draft")
    expect(raw.html).not.toContain("secret editable draft")
    expect(raw.html).toContain("API key")
    expect(raw.html).toContain("Message Yuki")
  })

  it.each([
    ["l0 overlay is still covering the app", () => { document.body.insertAdjacentHTML("beforeend", '<div id="kiko-l0"></div>') }],
    ["a loading hold is present", () => { document.querySelector("#app > div")?.setAttribute("data-l0-hold", "") }],
    ["an aria-busy region is still loading", () => { document.querySelector("#app > div")?.setAttribute("aria-busy", "true") }],
    ["a boot error is showing", () => { document.body.innerHTML = '<div id="app"><div role="alert">Failed</div></div>' }],
    ["a prose bubble is actively streaming", () => { document.body.innerHTML = '<div id="app"><div class="root"><div data-air="on">Streaming...</div></div></div>' }],
    ["a live tool shine is running", () => { document.body.innerHTML = '<div id="app"><div class="root"><span class="live-tool-shine">Thinking</span></div></div>' }],
    ["the shell is held still during resize", () => { document.documentElement.setAttribute("data-still", "") }],
    ["the right panel is transitioning", () => { document.documentElement.dataset.rightPanelTransition = "1" }],
  ])("refuses to capture while %s", (_name, mutate) => {
    try {
      mutate()
      expect(captureInstantScreenNow()).toBe(false)
      expect(localStorage.getItem(INSTANT_SCREEN_KEY)).toBeNull()
    } finally {
      document.documentElement.removeAttribute("data-still")
      delete document.documentElement.dataset.rightPanelTransition
    }
  })

  it("keeps measured fractional offsets after scrolling without reapplying transforms", () => {
    const root = document.querySelector<HTMLElement>(".root")!
    root.scrollTop = 56
    const child = root.querySelector("p")!
    child.style.transform = "translateY(80px)"
    Object.defineProperty(child, "getBoundingClientRect", {
      value: () => new DOMRect(14.5, 24.25, 150.25, 40),
    })
    expect(captureInstantScreenNow()).toBe(true)
    const { html } = saved()
    expect(html).toContain("position:absolute;left:14.5px;top:24.25px;width:150.25px;height:40px")
    expect(html).not.toContain("translateY")
  })

  it("preserves single-sided borders without dropping them when border-top is none", () => {
    document.body.innerHTML =
      '<div id="app"><div class="root">' +
      '<div class="fold" style="border-bottom: 1px solid rgb(40, 40, 40)">Worked for 14s</div>' +
      '<div class="panel" style="border-left: 1px solid rgb(50, 50, 50)">Files</div>' +
      "</div></div>"
    expect(captureInstantScreenNow()).toBe(true)
    const snap = saved()
    expect(snap.html).toContain("border-bottom:1px solid rgb(40, 40, 40)")
    expect(snap.html).toContain("border-left:1px solid rgb(50, 50, 50)")
    expect(snap.html).not.toContain("border-style:none")
  })

  it("skips callback/artifact routes and requires a stored backend owner", () => {
    history.replaceState(null, "", "/mcp/oauth/callback")
    expect(captureInstantScreenNow()).toBe(false)
    history.replaceState(null, "", "/c/chat-1")
    localStorage.removeItem("kiko.backend.config.v1")
    expect(captureInstantScreenNow()).toBe(false)
  })

  it("escapes computed style quotes so snapshot markup stays inside the style attribute", () => {
    document.body.innerHTML =
      '<div id="app"><div class="root"><p style=\'font-family:"My Font", sans-serif\'>Styled</p></div></div>'
    expect(captureInstantScreenNow()).toBe(true)
    const snap = saved()
    const template = document.createElement("template")
    template.innerHTML = snap.html
    expect(template.content.querySelector("p")?.textContent).toBe("Styled")
  })

  it("clearInstantScreen removes the snapshot and suspends recapture after owner changes", () => {
    expect(captureInstantScreenNow()).toBe(true)
    clearInstantScreen()
    expect(localStorage.getItem(INSTANT_SCREEN_KEY)).toBeNull()
    expect(captureInstantScreenNow()).toBe(false)
  })
})
