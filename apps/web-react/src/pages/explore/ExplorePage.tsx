import {
  ArrowDown01Icon,
  FilterHorizontalIcon,
  Link01Icon,
  PencilEdit02Icon,
  RefreshIcon,
  Search01Icon,
  SparklesIcon,
  Store01Icon,
  Tick02Icon,
  Upload01Icon,
} from "@hugeicons/core-free-icons"
import { useNavigate } from "@tanstack/react-router"
import { KIKO_ROUTES, MAIN_THREAD_ID } from "@kiko/protocol"
import { type FormEvent, type ReactElement, useEffect, useMemo, useRef, useState } from "react"
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog"
import { Input } from "~/components/ui/controls"
import { Menu, MenuContent, MenuGroup, MenuGroupLabel, MenuItem, MenuSeparator, MenuTrigger } from "~/components/ui/menu"
import { toast } from "~/components/ui/toast"
import { AppIcon, MoreDotsIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"
import { sendMessage } from "~/state/app-store"
import {
  type CatalogItem,
  type ManagedHubSpec,
  type RoutineView,
  useCatalogExploreQuery,
  useCatalogRefreshMutation,
  useMcpServersQuery,
  usePluginsQuery,
  useRoutinesQuery,
  useSkillImportMutation,
  useSkillsDetailQuery,
} from "~/state/queries"
import { formatScheduleSummary, type RoutineViewWithMeta } from "~/pages/scheduled/ScheduledTaskModal"
import { AddMarketplaceModal } from "./AddMarketplaceModal"
import { CatalogSourcesModal } from "./CatalogSourcesModal"
import { ConnectModal, type ConnectModalMode, type ConnectorAuth } from "./ConnectModal"
import { UploadPluginModal } from "./UploadPluginModal"
import { ROUTINE_TEMPLATES, type RoutineRunsBucket } from "./routine-templates"
import {
  CREATE_WITH_YUKI_PROMPT,
  CatalogGrid,
  CatalogSkeleton,
  EXPLORE_PAGE_INNER_CLASS,
  EXPLORE_PAGE_SHELL_CLASS,
  EXPLORE_SCROLL_AREA_CLASS,
  ExploreBreadcrumb,
  ExploreRow,
  ICON_BUTTON_CLASS,
  ItemIcon,
  MiniAppStack,
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
  SectionHeader,
  isComposioCatalogItem,
  isMcpServerConnected,
  resolveItemBadge,
  useDebouncedValue,
} from "./explore-shared"
import { NO_ITEMS } from "~/lib/no-items"

export type ExploreTab = "apps" | "skills" | "plugins" | "routines"

const TAB_CONFIG: readonly {
  readonly id: ExploreTab
  readonly label: string
  readonly searchPlaceholder: string
}[] = [
  { id: "apps", label: "Apps", searchPlaceholder: "Search apps" },
  { id: "skills", label: "Skills", searchPlaceholder: "Search skills" },
  { id: "plugins", label: "Plugins", searchPlaceholder: "Search plugins" },
  { id: "routines", label: "Routines", searchPlaceholder: "Search routines" },
]

const APP_CATEGORIES = [
  "Communication",
  "Docs and planning",
  "Developer tools",
  "Data and analytics",
  "Design",
  "Payments",
  "Web and media",
] as const

const SKILL_CATEGORIES = ["Documents", "Writing", "Engineering", "Research", "Work"] as const
const PLUGIN_CATEGORIES = ["Engineering", "Design", "Business", "Personal"] as const
const ROUTINE_RUNS: readonly RoutineRunsBucket[] = [
  "Every day",
  "Every week",
  "When something happens",
]

function mapAppCategory(categories: readonly string[]): (typeof APP_CATEGORIES)[number] {
  const joined = categories.join(" ").toLowerCase()
  if (/comm|email|chat|messag|social|support|meeting/.test(joined)) return "Communication"
  if (/doc|note|project|prod|schedul|plan|wiki|storage|hr/.test(joined)) return "Docs and planning"
  if (/dev|code|git|infra|cloud|security|mcp/.test(joined)) return "Developer tools"
  if (/data|analytic|sql|database|bi|metric|monitor/.test(joined)) return "Data and analytics"
  if (/design|ui|creative|figma|whiteboard/.test(joined)) return "Design"
  if (/pay|finance|commerce|billing|stripe|crm|sales/.test(joined)) return "Payments"
  return "Web and media"
}

function mapSkillCategory(categories: readonly string[]): (typeof SKILL_CATEGORIES)[number] {
  const joined = categories.join(" ").toLowerCase()
  if (/doc|pdf|sheet|slide|note/.test(joined)) return "Documents"
  if (/writ|content|blog|copy|comms/.test(joined)) return "Writing"
  if (/dev|code|eng|git|data|ai|security/.test(joined)) return "Engineering"
  if (/research|know|scholar|search|web/.test(joined)) return "Research"
  return "Work"
}

function mapPluginCategory(categories: readonly string[]): (typeof PLUGIN_CATEGORIES)[number] {
  const joined = categories.join(" ").toLowerCase()
  if (/dev|code|eng|git|data|ai|infra|security/.test(joined)) return "Engineering"
  if (/design|ui|creative|media/.test(joined)) return "Design"
  if (/business|sales|crm|finance|marketing|support|work|prod|hr|legal/.test(joined)) return "Business"
  return "Personal"
}

function resolveMaker(publisher: string, sourceId?: string, repoUrl?: string): "Anthropic" | "Community" | "You" {
  const pub = publisher.toLowerCase()
  if (pub === "you" || sourceId === "manual" || sourceId === "upload") return "You"
  if (pub.includes("anthropic") || (repoUrl ?? "").toLowerCase().includes("github.com/anthropics/")) {
    return "Anthropic"
  }
  return "Community"
}

function resolveAppSourceId(item: CatalogItem, hubs: readonly ManagedHubSpec[]): string {
  if (isComposioCatalogItem(item)) return "composio"
  const url = (item.connectorUrl ?? "").toLowerCase()
  const matched = hubs.find(
    (h) =>
      (h.endpointUrl && url.startsWith(h.endpointUrl.toLowerCase())) ||
      item.id.startsWith(`${h.id}:`),
  )
  return matched ? matched.id : "direct"
}

function classifyRoutineBucket(routine: RoutineView): RoutineRunsBucket {
  const meta = routine as RoutineViewWithMeta
  if (
    meta.triggerKind === "event" ||
    meta.triggerKind === "webhook" ||
    meta.triggerKind === "telegram" ||
    Boolean(routine.watchKind)
  ) {
    return "When something happens"
  }
  const upper = routine.schedule.toUpperCase()
  if (routine.scheduleType === "rrule" && /BYDAY=[A-Z]{2}(?!,)/.test(upper)) {
    return "Every week"
  }
  if (routine.scheduleType === "cron") {
    const dow = routine.schedule.trim().split(/\s+/)[4] ?? "*"
    if (dow !== "*" && !dow.includes(",") && !dow.includes("-")) return "Every week"
  }
  return "Every day"
}

function formatRoutineSubtitle(routine: RoutineView): string {
  const meta = routine as RoutineViewWithMeta
  if (meta.triggerKind === "webhook" || routine.watchTarget?.startsWith("webhook:")) {
    return "When a webhook fires"
  }
  if (routine.watchKind === "url") return "When a page changes"
  if (routine.watchKind === "mcp") return "When an app event fires"
  if (routine.watchKind === "script") return "When a check matches"
  return formatScheduleSummary(routine.scheduleType, routine.schedule)
}

interface FilterOption {
  readonly value: string
  readonly label: string
  readonly count?: number
  readonly statusLabel?: string
  readonly logoSlug?: string
  readonly logoUrl?: string
}

function FilterPopover({
  open,
  onClose,
  leftTitle,
  leftValue,
  leftOptions,
  onLeftChange,
  rightTitle,
  rightValue,
  rightOptions,
  onRightChange,
}: {
  readonly open: boolean
  readonly onClose: () => void
  readonly leftTitle: string
  readonly leftValue: string
  readonly leftOptions: readonly FilterOption[]
  readonly onLeftChange: (val: string) => void
  readonly rightTitle: string
  readonly rightValue: string
  readonly rightOptions: readonly FilterOption[]
  readonly onRightChange: (val: string) => void
}): ReactElement | null {
  const ref = useRef<HTMLDivElement | null>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- close popover on outside click or Escape
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open, onClose])

  if (!open) return null

  const renderColumn = (
    title: string,
    selected: string,
    options: readonly FilterOption[],
    onSelect: (val: string) => void,
  ) => (
    <div className="min-w-0">
      <div className="px-2.5 pt-1 pb-1 text-caption text-muted">{title}</div>
      <div className="max-h-[300px] overflow-y-auto tk-scroll">
        {options.map((opt) => {
          const isSelected = selected === opt.value
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => onSelect(opt.value)}
              className="flex h-8 w-full cursor-pointer items-center gap-2.5 rounded-card px-2.5 text-left text-body text-primary transition-colors duration-fast ease-out hover:bg-hover active:bg-pressed"
            >
              <span className="grid w-3.5 shrink-0 place-items-center">
                {isSelected ? <AppIcon icon={Tick02Icon} className="size-3.5 text-primary" /> : null}
              </span>
              {opt.logoSlug ? (
                <ItemIcon
                  name={opt.label}
                  slug={opt.logoSlug}
                  logoUrl={opt.logoUrl}
                  kind="connector"
                  size="xs"
                />
              ) : null}
              <span className="min-w-0 flex-1 truncate">{opt.label}</span>
              {opt.statusLabel ? (
                <span className="shrink-0 text-footnote text-muted">{opt.statusLabel}</span>
              ) : opt.count !== undefined ? (
                <span className="shrink-0 text-footnote text-muted tabular-nums">{opt.count}</span>
              ) : null}
            </button>
          )
        })}
      </div>
    </div>
  )

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label="Filter options"
      className="yk-pop-in absolute top-[calc(100%+6px)] right-0 z-50 rounded-panel bg-field p-1.5 shadow-[var(--yk-edge-top),0_12px_32px_rgb(0_0_0_/_0.45)]"
    >
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[220px_220px]">
        {renderColumn(leftTitle, leftValue, leftOptions, onLeftChange)}
        {renderColumn(rightTitle, rightValue, rightOptions, onRightChange)}
      </div>
    </div>
  )
}

export function ExplorePage(): ReactElement {
  const navigate = useNavigate()
  const [tab, setTab] = useState<ExploreTab>("apps")
  const [query, setQuery] = useState("")
  const [filterOpen, setFilterOpen] = useState(false)
  const [primaryFilter, setPrimaryFilter] = useState("any")
  const [secondaryFilter, setSecondaryFilter] = useState("any")
  const [expandedSection, setExpandedSection] = useState<"featured" | "popular" | null>(null)

  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [addMarketplaceOpen, setAddMarketplaceOpen] = useState(false)
  const [importSkillOpen, setImportSkillOpen] = useState(false)
  const [skillSourceUrl, setSkillSourceUrl] = useState("")
  const [connectState, setConnectState] = useState<{
    readonly open: boolean
    readonly mode: ConnectModalMode
    readonly hubId?: string
    readonly name?: string
    readonly slug?: string
    readonly url?: string
    readonly auth?: ConnectorAuth
    readonly docsUrl?: string
  }>({ open: false, mode: "oauth" })

  const debouncedQuery = useDebouncedValue(query, 200)
  // Single explore RPC (eliminating duplicate concurrent catalog.explore calls).
  const exploreQuery = useCatalogExploreQuery({})
  const pluginsQuery = usePluginsQuery()
  const mcpQuery = useMcpServersQuery()
  const skillsQuery = useSkillsDetailQuery()
  const routinesQuery = useRoutinesQuery()

  const refreshCatalog = useCatalogRefreshMutation()
  const importSkill = useSkillImportMutation()

  const managedHubs = exploreQuery.data?.managedHubs ?? NO_ITEMS
  const catalogSources = exploreQuery.data?.sources ?? NO_ITEMS
  const catalogItems = exploreQuery.data?.items ?? NO_ITEMS

  const handleTabChange = (nextTab: ExploreTab) => {
    setTab(nextTab)
    setPrimaryFilter("any")
    setSecondaryFilter("any")
    setExpandedSection(null)
    setFilterOpen(false)
  }

  const handleResetHome = () => {
    setQuery("")
    setPrimaryFilter("any")
    setSecondaryFilter("any")
    setExpandedSection(null)
    setFilterOpen(false)
  }

  // Merge live connected MCP servers that aren't already in catalog into the Apps list.
  const allApps = useMemo(() => {
    const catalogConnectors = catalogItems.filter((i) => i.kind === "connector")
    const seenUrls = new Set(
      catalogConnectors
        .map((c) => c.connectorUrl?.trim().replace(/\/+$/, "").toLowerCase())
        .filter(Boolean),
    )
    const hubEndpoints = new Set(
      managedHubs
        .map((h) => (h.endpointUrl ?? h.urlPlaceholder).trim().replace(/\/+$/, "").toLowerCase())
        .filter(Boolean),
    )
    const customApps: CatalogItem[] = []
    for (const srv of mcpQuery.data ?? []) {
      const normUrl = srv.url.trim().replace(/\/+$/, "").toLowerCase()
      if (hubEndpoints.has(normUrl) || seenUrls.has(normUrl)) continue
      seenUrls.add(normUrl)
      customApps.push({
        id: srv.name,
        slug: srv.name,
        kind: "connector",
        name: srv.name,
        description: srv.url,
        publisher: "Custom",
        verified: false,
        official: false,
        categories: ["Developer tools"],
        sourceId: "custom",
        sourceLabel: "Custom",
        connectorUrl: srv.url,
        authMode: srv.authMode,
        connected: isMcpServerConnected(srv),
        enabled: srv.enabled,
        ...(srv.toolCount !== null && srv.toolCount !== undefined ? { toolCount: srv.toolCount } : {}),
      })
    }
    return [...customApps, ...catalogConnectors]
  }, [catalogItems, mcpQuery.data, managedHubs])

  // Merge user's own installed/created skills with any catalog skills (deduplicated by slug).
  const allSkills = useMemo(() => {
    const catalogSkills = catalogItems.filter((i) => i.kind === "skill")
    const seen = new Set(catalogSkills.map((s) => s.slug.toLowerCase()))
    const ownSkills: CatalogItem[] = []
    for (const s of skillsQuery.data ?? []) {
      if (s.source?.startsWith("plugin:")) continue
      if (seen.has(s.name.toLowerCase())) continue
      seen.add(s.name.toLowerCase())
      ownSkills.push({
        id: `local:${s.name}`,
        slug: s.name,
        kind: "skill",
        name: s.name,
        description: s.description || "Custom skill in your workspace",
        publisher: s.source === "manual" || s.source === "upload" ? "You" : "Community",
        verified: false,
        official: false,
        categories: ["Work"],
        sourceId: s.source || "manual",
        sourceLabel: s.source || "Yours",
        installed: true,
        enabled: s.enabled,
      })
    }
    return [...ownSkills, ...catalogSkills]
  }, [catalogItems, skillsQuery.data])

  // Merge user's installed plugins with catalog plugins (deduplicated by slug).
  const allPlugins = useMemo(() => {
    const catalogPlugins = catalogItems.filter((i) => i.kind === "plugin")
    const seen = new Set(catalogPlugins.map((p) => p.slug.toLowerCase()))
    const ownPlugins: CatalogItem[] = []
    for (const p of pluginsQuery.data ?? []) {
      if (seen.has(p.slug.toLowerCase())) continue
      seen.add(p.slug.toLowerCase())
      ownPlugins.push({
        id: `local-plugin:${p.slug}`,
        slug: p.slug,
        kind: "plugin",
        name: p.name,
        description: p.description || "Installed plugin",
        publisher: p.author || "Community",
        verified: false,
        official: false,
        categories: p.categories ?? ["Personal"],
        sourceId: p.sourceId ?? "upload",
        sourceLabel: p.sourceId ?? "Uploaded",
        repoUrl: p.repoUrl,
        version: p.version,
        connectors: p.connectors,
        skills: p.skills,
        installed: true,
        enabled: p.enabled,
        ...(p.logoUrl ? { logoUrl: p.logoUrl } : {}),
      })
    }
    return [...ownPlugins, ...catalogPlugins]
  }, [catalogItems, pluginsQuery.data])

  const userRoutines = useMemo(
    () => (routinesQuery.data ?? []).filter((r) => !r.id.startsWith("builtin:") || r.enabled),
    [routinesQuery.data],
  )

  const q = debouncedQuery.trim().toLowerCase()
  const hasFilterOrSearch = q.length > 0 || primaryFilter !== "any" || secondaryFilter !== "any"

  // Build Filter popover configuration for the active tab.
  const filterConfig = useMemo(() => {
    if (tab === "apps") {
      const catCounts = new Map<string, number>()
      const srcCounts = new Map<string, number>()
      for (const app of allApps) {
        const cat = mapAppCategory(app.categories)
        catCounts.set(cat, (catCounts.get(cat) ?? 0) + 1)
        const src = resolveAppSourceId(app, managedHubs)
        srcCounts.set(src, (srcCounts.get(src) ?? 0) + 1)
      }
      const leftOptions: FilterOption[] = [
        { value: "any", label: "Any category", count: allApps.length },
        ...APP_CATEGORIES.map((c) => ({ value: c, label: c, count: catCounts.get(c) ?? 0 })),
      ]
      const rightOptions: FilterOption[] = [
        { value: "any", label: "Any source" },
        { value: "direct", label: "Made by the app", count: srcCounts.get("direct") ?? 0 },
        ...managedHubs.map((hub) => ({
          value: hub.id,
          label: hub.name,
          logoSlug: hub.id,
          logoUrl: hub.logoUrl,
          ...(hub.connected
            ? { statusLabel: "Connected" }
            : { count: srcCounts.get(hub.id) ?? 0 }),
        })),
      ]
      return {
        leftTitle: "Category",
        leftOptions,
        rightTitle: "Comes from",
        rightOptions,
      }
    }

    if (tab === "skills") {
      const catCounts = new Map<string, number>()
      const makerCounts = new Map<string, number>()
      for (const sk of allSkills) {
        const cat = mapSkillCategory(sk.categories)
        catCounts.set(cat, (catCounts.get(cat) ?? 0) + 1)
        const maker = resolveMaker(sk.publisher, sk.sourceId, sk.repoUrl)
        makerCounts.set(maker, (makerCounts.get(maker) ?? 0) + 1)
      }
      return {
        leftTitle: "Category",
        leftOptions: [
          { value: "any", label: "Any", count: allSkills.length },
          ...SKILL_CATEGORIES.map((c) => ({ value: c, label: c, count: catCounts.get(c) ?? 0 })),
        ],
        rightTitle: "Made by",
        rightOptions: [
          { value: "any", label: "Any" },
          ...(["Anthropic", "Community", "You"] as const).map((m) => ({
            value: m,
            label: m,
            count: makerCounts.get(m) ?? 0,
          })),
        ],
      }
    }

    if (tab === "plugins") {
      const catCounts = new Map<string, number>()
      const makerCounts = new Map<string, number>()
      for (const pl of allPlugins) {
        const cat = mapPluginCategory(pl.categories)
        catCounts.set(cat, (catCounts.get(cat) ?? 0) + 1)
        const maker = resolveMaker(pl.publisher, pl.sourceId, pl.repoUrl)
        makerCounts.set(maker, (makerCounts.get(maker) ?? 0) + 1)
      }
      return {
        leftTitle: "Category",
        leftOptions: [
          { value: "any", label: "Any", count: allPlugins.length },
          ...PLUGIN_CATEGORIES.map((c) => ({ value: c, label: c, count: catCounts.get(c) ?? 0 })),
        ],
        rightTitle: "Made by",
        rightOptions: [
          { value: "any", label: "Any" },
          ...(["Anthropic", "Community"] as const).map((m) => ({
            value: m,
            label: m,
            count: makerCounts.get(m) ?? 0,
          })),
        ],
      }
    }

    // Routines
    const runCounts = new Map<string, number>()
    const appMap = new Map<string, { name: string; count: number }>()
    for (const r of userRoutines) {
      const b = classifyRoutineBucket(r)
      runCounts.set(b, (runCounts.get(b) ?? 0) + 1)
    }
    for (const tpl of ROUTINE_TEMPLATES) {
      runCounts.set(tpl.runsBucket, (runCounts.get(tpl.runsBucket) ?? 0) + 1)
      for (const app of tpl.apps) {
        const prev = appMap.get(app.slug)
        appMap.set(app.slug, { name: app.name, count: (prev?.count ?? 0) + 1 })
      }
    }
    return {
      leftTitle: "Runs",
      leftOptions: [
        { value: "any", label: "Any", count: userRoutines.length + ROUTINE_TEMPLATES.length },
        ...ROUTINE_RUNS.map((r) => ({ value: r, label: r, count: runCounts.get(r) ?? 0 })),
      ],
      rightTitle: "Uses",
      rightOptions: [
        { value: "any", label: "Any" },
        ...[...appMap.entries()]
          .sort((a, b) => b[1].count - a[1].count)
          .map(([slug, info]) => ({
            value: slug,
            label: info.name,
            logoSlug: slug,
            count: info.count,
          })),
      ],
    }
  }, [tab, allApps, allSkills, allPlugins, userRoutines, managedHubs])

  const activeFilterButtonLabel = useMemo(() => {
    const labels: string[] = []
    if (primaryFilter !== "any") {
      const opt = filterConfig.leftOptions.find((o) => o.value === primaryFilter)
      if (opt) labels.push(opt.label)
    }
    if (secondaryFilter !== "any") {
      const opt = filterConfig.rightOptions.find((o) => o.value === secondaryFilter)
      if (opt) labels.push(opt.label)
    }
    return labels.length > 0 ? labels.join(", ") : "Filter"
  }, [primaryFilter, secondaryFilter, filterConfig])

  const selectedUnconnectedHub = useMemo(() => {
    if (tab !== "apps" || secondaryFilter === "any" || secondaryFilter === "direct") return null
    const hub = managedHubs.find((h) => h.id === secondaryFilter)
    if (!hub || hub.connected) return null
    return hub
  }, [tab, secondaryFilter, managedHubs])

  const handleSelectItem = (item: CatalogItem) => {
    if (item.kind === "connector") {
      void navigate({ to: KIKO_ROUTES.exploreConnector(item.id) as never })
    } else if (item.kind === "plugin") {
      void navigate({ to: KIKO_ROUTES.explorePlugin(item.slug) as never })
    } else {
      void navigate({ to: KIKO_ROUTES.exploreSkill(item.slug) as never })
    }
  }

  const handleRefreshAll = () => {
    void refreshCatalog
      .mutateAsync({})
      .then(() => toast.success("Catalogs refreshed"))
      .catch((err) => toast.error(err instanceof Error ? err.message : "Refresh failed"))
  }

  const handleCreateWithYuki = () => {
    void navigate({ to: "/" })
    void sendMessage(MAIN_THREAD_ID, CREATE_WITH_YUKI_PROMPT)
  }

  const handleImportSkillSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!skillSourceUrl.trim()) return
    try {
      await importSkill.mutateAsync({ source: skillSourceUrl.trim() })
      toast.success("Skill imported")
      setSkillSourceUrl("")
      setImportSkillOpen(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to import skill")
    }
  }

  const currentTabConfig = TAB_CONFIG.find((t) => t.id === tab)!

  const renderEmpty = (message: string) => (
    <p className="py-10 text-body text-muted">{message}</p>
  )

  const renderAppsContent = () => {
    if (exploreQuery.isLoading && allApps.length === 0) {
      return <CatalogSkeleton className="mt-10" />
    }
    if (exploreQuery.isError && allApps.length === 0) {
      return (
        <div className="py-10">
          <p className="m-0 text-body text-primary">Failed to load apps.</p>
          <p className="mt-1 mb-4 text-footnote text-secondary">
            {exploreQuery.error instanceof Error
              ? exploreQuery.error.message
              : "Could not reach your catalog sources right now."}
          </p>
          <button
            type="button"
            onClick={() => void exploreQuery.refetch()}
            className={SECONDARY_PILL_BUTTON_CLASS}
          >
            Try again
          </button>
        </div>
      )
    }

    const filtered = allApps.filter((app) => {
      if (primaryFilter !== "any" && mapAppCategory(app.categories) !== primaryFilter) return false
      if (secondaryFilter !== "any" && resolveAppSourceId(app, managedHubs) !== secondaryFilter) {
        return false
      }
      if (q) {
        const hay = `${app.name} ${app.slug} ${app.description} ${app.publisher} ${app.categories.join(" ")}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    if (hasFilterOrSearch) {
      if (filtered.length === 0) {
        return renderEmpty(
          "Nothing here yet. Try another category or source, or ask Yuki to connect any app by its address.",
        )
      }
      return (
        <>
          {APP_CATEGORIES.map((category) => {
            const groupItems = filtered.filter((a) => mapAppCategory(a.categories) === category)
            if (groupItems.length === 0) return null
            return (
              <section key={category}>
                <SectionHeader title={category} count={groupItems.length} />
                <CatalogGrid
                  items={groupItems}
                  onSelect={handleSelectItem}
                  managedHubs={managedHubs}
                  preferredHubId={secondaryFilter !== "any" ? secondaryFilter : null}
                />
              </section>
            )
          })}
        </>
      )
    }

    // Unfiltered: each item appears ONCE (Yours -> Featured -> Popular).
    const seen = new Set<string>()
    const yours: CatalogItem[] = []
    for (const app of allApps) {
      if (app.connected && !seen.has(app.id)) {
        seen.add(app.id)
        yours.push(app)
      }
    }
    const remaining = allApps.filter((a) => !seen.has(a.id))
    const featured = remaining.slice(0, 4)
    for (const app of featured) seen.add(app.id)
    const popular = allApps.filter((a) => !seen.has(a.id))

    if (allApps.length === 0) {
      return renderEmpty(
        "Nothing here yet. Try another category or source, or ask Yuki to connect any app by its address.",
      )
    }

    return (
      <>
        {yours.length > 0 ? (
          <section>
            <SectionHeader title="Yours" />
            <CatalogGrid items={yours} onSelect={handleSelectItem} managedHubs={managedHubs} />
          </section>
        ) : null}

        {featured.length > 0 ? (
          <section>
            <SectionHeader
              title="Featured"
              actionLabel={
                expandedSection === "featured"
                  ? "Show less"
                  : remaining.length > 4
                    ? "View all"
                    : undefined
              }
              onAction={
                remaining.length > 4
                  ? () => setExpandedSection(expandedSection === "featured" ? null : "featured")
                  : undefined
              }
            />
            <CatalogGrid
              items={expandedSection === "featured" ? remaining : featured}
              onSelect={handleSelectItem}
              managedHubs={managedHubs}
            />
          </section>
        ) : null}

        {expandedSection !== "featured" && popular.length > 0 ? (
          <section>
            <SectionHeader
              title="Popular"
              actionLabel={
                expandedSection === "popular"
                  ? "Show less"
                  : popular.length > 6
                    ? "View all"
                    : undefined
              }
              onAction={
                popular.length > 6
                  ? () => setExpandedSection(expandedSection === "popular" ? null : "popular")
                  : undefined
              }
            />
            <CatalogGrid
              items={expandedSection === "popular" ? popular : popular.slice(0, 6)}
              onSelect={handleSelectItem}
              managedHubs={managedHubs}
            />
          </section>
        ) : null}
      </>
    )
  }

  const renderSkillsContent = () => {
    if (exploreQuery.isLoading && skillsQuery.isLoading && allSkills.length === 0) {
      return <CatalogSkeleton className="mt-10" />
    }
    const filtered = allSkills.filter((sk) => {
      if (primaryFilter !== "any" && mapSkillCategory(sk.categories) !== primaryFilter) return false
      if (
        secondaryFilter !== "any" &&
        resolveMaker(sk.publisher, sk.sourceId, sk.repoUrl) !== secondaryFilter
      ) {
        return false
      }
      if (q) {
        const hay = `${sk.name} ${sk.slug} ${sk.description} ${sk.publisher} ${sk.categories.join(" ")}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    if (hasFilterOrSearch) {
      if (filtered.length === 0) {
        return renderEmpty("Nothing here yet. Ask Yuki to make one for you.")
      }
      return (
        <>
          {SKILL_CATEGORIES.map((category) => {
            const groupItems = filtered.filter((s) => mapSkillCategory(s.categories) === category)
            if (groupItems.length === 0) return null
            return (
              <section key={category}>
                <SectionHeader title={category} count={groupItems.length} />
                <CatalogGrid items={groupItems} onSelect={handleSelectItem} managedHubs={managedHubs} />
              </section>
            )
          })}
        </>
      )
    }

    if (allSkills.length === 0) {
      return renderEmpty("Nothing here yet. Ask Yuki to make one for you.")
    }

    const seen = new Set<string>()
    const yours = allSkills.filter((s) => {
      if (!s.installed) return false
      seen.add(s.id)
      return true
    })
    const remaining = allSkills.filter((s) => !seen.has(s.id))
    const featured = remaining.slice(0, 4)
    for (const s of featured) seen.add(s.id)
    const popular = allSkills.filter((s) => !seen.has(s.id))

    return (
      <>
        {yours.length > 0 ? (
          <section>
            <SectionHeader title="Yours" />
            <CatalogGrid items={yours} onSelect={handleSelectItem} managedHubs={managedHubs} />
          </section>
        ) : null}
        {featured.length > 0 ? (
          <section>
            <SectionHeader title="Featured" />
            <CatalogGrid items={featured} onSelect={handleSelectItem} managedHubs={managedHubs} />
          </section>
        ) : null}
        {popular.length > 0 ? (
          <section>
            <SectionHeader title="Popular" />
            <CatalogGrid items={popular} onSelect={handleSelectItem} managedHubs={managedHubs} />
          </section>
        ) : null}
      </>
    )
  }

  const renderPluginsContent = () => {
    if (exploreQuery.isLoading && pluginsQuery.isLoading && allPlugins.length === 0) {
      return <CatalogSkeleton className="mt-10" />
    }
    const filtered = allPlugins.filter((pl) => {
      if (primaryFilter !== "any" && mapPluginCategory(pl.categories) !== primaryFilter) return false
      if (
        secondaryFilter !== "any" &&
        resolveMaker(pl.publisher, pl.sourceId, pl.repoUrl) !== secondaryFilter
      ) {
        return false
      }
      if (q) {
        const hay = `${pl.name} ${pl.slug} ${pl.description} ${pl.publisher} ${pl.categories.join(" ")}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    if (hasFilterOrSearch) {
      if (filtered.length === 0) {
        return renderEmpty("Nothing here yet. Ask Yuki to make one for you.")
      }
      return (
        <>
          {PLUGIN_CATEGORIES.map((category) => {
            const groupItems = filtered.filter((p) => mapPluginCategory(p.categories) === category)
            if (groupItems.length === 0) return null
            return (
              <section key={category}>
                <SectionHeader title={category} count={groupItems.length} />
                <CatalogGrid items={groupItems} onSelect={handleSelectItem} managedHubs={managedHubs} />
              </section>
            )
          })}
        </>
      )
    }

    if (allPlugins.length === 0) {
      return renderEmpty("Nothing here yet. Ask Yuki to make one for you.")
    }

    const seen = new Set<string>()
    const yours = allPlugins.filter((p) => {
      if (!p.installed) return false
      seen.add(p.id)
      return true
    })
    const remaining = allPlugins.filter((p) => !seen.has(p.id))
    const featured = remaining.slice(0, 4)
    for (const p of featured) seen.add(p.id)
    const popular = allPlugins.filter((p) => !seen.has(p.id))

    return (
      <>
        {yours.length > 0 ? (
          <section>
            <SectionHeader title="Yours" />
            <CatalogGrid items={yours} onSelect={handleSelectItem} managedHubs={managedHubs} />
          </section>
        ) : null}
        {featured.length > 0 ? (
          <section>
            <SectionHeader title="Featured" />
            <CatalogGrid items={featured} onSelect={handleSelectItem} managedHubs={managedHubs} />
          </section>
        ) : null}
        {popular.length > 0 ? (
          <section>
            <SectionHeader title="Popular" />
            <CatalogGrid items={popular} onSelect={handleSelectItem} managedHubs={managedHubs} />
          </section>
        ) : null}
      </>
    )
  }

  const renderRoutinesContent = () => {
    const userNames = new Set(userRoutines.map((r) => r.name.trim().toLowerCase()))
    const templateEntries = ROUTINE_TEMPLATES.filter(
      (tpl) => !userNames.has(tpl.name.trim().toLowerCase()),
    )

    type UnifiedRoutine =
      | {
          readonly source: "yours"
          readonly id: string
          readonly name: string
          readonly subtitle: string
          readonly runsBucket: RoutineRunsBucket
          readonly apps: readonly { readonly slug: string; readonly name: string }[]
          readonly enabled: boolean
        }
      | {
          readonly source: "template"
          readonly id: string
          readonly name: string
          readonly subtitle: string
          readonly runsBucket: RoutineRunsBucket
          readonly apps: readonly { readonly slug: string; readonly name: string }[]
          readonly featured?: boolean
        }

    const unified: UnifiedRoutine[] = [
      ...userRoutines.map((r) => ({
        source: "yours" as const,
        id: r.id,
        name: r.name,
        subtitle: formatRoutineSubtitle(r),
        runsBucket: classifyRoutineBucket(r),
        apps: [] as const,
        enabled: r.enabled,
      })),
      ...templateEntries.map((tpl) => ({
        source: "template" as const,
        id: tpl.id,
        name: tpl.name,
        subtitle: tpl.scheduleSummary,
        runsBucket: tpl.runsBucket,
        apps: tpl.apps,
        featured: tpl.featured,
      })),
    ]

    const renderRoutineGrid = (entries: readonly UnifiedRoutine[]) => (
      <div className="grid grid-cols-1 gap-x-8 md:grid-cols-2">
        {entries.map((entry) => (
          <ExploreRow
            key={`${entry.source}:${entry.id}`}
            tile={
              <ItemIcon
                name={entry.name}
                slug={entry.id}
                kind="routine"
                size="md"
                badge={resolveItemBadge({ kind: "routine", name: entry.name })}
              />
            }
            name={entry.name}
            subtitle={entry.subtitle}
            rightSlot={
              entry.source === "yours" ? (
                <span className="text-footnote text-muted">{entry.enabled ? "On" : "Paused"}</span>
              ) : (
                <MiniAppStack apps={entry.apps} />
              )
            }
            onClick={() =>
              void navigate({
                to: KIKO_ROUTES.exploreRoutine(entry.id) as never,
              })
            }
          />
        ))}
      </div>
    )

    const filtered = unified.filter((entry) => {
      if (primaryFilter !== "any" && entry.runsBucket !== primaryFilter) return false
      if (
        secondaryFilter !== "any" &&
        !entry.apps.some((a) => a.slug === secondaryFilter)
      ) {
        return false
      }
      if (q) {
        const hay = `${entry.name} ${entry.subtitle} ${entry.apps.map((a) => a.name).join(" ")}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    if (hasFilterOrSearch) {
      if (filtered.length === 0) {
        return renderEmpty(
          "Nothing here yet. Ask Yuki to set one up from a sentence, like “every Friday, recap what shipped”.",
        )
      }
      return (
        <>
          {ROUTINE_RUNS.map((bucket) => {
            const group = filtered.filter((e) => e.runsBucket === bucket)
            if (group.length === 0) return null
            return (
              <section key={bucket}>
                <SectionHeader title={bucket} count={group.length} />
                {renderRoutineGrid(group)}
              </section>
            )
          })}
        </>
      )
    }

    const yours = unified.filter((e) => e.source === "yours")
    const featured = unified.filter((e) => e.source === "template" && e.featured)
    const starters = unified.filter((e) => e.source === "template" && !e.featured)

    return (
      <>
        {yours.length > 0 ? (
          <section>
            <SectionHeader title="Yours" />
            {renderRoutineGrid(yours)}
          </section>
        ) : null}
        {featured.length > 0 ? (
          <section>
            <SectionHeader title="Featured" />
            {renderRoutineGrid(featured)}
          </section>
        ) : null}
        {starters.length > 0 ? (
          <section>
            <SectionHeader title="Start from one of these" />
            {renderRoutineGrid(starters)}
          </section>
        ) : null}
        <p className="mt-7 mb-0 text-footnote text-muted">
          Or just tell Yuki in a chat, like “every Friday at 5, recap what shipped”. It becomes a
          routine.
        </p>
      </>
    )
  }

  return (
    <div className={EXPLORE_PAGE_SHELL_CLASS}>
      <ExploreBreadcrumb
        segments={[
          { label: "Explore", onClick: handleResetHome },
          { label: currentTabConfig.label },
        ]}
      />

      <div className={EXPLORE_SCROLL_AREA_CLASS}>
        <div className={EXPLORE_PAGE_INNER_CLASS}>
          <header className="flex flex-wrap items-end justify-between gap-4">
            <div className="min-w-0">
              <h1 className="m-0 font-title text-display font-normal text-primary">Explore</h1>
              <p className="mt-1 mb-0 text-base text-secondary">
                Apps, skills and plugins for Yuki
              </p>
            </div>

            <div className="flex items-center gap-2">
              <label className="flex h-9 w-[260px] items-center gap-2 rounded-pill bg-field px-3 text-muted transition-shadow duration-fast ease-out focus-within:shadow-[0_0_0_1px_var(--yk-n-8)] sm:w-[300px]">
                <AppIcon icon={Search01Icon} className="size-[15px] shrink-0 text-muted" />
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={currentTabConfig.searchPlaceholder}
                  aria-label={currentTabConfig.searchPlaceholder}
                  className="w-full min-w-0 bg-transparent text-base pointer-fine:text-body text-primary outline-none placeholder:text-muted"
                />
              </label>

              <Menu>
                <MenuTrigger className={ICON_BUTTON_CLASS} aria-label="More ways to add">
                  <MoreDotsIcon size={17} />
                </MenuTrigger>
                <MenuContent align="end" width="content">
                  <MenuGroup>
                    <MenuGroupLabel>Add your own</MenuGroupLabel>
                    <MenuItem onClick={() => setConnectState({ open: true, mode: "oauth" })}>
                      <AppIcon icon={Link01Icon} className="size-4 text-secondary" />
                      <span>Add a custom connector</span>
                    </MenuItem>
                    <MenuItem onClick={() => setImportSkillOpen(true)}>
                      <AppIcon icon={SparklesIcon} className="size-4 text-secondary" />
                      <span>Import a skill from a link</span>
                    </MenuItem>
                    <MenuItem onClick={() => setUploadOpen(true)}>
                      <AppIcon icon={Upload01Icon} className="size-4 text-secondary" />
                      <span className="flex-1">Upload a plugin</span>
                      <span className="ml-4 text-footnote text-muted">.zip .skill .md</span>
                    </MenuItem>
                    <MenuItem onClick={handleCreateWithYuki}>
                      <AppIcon icon={PencilEdit02Icon} className="size-4 text-secondary" />
                      <span>Create one with Yuki</span>
                    </MenuItem>
                  </MenuGroup>

                  <MenuSeparator />

                  <MenuGroup>
                    <MenuGroupLabel>Catalog</MenuGroupLabel>
                    <MenuItem onClick={() => setSourcesOpen(true)}>
                      <AppIcon icon={Store01Icon} className="size-4 text-secondary" />
                      <span className="flex-1">Sources</span>
                      <span className="ml-4 text-footnote text-muted tabular-nums">
                        {catalogSources.length}
                      </span>
                    </MenuItem>
                    <MenuItem onClick={handleRefreshAll} disabled={refreshCatalog.isPending}>
                      <AppIcon icon={RefreshIcon} className="size-4 text-secondary" />
                      <span>
                        {refreshCatalog.isPending ? "Refreshing catalogs…" : "Refresh all catalogs"}
                      </span>
                    </MenuItem>
                  </MenuGroup>
                </MenuContent>
              </Menu>
            </div>
          </header>

          <div className="relative mt-6 flex items-center gap-0.5">
            <div role="tablist" aria-label="Explore sections" className="flex items-center gap-0.5">
              {TAB_CONFIG.map((t) => {
                const active = tab === t.id
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => handleTabChange(t.id)}
                    className={cn(
                      "inline-flex h-8 cursor-pointer items-center rounded-pill px-3 text-base transition-colors duration-fast ease-out",
                      active
                        ? "bg-selected text-primary"
                        : "text-secondary hover:bg-hover hover:text-primary",
                    )}
                  >
                    {t.label}
                  </button>
                )
              })}
            </div>

            <div className="flex-1" />

            <button
              type="button"
              aria-expanded={filterOpen}
              onClick={() => setFilterOpen((prev) => !prev)}
              className={cn(
                "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-pill px-2.5 text-body transition-colors duration-fast ease-out hover:bg-hover",
                filterOpen && "bg-hover",
                primaryFilter !== "any" || secondaryFilter !== "any"
                  ? "text-primary"
                  : "text-secondary hover:text-primary",
              )}
            >
              <AppIcon icon={FilterHorizontalIcon} className="size-3.5 shrink-0" />
              <span className="max-w-[260px] truncate">{activeFilterButtonLabel}</span>
              <AppIcon icon={ArrowDown01Icon} className="size-[13px] shrink-0 text-muted" />
            </button>

            <FilterPopover
              open={filterOpen}
              onClose={() => setFilterOpen(false)}
              leftTitle={filterConfig.leftTitle}
              leftValue={primaryFilter}
              leftOptions={filterConfig.leftOptions}
              onLeftChange={(val) => setPrimaryFilter(val)}
              rightTitle={filterConfig.rightTitle}
              rightValue={secondaryFilter}
              rightOptions={filterConfig.rightOptions}
              onRightChange={(val) => setSecondaryFilter(val)}
            />
          </div>

          {selectedUnconnectedHub ? (
            <p className="mt-4 -mb-4 text-body text-secondary">
              {selectedUnconnectedHub.name} brings these apps to Yuki with one sign-in.{" "}
              <button
                type="button"
                onClick={() =>
                  setConnectState({
                    open: true,
                    mode: "hub",
                    hubId: selectedUnconnectedHub.id,
                    name: selectedUnconnectedHub.name,
                    url: selectedUnconnectedHub.endpointUrl ?? selectedUnconnectedHub.urlPlaceholder,
                    docsUrl: selectedUnconnectedHub.docsUrl,
                  })
                }
                className="cursor-pointer text-primary underline decoration-[var(--yk-n-8)] underline-offset-[3px] transition-colors duration-fast hover:decoration-primary"
              >
                Connect {selectedUnconnectedHub.name}
              </button>
            </p>
          ) : null}

          <div className="min-h-[240px]">
            {tab === "apps" && renderAppsContent()}
            {tab === "skills" && renderSkillsContent()}
            {tab === "plugins" && renderPluginsContent()}
            {tab === "routines" && renderRoutinesContent()}
          </div>
        </div>
      </div>

      <ConnectModal
        open={connectState.open}
        onOpenChange={(open) => setConnectState((prev) => ({ ...prev, open }))}
        managedHubs={managedHubs}
        initialMode={connectState.mode}
        initialHubId={connectState.hubId}
        initialName={connectState.name}
        initialSlug={connectState.slug}
        initialUrl={connectState.url}
        initialAuth={connectState.auth}
        initialDocsUrl={connectState.docsUrl}
      />

      <CatalogSourcesModal
        open={sourcesOpen}
        onOpenChange={setSourcesOpen}
        onAddMarketplace={() => setAddMarketplaceOpen(true)}
      />

      <UploadPluginModal open={uploadOpen} onOpenChange={setUploadOpen} />

      <AddMarketplaceModal open={addMarketplaceOpen} onOpenChange={setAddMarketplaceOpen} />

      <Dialog open={importSkillOpen} onOpenChange={setImportSkillOpen}>
        <DialogPopup className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="font-title text-title font-normal">
              Import a skill from a link
            </DialogTitle>
            <DialogDescription>
              Paste a GitHub repository, direct SKILL.md URL, or owner/repo/path.
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(e) => void handleImportSkillSubmit(e)}
          >
            <DialogPanel>
              <label className="mb-1.5 block text-footnote text-secondary" htmlFor="skill-source">
                GitHub URL or SKILL.md link
              </label>
              <Input
                id="skill-source"
                value={skillSourceUrl}
                onChange={(e) => setSkillSourceUrl(e.target.value)}
                placeholder="https://github.com/owner/repo/tree/main/skills/my-skill"
                className="text-base pointer-fine:text-body"
              />
            </DialogPanel>
            <DialogFooter>
              <button
                type="button"
                onClick={() => setImportSkillOpen(false)}
                className={SECONDARY_PILL_BUTTON_CLASS}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={importSkill.isPending || !skillSourceUrl.trim()}
                className={PRIMARY_PILL_BUTTON_CLASS}
              >
                {importSkill.isPending ? "Importing…" : "Import"}
              </button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </div>
  )
}
