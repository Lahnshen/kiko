// @vitest-environment happy-dom
import type { AdditiveSlotName, ExclusiveSlotName } from "@kiko/protocol/packages"
import type { TockClientSdk, TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { act, createElement, useSyncExternalStore } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) =>
    select({ location: { pathname: "/" } }),
}))

vi.mock("~/state/queries", () => ({
  queryKeys: { workspaceFiles: ["workspace", "list"] },
  useRoutinesQuery: () => ({ data: [] }),
}))

vi.mock("~/lib/route-chunks", () => ({
  loadCommandPalette: () => Promise.resolve({ CommandPalette: () => null }),
  loadSettings: () => Promise.resolve({ SettingsDialog: () => null }),
  loadChatRightPanel: () => Promise.resolve({ ChatRightPanel: () => null }),
  loadFilePreviewPanel: () => Promise.resolve({ FilePreviewPanel: () => null }),
  loadExplore: () => Promise.resolve({}),
  loadRoutines: () => Promise.resolve({}),
  prefetchWhenIdle: () => {},
}))

vi.mock("~/components/files/FilePreviewPanel", () => ({
  FilePreviewPanel: () => createElement("div", { "data-testid": "builtin-file-preview" }, "Files"),
}))

import { ChatRightPanel } from "~/components/right-panel/ChatRightPanel"
import { AppShell, type AppShellProps } from "~/shell/AppShell"
import { LeftSidebar } from "~/shell/LeftSidebar"
import { useWorkspaceStore } from "~/state/workspace-store"
import {
  getPackageSlotSnapshot,
  resetPackageSlots,
  setPackageBootState,
  setPackageSlots,
} from "./slot-store"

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
    sendMessage: async () => {},
    navigate: () => {},
    toast: () => {},
    usePackageState: <T,>() => ({
      value: null as T,
      version: 0,
      loading: false,
      patch: async () => {},
    }),
    usePackageSettings: () => ({}) as never,
    callServer: async () => undefined as never,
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
    trust: "native",
    exportName: "default",
    order: 0,
    scope: "global",
    config: {},
    connectAllowlist: [],
    sdk: makeSdk(overrides.packageId),
    ...overrides,
  }
}

interface PomodoroState {
  readonly running: boolean
  readonly remainingMinutes: number
  readonly label: string
}

function createReactiveState<T>(initial: T) {
  let value = initial
  let version = 0
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of listeners) listener()
  }
  return {
    get: () => value,
    getVersion: () => version,
    set: (next: T) => {
      value = next
      version += 1
      emit()
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

let root: Root | undefined

const getHost = (): HTMLDivElement => {
  let el = document.body.querySelector<HTMLDivElement>("#chrome-slot-root")
  if (!el) {
    el = document.createElement("div")
    el.id = "chrome-slot-root"
    document.body.appendChild(el)
  }
  return el
}

const renderNode = async (element: ReturnType<typeof createElement>): Promise<HTMLDivElement> => {
  root ??= createRoot(getHost())
  await act(async () => {
    root?.render(element)
  })
  return getHost()
}

const makeAppShellElement = (onNavigateThread: (id: string) => void) => {
  const props: AppShellProps = {
    onNavigateThread,
    children: createElement("div", { "data-testid": "chat-body" }, "Workspace"),
  }
  return createElement(AppShell, props)
}

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(() => false),
      }) as MediaQueryList,
  )
  useWorkspaceStore.setState({
    sidebarOpen: true,
    rightSidebarOpen: false,
    rightSidebarExpanded: false,
    rightTabs: [],
    activeRightTabId: null,
    paletteOpen: false,
    shortcutsOpen: false,
    settingsOpen: false,
    quickPeek: null,
  })
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = undefined
  document.body.innerHTML = ""
  resetPackageSlots()
  vi.restoreAllMocks()
})

describe("Chrome slot anchors (AppShell, LeftSidebar, ChatRightPanel)", () => {
  it("mounts a clickable floating Pomodoro timer in chrome.overlay, calls sdk.callServer, updates live, and vanishes in Safe Mode", async () => {
    const pomodoroStore = createReactiveState<PomodoroState>({
      running: false,
      remainingMinutes: 0,
      label: "",
    })

    const callServer = vi.fn(
      async (action: string, args?: Readonly<Record<string, unknown>>): Promise<unknown> => {
        if (action === "start") {
          const minutes = typeof args?.minutes === "number" ? args.minutes : 25
          pomodoroStore.set({ running: true, remainingMinutes: minutes, label: "Deep work" })
          return { ok: true }
        }
        return { ok: false }
      },
    )

    const pomodoroSdk = makeSdk("@alex/tock-pomodoro", {
      callServer: callServer as TockClientSdk["callServer"],
      usePackageState: (<T,>() => {
        const snapshot = useSyncExternalStore(
          pomodoroStore.subscribe,
          pomodoroStore.get,
          pomodoroStore.get,
        )
        return {
          value: snapshot as T,
          version: pomodoroStore.getVersion(),
          loading: false,
          patch: async (next: T | ((prev: T) => T)) => {
            const resolved =
              typeof next === "function"
                ? (next as (prev: T) => T)(pomodoroStore.get() as T)
                : next
            pomodoroStore.set(resolved as PomodoroState)
          },
        }
      }) as TockClientSdk["usePackageState"],
    })

    const host = await renderNode(makeAppShellElement(vi.fn()))

    expect(host.querySelector('[data-testid="pomodoro-overlay"]')).toBeNull()
    const defaultSidebar = host.querySelector("[data-app-sidebar]")
    expect(defaultSidebar).not.toBeNull()
    expect(defaultSidebar?.parentElement).toBe(host.firstElementChild)

    await act(async () => {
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
                sdk: pomodoroSdk,
                component: ({ sdk }) => {
                  const state = sdk.usePackageState<PomodoroState>()
                  return createElement(
                    "div",
                    { "data-testid": "pomodoro-overlay" },
                    createElement(
                      "span",
                      { "data-testid": "pomodoro-status" },
                      state.value.running
                        ? `${state.value.remainingMinutes}m · ${state.value.label}`
                        : "Idle",
                    ),
                    createElement(
                      "button",
                      {
                        type: "button",
                        "data-testid": "pomodoro-start",
                        onClick: () => {
                          void sdk.callServer("start", { minutes: 25 })
                        },
                      },
                      "Start 25m",
                    ),
                  )
                },
              }),
            ],
          ],
        ]),
      })
    })

    expect(host.querySelector('[data-testid="pomodoro-status"]')?.textContent).toBe("Idle")

    const startBtn = host.querySelector<HTMLButtonElement>('[data-testid="pomodoro-start"]')
    expect(startBtn).not.toBeNull()
    await act(async () => {
      startBtn?.click()
    })

    expect(callServer).toHaveBeenCalledWith("start", { minutes: 25 })
    expect(host.querySelector('[data-testid="pomodoro-status"]')?.textContent).toBe(
      "25m · Deep work",
    )

    await act(async () => {
      pomodoroStore.set({ running: true, remainingMinutes: 35, label: "Deep work" })
    })
    expect(host.querySelector('[data-testid="pomodoro-status"]')?.textContent).toBe(
      "35m · Deep work",
    )

    await act(async () => {
      setPackageBootState("safe_mode", true)
    })
    expect(host.querySelector('[data-testid="pomodoro-overlay"]')).toBeNull()
  })

  it("replaces chrome.sidebar in AppShell and falls back immediately to the built-in LeftSidebar on Safe Mode or crash", async () => {
    const onNavigateThread = vi.fn()
    const host = await renderNode(makeAppShellElement(onNavigateThread))

    expect(host.querySelector("[data-app-sidebar]")).not.toBeNull()
    expect(host.querySelector('[data-testid="custom-sidebar"]')).toBeNull()

    await act(async () => {
      setPackageSlots({
        exclusive: new Map([
          [
            "chrome.sidebar",
            makeEntry({
              packageId: "@alex/minimal-rail",
              slot: "chrome.sidebar",
              component: ({ props }) =>
                createElement(
                  "aside",
                  { "data-testid": "custom-sidebar" },
                  `Rail open=${String(props.sidebarOpen)}`,
                ),
            }),
          ],
        ]),
        additive: new Map(),
      })
    })

    expect(host.querySelector('[data-testid="custom-sidebar"]')?.textContent).toBe("Rail open=true")
    expect(host.querySelector("[data-app-sidebar]")).toBeNull()

    await act(async () => {
      setPackageBootState("safe_mode", true)
    })
    expect(host.querySelector('[data-testid="custom-sidebar"]')).toBeNull()
    expect(host.querySelector("[data-app-sidebar]")).not.toBeNull()

    vi.spyOn(console, "error").mockImplementation(() => {})
    await act(async () => {
      setPackageSlots({
        safeMode: false,
        bootState: "ready",
        exclusive: new Map([
          [
            "chrome.sidebar",
            makeEntry({
              packageId: "@broken/sidebar",
              slot: "chrome.sidebar",
              component: () => {
                throw new Error("sidebar_crash")
              },
            }),
          ],
        ]),
        additive: new Map(),
      })
    })

    expect(host.querySelector("[data-app-sidebar]")).not.toBeNull()
    expect(getPackageSlotSnapshot().crashed.get("@broken/sidebar")).toBe("sidebar_crash")
  })

  it("renders nothing in sidebar.nav by default and mounts multiple nav items in priority order", async () => {
    const onNavigateThread = vi.fn()
    const host = await renderNode(createElement(LeftSidebar, { onNavigateThread }))

    const primaryNav = host.querySelector("[data-roster] > div")
    expect(primaryNav).not.toBeNull()
    expect(primaryNav?.children.length).toBe(3)
    expect(host.querySelector('[data-slot-nav="true"]')).toBeNull()

    const entries = [
      makeEntry({
        packageId: "@alex/crm",
        slot: "sidebar.nav",
        order: 20,
        component: () =>
          createElement(
            "a",
            { href: "/p/@alex/crm", "data-slot-nav": "true", "data-pkg": "@alex/crm" },
            "CRM",
          ),
      }),
      makeEntry({
        packageId: "@alex/anime-watchlist",
        slot: "sidebar.nav",
        order: 5,
        component: () =>
          createElement(
            "a",
            {
              href: "/p/@alex/anime-watchlist",
              "data-slot-nav": "true",
              "data-pkg": "@alex/anime-watchlist",
            },
            "Anime Watchlist",
          ),
      }),
    ].sort((a, b) => a.order - b.order)

    await act(async () => {
      setPackageSlots({
        exclusive: new Map(),
        additive: new Map([["sidebar.nav", entries]]),
      })
    })

    const navItems = [...host.querySelectorAll<HTMLAnchorElement>('[data-slot-nav="true"]')]
    expect(navItems.map((el) => el.dataset.pkg)).toEqual(["@alex/anime-watchlist", "@alex/crm"])
    expect(navItems.map((el) => el.getAttribute("href"))).toEqual([
      "/p/@alex/anime-watchlist",
      "/p/@alex/crm",
    ])

    await act(async () => {
      setPackageBootState("safe_mode", true)
    })
    expect(host.querySelector('[data-slot-nav="true"]')).toBeNull()
    expect(primaryNav?.children.length).toBe(3)
  })

  it("renders nothing in rightPanel.tab by default and mounts multiple right-panel packages in priority order", async () => {
    useWorkspaceStore.getState().toggleRightSidebar(true)

    const host = await renderNode(
      createElement(ChatRightPanel, { currentChannelId: "ch-42" }),
    )

    const surface = host.querySelector("[data-right-panel-surface-content]")
    expect(surface).not.toBeNull()
    expect(host.querySelector('[data-slot-right-tab="true"]')).toBeNull()

    const entries = [
      makeEntry({
        packageId: "@alex/sqlite-inspector",
        slot: "rightPanel.tab",
        order: 20,
        component: ({ props }) =>
          createElement(
            "section",
            { "data-slot-right-tab": "true", "data-pkg": "@alex/sqlite-inspector" },
            `SQLite (${String(props.channelId)})`,
          ),
      }),
      makeEntry({
        packageId: "@alex/live-browser",
        slot: "rightPanel.tab",
        order: 10,
        component: ({ props }) =>
          createElement(
            "section",
            { "data-slot-right-tab": "true", "data-pkg": "@alex/live-browser" },
            `Live Browser (${String(props.channelId)})`,
          ),
      }),
    ].sort((a, b) => a.order - b.order)

    await act(async () => {
      setPackageSlots({
        exclusive: new Map(),
        additive: new Map([["rightPanel.tab", entries]]),
      })
    })

    const panelItems = [...host.querySelectorAll<HTMLElement>('[data-slot-right-tab="true"]')]
    expect(panelItems.map((el) => el.dataset.pkg)).toEqual([
      "@alex/live-browser",
      "@alex/sqlite-inspector",
    ])
    expect(panelItems.map((el) => el.textContent)).toEqual([
      "Live Browser (ch-42)",
      "SQLite (ch-42)",
    ])

    await act(async () => {
      setPackageBootState("safe_mode", true)
    })
    expect(host.querySelector('[data-slot-right-tab="true"]')).toBeNull()
  })
})
