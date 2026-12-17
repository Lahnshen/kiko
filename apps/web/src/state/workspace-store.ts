import { create } from "zustand"
import { persist } from "zustand/middleware"
import { KIKO_API } from "@kiko/protocol"
import { relativeBasename, stripTrailingSlash } from "~/components/files/filePath"
import {
  resolveInitialThreadSidebarWidth,
  THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
} from "~/lib/threadSidebarWidth"
import * as Predicate from "effect/Predicate"
import { withStorage } from "~/lib/web-storage"

export type RightSidebarTabKind = "files" | "file"
export type FileTabMode = "preview" | "kept"

export interface RightSidebarTab {
  readonly id: string
  readonly kind: RightSidebarTabKind
  readonly title: string
  readonly subtitle?: string
  readonly filePath?: string
  readonly fileId?: string
  readonly fileUrl?: string
  readonly fileKind?: "image" | "text" | "binary" | "pdf" | "office" | "media"
  readonly mime?: string
  readonly size?: number
  readonly tabMode?: FileTabMode
  readonly folderTrail?: string
  readonly editing?: boolean
}

export interface QuickPeekState {
  readonly items: readonly RightSidebarTab[]
  readonly index: number
}

export type OpenFileInput =
  | string
  | {
      readonly source: "workspace"
      readonly path: string
      readonly editing?: boolean
    }
  | {
      readonly source: "file"
      readonly fileId: string
      readonly name: string
      readonly mime?: string
      readonly size?: number
      readonly url?: string
    }
  | {
      readonly filePath?: string
      readonly fileId?: string
      readonly fileUrl?: string
      readonly title?: string
      readonly name?: string
      readonly subtitle?: string
      readonly fileKind?: RightSidebarTab["fileKind"]
      readonly mime?: string
      readonly size?: number
      readonly editing?: boolean
    }

export interface StoredFileOpenInput {
  readonly fileId: string
  readonly name: string
  readonly mime?: string
  readonly size?: number
  readonly url?: string
}

const DEFAULT_RIGHT_SIDEBAR_WIDTH = 540
const MIN_RIGHT_SIDEBAR_WIDTH = 360

function readStoredSidebarWidth(): number | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY)
    if (raw === null) return null
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

function writeStoredSidebarWidth(width: number): void {
  withStorage("local", (storage) => storage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, String(width)))
}

export function isPreviewFileTab(tab: RightSidebarTab): boolean {
  return tab.kind === "file" && tab.tabMode === "preview" && !tab.fileId && Boolean(tab.filePath)
}

function normalizeWorkspacePath(path: string): string {
  const clean = stripTrailingSlash(path)
  return clean || path
}

function fileTabFromInput(input: OpenFileInput, tabMode: FileTabMode): RightSidebarTab {
  if (typeof input === "string") {
    const filePath = normalizeWorkspacePath(input)
    return {
      id: `file:${filePath}`,
      kind: "file",
      title: relativeBasename(filePath) || filePath,
      filePath,
      tabMode,
    }
  }
  if ("source" in input) {
    if (input.source === "workspace") {
      const filePath = normalizeWorkspacePath(input.path)
      return {
        id: `file:${filePath}`,
        kind: "file",
        title: relativeBasename(filePath) || filePath,
        filePath,
        tabMode,
        ...(input.editing ? { editing: true } : {}),
      }
    }
    return {
      id: `stored-file:${input.fileId}`,
      kind: "file",
      title: input.name,
      fileId: input.fileId,
      fileUrl: input.url ?? KIKO_API.file(input.fileId),
      ...(input.mime !== undefined ? { mime: input.mime } : {}),
      ...(input.size !== undefined ? { size: input.size } : {}),
      tabMode: "kept",
    }
  }
  if (input.filePath) {
    const filePath = normalizeWorkspacePath(input.filePath)
    return {
      id: `file:${filePath}`,
      kind: "file",
      title: input.title ?? input.name ?? (relativeBasename(filePath) || filePath),
      filePath,
      ...(input.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
      ...(input.fileKind !== undefined ? { fileKind: input.fileKind } : {}),
      ...(input.mime !== undefined ? { mime: input.mime } : {}),
      ...(input.size !== undefined ? { size: input.size } : {}),
      ...(input.editing ? { editing: true } : {}),
      tabMode,
    }
  }
  if (input.fileId) {
    return {
      id: `stored-file:${input.fileId}`,
      kind: "file",
      title: input.title ?? input.name ?? input.fileId,
      fileId: input.fileId,
      fileUrl: input.fileUrl ?? KIKO_API.file(input.fileId),
      ...(input.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
      ...(input.fileKind !== undefined ? { fileKind: input.fileKind } : {}),
      ...(input.mime !== undefined ? { mime: input.mime } : {}),
      ...(input.size !== undefined ? { size: input.size } : {}),
      tabMode: "kept",
    }
  }
  const fallbackUrl = input.fileUrl ?? ""
  return {
    id: fallbackUrl ? `file-url:${fallbackUrl}` : `file:${input.title ?? input.name ?? "untitled"}`,
    kind: "file",
    title: input.title ?? input.name ?? "File",
    ...(fallbackUrl ? { fileUrl: fallbackUrl } : {}),
    ...(input.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
    ...(input.fileKind !== undefined ? { fileKind: input.fileKind } : {}),
    ...(input.mime !== undefined ? { mime: input.mime } : {}),
    ...(input.size !== undefined ? { size: input.size } : {}),
    tabMode,
  }
}

function filesExplorerTab(folderTrail?: string): RightSidebarTab {
  return {
    id: "files",
    kind: "files",
    title: "Files",
    ...(folderTrail ? { folderTrail } : {}),
  }
}

function nextActiveTabAfterClose(
  previousTabs: readonly RightSidebarTab[],
  closedIds: ReadonlySet<string>,
  currentActiveId: string | null,
): string | null {
  const remaining = previousTabs.filter((tab) => !closedIds.has(tab.id))
  if (remaining.length === 0) return null
  if (currentActiveId !== null && !closedIds.has(currentActiveId)) {
    return currentActiveId
  }
  const activeIndex =
    currentActiveId === null
      ? -1
      : previousTabs.findIndex((tab) => tab.id === currentActiveId)
  if (activeIndex < 0) return remaining[remaining.length - 1]?.id ?? null
  for (let i = activeIndex + 1; i < previousTabs.length; i++) {
    const candidate = previousTabs[i]
    if (candidate && !closedIds.has(candidate.id)) return candidate.id
  }
  for (let i = activeIndex - 1; i >= 0; i--) {
    const candidate = previousTabs[i]
    if (candidate && !closedIds.has(candidate.id)) return candidate.id
  }
  return remaining[0]?.id ?? null
}

function reorderTabs(
  tabs: readonly RightSidebarTab[],
  movingIds: readonly string[],
  targetId: string,
): readonly RightSidebarTab[] {
  if (movingIds.length === 0) return tabs
  const movingSet = new Set(movingIds)
  if (movingSet.has(targetId)) return tabs
  const targetOrigIndex = tabs.findIndex((tab) => tab.id === targetId)
  if (targetOrigIndex < 0) return tabs

  const firstMovingIndex = tabs.findIndex((tab) => movingSet.has(tab.id))
  if (firstMovingIndex < 0) return tabs

  const moving = tabs
    .filter((tab) => movingSet.has(tab.id))
    .map((tab) => (isPreviewFileTab(tab) ? { ...tab, tabMode: "kept" as const } : tab))
  const remaining = tabs.filter((tab) => !movingSet.has(tab.id))
  const targetRemainingIndex = remaining.findIndex((tab) => tab.id === targetId)
  if (targetRemainingIndex < 0) return tabs

  const insertIndex =
    firstMovingIndex < targetOrigIndex ? targetRemainingIndex + 1 : targetRemainingIndex
  return [
    ...remaining.slice(0, insertIndex),
    ...moving,
    ...remaining.slice(insertIndex),
  ]
}

function upsertTab(
  tabs: readonly RightSidebarTab[],
  tab: RightSidebarTab,
): readonly RightSidebarTab[] {
  const existingIndex = tabs.findIndex((entry) => entry.id === tab.id)
  if (existingIndex >= 0) {
    const existing = tabs[existingIndex]!
    const nextTabMode: FileTabMode | undefined =
      tab.tabMode === "kept" || existing.tabMode === "kept"
        ? "kept"
        : tab.tabMode ?? existing.tabMode
    const updated: RightSidebarTab = {
      ...existing,
      ...tab,
      ...(nextTabMode !== undefined ? { tabMode: nextTabMode } : {}),
    }
    return [...tabs.slice(0, existingIndex), updated, ...tabs.slice(existingIndex + 1)]
  }
  if (isPreviewFileTab(tab)) {
    const previewIndex = tabs.findIndex((entry) => isPreviewFileTab(entry))
    if (previewIndex >= 0) {
      return [...tabs.slice(0, previewIndex), tab, ...tabs.slice(previewIndex + 1)]
    }
  }
  return [...tabs, tab]
}

export type SettingsSectionId = "general" | "models" | "account" | "maintenance" | "labs"

export interface WorkspaceUIState {
  sidebarOpen: boolean
  sidebarWidth: number
  paletteOpen: boolean
  shortcutsOpen: boolean
  settingsOpen: boolean
  settingsSection: SettingsSectionId

  rightSidebarOpen: boolean
  rightSidebarExpanded: boolean
  rightSidebarWidth: number
  rightTabs: readonly RightSidebarTab[]
  activeRightTabId: string | null
  quickPeek: QuickPeekState | null
  pendingFilePaths: ReadonlySet<string>

  toggleSidebar: (next?: boolean) => void
  setSidebarWidth: (width: number) => void
  setPaletteOpen: (open: boolean) => void
  setShortcutsOpen: (open: boolean) => void
  setSettingsOpen: (open: boolean) => void
  openSettings: (section?: SettingsSectionId) => void

  toggleRightSidebar: (next?: boolean) => void
  toggleRightSidebarExpanded: (next?: boolean) => void
  revealMainForNavigation: (opts?: { readonly closeSheet?: boolean }) => void
  setRightSidebarWidth: (width: number) => void
  selectRightTab: (id: string) => void
  openRightTab: (tab: RightSidebarTab) => void
  closeRightTab: (id: string) => void
  closeRightTabs: (ids: readonly string[]) => void
  closeOtherRightTabs: (id: string) => void
  closeRightTabsToRight: (id: string) => void
  closeAllRightTabs: () => void
  moveRightTabs: (ids: readonly string[], targetId: string) => void

  openFilesExplorer: () => void
  openFile: (input: OpenFileInput, tabMode?: FileTabMode) => void
  openStoredFile: (input: StoredFileOpenInput, tabMode?: FileTabMode) => void
  keepFile: (idOrPath: string) => void
  setTabEditing: (tabId: string, editing: boolean) => void
  navigateFolder: (
    surfaceId: string,
    relativePath: string,
    folderTrail: string,
    keepSource?: boolean,
  ) => void
  reconcileMovedPaths: (fromPath: string, toPath: string) => void
  reconcileDeletedPath: (path: string, recursive?: boolean) => void
  setFilePending: (path: string, pending: boolean) => void

  openFileTab: (input: OpenFileInput, tabMode?: FileTabMode) => void
  openQuickPeek: (items: readonly RightSidebarTab[], index?: number) => void
  closeQuickPeek: () => void
  stepQuickPeek: (delta: number) => void
}

export function partializeWorkspaceState(state: WorkspaceUIState) {
  return {
    sidebarOpen: state.sidebarOpen,
    sidebarWidth: state.sidebarWidth,
    rightSidebarOpen: state.rightSidebarOpen,
    rightSidebarWidth: state.rightSidebarWidth,
    rightTabs: state.rightTabs.map(({ editing: _editing, ...tab }) => tab),
    activeRightTabId: state.activeRightTabId,
  }
}

const MAX_PERSISTED_RIGHT_TABS = 40


function sanitizePersistedRightTab(value: unknown): RightSidebarTab | null {
  if (!Predicate.isObject(value)) return null
  if (typeof value.id !== "string" || value.id.length === 0) return null
  if (typeof value.title !== "string" || value.title.length === 0) return null
  if (value.kind !== "files" && value.kind !== "file") return null

  const tab: {
    id: string
    kind: RightSidebarTabKind
    title: string
    subtitle?: string
    filePath?: string
    fileId?: string
    fileUrl?: string
    fileKind?: RightSidebarTab["fileKind"]
    mime?: string
    size?: number
    tabMode?: FileTabMode
    folderTrail?: string
  } = { id: value.id, kind: value.kind, title: value.title }

  if (typeof value.subtitle === "string") tab.subtitle = value.subtitle
  if (typeof value.filePath === "string") tab.filePath = value.filePath
  if (typeof value.fileId === "string") tab.fileId = value.fileId
  if (typeof value.fileUrl === "string") tab.fileUrl = value.fileUrl
  if (typeof value.mime === "string") tab.mime = value.mime
  if (typeof value.folderTrail === "string") tab.folderTrail = value.folderTrail
  if (typeof value.size === "number" && Number.isFinite(value.size)) tab.size = value.size
  if (
    value.fileKind === "image" ||
    value.fileKind === "text" ||
    value.fileKind === "binary" ||
    value.fileKind === "pdf" ||
    value.fileKind === "office" ||
    value.fileKind === "media"
  ) {
    tab.fileKind = value.fileKind
  }
  if (value.tabMode === "preview" || value.tabMode === "kept") tab.tabMode = value.tabMode

  if (tab.kind === "file" && !tab.filePath && !tab.fileId && !tab.fileUrl) return null
  return tab
}

export function mergePersistedWorkspaceState(
  persistedState: unknown,
  currentState: WorkspaceUIState,
): WorkspaceUIState {
  const persisted: Record<string, unknown> = Predicate.isObject(persistedState) ? persistedState : {}
  const rawTabs: readonly unknown[] = Array.isArray(persisted.rightTabs)
    ? persisted.rightTabs
    : currentState.rightTabs
  const rawActiveId: string | null =
    typeof persisted.activeRightTabId === "string"
      ? persisted.activeRightTabId
      : persisted.activeRightTabId === null
        ? null
        : currentState.activeRightTabId

  const seenTabIds = new Set<string>()
  const dedupedTabs: RightSidebarTab[] = []
  for (const entry of rawTabs) {
    if (dedupedTabs.length >= MAX_PERSISTED_RIGHT_TABS) break
    const tab = sanitizePersistedRightTab(entry)
    if (!tab || seenTabIds.has(tab.id)) continue
    seenTabIds.add(tab.id)
    dedupedTabs.push(tab)
  }

  const normalizedTabs = dedupedTabs.map((tab) =>
    tab.kind === "file" && tab.tabMode === "preview" && !isPreviewFileTab(tab)
      ? { ...tab, tabMode: "kept" as const }
      : tab,
  )

  const activePreviewId = normalizedTabs.find(
    (tab) => tab.id === rawActiveId && isPreviewFileTab(tab),
  )?.id
  const survivingPreviewId =
    activePreviewId ?? normalizedTabs.find((tab) => isPreviewFileTab(tab))?.id ?? null

  const sanitizedTabs = normalizedTabs.map((tab) =>
    isPreviewFileTab(tab) && tab.id !== survivingPreviewId
      ? { ...tab, tabMode: "kept" as const }
      : tab,
  )

  const activeRightTabId =
    rawActiveId !== null && sanitizedTabs.some((tab) => tab.id === rawActiveId)
      ? rawActiveId
      : (sanitizedTabs[0]?.id ?? null)

  const persistedRightSidebarOpen =
    typeof persisted.rightSidebarOpen === "boolean"
      ? persisted.rightSidebarOpen
      : currentState.rightSidebarOpen
  const rightSidebarOpen = sanitizedTabs.length === 0 ? false : persistedRightSidebarOpen

  // A desktop preference must not open an overlay over the chat on a phone.
  const sidebarOpen = currentState.sidebarOpen && persisted.sidebarOpen !== false
  // The dedicated width preference is also read by the inline boot shell. Older
  // workspace snapshots stored a 285px default even when the sidebar rendered at 272px.
  const sidebarWidth = currentState.sidebarWidth
  const rightSidebarWidth =
    typeof persisted.rightSidebarWidth === "number" &&
    Number.isFinite(persisted.rightSidebarWidth)
      ? Math.max(MIN_RIGHT_SIDEBAR_WIDTH, Math.round(persisted.rightSidebarWidth))
      : currentState.rightSidebarWidth

  return {
    ...currentState,
    sidebarOpen,
    sidebarWidth,
    rightSidebarOpen,
    rightSidebarWidth,
    rightTabs: sanitizedTabs,
    activeRightTabId,
  }
}

export const useWorkspaceStore = create<WorkspaceUIState>()(
  persist(
    (set) => ({
      sidebarOpen: typeof window === "undefined" ? true : window.innerWidth >= 768,
      sidebarWidth: resolveInitialThreadSidebarWidth(readStoredSidebarWidth()),
      paletteOpen: false,
      shortcutsOpen: false,
      settingsOpen: false,
      settingsSection: "general" as SettingsSectionId,

      rightSidebarOpen: false,
      rightSidebarExpanded: false,
      rightSidebarWidth: DEFAULT_RIGHT_SIDEBAR_WIDTH,
      rightTabs: [],
      activeRightTabId: null,
      quickPeek: null,
      pendingFilePaths: new Set<string>(),

      toggleSidebar: (next) =>
        set((s) => ({ sidebarOpen: next ?? !s.sidebarOpen })),

      setSidebarWidth: (width) => {
        const next = resolveInitialThreadSidebarWidth(width)
        writeStoredSidebarWidth(next)
        set({ sidebarWidth: next })
      },

      setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
      setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
      setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
      openSettings: (section) =>
        set((s) => ({
          settingsOpen: true,
          settingsSection: section ?? s.settingsSection,
        })),

      toggleRightSidebar: (next) =>
        set((s) => {
          const open = next ?? !s.rightSidebarOpen
          if (!open) {
            return { rightSidebarOpen: false, rightSidebarExpanded: false }
          }
          if (s.rightTabs.length === 0) {
            const tab = filesExplorerTab()
            return {
              rightSidebarOpen: true,
              rightTabs: [tab],
              activeRightTabId: tab.id,
            }
          }
          return {
            rightSidebarOpen: true,
            activeRightTabId: s.activeRightTabId ?? s.rightTabs[0]?.id ?? null,
          }
        }),

      toggleRightSidebarExpanded: (next) =>
        set((s) => ({
          rightSidebarExpanded: next ?? !s.rightSidebarExpanded,
        })),

      revealMainForNavigation: (opts) =>
        set((s) => {
          const isSheetViewport =
            opts?.closeSheet ??
            (typeof window !== "undefined" &&
              typeof window.matchMedia === "function" &&
              window.matchMedia("(max-width: 980px)").matches)
          const closeSheet = isSheetViewport && s.rightSidebarOpen
          if (!s.rightSidebarExpanded && !closeSheet) return s
          return {
            ...(s.rightSidebarExpanded ? { rightSidebarExpanded: false } : {}),
            ...(closeSheet ? { rightSidebarOpen: false } : {}),
          }
        }),

      setRightSidebarWidth: (width) =>
        set({
          rightSidebarWidth: Math.max(MIN_RIGHT_SIDEBAR_WIDTH, Math.round(width)),
        }),

      selectRightTab: (id) =>
        set((s) => {
          if (!s.rightTabs.some((tab) => tab.id === id)) return s
          return {
            rightSidebarOpen: true,
            activeRightTabId: id,
          }
        }),

      openRightTab: (tab) =>
        set((s) => ({
          rightSidebarOpen: true,
          rightTabs: upsertTab(s.rightTabs, tab),
          activeRightTabId: tab.id,
        })),

      closeRightTab: (id) =>
        set((s) => {
          const closedIds = new Set([id])
          const nextTabs = s.rightTabs.filter((tab) => tab.id !== id)
          const activeRightTabId = nextActiveTabAfterClose(
            s.rightTabs,
            closedIds,
            s.activeRightTabId,
          )
          return {
            rightTabs: nextTabs,
            activeRightTabId,
            ...(nextTabs.length === 0
              ? { rightSidebarOpen: false, rightSidebarExpanded: false }
              : {}),
          }
        }),

      closeRightTabs: (ids) =>
        set((s) => {
          if (ids.length === 0) return s
          const closedIds = new Set(ids)
          const nextTabs = s.rightTabs.filter((tab) => !closedIds.has(tab.id))
          const activeRightTabId = nextActiveTabAfterClose(
            s.rightTabs,
            closedIds,
            s.activeRightTabId,
          )
          return {
            rightTabs: nextTabs,
            activeRightTabId,
            ...(nextTabs.length === 0
              ? { rightSidebarOpen: false, rightSidebarExpanded: false }
              : {}),
          }
        }),

      closeOtherRightTabs: (id) =>
        set((s) => {
          const target = s.rightTabs.find((tab) => tab.id === id)
          if (!target) return s
          return {
            rightTabs: [target],
            activeRightTabId: target.id,
          }
        }),

      closeRightTabsToRight: (id) =>
        set((s) => {
          const index = s.rightTabs.findIndex((tab) => tab.id === id)
          if (index < 0 || index >= s.rightTabs.length - 1) return s
          const nextTabs = s.rightTabs.slice(0, index + 1)
          const activeStillPresent =
            s.activeRightTabId !== null &&
            nextTabs.some((tab) => tab.id === s.activeRightTabId)
          return {
            rightTabs: nextTabs,
            activeRightTabId: activeStillPresent ? s.activeRightTabId : id,
          }
        }),

      closeAllRightTabs: () =>
        set({
          rightTabs: [],
          activeRightTabId: null,
          rightSidebarOpen: false,
          rightSidebarExpanded: false,
        }),

      moveRightTabs: (ids, targetId) =>
        set((s) => {
          const nextTabs = reorderTabs(s.rightTabs, ids, targetId)
          return nextTabs === s.rightTabs ? s : { rightTabs: nextTabs }
        }),

      openFilesExplorer: () =>
        set((s) => {
          const tab = filesExplorerTab()
          return {
            rightSidebarOpen: true,
            rightTabs: upsertTab(s.rightTabs, tab),
            activeRightTabId: tab.id,
          }
        }),

      openFile: (input, tabMode = "kept") =>
        set((s) => {
          const tab = fileTabFromInput(input, tabMode)
          return {
            rightSidebarOpen: true,
            rightTabs: upsertTab(s.rightTabs, tab),
            activeRightTabId: tab.id,
          }
        }),

      openStoredFile: (input, tabMode = "kept") =>
        set((s) => {
          const tab = fileTabFromInput({ source: "file", ...input }, tabMode)
          return {
            rightSidebarOpen: true,
            rightTabs: upsertTab(s.rightTabs, tab),
            activeRightTabId: tab.id,
          }
        }),

      keepFile: (idOrPath) =>
        set((s) => {
          const normalized = normalizeWorkspacePath(idOrPath)
          let changed = false
          const nextTabs = s.rightTabs.map((tab) => {
            const matches =
              tab.id === idOrPath ||
              tab.id === `file:${normalized}` ||
              tab.filePath === normalized
            if (matches && tab.tabMode === "preview") {
              changed = true
              return { ...tab, tabMode: "kept" as const }
            }
            return tab
          })
          return changed ? { rightTabs: nextTabs } : s
        }),

      setTabEditing: (tabId, editing) =>
        set((s) => {
          let changed = false
          const nextTabs = s.rightTabs.map((tab) => {
            if (tab.id !== tabId || Boolean(tab.editing) === editing) return tab
            changed = true
            const { editing: _editing, ...rest } = tab
            return editing ? { ...rest, editing: true } : rest
          })
          return changed ? { rightTabs: nextTabs } : s
        }),

      navigateFolder: (surfaceId, relativePath, folderTrail, keepSource = true) =>
        set((s) => {
          if (relativePath === "") {
            const explorer = filesExplorerTab(folderTrail)
            const nextTabs = keepSource
              ? upsertTab(s.rightTabs, explorer)
              : upsertTab(
                  s.rightTabs.filter((tab) => tab.id !== surfaceId || tab.id === "files"),
                  explorer,
                )
            return {
              rightSidebarOpen: true,
              rightTabs: nextTabs,
              activeRightTabId: explorer.id,
            }
          }
          let changed = false
          const nextTabs = s.rightTabs.map((tab) => {
            if (tab.id !== surfaceId) return tab
            if (tab.folderTrail === folderTrail) return tab
            changed = true
            return { ...tab, folderTrail }
          })
          return changed ? { rightTabs: nextTabs } : s
        }),

      reconcileMovedPaths: (fromPath, toPath) =>
        set((s) => {
          const normFrom = normalizeWorkspacePath(fromPath)
          const normTo = normalizeWorkspacePath(toPath)
          if (!normFrom || !normTo || normFrom === normTo) return s

          const prefix = `${normFrom}/`
          let changed = false
          let nextActiveId = s.activeRightTabId
          const droppedOriginalIds = new Set<string>()

          const mappedTabs = s.rightTabs.map((tab) => {
            if (!tab.filePath) return tab
            const currentPath = normalizeWorkspacePath(tab.filePath)
            let updatedPath: string | null = null
            if (currentPath === normFrom) {
              updatedPath = normTo
            } else if (currentPath.startsWith(prefix)) {
              updatedPath = `${normTo}/${currentPath.slice(prefix.length)}`
            }
            if (!updatedPath) return tab
            changed = true
            const nextId = `file:${updatedPath}`
            if (nextActiveId === tab.id) {
              nextActiveId = nextId
            }
            return {
              ...tab,
              id: nextId,
              filePath: updatedPath,
              title: relativeBasename(updatedPath) || updatedPath,
            }
          })

          // A move can land a tab on an id that already exists (the destination was open,
          // or two moved tabs converge). Dedupe by id, kept mode winning over preview, and
          // remember the dropped tabs' original ids to repair the active tab below.
          const dedupedById = new Map<string, RightSidebarTab>()
          for (let i = 0; i < mappedTabs.length; i += 1) {
            const tab = mappedTabs[i]!
            const held = dedupedById.get(tab.id)
            if (!held) {
              dedupedById.set(tab.id, tab)
              continue
            }
            const winner =
              held.tabMode === "kept" && tab.tabMode !== "kept"
                ? held
                : tab.tabMode === "kept"
                  ? tab
                  : held
            dedupedById.set(tab.id, winner)
            changed = true
            if (winner === held) droppedOriginalIds.add(s.rightTabs[i]!.id)
            else {
              const heldIndex = mappedTabs.findIndex((entry) => entry.id === tab.id && entry !== tab)
              if (heldIndex >= 0) droppedOriginalIds.add(s.rightTabs[heldIndex]!.id)
            }
          }
          const nextTabs = [...dedupedById.values()]
          if (
            nextActiveId !== null &&
            nextTabs.length > 0 &&
            !nextTabs.some((tab) => tab.id === nextActiveId)
          ) {
            nextActiveId =
              nextActiveTabAfterClose(s.rightTabs, droppedOriginalIds, s.activeRightTabId) ??
              nextTabs[0]?.id ??
              null
            // The close-neighbor may itself be a dropped duplicate; fall back to a survivor.
            if (nextActiveId === null || !nextTabs.some((tab) => tab.id === nextActiveId)) {
              nextActiveId = nextTabs[0]?.id ?? null
            }
          } else if (nextActiveId !== null && nextTabs.length === 0) {
            nextActiveId = null
          }

          let pendingChanged = false
          const nextPending = new Set<string>()
          for (const p of s.pendingFilePaths) {
            const normP = normalizeWorkspacePath(p)
            if (normP === normFrom) {
              nextPending.add(normTo)
              pendingChanged = true
            } else if (normP.startsWith(prefix)) {
              nextPending.add(`${normTo}/${normP.slice(prefix.length)}`)
              pendingChanged = true
            } else {
              nextPending.add(p)
            }
          }

          if (!changed && !pendingChanged) return s
          return {
            ...(changed ? { rightTabs: nextTabs, activeRightTabId: nextActiveId } : {}),
            ...(pendingChanged ? { pendingFilePaths: nextPending } : {}),
          }
        }),

      reconcileDeletedPath: (path, recursive = false) =>
        set((s) => {
          const norm = normalizeWorkspacePath(path)
          if (!norm) return s
          const prefix = `${norm}/`
          const closedIds = new Set<string>()
          for (const tab of s.rightTabs) {
            if (tab.fileId && (tab.fileId === path || tab.id === `stored-file:${path}`)) {
              closedIds.add(tab.id)
              continue
            }
            if (!tab.filePath) continue
            const currentPath = normalizeWorkspacePath(tab.filePath)
            if (currentPath === norm || (recursive && currentPath.startsWith(prefix))) {
              closedIds.add(tab.id)
            }
          }

          let pendingChanged = false
          const nextPending = new Set<string>()
          for (const p of s.pendingFilePaths) {
            const normP = normalizeWorkspacePath(p)
            if (normP === norm || (recursive && normP.startsWith(prefix))) {
              pendingChanged = true
            } else {
              nextPending.add(p)
            }
          }

          if (closedIds.size === 0 && !pendingChanged) return s
          const nextTabs = s.rightTabs.filter((tab) => !closedIds.has(tab.id))
          const activeRightTabId = nextActiveTabAfterClose(
            s.rightTabs,
            closedIds,
            s.activeRightTabId,
          )
          return {
            ...(closedIds.size > 0
              ? {
                  rightTabs: nextTabs,
                  activeRightTabId,
                  ...(nextTabs.length === 0
                    ? { rightSidebarOpen: false, rightSidebarExpanded: false }
                    : {}),
                }
              : {}),
            ...(pendingChanged ? { pendingFilePaths: nextPending } : {}),
          }
        }),

      setFilePending: (path, pending) =>
        set((s) => {
          const norm = normalizeWorkspacePath(path)
          const has = s.pendingFilePaths.has(norm)
          if (has === pending) return s
          const next = new Set(s.pendingFilePaths)
          if (pending) {
            next.add(norm)
          } else {
            next.delete(norm)
          }
          return { pendingFilePaths: next }
        }),

      openFileTab: (input, tabMode = "kept") =>
        set((s) => {
          const tab = fileTabFromInput(input, tabMode)
          return {
            rightSidebarOpen: true,
            rightTabs: upsertTab(s.rightTabs, tab),
            activeRightTabId: tab.id,
          }
        }),

      openQuickPeek: (items, index = 0) =>
        set(() => {
          if (items.length === 0) return { quickPeek: null }
          const clamped = Math.max(0, Math.min(items.length - 1, index))
          return { quickPeek: { items, index: clamped } }
        }),

      closeQuickPeek: () => set({ quickPeek: null }),

      stepQuickPeek: (delta) =>
        set((s) => {
          if (!s.quickPeek || s.quickPeek.items.length <= 1) return s
          const len = s.quickPeek.items.length
          const nextIndex = ((s.quickPeek.index + delta) % len + len) % len
          return { quickPeek: { ...s.quickPeek, index: nextIndex } }
        }),
    }),
    {
      name: "kiko.react.workspace.v1",
      version: 1,
      partialize: partializeWorkspaceState,
      merge: mergePersistedWorkspaceState,
    },
  ),
)

