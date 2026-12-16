import {
  ArrowDown01Icon,
  FilterHorizontalIcon,
  FolderCodeIcon,
  Layers01Icon,
  Link01Icon,
  LinkSquare02Icon,
  PencilEdit02Icon,
  RefreshIcon,
  Search01Icon,
  SparklesIcon,
  Store01Icon,
  Tick02Icon,
  Upload01Icon,
} from "@hugeicons/core-free-icons"
import { useNavigate, useSearch } from "@tanstack/react-router"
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
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu"
import { toast } from "~/components/ui/toast"
import { AppIcon, MoreDotsIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"
import { sendMessage } from "~/state/app-store"
import {
  type CatalogItem,
  type ManagedHubSpec,
  useCatalogExploreQuery,
  useCatalogRefreshMutation,
  useCatalogSourcesQuery,
  useMcpServersQuery,
  usePluginsQuery,
  useRoutinesQuery,
  useSkillImportMutation,
  useSkillsDetailQuery,
} from "~/state/queries"
import { formatScheduleSummary } from "~/pages/scheduled/ScheduledTaskModal"
import { AddMarketplaceModal } from "./AddMarketplaceModal"
import { CatalogSourcesModal } from "./CatalogSourcesModal"
import { ConnectModal, type ConnectModalMode } from "./ConnectModal"
import { UploadPluginModal } from "./UploadPluginModal"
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
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
  SectionHeader,
  extractHost,
  isComposioCatalogItem,
  isComposioEndpointUrl,
  isHiddenCategory,
  isMcpServerConnected,
  slugifyCategory,
  useDebouncedValue,
} from "./explore-shared"
import { NO_ITEMS } from "~/lib/no-items"

type ExploreTab = "apps" | "skills" | "plugins" | "routines"

const TABS: readonly { readonly id: ExploreTab; readonly label: string; readonly searchPlaceholder: string }[] = [
  { id: "apps", label: "Apps", searchPlaceholder: "Search apps" },
  { id: "skills", label: "Skills", searchPlaceholder: "Search skills" },
  { id: "plugins", label: "Plugins", searchPlaceholder: "Search plugins" },
  { id: "routines", label: "Routines", searchPlaceholder: "Search routines" },
]

function resolveAppSourceKey(
  item: CatalogItem,
  managedHubs: readonly ManagedHubSpec[],
): { readonly id: string; readonly label: string; readonly hub?: ManagedHubSpec } {
  if (isComposioCatalogItem(item)) {
    const hub = managedHubs.find((h) => h.id === "composio")
    return { id: "composio", label: hub?.name ?? "Composio", ...(hub ? { hub } : {}) }
  }
  const url = (item.connectorUrl ?? "").toLowerCase()
  for (const hub of managedHubs) {
    if (
      (hub.endpointUrl && url.startsWith(hub.endpointUrl.toLowerCase())) ||
      item.id.startsWith(`${hub.id}:`)
    ) {
      return { id: hub.id, label: hub.name, hub }
    }
  }
  const sourceId = item.sourceId || "direct"
  const sourceLabel = item.sourceLabel || "Direct"
  return { id: sourceId, label: sourceLabel }
}

function classifyRoutineBucket(routine: {
  readonly scheduleType: string
  readonly schedule: string
  readonly triggerKind?: string | null
  readonly watchKind?: string | null
}): string {
  if ((routine.triggerKind && routine.triggerKind !== "schedule") || routine.watchKind) {
    return "When something happens"
  }
  if (routine.scheduleType === "event" || routine.scheduleType === "watch") {
    return "When something happens"
  }
  if (routine.scheduleType === "rrule") {
    const upper = routine.schedule.toUpperCase()
    if (upper.includes("FREQ=WEEKLY")) {
      const byday = /BYDAY=([^;]+)/.exec(upper)?.[1] ?? ""
      const days = byday.split(",").filter(Boolean)
      const isWeekdays =
        days.length === 5 &&
        ["MO", "TU", "WE", "TH", "FR"].every((d) => days.includes(d))
      if (!isWeekdays && days.length < 7) return "Every week"
    }
    return "Every day"
  }
  if (routine.scheduleType === "cron") {
    const parts = routine.schedule.trim().split(/\s+/)
    const dow = parts[4] ?? "*"
    if (dow !== "*" && !dow.includes("1-5")) return "Every week"
  }
  return "Every day"
}

interface FilterOption {
  readonly value: string
  readonly label: string
  readonly count?: number
  readonly statusLabel?: string
  readonly logoSlug?: string
  readonly logoUrl?: string
}

interface FilterPopoverProps {
  readonly open: boolean
  readonly onOpenChange: (next: boolean) => void
  readonly buttonLabel: string
  readonly active: boolean
  readonly leftTitle: string
  readonly leftOptions: readonly FilterOption[]
  readonly leftValue: string
  readonly onLeftChange: (val: string) => void
  readonly rightTitle?: string
  readonly rightOptions?: readonly FilterOption[]
  readonly rightValue?: string
  readonly onRightChange?: (val: string) => void
}

function FilterPopover({
  open,
  onOpenChange,
  buttonLabel,
  active,
  leftTitle,
  leftOptions,
  leftValue,
  onLeftChange,
  rightTitle,
  rightOptions,
  rightValue,
  onRightChange,
}: FilterPopoverProps): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- dismiss filter popover on outside pointerdown or Escape
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        onOpenChange(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onOpenChange(false)
    }
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => {
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
    }
  }, [open, onOpenChange])

  const hasLeft = leftOptions.length > 1
  const hasRight = Boolean(rightTitle && rightOptions && rightOptions.length > 1 && onRightChange)
  const twoCols = hasLeft && hasRight

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => onOpenChange(!open)}
        className={cn(
          "inline-flex h-8 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[var(--yk-radius-card)] px-2.5 font-sans text-footnote font-medium transition-[background-color,color] duration-fast ease-out",
          open || active
            ? "bg-hover text-primary"
            : "text-secondary hover:bg-hover hover:text-primary",
        )}
      >
        <AppIcon icon={FilterHorizontalIcon} className="size-[15px] shrink-0" />
        <span>{buttonLabel}</span>
        <AppIcon
          icon={ArrowDown01Icon}
          className={cn(
            "size-[13px] shrink-0 transition-transform duration-fast ease-out",
            open && "rotate-180",
          )}
        />
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="Filter"
          className={cn(
            "yk-pop-in absolute top-[calc(100%+6px)] right-0 z-30 grid gap-5 rounded-panel bg-field p-3 shadow-modal",
            twoCols
              ? "w-[min(460px,calc(100vw-32px))] grid-cols-1 sm:grid-cols-2"
              : "w-[min(240px,calc(100vw-32px))] grid-cols-1",
          )}
        >
          {hasLeft || !hasRight ? (
            <div className="min-w-0">
              <div className="px-2 pb-1.5 text-caption text-muted">{leftTitle}</div>
              <div className="flex flex-col gap-0.5">
                {leftOptions.map((opt) => {
                  const selected = leftValue === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => onLeftChange(opt.value)}
                      className={cn(
                        "flex h-8 w-full cursor-pointer items-center gap-2 rounded-card px-2 text-left text-body transition-colors duration-fast",
                        selected
                          ? "bg-selected text-primary"
                          : "text-primary hover:bg-hover",
                      )}
                    >
                      <span className="grid size-3.5 shrink-0 place-items-center text-secondary">
                        {selected ? <AppIcon icon={Tick02Icon} className="size-3" /> : null}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                      {opt.count !== undefined ? (
                        <span className="shrink-0 text-footnote text-muted tabular-nums">
                          {opt.count}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}

          {hasRight && rightOptions && onRightChange ? (
            <div className="min-w-0">
              <div className="px-2 pb-1.5 text-caption text-muted">{rightTitle}</div>
              <div className="flex flex-col gap-0.5">
                {rightOptions.map((opt) => {
                  const selected = rightValue === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => onRightChange(opt.value)}
                      className={cn(
                        "flex h-8 w-full cursor-pointer items-center gap-2 rounded-card px-2 text-left text-body transition-colors duration-fast",
                        selected
                          ? "bg-selected text-primary"
                          : "text-primary hover:bg-hover",
                      )}
                    >
                      <span className="grid size-3.5 shrink-0 place-items-center text-secondary">
                        {selected ? <AppIcon icon={Tick02Icon} className="size-3" /> : null}
                      </span>
                      {opt.logoSlug || opt.logoUrl ? (
                        <ItemIcon
                          name={opt.label}
                          slug={opt.logoSlug ?? opt.label}
                          logoUrl={opt.logoUrl}
                          kind="connector"
                          size="xs"
                        />
                      ) : null}
                      <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                      {opt.statusLabel ? (
                        <span className="shrink-0 text-footnote text-muted">{opt.statusLabel}</span>
                      ) : opt.count !== undefined ? (
                        <span className="shrink-0 text-footnote text-muted tabular-nums">
                          {opt.count}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function ExplorePage(): ReactElement {
  const navigate = useNavigate()
  const search = useSearch({ strict: false }) as { readonly tab?: string }
  const initialTab: ExploreTab =
    search.tab === "skills" || search.tab === "plugins" || search.tab === "routines"
      ? search.tab
      : "apps"
  const [tab, setTab] = useState<ExploreTab>(initialTab)
  const [lastRouteTab, setLastRouteTab] = useState(search.tab)
  if (search.tab !== lastRouteTab) {
    setLastRouteTab(search.tab)
    if (
      search.tab === "apps" ||
      search.tab === "skills" ||
      search.tab === "plugins" ||
      search.tab === "routines"
    ) {
      setTab(search.tab)
    }
  }
  const [query, setQuery] = useState("")
  const [filterOpen, setFilterOpen] = useState(false)
  const [primaryFilter, setPrimaryFilter] = useState("any")
  const [secondaryFilter, setSecondaryFilter] = useState("any")

  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [addMarketplaceOpen, setAddMarketplaceOpen] = useState(false)
  const [importSkillOpen, setImportSkillOpen] = useState(false)
  const [skillSourceUrl, setSkillSourceUrl] = useState("")
  const [connectState, setConnectState] = useState<{
    readonly open: boolean
    readonly mode: ConnectModalMode
    readonly hubId?: string
  }>({ open: false, mode: "oauth" })

  const debouncedQuery = useDebouncedValue(query, 200)

  const exploreQuery = useCatalogExploreQuery({
    query: debouncedQuery.trim() || undefined,
  })
  const sourcesQuery = useCatalogSourcesQuery()
  const mcpQuery = useMcpServersQuery()
  const skillsQuery = useSkillsDetailQuery()
  const pluginsQuery = usePluginsQuery()
  const routinesQuery = useRoutinesQuery()

  const refreshCatalog = useCatalogRefreshMutation()
  const importSkill = useSkillImportMutation()

  const managedHubs = exploreQuery.data?.managedHubs ?? NO_ITEMS
  const catalogItems = exploreQuery.data?.items ?? NO_ITEMS
  const sourceCount = sourcesQuery.data?.length ?? exploreQuery.data?.sources.length ?? 0

  const handleTabChange = (next: ExploreTab) => {
    setTab(next)
    setPrimaryFilter("any")
    setSecondaryFilter("any")
    setFilterOpen(false)
  }

  const handleResetHome = () => {
    setQuery("")
    setPrimaryFilter("any")
    setSecondaryFilter("any")
    setFilterOpen(false)
  }

  // Merge connected connector hubs and custom MCP servers into Apps so Yours is always complete.
  const allApps = useMemo(() => {
    const catalogApps = catalogItems.filter((i) => i.kind === "connector")
    const seenUrls = new Set(
      catalogApps.map((a) => (a.connectorUrl ?? "").trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean),
    )
    const seenNames = new Set(catalogApps.map((a) => a.name.toLowerCase()))
    const hubByEndpoint = new Map(
      managedHubs
        .map((h) => [(h.endpointUrl ?? h.urlPlaceholder).trim().replace(/\/+$/, "").toLowerCase(), h] as const)
        .filter(([k]) => Boolean(k)),
    )
    const extraConnected: CatalogItem[] = []
    for (const srv of mcpQuery.data ?? []) {
      const urlKey = srv.url.trim().replace(/\/+$/, "").toLowerCase()
      const matchedHub =
        hubByEndpoint.get(urlKey) ??
        (isComposioEndpointUrl(srv.url) ? managedHubs.find((h) => h.id === "composio") : undefined)
      if (matchedHub) {
        const connected = isMcpServerConnected(srv)
        extraConnected.push({
          id: `hub:${matchedHub.id}`,
          slug: matchedHub.id,
          kind: "connector",
          name: matchedHub.name,
          description: matchedHub.description,
          publisher: matchedHub.name,
          verified: true,
          official: true,
          categories: [],
          sourceId: matchedHub.id,
          sourceLabel: matchedHub.name,
          connectorUrl: matchedHub.endpointUrl ?? matchedHub.urlPlaceholder,
          docsUrl: matchedHub.docsUrl,
          authMode: matchedHub.authMode,
          ...(matchedHub.logoUrl ? { logoUrl: matchedHub.logoUrl } : {}),
          connected,
          ...(srv.toolCount !== null ? { toolCount: srv.toolCount } : {}),
        })
        continue
      }
      if (seenUrls.has(urlKey) || seenNames.has(srv.name.toLowerCase())) continue
      extraConnected.push({
        id: `mcp:${srv.id}`,
        slug: srv.name.toLowerCase(),
        kind: "connector",
        name: srv.name,
        description: extractHost(srv.url) ?? srv.url,
        publisher: extractHost(srv.url) ?? "Custom",
        verified: false,
        official: false,
        categories: [],
        sourceId: "custom",
        sourceLabel: "Custom connector",
        connectorUrl: srv.url,
        authMode: srv.authMode,
        connected: isMcpServerConnected(srv),
        ...(srv.toolCount !== null ? { toolCount: srv.toolCount } : {}),
      })
    }
    return [...extraConnected, ...catalogApps]
  }, [catalogItems, mcpQuery.data, managedHubs])

  // Merge standalone installed user skills that aren't in the catalog into Skills.
  // Plugin-owned skills stay grouped inside their plugin (matching Your plugins).
  const allSkills = useMemo(() => {
    const catalogSkills = catalogItems.filter((i) => i.kind === "skill")
    const seen = new Set(catalogSkills.map((s) => s.name.toLowerCase()))
    const ownSkills: CatalogItem[] = []
    for (const sk of skillsQuery.data ?? []) {
      if (sk.source?.startsWith("plugin:")) continue
      if (seen.has(sk.name.toLowerCase())) continue
      seen.add(sk.name.toLowerCase())
      ownSkills.push({
        id: `local-skill:${sk.name}`,
        slug: sk.name,
        kind: "skill",
        name: sk.name,
        description: sk.description || "Installed skill",
        publisher: sk.source === "manual" || sk.source === "upload" ? "You" : "Community",
        verified: false,
        official: false,
        categories: [],
        sourceId: sk.source,
        sourceLabel: sk.source === "manual" ? "Created by you" : "Imported",
        installed: true,
      })
    }
    return [...ownSkills, ...catalogSkills]
  }, [catalogItems, skillsQuery.data])

  // Merge installed plugins that aren't in the catalog into Plugins.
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
        categories: p.categories ?? [],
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

  // Build Filter popover strictly from real upstream categories, sources, and publishers (zero ghost rows).
  const filterConfig = useMemo(() => {
    if (tab === "apps") {
      const catCounts = new Map<string, number>()
      const srcMap = new Map<
        string,
        { label: string; count: number; hub?: ManagedHubSpec }
      >()
      for (const hub of managedHubs) {
        srcMap.set(hub.id, { label: hub.name, count: 0, hub })
      }
      for (const app of allApps) {
        for (const cat of app.categories) {
          if (!isHiddenCategory(cat)) catCounts.set(cat, (catCounts.get(cat) ?? 0) + 1)
        }
        const src = resolveAppSourceKey(app, managedHubs)
        const prev = srcMap.get(src.id)
        srcMap.set(src.id, {
          label: prev?.label ?? src.label,
          count: (prev?.count ?? 0) + 1,
          ...(prev?.hub ?? src.hub ? { hub: prev?.hub ?? src.hub } : {}),
        })
      }
      const leftOptions: FilterOption[] = [
        { value: "any", label: "Any category", count: allApps.length },
        ...[...catCounts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([label, count]) => ({ value: label, label, count })),
      ]
      const rightOptions: FilterOption[] = [
        { value: "any", label: "Any source" },
        ...[...srcMap.entries()]
          .filter(([, meta]) => meta.count > 0 || Boolean(meta.hub))
          .map(([id, meta]) => ({
            value: id,
            label: meta.label,
            ...(meta.hub ? { logoSlug: meta.hub.id, logoUrl: meta.hub.logoUrl } : {}),
            ...(meta.hub?.connected
              ? { statusLabel: "Connected" }
              : meta.count > 0
                ? { count: meta.count }
                : {}),
          })),
      ]
      return {
        leftTitle: "Category",
        leftOptions,
        rightTitle: "Source",
        rightOptions,
      }
    }

    if (tab === "skills" || tab === "plugins") {
      const pool = tab === "skills" ? allSkills : allPlugins
      const catCounts = new Map<string, number>()
      const makerCounts = new Map<string, number>()
      for (const item of pool) {
        for (const cat of item.categories) {
          if (!isHiddenCategory(cat)) catCounts.set(cat, (catCounts.get(cat) ?? 0) + 1)
        }
        const maker = item.publisher.trim() || "Community"
        makerCounts.set(maker, (makerCounts.get(maker) ?? 0) + 1)
      }
      return {
        leftTitle: "Category",
        leftOptions: [
          { value: "any", label: "Any", count: pool.length },
          ...[...catCounts.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([label, count]) => ({ value: label, label, count })),
        ],
        rightTitle: "Made by",
        rightOptions: [
          { value: "any", label: "Any" },
          ...[...makerCounts.entries()]
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([label, count]) => ({ value: label, label, count })),
        ],
      }
    }

    const runCounts = new Map<string, number>()
    for (const r of userRoutines) {
      const b = classifyRoutineBucket(r)
      runCounts.set(b, (runCounts.get(b) ?? 0) + 1)
    }
    return {
      leftTitle: "Runs",
      leftOptions: [
        { value: "any", label: "Any", count: userRoutines.length },
        ...[...runCounts.entries()].map(([label, count]) => ({ value: label, label, count })),
      ],
    }
  }, [tab, allApps, allSkills, allPlugins, managedHubs, userRoutines])

  const filterButtonLabel = useMemo(() => {
    const parts: string[] = []
    if (primaryFilter !== "any") {
      const found = filterConfig.leftOptions.find((o) => o.value === primaryFilter)
      if (found) parts.push(found.label)
    }
    if (secondaryFilter !== "any" && filterConfig.rightOptions) {
      const found = filterConfig.rightOptions.find((o) => o.value === secondaryFilter)
      if (found) parts.push(found.label)
    }
    return parts.length > 0 ? parts.join(", ") : "Filter"
  }, [primaryFilter, secondaryFilter, filterConfig])

  const activeUnconnectedHub = useMemo(() => {
    if (tab !== "apps" || secondaryFilter === "any") return null
    const hub = managedHubs.find((h) => h.id === secondaryFilter)
    if (!hub || hub.connected) return null
    return hub
  }, [tab, secondaryFilter, managedHubs])

  const showFilterButton =
    filterConfig.leftOptions.length > 1 ||
    (filterConfig.rightOptions !== undefined && filterConfig.rightOptions.length > 1)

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

  const handleImportSkillSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const source = skillSourceUrl.trim()
    if (!source) return
    try {
      const imported: unknown = await importSkill.mutateAsync({ source })
      const first = Array.isArray(imported) ? imported[0] : imported
      const importedName =
        first && typeof first === "object" && "name" in first && typeof first.name === "string"
          ? first.name
          : undefined
      toast.success(importedName ? `Imported skill ${importedName}` : "Skill imported")
      setSkillSourceUrl("")
      setImportSkillOpen(false)
      if (importedName) {
        void navigate({ to: KIKO_ROUTES.exploreSkill(importedName) as never })
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to import skill")
    }
  }

  const handleCreateWithYuki = () => {
    void navigate({ to: "/" })
    void sendMessage(MAIN_THREAD_ID, CREATE_WITH_YUKI_PROMPT)
  }

  const currentTabConfig = TABS.find((t) => t.id === tab)!

  const renderEmpty = (message: string) => (
    <p className="mt-10 text-body text-muted">{message}</p>
  )

  const renderGroupedByCategory = (items: readonly CatalogItem[]) => {
    const groups = new Map<string, CatalogItem[]>()
    for (const item of items) {
      const visibleCat = item.categories.find((c) => !isHiddenCategory(c))
      const bucketKey = visibleCat ?? (item.sourceLabel || "Apps")
      const bucket = groups.get(bucketKey) ?? []
      bucket.push(item)
      groups.set(bucketKey, bucket)
    }
    return (
      <>
        {[...groups.entries()].map(([groupTitle, groupItems]) => (
          <section key={groupTitle}>
            <SectionHeader title={groupTitle} count={groupItems.length} />
            <CatalogGrid
              items={groupItems}
              onSelect={handleSelectItem}
              managedHubs={managedHubs}
              preferredHubId={
                tab === "apps" && secondaryFilter !== "any" ? secondaryFilter : null
              }
            />
          </section>
        ))}
      </>
    )
  }

  const renderCatalogTab = (
    items: readonly CatalogItem[],
    kindLabel: string,
    emptyMessage: string,
  ) => {
    if (exploreQuery.isLoading && items.length === 0) {
      return <CatalogSkeleton className="mt-8" />
    }

    const filtered = items.filter((item) => {
      if (primaryFilter !== "any" && !item.categories.includes(primaryFilter)) return false
      if (secondaryFilter !== "any") {
        if (tab === "apps") {
          if (resolveAppSourceKey(item, managedHubs).id !== secondaryFilter) return false
        } else if ((item.publisher.trim() || "Community") !== secondaryFilter) {
          return false
        }
      }
      if (q) {
        const hay = `${item.name} ${item.slug} ${item.description} ${item.publisher} ${item.categories.join(" ")}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    if (hasFilterOrSearch) {
      if (filtered.length === 0) {
        if (activeUnconnectedHub) return null
        return renderEmpty(emptyMessage)
      }
      return renderGroupedByCategory(filtered)
    }

    const unconnectedHubs =
      tab === "apps" ? managedHubs.filter((h) => !h.connected) : NO_ITEMS

    if (items.length === 0 && unconnectedHubs.length === 0) {
      return renderEmpty(emptyMessage)
    }

    const seen = new Set<string>()
    const mine = items.filter((i) => {
      const isMine = i.kind === "connector" ? Boolean(i.connected) : Boolean(i.installed)
      if (!isMine) return false
      seen.add(i.id)
      return true
    })
    const rest = items.filter((i) => !seen.has(i.id))

    if (tab === "apps") {
      const byCategory = new Map<string, CatalogItem[]>()
      const uncategorizedBySource = new Map<string, CatalogItem[]>()
      for (const item of rest) {
        const visibleCat = item.categories.find((c) => !isHiddenCategory(c))
        if (visibleCat) {
          const bucket = byCategory.get(visibleCat) ?? []
          bucket.push(item)
          byCategory.set(visibleCat, bucket)
        } else {
          const label = item.sourceLabel || "Connectors"
          const bucket = uncategorizedBySource.get(label) ?? []
          bucket.push(item)
          uncategorizedBySource.set(label, bucket)
        }
      }

      return (
        <>
          {unconnectedHubs.length > 0 ? (
            <p className="mt-4 mb-0 text-body text-secondary">
              {unconnectedHubs.length === 1 ? (
                <>
                  {unconnectedHubs[0]!.name} brings its apps to Yuki with one sign-in.{" "}
                  <button
                    type="button"
                    onClick={() =>
                      setConnectState({
                        open: true,
                        mode: "hub",
                        hubId: unconnectedHubs[0]!.id,
                      })
                    }
                    className="cursor-pointer border-0 bg-transparent p-0 text-body text-primary underline decoration-[var(--yk-n-8)] underline-offset-[3px] hover:decoration-current"
                  >
                    Connect {unconnectedHubs[0]!.name}
                  </button>
                </>
              ) : (
                <>
                  Connect a hub to bring its apps to Yuki with one sign-in:{" "}
                  {unconnectedHubs.map((hub, idx) => (
                    <span key={hub.id}>
                      {idx > 0 ? ", " : ""}
                      <button
                        type="button"
                        onClick={() =>
                          setConnectState({
                            open: true,
                            mode: "hub",
                            hubId: hub.id,
                          })
                        }
                        className="cursor-pointer border-0 bg-transparent p-0 text-body text-primary underline decoration-[var(--yk-n-8)] underline-offset-[3px] hover:decoration-current"
                      >
                        {hub.name}
                      </button>
                    </span>
                  ))}
                </>
              )}
            </p>
          ) : null}

          {mine.length > 0 ? (
            <section>
              <SectionHeader title="Connected" count={mine.length} />
              <CatalogGrid items={mine} onSelect={handleSelectItem} managedHubs={managedHubs} />
            </section>
          ) : null}

          {[...byCategory.entries()].map(([category, groupItems]) => (
            <section key={category}>
              <SectionHeader
                title={category}
                count={groupItems.length}
                {...(groupItems.length > 4
                  ? {
                      actionLabel: "See all",
                      onAction: () =>
                        void navigate({
                          to: KIKO_ROUTES.exploreCategory(slugifyCategory(category)) as never,
                        }),
                    }
                  : {})}
              />
              <CatalogGrid
                items={groupItems.slice(0, 4)}
                onSelect={handleSelectItem}
                managedHubs={managedHubs}
              />
            </section>
          ))}

          {[...uncategorizedBySource.entries()].map(([sourceLabel, groupItems]) => (
            <section key={sourceLabel}>
              <SectionHeader title={sourceLabel} count={groupItems.length} />
              <CatalogGrid
                items={groupItems}
                onSelect={handleSelectItem}
                managedHubs={managedHubs}
              />
            </section>
          ))}
        </>
      )
    }

    // Skills & Plugins: Yours first, then grouped by real upstream source.
    const bySource = new Map<string, CatalogItem[]>()
    for (const item of rest) {
      const label = item.sourceLabel || (kindLabel.charAt(0).toUpperCase() + kindLabel.slice(1))
      const bucket = bySource.get(label) ?? []
      bucket.push(item)
      bySource.set(label, bucket)
    }

    return (
      <>
        {mine.length > 0 ? (
          <section>
            <SectionHeader title="Yours" count={mine.length} />
            <CatalogGrid items={mine} onSelect={handleSelectItem} managedHubs={managedHubs} />
          </section>
        ) : null}
        {[...bySource.entries()].map(([sourceLabel, groupItems]) => (
          <section key={sourceLabel}>
            <SectionHeader title={sourceLabel} count={groupItems.length} />
            <CatalogGrid items={groupItems} onSelect={handleSelectItem} managedHubs={managedHubs} />
          </section>
        ))}
      </>
    )
  }

  const renderRoutinesTab = () => {
    const filtered = userRoutines.filter((r) => {
      if (primaryFilter !== "any" && classifyRoutineBucket(r) !== primaryFilter) {
        return false
      }
      if (q) {
        const hay = `${r.name} ${r.prompt} ${r.schedule}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })

    return (
      <>
        {filtered.length === 0 ? (
          renderEmpty("No routines yet.")
        ) : (
          <section>
            <SectionHeader title="Yours" count={filtered.length} />
            <div className="grid grid-cols-1 gap-x-8 md:grid-cols-2">
              {filtered.map((r) => (
                <ExploreRow
                  key={r.id}
                  tile={<ItemIcon name={r.name} slug={r.id} kind="routine" size="md" />}
                  name={r.name}
                  subtitle={formatScheduleSummary(r.scheduleType, r.schedule)}
                  rightSlot={
                    <span className="text-footnote text-muted">{r.enabled ? "On" : "Paused"}</span>
                  }
                  onClick={() => void navigate({ to: KIKO_ROUTES.routine(r.id) as never })}
                />
              ))}
            </div>
          </section>
        )}
        <p className="mt-7 mb-0 text-footnote text-muted">
          Tell Yuki in a chat, like “every Friday at 5, recap what shipped”. It becomes a routine.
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
              <p className="mt-1 mb-0 text-body text-secondary">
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
                <MenuContent align="end" width="content" className="w-[300px]">
                  <MenuGroup>
                    <MenuGroupLabel>Add your own</MenuGroupLabel>
                    {managedHubs.length > 0 ? (
                      <MenuItem onClick={() => setConnectState({ open: true, mode: "hub" })}>
                        <AppIcon icon={LinkSquare02Icon} className="size-4 text-secondary" />
                        <span>Connect a hub</span>
                      </MenuItem>
                    ) : null}
                    <MenuItem onClick={() => setConnectState({ open: true, mode: "oauth" })}>
                      <AppIcon icon={Link01Icon} className="size-4 text-secondary" />
                      <span>Add a custom connector</span>
                    </MenuItem>
                    <MenuItem onClick={() => setAddMarketplaceOpen(true)}>
                      <AppIcon icon={FolderCodeIcon} className="size-4 text-secondary" />
                      <span>Add a plugin or marketplace</span>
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
                    <MenuItem onClick={() => void navigate({ to: KIKO_ROUTES.explorePlugins() as never })}>
                      <AppIcon icon={Layers01Icon} className="size-4 text-secondary" />
                      <span>Manage installed</span>
                    </MenuItem>
                    <MenuItem onClick={() => setSourcesOpen(true)}>
                      <AppIcon icon={Store01Icon} className="size-4 text-secondary" />
                      <span className="flex-1">Sources</span>
                      <span className="ml-4 text-footnote text-muted tabular-nums">
                        {sourceCount}
                      </span>
                    </MenuItem>
                    <MenuItem
                      disabled={refreshCatalog.isPending}
                      onClick={handleRefreshAll}
                    >
                      <AppIcon
                        icon={RefreshIcon}
                        className={cn(
                          "size-4 text-secondary",
                          refreshCatalog.isPending && "animate-spin",
                        )}
                      />
                      <span>
                        {refreshCatalog.isPending ? "Refreshing…" : "Refresh all catalogs"}
                      </span>
                    </MenuItem>
                  </MenuGroup>
                </MenuContent>
              </Menu>
            </div>
          </header>

          {/* Tabs + Filter */}
          <div className="mt-6 flex items-center justify-between gap-3">
            <div role="tablist" aria-label="Explore sections" className="inline-flex items-center gap-0.5">
              {TABS.map((t) => {
                const selected = tab === t.id
                return (
                  <button
                    key={t.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => handleTabChange(t.id)}
                    className={cn(
                      "inline-flex h-8 cursor-pointer items-center justify-center whitespace-nowrap rounded-[var(--yk-radius-card)] px-3 font-sans text-footnote font-medium transition-[background-color,color] duration-fast ease-out",
                      selected
                        ? "bg-selected text-primary [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover"
                        : "text-secondary hover:bg-hover hover:text-primary",
                    )}
                  >
                    {t.label}
                  </button>
                )
              })}
            </div>

            {showFilterButton ? (
              <FilterPopover
                open={filterOpen}
                onOpenChange={setFilterOpen}
                buttonLabel={filterButtonLabel}
                active={primaryFilter !== "any" || secondaryFilter !== "any"}
                leftTitle={filterConfig.leftTitle}
                leftOptions={filterConfig.leftOptions}
                leftValue={primaryFilter}
                onLeftChange={setPrimaryFilter}
                rightTitle={filterConfig.rightTitle}
                rightOptions={filterConfig.rightOptions}
                rightValue={secondaryFilter}
                onRightChange={setSecondaryFilter}
              />
            ) : null}
          </div>

          {activeUnconnectedHub ? (
            <p className="mt-4 mb-0 text-body text-secondary">
              {activeUnconnectedHub.name} brings its apps to Yuki with one sign-in.{" "}
              <button
                type="button"
                onClick={() =>
                  setConnectState({
                    open: true,
                    mode: "hub",
                    hubId: activeUnconnectedHub.id,
                  })
                }
                className="cursor-pointer border-0 bg-transparent p-0 text-body text-primary underline decoration-[var(--yk-n-8)] underline-offset-[3px] hover:decoration-current"
              >
                Connect {activeUnconnectedHub.name}
              </button>
            </p>
          ) : null}

          {tab === "apps"
            ? renderCatalogTab(
                allApps,
                "apps",
                "Nothing here yet. Add a catalog source or custom MCP connector from the menu above.",
              )
            : null}
          {tab === "skills"
            ? renderCatalogTab(
                allSkills,
                "skills",
                "Nothing here yet. Import a skill from a link or add a GitHub skills source.",
              )
            : null}
          {tab === "plugins"
            ? renderCatalogTab(
                allPlugins,
                "plugins",
                "Nothing here yet. Add a GitHub marketplace source or upload a plugin package.",
              )
            : null}
          {tab === "routines" ? renderRoutinesTab() : null}
        </div>
      </div>

      <CatalogSourcesModal
        open={sourcesOpen}
        onOpenChange={setSourcesOpen}
        onAddMarketplace={() => setAddMarketplaceOpen(true)}
      />

      <AddMarketplaceModal
        open={addMarketplaceOpen}
        onOpenChange={setAddMarketplaceOpen}
        onAdded={({ kind }) => {
          if (kind === "github-marketplace" || kind === "manifest-url") {
            handleTabChange("plugins")
          } else if (kind === "github-skills") {
            handleTabChange("skills")
          } else if (kind === "mcp-registry" || kind === "composio-toolkits") {
            handleTabChange("apps")
          }
        }}
      />

      <UploadPluginModal
        open={uploadOpen}
        onOpenChange={setUploadOpen}
      />

      <ConnectModal
        open={connectState.open}
        onOpenChange={(open) => setConnectState((prev) => ({ ...prev, open }))}
        managedHubs={managedHubs}
        initialMode={connectState.mode}
        initialHubId={connectState.hubId}
      />

      <Dialog open={importSkillOpen} onOpenChange={setImportSkillOpen}>
        <DialogPopup className="max-w-[460px]">
          <DialogHeader>
            <DialogTitle className="font-title text-title font-normal">
              Import a skill from a link
            </DialogTitle>
            <DialogDescription>
              Paste a GitHub repo, folder, or direct SKILL.md URL.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={(e) => void handleImportSkillSubmit(e)}>
            <DialogPanel className="space-y-2">
              <label className="block text-footnote text-secondary" htmlFor="explore-skill-url">
                Skill URL
              </label>
              <Input
                id="explore-skill-url"
                value={skillSourceUrl}
                onChange={(e) => setSkillSourceUrl(e.target.value)}
                placeholder="https://github.com/owner/repo/blob/main/skills/my-skill/SKILL.md"
                autoFocus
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
