import { ArrowShrinkIcon, Cancel01Icon, FileAddIcon, FolderAddIcon, RefreshIcon, Search01Icon, UnfoldMoreIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import type {
  ContextMenuItem as TreeContextMenuItem,
  ContextMenuOpenContext as TreeContextMenuOpenContext,
} from "@pierre/trees"
import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from "@pierre/trees/react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog"
import { Button, IconButton } from "~/components/ui/button"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { toastManager } from "~/components/ui/toast"
import { isClipboardUnavailable, writeTextToClipboard } from "~/lib/clipboard"
import {
  contextMenuSourceOf,
  showContextMenu,
  type ContextMenuItem,
  type ContextMenuSource,
} from "~/lib/contextMenu"
import { downloadBackendFile } from "~/lib/backend-config"
import { cn } from "~/lib/utils"
import { useStoredFilesQuery } from "~/state/queries"
import {
  fromTreePath,
  isProtectedZoneRoot,
  isRichPreviewablePath,
  parentDirectoryOf,
  relativeBasename,
  stripTrailingSlash,
  toTreePath,
  validateEntryName,
} from "./filePath"
import {
  createFileTreeDragMentionController,
  formatTreeItemMention,
  insertMentionIntoActiveComposer,
  type TreeDragItemPayload,
} from "./fileTreeDragMention"
import {
  areAllDirectoriesExpanded,
  coalesceReentrantCalls,
  readExpandedDirectories,
  setAllDirectoriesExpanded,
  writeExpandedDirectories,
} from "./fileTreeExpansion"
import { buildFileTreePathUpdates, shouldRebuildFileTree } from "./fileTreePathReconciliation"
import {
  PIERRE_TREE_UNSAFE_CSS,
  T3_PIERRE_TREE_ICONS,
  pierreTreeStyle,
  titleClippedPierreTreeRow,
} from "./pierreTreeConfig"
import { previewKind } from "~/chat/composer/preview-kind"
import { preloadAttachmentViewer } from "./AttachmentFilePreview"
import {
  prefetchStoredFile,
  prefetchWorkspaceFile,
  warmWorkspaceFilesInBackground,
} from "./fileContentCache"
import {
  useDeleteStoredFileMutation,
  useWorkspaceDeleteMutation,
  useWorkspaceMkdirMutation,
  useWorkspaceMoveMutation,
  useWorkspaceTreeDataQuery,
  useWorkspaceWriteMutation,
} from "./workspaceRpc"

export type FileOpenTarget =
  | { readonly source: "workspace"; readonly path: string; readonly editing?: boolean }
  | {
      readonly source: "file"
      readonly fileId: string
      readonly name: string
      readonly mime?: string
      readonly size?: number
    }

export interface FileBrowserPanelProps {
  readonly currentChannelId: string | null
  readonly selectedPath: string | null
  readonly selectedPathRevealId: number
  readonly defaultOpenMode?: "preview" | "kept"
  readonly onOpenFile: (target: FileOpenTarget, tabMode?: "preview" | "kept") => void
  readonly onQuickPeek?: (target: FileOpenTarget, siblings?: readonly FileOpenTarget[]) => void
  readonly onOpenFilePreview?: (wsPath: string) => void
  readonly onRefreshSelectedFile?: () => void
  readonly onPathsMoved?: (fromPath: string, toPath: string) => void
  readonly onPathDeleted?: (path: string, recursive: boolean) => void
}

type TreeItemMeta =
  | {
      readonly source: "workspace"
      readonly wsPath: string
      readonly kind: "file" | "directory"
    }
  | {
      readonly source: "file"
      readonly fileId: string
      readonly name: string
      readonly mime?: string
      readonly size?: number
      readonly sessionId: string | null
      readonly kind: "file"
    }

type DeleteCandidate =
  | {
      readonly source: "workspace"
      readonly kind: "file" | "directory"
      readonly wsPath: string
      readonly treePath: string
      readonly name: string
      readonly descendantFileCount: number
    }
  | {
      readonly source: "file"
      readonly kind: "file"
      readonly fileId: string
      readonly treePath: string
      readonly name: string
    }

type FileContextAction =
  | "open"
  | "quick-peek"
  | "open-preview"
  | "new-file"
  | "new-folder"
  | "rename"
  | "download"
  | "copy-path"
  | "copy-mention"
  | "add-to-chat"
  | "delete"

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  return fallback
}

function isMacOs(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)
}

function isEditableEventTarget(event: {
  readonly target: EventTarget | null
  readonly nativeEvent?: Event
}): boolean {
  const path = event.nativeEvent?.composedPath?.() ?? (event.target ? [event.target] : [])
  for (const node of path) {
    if (!(node instanceof HTMLElement)) continue
    if (
      node.tagName === "INPUT" ||
      node.tagName === "TEXTAREA" ||
      node.tagName === "SELECT" ||
      node.isContentEditable
    ) {
      return true
    }
  }
  return false
}

function uniqueVirtualPath(existing: ReadonlySet<string>, folder: string, name: string): string {
  const base = folder ? `${folder}/${name}` : name
  if (!existing.has(base)) return base
  const dot = name.lastIndexOf(".")
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ""
  for (let i = 2; i < 1000; i++) {
    const candidate = folder ? `${folder}/${stem} (${i})${ext}` : `${stem} (${i})${ext}`
    if (!existing.has(candidate)) return candidate
  }
  return `${base}-${Date.now()}`
}

function uniquePlaceholderPath(
  existing: ReadonlySet<string>,
  parentDir: string,
  isFolder: boolean,
): string {
  const cleanParent = stripTrailingSlash(parentDir)
  const prefix = cleanParent ? `${cleanParent}/` : ""
  if (isFolder) {
    for (let i = 0; i < 1000; i++) {
      const name = i === 0 ? "new-folder" : `new-folder-${i + 1}`
      const rel = `${prefix}${name}`
      if (!existing.has(rel) && !existing.has(`${rel}/`)) return `${rel}/`
    }
    return `${prefix}new-folder-${Date.now()}/`
  }
  for (let i = 0; i < 1000; i++) {
    const name = i === 0 ? "untitled.md" : `untitled-${i + 1}.md`
    const rel = `${prefix}${name}`
    if (!existing.has(rel) && !existing.has(`${rel}/`)) return rel
  }
  return `${prefix}untitled-${Date.now()}.md`
}

export function FileBrowserPanel({
  currentChannelId,
  selectedPath,
  selectedPathRevealId,
  defaultOpenMode = "preview",
  onOpenFile,
  onQuickPeek,
  onOpenFilePreview,
  onRefreshSelectedFile,
  onPathsMoved,
  onPathDeleted,
}: FileBrowserPanelProps) {
  const workspaceQuery = useWorkspaceTreeDataQuery()
  const storedFilesQuery = useStoredFilesQuery()
  const writeMutation = useWorkspaceWriteMutation()
  const moveMutation = useWorkspaceMoveMutation()
  const mkdirMutation = useWorkspaceMkdirMutation()
  const deleteWorkspaceMutation = useWorkspaceDeleteMutation()
  const deleteStoredMutation = useDeleteStoredFileMutation()

  const [query, setQuery] = useState("")
  const [expandAll, setExpandAll] = useState(false)
  const [deleteCandidate, setDeleteCandidate] = useState<DeleteCandidate | null>(null)
  const [deleting, setDeleting] = useState(false)

  const defaultChannelSlug = currentChannelId || "main"
  const hoverPrefetchTimerRef = useRef<number | undefined>(undefined)

  // Warm small text files in the workspace tree into L1/L2 cache so clicks open in 0ms even on 2G/offline.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- prefetches visible small workspace files in the background after the tree loads
  useEffect(() => {
    const files = workspaceQuery.data?.files
    if (!files || files.length === 0) return
    const channelPrefix = `/workspace/channels/${defaultChannelSlug}/`
    const prioritized = [...files]
      .sort((a, b) => {
        const aInChannel = a.path.startsWith(channelPrefix) ? 0 : 1
        const bInChannel = b.path.startsWith(channelPrefix) ? 0 : 1
        if (aInChannel !== bInChannel) return aInChannel - bInChannel
        return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
      })
      .map((f) => f.path)
    warmWorkspaceFilesInBackground(prioritized, 12)
  }, [defaultChannelSlug, workspaceQuery.data?.files])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- clears pending hover prefetch timer on unmount
  useEffect(() => () => window.clearTimeout(hoverPrefetchTimerRef.current), [])

  const { treePaths, directoryPaths, metaByTreePath, existingRelPaths } = useMemo(() => {
    const meta = new Map<string, TreeItemMeta>()
    const dirSet = new Set<string>()
    const allPaths = new Set<string>()

    const ensureFolderAndAncestors = (relDir: string) => {
      const clean = stripTrailingSlash(relDir)
      if (!clean) return
      const segments = clean.split("/").filter(Boolean)
      let acc = ""
      for (const seg of segments) {
        acc = acc ? `${acc}/${seg}` : seg
        if (!dirSet.has(acc)) {
          dirSet.add(acc)
          allPaths.add(`${acc}/`)
          meta.set(acc, {
            source: "workspace",
            wsPath: fromTreePath(acc),
            kind: "directory",
          })
        }
      }
    }

    // Always surface the current channel zone and shared zone so users can drop or create into them.
    ensureFolderAndAncestors(`channels/${defaultChannelSlug}`)
    ensureFolderAndAncestors("shared")

    for (const folder of workspaceQuery.data?.folders ?? []) {
      const rel = stripTrailingSlash(toTreePath(folder.path, true))
      if (rel) ensureFolderAndAncestors(rel)
    }

    for (const file of workspaceQuery.data?.files ?? []) {
      const rel = toTreePath(file.path, false)
      if (!rel) continue
      const parent = parentDirectoryOf(rel)
      if (parent) ensureFolderAndAncestors(parent)
      allPaths.add(rel)
      meta.set(rel, {
        source: "workspace",
        wsPath: file.path,
        kind: "file",
      })
    }

    const occupiedRel = new Set<string>(meta.keys())
    for (const stored of storedFilesQuery.data ?? []) {
      const folder = stored.sessionId ? `channels/${stored.sessionId}` : "shared"
      ensureFolderAndAncestors(folder)
      const rel = uniqueVirtualPath(occupiedRel, folder, stored.name)
      occupiedRel.add(rel)
      allPaths.add(rel)
      meta.set(rel, {
        source: "file",
        fileId: stored.id,
        name: stored.name,
        mime: stored.mime,
        size: stored.size,
        sessionId: stored.sessionId ?? null,
        kind: "file",
      })
    }

    const sortedTreePaths = [...allPaths].toSorted((a, b) => a.localeCompare(b))
    const sortedDirPaths = [...dirSet].map((d) => `${d}/`).toSorted((a, b) => a.localeCompare(b))

    return {
      treePaths: sortedTreePaths,
      directoryPaths: sortedDirPaths,
      metaByTreePath: meta,
      existingRelPaths: occupiedRel,
    }
  }, [defaultChannelSlug, storedFilesQuery.data, workspaceQuery.data])

  const treePathsRef = useRef(treePaths)
  treePathsRef.current = treePaths
  const metaByTreePathRef = useRef(metaByTreePath)
  metaByTreePathRef.current = metaByTreePath
  const existingRelPathsRef = useRef(existingRelPaths)
  existingRelPathsRef.current = existingRelPaths
  const defaultOpenModeRef = useRef(defaultOpenMode)
  defaultOpenModeRef.current = defaultOpenMode
  const onOpenFileRef = useRef(onOpenFile)
  onOpenFileRef.current = onOpenFile
  const onQuickPeekRef = useRef(onQuickPeek)
  onQuickPeekRef.current = onQuickPeek
  const onOpenFilePreviewRef = useRef(onOpenFilePreview)
  onOpenFilePreviewRef.current = onOpenFilePreview
  const onPathsMovedRef = useRef(onPathsMoved)
  onPathsMovedRef.current = onPathsMoved
  const onPathDeletedRef = useRef(onPathDeleted)
  onPathDeletedRef.current = onPathDeleted

  const previousTreePathsRef = useRef<readonly string[] | null>(null)
  const syncingSelectionRef = useRef(false)
  const treeSelectionPathRef = useRef<string | null>(null)
  const prevSelectionPathsRef = useRef<readonly string[]>([])
  const lastClickOpenRef = useRef<{ readonly path: string; readonly at: number } | null>(null)
  const handledRevealRef = useRef<{ path: string; revealId: number } | null>(null)
  const followedRevealRef = useRef<string | null>(null)
  const pendingCreateRef = useRef<{ readonly tempPath: string; readonly isFolder: boolean } | null>(
    null,
  )
  const contextMenuPointerRef = useRef<{
    readonly x: number
    readonly y: number
    readonly at: number
    readonly source: ContextMenuSource
  } | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)

  const resolveDragItem = useCallback((rawTreePath: string): TreeDragItemPayload | null => {
    const rel = stripTrailingSlash(rawTreePath)
    const entry = metaByTreePathRef.current.get(rel)
    if (!entry) return null
    if (entry.source === "file") {
      return {
        source: "file",
        kind: "file",
        fileId: entry.fileId,
        name: entry.name,
        mime: entry.mime,
        size: entry.size,
      }
    }
    return {
      source: "workspace",
      kind: entry.kind,
      path: entry.wsPath,
      name: relativeBasename(entry.wsPath),
    }
  }, [])

  const openTargetForMeta = useCallback((entry: TreeItemMeta): FileOpenTarget | null => {
    if (entry.source === "file") {
      return {
        source: "file",
        fileId: entry.fileId,
        name: entry.name,
        mime: entry.mime,
        size: entry.size,
      }
    }
    if (entry.kind === "file") {
      return { source: "workspace", path: entry.wsPath }
    }
    return null
  }, [])

  const siblingTargetsForRel = useCallback(
    (rel: string): readonly FileOpenTarget[] => {
      const parent = parentDirectoryOf(rel)
      const siblings: FileOpenTarget[] = []
      for (const raw of treePathsRef.current) {
        if (raw.endsWith("/")) continue
        const key = stripTrailingSlash(raw)
        if (parentDirectoryOf(key) !== parent) continue
        const item = metaByTreePathRef.current.get(key)
        if (!item || item.kind !== "file") continue
        const target = openTargetForMeta(item)
        if (target) siblings.push(target)
      }
      return siblings
    },
    [openTargetForMeta],
  )

  const dragMentionRef = useRef(
    createFileTreeDragMentionController({
      resolveDragItem: (path) => resolveDragItem(path),
    }),
  )

  const refreshTree = useCallback(() => {
    void workspaceQuery.refetch()
    void storedFilesQuery.refetch()
    onRefreshSelectedFile?.()
  }, [onRefreshSelectedFile, storedFilesQuery, workspaceQuery])

  const handleTreeMove = useCallback(
    async (draggedPaths: readonly string[], targetDir: string) => {
      const cleanTargetDir = stripTrailingSlash(targetDir)
      if (!cleanTargetDir) return
      for (const rawPath of draggedPaths) {
        const cleanSrc = stripTrailingSlash(rawPath)
        const base = relativeBasename(cleanSrc)
        if (!base) continue
        const fromPath = fromTreePath(cleanSrc)
        const toPath = fromTreePath(`${cleanTargetDir}/${base}`)
        if (fromPath === toPath) continue
        try {
          await moveMutation.mutateAsync({ fromPath, toPath })
          onPathsMovedRef.current?.(fromPath, toPath)
        } catch (error) {
          toastManager.add({
            type: "error",
            title: `Could not move ${base}`,
            description: errorMessage(error, "Failed to move item."),
          })
          void workspaceQuery.refetch()
        }
      }
    },
    [moveMutation, workspaceQuery],
  )

  const handleInlineRename = useCallback(
    async (event: {
      readonly sourcePath: string
      readonly destinationPath: string
      readonly isFolder: boolean
    }) => {
      const pending = pendingCreateRef.current
      const destRel = stripTrailingSlash(event.destinationPath)
      const destName = relativeBasename(destRel)
      const validationError = validateEntryName(destName)
      if (validationError) {
        toastManager.add({
          type: "error",
          title: "Invalid name",
          description: validationError,
        })
        if (pending && stripTrailingSlash(pending.tempPath) === stripTrailingSlash(event.sourcePath)) {
          pendingCreateRef.current = null
        }
        void workspaceQuery.refetch()
        return
      }

      if (pending && stripTrailingSlash(pending.tempPath) === stripTrailingSlash(event.sourcePath)) {
        pendingCreateRef.current = null
        const wsPath = fromTreePath(destRel)
        try {
          if (pending.isFolder || event.isFolder) {
            await mkdirMutation.mutateAsync({ path: wsPath })
          } else {
            await writeMutation.mutateAsync({ path: wsPath, content: "" })
            onOpenFileRef.current(
              { source: "workspace", path: wsPath, editing: true },
              "kept",
            )
          }
        } catch (error) {
          toastManager.add({
            type: "error",
            title: pending.isFolder ? "Could not create folder" : "Could not create file",
            description: errorMessage(error, "Operation failed."),
          })
          void workspaceQuery.refetch()
        }
        return
      }

      const fromPath = fromTreePath(event.sourcePath)
      const toPath = fromTreePath(destRel)
      if (fromPath === toPath) return
      try {
        await moveMutation.mutateAsync({ fromPath, toPath })
        onPathsMovedRef.current?.(fromPath, toPath)
      } catch (error) {
        toastManager.add({
          type: "error",
          title: "Could not rename item",
          description: errorMessage(error, "Failed to rename item."),
        })
        void workspaceQuery.refetch()
      }
    },
    [mkdirMutation, moveMutation, workspaceQuery, writeMutation],
  )

  const requestDelete = useCallback((treePath: string) => {
    const rel = stripTrailingSlash(treePath)
    const entry = metaByTreePathRef.current.get(rel)
    if (!entry) return
    if (entry.source === "workspace" && isProtectedZoneRoot(rel)) return
    if (entry.source === "file") {
      setDeleteCandidate({
        source: "file",
        kind: "file",
        fileId: entry.fileId,
        treePath: rel,
        name: entry.name,
      })
      return
    }
    let descendantFileCount = 0
    if (entry.kind === "directory") {
      const prefix = `${rel}/`
      for (const [key, item] of metaByTreePathRef.current.entries()) {
        if (key.startsWith(prefix) && item.kind === "file" && item.source === "workspace") {
          descendantFileCount += 1
        }
      }
    }
    setDeleteCandidate({
      source: "workspace",
      kind: entry.kind,
      wsPath: entry.wsPath,
      treePath: entry.kind === "directory" ? `${rel}/` : rel,
      name: relativeBasename(entry.wsPath),
      descendantFileCount,
    })
  }, [])

  const startCreateRef = useRef<(kind: "file" | "folder", explicitParentDir?: string) => void>(
    () => {},
  )
  const showEntryContextMenuRef = useRef<
    (item: TreeContextMenuItem, context: TreeContextMenuOpenContext) => void
  >(() => {})

  const { model } = useFileTree({
    composition: {
      contextMenu: {
        triggerMode: "right-click",
        onOpen: (item, context) => {
          showEntryContextMenuRef.current(item, context)
        },
      },
    },
    dragAndDrop: {
      openOnDropDelay: 600,
      canDrag: (paths) => paths.every((path) => !isProtectedZoneRoot(path)),
      canDrop: ({ draggedPaths, target }) => {
        if (
          draggedPaths.some(
            (path) => metaByTreePathRef.current.get(stripTrailingSlash(path))?.source !== "workspace",
          )
        ) {
          return false
        }
        if (target.kind === "root") return false
        const targetDir = stripTrailingSlash(target.directoryPath ?? "")
        if (!targetDir) return false
        return draggedPaths.every((raw) => {
          const src = stripTrailingSlash(raw)
          const srcParent = parentDirectoryOf(src)
          return src !== targetDir && srcParent !== targetDir && !targetDir.startsWith(`${src}/`)
        })
      },
      onDropComplete: ({ draggedPaths, target }) => {
        const targetDir = stripTrailingSlash(target.directoryPath ?? "")
        if (!targetDir) return
        void handleTreeMove(draggedPaths, targetDir)
      },
      onDropError: (error) => {
        toastManager.add({
          type: "error",
          title: "Could not move item",
          description: error,
        })
      },
    },
    renaming: {
      canRename: ({ path }) => {
        const rel = stripTrailingSlash(path)
        if (
          pendingCreateRef.current &&
          stripTrailingSlash(pendingCreateRef.current.tempPath) === rel
        ) {
          return true
        }
        const entry = metaByTreePathRef.current.get(rel)
        return entry?.source === "workspace" && !isProtectedZoneRoot(rel)
      },
      onRename: (event) => {
        void handleInlineRename(event)
      },
      onError: (message) => {
        toastManager.add({
          type: "error",
          title: "Invalid name",
          description: message,
        })
      },
    },
    density: "compact",
    fileTreeSearchMode: "hide-non-matches",
    flattenEmptyDirectories: true,
    initialExpansion: "closed",
    icons: T3_PIERRE_TREE_ICONS,
    onSelectionChange: (selectedPaths) => {
      dragMentionRef.current.handleSelectionChange(selectedPaths)
      const prevPaths = prevSelectionPathsRef.current
      prevSelectionPathsRef.current = selectedPaths
      if (syncingSelectionRef.current) return
      if (dragMentionRef.current.isDragInProgress()) return
      const prevSet = new Set(prevPaths)
      const picked = selectedPaths.find((p) => !prevSet.has(p)) ?? selectedPaths.at(-1)
      if (!picked) return
      const rel = stripTrailingSlash(picked)
      if (
        lastClickOpenRef.current &&
        lastClickOpenRef.current.path === rel &&
        performance.now() - lastClickOpenRef.current.at < 150
      ) {
        return
      }
      const entry = metaByTreePathRef.current.get(rel)
      if (!entry) return
      const target = openTargetForMeta(entry)
      if (target) {
        treeSelectionPathRef.current = rel
        onOpenFileRef.current(target, defaultOpenModeRef.current)
      }
    },
    paths: [],
    search: false,
    onSearchChange: (value) => setQuery(value ?? ""),
    unsafeCSS: PIERRE_TREE_UNSAFE_CSS,
  })

  const expandAncestorsInModel = useCallback(
    (relDir: string) => {
      const clean = stripTrailingSlash(relDir)
      if (!clean) return
      const segments = clean.split("/").filter(Boolean)
      let acc = ""
      for (const seg of segments) {
        acc = acc ? `${acc}/${seg}` : seg
        const item = model.getItem(`${acc}/`) ?? model.getItem(acc)
        if (item && "expand" in item) item.expand()
      }
    },
    [model],
  )

  const resolveDefaultCreateParent = useCallback((): string => {
    const selected = model.getSelectedPaths().at(-1) ?? model.getFocusedPath()
    if (selected) {
      const rel = stripTrailingSlash(selected)
      const entry = metaByTreePathRef.current.get(rel)
      if (entry?.kind === "directory") return rel
      const parent = parentDirectoryOf(rel)
      if (parent) return parent
    }
    return `channels/${defaultChannelSlug}`
  }, [defaultChannelSlug, model])

  startCreateRef.current = (kind: "file" | "folder", explicitParentDir?: string) => {
    if (pendingCreateRef.current && !model.getItem(pendingCreateRef.current.tempPath)) {
      pendingCreateRef.current = null
    }
    const parentDir = stripTrailingSlash(explicitParentDir ?? resolveDefaultCreateParent())
    const isFolder = kind === "folder"
    const tempPath = uniquePlaceholderPath(existingRelPathsRef.current, parentDir, isFolder)
    expandAncestorsInModel(parentDir)
    pendingCreateRef.current = { tempPath, isFolder }
    model.add(tempPath)
    requestAnimationFrame(() => {
      model.scrollToPath(tempPath, { focus: true, offset: "nearest" })
      model.startRenaming(tempPath, { removeIfCanceled: true })
    })
  }

  showEntryContextMenuRef.current = (
    item: TreeContextMenuItem,
    context: TreeContextMenuOpenContext,
  ) => {
    const rel = stripTrailingSlash(item.path)
    const entry = metaByTreePathRef.current.get(rel)
    if (!entry) {
      context.close()
      return
    }
    const pointer = contextMenuPointerRef.current
    const pointerIsFresh = pointer !== null && performance.now() - pointer.at < 1000
    const anchorRect = context.anchorElement.getBoundingClientRect()
    const position = pointerIsFresh
      ? { x: pointer.x, y: pointer.y }
      : { x: anchorRect.left, y: anchorRect.bottom }
    const dragItem = resolveDragItem(item.path)
    const mention = dragItem ? formatTreeItemMention(dragItem) : null
    const isWorkspace = entry.source === "workspace"
    const isDir = entry.kind === "directory"
    const isZone = isProtectedZoneRoot(rel)
    const displayPath = isWorkspace ? entry.wsPath : entry.name

    const menuItems: ContextMenuItem<FileContextAction>[] = isDir
      ? [
          { id: "new-file", label: "New file", icon: "file-plus" },
          { id: "new-folder", label: "New folder", icon: "folder-plus" },
          ...(isWorkspace && !isZone
            ? [
                {
                  id: "rename" as const,
                  label: "Rename",
                  detail: "F2",
                  icon: "pencil",
                  separatorBefore: true,
                },
              ]
            : []),
          {
            id: "copy-path",
            label: "Copy path",
            icon: "copy",
            separatorBefore: isZone,
          },
          ...(mention ? [{ id: "add-to-chat" as const, label: "Add to chat", icon: "message-square-plus" }] : []),
          ...(isWorkspace && !isZone
            ? [
                {
                  id: "delete" as const,
                  label: "Delete folder",
                  icon: "trash",
                  destructive: true,
                  separatorBefore: true,
                },
              ]
            : []),
        ]
      : [
          { id: "open", label: "Open", icon: "file-text" },
          ...(onQuickPeekRef.current
            ? [{ id: "quick-peek" as const, label: "Quick peek", detail: "Space", icon: "eye" }]
            : []),
          ...(isWorkspace && onOpenFilePreviewRef.current && isRichPreviewablePath(entry.wsPath)
            ? [{ id: "open-preview" as const, label: "Open preview", icon: "eye" }]
            : []),
          ...(isWorkspace
            ? [
                {
                  id: "rename" as const,
                  label: "Rename",
                  detail: "F2",
                  icon: "pencil",
                  separatorBefore: true,
                },
              ]
            : []),
          {
            id: "download",
            label: "Download",
            icon: "download",
            separatorBefore: !isWorkspace,
          },
          { id: "copy-path", label: "Copy path", icon: "copy" },
          ...(mention
            ? [
                { id: "copy-mention" as const, label: "Copy mention", icon: "copy" },
                { id: "add-to-chat" as const, label: "Add to chat", icon: "message-square-plus" },
              ]
            : []),
          {
            id: "delete",
            label: "Delete",
            icon: "trash",
            destructive: true,
            separatorBefore: true,
          },
        ]

    context.close({ restoreFocus: false })
    void showContextMenu(menuItems, position, pointerIsFresh ? pointer.source : undefined).then(
      async (clicked) => {
        if (clicked === null) return
        switch (clicked) {
          case "open": {
            const target = openTargetForMeta(entry)
            if (target) onOpenFileRef.current(target, "kept")
            return
          }
          case "quick-peek": {
            const target = openTargetForMeta(entry)
            if (target) onQuickPeekRef.current?.(target, siblingTargetsForRel(rel))
            return
          }
          case "open-preview": {
            if (entry.source === "workspace") onOpenFilePreviewRef.current?.(entry.wsPath)
            return
          }
          case "new-file": {
            startCreateRef.current("file", rel)
            return
          }
          case "new-folder": {
            startCreateRef.current("folder", rel)
            return
          }
          case "rename": {
            requestAnimationFrame(() => {
              model.startRenaming(item.path)
            })
            return
          }
          case "download": {
            if (entry.source === "workspace") {
              downloadBackendFile(
                `/api/workspace/raw?path=${encodeURIComponent(entry.wsPath)}&download=1`,
                relativeBasename(entry.wsPath),
              )
            } else {
              downloadBackendFile(`/api/files/${encodeURIComponent(entry.fileId)}`, entry.name)
            }
            return
          }
          case "copy-path":
          case "copy-mention": {
            const value = clicked === "copy-path" ? displayPath : (mention ?? displayPath)
            try {
              await writeTextToClipboard(value)
              toastManager.add({
                type: "success",
                title: clicked === "copy-path" ? "Copied path" : "Copied mention",
              })
            } catch (error) {
              toastManager.add({
                type: "error",
                title: clicked === "copy-path" ? "Failed to copy path" : "Failed to copy mention",
                description: errorMessage(error, "Clipboard unavailable."),
              })
            }
            return
          }
          case "add-to-chat": {
            if (!dragItem) return
            const inserted = insertMentionIntoActiveComposer([dragItem], currentChannelId)
            if (!inserted) {
              if (mention) {
                try {
                  await writeTextToClipboard(mention)
                  toastManager.add({
                    type: "info",
                    title: "Copied mention",
                    description: "Open a chat composer to insert directly.",
                  })
                  return
                } catch (error) {
                  if (!isClipboardUnavailable(error)) throw error
                }
              }
              toastManager.add({
                type: "error",
                title: "Unable to add to chat",
                description: "Open a chat and try again.",
              })
            }
            return
          }
          case "delete": {
            requestDelete(item.path)
            return
          }
        }
      },
    )
  }

  const search = useFileTreeSearch(model)
  const hasNoSearchMatches = search.value.trim().length > 0 && search.matchingPaths.length === 0
  const allDirectoriesExpanded = useFileTreeSelector(model, (currentModel) =>
    areAllDirectoriesExpanded(currentModel, directoryPaths),
  )

  const toggleAllDirectories = () => {
    const nextExpanded = !(expandAll || allDirectoriesExpanded)
    setExpandAll(nextExpanded)
    setAllDirectoriesExpanded(model, directoryPaths, nextExpanded)
  }

  const focusSearch = () => {
    searchInputRef.current?.focus()
    searchInputRef.current?.select()
  }

  const closeSearch = () => {
    setQuery("")
    search.close()
  }

  const handleSearchValueChange = (value: string) => {
    setQuery(value)
    if (value.trim().length === 0) {
      search.close()
      return
    }
    search.setValue(value)
  }

  const expansionRoot = `kiko:workspace:${defaultChannelSlug}`
  const expandedPathsRef = useRef(new Set<string>())
  const [pendingExpandedPaths] = useState(() => {
    const saved = readExpandedDirectories(expansionRoot)
    if (saved.length > 0) return new Set(saved)
    return new Set([`channels/`, `channels/${defaultChannelSlug}/`, `shared/`])
  })

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- prunes and applies expanded paths on the imperative tree model
  useEffect(() => {
    const currentDirs = new Set(directoryPaths)
    for (const path of expandedPathsRef.current) {
      if (!currentDirs.has(path)) expandedPathsRef.current.delete(path)
    }
    const syncExpanded = coalesceReentrantCalls(() => {
      if (pendingCreateRef.current && !model.getItem(pendingCreateRef.current.tempPath)) {
        pendingCreateRef.current = null
      }
      if (model.isSearchOpen()) return
      let changed = false
      for (const path of directoryPaths) {
        const item = model.getItem(path)
        const restored = item?.isDirectory() && pendingExpandedPaths.delete(path)
        if (restored && item && "expand" in item) item.expand()
        if (item?.isDirectory() && "isExpanded" in item && item.isExpanded()) {
          if (!expandedPathsRef.current.has(path)) {
            expandedPathsRef.current.add(path)
            changed = true
          }
        } else {
          if (item?.isDirectory() && expandedPathsRef.current.has(path)) setExpandAll(false)
          if (expandedPathsRef.current.delete(path)) changed = true
        }
      }
      if (changed) {
        writeExpandedDirectories(expansionRoot, [
          ...expandedPathsRef.current,
          ...pendingExpandedPaths,
        ])
      }
    })
    syncExpanded()
    return model.subscribe(syncExpanded)
  }, [directoryPaths, expansionRoot, model, pendingExpandedPaths])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- applies path diffs to the imperative tree model as the workspace listing changes
  useEffect(() => {
    if (workspaceQuery.isPending && !workspaceQuery.data) return
    if (previousTreePathsRef.current === treePaths) return
    const previous = previousTreePathsRef.current
    previousTreePathsRef.current = treePaths
    if (previous === null) {
      model.resetPaths(treePaths)
      return
    }
    const updates = buildFileTreePathUpdates(previous, treePaths)
    if (shouldRebuildFileTree(previous, treePaths, updates)) {
      const activeSearch = model.isSearchOpen() ? model.getSearchValue() : null
      if (activeSearch !== null) model.closeSearch()
      model.resetPaths(treePaths, { initialExpandedPaths: [...expandedPathsRef.current] })
      if (activeSearch !== null) model.setSearch(activeSearch)
    } else if (updates.length > 0) {
      model.batch(updates)
    } else {
      return
    }
    if (followedRevealRef.current !== null) {
      model.scrollToPath(followedRevealRef.current, { focus: false, offset: "center" })
    }
  }, [model, treePaths, workspaceQuery.data, workspaceQuery.isPending])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- expands every directory on the imperative tree model when expand-all is on
  useEffect(() => {
    if (expandAll && !query.trim()) {
      setAllDirectoriesExpanded(model, directoryPaths, true)
    }
  }, [directoryPaths, expandAll, model, query])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- reveals and focuses the selected path in the imperative tree model
  useEffect(() => {
    if (!selectedPath) {
      handledRevealRef.current = null
      followedRevealRef.current = null
      return
    }
    const rel = stripTrailingSlash(toTreePath(selectedPath, false))
    const entry = metaByTreePath.get(rel)
    if (!entry) {
      handledRevealRef.current = null
      return
    }
    const revealRequest = { path: rel, revealId: selectedPathRevealId }
    if (
      handledRevealRef.current?.path === revealRequest.path &&
      handledRevealRef.current.revealId === revealRequest.revealId
    ) {
      return
    }
    const targetTreePath = entry.kind === "directory" ? `${rel}/` : rel
    const selectedItem = model.getItem(targetTreePath)
    if (!selectedItem) return

    const alreadySelected = model
      .getSelectedPaths()
      .some((p) => stripTrailingSlash(p) === rel)
    if (alreadySelected && treeSelectionPathRef.current === rel) {
      treeSelectionPathRef.current = null
      handledRevealRef.current = revealRequest
      followedRevealRef.current = null
      return
    }
    treeSelectionPathRef.current = null
    handledRevealRef.current = revealRequest

    syncingSelectionRef.current = true
    setQuery("")
    model.closeSearch()
    for (const path of model.getSelectedPaths()) {
      model.getItem(path)?.deselect()
    }
    expandAncestorsInModel(parentDirectoryOf(rel))
    if ("expand" in selectedItem) selectedItem.expand()
    selectedItem.select()
    model.scrollToPath(targetTreePath, { focus: true, offset: "center" })
    followedRevealRef.current = targetTreePath
    queueMicrotask(() => {
      syncingSelectionRef.current = false
    })
  }, [expandAncestorsInModel, metaByTreePath, model, selectedPath, selectedPathRevealId])

  const confirmDelete = async () => {
    if (!deleteCandidate || deleting) return
    setDeleting(true)
    try {
      if (deleteCandidate.source === "file") {
        await deleteStoredMutation.mutateAsync({ fileId: deleteCandidate.fileId })
        onPathDeletedRef.current?.(deleteCandidate.fileId, false)
      } else {
        const recursive = deleteCandidate.kind === "directory"
        await deleteWorkspaceMutation.mutateAsync({
          path: deleteCandidate.wsPath,
          recursive,
        })
        onPathDeletedRef.current?.(deleteCandidate.wsPath, recursive)
      }
      setDeleteCandidate(null)
    } catch (error) {
      toastManager.add({
        type: "error",
        title: `Could not delete ${deleteCandidate.name}`,
        description: errorMessage(error, "Delete failed."),
      })
    } finally {
      setDeleting(false)
    }
  }

  const stopFollowingReveal = () => {
    followedRevealRef.current = null
  }

  const isLoading = workspaceQuery.isPending && !workspaceQuery.data
  const isFetching = workspaceQuery.isFetching || storedFilesQuery.isFetching
  const loadError = workspaceQuery.error ?? storedFilesQuery.error

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-page"
      data-file-browser-panel=""
      onContextMenuCapture={(event) => {
        contextMenuPointerRef.current = {
          x: event.clientX,
          y: event.clientY,
          at: event.timeStamp,
          source: contextMenuSourceOf(event),
        }
      }}
      onContextMenu={(event) => {
        if (event.defaultPrevented) return
        const hitItemOrHeader = event.nativeEvent
          .composedPath()
          .some(
            (node) =>
              node instanceof Element &&
              (node.matches('button[data-type="item"]') || node.hasAttribute("data-surface-subheader")),
          )
        if (hitItemOrHeader) return
        event.preventDefault()
        const emptyMenuItems: ContextMenuItem<
          "new-file" | "new-folder" | "refresh" | "toggle-expand"
        >[] = [
          { id: "new-file", label: "New file", icon: "file-plus" },
          { id: "new-folder", label: "New folder", icon: "folder-plus" },
          { id: "refresh", label: "Refresh", icon: "refresh-cw", separatorBefore: true },
          ...(directoryPaths.length > 0
            ? [
                {
                  id: "toggle-expand" as const,
                  label: expandAll || allDirectoriesExpanded ? "Collapse all" : "Expand all",
                },
              ]
            : []),
        ]
        void showContextMenu(
          emptyMenuItems,
          { x: event.clientX, y: event.clientY },
          contextMenuSourceOf(event),
        ).then((action) => {
          switch (action) {
            case "new-file":
              startCreateRef.current("file", `channels/${defaultChannelSlug}`)
              break
            case "new-folder":
              startCreateRef.current("folder", `channels/${defaultChannelSlug}`)
              break
            case "refresh":
              refreshTree()
              break
            case "toggle-expand":
              toggleAllDirectories()
              break
            case null:
              break
          }
        })
      }}
      onDragStartCapture={(event) => dragMentionRef.current.handleDragStart(event.nativeEvent)}
      onDragEnd={() =>
        dragMentionRef.current.handleDragEnd((path) => model.getItem(path)?.deselect())
      }
      onWheel={stopFollowingReveal}
      onPointerDown={stopFollowingReveal}
      onTouchStart={stopFollowingReveal}
      onKeyDown={(event) => {
        stopFollowingReveal()
        const isModPressed = isMacOs() ? event.metaKey : event.ctrlKey
        if (isModPressed && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
          event.preventDefault()
          focusSearch()
          return
        }
        if (isEditableEventTarget(event)) return
        if (event.altKey || event.ctrlKey || event.metaKey) return

        if (event.key === "F2") {
          const focused = model.getFocusedPath() ?? model.getSelectedPaths().at(-1)
          if (!focused) return
          const rel = stripTrailingSlash(focused)
          const entry = metaByTreePathRef.current.get(rel)
          if (!entry || entry.source !== "workspace" || isProtectedZoneRoot(rel)) return
          event.preventDefault()
          model.startRenaming(focused)
          return
        }

        if (event.key === "Enter") {
          const focused = model.getFocusedPath() ?? model.getSelectedPaths().at(-1)
          if (!focused) return
          const rel = stripTrailingSlash(focused)
          const entry = metaByTreePathRef.current.get(rel)
          if (!entry || entry.kind !== "file") return
          const target = openTargetForMeta(entry)
          if (target) {
            event.preventDefault()
            treeSelectionPathRef.current = rel
            onOpenFileRef.current(target, "kept")
          }
          return
        }

        if (event.key === " ") {
          const focused = model.getFocusedPath() ?? model.getSelectedPaths().at(-1)
          if (!focused) return
          const rel = stripTrailingSlash(focused)
          const entry = metaByTreePathRef.current.get(rel)
          if (!entry) return
          const target = openTargetForMeta(entry)
          if (target && onQuickPeekRef.current) {
            event.preventDefault()
            onQuickPeekRef.current(target, siblingTargetsForRel(rel))
          }
          return
        }

        if (event.key === "Delete" || event.key === "Backspace") {
          const focused = model.getFocusedPath() ?? model.getSelectedPaths().at(-1)
          if (!focused) return
          const rel = stripTrailingSlash(focused)
          const entry = metaByTreePathRef.current.get(rel)
          if (!entry) return
          if (entry.source === "workspace" && isProtectedZoneRoot(rel)) return
          event.preventDefault()
          requestDelete(focused)
        }
      }}
    >
      <div
        className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-hairline bg-page px-2 in-data-[preview-panel-mode=inline]:mb-1 in-data-[preview-panel-mode=inline]:h-9 in-data-[preview-panel-mode=inline]:min-h-9 in-data-[preview-panel-mode=inline]:border-b-transparent"
        data-surface-subheader=""
      >
        <IconButton
          label={isFetching ? "Refreshing…" : "Refresh files"}
          variant="ghost-muted"
          size="icon-xs"
          onClick={refreshTree}
        >
          <AppIcon icon={RefreshIcon} className={cn("size-3.5", isFetching && "animate-spin")} />
        </IconButton>

        <div className="relative flex h-7 min-w-0 flex-1 items-center rounded bg-transparent px-1.5 transition-colors focus-within:bg-fill-field">
          <AppIcon icon={Search01Icon} className="mr-1.5 size-3.5 shrink-0 text-secondary" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            role="searchbox"
            name="workspace-files-search"
            value={search.value}
            aria-label="Search workspace files"
            placeholder="Search files"
            spellCheck={false}
            className="w-full min-w-0 bg-transparent text-caption text-primary outline-none placeholder:text-secondary"
            onChange={(event) => handleSearchValueChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) {
                return
              }
              if (search.value || event.repeat) {
                event.preventDefault()
                event.stopPropagation()
                if (search.value) closeSearch()
                return
              }
              closeSearch()
              event.currentTarget.blur()
            }}
          />
          {search.value ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={closeSearch}
              className="ml-1 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-secondary hover:bg-fill-ghost-hover hover:text-primary"
            >
              <AppIcon icon={Cancel01Icon} className="size-3" />
            </button>
          ) : null}
        </div>

        <IconButton
          label="New file"
          variant="ghost-muted"
          size="icon-xs"
          onClick={() => startCreateRef.current("file")}
        >
          <AppIcon icon={FileAddIcon} className="size-3.5" />
        </IconButton>

        <IconButton
          label="New folder"
          variant="ghost-muted"
          size="icon-xs"
          onClick={() => startCreateRef.current("folder")}
        >
          <AppIcon icon={FolderAddIcon} className="size-3.5" />
        </IconButton>

        {directoryPaths.length > 0 ? (
          <IconButton
            label={expandAll || allDirectoriesExpanded ? "Collapse all folders" : "Expand all folders"}
            variant="ghost-muted"
            size="icon-xs"
            onClick={toggleAllDirectories}
          >
            {expandAll || allDirectoriesExpanded ? (
              <AppIcon icon={ArrowShrinkIcon} className="size-3.5" />
            ) : (
              <AppIcon icon={UnfoldMoreIcon} className="size-3.5" />
            )}
          </IconButton>
        ) : null}
      </div>

      {loadError ? (
        <button
          type="button"
          onClick={refreshTree}
          className="cursor-pointer p-3 text-left text-caption leading-relaxed text-danger hover:underline"
        >
          {errorMessage(loadError, "Failed to load workspace files.")} Click to retry.
        </button>
      ) : null}

      {isLoading ? (
        <div role="status" className="px-3 py-2 text-caption text-secondary">
          Loading files…
        </div>
      ) : hasNoSearchMatches ? (
        <div role="status" className="px-3 py-4 text-caption text-secondary">
          No matching files.
        </div>
      ) : (
        <ErrorBoundary variant="panel" label="file tree">
          <FileTree
            model={model}
            aria-label="Workspace files"
            className="min-h-0 flex-1 overflow-hidden"
            onClickCapture={(event) => {
              if (
                event.defaultPrevented ||
                event.button !== 0 ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey ||
                event.altKey ||
                dragMentionRef.current.isDragInProgress()
              ) {
                return
              }
              const row = event.nativeEvent
                .composedPath()
                .find(
                  (node): node is HTMLElement =>
                    node instanceof HTMLElement && node.matches("button[data-type='item']"),
                )
              const rawPath = row?.getAttribute("data-item-path")
              if (!rawPath) return
              const rel = stripTrailingSlash(rawPath)
              const entry = metaByTreePathRef.current.get(rel)
              if (!entry || entry.kind !== "file") return
              const target = openTargetForMeta(entry)
              if (!target) return
              lastClickOpenRef.current = { path: rel, at: performance.now() }
              treeSelectionPathRef.current = rel
              onOpenFileRef.current(target, event.detail >= 2 ? "kept" : defaultOpenModeRef.current)
            }}
            style={pierreTreeStyle("dark")}
            onPointerOver={(event) => {
              titleClippedPierreTreeRow(event)
              const row = event.nativeEvent
                .composedPath()
                .find(
                  (node): node is HTMLElement =>
                    node instanceof HTMLElement && node.matches("button[data-type='item']"),
                )
              const rawPath = row?.getAttribute("data-item-path")
              if (!rawPath) return
              const rel = stripTrailingSlash(rawPath)
              const entry = metaByTreePathRef.current.get(rel)
              if (!entry || entry.kind !== "file") return
              window.clearTimeout(hoverPrefetchTimerRef.current)
              hoverPrefetchTimerRef.current = window.setTimeout(() => {
                if (entry.source === "workspace") {
                  prefetchWorkspaceFile(entry.wsPath)
                } else {
                  const kind = previewKind(entry.name, entry.mime)
                  preloadAttachmentViewer(kind)
                  // Video & audio stream natively via HTTP Range requests; avoid downloading full binaries on hover sweeps.
                  if (kind !== "video" && kind !== "audio") {
                    prefetchStoredFile(
                      entry.fileId,
                      `/api/files/${encodeURIComponent(entry.fileId)}`,
                      entry.size,
                    )
                  }
                }
              }, 60)
            }}
            onPointerLeave={() => {
              window.clearTimeout(hoverPrefetchTimerRef.current)
            }}
          />
        </ErrorBoundary>
      )}

      <AlertDialog
        open={deleteCandidate !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteCandidate(null)
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteCandidate?.kind === "directory"
                ? `Delete folder ${deleteCandidate.name}?`
                : `Delete ${deleteCandidate?.name ?? "file"}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteCandidate?.kind === "directory"
                ? deleteCandidate.descendantFileCount > 0
                  ? `This folder and all ${deleteCandidate.descendantFileCount} ${
                      deleteCandidate.descendantFileCount === 1 ? "file" : "files"
                    } inside it will be permanently deleted.`
                  : "This folder will be permanently deleted from your workspace."
                : "This file will be permanently removed from your workspace."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="secondary" disabled={deleting} />}>
              Cancel
            </AlertDialogClose>
            <Button variant="danger" disabled={deleting} onClick={() => void confirmDelete()}>
              {deleting ? "Deleting…" : "Delete"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  )
}

