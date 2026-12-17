import { ArrowTurnBackwardIcon, RefreshIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  redirect,
  useLocation,
  useNavigate,
  useParams,
  type ErrorComponentProps,
} from "@tanstack/react-router"
import { MAIN_THREAD_ID } from "@kiko/protocol"
import { Suspense, useCallback, useEffect, useState, type ReactNode } from "react"
import { cachedOwner, useKikoAuth } from "~/backend/auth-react"
import { cn } from "~/lib/utils"
import { onboardingFlag } from "~/lib/onboarding-flag"
import { useProvidersQuery } from "~/state/queries"
import { AnchoredToastProvider, ToastProvider } from "~/components/ui/toast"
import { TooltipProvider } from "~/components/ui/tooltip"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { chunkLoadState, isChunkLoadError, lazyChunk, preloadChunk } from "~/lib/chunkReloadGuard"
import { loadComposer, loadExplore, loadRoutineDetail, loadRoutines } from "~/lib/route-chunks"
import { reloadPage } from "~/lib/reload"

const loadAppShell = () => import("~/shell/AppShell")
const loadThreadScreen = () => import("~/chat/ThreadScreen")

const LazyOnboardingOverlay = lazyChunk(
  () => import("~/shell/OnboardingOverlay"),
  (m) => m.OnboardingOverlay,
)
const LazyAppShell = lazyChunk(loadAppShell, (m) => m.AppShell)
const LazyLightboxHost = lazyChunk(() =>
  import("~/chat/transcript/Lightbox").then((m) => ({ default: m.LightboxHost })),
)
const LazyThreadScreen = lazyChunk(loadThreadScreen, (m) => m.ThreadScreen)

const LazyExplorePage = lazyChunk(loadExplore, (m) => m.ExplorePage)
const LazyExploreCategoryPage = lazyChunk(loadExplore, (m) => m.ExploreCategoryPage)
const LazyYourPluginsPage = lazyChunk(loadExplore, (m) => m.YourPluginsPage)
const LazyConnectorDetailPage = lazyChunk(loadExplore, (m) => m.ConnectorDetailPage)
const LazyPluginDetailPage = lazyChunk(loadExplore, (m) => m.PluginDetailPage)
const LazySkillDetailPage = lazyChunk(loadExplore, (m) => m.SkillDetailPage)
const LazyScheduledTasksPage = lazyChunk(loadRoutines, (m) => m.ScheduledTasksPage)
const LazyRoutineDetailPage = lazyChunk(() =>
  loadRoutineDetail().then((m) => ({ default: m.RoutineDetailPage })),
)
const LazySlatePage = lazyChunk(() => import("~/slate/SlatePage"), (m) => m.SlatePage)
const LazySlateIndexPage = lazyChunk(() => import("~/slate/SlateIndexPage"))
const LazyPackagePage = lazyChunk(() => import("~/packages/PackagePage"), (m) => m.PackagePage)
const LazyMcpOAuthCallbackPage = lazyChunk(() => import("~/pages/McpOAuthCallbackPage"))

function PageSuspense({ children }: { readonly children: ReactNode }) {
  const { pathname } = useLocation()
  return (
    <ErrorBoundary variant="page" resetKey={pathname} label="page">
      {/* A route's chunk is prefetched while the shell idles, so this is rarely seen; it holds the page's place
          without text: a skeleton for a load this short would only flash. */}
      <Suspense fallback={<div className="h-full" data-l0-hold="" aria-busy="true" aria-label="Loading page" />}>
        {children}
      </Suspense>
    </ErrorBoundary>
  )
}

function YukiBootSplash({ busy = false }: { readonly busy?: boolean }) {
  return (
    <div
      className="flex h-dvh w-full items-center justify-center bg-page"
      aria-busy={busy || undefined}
    >
      <img
        src="/brand/yuki-fuji.svg"
        alt=""
        aria-hidden="true"
        width={56}
        height={56}
        className="h-14 w-14 select-none opacity-85"
      />
    </div>
  )
}

const isSlatePath = (pathname: string) =>
  pathname === "/a" || pathname.startsWith("/a/") || pathname.startsWith("/s/")

if (typeof window !== "undefined") {
  const path = window.location.pathname
  if (path !== "/mcp/oauth/callback" && !isSlatePath(path)) {
    void loadAppShell()
      .then(() => {
        if (path === "/" || path.startsWith("/c/")) {
          preloadChunk(loadThreadScreen)
          preloadChunk(loadComposer)
        } else if (path.startsWith("/routines") || path.startsWith("/scheduled")) {
          preloadChunk(loadRoutines)
        } else if (path.startsWith("/explore")) {
          preloadChunk(loadExplore)
        }
      })
      .catch(() => {})
  }
}

function StandalonePage() {
  return (
    <PageSuspense>
      <LazyMcpOAuthCallbackPage />
    </PageSuspense>
  )
}

function AppRootLayout() {
  const { pathname } = useLocation()
  if (pathname === "/mcp/oauth/callback") {
    return <StandalonePage />
  }
  return <MainAppLayout pathname={pathname} />
}

function MainAppLayout({ pathname }: { readonly pathname: string }) {
  const navigate = useNavigate()
  const auth = useKikoAuth()
  const owner = cachedOwner(auth)
  const flagUser = auth.userId ?? owner
  const [completedFor, setCompletedFor] = useState<string | null>(null)
  const flag = completedFor === flagUser ? "done" : onboardingFlag(flagUser)
  const askBackend = auth.enabled && owner !== null && flag === "unknown"
  const providers = useProvidersQuery(askBackend)
  const backendVerdict = !askBackend || providers.data === undefined ? null : providers.data.some((provider) => provider.configured) ? "done" : "needed"
  const [onboardingFor, setOnboardingFor] = useState<string | null>(null)
  if (backendVerdict === "needed" && onboardingFor !== flagUser) setOnboardingFor(flagUser)
  const [showedOnboarding, setShowedOnboarding] = useState(false)
  const [revealPhase, setRevealPhase] = useState<"idle" | "revealing" | "settled">("idle")

  const handleNavigateThread = useCallback(
    (id: string) => {
      if (id === MAIN_THREAD_ID) {
        void navigate({ to: "/" })
      } else {
        void navigate({ to: "/c/$id", params: { id } })
      }
    },
    [navigate],
  )

  const handleOnboardingComplete = useCallback(() => {
    setCompletedFor(flagUser)
    setRevealPhase("revealing")
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        setRevealPhase("settled")
      })
    })
    window.setTimeout(() => {
      setRevealPhase("idle")
    }, 240)
  }, [flagUser])

  const isSlateRoute = isSlatePath(pathname)
  const isCallbackRoute = pathname === "/connect/callback"
  // Stale-while-revalidate: a returning user's app renders from cache at once; only a confirmed sign-out or another
  // user's backend (BackendSync clears it) sends them to onboarding. Clerk loading never blocks or flips the app.
  const needsOnboarding =
    auth.enabled &&
    (isCallbackRoute ||
      owner === null ||
      flag === "restart" ||
      (flag === "unknown" && (onboardingFor === flagUser || (backendVerdict === null && showedOnboarding))))
  if (needsOnboarding !== showedOnboarding) setShowedOnboarding(needsOnboarding)

  return (
    <TooltipProvider>
      <ToastProvider position="top-right">
        <AnchoredToastProvider>
          {!needsOnboarding && (
            isSlateRoute ? (
              <div className="h-dvh w-full overflow-hidden">
                <Outlet />
              </div>
            ) : (
              <div
                className={cn(
                  // Opacity only: only active during the brief post-onboarding reveal.
                  "h-dvh w-full",
                  revealPhase !== "idle" && "transition-opacity duration-200 ease-out",
                  revealPhase === "revealing" ? "opacity-0" : "opacity-100",
                )}
              >
                <Suspense fallback={<YukiBootSplash />}>
                  <LazyAppShell pathname={pathname} onNavigateThread={handleNavigateThread}>
                    <Outlet />
                  </LazyAppShell>
                </Suspense>
                {/* Isolated boundary: a Lightbox chunk failure must never take down AppShell. */}
                <ErrorBoundary variant="silent" label="lightbox">
                  <Suspense fallback={null}>
                    <LazyLightboxHost />
                  </Suspense>
                </ErrorBoundary>
              </div>
            )
          )}

          {(needsOnboarding || revealPhase !== "idle") && (
            <Suspense fallback={<YukiBootSplash busy />}>
              <LazyOnboardingOverlay
                key={auth.userId ?? "signed-out"}
                exiting={!needsOnboarding}
                onComplete={handleOnboardingComplete}
                onNavigateExplore={() => void navigate({ to: "/explore" })}
                onClearCallbackUrl={() => {
                  if (window.location.pathname === "/connect/callback") {
                    void navigate({ to: "/", replace: true })
                  }
                }}
              />
            </Suspense>
          )}
        </AnchoredToastProvider>
      </ToastProvider>
    </TooltipProvider>
  )
}

function MainThreadRoute() {
  return (
    <PageSuspense>
      <LazyThreadScreen sessionId={MAIN_THREAD_ID} />
    </PageSuspense>
  )
}

function ChannelThreadRoute() {
  const { id } = useParams({ from: "/c/$id" })
  return (
    <PageSuspense>
      <LazyThreadScreen sessionId={id} />
    </PageSuspense>
  )
}

function PackagePageRoute() {
  const params = useParams({ from: "/p/$" })
  return (
    <PageSuspense>
      <LazyPackagePage packageId={params._splat ?? ""} />
    </PageSuspense>
  )
}

function SlatePageRoute() {
  const { slug } = useParams({ from: "/a/$slug" })
  return (
    <PageSuspense>
      <LazySlatePage slug={slug} />
    </PageSuspense>
  )
}

function SlateIndexRoute() {
  return (
    <PageSuspense>
      <LazySlateIndexPage />
    </PageSuspense>
  )
}

function ConnectCallbackRoute() {
  const navigate = useNavigate()
  const { enabled: authEnabled } = useKikoAuth()

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- redirects through the router when auth is off and the callback has no flow
  useEffect(() => {
    // Without auth there is no onboarding flow to handle the callback; go home cleanly.
    if (!authEnabled) {
      void navigate({ to: "/", replace: true })
    }
  }, [authEnabled, navigate])

  // With auth, handled seamlessly inside OnboardingOverlay in AppRootLayout.
  return null
}

const rootRoute = createRootRoute({
  component: AppRootLayout,
})

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: MainThreadRoute,
})

interface ChatSearch {
  readonly agent?: string
}

function validateChatSearch(search: Record<string, unknown>): ChatSearch {
  const agent = typeof search.agent === "string" && search.agent ? search.agent : undefined
  return agent ? { agent } : {}
}

const chatRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/c/$id",
  validateSearch: validateChatSearch,
  component: ChannelThreadRoute,
})

const exploreRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/explore",
  component: () => (
    <PageSuspense>
      <LazyExplorePage />
    </PageSuspense>
  ),
})

const exploreCategoryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/explore/category/$slug",
  component: () => (
    <PageSuspense>
      <LazyExploreCategoryPage />
    </PageSuspense>
  ),
})

const explorePluginsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/explore/plugins",
  component: () => (
    <PageSuspense>
      <LazyYourPluginsPage />
    </PageSuspense>
  ),
})

const exploreConnectorRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/explore/connectors/$id",
  remountDeps: ({ params }) => params,
  component: () => (
    <PageSuspense>
      <LazyConnectorDetailPage />
    </PageSuspense>
  ),
})

// Canonical param is $id; PluginDetailPage reads `params.id ?? params.slug`.
const explorePluginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/explore/plugins/$id",
  remountDeps: ({ params, search }) => ({ params, search }),
  component: () => (
    <PageSuspense>
      <LazyPluginDetailPage />
    </PageSuspense>
  ),
})

// Canonical param is $id; SkillDetailPage reads `params.id ?? params.name`.
const exploreSkillRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/explore/skills/$id",
  component: () => (
    <PageSuspense>
      <LazySkillDetailPage />
    </PageSuspense>
  ),
})

const connectCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/connect/callback",
  component: ConnectCallbackRoute,
})

interface RoutinesSearch {
  readonly tab?: "yours" | "templates"
  readonly new?: "1"
}

function validateRoutinesSearch(search: Record<string, unknown>): RoutinesSearch {
  const tab = search.tab === "yours" || search.tab === "templates" ? search.tab : undefined
  const isNew = search.new === "1" || search.new === 1 ? "1" : undefined
  return {
    ...(tab ? { tab } : {}),
    ...(isNew ? { new: isNew } : {}),
  }
}

const routinesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/routines",
  validateSearch: validateRoutinesSearch,
  component: () => (
    <PageSuspense>
      <LazyScheduledTasksPage />
    </PageSuspense>
  ),
})

const routineDetailRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/routines/$id",
  remountDeps: ({ params }) => params,
  component: () => (
    <PageSuspense>
      <LazyRoutineDetailPage />
    </PageSuspense>
  ),
})

// Routine detail with a selected run; RoutineDetailPage seeds its selected
// run from params.runId (deep link) and remounts when the run changes.
const routineRunRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/routines/$id/runs/$runId",
  remountDeps: ({ params }) => params,
  component: () => (
    <PageSuspense>
      <LazyRoutineDetailPage />
    </PageSuspense>
  ),
})

const packageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/p/$",
  component: PackagePageRoute,
})

const slateIndexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/a",
  component: SlateIndexRoute,
})

const slateRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/a/$slug",
  component: SlatePageRoute,
})

const slateLegacyRedirectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/s/$slug",
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/a/$slug", params: { slug: params.slug }, replace: true })
  },
})

const slateLegacySubpathRedirectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/s/$slug/$",
  beforeLoad: ({ params }) => {
    throw redirect({ to: "/a/$slug", params: { slug: params.slug }, replace: true })
  },
})

function FallbackRoute() {
  return (
    <PageSuspense>
      <LazyThreadScreen sessionId={MAIN_THREAD_ID} />
    </PageSuspense>
  )
}

const fallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "$",
  component: FallbackRoute,
})

const routeTree = rootRoute.addChildren([
  indexRoute,
  chatRoute,
  exploreRoute,
  exploreCategoryRoute,
  explorePluginsRoute,
  exploreConnectorRoute,
  explorePluginRoute,
  exploreSkillRoute,
  connectCallbackRoute,
  routinesRoute,
  routineDetailRoute,
  routineRunRoute,
  packageRoute,
  slateIndexRoute,
  slateRoute,
  slateLegacyRedirectRoute,
  slateLegacySubpathRedirectRoute,
  fallbackRoute,
])

function DefaultErrorComponent({ error, reset }: ErrorComponentProps) {
  const chunkError = isChunkLoadError(error)
  const title = chunkError ? "Part of Yuki didn't load" : "Something went wrong"
  const detail = chunkError
    ? chunkLoadState.reloadScheduled ? "Yuki was updated. Reloading…" : "A file didn't download. Check your connection, then reload."
    : error instanceof Error && error.message
      ? error.message
      : "An unexpected error occurred."
  return (
    <div className="flex min-h-full flex-1 items-center justify-center p-6">
      <div className="w-full max-w-md rounded-xl bg-fill-ghost-hover p-6 text-center">
        <h2 className="m-0 font-title text-heading font-normal text-primary">{title}</h2>
        <p className="mt-2 mb-5 break-words text-footnote text-secondary">{detail}</p>
        <div className="flex items-center justify-center gap-2">
          {chunkError ? (
            <button
              type="button"
              onClick={() => reloadPage(chunkError ? "chunk-load-failed" : "crashed")}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-fill-primary-cta px-3.5 text-footnote text-on-primary-cta transition-opacity duration-fast hover:opacity-90"
            >
              <AppIcon icon={RefreshIcon} className="size-3.5" />
              <span>Reload</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={reset}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-fill-primary-cta px-3.5 text-footnote text-on-primary-cta transition-opacity duration-fast hover:opacity-90"
              >
                <AppIcon icon={ArrowTurnBackwardIcon} className="size-3.5" />
                <span>Try again</span>
              </button>
              <button
                type="button"
                onClick={() => reloadPage(chunkError ? "chunk-load-failed" : "crashed")}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-fill-ghost-selected px-3.5 text-footnote text-primary transition-colors duration-fast hover:bg-fill-control"
              >
                <AppIcon icon={RefreshIcon} className="size-3.5" />
                <span>Reload</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function DefaultNotFoundComponent() {
  return (
    <div className="flex min-h-full flex-1 items-center justify-center p-6">
      <div className="w-full max-w-md rounded-xl bg-fill-ghost-hover p-6 text-center">
        <h2 className="m-0 font-title text-heading font-normal text-primary">Page not found</h2>
        <p className="mt-2 mb-5 break-words text-footnote text-secondary">
          The requested page does not exist or may have moved.
        </p>
        <Link
          to="/"
          className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-fill-primary-cta px-3.5 text-footnote text-on-primary-cta transition-opacity duration-fast hover:opacity-90"
        >
          <span>Back to chat</span>
        </Link>
      </div>
    </div>
  )
}

export const router = createRouter({
  routeTree,
  defaultPreload: "intent",
  defaultErrorComponent: DefaultErrorComponent,
  defaultNotFoundComponent: DefaultNotFoundComponent,
})

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router
  }
}
