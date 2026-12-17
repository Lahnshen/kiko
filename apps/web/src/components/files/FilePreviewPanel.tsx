import { Copy01Icon, Download01Icon, FolderTreeIcon, PencilEdit01Icon, RefreshIcon, TextWrapIcon, Tick02Icon, ViewIcon } from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { formatAttachmentSize } from "@kiko/client/chat/attachmentFormat"
import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import {
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import { Button } from "~/components/ui/button"
import { ScrollArea } from "~/components/ui/scroll-area"
import { toastManager } from "~/components/ui/toast"
import { writeTextToClipboard } from "~/lib/clipboard"
import { downloadBackendFile } from "~/lib/backend-config"
import { cn } from "~/lib/utils"
import { PackageErrorBoundary } from "~/packages/PackageErrorBoundary"
import { useAdditiveSlotEntries, usePackageSlotSnapshot } from "~/packages/slot-store"
import { useStoredFilesQuery } from "~/state/queries"
import type { WorkspaceFile } from "~/state/workspace-source"
import { previewKind } from "~/chat/composer/preview-kind"
import {
  AttachmentFilePreview,
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  preloadAttachmentViewer,
} from "./AttachmentFilePreview"
import { FileBreadcrumbs } from "./FileBreadcrumbs"
import { FileBrowserPanel, type FileOpenTarget } from "./FileBrowserPanel"
import {
  getCachedStoredBlobSync,
  getCachedStoredObjectUrl,
  getCachedWorkspaceFileSync,
  hydrateWorkspaceFileFromIdb,
  markWorkspacePathDirty,
  readStoredBlobWithCache,
  subscribeWorkspaceFileCache,
  syncWorkspaceTreeMetadata,
} from "./fileContentCache"
import { FileExplorerPane } from "./FileExplorerPane"
import {
  type FileBreadcrumbEntry,
  fromTreePath,
  mimeForWorkspaceFilename,
  parentDirectoryOf,
  relativeBasename,
  retainedBreadcrumbTrail,
  stripTrailingSlash,
  toTreePath,
} from "./filePath"
import { FileSaveCoordinator } from "./fileSaveCoordinator"
import {
  useWorkspaceFileReadQuery,
  useWorkspaceTreeDataQuery,
  useWorkspaceWriteMutation,
} from "./workspaceRpc"
import { withStorage } from "~/lib/web-storage"

const FILE_EXPLORER_OPEN_STORAGE_KEY = "kiko.fileExplorerOpen"
const AUTOSAVE_DEBOUNCE_MS = 500

export interface StoredFileTarget {
  readonly fileId: string
  readonly name: string
  readonly mime?: string
  readonly size?: number
  readonly url?: string
}

export interface FilePreviewPanelProps {
  readonly currentChannelId: string | null
  /** Canonical workspace path (e.g. "/workspace/channels/main/notes.md"), or null when viewing a stored file or root. */
  readonly filePath: string | null
  /** Uploaded/stored binary file target when viewing a file from `tock_files`. */
  readonly storedFile?: StoredFileTarget | null
  /** Retained descendant breadcrumb path after navigating up. */
  readonly folderTrail?: string
  /** The tab's edit mode, owned by the workspace store so each tab keeps its own. */
  readonly editing?: boolean
  readonly onEditingChange?: (editing: boolean) => void
  readonly onOpenFile: (target: FileOpenTarget, tabMode?: "preview" | "kept") => void
  readonly onQuickPeek?: (target: FileOpenTarget, siblings?: readonly FileOpenTarget[]) => void
  readonly onOpenFilePreview?: (wsPath: string) => void
  readonly onNavigateFolder?: (relativePath: string, folderTrail: string) => void
  readonly onKeepFile?: () => void
  readonly onPendingChange?: (filePath: string, pending: boolean) => void
  readonly onPathsMoved?: (fromPath: string, toPath: string) => void
  readonly onPathDeleted?: (path: string, recursive: boolean) => void
}

function readExplorerOpen(): boolean {
  if (typeof window === "undefined") return false
  try {
    return window.localStorage.getItem(FILE_EXPLORER_OPEN_STORAGE_KEY) === "true"
  } catch {
    return false
  }
}

function writeExplorerOpen(open: boolean): void {
  withStorage("local", (storage) => storage.setItem(FILE_EXPLORER_OPEN_STORAGE_KEY, open ? "true" : "false"))
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  return fallback
}

type FileViewerSlotComponent = ComponentType<{
  readonly sdk: NonNullable<TockSlotEntryDescriptor["sdk"]>
  readonly slot: TockSlotEntryDescriptor["slot"]
  readonly props: Readonly<Record<string, unknown>>
  readonly defaultContent?: ReactNode
}>

function normalizeExtension(ext: string): string {
  const trimmed = ext.trim().toLowerCase()
  if (trimmed === "*") return "*"
  return trimmed.startsWith(".") ? trimmed : `.${trimmed}`
}

function fileExtensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".")
  if (dot <= 0 || dot === fileName.length - 1) return ""
  return fileName.slice(dot).toLowerCase()
}

function selectFileViewer(
  entries: readonly TockSlotEntryDescriptor[],
  fileName: string,
  crashed: ReadonlyMap<string, string>,
): TockSlotEntryDescriptor | undefined {
  const ext = fileExtensionOf(fileName)
  let wildcard: TockSlotEntryDescriptor | undefined
  for (const entry of entries) {
    if (crashed.has(entry.packageId)) continue
    if (!entry.component || !entry.sdk) continue
    const single = entry.config.extension
    const list = entry.config.extensions
    const hasSingle = typeof single === "string" && single.trim().length > 0
    const hasList = Array.isArray(list)
    if (!hasSingle && !hasList) {
      wildcard ??= entry
      continue
    }
    if (hasSingle) {
      const normalized = normalizeExtension(single)
      if (normalized === "*") wildcard ??= entry
      else if (ext && normalized === ext) return entry
    }
    if (hasList) {
      for (const item of list) {
        if (typeof item !== "string" || !item.trim()) continue
        const normalized = normalizeExtension(item)
        if (normalized === "*") wildcard ??= entry
        else if (ext && normalized === ext) return entry
      }
    }
  }
  return wildcard
}

function PackageFileViewer({
  entries,
  name,
  filePath,
  mimeType,
  sizeBytes,
  blob,
  url,
  content,
  fallback,
}: {
  readonly entries: readonly TockSlotEntryDescriptor[]
  readonly name: string
  readonly filePath: string | null
  readonly mimeType: string | undefined
  readonly sizeBytes: number
  readonly blob: Blob
  readonly url: string
  readonly content?: string
  readonly fallback: ReactNode
}): ReactNode {
  const { crashed } = usePackageSlotSnapshot()
  const matched = selectFileViewer(entries, name, crashed)
  if (!matched || !matched.component || !matched.sdk) return fallback
  const ComponentFn = matched.component as FileViewerSlotComponent
  const key = `${matched.packageId}@${matched.version}:${matched.exportName}`
  return (
    <PackageErrorBoundary
      packageId={matched.packageId}
      slot="file.viewer"
      resetKey={key}
      fallback={fallback}
    >
      {createElement(ComponentFn, {
        sdk: matched.sdk,
        slot: "file.viewer",
        props: {
          name,
          filePath,
          extension: fileExtensionOf(name),
          mimeType,
          sizeBytes,
          blob,
          url,
          content,
        },
        defaultContent: fallback,
      })}
    </PackageErrorBoundary>
  )
}

export function FilePreviewPanel({
  currentChannelId,
  filePath,
  storedFile = null,
  folderTrail,
  editing: tabEditing = false,
  onEditingChange,
  onOpenFile,
  onQuickPeek,
  onOpenFilePreview,
  onNavigateFolder,
  onKeepFile,
  onPendingChange,
  onPathsMoved,
  onPathDeleted,
}: FilePreviewPanelProps) {
  const isWorkspaceFile = Boolean(filePath)
  const editing = tabEditing && isWorkspaceFile
  const fileViewerEntries = useAdditiveSlotEntries("file.viewer")
  const workspaceReadQuery = useWorkspaceFileReadQuery(filePath)
  const workspaceTreeQuery = useWorkspaceTreeDataQuery()
  const storedFilesQuery = useStoredFilesQuery()
  const writeMutation = useWorkspaceWriteMutation()

  const [explorerOpen, setExplorerOpen] = useState<boolean>(readExplorerOpen)
  const [wordWrap, setWordWrap] = useState<boolean>(false)
  const [localEdit, setLocalEdit] = useState<{ readonly path: string; readonly content: string } | null>(null)
  const [cacheTick, setCacheTick] = useState<number>(0)
  const [pendingSave, setPendingSave] = useState<boolean>(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [copied, flashCopied] = useFlash(1600)
  const [revealId, setRevealId] = useState<number>(0)
  const [revealedFolderPath, setRevealedFolderPath] = useState<string | null>(null)
  const [storedBlobState, setStoredBlobState] = useState<{ readonly fileId: string; readonly blob: Blob } | null>(null)
  const [storedErrorState, setStoredErrorState] = useState<{ readonly fileId: string; readonly message: string } | null>(null)
  const [storedReloadState, setStoredReloadState] = useState<{ readonly fileId: string; readonly tick: number } | null>(null)
  const [previewActionsSlot, setPreviewActionsSlot] = useState<HTMLDivElement | null>(null)

  // Ensure persisted workspace.list hydration also populates fileContentCache metadata for 0ms workspace hits.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- syncs persisted query hydration into the workspace file metadata index
  useEffect(() => {
    if (workspaceTreeQuery.data?.files) {
      syncWorkspaceTreeMetadata(workspaceTreeQuery.data.files)
    }
  }, [workspaceTreeQuery.data?.files])

  // Hydrate workspace file from IDB on RAM miss and re-render when cache updates for the active path.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- subscribes to L1/L2 file cache hydration for the active path
  useEffect(() => {
    if (!filePath) return
    const unsub = subscribeWorkspaceFileCache((changedPath) => {
      if (changedPath === filePath) setCacheTick((n) => n + 1)
    })
    if (!getCachedWorkspaceFileSync(filePath)) {
      void hydrateWorkspaceFileFromIdb(filePath)
    }
    return unsub
  }, [filePath])

  const cachedWorkspace = useMemo(
    () => (cacheTick >= 0 ? getCachedWorkspaceFileSync(filePath) : null),
    [cacheTick, filePath],
  )
  const effectiveWorkspaceData =
    cachedWorkspace &&
    (!workspaceReadQuery.data || cachedWorkspace.updatedAt >= workspaceReadQuery.data.updatedAt)
      ? cachedWorkspace
      : (workspaceReadQuery.data ?? cachedWorkspace ?? undefined)
  const draft =
    (localEdit && localEdit.path === filePath ? localEdit.content : undefined) ??
    effectiveWorkspaceData?.content ??
    ""

  const coordinatorRef = useRef<FileSaveCoordinator | null>(null)
  const activeFilePathRef = useRef<string | null>(filePath)
  activeFilePathRef.current = filePath
  const onPendingChangeRef = useRef(onPendingChange)
  onPendingChangeRef.current = onPendingChange
  const onKeepFileRef = useRef(onKeepFile)
  onKeepFileRef.current = onKeepFile
  const writeMutateRef = useRef(writeMutation.mutateAsync)
  writeMutateRef.current = writeMutation.mutateAsync

  // Dispose & flush the previous file's FileSaveCoordinator when switching files or unmounting.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- owns the file's autosave coordinator, flushing and disposing it when the file changes
  useEffect(() => {
    setRevealedFolderPath(null)
    setSaveError(null)
    setPendingSave(false)

    if (!filePath) {
      coordinatorRef.current = null
      return
    }

    const currentPath = filePath
    let lastPersistedContent: string | null = null
    const coordinator = new FileSaveCoordinator<unknown, unknown>({
      debounceMs: AUTOSAVE_DEBOUNCE_MS,
      persist: async (contents) => {
        try {
          const entry = await writeMutateRef.current({ path: currentPath, content: contents })
          lastPersistedContent = contents
          return { ok: true, value: entry }
        } catch (error) {
          return { ok: false, error }
        }
      },
      onPendingChange: (pending) => {
        if (activeFilePathRef.current === currentPath) {
          setPendingSave(pending)
        }
        onPendingChangeRef.current?.(currentPath, pending)
      },
      onConfirmed: () => {
        if (activeFilePathRef.current === currentPath) {
          setSaveError(null)
          setLocalEdit((prev) =>
            prev && prev.path === currentPath && prev.content === lastPersistedContent ? null : prev,
          )
        }
        return true
      },
      onFailed: (result) => {
        const msg = errorMessage(result.error, "Failed to save file.")
        if (activeFilePathRef.current === currentPath) {
          setSaveError(msg)
        }
        toastManager.add({
          type: "error",
          title: `Failed to save ${relativeBasename(currentPath)}`,
          description: msg,
        })
      },
    })
    coordinatorRef.current = coordinator

    return () => {
      coordinator.dispose()
      if (coordinatorRef.current === coordinator) {
        coordinatorRef.current = null
      }
    }
  }, [filePath])

  // Stream media files (video, audio, image) directly via HTTP Range / Cache API on frame 0 without blocking on
  // a full-file JS ArrayBuffer download; only fetch blobs in JS for formats that parse buffers (PDF, Office, Zip, text).
  const storedFileId = storedFile?.fileId ?? null
  const storedReloadTick =
    storedFileId && storedReloadState?.fileId === storedFileId ? storedReloadState.tick : 0
  const storedBaseUrl = storedFile
    ? storedFile.url ?? `/api/files/${encodeURIComponent(storedFile.fileId)}`
    : null
  const storedKind = storedFile ? previewKind(storedFile.name, storedFile.mime) : null
  const isStreamableStoredMedia =
    storedKind === "video" || storedKind === "audio" || storedKind === "image"
  const cachedStoredBlob = !filePath && storedFileId ? getCachedStoredBlobSync(storedFileId) : null
  const storedBlob =
    (storedBlobState && storedBlobState.fileId === storedFileId ? storedBlobState.blob : null) ??
    cachedStoredBlob
  const storedError =
    storedFileId && storedErrorState?.fileId === storedFileId ? storedErrorState.message : null
  const storedUrl = useMemo(() => {
    if (!storedBaseUrl) return null
    if (storedFileId && storedBlob && isStreamableStoredMedia && storedReloadTick === 0) {
      return getCachedStoredObjectUrl(storedFileId, storedBlob) ?? storedBaseUrl
    }
    if (storedReloadTick > 0) {
      const sep = storedBaseUrl.includes("?") ? "&" : "?"
      return `${storedBaseUrl}${sep}r=${storedReloadTick}`
    }
    return storedBaseUrl
  }, [isStreamableStoredMedia, storedBaseUrl, storedBlob, storedFileId, storedReloadTick])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- downloads non-streaming stored file blobs on cache miss or manual reload, aborting on change
  useEffect(() => {
    if (!storedFileId || !storedBaseUrl || filePath) {
      return
    }
    if (storedKind) {
      preloadAttachmentViewer(storedKind)
    }
    if (isStreamableStoredMedia) {
      return
    }
    const forceNetwork = storedReloadTick > 0
    const syncHit = !forceNetwork ? getCachedStoredBlobSync(storedFileId) : null
    if (syncHit) {
      setStoredBlobState({ fileId: storedFileId, blob: syncHit })
      setStoredErrorState(null)
      return
    }
    const controller = new AbortController()
    setStoredErrorState((prev) => (prev?.fileId === storedFileId ? null : prev))
    void readStoredBlobWithCache(storedFileId, storedBaseUrl, controller.signal, { forceNetwork })
      .then((blob) => {
        if (controller.signal.aborted) return
        setStoredBlobState({ fileId: storedFileId, blob })
        setStoredErrorState(null)
      })
      .catch((error) => {
        if (controller.signal.aborted) return
        setStoredErrorState({
          fileId: storedFileId,
          message: errorMessage(error, "Could not load file."),
        })
      })
    return () => controller.abort()
  }, [filePath, isStreamableStoredMedia, storedBaseUrl, storedFileId, storedKind, storedReloadTick])


  const { breadcrumbEntries, storedByTreePath, storedRelativePath } = useMemo(() => {
    const map = new Map<string, FileBreadcrumbEntry>()
    const storedMap = new Map<string, WorkspaceFile>()
    const addAncestors = (relDir: string) => {
      const clean = stripTrailingSlash(relDir)
      if (!clean) return
      const parts = clean.split("/").filter(Boolean)
      let acc = ""
      for (const part of parts) {
        acc = acc ? `${acc}/${part}` : part
        if (!map.has(acc)) map.set(acc, { path: acc, kind: "directory" })
      }
    }
    for (const folder of workspaceTreeQuery.data?.folders ?? []) {
      addAncestors(toTreePath(folder.path, true))
    }
    for (const file of workspaceTreeQuery.data?.files ?? []) {
      const rel = toTreePath(file.path, false)
      if (!rel) continue
      addAncestors(parentDirectoryOf(rel))
      map.set(rel, { path: rel, kind: "file" })
    }
    let activeStoredPath = ""
    for (const stored of storedFilesQuery.data ?? []) {
      const folder = stored.sessionId ? `channels/${stored.sessionId}` : "shared"
      const baseRel = `${folder}/${stored.name}`
      // Unique virtual path disambiguation: a stored file whose
      // folder/name collides with a workspace path (or another stored
      // file) gets a ~stored/<id> segment so its breadcrumb entry never
      // resolves to the workspace file (or vice versa).
      const rel = map.has(baseRel) ? `${folder}/~stored/${stored.id}/${stored.name}` : baseRel
      addAncestors(parentDirectoryOf(rel))
      if (!map.has(rel)) {
        map.set(rel, { path: rel, kind: "file" })
      }
      storedMap.set(rel, stored)
      if (storedFile && stored.id === storedFile.fileId) {
        activeStoredPath = rel
      }
    }
    if (storedFile && !activeStoredPath) {
      const baseRel = `shared/${storedFile.name}`
      activeStoredPath = map.has(baseRel)
        ? `shared/~stored/${storedFile.fileId}/${storedFile.name}`
        : baseRel
      addAncestors(parentDirectoryOf(activeStoredPath))
      if (!map.has(activeStoredPath)) {
        map.set(activeStoredPath, { path: activeStoredPath, kind: "file" })
      }
      storedMap.set(activeStoredPath, {
        id: storedFile.fileId,
        kind: "other",
        name: storedFile.name,
        meta: "",
        sessionId: null,
        mime: storedFile.mime ?? "",
        size: storedFile.size ?? 0,
      })
    }
    return {
      breadcrumbEntries: [...map.values()],
      storedByTreePath: storedMap,
      storedRelativePath: activeStoredPath,
    }
  }, [storedFile, storedFilesQuery.data, workspaceTreeQuery.data])

  const relativePath = filePath
    ? stripTrailingSlash(toTreePath(filePath, false))
    : storedRelativePath
  const resolvedTrail = retainedBreadcrumbTrail(folderTrail, relativePath)
  const fileName = filePath
    ? relativeBasename(filePath)
    : storedFile?.name ?? "Workspace"
  const workspaceMime = useMemo(() => mimeForWorkspaceFilename(fileName), [fileName])
  const workspaceRawUrl = filePath
    ? `/api/workspace/raw?path=${encodeURIComponent(filePath)}`
    : ""

  const workspaceBlob = useMemo(() => {
    if (!filePath || effectiveWorkspaceData === undefined) return null
    return new Blob([draft], { type: workspaceMime })
  }, [draft, effectiveWorkspaceData, filePath, workspaceMime])

  const toggleExplorer = () => {
    setExplorerOpen((prev) => {
      const next = !prev
      writeExplorerOpen(next)
      if (next) setRevealId((id) => id + 1)
      return next
    })
  }

  const handleDraftChange = (nextValue: string) => {
    if (filePath) setLocalEdit({ path: filePath, content: nextValue })
    onKeepFileRef.current?.()
    coordinatorRef.current?.change(nextValue)
  }

  const handleToggleEdit = () => {
    if (!filePath) return
    if (editing) {
      coordinatorRef.current?.flush()
      onEditingChange?.(false)
    } else {
      onKeepFileRef.current?.()
      onEditingChange?.(true)
    }
  }

  const handleCopyContents = () => {
    if (!filePath) return
    void writeTextToClipboard(draft, {
      target: fileName,
      unavailable: "Clipboard API is unavailable.",
      failure: `Couldn't copy ${fileName}.`,
    }).then(
      () => {
        flashCopied(true)
      },
      (error) => {
        toastManager.add({
          type: "error",
          title: `Failed to copy ${fileName}`,
          description: errorMessage(error, "Clipboard unavailable."),
        })
      },
    )
  }

  const handleDownload = () => {
    if (filePath) {
      downloadBackendFile(
        `/api/workspace/raw?path=${encodeURIComponent(filePath)}&download=1`,
        fileName,
      )
      return
    }
    if (storedFile && storedUrl) {
      downloadBackendFile(storedUrl, storedFile.name)
    }
  }

  const handleRefresh = useCallback(() => {
    if (filePath) {
      markWorkspacePathDirty(filePath)
      void workspaceReadQuery.refetch()
    } else if (storedFile) {
      setStoredReloadState((prev) => ({
        fileId: storedFile.fileId,
        tick: prev?.fileId === storedFile.fileId ? prev.tick + 1 : 1,
      }))
    }
  }, [filePath, storedFile, workspaceReadQuery])

  const hasTarget = Boolean(filePath || storedFile)
  const storedDisplaySize = storedFile ? (storedFile.size ?? storedBlob?.size ?? 0) : 0

  return (
    <div
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-page"
      data-file-preview-panel=""
    >
      {hasTarget ? (
        <div className={FILE_SURFACE_SUBHEADER_CLASS} data-surface-subheader="">
          <ScrollArea
            hideScrollbars
            scrollFade
            className="min-w-0 flex-1"
            contentClassName="h-full"
            data-file-breadcrumbs=""
          >
            <div className="flex h-full w-max min-w-full items-center text-caption">
              <FileBreadcrumbs
                rootLabel="workspace"
                relativePath={relativePath}
                trail={resolvedTrail}
                entries={breadcrumbEntries}
                onNavigateFolder={(nextRel) => {
                  if (nextRel === "") {
                    onNavigateFolder?.("", resolvedTrail)
                    return
                  }
                  onNavigateFolder?.(nextRel, resolvedTrail)
                  setRevealedFolderPath(fromTreePath(nextRel))
                  if (!explorerOpen) {
                    setExplorerOpen(true)
                    writeExplorerOpen(true)
                  }
                  setRevealId((id) => id + 1)
                }}
                onOpenFile={(nextRel) => {
                  const stored = storedByTreePath.get(nextRel)
                  if (stored) {
                    onOpenFile(
                      {
                        source: "file",
                        fileId: stored.id,
                        name: stored.name,
                        mime: stored.mime,
                        size: stored.size,
                      },
                      "kept",
                    )
                    return
                  }
                  onOpenFile({ source: "workspace", path: fromTreePath(nextRel) }, "kept")
                }}
              />
              {!filePath && storedDisplaySize > 0 ? (
                <span className="ms-2 shrink-0 text-secondary tabular-nums">
                  {formatAttachmentSize(storedDisplaySize)}
                </span>
              ) : null}
            </div>
          </ScrollArea>

          {isWorkspaceFile && pendingSave ? (
            <span
              className="shrink-0 text-2xs text-secondary"
              role="status"
              aria-live="polite"
            >
              Saving…
            </span>
          ) : null}
          {isWorkspaceFile && saveError ? (
            <button
              type="button"
              onClick={() => coordinatorRef.current?.flush()}
              className="shrink-0 cursor-pointer text-2xs text-danger hover:underline"
            >
              Save failed · Retry
            </button>
          ) : null}

          {isWorkspaceFile && workspaceReadQuery.data !== undefined && !workspaceReadQuery.isError ? (
            <Button
              type="button"
              variant={editing ? "secondary" : "ghost-muted"}
              size="xs"
              onClick={handleToggleEdit}
              className="h-7 shrink-0 px-2 text-caption"
            >
              {editing ? (
                <>
                  <AppIcon icon={ViewIcon} className="size-3.5" />
                  <span>Done</span>
                </>
              ) : (
                <>
                  <AppIcon icon={PencilEdit01Icon} className="size-3.5" />
                  <span>Edit</span>
                </>
              )}
            </Button>
          ) : null}

          {editing ? (
            <>
              <FileSurfaceAction
                label={wordWrap ? "Disable word wrap" : "Enable word wrap"}
                pressed={wordWrap}
                onPress={() => setWordWrap((prev) => !prev)}
              >
                <AppIcon icon={TextWrapIcon} className="size-3.5" />
              </FileSurfaceAction>
              <FileSurfaceAction
                label={copied ? "Copied" : "Copy contents"}
                onPress={handleCopyContents}
              >
                {copied ? <AppIcon icon={Tick02Icon} className="size-3.5 text-success" /> : <AppIcon icon={Copy01Icon} className="size-3.5" />}
              </FileSurfaceAction>
              <FileSurfaceAction label="Save file" onPress={handleDownload}>
                <AppIcon icon={Download01Icon} className="size-3.5" />
              </FileSurfaceAction>
            </>
          ) : (
            <div ref={setPreviewActionsSlot} className="contents" />
          )}

          <FileSurfaceAction
            label={explorerOpen ? "Hide file explorer" : "Show file explorer"}
            pressed={explorerOpen}
            onPress={toggleExplorer}
          >
            <AppIcon icon={FolderTreeIcon} className="size-3.5" />
          </FileSurfaceAction>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div
          className={cn(
            "min-w-0 flex-1 flex-col overflow-hidden",
            hasTarget ? "flex" : "hidden",
          )}
        >
          {filePath ? (
            workspaceReadQuery.isPending && effectiveWorkspaceData === undefined ? (
              <div className="flex flex-1 items-center justify-center p-6 text-caption text-secondary">
                Loading {fileName}…
              </div>
            ) : workspaceReadQuery.error && effectiveWorkspaceData === undefined ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="text-body text-danger">
                  {errorMessage(workspaceReadQuery.error, `Could not read ${fileName}.`)}
                </p>
                <Button variant="secondary" size="sm" onClick={handleRefresh}>
                  <AppIcon icon={RefreshIcon} className="size-3.5" />
                  <span>Retry</span>
                </Button>
              </div>
            ) : editing ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-page">
                <textarea
                  value={draft}
                  aria-label={`Edit ${fileName}`}
                  spellCheck={false}
                  onChange={(event) => handleDraftChange(event.target.value)}
                  onKeyDown={(event) => {
                    const isMod = event.metaKey || event.ctrlKey
                    if (isMod && event.key.toLowerCase() === "s") {
                      event.preventDefault()
                      coordinatorRef.current?.flush()
                      return
                    }
                    if (event.key === "Tab" && !event.shiftKey && !event.altKey && !isMod) {
                      event.preventDefault()
                      const target = event.currentTarget
                      const start = target.selectionStart
                      const end = target.selectionEnd
                      const next = `${draft.slice(0, start)}  ${draft.slice(end)}`
                      handleDraftChange(next)
                      requestAnimationFrame(() => {
                        target.selectionStart = start + 2
                        target.selectionEnd = start + 2
                      })
                    }
                  }}
                  className={cn(
                    "min-h-0 flex-1 resize-none bg-page px-3 py-2 font-mono text-code leading-5 text-primary outline-none tk-scroll",
                    wordWrap ? "whitespace-pre-wrap break-words" : "whitespace-pre overflow-x-auto",
                  )}
                />
              </div>
            ) : workspaceBlob ? (
              fileViewerEntries.length === 0 ? (
                <AttachmentFilePreview
                  name={fileName}
                  mimeType={workspaceMime}
                  sizeBytes={effectiveWorkspaceData?.size ?? workspaceBlob.size}
                  blob={workspaceBlob}
                  textContent={draft}
                  url={workspaceRawUrl}
                  actionsTarget={previewActionsSlot}
                  wordWrap={wordWrap}
                  onWordWrapChange={setWordWrap}
                />
              ) : (
                <PackageFileViewer
                  entries={fileViewerEntries}
                  name={fileName}
                  filePath={filePath}
                  mimeType={workspaceMime}
                  sizeBytes={effectiveWorkspaceData?.size ?? workspaceBlob.size}
                  blob={workspaceBlob}
                  url={workspaceRawUrl}
                  content={draft}
                  fallback={
                    <AttachmentFilePreview
                      name={fileName}
                      mimeType={workspaceMime}
                      sizeBytes={effectiveWorkspaceData?.size ?? workspaceBlob.size}
                      blob={workspaceBlob}
                      textContent={draft}
                      url={workspaceRawUrl}
                      actionsTarget={previewActionsSlot}
                      wordWrap={wordWrap}
                      onWordWrapChange={setWordWrap}
                    />
                  }
                />
              )
            ) : null
          ) : storedFile ? (
            !isStreamableStoredMedia && storedError && !storedBlob ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="text-body text-danger">
                  {storedError}
                </p>
                <Button variant="secondary" size="sm" onClick={handleRefresh}>
                  <AppIcon icon={RefreshIcon} className="size-3.5" />
                  <span>Retry</span>
                </Button>
              </div>
            ) : !isStreamableStoredMedia && !storedBlob ? (
              <div className="flex flex-1 items-center justify-center p-6 text-caption text-secondary">
                Loading {storedFile.name}…
              </div>
            ) : fileViewerEntries.length === 0 || !storedBlob ? (
              <AttachmentFilePreview
                name={storedFile.name}
                mimeType={storedFile.mime}
                sizeBytes={storedFile.size ?? storedBlob?.size}
                blob={storedBlob}
                url={storedUrl!}
                actionsTarget={previewActionsSlot}
                wordWrap={wordWrap}
                onWordWrapChange={setWordWrap}
              />
            ) : (
              <PackageFileViewer
                entries={fileViewerEntries}
                name={storedFile.name}
                filePath={null}
                mimeType={storedFile.mime}
                sizeBytes={storedFile.size ?? storedBlob.size}
                blob={storedBlob}
                url={storedUrl!}
                fallback={
                  <AttachmentFilePreview
                    name={storedFile.name}
                    mimeType={storedFile.mime}
                    sizeBytes={storedFile.size ?? storedBlob.size}
                    blob={storedBlob}
                    url={storedUrl!}
                    actionsTarget={previewActionsSlot}
                    wordWrap={wordWrap}
                    onWordWrapChange={setWordWrap}
                  />
                }
              />
            )
          ) : null}
        </div>

        <div
          className={!hasTarget || explorerOpen ? "contents" : "hidden"}
          hidden={hasTarget && !explorerOpen}
          inert={hasTarget && !explorerOpen}
        >
          <FileExplorerPane resizable={hasTarget}>
            <FileBrowserPanel
              currentChannelId={currentChannelId}
              selectedPath={revealedFolderPath ?? filePath ?? storedRelativePath}
              selectedPathRevealId={revealId}
              defaultOpenMode={hasTarget ? "preview" : "kept"}
              onOpenFile={onOpenFile}
              onQuickPeek={onQuickPeek}
              onOpenFilePreview={onOpenFilePreview}
              onRefreshSelectedFile={handleRefresh}
              onPathsMoved={onPathsMoved}
              onPathDeleted={onPathDeleted}
            />
          </FileExplorerPane>
        </div>
      </div>
    </div>
  )
}

