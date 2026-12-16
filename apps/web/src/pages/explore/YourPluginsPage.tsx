import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Delete02Icon,
  FolderCodeIcon,
  Link01Icon,
  LinkSquare02Icon,
  Plug01Icon,
  RefreshIcon,
  Search01Icon,
  SparklesIcon,
  Store01Icon,
  Upload01Icon,
} from "@hugeicons/core-free-icons"
import { useNavigate } from "@tanstack/react-router"
import { KIKO_ROUTES, MAIN_THREAD_ID } from "@kiko/protocol"
import { type ReactElement, useMemo, useState } from "react"
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu"
import { Switch } from "~/components/ui/controls"
import { Skeleton } from "~/components/ui/skeleton"
import { toast } from "~/components/ui/toast"
import { AppIcon, MoreDotsIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"
import { sendMessage } from "~/state/app-store"
import {
  useCatalogExploreQuery,
  useComposioToolkitMutation,
  useMcpDeleteMutation,
  useMcpEnableMutation,
  useMcpReconnectMutation,
  useMcpServersQuery,
  usePluginRefreshMutation,
  usePluginToggleMutation,
  usePluginUninstallMutation,
  usePluginsQuery,
  useSkillDeleteMutation,
  useSkillsDetailQuery,
} from "~/state/queries"
import { AddMarketplaceModal } from "./AddMarketplaceModal"
import { CatalogSourcesModal } from "./CatalogSourcesModal"
import { ConnectModal, type ConnectModalMode, type ConnectorAuth, toConnectorAuth } from "./ConnectModal"
import { UploadPluginModal } from "./UploadPluginModal"
import {
  EXPLORE_PAGE_INNER_CLASS,
  EXPLORE_PAGE_SHELL_CLASS,
  EXPLORE_SCROLL_AREA_CLASS,
  ExploreBreadcrumb,
  ICON_BUTTON_CLASS,
  ItemIcon,
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
  isComposioEndpointUrl,
  isMcpServerConnected,
  isMcpServerNeedsAuth,
} from "./explore-shared"

type InstalledSegment = "all" | "plugin" | "connector" | "skill"

const MAX_INLINE_INCLUDED_SKILLS = 8

interface InstalledSkillRef {
  readonly name: string
  readonly path?: string
}

interface InstalledEntry {
  readonly id: string
  readonly kind: "plugin" | "connector" | "skill"
  readonly name: string
  readonly slug: string
  readonly logoUrl?: string
  readonly detailId?: string
  readonly subtitle: string
  readonly active: boolean
  readonly enabled?: boolean
  readonly includedSkills?: readonly InstalledSkillRef[]
  readonly url?: string
  readonly authMode?: "headers" | "oauth" | "sse"
}

/** What this list's skeleton is measured from: real rows, rendered unseen. */
const SAMPLE_ENTRIES: readonly InstalledEntry[] = [
  ["Google Workspace", "Connected"],
  ["Weekly review", "3 skills, v1.2.0"],
  ["GitHub", "Connected"],
  ["Inbox triage", "Sorts new mail"],
].map(([name, subtitle], index) => ({ id: `sample-${index}`, kind: "connector", name: name!, slug: `sample-${index}`, subtitle: subtitle!, active: true }))

function isComposioEntry(entry: InstalledEntry): boolean {
  return Boolean(entry.detailId?.startsWith("composio:"))
}

export function YourPluginsPage(): ReactElement {
  const navigate = useNavigate()
  const [query, setQuery] = useState("")
  const [segment, setSegment] = useState<InstalledSegment>("all")
  const [expandedPlugins, setExpandedPlugins] = useState<ReadonlySet<string>>(() => new Set())
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [addMarketplaceOpen, setAddMarketplaceOpen] = useState(false)
  const [connectState, setConnectState] = useState<{
    readonly open: boolean
    readonly mode: ConnectModalMode
    readonly name?: string
    readonly url?: string
    readonly auth?: ConnectorAuth
    readonly allowCustomHeaders?: boolean
  }>({ open: false, mode: "oauth" })

  const pluginsQuery = usePluginsQuery()
  const mcpQuery = useMcpServersQuery()
  const skillsQuery = useSkillsDetailQuery()
  const catalogQuery = useCatalogExploreQuery({ kind: "connector" })

  const togglePlugin = usePluginToggleMutation()
  const uninstallPlugin = usePluginUninstallMutation()
  const refreshPlugin = usePluginRefreshMutation()
  const enableMcp = useMcpEnableMutation()
  const deleteMcp = useMcpDeleteMutation()
  const reconnectMcp = useMcpReconnectMutation()
  const composioToolkit = useComposioToolkitMutation()
  const deleteSkill = useSkillDeleteMutation()

  const entries = useMemo<readonly InstalledEntry[]>(() => {
    const list: InstalledEntry[] = []

    const hubByEndpoint = new Map(
      (catalogQuery.data?.managedHubs ?? [])
        .map((h) => [(h.endpointUrl ?? h.urlPlaceholder).trim().replace(/\/+$/, "").toLowerCase(), h] as const)
        .filter(([k]) => Boolean(k)),
    )

    for (const plugin of pluginsQuery.data ?? []) {
      const parts: string[] = []
      const skillCount = plugin.skills.length
      const commandCount = plugin.commands?.length ?? 0
      const agentCount = plugin.agents?.length ?? 0
      const connectorCount = plugin.connectors?.length ?? 0
      if (skillCount > 0) {
        parts.push(`${skillCount} skill${skillCount === 1 ? "" : "s"}`)
      }
      if (commandCount > 0) {
        parts.push(`${commandCount} command${commandCount === 1 ? "" : "s"}`)
      }
      if (agentCount > 0) {
        parts.push(`${agentCount} agent${agentCount === 1 ? "" : "s"}`)
      }
      if (connectorCount > 0) {
        parts.push(`${connectorCount} app${connectorCount === 1 ? "" : "s"}`)
      }
      if (plugin.version) parts.push(`v${plugin.version}`)
      list.push({
        id: `plugin:${plugin.slug}`,
        kind: "plugin",
        name: plugin.name,
        slug: plugin.slug,
        ...(plugin.logoUrl ? { logoUrl: plugin.logoUrl } : {}),
        subtitle: parts.length > 0 ? `Plugin · ${parts.join(", ")}` : "Plugin",
        active: plugin.enabled,
        enabled: plugin.enabled,
        includedSkills: plugin.skills.map((s) => ({
          name: s.name,
          ...(s.path ? { path: s.path } : {}),
        })),
      })
    }

    const composioToolkits = (catalogQuery.data?.items ?? []).filter(
      (item) =>
        item.id.startsWith("composio:") &&
        item.id !== "composio:composio" &&
        Boolean(item.connected),
    )

    for (const server of mcpQuery.data ?? []) {
      const urlKey = server.url.trim().replace(/\/+$/, "").toLowerCase()
      const matchedHub =
        hubByEndpoint.get(urlKey) ??
        (isComposioEndpointUrl(server.url)
          ? (catalogQuery.data?.managedHubs ?? []).find((h) => h.id === "composio")
          : undefined)
      // Base the hub entry's status on the hub server's own connection/auth
      // state only (even for the Composio hub server). Toolkit catalog
      // entries are listed separately below, so OR-ing them in would mask a
      // hub auth failure as "Connected".
      const connected = isMcpServerConnected(server)
      const needsAuth = !connected && isMcpServerNeedsAuth(server)
      const statusLabel = !server.enabled
        ? "Disabled"
        : connected
          ? "Connected"
          : needsAuth
            ? "Needs sign-in"
            : "Disconnected"
      list.push({
        id: `connector:${server.name}`,
        kind: "connector",
        name: matchedHub?.name ?? server.name,
        slug: server.name,
        ...(matchedHub?.logoUrl ? { logoUrl: matchedHub.logoUrl } : {}),
        ...(matchedHub ? { detailId: `hub:${matchedHub.id}` } : {}),
        subtitle: statusLabel,
        active: connected,
        enabled: server.enabled,
        url: server.url,
        authMode: server.authMode,
      })
    }

    for (const item of composioToolkits) {
      list.push({
        id: item.id,
        kind: "connector",
        name: item.name,
        slug: item.slug,
        ...(item.logoUrl ? { logoUrl: item.logoUrl } : {}),
        detailId: item.id,
        subtitle: "Connected",
        active: true,
        url: item.connectorUrl,
      })
    }

    for (const skill of skillsQuery.data ?? []) {
      if (skill.source?.startsWith("plugin:")) continue
      list.push({
        id: `skill:${skill.name}`,
        kind: "skill",
        name: skill.name,
        slug: skill.name,
        subtitle: skill.description || "Installed skill",
        active: skill.enabled,
        enabled: skill.enabled,
      })
    }

    const needle = query.trim().toLowerCase()
    return list.filter((entry) => {
      if (segment === "plugin" && entry.kind !== "plugin") return false
      if (segment === "connector" && entry.kind !== "connector") return false
      if (segment === "skill" && entry.kind !== "skill") return false
      if (!needle) return true
      return (
        entry.name.toLowerCase().includes(needle) ||
        entry.subtitle.toLowerCase().includes(needle)
      )
    })
  }, [pluginsQuery.data, mcpQuery.data, catalogQuery.data?.items, catalogQuery.data?.managedHubs, skillsQuery.data, query, segment])

  const activeEntries = useMemo(() => entries.filter((e) => e.active), [entries])
  const inactiveEntries = useMemo(() => entries.filter((e) => !e.active), [entries])

  const isLoading = pluginsQuery.isLoading || mcpQuery.isLoading || skillsQuery.isLoading
  const hasPrimaryError = pluginsQuery.isError || mcpQuery.isError || skillsQuery.isError
  const hasAnyError = hasPrimaryError || catalogQuery.isError

  const handleRetryFailed = () => {
    if (pluginsQuery.isError) void pluginsQuery.refetch()
    if (mcpQuery.isError) void mcpQuery.refetch()
    if (skillsQuery.isError) void skillsQuery.refetch()
    if (catalogQuery.isError) void catalogQuery.refetch()
  }

  const handleReconnectComposio = async (entry: InstalledEntry) => {
    try {
      const res = await composioToolkit.mutateAsync({
        slug: entry.slug,
        action: "reconnect",
      })
      if (res.redirectUrl) {
        window.open(res.redirectUrl, "_blank", "noopener,noreferrer")
        toast.info(`Finish authorizing ${entry.name} in the opened Composio tab.`)
      } else if (res.connected) {
        toast.success(`${entry.name} is connected via Composio`)
      } else {
        toast.info(res.message ?? `${entry.name} is not connected yet in Composio.`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to reconnect ${entry.name}`)
    }
  }

  const handleDisconnectComposio = async (entry: InstalledEntry) => {
    try {
      await composioToolkit.mutateAsync({
        slug: entry.slug,
        action: "disconnect",
      })
      toast.success(
        `Disconnected ${entry.name} in Kiko. You can also revoke upstream access in Composio Connect.`,
      )
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to disconnect ${entry.name}`)
    }
  }

  const handleReconnectDirectMcp = async (entry: InstalledEntry, fallbackToModal: boolean) => {
    try {
      if (entry.enabled === false) {
        await enableMcp.mutateAsync({ idOrName: entry.slug, enabled: true })
      }
      const res = await reconnectMcp.mutateAsync({
        idOrName: entry.slug,
        callbackHost: window.location.origin,
      })
      if (res?.authUrl) {
        window.open(res.authUrl, "_blank", "noopener,noreferrer")
        toast.info(`Continue OAuth sign-in for ${entry.name} in the opened tab.`)
      } else if (res?.lastError || res?.connectionState === "failed" || !isMcpServerConnected(res)) {
        throw new Error(res?.lastError || `Failed to reconnect ${entry.name}`)
      } else {
        toast.success(`Reconnected ${entry.name}`)
      }
    } catch (err) {
      if (fallbackToModal) {
        setConnectState({
          open: true,
          // Preserve the server's own auth mode: API-key (headers) servers
          // must reconnect in headers mode, not be forced through OAuth.
          mode: entry.authMode === "headers" ? "headers" : "oauth",
          name: entry.name,
          url: entry.url ?? "",
          auth: toConnectorAuth(entry.authMode),
          allowCustomHeaders: entry.authMode === "headers",
        })
      } else {
        toast.error(err instanceof Error ? err.message : `Failed to reconnect ${entry.name}`)
      }
    }
  }

  const handleInspect = (entry: InstalledEntry) => {
    if (entry.kind === "plugin") {
      void navigate({ to: KIKO_ROUTES.explorePlugin(entry.slug) as never })
    } else if (entry.kind === "connector") {
      void navigate({
        to: KIKO_ROUTES.exploreConnector(entry.detailId ?? entry.slug) as never,
      })
    } else {
      void navigate({ to: KIKO_ROUTES.exploreSkill(entry.slug) as never })
    }
  }

  const handleTry = (entry: InstalledEntry) => {
    const prompt =
      entry.kind === "connector"
        ? `Show me what you can do with the ${entry.name} connector.`
        : `Use the ${entry.name} ${entry.kind} to help me get started.`
    void navigate({ to: "/" })
    void sendMessage(MAIN_THREAD_ID, prompt)
  }

  const togglePluginIncluded = (slug: string) => {
    setExpandedPlugins((prev) => {
      const next = new Set(prev)
      if (next.has(slug)) next.delete(slug)
      else next.add(slug)
      return next
    })
  }

  const renderEntryRow = (entry: InstalledEntry) => {
    const isExpanded = expandedPlugins.has(entry.slug)
    const skills = entry.includedSkills ?? []

    return (
      <div key={entry.id} className="py-2.5">
        <div className="flex items-center gap-[15px]">
          <button
            type="button"
            onClick={() => handleInspect(entry)}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-[15px] text-left"
          >
            <ItemIcon
              name={entry.name}
              slug={entry.slug}
              logoUrl={entry.logoUrl}
              websiteUrl={entry.url}
              kind={entry.kind}
              size="md"
            />
            <div className="min-w-0 flex-1">
              <div className="truncate text-body text-primary">{entry.name}</div>
              <div className="mt-px truncate text-footnote text-secondary">{entry.subtitle}</div>
            </div>
          </button>

          <div className="flex shrink-0 items-center gap-1.5">
            {entry.active ? (
              <button
                type="button"
                onClick={() => handleTry(entry)}
                className={SECONDARY_PILL_BUTTON_CLASS}
              >
                <AppIcon icon={SparklesIcon} className="size-3.5" />
                <span>Try</span>
              </button>
            ) : entry.kind === "connector" ? (
              <button
                type="button"
                onClick={() =>
                  void (isComposioEntry(entry)
                    ? handleReconnectComposio(entry)
                    : handleReconnectDirectMcp(entry, true))
                }
                className={SECONDARY_PILL_BUTTON_CLASS}
              >
                <AppIcon icon={Plug01Icon} className="size-3.5" />
                <span>Connect</span>
              </button>
            ) : entry.kind === "plugin" ? (
              <button
                type="button"
                onClick={() =>
                  void togglePlugin
                    .mutateAsync({ slug: entry.slug, enabled: true })
                    .then(() => toast.success(`Enabled ${entry.name}`))
                    .catch((err) =>
                      toast.error(
                        err instanceof Error ? err.message : `Failed to enable ${entry.name}`,
                      ),
                    )
                }
                className={SECONDARY_PILL_BUTTON_CLASS}
              >
                Enable
              </button>
            ) : null}

            {entry.kind === "plugin" ? (
              <Switch
                checked={entry.active}
                label={`Toggle ${entry.name}`}
                onCheckedChange={(checked) =>
                  void togglePlugin
                    .mutateAsync({ slug: entry.slug, enabled: checked })
                    .catch((err) =>
                      toast.error(
                        err instanceof Error ? err.message : `Failed to update ${entry.name}`,
                      ),
                    )
                }
              />
            ) : entry.kind === "connector" && !isComposioEntry(entry) && entry.active ? (
              <Switch
                checked={Boolean(entry.enabled)}
                label={`Toggle ${entry.name}`}
                onCheckedChange={(checked) =>
                  void enableMcp
                    .mutateAsync({ idOrName: entry.slug, enabled: checked })
                    .catch((err) =>
                      toast.error(
                        err instanceof Error ? err.message : `Failed to update ${entry.name}`,
                      ),
                    )
                }
              />
            ) : null}

            <Menu>
              <MenuTrigger className={ICON_BUTTON_CLASS} aria-label={`Actions for ${entry.name}`}>
                <MoreDotsIcon size={17} />
              </MenuTrigger>
              <MenuContent align="end" width="content">
                <MenuItem onClick={() => handleInspect(entry)}>
                  <AppIcon icon={LinkSquare02Icon} className="size-4" />
                  <span>Inspect details</span>
                </MenuItem>
                {entry.kind === "plugin" ? (
                  <MenuItem
                    onClick={() =>
                      void refreshPlugin
                        .mutateAsync({ slug: entry.slug })
                        .then(() => toast.success(`Refreshed ${entry.name}`))
                        .catch((err) =>
                          toast.error(
                            err instanceof Error
                              ? err.message
                              : `Failed to refresh ${entry.name}`,
                          ),
                        )
                    }
                  >
                    <AppIcon icon={RefreshIcon} className="size-4" />
                    <span>Refresh from repo</span>
                  </MenuItem>
                ) : null}
                {entry.kind === "connector" ? (
                  <MenuItem
                    onClick={() =>
                      void (isComposioEntry(entry)
                        ? handleReconnectComposio(entry)
                        : handleReconnectDirectMcp(entry, false))
                    }
                  >
                    <AppIcon icon={RefreshIcon} className="size-4" />
                    <span>Reconnect</span>
                  </MenuItem>
                ) : null}
                <MenuSeparator />
                <MenuItem
                  variant="danger"
                  onClick={() => {
                    if (entry.kind === "plugin") {
                      void uninstallPlugin
                        .mutateAsync({ slug: entry.slug })
                        .then(() => toast.success(`Uninstalled ${entry.name}`))
                        .catch((err) =>
                          toast.error(
                            err instanceof Error
                              ? err.message
                              : `Failed to uninstall ${entry.name}`,
                          ),
                        )
                    } else if (entry.kind === "connector") {
                      if (isComposioEntry(entry)) {
                        void handleDisconnectComposio(entry)
                      } else {
                        void deleteMcp
                          .mutateAsync({ idOrName: entry.slug })
                          .then(() => toast.success(`Disconnected ${entry.name}`))
                          .catch((err) =>
                            toast.error(
                              err instanceof Error
                                ? err.message
                                : `Failed to disconnect ${entry.name}`,
                            ),
                          )
                      }
                    } else {
                      void deleteSkill
                        .mutateAsync({ name: entry.slug })
                        .then(() => toast.success(`Deleted ${entry.name}`))
                        .catch((err) =>
                          toast.error(
                            err instanceof Error ? err.message : `Failed to delete ${entry.name}`,
                          ),
                        )
                    }
                  }}
                >
                  <AppIcon icon={Delete02Icon} className="size-4" />
                  <span>
                    {entry.kind === "connector"
                      ? "Disconnect"
                      : entry.kind === "plugin"
                        ? "Uninstall"
                        : "Delete"}
                  </span>
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        </div>

        {entry.kind === "plugin" && skills.length > 0 ? (
          <div className="mt-2.5 pl-[59px]">
            <button
              type="button"
              onClick={() => togglePluginIncluded(entry.slug)}
              className="flex cursor-pointer items-center gap-1.5 text-footnote text-secondary transition-colors duration-fast ease-out hover:text-primary"
            >
              {isExpanded ? (
                <AppIcon icon={ArrowDown01Icon} className="size-3.5" />
              ) : (
                <AppIcon icon={ArrowRight01Icon} className="size-3.5" />
              )}
              <span>
                Included:{" "}
                {skills.slice(0, 2).map((s) => s.name).join(", ")}
                {skills.length > 2 ? ` and ${skills.length - 2} more` : ""}
              </span>
            </button>
            {isExpanded ? (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-5">
                {skills.slice(0, MAX_INLINE_INCLUDED_SKILLS).map((sk) => (
                  <button
                    key={sk.path ?? sk.name}
                    type="button"
                    onClick={() =>
                      void navigate({
                        to: KIKO_ROUTES.explorePlugin(entry.slug) as never,
                        search: (sk.path
                          ? { tab: "files", file: sk.path }
                          : { tab: "skills" }) as never,
                      })
                    }
                    className="cursor-pointer rounded-card bg-control px-2.5 py-1 text-footnote text-primary transition-colors duration-fast ease-out hover:bg-control-hover"
                  >
                    {sk.name}
                  </button>
                ))}
                {skills.length > MAX_INLINE_INCLUDED_SKILLS ? (
                  <button
                    type="button"
                    onClick={() =>
                      void navigate({
                        to: KIKO_ROUTES.explorePlugin(entry.slug) as never,
                        search: { tab: "skills" } as never,
                      })
                    }
                    className="inline-flex cursor-pointer items-center gap-1 rounded-card px-2 py-1 text-footnote text-secondary transition-colors duration-fast ease-out hover:bg-hover hover:text-primary"
                  >
                    <span>View all {skills.length} skills</span>
                    <AppIcon icon={ArrowRight01Icon} className="size-3" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className={EXPLORE_PAGE_SHELL_CLASS}>
      <ExploreBreadcrumb
        segments={[
          { label: "Explore", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: "Your plugins" },
        ]}
      />
      <div className={EXPLORE_SCROLL_AREA_CLASS}>
      <div className={EXPLORE_PAGE_INNER_CLASS}>
        <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <h1 className="m-0 font-title text-display font-normal text-primary">
            Your plugins
          </h1>
          <div className="flex items-center gap-2">
            <label className="flex h-9 w-[240px] items-center gap-2 rounded-pill bg-field px-3 text-muted focus-within:shadow-[0_0_0_1px_var(--yk-n-8)]">
              <AppIcon icon={Search01Icon} className="size-[15px] shrink-0 text-muted" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search installed"
                aria-label="Search installed"
                className="w-full min-w-0 bg-transparent text-base pointer-fine:text-body text-primary outline-none placeholder:text-muted"
              />
            </label>
            <div className="inline-flex h-8 items-center gap-0.5 rounded-[var(--yk-radius-card)] bg-control p-0.5">
              {(
                [
                  { id: "all", label: "All" },
                  { id: "plugin", label: "Plugins" },
                  { id: "connector", label: "Apps" },
                  { id: "skill", label: "Skills" },
                ] as const
              ).map((seg) => (
                <button
                  key={seg.id}
                  type="button"
                  onClick={() => setSegment(seg.id)}
                  className={cn(
                    "inline-flex h-7 cursor-pointer items-center justify-center rounded-[var(--yk-radius-card)] px-2.5 font-sans text-footnote font-medium transition-[background-color,color] duration-fast ease-out",
                    segment === seg.id
                      ? "bg-selected text-primary [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover"
                      : "text-secondary hover:bg-hover hover:text-primary",
                  )}
                >
                  {seg.label}
                </button>
              ))}
            </div>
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
                  <MenuItem onClick={() => setAddMarketplaceOpen(true)}>
                    <AppIcon icon={FolderCodeIcon} className="size-4 text-secondary" />
                    <span>Add a plugin or marketplace</span>
                  </MenuItem>
                  <MenuItem onClick={() => setUploadOpen(true)}>
                    <AppIcon icon={Upload01Icon} className="size-4 text-secondary" />
                    <span className="flex-1">Upload a plugin</span>
                    <span className="ml-4 text-footnote text-muted">.zip .skill .md</span>
                  </MenuItem>
                </MenuGroup>
                <MenuSeparator />
                <MenuItem onClick={() => setSourcesOpen(true)}>
                  <AppIcon icon={Store01Icon} className="size-4 text-secondary" />
                  <span>Catalog sources</span>
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        </header>

        {isLoading ? (
          <Skeleton data={null} sample={SAMPLE_ENTRIES} label="Loading your plugins">
            {(sample) => (
              <>
                <h2 className="mt-9 mb-[18px] text-heading font-medium text-primary">Active ({sample.length})</h2>
                <div className="divide-y divide-hairline">{sample.map(renderEntryRow)}</div>
              </>
            )}
          </Skeleton>
        ) : hasPrimaryError && entries.length === 0 ? (
          <div className="mt-9 rounded-[12px] bg-fill-ghost-hover px-5 py-8 text-center">
            <div className="text-body text-primary">Failed to load your plugins</div>
            <div className="mt-1 text-footnote text-secondary">
              Could not fetch installed plugins, connectors, or skills right now.
            </div>
            <div className="mt-4 flex justify-center gap-2">
              <button
                type="button"
                onClick={handleRetryFailed}
                className={PRIMARY_PILL_BUTTON_CLASS}
              >
                Retry
              </button>
            </div>
          </div>
        ) : entries.length === 0 ? (
          <div className="mt-9 rounded-[12px] bg-fill-ghost-hover px-5 py-8 text-center">
            <div className="text-body text-primary">No installed plugins or connectors yet</div>
            <div className="mt-1 text-footnote text-secondary">
              Browse Explore to install plugins or connect a remote MCP server.
            </div>
            <div className="mt-4 flex justify-center gap-2">
              <button
                type="button"
                onClick={() => void navigate({ to: KIKO_ROUTES.explore() as never })}
                className={SECONDARY_PILL_BUTTON_CLASS}
              >
                Browse Explore
              </button>
            </div>
          </div>
        ) : (
          <>
            {hasAnyError ? (
              <div className="mt-6 flex items-center justify-between gap-3 rounded-[10px] bg-fill-ghost-hover px-3.5 py-2.5 text-footnote text-secondary">
                <span>Some installed items failed to load.</span>
                <button
                  type="button"
                  onClick={handleRetryFailed}
                  className={SECONDARY_PILL_BUTTON_CLASS}
                >
                  Retry
                </button>
              </div>
            ) : null}

            <h2 className="mt-9 mb-[18px] text-heading font-medium text-primary">
              Active ({activeEntries.length})
            </h2>
            {activeEntries.length > 0 ? (
              <div className="divide-y divide-hairline">{activeEntries.map(renderEntryRow)}</div>
            ) : (
              <div className="text-footnote text-secondary">No active items right now.</div>
            )}

            {inactiveEntries.length > 0 ? (
              <>
                <h2 className="mt-9 mb-[18px] text-heading font-medium text-primary">
                  Not active ({inactiveEntries.length})
                </h2>
                <div className="divide-y divide-hairline">
                  {inactiveEntries.map(renderEntryRow)}
                </div>
              </>
            ) : null}
          </>
        )}
      </div>
      </div>

      <ConnectModal
        open={connectState.open}
        onOpenChange={(open) => setConnectState((prev) => ({ ...prev, open }))}
        managedHubs={catalogQuery.data?.managedHubs}
        initialMode={connectState.mode}
        initialName={connectState.name}
        initialUrl={connectState.url}
        initialAuth={connectState.auth}
        allowCustomHeaders={connectState.allowCustomHeaders}
      />
      <CatalogSourcesModal
        open={sourcesOpen}
        onOpenChange={setSourcesOpen}
        onAddMarketplace={() => setAddMarketplaceOpen(true)}
      />
      <UploadPluginModal open={uploadOpen} onOpenChange={setUploadOpen} />
      <AddMarketplaceModal open={addMarketplaceOpen} onOpenChange={setAddMarketplaceOpen} />
    </div>
  )
}
