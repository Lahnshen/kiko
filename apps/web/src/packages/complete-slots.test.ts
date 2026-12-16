// @vitest-environment happy-dom
import { Search01Icon } from "@hugeicons/core-free-icons"
import type { AdditiveSlotName, ExclusiveSlotName } from "@kiko/protocol/packages"
import type { TockClientSdk, TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
  useRouterState: ({ select }: { select: (s: { location: { pathname: string } }) => unknown }) =>
    select({ location: { pathname: "/" } }),
}))

vi.mock("~/state/queries", () => {
  const m = () => ({ isPending: false, mutate: vi.fn(), mutateAsync: vi.fn(async () => ({})) })
  return {
    useRoutinesQuery: () => ({ data: [] }),
    useModelsQuery: () => ({ data: [] }),
    useSettingsQuery: () => ({ data: { model: "claude-sonnet" }, isLoading: false, isError: false, refetch: vi.fn() }),
    useSettingsUpdateMutation: m,
    useSessionConfigureMutation: m,
    useStoredFilesQuery: () => ({ data: [] }),
    useWorkspaceTreeDataQuery: () => ({ data: { files: [], folders: [] } }),
    useSkillsQuery: () => ({ data: [] }),
    usePluginsQuery: () => ({ data: [] }),
    useSessionSearchQuery: () => ({ data: [], isFetching: false, isError: false, isPlaceholderData: false, refetch: vi.fn() }),
    useProvidersQuery: () => ({ data: [] }),
    useProviderSetApiKeyMutation: m,
    useProviderOAuthStartMutation: m,
    useProviderOAuthSubmitMutation: m,
    useProviderOAuthStatusMutation: m,
    useProviderDisconnectMutation: m,
  }
})

vi.mock("~/components/files/workspaceRpc", () => ({
  useWorkspaceFileReadQuery: (path: string | null) =>
    path
      ? { data: { content: "a,b\n1,2", size: 7 }, isPending: false, error: null, refetch: vi.fn() }
      : { data: undefined, isPending: false, error: null, refetch: vi.fn() },
  useWorkspaceTreeDataQuery: () => ({ data: { files: [], folders: [] }, refetch: vi.fn() }),
  useWorkspaceWriteMutation: () => ({ isPending: false, mutate: vi.fn(), mutateAsync: vi.fn(async () => ({})) }),
}))

vi.mock("~/components/files/AttachmentFilePreview", () => ({
  FILE_SURFACE_SUBHEADER_CLASS: "file-subheader",
  FileSurfaceAction: ({ children }: { children?: unknown }) => createElement("span", null, children as never),
  AttachmentFilePreview: ({ name }: { readonly name: string }) =>
    createElement("div", { "data-testid": "builtin-file-viewer" }, `Built-in viewer: ${name}`),
}))

vi.mock("~/components/files/FileBrowserPanel", () => ({
  FileBrowserPanel: () => createElement("div", { "data-testid": "builtin-file-browser" }, "Browser"),
}))

vi.mock("~/components/files/FileExplorerPane", () => ({
  FileExplorerPane: ({ children }: { children?: unknown }) =>
    createElement("div", { "data-testid": "explorer-pane" }, children as never),
}))

vi.mock("~/components/chat/ComposerModelPicker", () => ({
  ComposerModelPicker: () => createElement("button", { type: "button", "data-testid": "model-picker" }, "Model"),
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

import { Composer } from "~/chat/composer/Composer"
import { LeadOnly, viewOf } from "~/chat/composer/mention"
import type { SuggestEditor, SuggestEditorChange } from "~/chat/composer/mention-input"
import { ChatHeader } from "~/chat/transcript/ChatHeader"
import { MessageBubble } from "~/chat/transcript/MessageBubble"
import { ComposerCommandMenu, type ComposerMenuController } from "~/components/chat/ComposerCommandMenu"
import { WorkLogRow } from "~/components/chat/TimelineWorkLog"
import { YukiIdle } from "~/components/chat/YukiIdle"
import { FilePreviewPanel } from "~/components/files/FilePreviewPanel"
import { ChatRightPanel } from "~/components/right-panel/ChatRightPanel"
import { AppIcon } from "~/components/ui/huge-icon"
import { CommandPalette } from "~/shell/CommandPalette"
import { LeftSidebar } from "~/shell/LeftSidebar"
import { SettingsDialog } from "~/shell/SettingsDialog"
import { useWorkspaceStore } from "~/state/workspace-store"
import { clearRegisteredIconOverrides } from "./icon-registry"
import { clearSdkRegistry, createPackageSdk } from "./runtime/sdk-host"
import { ExclusiveSlot } from "./SlotOutlet"
import { getPackageSlotSnapshot, resetPackageSlots, setPackageBootState, setPackageSlots } from "./slot-store"

const makeSdk = (packageId: string): TockClientSdk => ({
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
})

const makeEntry = (
  overrides: Partial<TockSlotEntryDescriptor> & {
    readonly packageId: string
    readonly slot: ExclusiveSlotName | AdditiveSlotName
  },
): TockSlotEntryDescriptor => ({
  version: "1.0.0",
  trust: "native",
  exportName: "default",
  order: 0,
  scope: "global",
  config: {},
  connectAllowlist: [],
  sdk: makeSdk(overrides.packageId),
  ...overrides,
})

const setAdditive = async (
  slot: AdditiveSlotName,
  entries: readonly TockSlotEntryDescriptor[],
  disabledIds?: ReadonlySet<string>,
) =>
  act(async () => {
    setPackageSlots({ exclusive: new Map(), additive: new Map([[slot, entries]]), ...(disabledIds ? { disabledIds } : {}) })
  })

const setExclusive = async (slot: ExclusiveSlotName, entry: TockSlotEntryDescriptor) =>
  act(async () => {
    setPackageSlots({ exclusive: new Map([[slot, entry]]), additive: new Map() })
  })

const enterSafeMode = async () =>
  act(async () => {
    setPackageBootState("safe_mode", true)
  })

let root: Root | undefined

const getHost = (): HTMLDivElement => {
  let el = document.body.querySelector<HTMLDivElement>("#complete-slots-root")
  if (!el) {
    el = document.body.appendChild(document.createElement("div"))
    el.id = "complete-slots-root"
  }
  return el
}

const renderNode = async (element: ReturnType<typeof createElement>): Promise<HTMLDivElement> => {
  root ??= createRoot(getHost())
  await act(async () => void root?.render(element))
  return getHost()
}

function createFakeSuggestEditor(initialText: string) {
  let text = initialText
  let cursor = initialText.length
  const listeners = new Set<(change: SuggestEditorChange) => void>()
  const element = document.body.appendChild(document.createElement("div"))
  const replaced: Array<{ range: { start: number; end: number }; text: string }> = []
  const editor: SuggestEditor = {
    element,
    textBefore: (len) => {
      const start = Math.max(0, cursor - len)
      return { text: text.slice(start, cursor), offset: start }
    },
    selection: () => ({ start: cursor, end: cursor }),
    rectAt: () => ({ x: 40, y: 300, width: 10, height: 16 }),
    replace: (range, replacement) => {
      const value = typeof replacement === "string" ? replacement : replacement.label
      replaced.push({ range, text: value })
      text = text.slice(0, range.start) + value + text.slice(range.end)
      cursor = range.start + value.length
    },
    subscribe: (l) => (listeners.add(l), () => void listeners.delete(l)),
    composing: () => false,
  }
  return {
    editor,
    replaced,
    triggerInput: (nextText: string) => {
      text = nextText
      cursor = nextText.length
      for (const l of listeners) l({ type: "input", inserted: nextText, range: { start: 0, end: cursor }, user: true })
    },
  }
}

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  vi.spyOn(window, "matchMedia").mockImplementation(
    (media: string) =>
      ({
        matches: false,
        media,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(() => false),
      }) as MediaQueryList,
  )
  useWorkspaceStore.setState({
    sidebarOpen: true, rightSidebarOpen: false, rightSidebarExpanded: false,
    rightTabs: [], activeRightTabId: null, paletteOpen: false, shortcutsOpen: false,
    settingsOpen: false, settingsSection: "general", quickPeek: null,
  })
})

afterEach(async () => {
  await act(async () => void root?.unmount())
  root = undefined
  document.body.innerHTML = ""
  clearSdkRegistry()
  clearRegisteredIconOverrides()
  resetPackageSlots()
  vi.restoreAllMocks()
})

describe("Complete UI Slot Anchors", () => {
  it("mounts chat.header (exclusive) and header.action (additive) with zero extra DOM by default", async () => {
    const host = await renderNode(createElement(ChatHeader, { sessionId: "main" }))
    expect(host.children).toHaveLength(1)
    expect(host.firstElementChild?.tagName).toBe("HEADER")
    expect(host.querySelector('[data-testid="hdr-action"]')).toBeNull()

    await setAdditive("header.action", [
      makeEntry({
        packageId: "@alex/header-btn",
        slot: "header.action",
        component: ({ props }) =>
          createElement("button", { type: "button", "data-testid": "hdr-action" }, `Pin ${String(props.sessionId)}`),
      }),
    ])
    expect(host.querySelector('[data-testid="hdr-action"]')?.textContent).toBe("Pin main")

    await setExclusive(
      "chat.header",
      makeEntry({
        packageId: "@alex/custom-header",
        slot: "chat.header",
        component: ({ props }) =>
          createElement("div", { "data-testid": "custom-header" }, `Custom ${String(props.sessionId)}`),
      }),
    )
    expect(host.querySelector('[data-testid="custom-header"]')?.textContent).toBe("Custom main")
    expect(host.querySelector("header")).toBeNull()

    await enterSafeMode()
    expect(host.querySelector('[data-testid="custom-header"]')).toBeNull()
    expect(host.firstElementChild?.tagName).toBe("HEADER")
  })

  it("mounts chat.emptyState (exclusive) in YukiIdle with zero extra wrapper by default", async () => {
    const host = await renderNode(createElement(YukiIdle, { size: 96 }))
    expect(host.children).toHaveLength(1)
    expect(host.firstElementChild?.classList.contains("yk-idle")).toBe(true)

    await setExclusive(
      "chat.emptyState",
      makeEntry({
        packageId: "@alex/zen-empty",
        slot: "chat.emptyState",
        component: ({ props }) => createElement("div", { "data-testid": "zen-empty" }, `Zen ${String(props.size)}`),
      }),
    )
    expect(host.querySelector('[data-testid="zen-empty"]')?.textContent).toBe("Zen 96")
    expect(host.querySelector(".yk-idle")).toBeNull()

    await enterSafeMode()
    expect(host.querySelector('[data-testid="zen-empty"]')).toBeNull()
    expect(host.firstElementChild?.classList.contains("yk-idle")).toBe(true)
  })

  it("mounts composer.action in Composer action bar with zero extra DOM when empty", async () => {
    const host = await renderNode(createElement(Composer, { sessionId: "main" }))
    const actionBar = host.querySelector("[data-composer-plus]")?.parentElement
    expect(actionBar).not.toBeNull()
    const defaultCount = actionBar!.children.length
    expect(host.querySelector('[data-testid="composer-pkg-btn"]')).toBeNull()

    await setAdditive("composer.action", [
      makeEntry({
        packageId: "@alex/voice-btn",
        slot: "composer.action",
        component: ({ props }) =>
          createElement("button", { type: "button", "data-testid": "composer-pkg-btn" }, `Voice:${String(props.sessionId)}`),
      }),
    ])
    expect(host.querySelector('[data-testid="composer-pkg-btn"]')?.textContent).toBe("Voice:main")
    expect(actionBar!.children.length).toBe(defaultCount + 1)

    await enterSafeMode()
    expect(host.querySelector('[data-testid="composer-pkg-btn"]')).toBeNull()
    expect(actionBar!.children.length).toBe(defaultCount)
  })

  it("mounts composer.command in ComposerCommandMenu and composer.mention in LeadOnly", async () => {
    const fake = createFakeSuggestEditor("")
    const controllerRef: { current: ComposerMenuController } = {
      current: { isOpen: () => false, close: () => {}, getMatch: () => null },
    }
    await renderNode(
      createElement(ComposerCommandMenu, {
        editor: fake.editor,
        items: [],
        label: "Commands",
        controllerRef,
        onMatchChange: () => {},
      }),
    )

    await act(async () => void fake.triggerInput("/dep"))
    expect(document.body.textContent).toContain("No matching skills")

    await setAdditive("composer.command", [
      makeEntry({
        packageId: "@alex/deploy-cmd",
        slot: "composer.command",
        config: { command: "deploy", description: "Deploy to prod" },
        component: ({ props }) =>
          createElement(
            "button",
            { type: "button", "data-testid": "pkg-slash-cmd", onClick: () => (props.insert as (t: string) => void)("/deploy ") },
            `/deploy (${String(props.query)})`,
          ),
      }),
    ])
    const cmdBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="pkg-slash-cmd"]')
    expect(cmdBtn?.textContent).toBe("/deploy (dep)")
    await act(async () => void cmdBtn?.click())
    expect(fake.replaced.at(-1)?.text).toBe("/deploy ")

    const host = await renderNode(createElement(LeadOnly, { view: viewOf("app", "github") }))
    expect(host.querySelector('[data-testid="pkg-mention-lead"]')).toBeNull()
    expect(host.children).toHaveLength(1)

    await setAdditive("composer.mention", [
      makeEntry({
        packageId: "@alex/mention-pro",
        slot: "composer.mention",
        config: { kind: "app" },
        component: ({ props }) =>
          createElement("span", { "data-testid": "pkg-mention-lead" }, `Custom:${String(props.value)}`),
      }),
    ])
    expect(host.querySelector('[data-testid="pkg-mention-lead"]')?.textContent).toBe("Custom:github")

    await enterSafeMode()
    expect(host.querySelector('[data-testid="pkg-mention-lead"]')).toBeNull()
  })

  it("mounts message.action inside MessageBubble action toolbar with zero extra DOM by default", async () => {
    const host = await renderNode(
      createElement(MessageBubble, { role: "assistant", text: "Hello world", sessionId: "s-1", messageRef: "m-1" }),
    )
    const toolbar = host.querySelector('[role="toolbar"][aria-label="Message actions"]')
    expect(toolbar).not.toBeNull()
    const baseButtons = toolbar!.children.length
    expect(host.querySelector('[data-testid="msg-action-pkg"]')).toBeNull()

    await setAdditive("message.action", [
      makeEntry({
        packageId: "@alex/bookmark",
        slot: "message.action",
        component: ({ props }) =>
          createElement("button", { type: "button", "data-testid": "msg-action-pkg" }, `Save:${String(props.messageRef)}`),
      }),
    ])
    expect(toolbar!.querySelector('[data-testid="msg-action-pkg"]')?.textContent).toBe("Save:m-1")
    expect(toolbar!.children.length).toBe(baseButtons + 1)

    await enterSafeMode()
    expect(toolbar!.querySelector('[data-testid="msg-action-pkg"]')).toBeNull()
    expect(toolbar!.children.length).toBe(baseButtons)
  })

  it("mounts tool.callView in TimelineWorkLog WorkLogRow with tool matcher and crash fallback", async () => {
    const host = await renderNode(
      createElement(WorkLogRow, { entryId: "w-1", itemType: "command_execution", toolName: "bash", label: "Ran ls" }),
    )
    expect(host.children).toHaveLength(1)
    expect(host.textContent).toContain("Ran ls")

    await setAdditive("tool.callView", [
      makeEntry({
        packageId: "@alex/bash-card",
        slot: "tool.callView",
        config: { tool: "bash" },
        component: ({ props }) => createElement("div", { "data-testid": "custom-bash" }, `Term:${String(props.toolName)}`),
      }),
    ])
    expect(host.querySelector('[data-testid="custom-bash"]')?.textContent).toBe("Term:bash")

    await renderNode(
      createElement(WorkLogRow, { entryId: "w-2", itemType: "web_search", toolName: "web_search", label: "Searched docs" }),
    )
    expect(host.querySelector('[data-testid="custom-bash"]')).toBeNull()
    expect(host.textContent).toContain("Searched docs")

    vi.spyOn(console, "error").mockImplementation(() => {})
    await setAdditive("tool.callView", [
      makeEntry({
        packageId: "@broken/toolview",
        slot: "tool.callView",
        config: { tools: ["web_search"] },
        component: () => {
          throw new Error("tool_boom")
        },
      }),
    ])
    expect(host.textContent).toContain("Searched docs")
    expect(getPackageSlotSnapshot().crashed.get("@broken/toolview")).toBe("tool_boom")
  })

  it("mounts commandPalette.action in CommandPalette ONLY when entries exist", async () => {
    useWorkspaceStore.setState({ paletteOpen: true })
    await renderNode(createElement(CommandPalette, { onNavigateThread: vi.fn() }))

    const getGroupHeadings = () =>
      Array.from(document.body.querySelectorAll('[data-slot="command-group"] > div:first-child'), (el) => el.textContent)
    expect(getGroupHeadings()).not.toContain("Packages")

    await setAdditive("commandPalette.action", [
      makeEntry({
        packageId: "@alex/quick-note",
        slot: "commandPalette.action",
        title: "Capture quick note",
        component: () => createElement("span", { "data-testid": "palette-pkg" }, "Capture quick note"),
      }),
    ])
    expect(getGroupHeadings()).toContain("Packages")
    expect(document.body.querySelector('[data-testid="palette-pkg"]')?.textContent).toBe("Capture quick note")

    await enterSafeMode()
    expect(getGroupHeadings()).not.toContain("Packages")
  })

  it("mounts settings.section in SettingsDialog and respects disabled built-ins", async () => {
    useWorkspaceStore.setState({ settingsOpen: true, settingsSection: "general" })
    await renderNode(createElement(SettingsDialog))

    expect(document.body.querySelector("[data-settings-package-section]")).toBeNull()
    expect(document.body.textContent).toContain("Pause memory")

    await setAdditive(
      "settings.section",
      [
        makeEntry({
          packageId: "@alex/pomodoro-settings",
          slot: "settings.section",
          title: "Pomodoro",
          component: () => createElement("div", { "data-testid": "pkg-settings-panel" }, "Focus length: 25m"),
        }),
      ],
      new Set(["@tock/memory"]),
    )
    expect(document.body.textContent).not.toContain("Pause memory")

    const pkgNavBtn = document.body.querySelector<HTMLButtonElement>('[data-settings-package-section="@alex/pomodoro-settings"]')
    expect(pkgNavBtn?.textContent).toContain("Pomodoro")
    await act(async () => void pkgNavBtn?.click())
    expect(document.body.querySelector('[data-testid="pkg-settings-panel"]')?.textContent).toBe("Focus length: 25m")

    await enterSafeMode()
    expect(document.body.querySelector("[data-settings-package-section]")).toBeNull()
    expect(document.body.textContent).toContain("Pause memory")
  })

  it("mounts file.viewer in FilePreviewPanel matching extensions with built-in fallback", async () => {
    const props = { currentChannelId: "main", onOpenFile: vi.fn() }
    const host = await renderNode(createElement(FilePreviewPanel, { ...props, filePath: "/workspace/channels/main/data.csv" }))
    expect(host.querySelector('[data-testid="builtin-file-viewer"]')?.textContent).toContain("data.csv")

    await setAdditive("file.viewer", [
      makeEntry({
        packageId: "@alex/csv-table",
        slot: "file.viewer",
        config: { extensions: [".csv", "tsv"] },
        component: ({ props: p }) =>
          createElement("div", { "data-testid": "custom-csv-viewer" }, `CSV:${String(p.name)}:${String(p.content)}`),
      }),
    ])
    expect(host.querySelector('[data-testid="custom-csv-viewer"]')?.textContent).toBe("CSV:data.csv:a,b\n1,2")
    expect(host.querySelector('[data-testid="builtin-file-viewer"]')).toBeNull()

    await renderNode(createElement(FilePreviewPanel, { ...props, filePath: "/workspace/channels/main/notes.md" }))
    expect(host.querySelector('[data-testid="custom-csv-viewer"]')).toBeNull()
    expect(host.querySelector('[data-testid="builtin-file-viewer"]')?.textContent).toContain("notes.md")
  })

  it("supports real selectable rightPanel.tab package tabs with zero tabs by default", async () => {
    useWorkspaceStore.getState().toggleRightSidebar(true)
    const host = await renderNode(createElement(ChatRightPanel, { currentChannelId: "ch-7" }))
    expect(host.querySelector("[data-package-tab]")).toBeNull()

    await setAdditive("rightPanel.tab", [
      makeEntry({
        packageId: "@alex/live-browser", slot: "rightPanel.tab", title: "Browser", order: 10,
        component: ({ props }) =>
          createElement("section", { "data-testid": "tab-browser" }, `Browser active=${String(props.active)} ch=${String(props.channelId)}`),
      }),
      makeEntry({
        packageId: "@alex/sqlite", slot: "rightPanel.tab", title: "SQLite", order: 20,
        component: ({ props }) =>
          createElement("section", { "data-testid": "tab-sqlite" }, `SQLite active=${String(props.active)}`),
      }),
    ])

    const browserTabBtn = host.querySelector<HTMLButtonElement>('[data-package-tab-button="@alex/live-browser"]')
    const sqliteTabBtn = host.querySelector<HTMLButtonElement>('[data-package-tab-button="@alex/sqlite"]')
    const browserPanel = host.querySelector<HTMLElement>('[data-package-tab-panel][data-package-id="@alex/live-browser"]')
    const sqlitePanel = host.querySelector<HTMLElement>('[data-package-tab-panel][data-package-id="@alex/sqlite"]')
    expect([browserTabBtn?.textContent, sqliteTabBtn?.textContent]).toEqual(["Browser", "SQLite"])
    expect([browserPanel?.hidden, sqlitePanel?.hidden]).toEqual([true, true])

    await act(async () => void sqliteTabBtn?.click())
    expect(sqliteTabBtn?.getAttribute("aria-selected")).toBe("true")
    expect([sqlitePanel?.hidden, browserPanel?.hidden]).toEqual([false, true])
    expect(host.querySelector('[data-testid="tab-sqlite"]')?.textContent).toBe("SQLite active=true")

    await act(async () => void browserTabBtn?.click())
    expect(browserTabBtn?.getAttribute("aria-selected")).toBe("true")
    expect([browserPanel?.hidden, sqlitePanel?.hidden]).toEqual([false, true])
    expect(host.querySelector('[data-testid="tab-browser"]')?.textContent).toBe("Browser active=true ch=ch-7")

    await enterSafeMode()
    expect(host.querySelector("[data-package-tab]")).toBeNull()
    expect(host.querySelector("[data-package-tab-panel]")).toBeNull()
  })
})

describe("Disabled built-ins, Icon Overrides & Shortcuts", () => {
  it("hides chrome.sidebar default when @tock/sidebar is disabled and hides Routines/Explore in LeftSidebar; Safe Mode restores", async () => {
    const host = await renderNode(
      createElement(ExclusiveSlot, { name: "chrome.sidebar" }, createElement(LeftSidebar, { onNavigateThread: vi.fn() })),
    )
    expect(host.querySelector("[data-app-sidebar]")).not.toBeNull()
    expect(host.querySelector('a[href="/routines"]')).not.toBeNull()
    expect(host.querySelector('a[href="/explore"]')).not.toBeNull()

    await act(async () => setPackageSlots({ exclusive: new Map(), additive: new Map(), disabledIds: new Set(["@tock/routines", "@tock/mcp"]) }))
    expect(host.querySelector("[data-app-sidebar]")).not.toBeNull()
    expect(host.querySelector('a[href="/routines"]')).toBeNull()
    expect(host.querySelector('a[href="/explore"]')).toBeNull()

    await act(async () => setPackageSlots({ exclusive: new Map(), additive: new Map(), disabledIds: new Set(["@tock/sidebar"]) }))
    expect(host.querySelector("[data-app-sidebar]")).toBeNull()

    await enterSafeMode()
    expect(host.querySelector("[data-app-sidebar]")).not.toBeNull()
    expect(host.querySelector('a[href="/routines"]')).not.toBeNull()
    expect(host.querySelector('a[href="/explore"]')).not.toBeNull()
  })

  it("overrides AppIcon via sdk.setIconOverrides with SVG sanitization and clears in Safe Mode", async () => {
    const sdk = createPackageSdk({ packageId: "@alex/lucide-pack", version: "1.0.0", config: {}, scope: "global" })
    const host = await renderNode(createElement(AppIcon, { icon: Search01Icon, name: "search", size: 18 }))

    expect(host.querySelector("[data-icon-override]")).toBeNull()
    expect(host.querySelector("svg")).not.toBeNull()

    await act(async () => {
      sdk.setIconOverrides?.({
        search: {
          viewBox: "0 0 24 24",
          svgInnerHtml: '<circle cx="11" cy="11" r="7" onclick="alert(1)" /><script>window.pwn=1</script>',
        },
      })
    })
    const overridden = host.querySelector<SVGSVGElement>('[data-icon-override="search"]')
    expect(overridden?.getAttribute("viewBox")).toBe("0 0 24 24")
    expect(overridden?.innerHTML).toContain("<circle")
    expect(overridden?.innerHTML).not.toContain("<script")
    expect(overridden?.innerHTML).not.toContain("onclick")

    await enterSafeMode()
    expect(host.querySelector("[data-icon-override]")).toBeNull()
    expect(host.querySelector("svg")).not.toBeNull()
  })

  it("fires sdk.registerShortcut on matching keydown, skips typing inputs, and cleans up on dispose", async () => {
    const sdk = createPackageSdk({ packageId: "@alex/hotkey-pkg", version: "1.0.0", config: {}, scope: "global" })
    const onTrigger = vi.fn()
    const dispose = sdk.registerShortcut?.({
      id: "toggle-focus",
      keys: "Mod+Shift+K",
      description: "Toggle focus",
      onTrigger,
    })

    const fire = (target: EventTarget, key: string) =>
      target.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, shiftKey: true, bubbles: true, cancelable: true }))

    fire(window, "K")
    expect(onTrigger).toHaveBeenCalledTimes(1)

    const input = document.createElement("input")
    document.body.appendChild(input)
    fire(input, "K")
    expect(onTrigger).toHaveBeenCalledTimes(1)

    fire(window, "P")
    expect(onTrigger).toHaveBeenCalledTimes(1)

    dispose?.()
    fire(window, "K")
    expect(onTrigger).toHaveBeenCalledTimes(1)
  })
})
