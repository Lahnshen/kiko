import {
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  Delete02Icon,
  File02Icon,
  PowerServiceIcon,
  RefreshIcon,
  Search01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons"
import { useNavigate, useParams, useSearch } from "@tanstack/react-router"
import { KIKO_ROUTES, MAIN_THREAD_ID } from "@kiko/protocol"
import { type ReactElement, useCallback, useMemo, useState } from "react"
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog"
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "~/components/ui/menu"
import { toast } from "~/components/ui/toast"
import { AppIcon, MoreDotsIcon } from "~/components/ui/huge-icon"
import { callBackend } from "~/backend/calls"
import { cn } from "~/lib/utils"
import { sendMessage } from "~/state/app-store"
import {
  type CatalogConnectorSpec,
  type CatalogSkillSpec,
  type PluginAgentSpec,
  type PluginCommandSpec,
  type PluginHookSpec,
  readCatalogRepoFile,
  useCatalogExploreQuery,
  useCatalogInspectPluginQuery,
  useMcpServersQuery,
  usePluginInstallMutation,
  usePluginRefreshMutation,
  usePluginToggleMutation,
  usePluginUninstallMutation,
  usePluginsQuery,
} from "~/state/queries"
import { ConnectModal, type ConnectModalMode, type ConnectorAuth, toConnectorAuth } from "./ConnectModal"
import { SkillMarkdownViewer, type SkillViewMode } from "./SkillMarkdownViewer"
import {
  EXPLORE_DETAIL_INNER_CLASS,
  EXPLORE_PAGE_SHELL_CLASS,
  EXPLORE_SCROLL_AREA_CLASS,
  ExploreBreadcrumb,
  ExploreDetailSkeleton,
  ExploreRow,
  ICON_BUTTON_CLASS,
  ItemIcon,
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
  ShimmerStatus,
  formatCategoryTitle,
  formatRelativeTime,
  isMcpServerConnected,
  resolveItemBadge,
} from "./explore-shared"
import { NO_ITEMS } from "~/lib/no-items"

type PluginTabId = "overview" | "skills" | "commands" | "agents" | "hooks" | "apps" | "files"

const VALID_PLUGIN_TABS: ReadonlySet<string> = new Set([
  "overview",
  "skills",
  "commands",
  "agents",
  "hooks",
  "apps",
  "files",
])
const MAX_OVERVIEW_SKILLS = 6

const BINARY_FILE_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|pdf|wasm|zip|tar|gz|tgz|7z|woff2?|ttf|otf|eot|mp3|wav|ogg|mp4|mov|webm|exe|dll|so|dylib|bin)$/i

function isReadablePluginFile(path: string): boolean {
  return Boolean(path) && !BINARY_FILE_EXT_RE.test(path)
}

function hookKindLabel(kind: PluginHookSpec["kind"]): string {
  if (kind === "prompt") return "Prompt hook"
  if (kind === "command") return "Command hook"
  return "Lifecycle hook"
}

function joinWithAnd(parts: readonly string[]): string {
  if (parts.length === 0) return ""
  if (parts.length === 1) return parts[0]!
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`
}

export function PluginDetailPage(): ReactElement {
  const navigate = useNavigate()
  const params = useParams({ strict: false }) as {
    readonly id?: string
    readonly slug?: string
  }
  const search = useSearch({ strict: false }) as {
    readonly tab?: string
    readonly file?: string
  }
  const slug = params.id ?? params.slug ?? ""
  const initialTab: PluginTabId = search.file
    ? "files"
    : search.tab && VALID_PLUGIN_TABS.has(search.tab)
      ? (search.tab as PluginTabId)
      : "overview"
  const [activeTab, setActiveTab] = useState<PluginTabId>(initialTab)
  const [skillSearch, setSkillSearch] = useState("")
  const [selectedFile, setSelectedFile] = useState<string | undefined>(search.file)
  const [viewMode, setViewMode] = useState<SkillViewMode>("md")
  const [disableConfirmOpen, setDisableConfirmOpen] = useState(false)
  const [connectModal, setConnectModal] = useState<{
    readonly open: boolean
    readonly mode: ConnectModalMode
    readonly name?: string
    readonly url?: string
    readonly auth?: ConnectorAuth
  }>({ open: false, mode: "oauth" })

  const pluginsQuery = usePluginsQuery()
  const exploreQuery = useCatalogExploreQuery({})
  const mcpQuery = useMcpServersQuery()

  const installPlugin = usePluginInstallMutation()
  const uninstallPlugin = usePluginUninstallMutation()
  const togglePlugin = usePluginToggleMutation()
  const refreshPlugin = usePluginRefreshMutation()

  const managedHubs = exploreQuery.data?.managedHubs ?? NO_ITEMS
  const installedPlugin = useMemo(
    () => (pluginsQuery.data ?? []).find((p) => p.slug === slug),
    [pluginsQuery.data, slug],
  )
  const catalogItem = useMemo(
    () =>
      (exploreQuery.data?.items ?? []).find(
        (i) => i.kind === "plugin" && (i.slug === slug || i.id === slug),
      ),
    [exploreQuery.data?.items, slug],
  )
  const inspectQuery = useCatalogInspectPluginQuery(
    slug,
    catalogItem?.repoUrl,
    !installedPlugin && Boolean(catalogItem?.repoUrl),
  )

  const sourcePlugin = installedPlugin ?? inspectQuery.data ?? undefined
  const name = sourcePlugin?.name ?? catalogItem?.name ?? slug
  const description =
    sourcePlugin?.description ||
    catalogItem?.longDescription ||
    catalogItem?.description ||
    ""
  const repoUrl = installedPlugin?.repoUrl ?? catalogItem?.repoUrl ?? ""
  const version = sourcePlugin?.version ?? catalogItem?.version ?? null
  const author = sourcePlugin?.author ?? catalogItem?.publisher ?? "Community"
  const rawCategory = sourcePlugin?.categories?.[0] ?? catalogItem?.categories?.[0] ?? null
  const category = rawCategory ? formatCategoryTitle(rawCategory) : null

  const connectors: readonly CatalogConnectorSpec[] =
    sourcePlugin?.connectors && sourcePlugin.connectors.length > 0
      ? sourcePlugin.connectors
      : (catalogItem?.connectors ?? NO_ITEMS)
  const skills: readonly CatalogSkillSpec[] =
    sourcePlugin?.skills && sourcePlugin.skills.length > 0
      ? sourcePlugin.skills
      : (catalogItem?.skills ?? NO_ITEMS)
  const commands: readonly PluginCommandSpec[] = sourcePlugin?.commands ?? NO_ITEMS
  const agents: readonly PluginAgentSpec[] = sourcePlugin?.agents ?? NO_ITEMS
  const hooks: readonly PluginHookSpec[] = sourcePlugin?.hooks ?? NO_ITEMS

  const inlineFiles = useMemo<Readonly<Record<string, string>>>(() => {
    const out: Record<string, string> = {}
    if (catalogItem?.files) {
      for (const [k, v] of Object.entries(catalogItem.files)) out[k] = v
    }
    if (sourcePlugin?.files) {
      for (const [k, v] of Object.entries(sourcePlugin.files)) {
        if (typeof v === "string" && v.length > 0) out[k] = v
      }
    }
    for (const sk of skills) {
      if (sk.path && sk.bodyMd && out[sk.path] === undefined) {
        out[sk.path] = sk.bodyMd
      }
    }
    return out
  }, [catalogItem?.files, sourcePlugin?.files, skills])

  const allFilePaths = useMemo<readonly string[]>(() => {
    const merged = new Set<string>(Object.keys(inlineFiles).filter(isReadablePluginFile))
    if (sourcePlugin?.filePaths) {
      for (const p of sourcePlugin.filePaths) {
        if (isReadablePluginFile(p)) merged.add(p)
      }
    }
    if (sourcePlugin?.files) {
      for (const p of Object.keys(sourcePlugin.files)) {
        if (isReadablePluginFile(p)) merged.add(p)
      }
    }
    for (const cmd of commands) {
      if (cmd.path && isReadablePluginFile(cmd.path)) merged.add(cmd.path)
    }
    for (const ag of agents) {
      if (ag.path && isReadablePluginFile(ag.path)) merged.add(ag.path)
    }
    for (const sk of skills) {
      if (sk.path && isReadablePluginFile(sk.path)) merged.add(sk.path)
    }
    return [...merged].sort((a, b) => a.localeCompare(b))
  }, [inlineFiles, sourcePlugin?.filePaths, sourcePlugin?.files, commands, agents, skills])

  const installedSlug = installedPlugin?.slug
  const catalogRepoUrl = catalogItem?.repoUrl
  const canReadFile = Boolean(installedSlug || catalogRepoUrl)
  const handleReadFile = useCallback(
    async (path: string): Promise<string> => {
      if (installedSlug) {
        const res = (await callBackend("plugin.readFile", {
          slug: installedSlug,
          path,
        })) as { readonly content: string }
        return res.content
      }
      if (catalogRepoUrl) {
        const res = await readCatalogRepoFile(catalogRepoUrl, path)
        return res.content
      }
      return ""
    },
    [installedSlug, catalogRepoUrl],
  )

  const openPathInFilesTab = (rawPath: string) => {
    const clean = rawPath.replace(/^\/+/, "")
    const exact = allFilePaths.find((p) => p === rawPath || p.replace(/^\/+/, "") === clean)
    const matched =
      exact ?? allFilePaths.find((p) => p.replace(/^\/+/, "").endsWith(`/${clean}`))
    setSelectedFile(matched ?? rawPath)
    setActiveTab("files")
  }

  const isConnectorConnected = (connector: CatalogConnectorSpec): boolean => {
    const targetUrl = connector.url.trim().replace(/\/+$/, "").toLowerCase()
    return (mcpQuery.data ?? []).some(
      (srv) =>
        isMcpServerConnected(srv) &&
        (srv.url.trim().replace(/\/+$/, "").toLowerCase() === targetUrl ||
          srv.name.toLowerCase() === connector.name.toLowerCase()),
    )
  }

  const unconnectedAppNames = useMemo(
    () => connectors.filter((c) => !isConnectorConnected(c)).map((c) => c.name),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [connectors, mcpQuery.data],
  )

  const hasFiles = allFilePaths.length > 0 || inspectQuery.isLoading
  const tabs = useMemo(() => {
    const out: { readonly id: PluginTabId; readonly label: string; readonly count?: number }[] = [
      { id: "overview", label: "Overview" },
    ]
    if (skills.length > 0) out.push({ id: "skills", label: "Skills", count: skills.length })
    if (commands.length > 0) out.push({ id: "commands", label: "Commands", count: commands.length })
    if (agents.length > 0) out.push({ id: "agents", label: "Agents", count: agents.length })
    if (hooks.length > 0) out.push({ id: "hooks", label: "Hooks", count: hooks.length })
    if (connectors.length > 0) out.push({ id: "apps", label: "Apps", count: connectors.length })
    if (hasFiles) {
      out.push({
        id: "files",
        label: "Files",
        ...(allFilePaths.length > 0 ? { count: allFilePaths.length } : {}),
      })
    }
    return out
  }, [skills.length, commands.length, agents.length, hooks.length, connectors.length, hasFiles, allFilePaths.length])

  const effectiveTab: PluginTabId = tabs.some((t) => t.id === activeTab) ? activeTab : "overview"

  const summarySentence = useMemo(() => {
    const parts: string[] = []
    if (skills.length > 0) parts.push(`${skills.length} ${skills.length === 1 ? "skill" : "skills"}`)
    if (commands.length > 0)
      parts.push(`${commands.length} ${commands.length === 1 ? "command" : "commands"}`)
    if (agents.length > 0) parts.push(`${agents.length} ${agents.length === 1 ? "agent" : "agents"}`)
    if (hooks.length > 0) parts.push(`${hooks.length} ${hooks.length === 1 ? "hook" : "hooks"}`)
    const countsText = joinWithAnd(parts)
    const appsTail =
      connectors.length > 0
        ? `, with ${connectors.length} ${connectors.length === 1 ? "app" : "apps"}`
        : ""
    if (!countsText && !appsTail) return description
    const trimmedDesc = description.replace(/\.$/, "")
    return trimmedDesc
      ? `${trimmedDesc}. Includes ${countsText}${appsTail}.`
      : `Includes ${countsText}${appsTail}.`
  }, [description, skills.length, commands.length, agents.length, hooks.length, connectors.length])

  const tryPrompts = useMemo<readonly string[]>(() => {
    if (catalogItem?.tryPrompts && catalogItem.tryPrompts.length > 0) {
      return catalogItem.tryPrompts
    }
    if (commands.length > 0) {
      return commands.slice(0, 3).map((cmd) => `/${cmd.name.replace(/^\//, "")}`)
    }
    return NO_ITEMS
  }, [catalogItem?.tryPrompts, commands])

  const badge = resolveItemBadge(
    {
      kind: "plugin",
      name,
      publisher: author,
      sourceId: installedPlugin?.sourceId ?? catalogItem?.sourceId ?? undefined,
      repoUrl,
    },
    managedHubs,
  )

  const handleInstall = async () => {
    if (!repoUrl) {
      toast.error("This plugin has no repository URL to install from.")
      return
    }
    try {
      await installPlugin.mutateAsync({
        slug,
        repoUrl,
        sourceId: catalogItem?.sourceId,
      })
      toast.success(`Installed ${name}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to install ${name}`)
    }
  }

  const handleRemove = async () => {
    try {
      await uninstallPlugin.mutateAsync({ slug })
      toast.success(`Removed ${name}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to remove ${name}`)
    }
  }

  const handleRefresh = async () => {
    if (!installedPlugin) return
    try {
      await refreshPlugin.mutateAsync({ slug })
      toast.success(`Updated ${name}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to refresh ${name}`)
    }
  }

  const handleSetEnabled = async (enabled: boolean) => {
    if (!installedPlugin) return
    try {
      await togglePlugin.mutateAsync({ slug, enabled })
      toast.success(enabled ? `Enabled ${name}` : `Disabled ${name}`)
      setDisableConfirmOpen(false)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to update ${name}`)
    }
  }

  if (pluginsQuery.isLoading && exploreQuery.isLoading && !installedPlugin && !catalogItem) {
    return <ExploreDetailSkeleton kind="plugin" sectionLabel="Plugins" />
  }

  const isInstalled = Boolean(installedPlugin)
  const isEnabled = Boolean(installedPlugin?.enabled)
  const updatedLabel = version
    ? installedPlugin?.updatedAt
      ? `${version}, updated ${formatRelativeTime(installedPlugin.updatedAt)}`
      : version
    : installedPlugin?.updatedAt
      ? `Updated ${formatRelativeTime(installedPlugin.updatedAt)}`
      : null

  return (
    <div className={EXPLORE_PAGE_SHELL_CLASS}>
      <ExploreBreadcrumb
        segments={[
          { label: "Explore", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: "Plugins", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: name },
        ]}
      />

      <div className={EXPLORE_SCROLL_AREA_CLASS}>
        <div className={EXPLORE_DETAIL_INNER_CLASS}>
          {/* Header */}
          <header className="flex flex-wrap items-center gap-5">
            <ItemIcon
              name={name}
              slug={slug}
              kind="plugin"
              logoUrl={installedPlugin?.logoUrl ?? catalogItem?.logoUrl}
              size="lg"
              badge={badge}
            />
            <div className="min-w-0 flex-1">
              <h1 className="m-0 font-title text-display font-normal text-primary">{name}</h1>
              {description ? (
                <p className="mt-1 mb-0 truncate text-base text-secondary">{description}</p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2.5">
              {installPlugin.isPending ? (
                <ShimmerStatus label="Installing" />
              ) : isInstalled ? (
                <>
                  <span className="text-footnote text-muted">
                    {isEnabled ? "Installed" : "Disabled"}
                  </span>
                  {!isEnabled ? (
                    <button
                      type="button"
                      disabled={togglePlugin.isPending}
                      onClick={() => void handleSetEnabled(true)}
                      className={PRIMARY_PILL_BUTTON_CLASS}
                    >
                      Enable
                    </button>
                  ) : null}
                  <Menu>
                    <MenuTrigger className={ICON_BUTTON_CLASS} aria-label="Plugin options">
                      <MoreDotsIcon size={17} />
                    </MenuTrigger>
                    <MenuContent align="end" width="content">
                      {repoUrl && !repoUrl.startsWith("upload://") ? (
                        <MenuItem
                          disabled={refreshPlugin.isPending}
                          onClick={() => void handleRefresh()}
                        >
                          <AppIcon
                            icon={RefreshIcon}
                            className={cn("size-4 text-secondary", refreshPlugin.isPending && "animate-spin")}
                          />
                          <span>{refreshPlugin.isPending ? "Checking for updates…" : "Check for updates"}</span>
                        </MenuItem>
                      ) : null}
                      <MenuItem
                        disabled={togglePlugin.isPending}
                        onClick={() => {
                          if (isEnabled) {
                            setDisableConfirmOpen(true)
                          } else {
                            void handleSetEnabled(true)
                          }
                        }}
                      >
                        <AppIcon icon={PowerServiceIcon} className="size-4 text-secondary" />
                        <span>{isEnabled ? "Disable plugin" : "Enable plugin"}</span>
                      </MenuItem>
                      <MenuSeparator />
                      <MenuItem
                        disabled={uninstallPlugin.isPending}
                        onClick={() => void handleRemove()}
                      >
                        <AppIcon icon={Delete02Icon} className="size-4 text-danger" />
                        <span className="text-primary">Remove plugin</span>
                      </MenuItem>
                    </MenuContent>
                  </Menu>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleInstall()}
                  className={PRIMARY_PILL_BUTTON_CLASS}
                >
                  Install
                </button>
              )}
            </div>
          </header>

          {/* Tabs */}
          <div
            role="tablist"
            aria-label="Plugin contents"
            className="mt-8 flex items-center gap-0.5 overflow-x-auto border-b border-hairline"
          >
            {tabs.map((t) => {
              const active = effectiveTab === t.id
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveTab(t.id)}
                  className={cn(
                    "relative inline-flex h-9 shrink-0 cursor-pointer items-center px-2.5 text-body transition-colors duration-fast ease-out",
                    active ? "text-primary" : "text-secondary hover:text-primary",
                  )}
                >
                  <span>{t.label}</span>
                  {t.count !== undefined ? (
                    <span className="ml-1.5 text-body text-muted tabular-nums">{t.count}</span>
                  ) : null}
                  {active ? (
                    <span
                      aria-hidden="true"
                      className="absolute right-2.5 -bottom-px left-2.5 h-[1.5px] bg-ink"
                    />
                  ) : null}
                </button>
              )
            })}
          </div>

          {/* Files tab spans full detail width for the bounded sunken workspace block */}
          {effectiveTab === "files" ? (
            <div className="mt-6">
              {allFilePaths.length === 0 && inspectQuery.isLoading ? (
                <p className="py-8 text-footnote text-muted">Loading plugin files…</p>
              ) : (
                <SkillMarkdownViewer
                  files={inlineFiles}
                  filePaths={allFilePaths}
                  selectedFile={selectedFile}
                  onSelectFile={setSelectedFile}
                  viewMode={viewMode}
                  onViewModeChange={setViewMode}
                  {...(canReadFile
                    ? {
                        readFile: {
                          key: [
                            "plugin-files",
                            slug,
                            installedSlug ? "installed" : "remote",
                            installedPlugin?.commitSha ??
                              (installedPlugin?.updatedAt ? String(installedPlugin.updatedAt) : ""),
                          ],
                          read: handleReadFile,
                        },
                      }
                    : {})}
                  {...(installedPlugin && repoUrl && !repoUrl.startsWith("upload://")
                    ? {
                        onRefresh: () => void handleRefresh(),
                        isRefreshing: refreshPlugin.isPending,
                      }
                    : {})}
                />
              )}
            </div>
          ) : (
            <div className="mt-8 grid grid-cols-1 gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,1fr)_280px]">
              {/* Main column */}
              <div className="min-w-0">
                {effectiveTab === "overview" ? (
                  <div>
                    {summarySentence ? (
                      <p className="mt-0 mb-2 text-body text-primary">{summarySentence}</p>
                    ) : null}

                    {!isInstalled && unconnectedAppNames.length > 0 ? (
                      <p className="mt-2 mb-0 text-footnote text-secondary">
                        {joinWithAnd(unconnectedAppNames)}{" "}
                        {unconnectedAppNames.length === 1 ? "isn’t" : "aren’t"} connected yet. Install
                        now and Yuki asks you to sign in when it first needs{" "}
                        {unconnectedAppNames.length === 1 ? "it" : "them"}.
                      </p>
                    ) : null}

                    {connectors.length > 0 || skills.length > 0 ? (
                      <section className="mt-7">
                        <h2 className="m-0 mb-2 text-footnote font-normal text-muted">Comes with</h2>
                        <div className="space-y-0.5">
                          {connectors.map((c) => {
                            const connected = isConnectorConnected(c)
                            return (
                              <ExploreRow
                                key={`app:${c.name}`}
                                compact
                                tile={
                                  <ItemIcon
                                    name={c.name}
                                    slug={c.name}
                                    kind="connector"
                                    logoUrl={c.logoUrl}
                                    websiteUrl={c.url}
                                    size="sm"
                                    badge={resolveItemBadge(
                                      { kind: "connector", name: c.name, connectorUrl: c.url },
                                      managedHubs,
                                    )}
                                  />
                                }
                                name={c.name}
                                subtitle={
                                  connected
                                    ? "Connected"
                                    : c.description || "MCP connector"
                                }
                                rightSlot={
                                  connected ? (
                                    <span className="text-footnote text-muted">Connected</span>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation()
                                        setConnectModal({
                                          open: true,
                                          mode: c.authMode === "headers" ? "headers" : "oauth",
                                          name: c.name,
                                          url: c.url,
                                          auth: toConnectorAuth(c.authMode),
                                        })
                                      }}
                                      className="inline-flex h-7 cursor-pointer items-center rounded-pill bg-control px-2.5 text-footnote text-primary transition-colors duration-fast hover:bg-control-hover"
                                    >
                                      Connect
                                    </button>
                                  )
                                }
                                onClick={() =>
                                  void navigate({ to: KIKO_ROUTES.exploreConnector(c.name) as never })
                                }
                              />
                            )
                          })}
                          {skills.slice(0, MAX_OVERVIEW_SKILLS).map((sk) => (
                            <ExploreRow
                              key={`skill:${sk.name}`}
                              compact
                              tile={
                                <ItemIcon
                                  name={sk.name}
                                  slug={sk.name}
                                  kind="skill"
                                  size="sm"
                                  badge={badge}
                                />
                              }
                              name={sk.name}
                              subtitle={sk.description || sk.path || "Skill"}
                              rightSlot={
                                sk.path ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      openPathInFilesTab(sk.path!)
                                    }}
                                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-pill px-2 text-footnote text-muted transition-colors duration-fast hover:bg-hover hover:text-primary"
                                  >
                                    <AppIcon icon={File02Icon} className="size-3.5" />
                                    <span>File</span>
                                  </button>
                                ) : undefined
                              }
                              onClick={() => {
                                if (sk.path) {
                                  openPathInFilesTab(sk.path)
                                } else {
                                  void navigate({ to: KIKO_ROUTES.exploreSkill(sk.name) as never })
                                }
                              }}
                            />
                          ))}
                          {skills.length > MAX_OVERVIEW_SKILLS ? (
                            <button
                              type="button"
                              onClick={() => setActiveTab("skills")}
                              className="mt-1 inline-flex cursor-pointer items-center gap-1.5 rounded-pill px-2.5 py-1.5 text-footnote text-secondary transition-colors duration-fast hover:bg-hover hover:text-primary"
                            >
                              <span>Show all {skills.length} skills</span>
                              <AppIcon icon={ArrowRight01Icon} className="size-3.5" />
                            </button>
                          ) : null}
                        </div>
                      </section>
                    ) : null}

                    {tryPrompts.length > 0 ? (
                      <section className="mt-9">
                        <h2 className="m-0 mb-2 text-footnote font-normal text-muted">Try it</h2>
                        <div className="space-y-0.5">
                          {tryPrompts.map((prompt) => (
                            <button
                              key={prompt}
                              type="button"
                              disabled={!isInstalled || !isEnabled}
                              onClick={() => {
                                void navigate({ to: "/" })
                                void sendMessage(MAIN_THREAD_ID, prompt)
                              }}
                              className={cn(
                                "-mx-2.5 flex w-[calc(100%+20px)] items-center justify-between gap-3 rounded-panel px-2.5 py-[9px] text-left text-body transition-colors duration-fast ease-out",
                                isInstalled && isEnabled
                                  ? "cursor-pointer text-primary hover:bg-hover active:bg-pressed"
                                  : "pointer-events-none text-muted",
                              )}
                            >
                              <span className="min-w-0 flex-1">{prompt}</span>
                              <AppIcon
                                icon={ArrowUpRight01Icon}
                                className="size-[15px] shrink-0 text-muted"
                              />
                            </button>
                          ))}
                        </div>
                      </section>
                    ) : null}
                  </div>
                ) : null}

                {effectiveTab === "skills" ? (() => {
                  const qSkill = skillSearch.trim().toLowerCase()
                  const visibleSkills = qSkill
                    ? skills.filter((sk) =>
                        `${sk.name} ${sk.description ?? ""} ${sk.path ?? ""}`.toLowerCase().includes(qSkill),
                      )
                    : skills
                  return (
                    <div>
                      {skills.length > 10 ? (
                        <div className="mb-3">
                          <label className="flex h-8 w-full max-w-[280px] items-center gap-2 rounded-pill bg-field px-3 text-muted focus-within:shadow-[0_0_0_1px_var(--yk-n-8)]">
                            <AppIcon icon={Search01Icon} className="size-3.5 shrink-0 text-muted" />
                            <input
                              type="text"
                              value={skillSearch}
                              onChange={(e) => setSkillSearch(e.target.value)}
                              placeholder={`Search ${skills.length} skills`}
                              aria-label="Search plugin skills"
                              className="w-full min-w-0 bg-transparent text-base pointer-fine:text-footnote text-primary outline-none placeholder:text-muted"
                            />
                          </label>
                        </div>
                      ) : null}
                      {visibleSkills.length === 0 ? (
                        <p className="py-4 text-body text-muted">No skill matches “{skillSearch}”.</p>
                      ) : (
                        <div className="space-y-0.5">
                          {visibleSkills.map((sk) => (
                            <ExploreRow
                              key={sk.name}
                              compact
                              tile={<ItemIcon name={sk.name} slug={sk.name} kind="skill" size="sm" badge={badge} />}
                              name={sk.name}
                              subtitle={sk.description || sk.path || "Skill"}
                              rightSlot={
                                sk.path ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      openPathInFilesTab(sk.path!)
                                    }}
                                    className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-pill px-2 text-footnote text-muted transition-colors duration-fast hover:bg-hover hover:text-primary"
                                  >
                                    <AppIcon icon={File02Icon} className="size-3.5" />
                                    <span>View file</span>
                                  </button>
                                ) : undefined
                              }
                              onClick={() => {
                                if (sk.path) {
                                  openPathInFilesTab(sk.path)
                                } else {
                                  void navigate({ to: KIKO_ROUTES.exploreSkill(sk.name) as never })
                                }
                              }}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })() : null}

                {effectiveTab === "commands" ? (
                  <div className="space-y-0.5">
                    {commands.map((cmd) => (
                      <ExploreRow
                        key={cmd.name}
                        compact
                        tile={
                          <span className="grid size-8 shrink-0 place-items-center rounded-panel bg-control text-tint-violet">
                            <AppIcon icon={ComputerTerminal01Icon} className="size-4" />
                          </span>
                        }
                        name={
                          <code className="font-mono text-footnote text-primary">
                            /{cmd.name.replace(/^\//, "")}
                          </code>
                        }
                        subtitle={cmd.description || cmd.path || "Slash command"}
                        rightSlot={
                          cmd.path ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                openPathInFilesTab(cmd.path!)
                              }}
                              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-pill px-2 text-footnote text-muted transition-colors duration-fast hover:bg-hover hover:text-primary"
                            >
                              <AppIcon icon={File02Icon} className="size-3.5" />
                              <span>View file</span>
                            </button>
                          ) : (
                            <span className="text-footnote text-muted">Slash command</span>
                          )
                        }
                      />
                    ))}
                  </div>
                ) : null}

                {effectiveTab === "agents" ? (
                  <div className="space-y-0.5">
                    {agents.map((ag) => (
                      <ExploreRow
                        key={ag.name}
                        compact
                        tile={
                          <span className="grid size-8 shrink-0 place-items-center rounded-panel bg-control text-tint-blue">
                            <AppIcon icon={SparklesIcon} className="size-4" />
                          </span>
                        }
                        name={ag.name}
                        subtitle={ag.description || ag.path || "Subagent"}
                        rightSlot={
                          ag.path ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                openPathInFilesTab(ag.path!)
                              }}
                              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-pill px-2 text-footnote text-muted transition-colors duration-fast hover:bg-hover hover:text-primary"
                            >
                              <AppIcon icon={File02Icon} className="size-3.5" />
                              <span>View file</span>
                            </button>
                          ) : (
                            <span className="text-footnote text-muted">Agent</span>
                          )
                        }
                      />
                    ))}
                  </div>
                ) : null}

                {effectiveTab === "hooks" ? (
                  <div className="space-y-0.5">
                    {hooks.map((hk, idx) => (
                      <ExploreRow
                        key={`${hk.event}-${idx}`}
                        compact
                        tile={
                          <span className="grid size-8 shrink-0 place-items-center rounded-panel bg-control text-tint-orange">
                            <AppIcon icon={Clock01Icon} className="size-4" />
                          </span>
                        }
                        name={hk.event}
                        subtitle={hk.description || hk.command || "Runs automatically"}
                        rightSlot={
                          <span className="text-footnote text-muted">{hookKindLabel(hk.kind)}</span>
                        }
                      />
                    ))}
                  </div>
                ) : null}

                {effectiveTab === "apps" ? (
                  <div className="space-y-0.5">
                    {connectors.map((c) => {
                      const connected = isConnectorConnected(c)
                      return (
                        <ExploreRow
                          key={c.name}
                          compact
                          tile={
                            <ItemIcon
                              name={c.name}
                              slug={c.name}
                              kind="connector"
                              logoUrl={c.logoUrl}
                              websiteUrl={c.url}
                              size="sm"
                              badge={resolveItemBadge(
                                { kind: "connector", name: c.name, connectorUrl: c.url },
                                managedHubs,
                              )}
                            />
                          }
                          name={c.name}
                          subtitle={c.description || (connected ? "Connected" : "MCP connector")}
                          rightSlot={
                            connected ? (
                              <span className="text-footnote text-muted">Connected</span>
                            ) : (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setConnectModal({
                                    open: true,
                                    mode: c.authMode === "headers" ? "headers" : "oauth",
                                    name: c.name,
                                    url: c.url,
                                    auth: toConnectorAuth(c.authMode),
                                  })
                                }}
                                className="inline-flex h-7 cursor-pointer items-center rounded-pill bg-control px-2.5 text-footnote text-primary transition-colors duration-fast hover:bg-control-hover"
                              >
                                Connect
                              </button>
                            )
                          }
                          onClick={() =>
                            void navigate({ to: KIKO_ROUTES.exploreConnector(c.name) as never })
                          }
                        />
                      )
                    })}
                  </div>
                ) : null}
              </div>

              {/* Side column (280px) */}
              <aside className="min-w-0 space-y-8">
                <section>
                  <h2 className="m-0 mb-2.5 text-footnote font-normal text-muted">Details</h2>
                  <dl className="m-0 grid grid-cols-[88px_1fr] gap-y-2 text-body">
                    <dt className="text-muted">Made by</dt>
                    <dd className="m-0 text-primary">{author}</dd>
                    {category ? (
                      <>
                        <dt className="text-muted">Category</dt>
                        <dd className="m-0 text-primary">{category}</dd>
                      </>
                    ) : null}
                    {updatedLabel ? (
                      <>
                        <dt className="text-muted">Version</dt>
                        <dd className="m-0 text-primary">{updatedLabel}</dd>
                      </>
                    ) : null}
                    <dt className="text-muted">Source</dt>
                    <dd className="m-0 text-primary">
                      {catalogItem?.sourceLabel || (repoUrl.startsWith("upload://") ? "Uploaded" : "GitHub")}
                    </dd>
                  </dl>
                </section>

                {skills.length > 0 || hooks.length > 0 || connectors.length > 0 ? (
                  <section>
                    <h2 className="m-0 mb-2.5 text-footnote font-normal text-muted">
                      Safety and access
                    </h2>
                    <dl className="m-0 grid grid-cols-[88px_1fr] gap-y-2 text-body">
                      {skills.length > 0 ? (
                        <>
                          <dt className="text-muted">Skills</dt>
                          <dd className="m-0 text-primary">Run inside your Yuki workspace</dd>
                        </>
                      ) : null}
                      {hooks.length > 0 ? (
                        <>
                          <dt className="text-muted">Hooks</dt>
                          <dd className="m-0 text-primary">Run on their own; you can turn each off</dd>
                        </>
                      ) : null}
                      {connectors.length > 0 ? (
                        <>
                          <dt className="text-muted">Apps</dt>
                          <dd className="m-0 text-primary">
                            Ask you to sign in before sharing data
                          </dd>
                        </>
                      ) : null}
                    </dl>
                  </section>
                ) : null}

                {catalogItem?.websiteUrl || catalogItem?.docsUrl || repoUrl.startsWith("https://") ? (
                  <div className="flex flex-col gap-1.5">
                    <a
                      href={catalogItem?.websiteUrl ?? catalogItem?.docsUrl ?? repoUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-body text-secondary transition-colors duration-fast hover:text-primary"
                    >
                      <span>Repository / website</span>
                      <AppIcon icon={ArrowUpRight01Icon} className="size-3.5 text-muted" />
                    </a>
                    {catalogItem?.privacyUrl ? (
                      <a
                        href={catalogItem.privacyUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-body text-secondary transition-colors duration-fast hover:text-primary"
                      >
                        <span>Privacy policy</span>
                        <AppIcon icon={ArrowUpRight01Icon} className="size-3.5 text-muted" />
                      </a>
                    ) : null}
                  </div>
                ) : null}
              </aside>
            </div>
          )}
        </div>
      </div>

      <ConnectModal
        open={connectModal.open}
        onOpenChange={(open) => setConnectModal((prev) => ({ ...prev, open }))}
        managedHubs={managedHubs}
        initialMode={connectModal.mode}
        initialName={connectModal.name}
        initialUrl={connectModal.url}
        initialAuth={connectModal.auth}
      />

      <Dialog open={disableConfirmOpen} onOpenChange={setDisableConfirmOpen}>
        <DialogPopup className="max-w-[420px]">
          <DialogHeader>
            <DialogTitle className="font-title text-title font-normal">
              Disable {name}?
            </DialogTitle>
            <DialogDescription>
              Its skills, commands, agents, and hooks will stop running until you enable it again.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <button
              type="button"
              onClick={() => setDisableConfirmOpen(false)}
              className={SECONDARY_PILL_BUTTON_CLASS}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={togglePlugin.isPending}
              onClick={() => void handleSetEnabled(false)}
              className={PRIMARY_PILL_BUTTON_CLASS}
            >
              Disable
            </button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  )
}
