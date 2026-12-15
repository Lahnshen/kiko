// @vitest-environment happy-dom
import type { AdditiveSlotName, ExclusiveSlotName } from "@kiko/protocol/packages"
import type { TockClientSdk, TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { act, createElement, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import {
  clearPackageCrash,
  getPackageSlotSnapshot,
  resetPackageSlots,
  setPackageBootState,
  setPackageSlots,
} from "./slot-store"
import { AdditiveSlot, ExclusiveSlot, registerSandboxedSlotRenderer } from "./SlotOutlet"

function makeDummySdk(packageId: string): TockClientSdk {
  return {
    packageId,
    version: "1.0.0",
    useActiveThread: () => null,
    useMessages: () => [],
    useStreamingState: () => ({ busy: false, streamingText: "" }),
    sendMessage: async () => {},
    navigate: () => {},
    toast: () => {},
    usePackageState: <T,>() => ({ value: null as T, version: 0, loading: false, patch: async () => {} }),
    usePackageSettings: () => ({}) as never,
    callServer: async () => undefined as never,
    onServerEvent: () => () => {},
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
    trust: "native",
    exportName: "default",
    order: 0,
    scope: "global",
    config: {},
    connectAllowlist: [],
    sdk: makeDummySdk(overrides.packageId),
    ...overrides,
  }
}

let root: Root | undefined
const getHost = () => {
  let el = document.body.querySelector("#slot-root") as HTMLDivElement | null
  if (!el) {
    el = document.createElement("div")
    el.id = "slot-root"
    document.body.appendChild(el)
  }
  return el
}

const renderNode = async (element: ReturnType<typeof createElement>) => {
  root ??= createRoot(getHost())
  await act(async () => root!.render(element))
  return getHost()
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
  vi.restoreAllMocks()
})

describe("Package SlotOutlet & slot-store", () => {
  it("renders default children directly with zero wrapper DOM nodes when no external slot is registered", async () => {
    const host = await renderNode(
      createElement(
        ExclusiveSlot,
        { name: "chat.message", props: { text: "hello" } },
        createElement("p", { "data-testid": "default-msg" }, "Default Bubble"),
      ),
    )
    expect(host.firstElementChild?.tagName).toBe("P")
    expect(host.querySelector('[data-testid="default-msg"]')?.textContent).toBe("Default Bubble")
  })

  it("renders nothing for AdditiveSlot when no external packages target the slot", async () => {
    const host = await renderNode(createElement(AdditiveSlot, { name: "chrome.overlay" }))
    expect(host.innerHTML).toBe("")
  })

  it("swaps ExclusiveSlot live and restores default immediately in Safe Mode", async () => {
    setPackageSlots({
      exclusive: new Map([
        [
          "chat.message",
          makeEntry({
            packageId: "@alex/streamed-prose",
            slot: "chat.message",
            component: ({ props }) =>
              createElement("article", { "data-testid": "custom-prose" }, String(props.text ?? "")),
          }),
        ],
      ]),
      additive: new Map(),
    })

    const element = createElement(
      ExclusiveSlot,
      { name: "chat.message", props: { text: "Streamed!" } },
      createElement("p", { "data-testid": "default-msg" }, "Default Bubble"),
    )
    const host = await renderNode(element)
    expect(host.querySelector('[data-testid="custom-prose"]')?.textContent).toBe("Streamed!")
    expect(host.querySelector('[data-testid="default-msg"]')).toBeNull()

    await act(async () => {
      setPackageBootState("safe_mode", true)
    })
    expect(host.querySelector('[data-testid="default-msg"]')?.textContent).toBe("Default Bubble")
    expect(host.querySelector('[data-testid="custom-prose"]')).toBeNull()
  })

  it("catches crashes inside a native slot and falls back to Tock's built-in default", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    setPackageSlots({
      exclusive: new Map([
        [
          "chat.message",
          makeEntry({
            packageId: "@broken/ui",
            slot: "chat.message",
            component: () => {
              throw new Error("boom_in_slot")
            },
          }),
        ],
      ]),
      additive: new Map(),
    })

    const host = await renderNode(
      createElement(
        ExclusiveSlot,
        { name: "chat.message" },
        createElement("p", { "data-testid": "default-msg" }, "Built-in fallback"),
      ),
    )
    expect(host.querySelector('[data-testid="default-msg"]')?.textContent).toBe("Built-in fallback")
    expect(getPackageSlotSnapshot().crashed.get("@broken/ui")).toBe("boom_in_slot")
    clearPackageCrash("@broken/ui")
    expect(getPackageSlotSnapshot().crashed.has("@broken/ui")).toBe(false)
  })

  it("mounts multiple additive widgets and delegates sandboxed slots to the registered iframe renderer", async () => {
    registerSandboxedSlotRenderer(({ entry }) =>
      createElement("div", { "data-testid": `sandbox:${entry.packageId}` }, `Sandboxed ${entry.title ?? entry.packageId}`),
    )
    setPackageSlots({
      exclusive: new Map(),
      additive: new Map([
        [
          "chrome.overlay",
          [
            makeEntry({
              packageId: "@alex/tock-pomodoro",
              slot: "chrome.overlay",
              order: 1,
              component: () => createElement("div", { "data-testid": "pomo" }, "25:00"),
            }),
            makeEntry({
              packageId: "@community/weather-pill",
              slot: "chrome.overlay",
              trust: "sandboxed",
              title: "Weather",
              order: 2,
            }),
          ],
        ],
      ]),
    })

    const host = await renderNode(createElement(AdditiveSlot, { name: "chrome.overlay" }))
    expect(host.querySelector('[data-testid="pomo"]')?.textContent).toBe("25:00")
    expect(host.querySelector('[data-testid="sandbox:@community/weather-pill"]')?.textContent).toBe(
      "Sandboxed Weather",
    )
  })

  it("swaps native ExclusiveSlot components with different hook counts cleanly and clears crashes on version upgrade", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const OneHookPkg = () => {
      const [label] = useState("one-hook")
      return createElement("div", { "data-testid": "hook-slot" }, label)
    }
    const ThreeHookPkg = () => {
      const [a] = useState("a")
      const [b] = useState("b")
      const [c] = useState("c")
      return createElement("div", { "data-testid": "hook-slot" }, `${a}-${b}-${c}`)
    }

    setPackageSlots({
      exclusive: new Map([
        ["chat.message", makeEntry({ packageId: "@alex/pkg-a", version: "1.0.0", slot: "chat.message", component: OneHookPkg })],
      ]),
      additive: new Map(),
    })

    const element = createElement(
      ExclusiveSlot,
      { name: "chat.message" },
      createElement("p", { "data-testid": "default-msg" }, "Default"),
    )
    const host = await renderNode(element)
    expect(host.querySelector('[data-testid="hook-slot"]')?.textContent).toBe("one-hook")

    await act(async () => {
      setPackageSlots({
        exclusive: new Map([
          ["chat.message", makeEntry({ packageId: "@alex/pkg-b", version: "1.0.0", slot: "chat.message", component: ThreeHookPkg })],
        ]),
        additive: new Map(),
      })
    })
    expect(host.querySelector('[data-testid="hook-slot"]')?.textContent).toBe("a-b-c")

    // Crash v1.0.0, verify blacklisted, then upgrade to v1.0.1 and verify automatic recovery.
    await act(async () => {
      setPackageSlots({
        exclusive: new Map([
          [
            "chat.message",
            makeEntry({
              packageId: "@alex/flaky",
              version: "1.0.0",
              slot: "chat.message",
              component: () => {
                throw new Error("v1_crash")
              },
            }),
          ],
        ]),
        additive: new Map(),
      })
    })
    expect(getPackageSlotSnapshot().crashed.get("@alex/flaky")).toBe("v1_crash")
    expect(host.querySelector('[data-testid="default-msg"]')?.textContent).toBe("Default")

    await act(async () => {
      setPackageSlots({
        exclusive: new Map([
          [
            "chat.message",
            makeEntry({
              packageId: "@alex/flaky",
              version: "1.0.1",
              slot: "chat.message",
              component: () => createElement("div", { "data-testid": "hook-slot" }, "fixed-v1.0.1"),
            }),
          ],
        ]),
        additive: new Map(),
      })
    })
    expect(getPackageSlotSnapshot().crashed.has("@alex/flaky")).toBe(false)
    expect(host.querySelector('[data-testid="hook-slot"]')?.textContent).toBe("fixed-v1.0.1")
  })
})
