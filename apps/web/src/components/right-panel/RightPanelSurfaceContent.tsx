import { Suspense, useMemo } from "react"
import type { FileOpenTarget } from "~/components/files/FileBrowserPanel"
import type { StoredFileTarget } from "~/components/files/FilePreviewPanel"
import { relativeBasename } from "~/components/files/filePath"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { lazyChunk } from "~/lib/chunkReloadGuard"
import {
  useWorkspaceStore,
  type FileTabMode,
  type RightSidebarTab,
} from "~/state/workspace-store"

const LazyFilePreviewPanel = lazyChunk(() =>
  import("~/components/files/FilePreviewPanel").then((m) => ({ default: m.FilePreviewPanel })),
)

export interface RightPanelSurfaceContentProps {
  readonly tab: RightSidebarTab | null
  readonly currentChannelId: string | null
}

function quickPeekTabFromTarget(target: FileOpenTarget): RightSidebarTab {
  if (target.source === "workspace") {
    return {
      id: `file:${target.path}`,
      kind: "file",
      title: relativeBasename(target.path) || target.path,
      filePath: target.path,
      tabMode: "kept",
    }
  }
  return {
    id: `stored-file:${target.fileId}`,
    kind: "file",
    title: target.name,
    fileId: target.fileId,
    fileUrl: `/api/files/${encodeURIComponent(target.fileId)}`,
    ...(target.mime !== undefined ? { mime: target.mime } : {}),
    ...(target.size !== undefined ? { size: target.size } : {}),
    tabMode: "kept",
  }
}

export function RightPanelSurfaceContent({
  tab,
  currentChannelId,
}: RightPanelSurfaceContentProps) {
  const openFile = useWorkspaceStore((s) => s.openFile)
  const openQuickPeek = useWorkspaceStore((s) => s.openQuickPeek)
  const keepFile = useWorkspaceStore((s) => s.keepFile)
  const setTabEditing = useWorkspaceStore((s) => s.setTabEditing)
  const navigateFolder = useWorkspaceStore((s) => s.navigateFolder)
  const setFilePending = useWorkspaceStore((s) => s.setFilePending)
  const reconcileMovedPaths = useWorkspaceStore((s) => s.reconcileMovedPaths)
  const reconcileDeletedPath = useWorkspaceStore((s) => s.reconcileDeletedPath)

  // Memoize on primitive fields so parent re-renders don't hand
  // FilePreviewPanel a fresh object identity each time (which would abort
  // and restart its stored-file download effect).
  const storedFileId = tab?.kind === "file" && !tab.filePath ? tab.fileId : undefined
  const storedFileName = tab?.kind === "file" && !tab.filePath ? tab.title : undefined
  const storedFileMime = tab?.kind === "file" && !tab.filePath ? tab.mime : undefined
  const storedFileSize = tab?.kind === "file" && !tab.filePath ? tab.size : undefined
  const storedFileUrl = tab?.kind === "file" && !tab.filePath ? tab.fileUrl : undefined
  const storedFile = useMemo<StoredFileTarget | null>(
    () =>
      storedFileId
        ? {
            fileId: storedFileId,
            name: storedFileName ?? "",
            ...(storedFileMime !== undefined ? { mime: storedFileMime } : {}),
            ...(storedFileSize !== undefined ? { size: storedFileSize } : {}),
            ...(storedFileUrl !== undefined ? { url: storedFileUrl } : {}),
          }
        : null,
    [storedFileId, storedFileName, storedFileMime, storedFileSize, storedFileUrl],
  )

  if (tab === null) return null

  switch (tab.kind) {
    case "files":
    case "file": {
      const filePath = tab.kind === "file" ? (tab.filePath ?? null) : null

      const handleOpenFile = (target: FileOpenTarget, tabMode?: FileTabMode) => {
        openFile(target, tabMode ?? "kept")
      }

      const handleQuickPeek = (
        target: FileOpenTarget,
        siblings?: readonly FileOpenTarget[],
      ) => {
        if (siblings && siblings.length > 0) {
          const items = siblings.map(quickPeekTabFromTarget)
          const targetTab = quickPeekTabFromTarget(target)
          const index = items.findIndex((item) => item.id === targetTab.id)
          if (index >= 0) {
            openQuickPeek(items, index)
            return
          }
        }
        openQuickPeek([quickPeekTabFromTarget(target)], 0)
      }

      const handleOpenFilePreview = (wsPath: string) => {
        openFile({ source: "workspace", path: wsPath }, "kept")
      }

      return (
        <ErrorBoundary variant="panel" resetKey={tab.id} label="file preview">
          <Suspense
            fallback={<div className="min-h-0 flex-1" aria-busy="true" aria-label="Loading file preview" />}
          >
            <LazyFilePreviewPanel
              key={storedFile ? `stored-file:${storedFile.fileId}` : "workspace-files"}
              currentChannelId={currentChannelId}
              filePath={filePath}
              storedFile={storedFile}
              folderTrail={tab.folderTrail}
              editing={tab.editing ?? false}
              onEditingChange={(editing) => setTabEditing(tab.id, editing)}
              onOpenFile={handleOpenFile}
              onQuickPeek={handleQuickPeek}
              onOpenFilePreview={handleOpenFilePreview}
              onNavigateFolder={(relativePath, trail) => {
                navigateFolder(tab.id, relativePath, trail, true)
              }}
              onKeepFile={() => {
                if (tab.kind === "file") keepFile(tab.id)
              }}
              onPendingChange={(path, pending) => {
                setFilePending(path, pending)
              }}
              onPathsMoved={reconcileMovedPaths}
              onPathDeleted={reconcileDeletedPath}
            />
          </Suspense>
        </ErrorBoundary>
      )
    }
  }
}
