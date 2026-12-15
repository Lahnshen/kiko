// @vitest-environment happy-dom
import type { AdditiveSlotName, ExclusiveSlotName } from "@kiko/protocol/packages"
import type { TockClientSdk, TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

const callBackendMock = vi.fn()
vi.mock("~/backend/calls", () => ({
  callBackend: (...args: unknown[]) => callBackendMock(...args),
}))

import { PackagePage } from "../PackagePage"
import { resetPackageSlots, setPackageBootState, setPackageSlots } from "../slot-store"
import { AdditiveSlot, registerSandboxedSlotRenderer } from "../SlotOutlet"
import {
  buildPackageSandboxCsp,
  buildSandboxedSlotHtml,
  clampSandboxHeight,
  clearSlotBundleCache,
  installSandboxedSlotRenderer,
  SANDBOX_MAX_HEIGHT,
  SANDBOX_MIN_HEIGHT,
  SandboxedSlotFrame,
} from "./SandboxedSlotFrame"

function makeSdk(
  packageId: string,
  overrides: Partial<TockClientSdk> = {},
): TockClientSdk {
  return {
    packageId,
    version: "1.0.0",
    useActiveThread: () => null,
    useMessages: () => [],
    useStreamingState: () => ({ busy: false, streamingText: "" }),
    sendMessage: vi.fn(async () => {}),
    navigate: vi.fn(),
    toast: vi.fn(),
    usePackageState: <T,>() => ({ value: null as T, version: 0, loading: false, patch: async () => {} }),
    usePackageSettings: () => ({}) as never,
    callServer: vi.fn(async () => ({ ok: true }) as never),
    onServerEvent: () => () => {},
    ...overrides,
  }
}

function makeEntry(
  overrides: Partial<TockSlotEntryDescriptor> & {
    readonly packageId: string
    readonly slot: ExclusiveSlotName | AdditiveSlotName
  },
): TockSlotEntryDescriptor {
  return {
    version: "1.0.0",
    trust: "sandboxed",
    exportName: "default",
    order: 0,
    scope: "global",
    config: {},
    connectAllowlist: [],
    sdk: makeSdk(overrides.packageId),
    ...overrides,
  }
}

let root: Root | undefined
const getHost = () => {
  let el = document.body.querySelector("#sandbox-test-root") as HTMLDivElement | null
  if (!el) {
    el = document.createElement("div")
    el.id = "sandbox-test-root"
    document.body.appendChild(el)
  }
  return el
}

const renderNode = async (element: ReturnType<typeof createElement>) => {
  root ??= createRoot(getHost())
  await act(async () => root!.render(element))
  return getHost()
}

function extractNonceFromSrcDoc(iframe: HTMLIFrameElement): string {
  const srcdoc = iframe.getAttribute("srcdoc") ?? ""
  const match = /"nonce":"([^"]+)"/.exec(srcdoc)
  if (!match?.[1]) throw new Error("Failed to extract nonce from iframe srcdoc")
  return match[1]
}

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  document.body.innerHTML = ""
  resetPackageSlots()
  registerSandboxedSlotRenderer(null)
  clearSlotBundleCache()
  callBackendMock.mockReset()
  vi.restoreAllMocks()
})

const flushAsync = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

describe("buildPackageSandboxCsp", () => {
  it("sets connect-src 'none' when allowlist is empty", () => {
    const csp = buildPackageSandboxCsp([])
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("script-src 'unsafe-inline' blob:")
    expect(csp).toContain("style-src 'unsafe-inline'")
    expect(csp).toContain("img-src data: blob: https:")
    expect(csp).toContain("font-src data: https:")
    expect(csp).toContain("connect-src 'none'")
  })

  it("allows valid https, wss, and localhost origins while deduplicating", () => {
    const csp = buildPackageSandboxCsp([
      "https://api.example.com",
      "wss://stream.example.com:8443",
      "http://localhost:*",
      "http://localhost:3000",
      "https://api.example.com/",
      "https://*.cdn.example.com",
    ])
    expect(csp).toContain(
      "connect-src https://api.example.com wss://stream.example.com:8443 http://localhost:* http://localhost:3000 https://*.cdn.example.com;",
    )
  })

  it("rejects CSP injection attempts, wildcards, javascript:, newlines, quotes, and non-localhost http", () => {
    const csp = buildPackageSandboxCsp([
      "https://evil.com; script-src *",
      "https://evil.com\nscript-src *",
      "https://evil.com\r\ndefault-src *",
      "https://evil.com 'unsafe-eval'",
      'https://evil.com"',
      "javascript:alert(1)",
      "*",
      "https://*",
      "https://*.com",
      "http://example.com",
      "ws://example.com",
      "data:text/html,hi",
      "https://user:pass@example.com",
      "https://api.example.com/path?x=1",
    ])
    expect(csp).toContain("connect-src 'none'")
    expect(csp).not.toContain("evil.com")
    expect(csp).not.toContain("javascript:")
    expect(csp).not.toContain("unsafe-eval")
  })
})

describe("buildSandboxedSlotHtml", () => {
  it("embeds strict CSP, theme CSS variables, and window.tockPackage bridge bound to nonce", () => {
    const html = buildSandboxedSlotHtml({
      packageId: "@alex/tock-anime",
      slot: "sidebar.nav",
      nonce: "nonce-test-123",
      connectAllowlist: ["https://api.jikan.moe", "https://bad.com; script-src *"],
      themeVars: {
        "--background": "#101010; } body { display:none }",
        "--primary": "#7264A8",
      },
    })

    expect(html).toContain('<meta http-equiv="Content-Security-Policy" content="')
    expect(html).toContain("connect-src https://api.jikan.moe;")
    expect(html).not.toContain("bad.com")
    for (const cssVar of [
      "--background",
      "--foreground",
      "--card",
      "--border",
      "--primary",
      "--muted-foreground",
      "--radius",
      "--font-sans",
      "--font-mono",
    ]) {
      expect(html).toContain(`${cssVar}:`)
    }
    expect(html).not.toContain("body { display:none }")
    expect(html).not.toContain('data-nonce=')
    expect(html).toContain('"nonce":"nonce-test-123"')
    expect(html).toContain('"tockPackage"')
    expect(html).toContain("callServer(")
    expect(html).toContain("getState(")
    expect(html).toContain("patchState(")
    expect(html).toContain("sendMessage(")
    expect(html).toContain("toast(")
    expect(html).toContain("resize(")
    expect(html).toContain("onStateChange(")
  })
})

describe("SandboxedSlotFrame", () => {
  it("always renders iframe with sandbox='allow-scripts' and never allow-same-origin", async () => {
    const entry = makeEntry({
      packageId: "@community/widget",
      slot: "rightPanel.tab",
      title: "Community Widget",
      connectAllowlist: ["https://api.example.com"],
    })
    const host = await renderNode(createElement(SandboxedSlotFrame, { entry }))
    const iframe = host.querySelector("iframe") as HTMLIFrameElement | null
    expect(iframe).not.toBeNull()
    expect(iframe!.getAttribute("sandbox")).toBe("allow-scripts")
    expect(iframe!.getAttribute("sandbox")).not.toContain("allow-same-origin")
    expect(iframe!.getAttribute("referrerpolicy")).toBe("no-referrer")
    expect(iframe!.getAttribute("srcdoc")).toContain("connect-src https://api.example.com;")
  })

  it("rejects postMessage requests with wrong nonce, wrong packageId, or foreign event.source", async () => {
    const callServer = vi.fn(async () => ({ ok: true }) as never)
    const toast = vi.fn()
    const sendMessage = vi.fn(async () => {})
    const entry = makeEntry({
      packageId: "@alex/tock-anime",
      slot: "rightPanel.tab",
      sdk: makeSdk("@alex/tock-anime", { callServer, toast, sendMessage }),
    })

    const host = await renderNode(createElement(SandboxedSlotFrame, { entry, initialHeight: 200 }))
    const iframe = host.querySelector("iframe") as HTMLIFrameElement
    const validNonce = extractNonceFromSrcDoc(iframe)

    await act(async () => {
      // Non-opaque origin (must be "null" for sandbox="allow-scripts" without allow-same-origin)
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://attacker.example",
          source: iframe.contentWindow,
          data: {
            type: "tock:pkg:toast",
            nonce: validNonce,
            packageId: "@alex/tock-anime",
            message: "wrong origin",
          },
        }),
      )
      // Wrong nonce
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            type: "tock:pkg:call",
            nonce: "forged-nonce",
            packageId: "@alex/tock-anime",
            requestId: "r1",
            action: "sync",
          },
        }),
      )
      // Wrong packageId
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            type: "tock:pkg:toast",
            nonce: validNonce,
            packageId: "@other/pkg",
            message: "spoofed",
          },
        }),
      )
      // Foreign event.source (host window instead of iframe.contentWindow)
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: window,
          data: {
            type: "tock:pkg:resize",
            nonce: validNonce,
            packageId: "@alex/tock-anime",
            height: 600,
          },
        }),
      )
      // Null event.source
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: null,
          data: {
            type: "tock:pkg:sendMessage",
            nonce: validNonce,
            packageId: "@alex/tock-anime",
            text: "hijack",
          },
        }),
      )
    })

    expect(callServer).not.toHaveBeenCalled()
    expect(toast).not.toHaveBeenCalled()
    expect(sendMessage).not.toHaveBeenCalled()
    expect(iframe.style.height).toBe("200px")
  })

  it("enforces scope binding, default-deny sendMessage, toCloneable props, package.state.changed forwarding, and height clamping", async () => {
    const callServer = vi.fn(async () => ({ items: [1, 2, 3] }) as never)
    const toast = vi.fn()
    const sendMessage = vi.fn(async () => {})
    const stateEventHandlers: Array<(payload: unknown) => void> = []
    const onServerEventSpy = vi.fn()
    const onServerEvent: TockClientSdk["onServerEvent"] = (eventName, handler) => {
      onServerEventSpy(eventName, handler)
      if (eventName === "package.state.changed") {
        stateEventHandlers.push((payload) => handler(payload as never))
      }
      return () => {}
    }
    callBackendMock.mockImplementation(async (tag: string) => {
      if (tag === "package.stateGet") return { version: 2, value: { count: 4 } }
      if (tag === "package.statePatch") return { version: 3, value: { count: 5 } }
      return null
    })

    const entry = makeEntry({
      packageId: "@alex/tock-anime",
      slot: "rightPanel.tab",
      scope: "channel:ch-active",
      config: { allowSendMessage: false },
      sdk: makeSdk("@alex/tock-anime", { callServer, toast, sendMessage, onServerEvent }),
    })

    const host = await renderNode(
      createElement(SandboxedSlotFrame, {
        entry,
        initialHeight: 200,
        props: { activeThreadId: "ch-active", onNavigateThread: () => {} },
      }),
    )
    const iframe = host.querySelector("iframe") as HTMLIFrameElement
    const validNonce = extractNonceFromSrcDoc(iframe)
    const replySpy = vi.spyOn(iframe.contentWindow!, "postMessage")

    // Functions in props must be stripped safely instead of throwing DataCloneError
    expect(iframe.getAttribute("srcdoc")).toContain('"activeThreadId":"ch-active"')
    expect(iframe.getAttribute("srcdoc")).not.toContain("onNavigateThread")
    expect(onServerEventSpy).toHaveBeenCalledWith("package.state.changed", expect.any(Function))

    await act(async () => {
      // Cross-channel spoofing in callServer & stateGet must be ignored / bound to active channel
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            type: "tock:pkg:call",
            nonce: validNonce,
            packageId: "@alex/tock-anime",
            requestId: "req_call",
            action: "listWatchlist",
            args: { status: "watching" },
            channelId: "ch-victim",
          },
        }),
      )
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            type: "tock:pkg:stateGet",
            nonce: validNonce,
            packageId: "@alex/tock-anime",
            requestId: "req_get",
            scope: "channel:ch-victim",
          },
        }),
      )
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            type: "tock:pkg:statePatch",
            nonce: validNonce,
            packageId: "@alex/tock-anime",
            requestId: "req_patch",
            scope: "global",
            value: { count: 5 },
            expectedVersion: 2,
          },
        }),
      )
      // Default-deny sendMessage when config.allowSendMessage !== true
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            type: "tock:pkg:sendMessage",
            nonce: validNonce,
            packageId: "@alex/tock-anime",
            requestId: "req_send_denied",
            text: "Unauthorized send",
            threadId: "ch-victim",
          },
        }),
      )
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            type: "tock:pkg:toast",
            nonce: validNonce,
            packageId: "@alex/tock-anime",
            message: "Added to watchlist",
            kind: "success",
          },
        }),
      )
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            type: "tock:pkg:resize",
            nonce: validNonce,
            packageId: "@alex/tock-anime",
            height: 520,
          },
        }),
      )
    })

    expect(callServer).toHaveBeenCalledWith("listWatchlist", { status: "watching" }, { channelId: "ch-active" })
    expect(callBackendMock).toHaveBeenCalledWith("package.stateGet", {
      id: "@alex/tock-anime",
      scope: "channel:ch-active",
    })
    expect(callBackendMock).toHaveBeenCalledWith("package.statePatch", {
      id: "@alex/tock-anime",
      value: { count: 5 },
      scope: "global",
      expectedVersion: 2,
    })
    expect(sendMessage).not.toHaveBeenCalled()
    expect(replySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "tock:pkg:response",
        requestId: "req_send_denied",
        ok: false,
        error: "permission_denied:sendMessage",
      }),
      "*",
    )
    expect(toast).toHaveBeenCalledWith("Added to watchlist", "success")
    expect(iframe.style.height).toBe("520px")
    expect(replySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "tock:pkg:response",
        nonce: validNonce,
        packageId: "@alex/tock-anime",
        requestId: "req_call",
        ok: true,
        result: { items: [1, 2, 3] },
      }),
      "*",
    )

    // Forward package.state.changed into the iframe
    stateEventHandlers[0]?.({ scope: "global", value: { count: 9 }, version: 4 })
    expect(replySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "tock:pkg:stateChanged",
        nonce: validNonce,
        packageId: "@alex/tock-anime",
        scope: "global",
        value: { count: 9 },
        version: 4,
      }),
      "*",
    )

    // Explicit allowSendMessage: true permits sending strictly to the bound active channel
    const allowedEntry = makeEntry({
      packageId: "@alex/tock-anime",
      slot: "rightPanel.tab",
      scope: "channel:ch-active",
      config: { allowSendMessage: true },
      sdk: makeSdk("@alex/tock-anime", { callServer, toast, sendMessage }),
    })
    await renderNode(createElement(SandboxedSlotFrame, { entry: allowedEntry, initialHeight: 200 }))
    const allowedNonce = extractNonceFromSrcDoc(iframe)
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            type: "tock:pkg:sendMessage",
            nonce: allowedNonce,
            packageId: "@alex/tock-anime",
            requestId: "req_send_ok",
            text: "Recommend an anime",
            threadId: "ch-victim",
          },
        }),
      )
    })
    expect(sendMessage).toHaveBeenCalledWith("Recommend an anime", { threadId: "ch-active" })

    // Clamping checks: below min (48px) and above max (4000px)
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: { type: "tock:pkg:resize", nonce: allowedNonce, packageId: "@alex/tock-anime", height: 10 },
        }),
      )
    })
    expect(iframe.style.height).toBe(`${SANDBOX_MIN_HEIGHT}px`)

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: { type: "tock:pkg:resize", nonce: allowedNonce, packageId: "@alex/tock-anime", height: 99999 },
        }),
      )
    })
    expect(iframe.style.height).toBe(`${SANDBOX_MAX_HEIGHT}px`)
    expect(clampSandboxHeight(Number.NaN)).toBe(SANDBOX_MIN_HEIGHT)
  })

  it("caches fetched slot bundles by assetUrl so remounting costs zero extra fetches", async () => {
    const bundle = "export default function mount() {}"
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(bundle, { status: 200 }))
    const entry = makeEntry({
      packageId: "@community/cached-widget",
      slot: "rightPanel.tab",
      uiAssetUrl: "/api/packages/pkg/%40community%2Fcached-widget/1.0.0/dist/widget.js",
    })

    const host = await renderNode(createElement(SandboxedSlotFrame, { entry }))
    await flushAsync()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const iframe = host.querySelector("iframe") as HTMLIFrameElement
    const nonce = extractNonceFromSrcDoc(iframe)
    const postSpy = vi.spyOn(iframe.contentWindow!, "postMessage")
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: { type: "tock:pkg:ready", nonce, packageId: entry.packageId },
        }),
      )
    })
    expect(postSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: "tock:pkg:loadBundle", code: bundle, nonce, packageId: entry.packageId }),
      "*",
    )

    await act(async () => root?.unmount())
    root = undefined
    document.body.innerHTML = ""

    const host2 = await renderNode(createElement(SandboxedSlotFrame, { entry }))
    await flushAsync()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const iframe2 = host2.querySelector("iframe") as HTMLIFrameElement
    const nonce2 = extractNonceFromSrcDoc(iframe2)
    const postSpy2 = vi.spyOn(iframe2.contentWindow!, "postMessage")
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe2.contentWindow,
          data: { type: "tock:pkg:ready", nonce: nonce2, packageId: entry.packageId },
        }),
      )
    })
    expect(postSpy2).toHaveBeenCalledWith(
      expect.objectContaining({ type: "tock:pkg:loadBundle", code: bundle, nonce: nonce2, packageId: entry.packageId }),
      "*",
    )
  })

  it("evicts rejected and non-ok slot bundle fetches so a remount retries", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response("missing", { status: 404 }))
      .mockResolvedValueOnce(new Response("export default 1", { status: 200 }))
    const entry = makeEntry({
      packageId: "@community/retry-widget",
      slot: "rightPanel.tab",
      uiAssetUrl: "/api/packages/pkg/%40community%2Fretry-widget/1.0.0/dist/widget.js",
    })

    const remount = async () => {
      await act(async () => root?.unmount())
      root = undefined
      document.body.innerHTML = ""
      await renderNode(createElement(SandboxedSlotFrame, { entry }))
      await flushAsync()
    }

    await renderNode(createElement(SandboxedSlotFrame, { entry }))
    await flushAsync()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await remount()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await remount()
    expect(fetchMock).toHaveBeenCalledTimes(3)

    await remount()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("bounds the module-level slot bundle cache at 32 entries", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("export default 1", { status: 200 }))
    const entryFor = (index: number) =>
      makeEntry({
        packageId: "@community/bounded-widget",
        slot: "rightPanel.tab",
        uiAssetUrl: `/api/packages/pkg/%40community%2Fbounded-widget/1.0.0/dist/widget-${index}.js`,
      })

    for (let index = 0; index < 33; index += 1) {
      await renderNode(createElement(SandboxedSlotFrame, { entry: entryFor(index) }))
      await flushAsync()
    }
    expect(fetchMock).toHaveBeenCalledTimes(33)

    await renderNode(createElement(SandboxedSlotFrame, { entry: entryFor(0) }))
    await flushAsync()
    expect(fetchMock).toHaveBeenCalledTimes(34)

    await renderNode(createElement(SandboxedSlotFrame, { entry: entryFor(32) }))
    await flushAsync()
    expect(fetchMock).toHaveBeenCalledTimes(34)
  })

  it("wires installSandboxedSlotRenderer into SlotOutlet for sandboxed additive entries", async () => {
    installSandboxedSlotRenderer()
    setPackageSlots({
      exclusive: new Map(),
      additive: new Map([
        [
          "rightPanel.tab",
          [
            makeEntry({
              packageId: "@community/live-notes",
              slot: "rightPanel.tab",
              trust: "sandboxed",
              title: "Live Notes",
            }),
          ],
        ],
      ]),
    })

    const host = await renderNode(createElement(AdditiveSlot, { name: "rightPanel.tab" }))
    const iframe = host.querySelector("iframe") as HTMLIFrameElement | null
    expect(iframe).not.toBeNull()
    expect(iframe!.getAttribute("sandbox")).toBe("allow-scripts")
    expect(iframe!.getAttribute("title")).toBe("Live Notes")
  })
})

describe("PackagePage (/p/$packageId)", () => {
  it("renders an active native package page via URL-encoded scoped packageId and pauses cleanly in Safe Mode", async () => {
    setPackageSlots({
      exclusive: new Map(),
      additive: new Map(),
      pages: new Map([
        [
          "@alex/tock-anime",
          makeEntry({
            packageId: "@alex/tock-anime",
            slot: "sidebar.nav",
            trust: "native",
            title: "Anime Watchlist",
            component: () => createElement("section", { "data-testid": "anime-page" }, "Anime Watchlist Ready"),
          }),
        ],
      ]),
    })

    const host = await renderNode(createElement(PackagePage, { packageId: "%40alex%2Ftock-anime" }))
    expect(host.querySelector('[data-testid="anime-page"]')?.textContent).toBe("Anime Watchlist Ready")

    await act(async () => {
      setPackageBootState("safe_mode", true)
    })
    expect(host.querySelector('[data-testid="anime-page"]')).toBeNull()
    expect(host.textContent).toContain("Safe Mode is active. External package pages are paused.")
  })

  it("renders an active sandboxed package page full-height with strict sandbox attribute", async () => {
    setPackageSlots({
      exclusive: new Map(),
      additive: new Map(),
      pages: new Map([
        [
          "@community/crm",
          makeEntry({
            packageId: "@community/crm",
            slot: "sidebar.nav",
            trust: "sandboxed",
            title: "Mini CRM",
          }),
        ],
      ]),
    })

    const host = await renderNode(createElement(PackagePage, { packageId: "%40community%2Fcrm" }))
    const iframe = host.querySelector("iframe") as HTMLIFrameElement | null
    expect(iframe).not.toBeNull()
    expect(iframe!.getAttribute("sandbox")).toBe("allow-scripts")
    expect(iframe!.getAttribute("sandbox")).not.toContain("allow-same-origin")
    expect(iframe!.style.height).toBe("100%")
  })

  it("shows a minimal not-found state for unregistered packages", async () => {
    const host = await renderNode(createElement(PackagePage, { packageId: "@missing/pkg" }))
    expect(host.textContent).toContain("Package page not found.")
  })

  it("isolates a throwing native package page inside PackageErrorBoundary", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    setPackageSlots({
      exclusive: new Map(),
      additive: new Map(),
      pages: new Map([
        [
          "@broken/page",
          makeEntry({
            packageId: "@broken/page",
            slot: "sidebar.nav",
            trust: "native",
            component: () => {
              throw new Error("page_boom")
            },
          }),
        ],
      ]),
    })

    const host = await renderNode(createElement(PackagePage, { packageId: "@broken/page" }))
    expect(host.textContent).not.toBe("")
  })
})
