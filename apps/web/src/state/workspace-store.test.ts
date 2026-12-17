import { beforeEach, describe, expect, it } from "vitest"
import {
  isPreviewFileTab,
  mergePersistedWorkspaceState,
  partializeWorkspaceState,
  useWorkspaceStore,
  type RightSidebarTab,
  type WorkspaceUIState,
} from "./workspace-store"

function resetStore(): void {
  useWorkspaceStore.setState({
    rightSidebarOpen: false,
    rightSidebarExpanded: false,
    rightTabs: [],
    activeRightTabId: null,
    quickPeek: null,
    pendingFilePaths: new Set<string>(),
  })
}

describe("workspace-store multi-tabbing", () => {
  beforeEach(() => {
    resetStore()
  })

  it("keeps the measured sidebar preference and the mobile closed default on hydration", () => {
    const current = { ...useWorkspaceStore.getState(), sidebarOpen: false, sidebarWidth: 312 }
    const merged = mergePersistedWorkspaceState({ sidebarOpen: true, sidebarWidth: 285 }, current)
    expect(merged.sidebarOpen).toBe(false)
    expect(merged.sidebarWidth).toBe(312)
  })

  it("opens multiple files from standalone Files as separate kept tabs", () => {
    const store = useWorkspaceStore.getState()
    store.openFilesExplorer()
    store.openFile({ source: "workspace", path: "/workspace/channels/main/a.md" }, "kept")
    store.openFile({ source: "workspace", path: "/workspace/channels/main/b.md" }, "kept")

    const state = useWorkspaceStore.getState()
    expect(state.rightSidebarOpen).toBe(true)
    expect(state.rightTabs.map((t) => ({ id: t.id, tabMode: t.tabMode }))).toEqual([
      { id: "files", tabMode: undefined },
      { id: "file:/workspace/channels/main/a.md", tabMode: "kept" },
      { id: "file:/workspace/channels/main/b.md", tabMode: "kept" },
    ])
    expect(state.activeRightTabId).toBe("file:/workspace/channels/main/b.md")
  })

  it("replaces an existing preview tab in place while preserving kept tabs", () => {
    const store = useWorkspaceStore.getState()
    store.openFile({ source: "workspace", path: "/workspace/channels/main/kept.md" }, "kept")
    store.openFile({ source: "workspace", path: "/workspace/channels/main/first.md" }, "preview")
    store.openFile({ source: "workspace", path: "/workspace/channels/main/second.md" }, "preview")

    const state = useWorkspaceStore.getState()
    expect(state.rightTabs.map((t) => ({ id: t.id, tabMode: t.tabMode }))).toEqual([
      { id: "file:/workspace/channels/main/kept.md", tabMode: "kept" },
      { id: "file:/workspace/channels/main/second.md", tabMode: "preview" },
    ])
    expect(state.activeRightTabId).toBe("file:/workspace/channels/main/second.md")
  })

  it("promotes a preview tab to kept on keepFile, re-open as kept, or drag reorder", () => {
    const store = useWorkspaceStore.getState()
    store.openFile({ source: "workspace", path: "/workspace/channels/main/a.md" }, "preview")
    store.keepFile("/workspace/channels/main/a.md")
    expect(useWorkspaceStore.getState().rightTabs[0]?.tabMode).toBe("kept")

    store.openFile({ source: "workspace", path: "/workspace/channels/main/b.md" }, "preview")
    store.openFile({ source: "workspace", path: "/workspace/channels/main/b.md" }, "kept")
    expect(
      useWorkspaceStore.getState().rightTabs.find((t) => t.id === "file:/workspace/channels/main/b.md")
        ?.tabMode,
    ).toBe("kept")

    store.openFile({ source: "workspace", path: "/workspace/channels/main/c.md" }, "preview")
    store.moveRightTabs(
      ["file:/workspace/channels/main/c.md"],
      "file:/workspace/channels/main/a.md",
    )

    const reordered = useWorkspaceStore.getState().rightTabs
    expect(reordered.map((t) => ({ id: t.id, tabMode: t.tabMode }))).toEqual([
      { id: "file:/workspace/channels/main/c.md", tabMode: "kept" },
      { id: "file:/workspace/channels/main/a.md", tabMode: "kept" },
      { id: "file:/workspace/channels/main/b.md", tabMode: "kept" },
    ])
  })

  it("always keeps stored files and never replaces them with preview tabs", () => {
    const store = useWorkspaceStore.getState()
    store.openFile(
      { source: "file", fileId: "f-1", name: "photo.png", mime: "image/png" },
      "preview",
    )
    store.openStoredFile({ fileId: "f-2", name: "doc.pdf", mime: "application/pdf" }, "preview")
    store.openFile({ fileId: "f-3", name: "clip.mp4" }, "preview")
    store.openFile({ source: "workspace", path: "/workspace/channels/main/p.md" }, "preview")

    const state = useWorkspaceStore.getState()
    const storedTabs = state.rightTabs.filter((t) => Boolean(t.fileId))
    expect(storedTabs).toHaveLength(3)
    for (const tab of storedTabs) {
      expect(tab.tabMode).toBe("kept")
      expect(isPreviewFileTab(tab)).toBe(false)
    }
    expect(state.rightTabs).toHaveLength(4)
  })

  it("selects neighbor on close and auto-closes the right panel when the last tab closes", () => {
    const store = useWorkspaceStore.getState()
    store.openFile("/workspace/channels/main/a.md", "kept")
    store.openFile("/workspace/channels/main/b.md", "kept")
    store.openFile("/workspace/channels/main/c.md", "kept")
    store.toggleRightSidebarExpanded(true)
    store.selectRightTab("file:/workspace/channels/main/b.md")

    store.closeRightTab("file:/workspace/channels/main/b.md")
    expect(useWorkspaceStore.getState().activeRightTabId).toBe(
      "file:/workspace/channels/main/c.md",
    )
    expect(useWorkspaceStore.getState().rightSidebarOpen).toBe(true)

    store.closeRightTab("file:/workspace/channels/main/c.md")
    expect(useWorkspaceStore.getState().activeRightTabId).toBe(
      "file:/workspace/channels/main/a.md",
    )

    store.closeRightTab("file:/workspace/channels/main/a.md")
    expect(useWorkspaceStore.getState().rightTabs).toHaveLength(0)
    expect(useWorkspaceStore.getState().activeRightTabId).toBeNull()
    expect(useWorkspaceStore.getState().rightSidebarOpen).toBe(false)
    expect(useWorkspaceStore.getState().rightSidebarExpanded).toBe(false)
  })

  it("auto-closes the right panel on closeRightTabs, closeAllRightTabs, and reconcileDeletedPath", () => {
    const store = useWorkspaceStore.getState()

    store.openFile("/workspace/channels/main/a.md", "kept")
    store.openFile("/workspace/channels/main/b.md", "kept")
    store.toggleRightSidebarExpanded(true)
    store.closeRightTabs([
      "file:/workspace/channels/main/a.md",
      "file:/workspace/channels/main/b.md",
    ])
    expect(useWorkspaceStore.getState().rightSidebarOpen).toBe(false)
    expect(useWorkspaceStore.getState().rightSidebarExpanded).toBe(false)

    store.openFile("/workspace/channels/main/a.md", "kept")
    store.toggleRightSidebarExpanded(true)
    store.closeAllRightTabs()
    expect(useWorkspaceStore.getState().rightSidebarOpen).toBe(false)
    expect(useWorkspaceStore.getState().rightSidebarExpanded).toBe(false)

    store.openFile("/workspace/channels/main/a.md", "kept")
    store.toggleRightSidebarExpanded(true)
    store.reconcileDeletedPath("/workspace/channels/main/a.md", false)
    expect(useWorkspaceStore.getState().rightTabs).toHaveLength(0)
    expect(useWorkspaceStore.getState().rightSidebarOpen).toBe(false)
    expect(useWorkspaceStore.getState().rightSidebarExpanded).toBe(false)
  })

  it("preserves the source file tab by default when navigating to root folder", () => {
    const store = useWorkspaceStore.getState()
    store.openFile("/workspace/channels/main/notes.md", "kept")
    store.navigateFolder("file:/workspace/channels/main/notes.md", "", "channels/main/notes.md")

    const state = useWorkspaceStore.getState()
    expect(state.activeRightTabId).toBe("files")
    expect(state.rightTabs.map((t) => t.id)).toEqual([
      "file:/workspace/channels/main/notes.md",
      "files",
    ])
  })

  it("keeps each tab's edit mode, starting in edit mode when asked, and never persists it", () => {
    const store = useWorkspaceStore.getState()
    const created = "file:/workspace/channels/main/new.md"
    const notes = "file:/workspace/channels/main/notes.md"
    store.openFile({ source: "workspace", path: "/workspace/channels/main/new.md", editing: true }, "kept")
    store.openFile({ source: "workspace", path: "/workspace/channels/main/notes.md" }, "kept")
    const editingOf = (id: string) => useWorkspaceStore.getState().rightTabs.find((tab) => tab.id === id)?.editing ?? false
    expect([editingOf(created), editingOf(notes)]).toEqual([true, false])

    store.setTabEditing(notes, true)
    store.setTabEditing(created, false)
    store.openFile({ source: "workspace", path: "/workspace/channels/main/notes.md" }, "kept")
    expect([editingOf(created), editingOf(notes)]).toEqual([false, true])

    const persisted = partializeWorkspaceState(useWorkspaceStore.getState())
    expect(persisted.rightTabs.some((tab) => "editing" in tab)).toBe(false)
  })

  it("sanitizes persisted tabs on merge (preview cap, stored files, edit mode, activeTab, empty panel)", () => {
    const current = useWorkspaceStore.getState()

    const persistedTabs: RightSidebarTab[] = [
      {
        id: "file:/workspace/channels/main/p1.md",
        kind: "file",
        title: "p1.md",
        filePath: "/workspace/channels/main/p1.md",
        tabMode: "preview",
        editing: true,
      },
      {
        id: "file:/workspace/channels/main/p2.md",
        kind: "file",
        title: "p2.md",
        filePath: "/workspace/channels/main/p2.md",
        tabMode: "preview",
      },
      {
        id: "stored-file:s1",
        kind: "file",
        title: "img.png",
        fileId: "s1",
        fileUrl: "/api/v1/files/s1",
        tabMode: "preview",
      },
    ]

    const merged = mergePersistedWorkspaceState(
      {
        rightSidebarOpen: true,
        rightTabs: persistedTabs,
        activeRightTabId: "file:/workspace/channels/main/p2.md",
      } as Partial<WorkspaceUIState>,
      current,
    )

    expect(merged.rightTabs.map((t) => ({ id: t.id, tabMode: t.tabMode }))).toEqual([
      { id: "file:/workspace/channels/main/p1.md", tabMode: "kept" },
      { id: "file:/workspace/channels/main/p2.md", tabMode: "preview" },
      { id: "stored-file:s1", tabMode: "kept" },
    ])
    expect(merged.rightTabs[0]).not.toHaveProperty("editing")
    expect(merged.activeRightTabId).toBe("file:/workspace/channels/main/p2.md")
    expect(merged.rightSidebarOpen).toBe(true)

    const mergedInvalidActive = mergePersistedWorkspaceState(
      {
        rightSidebarOpen: true,
        rightTabs: persistedTabs.slice(0, 1),
        activeRightTabId: "non-existent",
      } as Partial<WorkspaceUIState>,
      current,
    )
    expect(mergedInvalidActive.activeRightTabId).toBe("file:/workspace/channels/main/p1.md")

    const mergedEmpty = mergePersistedWorkspaceState(
      {
        rightSidebarOpen: true,
        rightTabs: [],
        activeRightTabId: "stale",
      } as Partial<WorkspaceUIState>,
      current,
    )
    expect(mergedEmpty.activeRightTabId).toBeNull()
    expect(mergedEmpty.rightSidebarOpen).toBe(false)
  })

  it("un-expands maximized file view and closes mobile sheet on navigation", () => {
    const store = useWorkspaceStore.getState()
    store.openFile("/workspace/channels/main/a.md", "kept")
    store.toggleRightSidebarExpanded(true)

    store.revealMainForNavigation({ closeSheet: false })
    expect(useWorkspaceStore.getState().rightSidebarExpanded).toBe(false)
    expect(useWorkspaceStore.getState().rightSidebarOpen).toBe(true)

    store.toggleRightSidebarExpanded(true)
    store.revealMainForNavigation({ closeSheet: true })
    expect(useWorkspaceStore.getState().rightSidebarExpanded).toBe(false)
    expect(useWorkspaceStore.getState().rightSidebarOpen).toBe(false)
  })
})
