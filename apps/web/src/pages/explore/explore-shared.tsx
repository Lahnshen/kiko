import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  BookOpen01Icon,
  Briefcase01Icon,
  Calendar03Icon,
  ChartUpIcon,
  Clock01Icon,
  CodeIcon,
  ComputerTerminal01Icon,
  CpuIcon,
  Database01Icon,
  File02Icon,
  FlashIcon,
  FolderCodeIcon,
  Globe02Icon,
  Layers01Icon,
  Message01Icon,
  PaintBoardIcon,
  Shield01Icon,
  SidebarLeft01Icon,
  SparklesIcon,
  Tick02Icon,
  UserMultipleIcon,
  Wrench01Icon,
} from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import type { CatalogItem, CatalogItemKind, ManagedHubSpec, McpServerView } from "~/state/queries"
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react"
import { cn } from "~/lib/utils"
import { Skeleton, SkeletonCircle, SkeletonLine } from "~/components/ui/skeleton"
import { useWorkspaceStore } from "~/state/workspace-store"

export const COMPOSIO_CONNECT_MCP_URL = "https://connect.composio.dev/mcp"

export function isComposioEndpointUrl(url: string | undefined | null): boolean {
  if (!url) return false
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === "connect.composio.dev" || host === "mcp.composio.dev"
  } catch {
    const lower = url.trim().toLowerCase()
    return lower.startsWith("https://connect.composio.dev") || lower.startsWith("https://mcp.composio.dev")
  }
}

export function isComposioCatalogItem(item: {
  readonly id?: string
  readonly connectorUrl?: string
}): boolean {
  if (item.id?.startsWith("hub:")) return false
  const url = item.connectorUrl?.trim().replace(/\/+$/, "").toLowerCase() ?? ""
  return Boolean(
    item.id?.startsWith("composio:") ||
      url === COMPOSIO_CONNECT_MCP_URL ||
      url.startsWith("https://mcp.composio.dev"),
  )
}

export function useDebouncedValue<T>(value: T, delayMs = 200): T {
  const [debounced, setDebounced] = useState(value)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- debounce timer for search input
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs)
    return () => window.clearTimeout(timer)
  }, [value, delayMs])
  return debounced
}

export function isMcpServerConnected(server: McpServerView | undefined): boolean {
  if (
    !server ||
    !server.enabled ||
    server.authUrl ||
    server.connectionState === "authenticating" ||
    server.lastFailureKind === "auth"
  ) {
    return false
  }
  return (
    server.connectionState === "connected" ||
    server.connectionState === "ready" ||
    (server.toolCount !== null && server.toolCount !== undefined && server.toolCount > 0)
  )
}

export function isMcpServerNeedsAuth(server: McpServerView | undefined): boolean {
  if (!server) return false
  return server.lastFailureKind === "auth" || Boolean(server.authUrl)
}

export const EXPLORE_PAGE_SHELL_CLASS =
  "flex h-full flex-col overflow-hidden bg-canvas"
export const EXPLORE_SCROLL_AREA_CLASS =
  "min-h-0 flex-1 overflow-y-auto overflow-x-hidden [scrollbar-color:var(--yk-n-6)_transparent] [scrollbar-width:thin]"
export const EXPLORE_PAGE_INNER_CLASS =
  "mx-auto w-full max-w-[900px] px-6 pt-11 pb-20"
export const EXPLORE_DETAIL_INNER_CLASS =
  "mx-auto w-full max-w-[900px] px-6 pt-10 pb-20"
export const EXPLORE_SKILL_INNER_CLASS =
  "mx-auto w-full max-w-[940px] px-6 pt-10 pb-20"
export const EXPLORE_DETAIL_META_CLASS =
  "mt-4 flex flex-wrap items-center gap-x-[18px] gap-y-1.5 text-footnote text-muted sm:ml-[76px]"
export const EXPLORE_META_LINK_CLASS =
  "inline-flex items-center gap-1 text-secondary transition-colors duration-fast hover:text-primary"

export function isHiddenCategory(category: string | null | undefined): boolean {
  const norm = category?.trim().toLowerCase() ?? ""
  return !norm || norm === "other" || norm === "general"
}

export const PRIMARY_PILL_BUTTON_CLASS =
  "inline-flex h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-pill [background:var(--yk-btn-primary)] px-[18px] text-body font-control text-white transition-colors duration-fast ease-out hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)] disabled:pointer-events-none disabled:opacity-disabled"

export const SECONDARY_PILL_BUTTON_CLASS =
  "inline-flex h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-pill bg-control px-3.5 text-body font-control text-primary transition-colors duration-fast ease-out hover:bg-control-hover active:bg-control-pressed disabled:pointer-events-none disabled:opacity-disabled"

export const ICON_BUTTON_CLASS =
  "grid size-[34px] shrink-0 cursor-pointer place-items-center rounded-pill bg-transparent text-secondary transition-colors duration-fast ease-out hover:bg-hover hover:text-primary active:bg-pressed disabled:pointer-events-none disabled:opacity-disabled"

export const CREATE_WITH_YUKI_PROMPT =
  "Help me create a new custom plugin or skill for my workspace. Ask what workflow I want to automate, then scaffold the manifest, skills, and slash commands."

interface BrandTileSpec {
  readonly src: string
  /** True for monochrome `simple-icons_*.svg` marks (`fill="currentColor"`) so they render crisp white on Tock's dark surface. */
  readonly mono?: boolean
  /** True when the logo already fills its own colored rounded canvas and should bleed edge-to-edge. */
  readonly fullBleed?: boolean
}

const BRAND_LOGO_MAP: Readonly<Record<string, BrandTileSpec>> = {
  anthropic: { src: "/brand/logos/simple-icons_anthropic.svg", mono: true },
  arxiv: { src: "/brand/logos/simple-icons_arxiv.svg", mono: true },
  cloudflare: { src: "/brand/logos/logos_cloudflare-icon.svg" },
  composio: { src: "/brand/logos/logos_composio.svg" },
  figma: { src: "/brand/logos/logos_figma.svg" },
  flovia: { src: "/brand/logos/logos_flovia.svg", mono: true },
  github: { src: "/brand/logos/simple-icons_github.svg", mono: true },
  gmail: { src: "/brand/logos/logos_google-gmail.svg" },
  "google-gmail": { src: "/brand/logos/logos_google-gmail.svg" },
  "google-calendar": { src: "/brand/logos/logos_google-calendar.svg" },
  googlecalendar: { src: "/brand/logos/logos_google-calendar.svg" },
  gcal: { src: "/brand/logos/logos_google-calendar.svg" },
  "google-cloud": { src: "/brand/logos/logos_google-cloud.svg" },
  googlecloud: { src: "/brand/logos/logos_google-cloud.svg" },
  gcloud: { src: "/brand/logos/logos_google-cloud.svg" },
  "google-drive": { src: "/brand/logos/logos_google-drive.svg" },
  googledrive: { src: "/brand/logos/logos_google-drive.svg" },
  gdrive: { src: "/brand/logos/logos_google-drive.svg" },
  "google-scholar": { src: "/brand/logos/simple-icons_googlescholar.svg", mono: true },
  googlescholar: { src: "/brand/logos/simple-icons_googlescholar.svg", mono: true },
  linear: { src: "/brand/logos/simple-icons_linear.svg", mono: true },
  medium: { src: "/brand/logos/simple-icons_medium.svg", mono: true },
  monid: { src: "/brand/logos/logos_monid.svg", fullBleed: true },
  notion: { src: "/brand/logos/simple-icons_notion.svg", mono: true },
  npm: { src: "/brand/logos/logos_npm-icon.svg" },
  openai: { src: "/brand/logos/simple-icons_openai.svg", mono: true },
  posthog: { src: "/brand/logos/logos_posthog-icon.svg" },
  reddit: { src: "/brand/logos/simple-icons_reddit.svg", mono: true },
  "semantic-scholar": { src: "/brand/logos/simple-icons_semanticscholar.svg", mono: true },
  semanticscholar: { src: "/brand/logos/simple-icons_semanticscholar.svg", mono: true },
  sentry: { src: "/brand/logos/logos_sentry-icon.svg" },
  slack: { src: "/brand/logos/logos_slack-icon.svg" },
  stripe: { src: "/brand/logos/logos_stripe.svg" },
  substack: { src: "/brand/logos/simple-icons_substack.svg", mono: true },
  techcrunch: { src: "/brand/logos/simple-icons_techcrunch.svg", mono: true },
  vercel: { src: "/brand/logos/simple-icons_vercel.svg", mono: true },
  wikipedia: { src: "/brand/logos/simple-icons_wikipedia.svg", mono: true },
  x: { src: "/brand/logos/simple-icons_x.svg", mono: true },
  twitter: { src: "/brand/logos/simple-icons_x.svg", mono: true },
  "x-twitter": { src: "/brand/logos/simple-icons_x.svg", mono: true },
  ycombinator: { src: "/brand/logos/simple-icons_ycombinator.svg", mono: true },
  "hacker-news": { src: "/brand/logos/simple-icons_ycombinator.svg", mono: true },
  youtube: { src: "/brand/logos/logos_youtube-icon.svg" },
}

const TINT_ICON_CLASSES = [
  "text-tint-blue",
  "text-tint-green",
  "text-tint-violet",
  "text-tint-orange",
  "text-tint-rose",
  "text-tint-aqua",
  "text-tint-yellow",
  "text-tint-red",
] as const

function hashString(input: string): number {
  let hash = 0
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0
  }
  return Math.abs(hash)
}

/** Exact normalized brand key matching only (never loose substring matching like "x" inside "docx"). */
export function matchBrandLogo(nameOrSlug: string): BrandTileSpec | null {
  const cleaned = nameOrSlug
    .trim()
    .toLowerCase()
    .replace(/^composio:/, "")
    .replace(/^connector:[^:]+:/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  if (!cleaned) return null
  if (BRAND_LOGO_MAP[cleaned]) return BRAND_LOGO_MAP[cleaned]
  const compact = cleaned.replace(/-/g, "")
  if (BRAND_LOGO_MAP[compact]) return BRAND_LOGO_MAP[compact]
  // Match namespace suffix like "io-github-linear-linear" or "com-stripe-mcp" by exact last/first non-generic token
  const parts = cleaned.split("-").filter(Boolean)
  if (parts.length >= 2) {
    const lastTwo = `${parts[parts.length - 2]}-${parts[parts.length - 1]}`
    if (BRAND_LOGO_MAP[lastTwo]) return BRAND_LOGO_MAP[lastTwo]
    const last = parts[parts.length - 1]!
    if (last.length >= 3 && BRAND_LOGO_MAP[last]) return BRAND_LOGO_MAP[last]
  }
  return null
}

export function slugifyCategory(category: string): string {
  return category
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

export function formatCategoryTitle(slug: string): string {
  return slug
    .split("-")
    .filter(Boolean)
    .map((part) => (part === "ai" ? "AI" : part === "and" ? "and" : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(" ")
}

export function formatRelativeTime(timestampMs: number | null | undefined): string {
  if (!timestampMs) return "Never"
  const diffSec = Math.round((Date.now() - timestampMs) / 1000)
  if (diffSec < 0) {
    const aheadMin = Math.round(Math.abs(diffSec) / 60)
    if (aheadMin < 1) return "in <1m"
    if (aheadMin < 60) return `in ${aheadMin}m`
    const aheadHr = Math.round(aheadMin / 60)
    if (aheadHr < 24) return `in ${aheadHr}h`
    return `in ${Math.round(aheadHr / 24)}d`
  }
  if (diffSec < 60) return "just now"
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay === 1) return "1 day ago"
  if (diffDay < 30) return `${diffDay} days ago`
  return new Date(timestampMs).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

export function formatShortDate(timestampMs: number | null | undefined): string {
  if (!timestampMs) return "—"
  return new Date(timestampMs).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  })
}

export function extractHost(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).host.replace(/^www\./, "")
  } catch {
    return null
  }
}

export function extractRepoSlug(repoUrl: string | null | undefined): string | null {
  if (!repoUrl) return null
  try {
    const parsed = new URL(repoUrl)
    const parts = parsed.pathname.split("/").filter(Boolean)
    if (parts.length >= 2) return `${parts[0]}/${parts[1]}`
    return parsed.host
  } catch {
    return repoUrl
  }
}

export type TileSourceBadge =
  | { readonly kind: "direct"; readonly label: string }
  | { readonly kind: "hub"; readonly hubId: string; readonly hubName: string; readonly logoUrl?: string }
  | { readonly kind: "anthropic" }
  | { readonly kind: "you"; readonly initial?: string }

function CornerBadge({
  badge,
  compact = false,
}: {
  readonly badge: TileSourceBadge
  readonly compact?: boolean
}): ReactElement {
  const posSize = compact
    ? "size-[15px] -right-1 -bottom-1"
    : "size-[18px] -right-[5px] -bottom-[5px]"
  const cutout = "shadow-[0_0_0_2px_var(--yk-bg-canvas)]"

  if (badge.kind === "direct") {
    return (
      <span
        title={`Official ${badge.label} connector`}
        className={cn(
          "pointer-events-auto absolute grid place-items-center rounded-full bg-raised text-primary",
          posSize,
          cutout,
        )}
      >
        <AppIcon icon={Tick02Icon} className={compact ? "size-2.5" : "size-[11px]"} strokeWidth={2.4} />
      </span>
    )
  }

  if (badge.kind === "anthropic") {
    return (
      <span
        title="Made by Anthropic"
        className={cn(
          "pointer-events-auto absolute grid place-items-center rounded-full bg-raised p-[3px]",
          posSize,
          cutout,
        )}
      >
        <img
          src="/brand/logos/simple-icons_anthropic.svg"
          alt=""
          className="size-full object-contain brightness-0 invert"
        />
      </span>
    )
  }

  if (badge.kind === "you") {
    return (
      <span
        title="Made by you"
        className={cn(
          "pointer-events-auto absolute grid place-items-center rounded-full bg-[var(--yk-a-500)] text-3xs font-medium text-white",
          posSize,
          cutout,
        )}
      >
        {(badge.initial?.trim().charAt(0) || "Y").toUpperCase()}
      </span>
    )
  }

  const hubBrand = matchBrandLogo(badge.hubId)
  const hubSrc = badge.logoUrl ?? hubBrand?.src
  return (
    <span
      title={`Comes through ${badge.hubName}`}
      className={cn(
        "pointer-events-auto absolute grid place-items-center overflow-hidden rounded-full bg-raised p-0.5",
        posSize,
        cutout,
      )}
    >
      {hubSrc ? (
        <img src={hubSrc} alt="" className="size-full rounded-full object-contain" />
      ) : (
        <span className="text-3xs font-medium text-primary">
          {(badge.hubName.charAt(0) || "H").toUpperCase()}
        </span>
      )}
    </span>
  )
}

export function resolveItemBadge(
  item: {
    readonly kind: CatalogItemKind | "routine"
    readonly id?: string
    readonly name: string
    readonly publisher?: string
    readonly connectorUrl?: string
    readonly sourceId?: string
    readonly repoUrl?: string
    readonly verified?: boolean
    readonly official?: boolean
  },
  managedHubs?: readonly ManagedHubSpec[],
  preferredHubId?: string | null,
): TileSourceBadge | null {
  if (item.kind === "routine") return null
  if (item.kind === "connector") {
    if (item.id?.startsWith("hub:")) return null
    if (preferredHubId && preferredHubId !== "direct") {
      const hub = managedHubs?.find((h) => h.id === preferredHubId)
      return {
        kind: "hub",
        hubId: preferredHubId,
        hubName: hub?.name ?? formatCategoryTitle(preferredHubId),
        ...(hub?.logoUrl ? { logoUrl: hub.logoUrl } : {}),
      }
    }
    if (isComposioCatalogItem(item)) {
      const hub = managedHubs?.find((h) => h.id === "composio")
      return {
        kind: "hub",
        hubId: "composio",
        hubName: hub?.name ?? "Composio",
        ...(hub?.logoUrl ? { logoUrl: hub.logoUrl } : {}),
      }
    }
    const url = (item.connectorUrl ?? "").toLowerCase()
    const matchedHub = managedHubs?.find(
      (h) =>
        (h.endpointUrl && url.startsWith(h.endpointUrl.toLowerCase())) ||
        item.id?.startsWith(`${h.id}:`),
    )
    if (matchedHub) {
      return {
        kind: "hub",
        hubId: matchedHub.id,
        hubName: matchedHub.name,
        ...(matchedHub.logoUrl ? { logoUrl: matchedHub.logoUrl } : {}),
      }
    }
    return null
  }

  const pub = (item.publisher ?? "").toLowerCase()
  const repo = (item.repoUrl ?? "").toLowerCase()
  if (pub === "you" || item.sourceId === "manual" || item.sourceId === "upload") {
    return { kind: "you" }
  }
  if (pub.includes("anthropic") || repo.includes("github.com/anthropics/")) {
    return { kind: "anthropic" }
  }
  return null
}

export function ItemIcon({
  name,
  slug,
  kind,
  logoUrl,
  websiteUrl,
  size = "md",
  badge,
  className,
}: {
  readonly name: string
  readonly slug?: string
  readonly kind?: CatalogItemKind | "routine"
  readonly logoUrl?: string
  readonly websiteUrl?: string
  readonly size?: "xs" | "mini" | "sm" | "md" | "lg"
  readonly badge?: TileSourceBadge | null
  readonly className?: string
}): ReactElement {
  const [failedUrls, setFailedUrls] = useState<ReadonlySet<string>>(() => new Set())

  const isAppLike = !kind || kind === "connector"
  const brand = isAppLike ? (matchBrandLogo(slug ?? "") ?? matchBrandLogo(name)) : null
  const host = isAppLike ? extractHost(websiteUrl) : null
  const faviconUrl =
    host && host !== "github.com" && host !== "connect.composio.dev"
      ? `/api/link/icon?host=${encodeURIComponent(host)}`
      : null
  const explicitLogoUrl =
    logoUrl &&
    !failedUrls.has(logoUrl) &&
    !(kind === "plugin" && logoUrl.startsWith("https://avatars.githubusercontent.com/"))
      ? logoUrl
      : null
  const fallbackFaviconUrl = faviconUrl && !failedUrls.has(faviconUrl) ? faviconUrl : null

  const dims =
    size === "xs"
      ? "size-4 rounded-card"
      : size === "mini"
        ? "size-[22px] rounded-modal"
        : size === "sm"
          ? "size-8 rounded-panel"
          : size === "lg"
            ? "size-14 rounded-panel"
            : "size-11 rounded-panel"

  const markError = (url: string) => {
    setFailedUrls((prev) => {
      if (prev.has(url)) return prev
      const next = new Set(prev)
      next.add(url)
      return next
    })
  }

  const compactBadge = size === "sm"
  const showBadge = Boolean(badge && (size === "sm" || size === "md"))

  // 1. Prefer verified local brand mark for known apps (guaranteed dark-mode legibility).
  if (brand) {
    return (
      <span
        className={cn("relative grid shrink-0 place-items-center bg-control", dims, className)}
      >
        <img
          src={brand.src}
          alt=""
          className={cn(
            brand.fullBleed
              ? "size-full rounded-[inherit] object-cover"
              : "size-[58%] object-contain",
            brand.mono && "brightness-0 invert opacity-90",
          )}
        />
        {showBadge && badge ? <CornerBadge badge={badge} compact={compactBadge} /> : null}
      </span>
    )
  }

  // 2. Real upstream logo (Composio meta.logo, MCP Registry icons[], plugin logo, or high-res site icon).
  // Vector marks (SVG / Composio vector API) sit padded on bg-control; raster app/plugin icons fill the tile edge-to-edge.
  const remoteLogoUrl = explicitLogoUrl ?? fallbackFaviconUrl
  if (remoteLogoUrl) {
    const isPaddedVector =
      /\.svg(?:$|\?)/i.test(remoteLogoUrl) || remoteLogoUrl.includes("logos.composio.dev")
    return (
      <span
        className={cn("relative grid shrink-0 place-items-center bg-control", dims, className)}
      >
        <img
          src={remoteLogoUrl}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => markError(remoteLogoUrl)}
          className={cn(
            isPaddedVector ? "size-[60%] object-contain" : "size-full rounded-[inherit] object-cover",
          )}
        />
        {showBadge && badge ? <CornerBadge badge={badge} compact={compactBadge} /> : null}
      </span>
    )
  }

  const isNeutralGlyph = kind === "skill" || kind === "plugin" || kind === "routine"
  const tintClass = isNeutralGlyph
    ? "text-secondary"
    : TINT_ICON_CLASSES[hashString(slug ?? name) % TINT_ICON_CLASSES.length]!
  const iconSize =
    size === "xs"
      ? "size-2.5"
      : size === "mini"
        ? "size-3"
        : size === "sm"
          ? "size-4"
          : size === "lg"
            ? "size-6"
            : "size-5"

  const renderGlyph = () => {
    if (kind === "skill") return <AppIcon icon={SparklesIcon} className={iconSize} />
    if (kind === "plugin") return <AppIcon icon={Layers01Icon} className={iconSize} />
    if (kind === "routine") return <AppIcon icon={Clock01Icon} className={iconSize} />
    const initial = (name.trim().charAt(0) || "?").toUpperCase()
    return (
      <span
        className={cn(
          "font-medium",
          size === "lg" ? "text-title" : size === "md" ? "text-base" : "text-caption",
        )}
      >
        {initial}
      </span>
    )
  }

  return (
    <span
      className={cn(
        "relative grid shrink-0 place-items-center bg-control",
        dims,
        tintClass,
        className,
      )}
    >
      {renderGlyph()}
      {showBadge && badge ? <CornerBadge badge={badge} compact={compactBadge} /> : null}
    </span>
  )
}

export function MiniAppStack({
  apps,
}: {
  readonly apps: readonly {
    readonly slug: string
    readonly name: string
    readonly logoUrl?: string
    readonly websiteUrl?: string
  }[]
}): ReactElement | null {
  if (apps.length === 0) return null
  return (
    <span className="flex shrink-0 items-center" aria-hidden="true">
      {apps.slice(0, 4).map((app, index) => (
        <ItemIcon
          key={`${app.slug}-${index}`}
          name={app.name}
          slug={app.slug}
          logoUrl={app.logoUrl}
          websiteUrl={app.websiteUrl}
          kind="connector"
          size="mini"
          className={cn(
            "shadow-[0_0_0_2px_var(--yk-bg-canvas)]",
            index > 0 && "-ml-[5px]",
          )}
        />
      ))}
    </span>
  )
}

export interface BreadcrumbSegment {
  readonly label: string
  readonly onClick?: () => void
}

export function ExploreBreadcrumb({
  segments,
}: {
  readonly segments: readonly BreadcrumbSegment[]
}): ReactElement {
  const sidebarOpen = useWorkspaceStore((s) => s.sidebarOpen)
  const toggleSidebar = useWorkspaceStore((s) => s.toggleSidebar)

  return (
    <nav
      aria-label="Breadcrumb"
      className="flex h-10 shrink-0 items-center gap-2 border-b border-hairline px-5 text-body text-muted"
    >
      {!sidebarOpen && (
        <button
          type="button"
          aria-label="Open sidebar"
          title="Open sidebar (⌘B)"
          onClick={() => toggleSidebar(true)}
          className="-ms-2 me-1 grid size-7 shrink-0 cursor-pointer place-items-center rounded-[var(--yk-radius-card)] text-secondary outline-none transition-colors duration-fast hover:bg-hover hover:text-primary active:bg-pressed"
        >
          <AppIcon icon={SidebarLeft01Icon} className="size-4" strokeWidth={1.5} />
        </button>
      )}
      {segments.map((segment, index) => {
        const isLast = index === segments.length - 1
        return (
          <span key={`${segment.label}-${index}`} className="flex min-w-0 items-center gap-2">
            {index > 0 ? (
              <AppIcon icon={ArrowRight01Icon} className="size-[13px] shrink-0 text-muted" />
            ) : null}
            {isLast || !segment.onClick ? (
              <span className={cn("truncate", isLast ? "font-normal text-primary" : "text-muted")}>
                {segment.label}
              </span>
            ) : (
              <button
                type="button"
                onClick={segment.onClick}
                className="cursor-pointer truncate text-muted transition-colors duration-fast ease-out hover:text-primary"
              >
                {segment.label}
              </button>
            )}
          </span>
        )
      })}
    </nav>
  )
}

export function ShimmerStatus({
  label,
  className,
}: {
  readonly label: string
  readonly className?: string
}): ReactElement {
  return <span className={cn("yk-shimmer text-footnote", className)}>{label}</span>
}

export function CategoryIcon({
  category,
  className,
}: {
  readonly category: string
  readonly className?: string
}): ReactElement {
  const lower = category.toLowerCase()
  const cls = cn("size-4 shrink-0 text-secondary", className)
  if (lower.includes("ai") || lower.includes("model") || lower.includes("agent")) return <AppIcon icon={CpuIcon} className={cls} />
  if (lower.includes("design") || lower.includes("creative") || lower.includes("ui")) return <AppIcon icon={PaintBoardIcon} className={cls} />
  if (lower.includes("dev") || lower.includes("code") || lower.includes("eng")) return <AppIcon icon={CodeIcon} className={cls} />
  if (lower.includes("data") || lower.includes("sql") || lower.includes("analytics")) return <AppIcon icon={Database01Icon} className={cls} />
  if (lower.includes("comm") || lower.includes("chat") || lower.includes("social")) return <AppIcon icon={Message01Icon} className={cls} />
  if (lower.includes("sec") || lower.includes("auth") || lower.includes("compliance")) return <AppIcon icon={Shield01Icon} className={cls} />
  if (lower.includes("prod") || lower.includes("work") || lower.includes("business") || lower.includes("sales")) return <AppIcon icon={Briefcase01Icon} className={cls} />
  if (lower.includes("doc") || lower.includes("write") || lower.includes("content")) return <AppIcon icon={File02Icon} className={cls} />
  if (lower.includes("research") || lower.includes("know") || lower.includes("learn")) return <AppIcon icon={BookOpen01Icon} className={cls} />
  if (lower.includes("finance") || lower.includes("pay") || lower.includes("market")) return <AppIcon icon={ChartUpIcon} className={cls} />
  if (lower.includes("team") || lower.includes("hr") || lower.includes("people")) return <AppIcon icon={UserMultipleIcon} className={cls} />
  if (lower.includes("ops") || lower.includes("infra") || lower.includes("cloud")) return <AppIcon icon={ComputerTerminal01Icon} className={cls} />
  if (lower.includes("web") || lower.includes("search") || lower.includes("media")) return <AppIcon icon={Globe02Icon} className={cls} />
  if (lower.includes("git") || lower.includes("repo")) return <AppIcon icon={FolderCodeIcon} className={cls} />
  if (lower.includes("event")) return <AppIcon icon={FlashIcon} className={cls} />
  if (lower.includes("day") || lower.includes("week") || lower.includes("sched")) return <AppIcon icon={Calendar03Icon} className={cls} />
  return <AppIcon icon={Wrench01Icon} className={cls} />
}

export function BackToPluginsLink({
  label = "Explore",
  onClick,
}: {
  readonly label?: string
  readonly onClick: () => void
}): ReactElement {
  return (
    <button
      type="button"
      onClick={onClick}
      className="mt-1 inline-flex h-6 cursor-pointer items-center gap-2 text-body text-secondary transition-colors duration-fast ease-out hover:text-primary"
    >
      <AppIcon icon={ArrowLeft01Icon} className="size-4" />
      <span>{label}</span>
    </button>
  )
}

export function SectionHeader({
  title,
  count,
  actionLabel,
  onAction,
  rightSlot,
  className,
}: {
  readonly title: string
  readonly count?: number
  readonly actionLabel?: string
  readonly onAction?: () => void
  readonly rightSlot?: ReactNode
  readonly className?: string
}): ReactElement {
  return (
    <div className={cn("mt-11 mb-1.5 flex items-baseline gap-2.5", className)}>
      <h2 className="m-0 text-base font-medium text-primary">{title}</h2>
      {count !== undefined ? (
        <span className="text-body text-muted tabular-nums">{count}</span>
      ) : null}
      <div className="ml-auto flex items-center gap-2">
        {rightSlot ??
          (actionLabel && onAction ? (
            <button
              type="button"
              onClick={onAction}
              className="inline-flex cursor-pointer items-center gap-1.5 text-body text-secondary transition-colors duration-fast ease-out hover:text-primary"
            >
              <span>{actionLabel}</span>
              <AppIcon icon={ArrowRight01Icon} className="size-3.5" />
            </button>
          ) : null)}
      </div>
    </div>
  )
}

export function ExploreRow({
  tile,
  name,
  subtitle,
  rightSlot,
  onClick,
  compact = false,
}: {
  readonly tile: ReactElement
  readonly name: ReactNode
  readonly subtitle: string
  readonly rightSlot?: ReactNode
  readonly onClick?: () => void
  readonly compact?: boolean
}): ReactElement {
  const Tag = onClick ? "button" : "div"
  return (
    <Tag
      {...(onClick ? { type: "button" as const, onClick } : {})}
      className={cn(
        "group flex w-[calc(100%+24px)] -mx-3 items-center rounded-panel text-left transition-colors duration-fast ease-out",
        compact ? "gap-3 px-3 py-2" : "gap-4 p-3",
        onClick && "cursor-pointer hover:bg-hover active:bg-pressed",
      )}
    >
      {tile}
      <span className="min-w-0 flex-1 flex flex-col gap-0.5">
        <span
          className={cn(
            "truncate text-primary",
            compact ? "text-body" : "text-base",
          )}
        >
          {name}
        </span>
        <span
          className={cn(
            "truncate",
            compact ? "text-footnote text-muted" : "text-body text-secondary",
          )}
        >
          {subtitle}
        </span>
      </span>
      {rightSlot ? <span className="shrink-0">{rightSlot}</span> : null}
    </Tag>
  )
}

export function CatalogGrid({
  items,
  onSelect,
  managedHubs,
  preferredHubId,
  compact = false,
}: {
  readonly items: readonly CatalogItem[]
  readonly onSelect: (item: CatalogItem) => void
  readonly managedHubs?: readonly ManagedHubSpec[]
  readonly preferredHubId?: string | null
  readonly compact?: boolean
}): ReactElement {
  return (
    <div className={cn("grid grid-cols-1 md:grid-cols-2", compact ? "gap-x-4" : "gap-x-8")}>
      {items.map((item) => {
        const badge = resolveItemBadge(item, managedHubs, preferredHubId)
        const statusWord =
          item.kind === "connector" && item.connected
            ? "Connected"
            : item.kind === "skill" && item.installed
              ? "Added"
              : item.kind === "plugin" && item.installed
                ? "Installed"
                : null

        const rightSlot = statusWord ? (
          <span className="text-footnote text-muted">{statusWord}</span>
        ) : item.kind === "plugin" && item.connectors && item.connectors.length > 0 ? (
          <MiniAppStack
            apps={item.connectors.map((c) => ({
              slug: c.name,
              name: c.name,
              ...(c.logoUrl ? { logoUrl: c.logoUrl } : {}),
              ...(c.url ? { websiteUrl: c.url } : {}),
            }))}
          />
        ) : null

        return (
          <ExploreRow
            key={`${item.kind}:${item.id}`}
            compact={compact}
            tile={
              <ItemIcon
                name={item.name}
                slug={item.slug}
                kind={item.kind}
                logoUrl={item.logoUrl}
                websiteUrl={item.websiteUrl ?? item.connectorUrl}
                size={compact ? "sm" : "md"}
                badge={badge}
              />
            }
            name={item.name}
            subtitle={item.description || item.publisher || "Connector"}
            rightSlot={rightSlot}
            onClick={() => onSelect(item)}
          />
        )
      })}
    </div>
  )
}

export function formatExploreError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  if (!raw.trim()) return fallback
  const stripped = raw
    .replace(/^(?:mcp_[^:]+:\s*)+/i, "")
    .replace(/^Version negotiation probe failed:\s*/i, "")
    .trim()
  if (/^plugin_.*_http_(?:403|429)$/i.test(stripped) || /^github_.*_http_(?:403|429)$/i.test(stripped)) {
    return "GitHub temporarily rate-limited this request. Try again in a moment."
  }
  if (/^plugin_.*_unreachable$/i.test(stripped)) {
    return "Could not reach GitHub to download this plugin. Check your connection and try again."
  }
  if (/^plugin_fetch_empty/i.test(stripped)) {
    return "Could not find a valid plugin manifest or skills at that repository URL."
  }
  if (/^subrequest_budget_exceeded/i.test(stripped)) {
    return "This repository took too many network requests at once. Try again in a moment."
  }
  if (/401|403|unauthorized|forbidden/i.test(stripped)) {
    return "Authentication failed. Check your key or sign-in credentials and try again."
  }
  if (/failed to lookup address|name or service not known|enotfound/i.test(stripped)) {
    return "Could not reach that server address. Check the URL and try again."
  }
  return stripped || fallback
}

export function CatalogSkeleton({ className }: { readonly className?: string }): ReactElement {
  return (
    <div
      aria-busy="true"
      aria-label="Loading the catalog"
      className={cn("grid grid-cols-1 gap-x-8 gap-y-2 md:grid-cols-2", className)}
    >
      {Array.from({ length: 6 }, (_, idx) => (
        <div
          key={idx}
          className="flex items-center gap-3.5 rounded-[var(--yk-radius-card)] px-2 py-3"
        >
          <SkeletonCircle className="size-9 rounded-[var(--yk-radius-card)]" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <SkeletonLine className="h-3.5" style={{ width: idx % 2 === 0 ? "38%" : "46%" }} />
            <SkeletonLine className="h-3" style={{ width: idx % 2 === 0 ? "82%" : "70%" }} />
          </div>
        </div>
      ))}
    </div>
  )
}

const SAMPLE_DETAIL = {
  name: "GitHub",
  subtitle: "Issues, pull requests, repositories and code search.",
}

/** A detail page while it loads: the skeleton of the real 64px header. */
export function ScrollBox({
  maxHeightClass,
  bleed = false,
  children,
  className,
}: {
  readonly maxHeightClass: string
  readonly bleed?: boolean
  readonly children: ReactNode
  readonly className?: string
}): ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [hasMoreBelow, setHasMoreBelow] = useState(false)

  const syncFade = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const next = el.scrollHeight - el.scrollTop - el.clientHeight > 2
    setHasMoreBelow((prev) => (prev === next ? prev : next))
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- track scroll container overflow via ResizeObserver for dynamic bottom fade
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    syncFade()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(syncFade)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    return () => observer.disconnect()
  }, [syncFade, children])

  return (
    <div className={cn("relative min-w-0", bleed && "-mx-3", className)}>
      <div
        ref={scrollRef}
        onScroll={syncFade}
        className={cn(
          maxHeightClass,
          "overflow-y-auto overscroll-contain [scrollbar-color:var(--yk-n-6)_transparent] [scrollbar-width:thin]",
          bleed ? "px-3" : "pr-1",
        )}
      >
        {children}
      </div>
      <div
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute right-1 bottom-0 left-0 h-8 bg-gradient-to-t from-[var(--yk-bg-canvas)] to-transparent transition-opacity duration-fast ease-out",
          hasMoreBelow ? "opacity-100" : "opacity-0",
        )}
      />
    </div>
  )
}

export function DetailHeader({
  tile,
  title,
  summary,
  actions,
}: {
  readonly tile: ReactElement
  readonly title: string
  readonly summary?: string
  readonly actions?: ReactNode
}): ReactElement {
  const [expanded, setExpanded] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const ledeRef = useRef<HTMLParagraphElement | null>(null)

  const measureOverflow = useCallback(() => {
    const el = ledeRef.current
    if (!el || expanded) return
    const next = el.scrollHeight > el.clientHeight + 1
    setOverflows((prev) => (prev === next ? prev : next))
  }, [expanded])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- measure line-clamp-2 overflow to show Show all toggle only when clipped
  useEffect(() => {
    const el = ledeRef.current
    if (!el) return
    measureOverflow()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measureOverflow)
    observer.observe(el)
    return () => observer.disconnect()
  }, [measureOverflow, summary])

  return (
    <header className="flex items-start gap-5">
      {tile}
      <div className="min-w-0 flex-1">
        <h1 className="m-0 font-title text-display font-normal text-primary">{title}</h1>
        {summary ? (
          <>
            <p
              ref={ledeRef}
              className={cn(
                "mt-1 mb-0 max-w-[68ch] text-body text-secondary",
                !expanded && "line-clamp-2",
              )}
            >
              {summary}
            </p>
            {overflows || expanded ? (
              <button
                type="button"
                onClick={() => setExpanded((prev) => !prev)}
                className="mt-1 cursor-pointer border-0 bg-transparent p-0 text-footnote text-muted transition-colors duration-fast hover:text-primary"
              >
                {expanded ? "Show less" : "Show all"}
              </button>
            ) : null}
          </>
        ) : null}
      </div>
      {actions ? (
        <div className="flex shrink-0 items-center gap-2.5 pt-1.5">{actions}</div>
      ) : null}
    </header>
  )
}

export function ExploreDetailSkeleton({
  kind,
  sectionLabel = "Apps",
}: {
  readonly kind: CatalogItemKind | "routine"
  readonly sectionLabel?: string
}): ReactElement {
  return (
    <div className={EXPLORE_PAGE_SHELL_CLASS}>
      <ExploreBreadcrumb segments={[{ label: "Explore" }, { label: sectionLabel }]} />
      <div className={EXPLORE_SCROLL_AREA_CLASS}>
        <div className={EXPLORE_DETAIL_INNER_CLASS}>
          <Skeleton data={null} sample={SAMPLE_DETAIL} label="Loading details">
            {(detail) => (
              <div className="flex items-start gap-5">
                <ItemIcon name={detail.name} slug={detail.name} kind={kind} size="lg" />
                <div className="min-w-0 flex-1">
                  <h1 className="m-0 font-title text-display font-normal text-primary">
                    {detail.name}
                  </h1>
                  <p className="mt-1 mb-0 max-w-[68ch] text-body text-secondary">{detail.subtitle}</p>
                </div>
                <div className="pt-1.5">
                  <span className={PRIMARY_PILL_BUTTON_CLASS}>Connect</span>
                </div>
              </div>
            )}
          </Skeleton>
        </div>
      </div>
    </div>
  )
}
