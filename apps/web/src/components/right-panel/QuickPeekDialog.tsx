import { ArrowLeft01Icon, ArrowRight01Icon, Cancel01Icon, File01Icon, File02Icon, Image01Icon, LinkSquare02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useBackendQuery } from "~/state/query-atoms"
import { useEffect, useMemo } from "react"
import { AttachmentFilePreview } from "~/components/files/AttachmentFilePreview"
import { mimeForWorkspaceFilename } from "~/components/files/filePath"
import { useWorkspaceFileReadQuery } from "~/components/files/workspaceRpc"
import { Button, IconButton, buttonClass } from "~/components/ui/button"
import { Dialog, DialogClose, DialogPopup, DialogTitle } from "~/components/ui/dialog"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { backendBlob } from "~/lib/backend-config"
import { useWorkspaceStore, type RightSidebarTab } from "~/state/workspace-store"

function fileNameOf(tab: RightSidebarTab): string {
  return tab.filePath || tab.title
}

function isImageTab(tab: RightSidebarTab): boolean {
  return Boolean(tab.fileKind === "image" || tab.mime?.startsWith("image/"))
}

function TabIcon({ tab, className }: { readonly tab: RightSidebarTab; readonly className?: string }) {
  if (isImageTab(tab)) return <AppIcon icon={Image01Icon} size={24} className={className} />
  if (tab.mime?.startsWith("text/") || tab.mime === "application/pdf") {
    return <AppIcon icon={File02Icon} size={24} className={className} />
  }
  return <AppIcon icon={File01Icon} size={24} className={className} />
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  return fallback
}

function useRemoteBlobQuery(url: string | null, enabled: boolean) {
  return useBackendQuery({
    queryKey: ["quick-peek", "blob", url ?? ""],
    enabled: enabled && Boolean(url),
    queryFn: () => backendBlob(url!),
  })
}

function PeekWorkspaceFile({ tab }: { readonly tab: RightSidebarTab }) {
  const path = tab.filePath ?? null
  const readQuery = useWorkspaceFileReadQuery(path)
  const name = fileNameOf(tab)
  const mime = tab.mime ?? mimeForWorkspaceFilename(name)
  const blob = useMemo(() => {
    if (readQuery.data === undefined) return null
    return new Blob([readQuery.data.content], { type: mime })
  }, [mime, readQuery.data])

  if (readQuery.isPending && readQuery.data === undefined) {
    return <PeekStatus label={`Loading ${name}…`} />
  }
  if (readQuery.error && readQuery.data === undefined) {
    return <PeekStatus label={errorMessage(readQuery.error, `Could not read ${name}.`)} danger />
  }
  if (!blob) return null

  return (
    <AttachmentFilePreview
      name={name}
      mimeType={mime}
      sizeBytes={readQuery.data?.size ?? blob.size}
      blob={blob}
      url={`/api/workspace/raw?path=${encodeURIComponent(tab.filePath!)}`}
      origin="Workspace"
    />
  )
}

function PeekRemoteFile({ tab }: { readonly tab: RightSidebarTab }) {
  const url = tab.fileUrl ?? null
  const blobQuery = useRemoteBlobQuery(url, Boolean(url))
  const name = fileNameOf(tab)

  if (blobQuery.isPending && blobQuery.data === undefined) {
    return <PeekStatus label={`Loading ${name}…`} />
  }
  if (blobQuery.error || !blobQuery.data) {
    return (
      <PeekStatus
        label={errorMessage(blobQuery.error, `Could not load ${name}.`)}
        danger
      />
    )
  }

  return (
    <AttachmentFilePreview
      name={name}
      mimeType={tab.mime ?? (blobQuery.data.type || undefined)}
      sizeBytes={blobQuery.data.size}
      blob={blobQuery.data}
      url={url!}
      origin="File"
    />
  )
}

function PeekStatus({ label, danger }: { readonly label: string; readonly danger?: boolean }) {
  return (
    <div className="grid size-full place-items-center p-8 text-center">
      <p className={danger ? "m-0 text-body text-danger" : "m-0 text-body text-secondary"}>
        {label}
      </p>
    </div>
  )
}

/**
 * Ported from Kiko's previous `shell/PreviewDialog.tsx` (the Spacebar / "Quick peek"
 * popup) onto the T3 Code right-panel store: Base UI `Dialog`, arrow-key stepping,
 * and "Open in tab" promotion. Preview bodies reuse `AttachmentFilePreview`.
 */
export function QuickPeekDialog() {
  const quickPeek = useWorkspaceStore((s) => s.quickPeek)
  const closeQuickPeek = useWorkspaceStore((s) => s.closeQuickPeek)
  const stepQuickPeek = useWorkspaceStore((s) => s.stepQuickPeek)
  const openRightTab = useWorkspaceStore((s) => s.openRightTab)

  const items = quickPeek?.items ?? []
  const isOpen = Boolean(quickPeek && items.length > 0)
  const currentIndex = quickPeek?.index ?? 0
  const currentItem = items[currentIndex]
  const canStep = items.length > 1

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- window arrow-key listener steps through peek items while open
  useEffect(() => {
    if (!isOpen || !canStep) return
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault()
        stepQuickPeek(-1)
      } else if (event.key === "ArrowRight") {
        event.preventDefault()
        stepQuickPeek(1)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [canStep, isOpen, stepQuickPeek])

  const promoteToTab = () => {
    if (!currentItem) return
    openRightTab({ ...currentItem, tabMode: "kept" })
    closeQuickPeek()
  }

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(next) => {
        if (!next) closeQuickPeek()
      }}
    >
      <DialogPopup
        showCloseButton={false}
        className="h-[min(82dvh,720px)] w-[min(92vw,52rem)] max-w-3xl overflow-hidden p-0 max-sm:h-[min(82dvh,720px)] max-sm:w-full max-sm:max-w-none"
      >
        {currentItem ? (
          <div className="flex h-full min-h-0 flex-col">
            <header className="flex flex-none items-center gap-2 border-b border-hairline bg-surface-panel px-4 py-2.5">
              <span className="grid size-7 shrink-0 place-items-center rounded-md bg-fill-secondary text-secondary">
                <TabIcon tab={currentItem} className="size-4" />
              </span>

              <div className="flex min-w-0 flex-1 items-baseline gap-2">
                <DialogTitle className="min-w-0 truncate text-body font-header text-primary">
                  {currentItem.title}
                </DialogTitle>
                {currentItem.subtitle ? (
                  <span className="hidden shrink-0 text-caption text-muted sm:inline">
                    {currentItem.subtitle}
                  </span>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <span className="me-1 text-caption text-secondary tabular-nums">
                  {currentIndex + 1} of {items.length}
                </span>
                <IconButton
                  variant="ghost-muted"
                  size="icon-xs"
                  label="Previous item"
                  disabled={!canStep}
                  onClick={() => stepQuickPeek(-1)}
                >
                  <AppIcon icon={ArrowLeft01Icon} className="size-4" />
                </IconButton>
                <IconButton
                  variant="ghost-muted"
                  size="icon-xs"
                  label="Next item"
                  disabled={!canStep}
                  onClick={() => stepQuickPeek(1)}
                >
                  <AppIcon icon={ArrowRight01Icon} className="size-4" />
                </IconButton>
                <Button size="xs" variant="secondary" className="ms-1.5 gap-1" onClick={promoteToTab}>
                  <AppIcon icon={LinkSquare02Icon} className="size-3.5" />
                  Open in tab
                </Button>
                <DialogClose
                  aria-label="Close quick peek"
                  className={buttonClass("ghost", "icon-xs", "ms-0.5")}
                >
                  <AppIcon icon={Cancel01Icon} className="size-4" />
                </DialogClose>
              </div>
            </header>

            <div className="min-h-0 flex-1 overflow-hidden bg-page">
              <ErrorBoundary
                variant="panel"
                resetKey={currentItem?.id ?? currentItem?.filePath}
                label="preview"
              >
                {currentItem.filePath ? (
                  <PeekWorkspaceFile tab={currentItem} />
                ) : currentItem.fileUrl ? (
                  <PeekRemoteFile tab={currentItem} />
                ) : (
                  <div className="grid size-full place-items-center p-8 text-center">
                    <div className="flex flex-col items-center gap-2.5">
                      <span className="grid size-12 place-items-center rounded-xl bg-fill-secondary text-secondary shadow-card-ring">
                        <TabIcon tab={currentItem} className="size-6" />
                      </span>
                      <p className="m-0 text-body font-control text-primary">{currentItem.title}</p>
                      {currentItem.subtitle ? (
                        <p className="m-0 text-footnote text-secondary">{currentItem.subtitle}</p>
                      ) : null}
                      <Button size="sm" variant="secondary" className="mt-2" onClick={promoteToTab}>
                        Open in tab
                      </Button>
                    </div>
                  </div>
                )}
              </ErrorBoundary>
            </div>
          </div>
        ) : null}
      </DialogPopup>
    </Dialog>
  )
}

