import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  GithubIcon,
  PauseIcon,
  RefreshIcon,
  RobotIcon,
  Search01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons"
import { useNavigate, useParams, useSearch } from "@tanstack/react-router"
import { KIKO_ROUTES } from "@kiko/protocol"
import { type ReactElement, useCallback, useMemo, useState } from "react"
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "~/components/ui/menu"
import { toast } from "~/components/ui/toast"
import { AppIcon, MoreDotsIcon } from "~/components/ui/huge-icon"
import { callBackend } from "~/backend/calls"
import { cn } from "~/lib/utils"
import { useBackendQuery } from "~/state/query-atoms"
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
import { ExploreMarkdown, SkillMarkdownViewer, type SkillViewMode } from "./SkillMarkdownViewer"
import {
  DetailHeader,
  EXPLORE_DETAIL_INNER_CLASS,
  EXPLORE_DETAIL_META_CLASS,
  EXPLORE_META_LINK_CLASS,
  EXPLORE_PAGE_SHELL_CLASS,
  EXPLORE_SCROLL_AREA_CLASS,
  ExploreBreadcrumb,
  ExploreDetailSkeleton,
  ExploreRow,
  ICON_BUTTON_CLASS,
  ItemIcon,
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
  ScrollBox,
  ShimmerStatus,
  extractRepoSlug,
  formatExploreError,
  isHiddenCategory,
  isMcpServerConnected,
  resolveItemBadge,
} from "./explore-shared"
import { NO_ITEMS } from "~/lib/no-items"

type PluginTabId = "overview" | "skills" | "agents" | "commands" | "hooks" | "apps" | "files"

const VALID_PLUGIN_TABS: ReadonlySet<string> = new Set([
  "overview",
  "skills",
  "agents",
  "commands",
  "hooks",
  "apps",
  "files",
])

const BINARY_FILE_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|pdf|wasm|zip|tar|gz|tgz|7z|woff2?|ttf|otf|eot|mp3|wav|ogg|mp4|mov|webm|exe|dll|so|dylib|bin)$/i

function isReadablePluginFile(path: string): boolean {
  return Boolean(path) && !BINARY_FILE_EXT_RE.test(path)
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
  const [tabQuery, setTabQuery] = useState("")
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
  const repositoryLink = sourcePlugin?.repository ?? (repoUrl.startsWith("https://") ? repoUrl : undefined)
  const homepageLink = sourcePlugin?.homepage ?? catalogItem?.websiteUrl ?? catalogItem?.docsUrl
  const version = sourcePlugin?.version ?? catalogItem?.version ?? null
  const author = sourcePlugin?.author ?? catalogItem?.publisher ?? ""
  const license = sourcePlugin?.license ?? null
  const keywords = sourcePlugin?.keywords ?? NO_ITEMS
  const rawCategory = sourcePlugin?.categories?.[0] ?? catalogItem?.categories?.[0] ?? null
  const category = !isHiddenCategory(rawCategory) ? rawCategory : null
  const repoSlug = extractRepoSlug(repositoryLink ?? repoUrl)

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

  const readmePath = useMemo(
    () =>
      allFilePaths.find((p) => /^readme\.md$/i.test(p.replace(/^\/+/, ""))) ??
      allFilePaths.find((p) => /(?:^|\/)readme\.md$/i.test(p)),
    [allFilePaths],
  )
  const inlineReadme = readmePath ? inlineFiles[readmePath] : undefined
  const readmeQuery = useBackendQuery({
    queryKey: [
      "plugin-readme",
      slug,
      installedSlug ? "installed" : "remote",
      installedPlugin?.commitSha ?? (installedPlugin?.updatedAt ? String(installedPlugin.updatedAt) : ""),
      readmePath ?? "",
    ],
    queryFn: () => handleReadFile(readmePath!),
    enabled: Boolean(readmePath && inlineReadme === undefined && canReadFile),
  })
  const readmeContent = inlineReadme ?? readmeQuery.data ?? ""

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

  const hasFiles = allFilePaths.length > 0 || inspectQuery.isLoading
  const tabs = useMemo(() => {
    const out: { readonly id: PluginTabId; readonly label: string; readonly count?: number }[] = [
      { id: "overview", label: "Overview" },
    ]
    if (skills.length > 0) out.push({ id: "skills", label: "Skills", count: skills.length })
    if (agents.length > 0) out.push({ id: "agents", label: "Agents", count: agents.length })
    if (commands.length > 0) out.push({ id: "commands", label: "Commands", count: commands.length })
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
  }, [skills.length, agents.length, commands.length, hooks.length, connectors.length, hasFiles, allFilePaths.length])

  const effectiveTab: PluginTabId = tabs.some((t) => t.id === activeTab) ? activeTab : "overview"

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
      toast.error(formatExploreError(err, `Failed to install ${name}`))
    }
  }

  const handleUninstall = async () => {
    try {
      await uninstallPlugin.mutateAsync({ slug })
      toast.success(`Uninstalled ${name}`)
    } catch (err) {
      toast.error(formatExploreError(err, `Failed to uninstall ${name}`))
    }
  }

  const handleRefresh = async () => {
    if (!installedPlugin) return
    try {
      await refreshPlugin.mutateAsync({ slug })
      toast.success(`Updated ${name}`)
    } catch (err) {
      toast.error(formatExploreError(err, `Failed to refresh ${name}`))
    }
  }

  const handleSetEnabled = async (enabled: boolean) => {
    if (!installedPlugin) return
    try {
      await togglePlugin.mutateAsync({ slug, enabled })
      toast.success(enabled ? `Enabled ${name}` : `Disabled ${name}`)
      setDisableConfirmOpen(false)
    } catch (err) {
      toast.error(formatExploreError(err, `Failed to update ${name}`))
    }
  }

  if (pluginsQuery.isLoading && exploreQuery.isLoading && !installedPlugin && !catalogItem) {
    return <ExploreDetailSkeleton kind="plugin" sectionLabel="Plugins" />
  }

  const isInstalled = Boolean(installedPlugin)
  const isEnabled = Boolean(installedPlugin?.enabled)
  const sourceText = repoUrl.startsWith("upload://") ? "Uploaded" : "GitHub"

  const resolveReadmeLink = (href: string | undefined): string | null => {
    if (!href || /^https?:\/\//i.test(href) || href.startsWith("#")) return null
    const clean = href.replace(/^\.\//, "").replace(/^\/+/, "").split("#")[0] ?? ""
    if (!clean) return null
    return allFilePaths.find((p) => p === clean || p.endsWith(`/${clean}`)) ?? null
  }

  const renderFilterBar = (placeholder: string, count: number) => (
    <div className="mt-6 flex items-center gap-3">
      <label className="flex h-8 w-[260px] items-center gap-2 rounded-pill bg-field px-2.5 text-muted">
        <AppIcon icon={Search01Icon} className="size-[14px] shrink-0" />
        <input
          type="text"
          value={tabQuery}
          onChange={(e) => setTabQuery(e.target.value)}
          placeholder={placeholder}
          aria-label={placeholder}
          className="w-full min-w-0 bg-transparent text-body text-primary outline-none placeholder:text-muted"
        />
      </label>
      <span className="text-footnote text-muted tabular-nums">{count}</span>
    </div>
  )

  return (
    <div className={EXPLORE_PAGE_SHELL_CLASS}>
      <ExploreBreadcrumb
        segments={[
          { label: "Explore", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          {
            label: "Plugins",
            onClick: () =>
              void navigate({
                to: KIKO_ROUTES.explore() as never,
                search: { tab: "plugins" } as never,
              }),
          },
          { label: name },
        ]}
      />

      <div className={EXPLORE_SCROLL_AREA_CLASS}>
        <div className={EXPLORE_DETAIL_INNER_CLASS}>
          <DetailHeader
            tile={
              <ItemIcon
                name={name}
                slug={slug}
                kind="plugin"
                logoUrl={installedPlugin?.logoUrl ?? catalogItem?.logoUrl}
                size="lg"
                badge={null}
              />
            }
            title={name}
            summary={description}
            actions={
              installPlugin.isPending ? (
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
                    <MenuContent align="end" width="content" className="w-[240px]">
                      {repoUrl && !repoUrl.startsWith("upload://") ? (
                        <MenuItem
                          disabled={refreshPlugin.isPending}
                          onClick={() => void handleRefresh()}
                        >
                          <AppIcon
                            icon={RefreshIcon}
                            className={cn(
                              "size-4 text-secondary",
                              refreshPlugin.isPending && "animate-spin",
                            )}
                          />
                          <span>
                            {refreshPlugin.isPending ? "Checking for updates…" : "Check for updates"}
                          </span>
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
                        <AppIcon icon={PauseIcon} className="size-4 text-secondary" />
                        <span>{isEnabled ? "Disable" : "Enable"}</span>
                      </MenuItem>
                      <MenuItem
                        disabled={uninstallPlugin.isPending}
                        onClick={() => void handleUninstall()}
                      >
                        <AppIcon icon={Cancel01Icon} className="size-4 text-secondary" />
                        <span>Uninstall</span>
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
              )
            }
          />

          <div className={EXPLORE_DETAIL_META_CLASS}>
            {author ? (
              <span>
                By <span className="text-secondary">{author}</span>
              </span>
            ) : null}
            {repositoryLink && repoSlug ? (
              <a
                href={repositoryLink}
                target="_blank"
                rel="noopener noreferrer"
                className={EXPLORE_META_LINK_CLASS}
              >
                <AppIcon icon={GithubIcon} className="size-[13px] shrink-0" />
                <span>{repoSlug}</span>
                <AppIcon icon={ArrowUpRight01Icon} className="size-[13px] shrink-0 text-muted" />
              </a>
            ) : null}
            {version ? <span>Version {version}</span> : null}
          </div>

          <div
            role="tablist"
            aria-label="Plugin contents"
            className="mt-8 flex items-center gap-0.5 overflow-x-auto [scrollbar-width:none] border-b border-hairline"
          >
            {tabs.map((t) => {
              const active = effectiveTab === t.id
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setActiveTab(t.id)
                    setTabQuery("")
                  }}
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

          {effectiveTab === "overview" ? (
            <div className="mt-8 grid grid-cols-1 gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,1fr)_280px]">
              <div className="min-w-0">
                <ScrollBox maxHeightClass="max-h-[640px]">
                  {readmeQuery.isLoading || (inspectQuery.isLoading && !readmeContent) ? (
                    <ShimmerStatus label="Loading" />
                  ) : readmeContent ? (
                    <ExploreMarkdown
                      source={readmeContent}
                      resolveInternalLink={resolveReadmeLink}
                      onSelectInternalLink={openPathInFilesTab}
                    />
                  ) : description ? (
                    <p className="mt-0 mb-3 text-body text-secondary">{description}</p>
                  ) : null}
                </ScrollBox>
              </div>

              <aside className="min-w-0 space-y-8">
                <section>
                  <h2 className="m-0 mb-2.5 text-footnote font-normal text-muted">Details</h2>
                  <dl className="m-0 grid grid-cols-[88px_1fr] gap-y-2 text-body">
                    {author ? (
                      <>
                        <dt className="text-muted">Made by</dt>
                        <dd className="m-0 text-primary">{author}</dd>
                      </>
                    ) : null}
                    {version ? (
                      <>
                        <dt className="text-muted">Version</dt>
                        <dd className="m-0 text-primary">{version}</dd>
                      </>
                    ) : null}
                    {license ? (
                      <>
                        <dt className="text-muted">License</dt>
                        <dd className="m-0 text-primary">{license}</dd>
                      </>
                    ) : null}
                    {category ? (
                      <>
                        <dt className="text-muted">Category</dt>
                        <dd className="m-0 text-primary">{category}</dd>
                      </>
                    ) : null}
                    <dt className="text-muted">Source</dt>
                    <dd className="m-0 text-primary">{sourceText}</dd>
                  </dl>
                </section>

                {keywords.length > 0 ? (
                  <section>
                    <h2 className="m-0 mb-2.5 text-footnote font-normal text-muted">Keywords</h2>
                    <div className="flex flex-wrap gap-1.5">
                      {keywords.map((kw) => (
                        <span
                          key={kw}
                          className="inline-flex h-6 items-center rounded-pill bg-control px-2 text-footnote text-secondary"
                        >
                          {kw}
                        </span>
                      ))}
                    </div>
                  </section>
                ) : null}

                {homepageLink || repositoryLink ? (
                  <div className="flex flex-col gap-1.5">
                    {homepageLink ? (
                      <a
                        href={homepageLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-body text-secondary transition-colors duration-fast hover:text-primary"
                      >
                        <span>Homepage</span>
                        <AppIcon icon={ArrowUpRight01Icon} className="size-3.5 text-muted" />
                      </a>
                    ) : null}
                    {repositoryLink ? (
                      <a
                        href={repositoryLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-body text-secondary transition-colors duration-fast hover:text-primary"
                      >
                        <span>Repository</span>
                        <AppIcon icon={ArrowUpRight01Icon} className="size-3.5 text-muted" />
                      </a>
                    ) : null}
                  </div>
                ) : null}
              </aside>
            </div>
          ) : null}

          {effectiveTab === "skills" ? (() => {
            const q = tabQuery.trim().toLowerCase()
            const visible = q
              ? skills.filter((sk) => `${sk.name} ${sk.description ?? ""}`.toLowerCase().includes(q))
              : skills
            return (
              <>
                {skills.length > 8 ? renderFilterBar("Filter skills", visible.length) : null}
                <div className={skills.length > 8 ? "mt-3" : "mt-6"}>
                  <ScrollBox maxHeightClass="max-h-[480px]" bleed>
                    <div className="space-y-0.5">
                      {visible.length > 0 ? (
                        visible.map((sk) => (
                          <button
                            key={sk.name}
                            type="button"
                            onClick={() => {
                              if (sk.path) {
                                openPathInFilesTab(sk.path)
                              } else {
                                void navigate({ to: KIKO_ROUTES.exploreSkill(sk.name) as never })
                              }
                            }}
                            className="group -mx-3 flex w-[calc(100%+24px)] cursor-pointer items-center gap-3 rounded-panel px-3 py-2 text-left transition-colors duration-fast ease-out hover:bg-hover active:bg-pressed"
                          >
                            <span className="relative grid size-8 shrink-0 place-items-center rounded-panel bg-control text-secondary">
                              <AppIcon icon={SparklesIcon} className="size-4" />
                            </span>
                            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <span className="truncate text-body text-primary">{sk.name}</span>
                              <span className="truncate text-footnote text-muted">
                                {sk.description || ""}
                              </span>
                            </span>
                          </button>
                        ))
                      ) : (
                        <p className="py-6 text-body text-muted">Nothing matches “{tabQuery}”.</p>
                      )}
                    </div>
                  </ScrollBox>
                </div>
              </>
            )
          })() : null}

          {effectiveTab === "agents" ? (() => {
            const q = tabQuery.trim().toLowerCase()
            const visible = q
              ? agents.filter((ag) => `${ag.name} ${ag.description ?? ""}`.toLowerCase().includes(q))
              : agents
            return (
              <>
                {agents.length > 8 ? renderFilterBar("Filter agents", visible.length) : null}
                <div className={agents.length > 8 ? "mt-3" : "mt-6"}>
                  <ScrollBox maxHeightClass="max-h-[480px]" bleed>
                    <div className="space-y-0.5">
                      {visible.length > 0 ? (
                        visible.map((ag) => {
                          const metaEntries = ag.meta ? Object.entries(ag.meta) : []
                          return (
                            <button
                              key={ag.name}
                              type="button"
                              onClick={() => {
                                if (ag.path) openPathInFilesTab(ag.path)
                              }}
                              className="group -mx-3 flex w-[calc(100%+24px)] cursor-pointer items-center gap-3 rounded-panel px-3 py-2 text-left transition-colors duration-fast ease-out hover:bg-hover active:bg-pressed"
                            >
                              <span className="relative grid size-8 shrink-0 place-items-center rounded-panel bg-control text-secondary">
                                <AppIcon icon={RobotIcon} className="size-4" />
                              </span>
                              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <span className="truncate text-body text-primary">{ag.name}</span>
                                <span className="truncate text-footnote text-muted">
                                  {ag.description || ""}
                                </span>
                              </span>
                              {metaEntries.length > 0 ? (
                                <span className="shrink-0 font-mono text-caption text-muted">
                                  {metaEntries.map(([k, v]) => `${k}: ${v}`).join("  ")}
                                </span>
                              ) : null}
                            </button>
                          )
                        })
                      ) : (
                        <p className="py-6 text-body text-muted">Nothing matches “{tabQuery}”.</p>
                      )}
                    </div>
                  </ScrollBox>
                </div>
              </>
            )
          })() : null}

          {effectiveTab === "commands" ? (
            <div className="mt-6">
              <ScrollBox maxHeightClass="max-h-[480px]" bleed>
                <div className="space-y-0.5">
                  {commands.map((cmd) => (
                    <ExploreRow
                      key={cmd.name}
                      compact
                      tile={
                        <span className="grid size-8 shrink-0 place-items-center rounded-panel bg-control text-secondary">
                          <AppIcon icon={ComputerTerminal01Icon} className="size-4" />
                        </span>
                      }
                      name={
                        <code className="font-mono text-footnote text-primary">
                          /{cmd.name.replace(/^\//, "")}
                        </code>
                      }
                      subtitle={cmd.description || cmd.path || ""}
                      onClick={cmd.path ? () => openPathInFilesTab(cmd.path!) : undefined}
                    />
                  ))}
                </div>
              </ScrollBox>
            </div>
          ) : null}

          {effectiveTab === "hooks" ? (
            <div className="mt-6">
              <ScrollBox maxHeightClass="max-h-[480px]" bleed>
                <div className="space-y-0.5">
                  {hooks.map((hk, idx) => (
                    <ExploreRow
                      key={`${hk.event}-${idx}`}
                      compact
                      tile={
                        <span className="grid size-8 shrink-0 place-items-center rounded-panel bg-control text-secondary">
                          <AppIcon icon={Clock01Icon} className="size-4" />
                        </span>
                      }
                      name={hk.event}
                      subtitle={hk.description || hk.command || ""}
                      rightSlot={
                        <span className="font-mono text-caption text-muted">{hk.kind}</span>
                      }
                    />
                  ))}
                </div>
              </ScrollBox>
            </div>
          ) : null}

          {effectiveTab === "apps" ? (
            <div className="mt-6">
              <ScrollBox maxHeightClass="max-h-[480px]" bleed>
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
                        subtitle={c.description || ""}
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
              </ScrollBox>
            </div>
          ) : null}

          {effectiveTab === "files" ? (
            <div className="mt-6">
              {allFilePaths.length === 0 && inspectQuery.isLoading ? (
                <ShimmerStatus label="Loading" />
              ) : (
                <SkillMarkdownViewer
                  treeWidth="wide"
                  showFileCount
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
          ) : null}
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
