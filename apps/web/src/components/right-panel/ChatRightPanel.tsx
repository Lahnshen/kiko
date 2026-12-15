import { ArrowExpand01Icon, ArrowShrink02Icon, Cancel01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { type Ref, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { IconButton } from "~/components/ui/button"
import { toastManager } from "~/components/ui/toast"
import {
  type PreviewPanelInlineSize,
  usePreviewPanelInlineSize,
} from "~/hooks/usePreviewPanelInlineSize"
import { writeTextToClipboard } from "~/lib/clipboard"
import { useWorkspaceStore } from "~/state/workspace-store"
import { AdditiveSlot } from "~/packages/SlotOutlet"

import { RightPanelSheet } from "./RightPanelSheet"
import { RightPanelSurfaceContent } from "./RightPanelSurfaceContent"
import { RightPanelTabs, type RightPanelTabsHandle } from "./RightPanelTabs"

const RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY = "(max-width: 980px)"
const DEFAULT_WIDTH_STORAGE_KEY = "kiko:right-panel-width"
const DEFAULT_SHEET_ANIMATION_MS = 200
const CHAT_HIDE_THRESHOLD_PX = 300

export interface ChatRightPanelProps {
  readonly ref?: Ref<RightPanelTabsHandle>
  readonly currentChannelId?: string | null
  readonly workspaceLayoutElement?: HTMLElement | null
  readonly chatPaneElement?: HTMLElement | null
  readonly onDragHideChatChange?: (willHide: boolean) => void
  readonly widthStorageKey?: string
  readonly sheetAnimationDurationMs?: number
}

function useNarrowRightPanelSheet(): boolean {
  const [sheet, setSheet] = useState(() =>
    typeof window === "undefined"
      ? false
      : window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches,
  )

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- matchMedia listener switches between sheet and inline layout
  useEffect(() => {
    if (typeof window === "undefined") return
    const media = window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY)
    const update = () => setSheet(media.matches)
    update()
    media.addEventListener("change", update)
    return () => media.removeEventListener("change", update)
  }, [])

  return sheet
}

export function ChatRightPanel({
  ref,
  currentChannelId = null,
  workspaceLayoutElement = null,
  chatPaneElement = null,
  onDragHideChatChange,
  widthStorageKey = DEFAULT_WIDTH_STORAGE_KEY,
  sheetAnimationDurationMs = DEFAULT_SHEET_ANIMATION_MS,
}: ChatRightPanelProps) {
  const open = useWorkspaceStore((s) => s.rightSidebarOpen)
  const maximized = useWorkspaceStore((s) => s.rightSidebarExpanded)
  const tabs = useWorkspaceStore((s) => s.rightTabs)
  const activeTabId = useWorkspaceStore((s) => s.activeRightTabId)
  const pendingFilePaths = useWorkspaceStore((s) => s.pendingFilePaths)

  const selectRightTab = useWorkspaceStore((s) => s.selectRightTab)
  const keepFile = useWorkspaceStore((s) => s.keepFile)
  const closeRightTab = useWorkspaceStore((s) => s.closeRightTab)
  const closeRightTabs = useWorkspaceStore((s) => s.closeRightTabs)
  const closeOtherRightTabs = useWorkspaceStore((s) => s.closeOtherRightTabs)
  const closeRightTabsToRight = useWorkspaceStore((s) => s.closeRightTabsToRight)
  const closeAllRightTabs = useWorkspaceStore((s) => s.closeAllRightTabs)
  const moveRightTabs = useWorkspaceStore((s) => s.moveRightTabs)
  const openFilesExplorer = useWorkspaceStore((s) => s.openFilesExplorer)
  const toggleRightSidebar = useWorkspaceStore((s) => s.toggleRightSidebar)
  const toggleRightSidebarExpanded = useWorkspaceStore((s) => s.toggleRightSidebarExpanded)

  const isSheet = useNarrowRightPanelSheet()
  const baseInlineSize = usePreviewPanelInlineSize({
    enabled: !isSheet && !maximized,
    container: workspaceLayoutElement,
    widthStorageKey,
  })

  const toggleExpandedRef = useRef(toggleRightSidebarExpanded)
  toggleExpandedRef.current = toggleRightSidebarExpanded
  const onDragHideChatChangeRef = useRef(onDragHideChatChange)
  onDragHideChatChangeRef.current = onDragHideChatChange
  const chatPaneElementRef = useRef(chatPaneElement)
  chatPaneElementRef.current = chatPaneElement
  const dragHideStateRef = useRef<{
    pointerId: number | null
    mainLeft: number
    willHide: boolean
  }>({ pointerId: null, mainLeft: 0, willHide: false })

  const clearDragHide = useCallback(() => {
    const state = dragHideStateRef.current
    if (state.willHide) {
      state.willHide = false
      onDragHideChatChangeRef.current?.(false)
    }
    state.pointerId = null
  }, [])

  const originalHandleRef = baseInlineSize.handlers.ref
  const wrappedHandleRef = useCallback(
    (node: HTMLElement | null) => {
      const cleanupOriginal = originalHandleRef(node)
      if (!node) return cleanupOriginal
      const handleDoubleClick = () => {
        clearDragHide()
        toggleExpandedRef.current()
      }
      node.addEventListener("dblclick", handleDoubleClick)
      return () => {
        node.removeEventListener("dblclick", handleDoubleClick)
        clearDragHide()
        cleanupOriginal?.()
      }
    },
    [clearDragHide, originalHandleRef],
  )

  const inlineSize = useMemo<PreviewPanelInlineSize>(
    () => ({
      ...baseInlineSize,
      handlers: {
        ...baseInlineSize.handlers,
        ref: wrappedHandleRef,
        onPointerDown: (event) => {
          if (event.button === 0) {
            const mainEl = chatPaneElementRef.current ?? document.getElementById("main")
            const mainLeft = mainEl ? mainEl.getBoundingClientRect().left : 0
            dragHideStateRef.current = {
              pointerId: event.pointerId,
              mainLeft,
              willHide: false,
            }
          }
          baseInlineSize.handlers.onPointerDown(event)
        },
        onPointerMove: (event) => {
          const state = dragHideStateRef.current
          if (state.pointerId === event.pointerId) {
            const remainingChatWidth = event.clientX - state.mainLeft
            const nextWillHide = remainingChatWidth < CHAT_HIDE_THRESHOLD_PX
            if (nextWillHide !== state.willHide) {
              state.willHide = nextWillHide
              onDragHideChatChangeRef.current?.(nextWillHide)
            }
          }
          baseInlineSize.handlers.onPointerMove(event)
        },
        onPointerUp: (event) => {
          const state = dragHideStateRef.current
          const shouldHide = state.pointerId === event.pointerId && state.willHide
          if (state.pointerId === event.pointerId) {
            clearDragHide()
          }
          if (shouldHide) {
            baseInlineSize.handlers.onPointerCancel(event)
            toggleExpandedRef.current(true)
            return
          }
          baseInlineSize.handlers.onPointerUp(event)
        },
        onPointerCancel: (event) => {
          if (dragHideStateRef.current.pointerId === event.pointerId) {
            clearDragHide()
          }
          baseInlineSize.handlers.onPointerCancel(event)
        },
        onLostPointerCapture: (event) => {
          if (dragHideStateRef.current.pointerId === event.pointerId) {
            clearDragHide()
          }
          baseInlineSize.handlers.onLostPointerCapture(event)
        },
      },
    }),
    [baseInlineSize, clearDragHide, wrappedHandleRef],
  )

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null

  const handleCopyFilePath = (filePath: string) => {
    void writeTextToClipboard(filePath, {
      target: "file path",
      unavailable: "Clipboard API is unavailable.",
      failure: "Couldn't copy file path.",
    }).then(
      () => {
        toastManager.add({
          type: "success",
          title: "Copied file path",
          description: filePath,
        })
      },
      (error) => {
        toastManager.add({
          type: "error",
          title: "Failed to copy file path",
          description: error instanceof Error ? error.message : "Clipboard unavailable.",
        })
      },
    )
  }

  const layoutControls = (
    <div className="flex shrink-0 items-center gap-0.5">
      {!isSheet ? (
        <IconButton
          label={maximized ? "Restore split view" : "Expand panel"}
          variant="ghost-muted"
          size="icon-xs"
          onClick={() => toggleRightSidebarExpanded()}
        >
          {maximized ? <AppIcon icon={ArrowShrink02Icon} className="size-3.5" /> : <AppIcon icon={ArrowExpand01Icon} className="size-3.5" />}
        </IconButton>
      ) : null}
      <IconButton
        label="Close right panel"
        variant="ghost-muted"
        size="icon-xs"
        onClick={() => toggleRightSidebar(false)}
      >
        <AppIcon icon={Cancel01Icon} className="size-3.5" />
      </IconButton>
    </div>
  )

  const tabProps = {
    ref,
    open,
    tabs,
    activeTabId,
    pendingFilePaths,
    selectionScope: currentChannelId,
    widthStorageKey,
    layoutControls,
    onActivate: (tab: (typeof tabs)[number]) => selectRightTab(tab.id),
    onKeepFile: keepFile,
    onCloseTab: (tab: (typeof tabs)[number]) => closeRightTab(tab.id),
    onCloseSelectedTabs: (selected: readonly (typeof tabs)[number][]) =>
      closeRightTabs(selected.map((tab) => tab.id)),
    onCloseOtherTabs: (tab: (typeof tabs)[number]) => closeOtherRightTabs(tab.id),
    onCloseTabsToRight: (tab: (typeof tabs)[number]) => closeRightTabsToRight(tab.id),
    onCloseAllTabs: closeAllRightTabs,
    onMoveTabs: moveRightTabs,
    onCopyFilePath: handleCopyFilePath,
    onAddFiles: openFilesExplorer,
  }

  const content = (
    <>
      <RightPanelSurfaceContent tab={activeTab} currentChannelId={currentChannelId} />
      <AdditiveSlot name="rightPanel.tab" props={{ channelId: currentChannelId }} />
    </>
  )

  if (!isSheet) {
    return (
      <RightPanelTabs
        {...tabProps}
        mode="inline"
        maximized={maximized}
        inlineSize={inlineSize}
        onRestoreChat={() => toggleRightSidebarExpanded(false)}
      >
        {content}
      </RightPanelTabs>
    )
  }

  return (
    <RightPanelSheet
      animationDurationMs={sheetAnimationDurationMs}
      open={open}
      onClose={() => toggleRightSidebar(false)}
    >
      <RightPanelTabs {...tabProps} mode="sheet" inlineSize={inlineSize}>
        {content}
      </RightPanelTabs>
    </RightPanelSheet>
  )
}
