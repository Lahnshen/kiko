import "./index.css"
import { RegistryContext } from "@effect/atom-react"
import { RouterProvider } from "@tanstack/react-router"
import { ChannelIcon, ChannelTone, type NeedsKind, type ThreadMeta } from "@kiko/protocol"
import * as Schema from "effect/Schema"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import {
  clearHotSnapshot,
  createHotSnapshotWriter,
  readHotSnapshot,
  toHotSessionSummary,
  type HotSessionSummary,
} from "~/lib/hot-snapshot"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { installContextChipPalette } from "~/lib/context-chips"
import { installKeyboardFocusModality } from "~/lib/keyboard-focus"
import { initTheme } from "~/lib/theme"
import { CACHE_SCHEMA_VERSION } from "~/lib/idb"
import { handleChunkLoadErrors } from "~/lib/chunkReloadGuard"
import "~/lib/l0"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import { BackendConfig } from "~/backend/BackendConfig"
import { startTunnelManager } from "~/backend/tunnel/manager"
import * as LiveSync from "~/backend/LiveSync"
import { getBackendConfig } from "~/lib/backend-config"
import { runtime } from "~/lib/runtime"
import { AuthBridgeHost } from "~/backend/auth-react"
import { clerkPublishableKey } from "~/backend/clerk-key"
import { appRegistry, BackendQueriesContext } from "~/state/query-atoms"
import { initialChatChunks, router } from "~/router"
import { installLiveResize } from "~/shell/resize"
import {
  bootApp,
  getThreadStreamCursor,
  hydrateHotThread,
  noMeta,
  useAppStore,
  type Session,
} from "~/state/app-store"
import { reportAndNull } from "~/lib/expected"
import { reloadPage } from "~/lib/reload"

declare global {
  interface Window {
    __kikoBooted?: boolean
    /** Set by index.html's feature check: the browser is below the build target, and a screen already says so. */
    __kikoUnsupported?: boolean
    /** index.html's boot screen: a plain-DOM message with one action, usable before any CSS or module loads. */
    __kikoShowBootScreen?: (title: string, detail: string, label: string, act: () => void) => void
  }
}

const fixturesEnabled = import.meta.env.VITE_FIXTURES === "1" || import.meta.env.VITE_FIXTURES === "true"
const HOT_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

function showBootError(err: unknown): void {
  const detail = err instanceof Error && err.message ? err.message : String(err)
  window.__kikoShowBootScreen?.("Yuki hit a startup snag", detail, "Reload", () => reloadPage("boot-failed"))
}

const isChannelIcon = Schema.is(ChannelIcon)
const isChannelTone = Schema.is(ChannelTone)
const isNeedsKind = (value: string): value is NeedsKind =>
  value === "approval" || value === "question" || value === "secret" || value === "oauth" || value === "feedback"

function snapshotOwner(): string | undefined {
  const config = getBackendConfig()
  return config ? `${config.backendOrigin}|${config.clerkUserId}` : undefined
}

function hydrateFromHotSnapshot(): void {
  const hot = readHotSnapshot()
  const state = useAppStore.getState()
  if (!hot || (hot.sessions.length === 0 && !hot.activeThread && !hot.mainMeta) || state.sessionsLoaded) return
  // Age + owner check: never trust a stale snapshot, or one left behind by a
  // previous signed-out user on this browser (auth on but no backend owner).
  if (Date.now() - hot.savedAt > HOT_SNAPSHOT_MAX_AGE_MS) {
    clearHotSnapshot()
    return
  }
  if (hot.owner !== snapshotOwner() || (clerkPublishableKey() && !hot.owner)) {
    clearHotSnapshot()
    return
  }
  const sessions: Session[] = hot.sessions.map((item) => ({
    id: item.id,
    title: item.title,
    preview: item.preview ?? "",
    messageCount: typeof item.messageCount === "number" ? item.messageCount : item.preview ? 1 : 0,
    updatedAt: item.updatedAt,
    busy: item.busy === true,
    status: item.needs ? "needs" : item.busy ? "working" : "idle",
    plainTitle: item.title,
    needs: item.needs ?? null,
    needsKind: item.needsKind && isNeedsKind(item.needsKind) ? item.needsKind : null,
    meta: {
      ...noMeta,
      title: item.title,
      icon: item.icon && isChannelIcon(item.icon) ? item.icon : null,
      tone: item.tone && isChannelTone(item.tone) ? item.tone : null,
      unread: item.unread === true,
      pinned: item.pinned === true,
      archived: item.archived === true,
      folder: typeof item.folder === "string" ? item.folder : null,
    },
  }))
  const mainMeta: ThreadMeta | null = hot.mainMeta ? { ...noMeta, ...(hot.mainMeta as Partial<ThreadMeta>) } : null
  useAppStore.setState((s) =>
    s.sessionsLoaded
      ? s
      : {
          ...(sessions.length > 0 ? { sessions, sessionsLoaded: true } : {}),
          ...(mainMeta !== null && s.mainMeta === null ? { mainMeta } : {}),
        },
  )
  if (hot.activeThread && hot.activeThread.entries.length > 0) {
    hydrateHotThread(hot.activeThread.id, hot.activeThread.entries, {
      ...(hot.activeThread.hasOlder !== undefined ? { hasOlder: hot.activeThread.hasOlder } : {}),
      ...(hot.activeThread.stream !== undefined ? { stream: hot.activeThread.stream } : {}),
      ...(hot.activeThread.steps !== undefined ? { steps: hot.activeThread.steps } : {}),
    })
  }
}

function installHotSnapshotSync(): void {
  const writer = createHotSnapshotWriter(() => {
    const state = useAppStore.getState()
    const summaries: HotSessionSummary[] = []
    for (const session of state.sessions) {
      const summary = toHotSessionSummary(session)
      if (summary) summaries.push(summary)
    }
    const owner = snapshotOwner()
    const activeId = state.activeThreadId
    const activeCommitted = activeId ? state.committed[activeId] : undefined
    const activeThread =
      activeId && activeCommitted?.loaded && activeCommitted.entries.length > 0
        ? {
            id: activeId,
            entries: activeCommitted.entries,
            ...(Object.keys(activeCommitted.steps).length > 0 ? { steps: activeCommitted.steps } : {}),
            hasOlder: activeCommitted.hasOlder,
            stream: getThreadStreamCursor(activeId),
          }
        : undefined
    if (summaries.length === 0 && !activeThread && !state.mainMeta) return null
    return {
      schemaVersion: CACHE_SCHEMA_VERSION,
      ...(owner !== undefined ? { owner } : {}),
      sessions: summaries,
      ...(state.mainMeta ? { mainMeta: state.mainMeta as unknown as Readonly<Record<string, unknown>> } : {}),
      ...(activeThread !== undefined ? { activeThread } : {}),
    }
  })

  useAppStore.subscribe((state, prev) => {
    if (state.sessionsLoaded && state.sessions.length === 0 && !state.mainMeta) {
      // Empty (e.g. after sign-out reset): drop the snapshot instead of leaving
      // the previous user's sessions behind for the next paint.
      clearHotSnapshot()
      return
    }
    if (
      state.sessions !== prev.sessions ||
      state.mainMeta !== prev.mainMeta ||
      state.activeThreadId !== prev.activeThreadId ||
      state.committed[state.activeThreadId] !== prev.committed[prev.activeThreadId]
    ) {
      writer.schedule()
    }
  })
}

const APP_STYLESHEET_TIMEOUT_MS = 2_500

/** The build loads the app stylesheet without blocking first paint (vite/build-guards.ts); React renders once it applies or times out. */
function appStylesheet(): Promise<void> {
  const link = document.getElementById("kiko-app-css")
  if (!(link instanceof HTMLLinkElement) || (link.rel === "stylesheet" && link.sheet)) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      resolve()
    }
    const timer = window.setTimeout(() => {
      if (link.rel === "preload") link.rel = "stylesheet"
      finish()
    }, APP_STYLESHEET_TIMEOUT_MS)
    const onLoad = () => {
      if (link.rel === "stylesheet" && link.sheet) {
        finish()
        return
      }
      if (link.rel === "preload") {
        link.rel = "stylesheet"
      }
      if (link.sheet) {
        finish()
        return
      }
      link.addEventListener("load", finish, { once: true })
    }
    link.addEventListener("load", onLoad, { once: true })
    link.addEventListener("error", finish, { once: true })
  })
}

function seedServiceWorkerCache(): void {
  const unsent: string[] = []
  const send = (urls: readonly string[]) => {
    const worker = navigator.serviceWorker.controller
    if (worker) worker.postMessage({ type: "loaded-assets", urls })
    else unsent.push(...urls)
  }
  new PerformanceObserver((list) => {
    const urls = list.getEntries().filter((entry) => (entry as PerformanceResourceTiming).workerStart === 0).map((entry) => entry.name)
    if (urls.length > 0) send(urls)
  }).observe({ type: "resource", buffered: true })
  navigator.serviceWorker.addEventListener("controllerchange", () => send(unsent.splice(0)), { once: true })
}

async function start(): Promise<void> {
  if (window.__kikoUnsupported) return
  startTunnelManager()
  const chatBoot = true
  handleChunkLoadErrors()
  initTheme()
  installContextChipPalette()
  installKeyboardFocusModality()
  installLiveResize(150)
  if (fixturesEnabled) {
    try {
      const { installFixtures } = await import("./fixtures/install")
      installFixtures()
    } catch (err) {
      console.error("[fixtures] Failed to install fixtures, continuing boot:", err)
    }
  } else {
    if (chatBoot) {
      hydrateFromHotSnapshot()
      installHotSnapshotSync()
    }
    // Production builds ship a versioned shell worker (vite/service-worker.ts): register immediately without waiting
    // on `window.load` so a stalled subresource or stale cached shell never blocks an updated SW from installing.
    if (import.meta.env.PROD && "serviceWorker" in navigator) {
      seedServiceWorkerCache()
      void navigator.serviceWorker.register("/sw.js").catch(reportAndNull)
    }
  }

  // Boots the app's services now (B3: the socket dials in parallel with the first render), and the store boots once a
  // backend is known: at once for a returning user's cached config, after onboarding for a new one.
  if (chatBoot) {
    runtime.runFork(Layer.launch(LiveSync.layer))
    // A returning user's stored config is already known: start the IndexedDB boot read immediately so the full
    // cached transcript and stream cursor are in memory before the socket opens. Onboarding users still wait for
    // their backend config through the stream below.
    if (getBackendConfig() !== null) bootApp()
    runtime.runFork(
      Effect.flatMap(BackendConfig, (config) =>
        config.connectionChanges.pipe(
          Stream.filter((stored) => Option.isSome(stored) || !clerkPublishableKey()),
          Stream.runHead,
          Effect.andThen(Effect.sync(bootApp)),
        ),
      ),
    )
  }

  const styles = appStylesheet()
  if (window.__kikoL0 && initialChatChunks) {
    // Give already cached route modules a chance to settle in parallel with CSS.
    // A slow chunk must still reach the shell's own error and loading boundaries.
    await Promise.race([initialChatChunks, new Promise((resolve) => window.setTimeout(resolve, 150))])
  }
  await styles
  const rootEl = document.getElementById("app")
  if (rootEl) {
    rootEl.innerHTML = ""
    createRoot(rootEl, {
      onUncaughtError: (error) => {
        console.error("[boot] Uncaught render error:", error)
        showBootError(error)
      },
    }).render(
      <StrictMode>
        <ErrorBoundary variant="page" label="Kiko">
          {chatBoot && <AuthBridgeHost />}
          <RegistryContext.Provider value={appRegistry}>
            <BackendQueriesContext value={chatBoot}>
              <RouterProvider router={router} />
            </BackendQueriesContext>
          </RegistryContext.Provider>
        </ErrorBoundary>
      </StrictMode>,
    )
    window.__kikoBooted = true
    performance.mark?.("react-render")
  }
}

void start().catch((err) => {
  console.error("[boot] Fatal startup error:", err)
  showBootError(err)
})
