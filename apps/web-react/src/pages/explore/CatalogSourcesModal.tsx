import {
  Alert02Icon,
  Delete02Icon,
  PlusSignIcon,
  PowerServiceIcon,
  RefreshIcon,
} from "@hugeicons/core-free-icons"
import { type ReactElement, useState } from "react"
import { Badge, Switch } from "~/components/ui/controls"
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog"
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "~/components/ui/menu"
import { toast } from "~/components/ui/toast"
import { AppIcon, MoreDotsIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"
import {
  useCatalogRefreshMutation,
  useCatalogSourceRemoveMutation,
  useCatalogSourceToggleMutation,
  useCatalogSourcesQuery,
} from "~/state/queries"
import {
  ICON_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
  formatRelativeTime,
} from "./explore-shared"

export interface CatalogSourcesModalProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onAddMarketplace?: () => void
}

export function CatalogSourcesModal({
  open,
  onOpenChange,
  onAddMarketplace,
}: CatalogSourcesModalProps): ReactElement {
  const {
    data: sources = [],
    isLoading,
    isError,
    error,
    refetch,
  } = useCatalogSourcesQuery()
  const toggleSource = useCatalogSourceToggleMutation()
  const removeSource = useCatalogSourceRemoveMutation()
  const refreshCatalog = useCatalogRefreshMutation()
  const [refreshingId, setRefreshingId] = useState<string | null>(null)

  const handleRefresh = async (sourceId?: string) => {
    setRefreshingId(sourceId ?? "__all__")
    try {
      await refreshCatalog.mutateAsync(sourceId ? { sourceId } : {})
      toast.success(sourceId ? "Source refreshed" : "All catalogs refreshed")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Refresh failed")
    } finally {
      setRefreshingId(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-h-[calc(100dvh-2rem)] max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="font-title text-title font-normal">
            Catalog sources
          </DialogTitle>
          <DialogDescription>
            Where Explore gets its apps, skills and plugins.
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          {isLoading ? (
            <p className="py-6 text-footnote text-muted">Loading sources…</p>
          ) : isError ? (
            <div className="py-6">
              <p className="m-0 text-footnote text-primary">
                {error instanceof Error ? error.message : "Failed to load catalog sources."}
              </p>
              <button
                type="button"
                onClick={() => void refetch()}
                className={cn(SECONDARY_PILL_BUTTON_CLASS, "mt-3")}
              >
                Retry
              </button>
            </div>
          ) : sources.length === 0 ? (
            <p className="py-6 text-body text-muted">
              No catalog sources added yet. Add a GitHub repository, MCP registry or manifest URL.
            </p>
          ) : (
            <div>
              {sources.map((src) => {
                const isRefreshingThis = refreshingId === src.id
                const warnings = typeof src.warningCount === "number" ? src.warningCount : 0
                const metaParts: string[] = [src.url]
                if (typeof src.itemCount === "number" && src.itemCount > 0) {
                  metaParts.push(`${src.itemCount} ${src.itemCount === 1 ? "item" : "items"}`)
                }
                if (src.fetchedAt) metaParts.push(`synced ${formatRelativeTime(src.fetchedAt)}`)
                if (!src.enabled) metaParts.push("disabled")

                return (
                  <div
                    key={src.id}
                    className={cn(
                      "flex items-center gap-3 border-t border-hairline py-2.5",
                      !src.enabled && "opacity-60",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-body font-normal text-primary">{src.label}</span>
                        {src.lastError ? (
                          <Badge variant="danger" title={src.lastError}>
                            <AppIcon icon={Alert02Icon} className="size-3" />
                            <span>Error</span>
                          </Badge>
                        ) : warnings > 0 ? (
                          <Badge variant="warning">
                            <AppIcon icon={Alert02Icon} className="size-3" />
                            <span>{warnings} warning{warnings === 1 ? "" : "s"}</span>
                          </Badge>
                        ) : null}
                      </div>
                      <div className="truncate text-footnote text-muted">
                        {src.lastError ? src.lastError : metaParts.join(", ")}
                      </div>
                    </div>

                    <label className="flex shrink-0 cursor-pointer items-center gap-2 text-footnote text-secondary">
                      <span>Auto-sync</span>
                      <Switch
                        checked={Boolean(src.autoSync)}
                        onCheckedChange={(checked) => {
                          void toggleSource
                            .mutateAsync({ id: src.id, autoSync: checked })
                            .catch((err) =>
                              toast.error(
                                err instanceof Error ? err.message : `Failed to update ${src.label}`,
                              ),
                            )
                        }}
                      />
                    </label>

                    <Menu>
                      <MenuTrigger
                        className={ICON_BUTTON_CLASS}
                        aria-label={`Options for ${src.label}`}
                      >
                        <MoreDotsIcon size={16} />
                      </MenuTrigger>
                      <MenuContent align="end" width="content">
                        <MenuItem
                          disabled={isRefreshingThis}
                          onClick={() => void handleRefresh(src.id)}
                        >
                          <AppIcon
                            icon={RefreshIcon}
                            className={cn("size-4 text-secondary", isRefreshingThis && "animate-spin")}
                          />
                          <span>{isRefreshingThis ? "Refreshing…" : "Refresh now"}</span>
                        </MenuItem>
                        <MenuItem
                          onClick={() => {
                            void toggleSource
                              .mutateAsync({ id: src.id, enabled: !src.enabled })
                              .then(() =>
                                toast.success(
                                  !src.enabled ? `Enabled ${src.label}` : `Disabled ${src.label}`,
                                ),
                              )
                              .catch((err) =>
                                toast.error(
                                  err instanceof Error
                                    ? err.message
                                    : `Failed to update ${src.label}`,
                                ),
                              )
                          }}
                        >
                          <AppIcon icon={PowerServiceIcon} className="size-4 text-secondary" />
                          <span>{src.enabled ? "Disable" : "Enable"}</span>
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem
                          disabled={removeSource.isPending}
                          onClick={() => {
                            void removeSource
                              .mutateAsync({ id: src.id, uninstallPlugins: true })
                              .then(() => toast.success(`Removed ${src.label}`))
                              .catch((err) =>
                                toast.error(
                                  err instanceof Error
                                    ? err.message
                                    : `Failed to remove ${src.label}`,
                                ),
                              )
                          }}
                        >
                          <AppIcon icon={Delete02Icon} className="size-4 text-danger" />
                          <span className="text-primary">Remove</span>
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  </div>
                )
              })}
            </div>
          )}
        </DialogPanel>

        <DialogFooter className="sm:items-center sm:justify-between">
          <div className="flex items-center gap-2">
            {onAddMarketplace ? (
              <button
                type="button"
                onClick={() => {
                  onOpenChange(false)
                  onAddMarketplace()
                }}
                className={SECONDARY_PILL_BUTTON_CLASS}
              >
                <AppIcon icon={PlusSignIcon} className="size-3.5" />
                <span>Add a source</span>
              </button>
            ) : null}
            {sources.length > 0 ? (
              <button
                type="button"
                disabled={refreshingId !== null}
                onClick={() => void handleRefresh()}
                className={SECONDARY_PILL_BUTTON_CLASS}
              >
                <AppIcon
                  icon={RefreshIcon}
                  className={cn("size-3.5", refreshingId === "__all__" && "animate-spin")}
                />
                <span>{refreshingId === "__all__" ? "Refreshing…" : "Refresh all"}</span>
              </button>
            ) : null}
          </div>

          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className={SECONDARY_PILL_BUTTON_CLASS}
          >
            Done
          </button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  )
}
