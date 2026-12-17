import { Cancel01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import type { RightPanelTabsHandle } from "~/components/right-panel/RightPanelTabs"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { lazyChunk } from "~/lib/chunkReloadGuard"
import { retireL0Paint } from "~/lib/l0"
import { markOnce } from "~/lib/rum"
import {
  loadChatRightPanel,
  loadCommandPalette,
  loadSettings,
  prefetchWhenIdle,
} from "~/lib/route-chunks"
import { cn } from "~/lib/utils"
import { createChannel, openThread, useActiveThreadId } from "~/state/app-store"
import { useWorkspaceStore } from "~/state/workspace-store"
import { PackageKernelMount } from "~/packages/PackageKernelMount"
import { cancelTranscriptMotion } from "~/chat/transcript/stream-motion"
import { AdditiveSlot, ExclusiveSlot } from "~/packages/SlotOutlet"
import { LeftSidebar } from "./LeftSidebar"
import { holdFrame } from "./resize"
import { hidePeek, peeking, peekToggle } from "./SidebarPeek"

const LazyCommandPalette = lazyChunk(loadCommandPalette, (m) => m.CommandPalette)
const LazyShortcutsDialog = lazyChunk(() =>
  import("./ShortcutsDialog").then((m) => ({ default: m.ShortcutsDialog })),
)
const LazySettingsDialog = lazyChunk(loadSettings, (m) => m.SettingsDialog)
const LazyChatRightPanel = lazyChunk(loadChatRightPanel, (m) => m.ChatRightPanel)
const LazyQuickPeekDialog = lazyChunk(
  () => import("~/components/right-panel/QuickPeekDialog"),
  (m) => m.QuickPeekDialog,
)

const PEEK_OPEN_MS = 180
const PEEK_CLOSE_MS = 220

export interface SidebarPeekControl {
  readonly peeking: boolean
  readonly enter: () => void
  readonly leave: () => void
  readonly close: () => void
}

const NOOP_PEEK_CONTROL: SidebarPeekControl = {
  peeking: false,
  enter: () => undefined,
  leave: () => undefined,
  close: () => undefined,
}

const SidebarPeekContext = createContext<SidebarPeekControl>(NOOP_PEEK_CONTROL)

export function useSidebarPeekControl(): SidebarPeekControl {
  return useContext(SidebarPeekContext)
}

export interface AppShellProps {
  readonly children: ReactNode
  readonly onNavigateThread: (id: string) => void
  readonly pathname?: string
  readonly header?: ReactNode
  readonly renderMarkdown?: (md: string) => ReactNode
  readonly className?: string
}

function isNonThreadPathname(pathname: string | undefined): boolean {
  if (!pathname) return false
  return (
    pathname === "/routines" ||
    pathname.startsWith("/routines/") ||
    pathname === "/scheduled" ||
    pathname.startsWith("/scheduled/") ||
    pathname === "/explore" ||
    pathname.startsWith("/explore/") ||
    pathname === "/p" ||
    pathname.startsWith("/p/")
  )
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === "INPUT" ||
      target.tagName === "TEXTAREA" ||
      target.tagName === "SELECT" ||
      target.isContentEditable)
  )
}

function hasOpenOverlayInPeek(): boolean {
  if (typeof document === "undefined") return false
  return (
    peeking() ||
    Boolean(
      document.querySelector(
        '[data-app-sidebar][data-peek] [data-popup-open], [role="dialog"], [role="alertdialog"]',
      ),
    )
  )
}

export function AppShell({
  children,
  onNavigateThread,
  pathname,
  header,
  className,
}: AppShellProps) {
  const activeThreadId = useActiveThreadId()
  const sidebarOpen = useWorkspaceStore((s) => s.sidebarOpen)
  const rightSidebarOpen = useWorkspaceStore((s) => s.rightSidebarOpen)
  const rightSidebarWidth = useWorkspaceStore((s) => s.rightSidebarWidth)
  const rightSidebarExpanded = useWorkspaceStore((s) => s.rightSidebarExpanded)
  const paletteOpen = useWorkspaceStore((s) => s.paletteOpen)
  const shortcutsOpen = useWorkspaceStore((s) => s.shortcutsOpen)
  const settingsOpen = useWorkspaceStore((s) => s.settingsOpen)
  const quickPeekOpen = useWorkspaceStore((s) => Boolean(s.quickPeek?.items.length))
  const toggleSidebar = useWorkspaceStore((s) => s.toggleSidebar)
  const isNonThreadRoute = isNonThreadPathname(pathname)
  const effectiveRightPanelOpen = rightSidebarOpen && !isNonThreadRoute
  const effectiveRightPanelExpanded = effectiveRightPanelOpen && rightSidebarExpanded
  // Mount the right panel lazily on first open, then keep it warm across subsequent toggles so close/open
  // CSS transitions run cleanly and @pierre/trees never remounts from scratch.
  const [rightPanelMounted, setRightPanelMounted] = useState(() => effectiveRightPanelOpen)
  if (effectiveRightPanelOpen && !rightPanelMounted) setRightPanelMounted(true)

  // Suppress transcript motion & transitions immediately on right-panel toggle (including the very first
  // lazy mount before PreviewPanelShell's own transition effect runs).
  const prevRightOpenRef = useRef(effectiveRightPanelOpen)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- holds transcript still while the right panel toggles
  useLayoutEffect(() => {
    if (prevRightOpenRef.current === effectiveRightPanelOpen) return
    prevRightOpenRef.current = effectiveRightPanelOpen
    const root = document.documentElement
    root.dataset.rightPanelTransition = "1"
    cancelTranscriptMotion()
    const timer = window.setTimeout(() => {
      delete root.dataset.rightPanelTransition
      window.dispatchEvent(new CustomEvent("kiko:right-panel-settled"))
    }, 240)
    return () => {
      window.clearTimeout(timer)
    }
  }, [effectiveRightPanelOpen])

  const navigateThread = useCallback(
    (id: string) => {
      useWorkspaceStore.getState().revealMainForNavigation()
      onNavigateThread(id)
    },
    [onNavigateThread],
  )

  const sidebarSlotProps = useMemo(
    () => ({ activeThreadId, sidebarOpen, onNavigateThread: navigateThread, toggleSidebar }),
    [activeThreadId, navigateThread, sidebarOpen, toggleSidebar],
  )

  const prevPathnameRef = useRef(pathname)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- restores main pane when router pathname changes from a maximized file view or narrow sheet
  useEffect(() => {
    if (prevPathnameRef.current !== pathname) {
      prevPathnameRef.current = pathname
      useWorkspaceStore.getState().revealMainForNavigation()
    }
  }, [pathname])

  const [sidebarPeeking, setSidebarPeeking] = useState(false)
  const [layoutEl, setLayoutEl] = useState<HTMLDivElement | null>(null)
  const [mainEl, setMainEl] = useState<HTMLElement | null>(null)
  const [chatDragHidePreview, setChatDragHidePreview] = useState(false)
  const showChatDragHideOverlay = chatDragHidePreview && effectiveRightPanelOpen && !effectiveRightPanelExpanded
  const rightPanelTabsRef = useRef<RightPanelTabsHandle>(null)
  const openTimerRef = useRef<number | undefined>(undefined)
  const closeTimerRef = useRef<number | undefined>(undefined)

  const clearPeekTimers = useCallback(() => {
    clearTimeout(openTimerRef.current)
    clearTimeout(closeTimerRef.current)
  }, [])

  const closeSidebarPeek = useCallback(() => {
    clearPeekTimers()
    setSidebarPeeking(false)
  }, [clearPeekTimers])

  const onSidebarPeekEnter = useCallback(() => {
    if (useWorkspaceStore.getState().sidebarOpen) return
    clearTimeout(closeTimerRef.current)
    clearTimeout(openTimerRef.current)
    openTimerRef.current = window.setTimeout(() => {
      if (!useWorkspaceStore.getState().sidebarOpen) {
        setSidebarPeeking(true)
      }
    }, PEEK_OPEN_MS)
  }, [])

  const onSidebarPeekLeave = useCallback(() => {
    clearTimeout(openTimerRef.current)
    clearTimeout(closeTimerRef.current)
    closeTimerRef.current = window.setTimeout(() => {
      if (hasOpenOverlayInPeek()) return
      setSidebarPeeking(false)
    }, PEEK_CLOSE_MS)
  }, [])

  if (sidebarOpen && sidebarPeeking) setSidebarPeeking(false)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- cancels the peek open and close timers on unmount
  useEffect(() => clearPeekTimers, [clearPeekTimers])
  // The shell is on screen: index.html's L0 shell fades out unless the screen under it still holds it
  // (a transcript still loading).
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- fades the inline L0 boot paint once the shell has laid out
  useLayoutEffect(() => {
    retireL0Paint()
    markOnce("shell-painted")
  }, [])
  // The shell is idle after its first paint: warm the chunks a user opens next.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- schedules the idle-time route chunk prefetch after the shell mounts
  useEffect(prefetchWhenIdle, [])

  const peekControl = useMemo<SidebarPeekControl>(
    () => ({
      peeking: sidebarPeeking,
      enter: onSidebarPeekEnter,
      leave: onSidebarPeekLeave,
      close: closeSidebarPeek,
    }),
    [closeSidebarPeek, onSidebarPeekEnter, onSidebarPeekLeave, sidebarPeeking],
  )

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- window Escape listener closes peeks and overlays
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (sidebarPeeking) {
          closeSidebarPeek()
        }
        if (peeking()) {
          hidePeek()
        }
        const state = useWorkspaceStore.getState()
        const overlayOpen =
          state.paletteOpen || state.settingsOpen || state.shortcutsOpen || Boolean(state.quickPeek?.items.length)
        if (
          !overlayOpen &&
          state.sidebarOpen &&
          typeof window !== "undefined" &&
          window.matchMedia("(max-width: 767px)").matches
        ) {
          state.toggleSidebar(false)
        }
        return
      }

      if (
        e.key === " " &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey &&
        peeking() &&
        !isEditableTarget(e.target)
      ) {
        e.preventDefault()
        peekToggle()
        return
      }

      const mod = e.metaKey || e.ctrlKey
      if (!mod) return

      const key = e.key.toLowerCase()

      if (key === "k" && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        const store = useWorkspaceStore.getState()
        const next = !store.paletteOpen
        if (next) {
          store.setSettingsOpen(false)
          store.setShortcutsOpen(false)
        }
        store.setPaletteOpen(next)
        return
      }

      if (key === "b" && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        holdFrame("hotkey")
        closeSidebarPeek()
        useWorkspaceStore.getState().toggleSidebar()
        return
      }

      if (e.key === "." && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        useWorkspaceStore.getState().toggleRightSidebar?.()
        return
      }

      if (key === "e" && e.shiftKey && !e.altKey) {
        e.preventDefault()
        useWorkspaceStore.getState().openFilesExplorer?.()
        return
      }

      if (key === "w" && !e.shiftKey && !e.altKey) {
        const state = useWorkspaceStore.getState()
        if (state.rightSidebarOpen && state.activeRightTabId) {
          e.preventDefault()
          if (!rightPanelTabsRef.current?.closeSelectedTabs()) {
            state.closeRightTab(state.activeRightTabId)
          }
        }
        return
      }

      if (e.altKey && !e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        const state = useWorkspaceStore.getState()
        const tabs = state.rightTabs
        if (state.rightSidebarOpen && tabs.length > 1) {
          e.preventDefault()
          const currentIndex = tabs.findIndex((t) => t.id === state.activeRightTabId)
          const delta = e.key === "ArrowRight" ? 1 : -1
          const nextIndex =
            currentIndex === -1
              ? 0
              : (currentIndex + delta + tabs.length) % tabs.length
          const nextTab = tabs[nextIndex]
          if (nextTab) state.selectRightTab(nextTab.id)
        }
        return
      }

      if (e.key === "," && !e.shiftKey && !e.altKey) {
        e.preventDefault()
        const store = useWorkspaceStore.getState()
        const next = !store.settingsOpen
        if (next) {
          store.setPaletteOpen(false)
          store.setShortcutsOpen(false)
        }
        store.setSettingsOpen(next)
        return
      }

      if (e.key === "/" && !e.altKey) {
        e.preventDefault()
        const store = useWorkspaceStore.getState()
        const next = !store.shortcutsOpen
        if (next) {
          store.setPaletteOpen(false)
          store.setSettingsOpen(false)
        }
        store.setShortcutsOpen(next)
        return
      }

      if (key === "n" && !e.altKey) {
        if (isEditableTarget(e.target)) return
        e.preventDefault()
        const id = createChannel("")
        openThread(id)
        navigateThread(id)
      }
    }

    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [closeSidebarPeek, navigateThread, sidebarPeeking])

  return (
    <SidebarPeekContext.Provider value={peekControl}>
      <div
        ref={setLayoutEl}
        className={cn(
          "relative flex h-dvh w-full overflow-hidden bg-page text-primary",
          className,
        )}
      >
        <a
          className="fixed start-3 top-3 z-20 -translate-x-[200vw] rounded-md bg-surface-panel px-3 py-1.5 text-body text-primary no-underline focus-visible:translate-x-0"
          href="#main"
          onClick={(e) => {
            e.preventDefault()
            document.getElementById("main")?.focus()
          }}
        >
          Skip to chat
        </a>

        {sidebarOpen && (
          <>
            <div
              aria-hidden="true"
              onClick={() => toggleSidebar(false)}
              className="dialog-backdrop fixed inset-0 z-30 md:hidden"
            />
            <button
              type="button"
              aria-label="Close sidebar"
              onClick={() => toggleSidebar(false)}
              className="fixed top-3 end-3 z-50 grid size-9 cursor-pointer place-items-center rounded-full bg-control text-primary shadow-md md:hidden"
            >
              <AppIcon icon={Cancel01Icon} className="size-4" />
            </button>
          </>
        )}

        {!sidebarOpen && (
          <div
            aria-hidden="true"
            data-sidebar-peek-sensor=""
            onPointerEnter={onSidebarPeekEnter}
            onPointerLeave={onSidebarPeekLeave}
            className="fixed inset-y-0 start-0 z-35 hidden w-3 md:block"
          />
        )}

        <ErrorBoundary variant="panel" label="sidebar">
          <ExclusiveSlot
            name="chrome.sidebar"
            props={sidebarSlotProps}
          >
            <LeftSidebar
              onNavigateThread={navigateThread}
              className={cn(
                sidebarOpen && "max-md:fixed max-md:inset-y-0 max-md:start-0 max-md:z-40",
              )}
            />
          </ExclusiveSlot>
        </ErrorBoundary>

        {!sidebarOpen && sidebarPeeking && (
          <ErrorBoundary variant="panel" label="sidebar">
            <LeftSidebar
              peek
              onNavigateThread={navigateThread}
              onPeekPointerEnter={onSidebarPeekEnter}
              onPeekPointerLeave={onSidebarPeekLeave}
              onPeekClose={closeSidebarPeek}
            />
          </ErrorBoundary>
        )}

        <main
          ref={setMainEl}
          id="main"
          tabIndex={-1}
          className={cn(
            "relative flex min-w-0 flex-1 flex-col overflow-hidden bg-page",
            effectiveRightPanelExpanded && "min-[981px]:hidden",
          )}
        >
          {header && (
            <div className="glass-header flex h-[var(--workspace-topbar-height)] shrink-0 items-center gap-2 border-b border-hairline px-3">
              <div className="min-w-0 flex-1">{header}</div>
            </div>
          )}

          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            <ErrorBoundary
              variant="page"
              label="workspace"
              resetKey={activeThreadId || "workspace"}
            >
              {children}
            </ErrorBoundary>
          </div>

          {showChatDragHideOverlay && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center bg-page/75 backdrop-blur-[1px]"
            >
              <span className="inline-flex items-center rounded-full bg-fill-danger px-3.5 py-1 text-footnote font-semibold text-on-danger shadow-md">
                Hide
              </span>
            </div>
          )}
        </main>

        {rightPanelMounted && (
          <ErrorBoundary variant="panel" label="right panel">
            <Suspense
              fallback={
                <div
                  aria-hidden="true"
                  data-l0-hold=""
                  className="hidden h-full shrink-0 border-s border-hairline bg-page min-[981px]:block"
                  style={{ width: rightSidebarWidth }}
                />
              }
            >
              <LazyChatRightPanel
                ref={rightPanelTabsRef}
                currentChannelId={activeThreadId || null}
                workspaceLayoutElement={layoutEl}
                chatPaneElement={mainEl}
                hiddenOnRoute={isNonThreadRoute}
                onDragHideChatChange={setChatDragHidePreview}
              />
            </Suspense>
          </ErrorBoundary>
        )}

        {quickPeekOpen && (
          <ErrorBoundary
            variant="silent"
            label="quick peek"
            resetKey="open"
            onError={() => useWorkspaceStore.getState().closeQuickPeek()}
          >
            <Suspense fallback={null}>
              <LazyQuickPeekDialog />
            </Suspense>
          </ErrorBoundary>
        )}

        {paletteOpen && (
          <ErrorBoundary
            variant="silent"
            label="command palette"
            onError={() => useWorkspaceStore.getState().setPaletteOpen(false)}
          >
            <Suspense fallback={null}>
              <LazyCommandPalette onNavigateThread={navigateThread} />
            </Suspense>
          </ErrorBoundary>
        )}
        {shortcutsOpen && (
          <ErrorBoundary
            variant="silent"
            label="shortcuts dialog"
            onError={() => useWorkspaceStore.getState().setShortcutsOpen(false)}
          >
            <Suspense fallback={null}>
              <LazyShortcutsDialog />
            </Suspense>
          </ErrorBoundary>
        )}
        {settingsOpen && (
          <ErrorBoundary
            variant="silent"
            label="settings dialog"
            onError={() => useWorkspaceStore.getState().setSettingsOpen(false)}
          >
            <Suspense fallback={null}>
              <LazySettingsDialog />
            </Suspense>
          </ErrorBoundary>
        )}
        <PackageKernelMount activeThreadId={activeThreadId} />
        <AdditiveSlot name="chrome.overlay" props={{ activeThreadId }} />
      </div>
    </SidebarPeekContext.Provider>
  )
}
