import { ArrowLeft01Icon, ArrowRight01Icon, Files01Icon, Message01Icon, PlusSignIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core"
import { restrictToFirstScrollableAncestor, restrictToHorizontalAxis } from "@dnd-kit/modifiers"
import {
  horizontalListSortingStrategy,
  SortableContext,
  type SortingStrategy,
  useSortable,
} from "@dnd-kit/sortable"
import { CSS } from "@dnd-kit/utilities"
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon"
import { prefetchStoredFile, prefetchWorkspaceFile } from "~/components/files/fileContentCache"
import { Button } from "~/components/ui/button"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { Menu, MenuItem, MenuPopup, MenuShortcut, MenuTrigger } from "~/components/ui/menu"
import { PanelTabCloseButton } from "~/components/ui/panel-tab-close-button"
import { ScrollArea } from "~/components/ui/scroll-area"
import { TooltipLabel } from "~/components/ui/tooltip"
import type { PreviewPanelInlineSize } from "~/hooks/usePreviewPanelInlineSize"
import {
  contextMenuSourceOf,
  showContextMenu,
  type ContextMenuItem,
} from "~/lib/contextMenu"
import { cn } from "~/lib/utils"
import { isPreviewFileTab, type RightSidebarTab } from "~/state/workspace-store"

import { PreviewPanelShell, type PreviewPanelMode } from "./PreviewPanelShell"

export interface RightPanelTabsHandle {
  closeSelectedTabs: () => boolean
}

export interface RightPanelPackageTabItem {
  readonly id: string
  readonly packageId: string
  readonly title: string
}

export interface RightPanelTabsProps {
  readonly ref?: Ref<RightPanelTabsHandle>
  readonly mode: PreviewPanelMode
  readonly maximized?: boolean
  readonly open?: boolean
  readonly restoreFocusOnUnmount?: (origin: HTMLElement | null) => HTMLElement | null
  readonly widthStorageKey?: string
  readonly defaultWidth?: number
  readonly inlineSize?: PreviewPanelInlineSize
  readonly layoutControls?: ReactNode
  readonly selectionScope?: string | null
  readonly tabs: readonly RightSidebarTab[]
  readonly activeTabId: string | null
  readonly packageTabs?: readonly RightPanelPackageTabItem[]
  readonly activePackageTabId?: string | null
  readonly onActivatePackageTab?: (tabId: string) => void
  readonly pendingFilePaths: ReadonlySet<string>
  readonly onActivate: (tab: RightSidebarTab) => void
  readonly onKeepFile?: (tabId: string) => void
  readonly onCloseTab: (tab: RightSidebarTab) => void
  readonly onCloseSelectedTabs: (tabs: readonly RightSidebarTab[]) => void
  readonly onCloseOtherTabs: (tab: RightSidebarTab) => void
  readonly onCloseTabsToRight: (tab: RightSidebarTab) => void
  readonly onCloseAllTabs: () => void
  readonly onMoveTabs?: (tabIds: readonly string[], targetId: string) => void
  readonly onCopyFilePath?: (filePath: string) => void
  readonly onAddFiles: () => void
  readonly onRestoreChat?: () => void
  readonly children: ReactNode
}

type TabContextMenuAction =
  | "keep-open"
  | "copy-path"
  | "close"
  | "close-selected"
  | "close-others"
  | "close-to-right"
  | "close-all"

const TAB_SCROLL_EDGE_TOLERANCE = 1
const TAB_DRAG_MODIFIERS = [restrictToHorizontalAxis, restrictToFirstScrollableAncestor]

const LAUNCHER_SHORTCUT_BLOCKING_LAYERS = [
  "dialog-popup",
  "alert-dialog-popup",
  "command-dialog-popup",
  "menu-content",
  "select-popup",
  "popover-popup",
]
  .map((slot) => `[data-slot="${slot}"]:is([data-open],[data-ending-style])`)
  .concat('[data-context-menu="true"]')
  .join(",")

function tabScrollViewport(root: HTMLDivElement | null): HTMLDivElement | null {
  return root?.querySelector<HTMLDivElement>('[data-slot="scroll-area-viewport"]') ?? null
}

function isTypingContext(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return (
    target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !=
    null
  )
}

function observeResize(elements: readonly Element[], callback: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {}
  const observer = new ResizeObserver(() => callback())
  for (const el of elements) observer.observe(el)
  return () => observer.disconnect()
}

function TabIcon({ tab }: { readonly tab: RightSidebarTab }) {
  switch (tab.kind) {
    case "files":
      return <AppIcon icon={Files01Icon} className="size-3 shrink-0" />
    case "file":
      return (
        <PierreEntryIcon
          pathValue={tab.filePath ?? tab.title}
          kind="file"
          mimeType={tab.mime}
          className="size-3"
        />
      )
  }
}

function tabSortingStrategy(selectionStart: number, selectionLength: number): SortingStrategy {
  if (selectionLength < 2) return horizontalListSortingStrategy
  const selectionEnd = selectionStart + selectionLength - 1
  return (input) => {
    const { activeIndex, overIndex, index, rects } = input
    if (activeIndex < selectionStart || activeIndex > selectionEnd) {
      return horizontalListSortingStrategy(input)
    }
    const first = rects[selectionStart]
    const last = rects[selectionEnd]
    const second = rects[selectionStart + 1]
    if (!first || !last || !second) return null
    const stride = last.right - first.left + (second.left - first.right)
    if (index > selectionEnd && index <= overIndex) {
      return { x: -stride, y: 0, scaleX: 1, scaleY: 1 }
    }
    if (index < selectionStart && index >= overIndex) {
      return { x: stride, y: 0, scaleX: 1, scaleY: 1 }
    }
    return null
  }
}

function SortableTabList(props: {
  readonly tabs: readonly RightSidebarTab[]
  readonly selectedIds: readonly string[]
  readonly onClearSelection: () => void
  readonly onMove: RightPanelTabsProps["onMoveTabs"]
  readonly children: ReactNode
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }))
  const mounted = useRef(false)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- tracks mount state for drag callbacks that outlive the component
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const tabIds = props.tabs.map((tab) => tab.id)
  const { onMove, selectedIds } = props
  const strategy = tabSortingStrategy(
    tabIds.findIndex((id) => id === selectedIds[0]),
    selectedIds.length,
  )

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!mounted.current || !over) return
    const activeId = String(active.id)
    const targetId = String(over.id)
    const movingIds = selectedIds.includes(activeId) ? selectedIds : [activeId]
    if (!movingIds.includes(targetId)) onMove?.(movingIds, targetId)
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={TAB_DRAG_MODIFIERS}
      onDragStart={({ active }) => {
        if (mounted.current && !selectedIds.includes(String(active.id))) {
          props.onClearSelection()
        }
      }}
      onDragEnd={handleDragEnd}
    >
      <SortableContext items={tabIds} strategy={strategy}>
        {props.children}
      </SortableContext>
    </DndContext>
  )
}

function preventTabMiddleButtonDefault(event: ReactMouseEvent) {
  if (event.button !== 1) return
  event.preventDefault()
}

function RightPanelTab(props: {
  readonly tab: RightSidebarTab
  readonly dragDisabled: boolean
  readonly active: boolean
  readonly selected: boolean
  readonly tabListRef: RefObject<HTMLDivElement | null>
  readonly pending: boolean
  readonly onActivate: (tab: RightSidebarTab, extendSelection: boolean) => void
  readonly onKeepFile: (tabId: string) => void
  readonly onClose: (tab: RightSidebarTab) => void
  readonly onAuxClick: (event: ReactMouseEvent, tab: RightSidebarTab) => void
  readonly onContextMenu: (event: ReactMouseEvent, tab: RightSidebarTab) => void
}) {
  const {
    tab,
    onActivate,
    onKeepFile,
    onClose,
    onAuxClick,
    onContextMenu,
    tabListRef,
  } = props

  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: tab.id,
    disabled: props.dragDisabled,
  })
  const translation = CSS.Translate.toString(transform)
  const groupTranslation = props.selected && isDragging ? translation : undefined

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- writes the drag transform onto the tab strip DOM while a drag runs
  useLayoutEffect(() => {
    if (groupTranslation === undefined) return
    const strip = tabListRef.current
    if (!strip) return
    strip.setAttribute("data-dragging-selection", "")
    strip.style.setProperty("--selected-tab-drag-transform", groupTranslation)
    return () => {
      strip.removeAttribute("data-dragging-selection")
      strip.style.removeProperty("--selected-tab-drag-transform")
    }
  }, [groupTranslation, tabListRef])

  const previewTab = isPreviewFileTab(tab)
  const tooltipLabel = tab.filePath ?? tab.title
  const warmTab = () => {
    if (props.active) return
    if (tab.filePath) {
      prefetchWorkspaceFile(tab.filePath)
    } else if (tab.fileId) {
      prefetchStoredFile(
        tab.fileId,
        tab.fileUrl ?? `/api/files/${encodeURIComponent(tab.fileId)}`,
        tab.size,
      )
    }
  }

  return (
    <div
      data-active-tab={props.active}
      data-selected-tab={props.selected || undefined}
      onPointerEnter={warmTab}
      onFocus={warmTab}
      onClick={(event) => {
        if (event.target === event.currentTarget) onActivate(tab, event.shiftKey)
      }}
      onMouseDown={preventTabMiddleButtonDefault}
      onMouseUp={preventTabMiddleButtonDefault}
      onAuxClick={(event) => onAuxClick(event, tab)}
      onContextMenu={(event) => onContextMenu(event, tab)}
      {...listeners}
      ref={setNodeRef}
      style={{ transform: translation, transition }}
      className={cn(
        "group/tab relative isolate flex h-6 max-w-36 shrink-0 cursor-pointer items-center gap-0.5 rounded-md pr-2 pl-1.5 text-caption",
        props.active
          ? "bg-fill-secondary text-primary"
          : "text-secondary hover:bg-fill-ghost-hover hover:text-primary",
        props.selected &&
          "bg-fill-accent/15 text-primary ring-1 ring-inset ring-fill-accent/50 hover:bg-fill-accent/20",
        props.selected &&
          !isDragging &&
          "in-data-dragging-selection:relative in-data-dragging-selection:z-10 in-data-dragging-selection:transform-(--selected-tab-drag-transform)! in-data-dragging-selection:transition-none!",
        isDragging && "relative z-10",
      )}
    >
      <PanelTabCloseButton label={`Close ${tab.title}`} onClick={() => onClose(tab)}>
        <TabIcon tab={tab} />
        {props.pending ? (
          <span
            className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-current"
            aria-hidden="true"
          />
        ) : null}
      </PanelTabCloseButton>

      <TooltipLabel
        label={tooltipLabel}
        render={
          <button
            type="button"
            onDoubleClick={(event) => {
              if (!event.shiftKey && previewTab) {
                onKeepFile(tab.id)
              }
            }}
            className="flex min-w-0 cursor-pointer items-center before:absolute before:inset-0 before:-z-10 before:rounded-md"
            aria-pressed={props.active || props.selected}
            onClick={(event) => onActivate(tab, event.shiftKey)}
          >
            <span className={cn("truncate", previewTab && "italic")}>{tab.title}</span>
          </button>
        }
      />
    </div>
  )
}

function RightPanelEmptyState(props: {
  readonly open: boolean
  readonly onAddFiles: () => void
  readonly packageTabs?: readonly RightPanelPackageTabItem[]
  readonly onActivatePackageTab?: (tabId: string) => void
}) {
  const [highlighted, setHighlighted] = useState(false)
  const onAddFilesRef = useRef(props.onAddFiles)
  onAddFilesRef.current = props.onAddFiles

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- window F-key listener opens the file launcher while the panel is open
  useEffect(() => {
    if (!props.open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key.toLowerCase() !== "f") return
      if (document.querySelector(LAUNCHER_SHORTCUT_BLOCKING_LAYERS)) return
      const target = event.composedPath()[0] ?? event.target
      if (isTypingContext(target)) return
      event.preventDefault()
      event.stopPropagation()
      onAddFilesRef.current()
    }
    window.addEventListener("keydown", handleKeyDown, true)
    return () => window.removeEventListener("keydown", handleKeyDown, true)
  }, [props.open])

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault()
      setHighlighted(true)
      return
    }
    if (event.key === "Enter" && event.target === event.currentTarget && highlighted) {
      event.preventDefault()
      props.onAddFiles()
    }
  }

  return (
    <div
      tabIndex={0}
      onKeyDown={handleKeyDown}
      aria-label="Open a surface"
      className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-6 pb-[var(--workspace-topbar-height)] outline-none"
    >
      <div className="w-full max-w-xs py-6">
        <h3 className="mb-3 text-center text-body font-medium text-primary">Open a surface</h3>
        <div className="flex flex-col gap-0.5">
          <button
            type="button"
            onMouseEnter={() => setHighlighted(true)}
            onMouseLeave={() => setHighlighted(false)}
            onClick={props.onAddFiles}
            className={cn(
              "flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-body text-primary transition-colors hover:bg-fill-ghost-hover",
              highlighted && "bg-fill-ghost-hover",
            )}
          >
            <AppIcon icon={Files01Icon} className="size-4 shrink-0 text-secondary" />
            <span className="min-w-0 flex-1 truncate">Files</span>
            <kbd className="rounded bg-fill-secondary px-1.5 py-0.5 font-sans text-2xs text-secondary">
              F
            </kbd>
          </button>
          {props.packageTabs?.map((pkgTab) => (
            <button
              key={pkgTab.id}
              type="button"
              onClick={() => props.onActivatePackageTab?.(pkgTab.id)}
              className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-md px-2.5 text-left text-body text-primary transition-colors hover:bg-fill-ghost-hover"
            >
              <span className="min-w-0 flex-1 truncate">{pkgTab.title}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

export function RightPanelTabs({ ref, ...props }: RightPanelTabsProps) {
  const activeTab = props.tabs.find((tab) => tab.id === props.activeTabId)
  const tabListRef = useRef<HTMLDivElement>(null)
  const addSurfaceTriggerRef = useRef<HTMLButtonElement>(null)
  const [selection, setSelection] = useState<{
    scope: RightPanelTabsProps["selectionScope"]
    anchorId: string
    endId: string
  } | null>(null)
  const [addSurfaceMenuOpen, setAddSurfaceMenuOpen] = useState(false)
  const [tabScrollState, setTabScrollState] = useState({
    hasOverflow: false,
    canScrollLeft: false,
    canScrollRight: false,
  })

  const anchorIndex = selection
    ? props.tabs.findIndex((tab) => tab.id === selection.anchorId)
    : -1
  const endIndex = selection
    ? props.tabs.findIndex((tab) => tab.id === selection.endId)
    : -1
  const hasSelection =
    selection !== null &&
    props.open !== false &&
    selection.scope === props.selectionScope &&
    selection.anchorId === props.activeTabId &&
    anchorIndex >= 0 &&
    endIndex >= 0

  if (selection !== null && !hasSelection) setSelection(null)

  const selectedTabs = hasSelection
    ? props.tabs.slice(Math.min(anchorIndex, endIndex), Math.max(anchorIndex, endIndex) + 1)
    : []
  const selectedIds = selectedTabs.map((tab) => tab.id)

  const clearSelection = useCallback(() => setSelection(null), [])

  useImperativeHandle(ref, () => ({
    closeSelectedTabs: () => {
      if (!hasSelection) return false
      props.onCloseSelectedTabs(selectedTabs)
      return true
    },
  }))

  if (props.open === false && addSurfaceMenuOpen) {
    setAddSurfaceMenuOpen(false)
  }

  const updateTabScrollState = useCallback((viewport: HTMLDivElement, availableWidth: number) => {
    const hasOverflow = viewport.scrollWidth - availableWidth > TAB_SCROLL_EDGE_TOLERANCE
    const canScrollLeft = hasOverflow && viewport.scrollLeft > TAB_SCROLL_EDGE_TOLERANCE
    const canScrollRight =
      hasOverflow &&
      viewport.scrollLeft + viewport.clientWidth < viewport.scrollWidth - TAB_SCROLL_EDGE_TOLERANCE
    setTabScrollState((current) => {
      if (
        current.hasOverflow === hasOverflow &&
        current.canScrollLeft === canScrollLeft &&
        current.canScrollRight === canScrollRight
      ) {
        return current
      }
      return { hasOverflow, canScrollLeft, canScrollRight }
    })
  }, [])

  const scrollTabs = (direction: -1 | 1) => {
    const viewport = tabScrollViewport(tabListRef.current)
    if (!viewport) return
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    viewport.scrollBy({
      left: direction * Math.max(120, viewport.clientWidth * 0.75),
      behavior: reduceMotion ? "auto" : "smooth",
    })
  }

  const handleAddSurfaceMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key.toLowerCase() !== "f") return
    event.preventDefault()
    event.stopPropagation()
    setAddSurfaceMenuOpen(false)
    props.onAddFiles()
  }

  const handleTabContextMenu = async (event: ReactMouseEvent, tab: RightSidebarTab) => {
    event.preventDefault()
    event.stopPropagation()

    const tabIndex = props.tabs.findIndex((entry) => entry.id === tab.id)
    if (tabIndex < 0) return

    const items: ContextMenuItem<TabContextMenuAction>[] = []
    if (isPreviewFileTab(tab) && props.onKeepFile) {
      items.push({ id: "keep-open", label: "Keep open" })
    }
    if (tab.kind === "file" && tab.filePath && props.onCopyFilePath) {
      items.push({ id: "copy-path", label: "Copy path", icon: "copy" })
    }
    items.push(
      selectedIds.includes(tab.id)
        ? { id: "close-selected", label: "Close selected tabs", separatorBefore: items.length > 0 }
        : { id: "close", label: "Close", separatorBefore: items.length > 0 },
      {
        id: "close-others",
        label: "Close others",
        disabled: props.tabs.length <= 1,
      },
      {
        id: "close-to-right",
        label: "Close to the right",
        disabled: tabIndex >= props.tabs.length - 1,
      },
      {
        id: "close-all",
        label: "Close all",
        disabled: props.tabs.length === 0,
      },
    )

    const action = await showContextMenu(
      items,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    )

    switch (action) {
      case "keep-open":
        if (isPreviewFileTab(tab)) props.onKeepFile?.(tab.id)
        break
      case "copy-path":
        if (tab.filePath) props.onCopyFilePath?.(tab.filePath)
        break
      case "close":
        props.onCloseTab(tab)
        break
      case "close-selected":
        props.onCloseSelectedTabs(selectedTabs)
        break
      case "close-others":
        props.onCloseOtherTabs(tab)
        break
      case "close-to-right":
        props.onCloseTabsToRight(tab)
        break
      case "close-all":
        props.onCloseAllTabs()
        break
      case null:
        break
    }
  }

  const handleTabAuxClick = (event: ReactMouseEvent, tab: RightSidebarTab) => {
    if (event.button !== 1) return
    event.preventDefault()
    event.stopPropagation()
    props.onCloseTab(tab)
  }

  const handleActivateTab = (tab: RightSidebarTab, extendSelection: boolean) => {
    if (extendSelection && activeTab) {
      setSelection(
        tab.id === activeTab.id
          ? null
          : { scope: props.selectionScope, anchorId: activeTab.id, endId: tab.id },
      )
      return
    }
    setSelection(null)
    props.onActivate(tab)
  }

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- scrolls the active tab DOM node into view
  useEffect(() => {
    if (!props.activeTabId || !tabScrollState.hasOverflow) return
    const activeTab = tabListRef.current?.querySelector<HTMLElement>("[data-active-tab='true']")
    activeTab?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [props.activeTabId, tabScrollState.hasOverflow])

  const attachTabStrip = (strip: HTMLDivElement | null) => {
    const list = strip?.querySelector<HTMLDivElement>("[data-right-panel-tab-list]")
    const viewport = tabScrollViewport(list ?? null)
    if (!strip || !list || !viewport) return
    tabListRef.current = list

    const update = () => updateTabScrollState(viewport, strip.clientWidth)
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
      let delta = event.deltaY
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) delta *= 16
      if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) delta *= viewport.clientWidth

      const previousScrollLeft = viewport.scrollLeft
      viewport.scrollLeft += delta
      if (viewport.scrollLeft === previousScrollLeft) return
      event.preventDefault()
      update()
    }

    const content = viewport.firstElementChild
    const stopObserving = observeResize(
      content ? [strip, viewport, content] : [strip, viewport],
      update,
    )
    viewport.addEventListener("scroll", update, { passive: true })
    viewport.addEventListener("wheel", handleWheel, { passive: false })
    update()

    return () => {
      tabListRef.current = null
      stopObserving()
      viewport.removeEventListener("scroll", update)
      viewport.removeEventListener("wheel", handleWheel)
    }
  }

  return (
    <PreviewPanelShell
      mode={props.mode}
      {...(props.maximized !== undefined ? { maximized: props.maximized } : {})}
      {...(props.open !== undefined ? { open: props.open } : {})}
      {...(props.restoreFocusOnUnmount
        ? { restoreFocusOnUnmount: props.restoreFocusOnUnmount }
        : {})}
      {...(props.widthStorageKey !== undefined ? { widthStorageKey: props.widthStorageKey } : {})}
      {...(props.defaultWidth !== undefined ? { defaultWidth: props.defaultWidth } : {})}
      {...(props.inlineSize ? { inlineSize: props.inlineSize } : {})}
    >
      <div
        className="flex h-[var(--workspace-topbar-height)] min-h-[var(--workspace-topbar-height)] shrink-0 items-center gap-1 pr-3 pl-2"
        data-right-panel-tabbar=""
      >
        {props.maximized && props.onRestoreChat ? (
          <TooltipLabel
            label="Restore split view"
            render={
              <Button
                type="button"
                size="xs"
                variant="ghost-muted"
                onClick={props.onRestoreChat}
                className="shrink-0 gap-1.5 px-2 text-caption font-medium text-secondary hover:text-primary"
              >
                <AppIcon icon={Message01Icon} className="size-3.5 shrink-0" aria-hidden="true" />
                <span>Chat</span>
              </Button>
            }
          />
        ) : null}
        <div ref={attachTabStrip} className="flex h-full min-w-0 flex-1 items-center gap-1">
          <ScrollArea
            hideScrollbars
            scrollFade
            className="min-w-0 flex-1"
            contentClassName="h-full"
            data-right-panel-tab-list=""
            onKeyDown={(event) => {
              if (!hasSelection || event.key !== "Escape" || event.defaultPrevented) return
              event.preventDefault()
              event.stopPropagation()
              clearSelection()
            }}
          >
            <div className="flex h-full w-max min-w-full items-center gap-1 in-data-dragging-selection:overflow-x-clip">
              <SortableTabList
                key={props.selectionScope ?? "default"}
                tabs={props.tabs}
                selectedIds={selectedIds}
                onClearSelection={clearSelection}
                onMove={props.onMoveTabs}
              >
                {props.tabs.map((tab) => (
                  <RightPanelTab
                    key={tab.id}
                    tab={tab}
                    dragDisabled={!props.onMoveTabs}
                    active={!props.activePackageTabId && tab.id === props.activeTabId}
                    selected={selectedIds.includes(tab.id)}
                    tabListRef={tabListRef}
                    pending={Boolean(tab.filePath && props.pendingFilePaths.has(tab.filePath))}
                    onActivate={handleActivateTab}
                    onKeepFile={(tabId) => props.onKeepFile?.(tabId)}
                    onClose={props.onCloseTab}
                    onAuxClick={handleTabAuxClick}
                    onContextMenu={(event, targetTab) => {
                      void handleTabContextMenu(event, targetTab)
                    }}
                  />
                ))}
              </SortableTabList>

              {props.packageTabs?.map((pkgTab) => {
                const active = props.activePackageTabId === pkgTab.id
                return (
                  <div
                    key={pkgTab.id}
                    data-package-tab={pkgTab.id}
                    data-package-id={pkgTab.packageId}
                    data-active-tab={active}
                    className={cn(
                      "group/tab relative isolate flex h-6 max-w-36 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-caption",
                      active
                        ? "bg-fill-secondary text-primary"
                        : "text-secondary hover:bg-fill-ghost-hover hover:text-primary",
                    )}
                  >
                    <TooltipLabel
                      label={pkgTab.title}
                      render={
                        <button
                          type="button"
                          role="tab"
                          aria-selected={active}
                          aria-pressed={active}
                          data-package-tab-button={pkgTab.packageId}
                          onClick={() => props.onActivatePackageTab?.(pkgTab.id)}
                          className="flex min-w-0 cursor-pointer items-center before:absolute before:inset-0 before:-z-10 before:rounded-md"
                        >
                          <span className="truncate">{pkgTab.title}</span>
                        </button>
                      }
                    />
                  </div>
                )
              })}

              {props.open !== false ? (
                <Menu open={addSurfaceMenuOpen} onOpenChange={setAddSurfaceMenuOpen}>
                  <MenuTrigger
                    ref={addSurfaceTriggerRef}
                    render={
                      <Button
                        aria-label="Add panel surface"
                        className="shrink-0"
                        size="icon-xs"
                        variant="ghost-muted"
                      />
                    }
                  >
                    <AppIcon icon={PlusSignIcon} className="size-3.5" />
                  </MenuTrigger>
                  <MenuPopup
                    align="start"
                    side="bottom"
                    sideOffset={6}
                    onKeyDownCapture={handleAddSurfaceMenuKeyDown}
                  >
                    <MenuItem aria-keyshortcuts="F" onClick={props.onAddFiles}>
                      <AppIcon icon={Files01Icon} className="size-4" />
                      <span>Files</span>
                      <MenuShortcut>F</MenuShortcut>
                    </MenuItem>
                    {props.packageTabs?.map((pkgTab) => (
                      <MenuItem
                        key={pkgTab.id}
                        onClick={() => props.onActivatePackageTab?.(pkgTab.id)}
                      >
                        <span>{pkgTab.title}</span>
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
              ) : null}
            </div>
          </ScrollArea>

          {tabScrollState.hasOverflow ? (
            <div
              className="flex shrink-0 items-center gap-0.5"
              role="group"
              aria-label="Scroll panel tabs"
            >
              <TooltipLabel
                label="Scroll tabs left"
                render={
                  <span className="inline-flex">
                    <Button
                      aria-label="Scroll tabs left"
                      disabled={!tabScrollState.canScrollLeft}
                      onClick={() => scrollTabs(-1)}
                      size="icon-xs"
                      variant="ghost"
                    >
                      <AppIcon icon={ArrowLeft01Icon} className="size-3.5" />
                    </Button>
                  </span>
                }
              />
              <TooltipLabel
                label="Scroll tabs right"
                render={
                  <span className="inline-flex">
                    <Button
                      aria-label="Scroll tabs right"
                      disabled={!tabScrollState.canScrollRight}
                      onClick={() => scrollTabs(1)}
                      size="icon-xs"
                      variant="ghost"
                    >
                      <AppIcon icon={ArrowRight01Icon} className="size-3.5" />
                    </Button>
                  </span>
                }
              />
            </div>
          ) : null}
        </div>

        {props.layoutControls}
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-right-panel-surface-content="">
        {props.activeTabId === null && !props.activePackageTabId ? (
          <RightPanelEmptyState
            open={props.open ?? true}
            onAddFiles={props.onAddFiles}
            packageTabs={props.packageTabs}
            onActivatePackageTab={props.onActivatePackageTab}
          />
        ) : (
          <ErrorBoundary
            resetKey={props.activePackageTabId ?? activeTab?.id}
            fallback={(err, reset) => (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="m-0 text-body font-medium text-primary">
                  This tab could not be displayed.
                </p>
                <p className="m-0 max-w-xs break-words text-caption text-secondary">
                  {err.message || "An unexpected error occurred."}
                </p>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="secondary" onClick={reset}>
                    Try again
                  </Button>
                  {activeTab ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => props.onCloseTab(activeTab)}
                    >
                      Close tab
                    </Button>
                  ) : null}
                </div>
              </div>
            )}
          >
            {props.children}
          </ErrorBoundary>
        )}
      </div>
    </PreviewPanelShell>
  )
}
