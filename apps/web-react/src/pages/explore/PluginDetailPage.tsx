import {
  ArrowUpRight01Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons"
import { useNavigate, useParams } from "@tanstack/react-router"
import { KIKO_ROUTES, MAIN_THREAD_ID } from "@kiko/protocol"
import { type ReactElement, useMemo, useState } from "react"
import { toast } from "~/components/ui/toast"
import { AppIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"
import { sendMessage } from "~/state/app-store"
import {
  type CatalogConnectorSpec,
  type CatalogSkillSpec,
  type PluginAgentSpec,
  type PluginCommandSpec,
  type PluginHookSpec,
  useCatalogExploreQuery,
  useCatalogInspectPluginQuery,
  useMcpServersQuery,
  usePluginInstallMutation,
  usePluginUninstallMutation,
  usePluginsQuery,
} from "~/state/queries"
import {
  EXPLORE_DETAIL_INNER_CLASS,
  EXPLORE_PAGE_SHELL_CLASS,
  EXPLORE_SCROLL_AREA_CLASS,
  ExploreBreadcrumb,
  ExploreDetailSkeleton,
  ExploreRow,
  ItemIcon,
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
  ShimmerStatus,
  formatRelativeTime,
  isMcpServerConnected,
  resolveItemBadge,
} from "./explore-shared"
import { NO_ITEMS } from "~/lib/no-items"

type PluginTabId = "overview" | "skills" | "commands" | "agents" | "hooks" | "apps"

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
  const slug = params.id ?? params.slug ?? ""
  const [activeTab, setActiveTab] = useState<PluginTabId>("overview")

  const pluginsQuery = usePluginsQuery()
  const exploreQuery = useCatalogExploreQuery({})
  const mcpQuery = useMcpServersQuery()

  const installPlugin = usePluginInstallMutation()
  const uninstallPlugin = usePluginUninstallMutation()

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
    "Plugin bundle for Yuki."
  const repoUrl = installedPlugin?.repoUrl ?? catalogItem?.repoUrl ?? ""
  const version = sourcePlugin?.version ?? catalogItem?.version ?? "1.0.0"
  const author = sourcePlugin?.author ?? catalogItem?.publisher ?? "Community"
  const category =
    sourcePlugin?.categories?.[0] ?? catalogItem?.categories?.[0] ?? "Personal"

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

  const tabs = useMemo(() => {
    const out: { readonly id: PluginTabId; readonly label: string; readonly count?: number }[] = [
      { id: "overview", label: "Overview" },
    ]
    if (skills.length > 0) out.push({ id: "skills", label: "Skills", count: skills.length })
    if (commands.length > 0) out.push({ id: "commands", label: "Commands", count: commands.length })
    if (agents.length > 0) out.push({ id: "agents", label: "Agents", count: agents.length })
    if (hooks.length > 0) out.push({ id: "hooks", label: "Hooks", count: hooks.length })
    if (connectors.length > 0) out.push({ id: "apps", label: "Apps", count: connectors.length })
    return out
  }, [skills.length, commands.length, agents.length, hooks.length, connectors.length])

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
    return `${trimmedDesc}. Includes ${countsText}${appsTail}.`
  }, [description, skills.length, commands.length, agents.length, hooks.length, connectors.length])

  const tryPrompts = useMemo<readonly string[]>(() => {
    if (catalogItem?.tryPrompts && catalogItem.tryPrompts.length > 0) {
      return catalogItem.tryPrompts
    }
    if (commands.length > 0) {
      return commands.slice(0, 3).map((cmd) => `Run /${cmd.name.replace(/^\//, "")}`)
    }
    return [`Use the ${name} plugin to help me.`]
  }, [catalogItem?.tryPrompts, commands, name])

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

  if (pluginsQuery.isLoading && exploreQuery.isLoading && !installedPlugin && !catalogItem) {
    return <ExploreDetailSkeleton kind="plugin" sectionLabel="Plugins" />
  }

  const isInstalled = Boolean(installedPlugin)
  const updatedLabel = installedPlugin?.updatedAt
    ? `${version}, updated ${formatRelativeTime(installedPlugin.updatedAt)}`
    : version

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
              <p className="mt-1 mb-0 truncate text-base text-secondary">{description}</p>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              {installPlugin.isPending ? (
                <ShimmerStatus label="Installing" />
              ) : isInstalled ? (
                <>
                  <span className="text-footnote text-muted">Installed</span>
                  <button
                    type="button"
                    disabled={uninstallPlugin.isPending}
                    onClick={() => void handleRemove()}
                    className={SECONDARY_PILL_BUTTON_CLASS}
                  >
                    Remove
                  </button>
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

          {/* Two-column body */}
          <div className="mt-10 grid grid-cols-1 gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,1fr)_280px]">
            {/* Main column */}
            <div className="min-w-0">
              <div
                role="tablist"
                aria-label="Plugin contents"
                className="flex items-center gap-0.5 border-b border-hairline"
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
                        "relative inline-flex h-9 cursor-pointer items-center px-2.5 text-body transition-colors duration-fast ease-out",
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
                <div className="mt-4">
                  <p className="mt-0 mb-2 text-body text-primary">{summarySentence}</p>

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
                                  : isInstalled
                                    ? "Sign in to use it"
                                    : "Signs in after you install"
                              }
                              onClick={() =>
                                void navigate({ to: KIKO_ROUTES.exploreConnector(c.name) as never })
                              }
                            />
                          )
                        })}
                        {skills.map((sk) => (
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
                            subtitle={sk.description || "Only in this plugin"}
                            onClick={() =>
                              void navigate({ to: KIKO_ROUTES.exploreSkill(sk.name) as never })
                            }
                          />
                        ))}
                      </div>
                    </section>
                  ) : null}

                  <section className="mt-9">
                    <h2 className="m-0 mb-2 text-footnote font-normal text-muted">Try it</h2>
                    <div className="space-y-0.5">
                      {tryPrompts.map((prompt) => (
                        <button
                          key={prompt}
                          type="button"
                          disabled={!isInstalled}
                          onClick={() => {
                            void navigate({ to: "/" })
                            void sendMessage(MAIN_THREAD_ID, prompt)
                          }}
                          className={cn(
                            "-mx-2.5 flex w-[calc(100%+20px)] items-center justify-between gap-3 rounded-panel px-2.5 py-[9px] text-left text-body transition-colors duration-fast ease-out",
                            isInstalled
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
                </div>
              ) : null}

              {effectiveTab === "skills" ? (
                <div className="mt-3.5 space-y-0.5">
                  {skills.map((sk) => (
                    <ExploreRow
                      key={sk.name}
                      compact
                      tile={<ItemIcon name={sk.name} slug={sk.name} kind="skill" size="sm" badge={badge} />}
                      name={sk.name}
                      subtitle={sk.description || sk.path || "Skill"}
                      onClick={() =>
                        void navigate({ to: KIKO_ROUTES.exploreSkill(sk.name) as never })
                      }
                    />
                  ))}
                </div>
              ) : null}

              {effectiveTab === "commands" ? (
                <div className="mt-3.5 space-y-0.5">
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
                      rightSlot={<span className="text-footnote text-muted">Slash command</span>}
                    />
                  ))}
                </div>
              ) : null}

              {effectiveTab === "agents" ? (
                <div className="mt-3.5 space-y-0.5">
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
                      rightSlot={<span className="text-footnote text-muted">Agent</span>}
                    />
                  ))}
                </div>
              ) : null}

              {effectiveTab === "hooks" ? (
                <div className="mt-3.5 space-y-0.5">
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
                <div className="mt-3.5 space-y-0.5">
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
                        subtitle={c.description || (connected ? "Connected" : "Sign in to use it")}
                        rightSlot={
                          connected ? (
                            <span className="text-footnote text-muted">Connected</span>
                          ) : undefined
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
                  <dt className="text-muted">Category</dt>
                  <dd className="m-0 text-primary">{category}</dd>
                  <dt className="text-muted">Version</dt>
                  <dd className="m-0 text-primary">{updatedLabel}</dd>
                  <dt className="text-muted">Source</dt>
                  <dd className="m-0 text-primary">
                    {catalogItem?.sourceLabel || (repoUrl.startsWith("upload://") ? "Uploaded" : "GitHub Marketplace")}
                  </dd>
                </dl>
              </section>

              <section>
                <h2 className="m-0 mb-2.5 text-footnote font-normal text-muted">
                  Safety and access
                </h2>
                <dl className="m-0 grid grid-cols-[88px_1fr] gap-y-2 text-body">
                  <dt className="text-muted">Skills</dt>
                  <dd className="m-0 text-primary">Run inside your Yuki workspace</dd>
                  {hooks.length > 0 ? (
                    <>
                      <dt className="text-muted">Hooks</dt>
                      <dd className="m-0 text-primary">Run on their own, you can turn each off</dd>
                    </>
                  ) : null}
                  {connectors.length > 0 ? (
                    <>
                      <dt className="text-muted">Apps</dt>
                      <dd className="m-0 text-primary">
                        Ask you to sign in, nothing is shared before
                      </dd>
                    </>
                  ) : null}
                </dl>

                {catalogItem?.websiteUrl || catalogItem?.docsUrl || repoUrl.startsWith("https://") ? (
                  <div className="mt-3.5 flex flex-col gap-1.5">
                    <a
                      href={catalogItem?.websiteUrl ?? catalogItem?.docsUrl ?? repoUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-body text-secondary transition-colors duration-fast hover:text-primary"
                    >
                      <span>Developer website</span>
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
              </section>
            </aside>
          </div>
        </div>
      </div>
    </div>
  )
}
