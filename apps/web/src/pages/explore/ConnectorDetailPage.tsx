import {
  ArrowUpRight01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons"
import { useNavigate, useParams } from "@tanstack/react-router"
import { KIKO_ROUTES } from "@kiko/protocol"
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from "react"
import { Input } from "~/components/ui/controls"
import { toast } from "~/components/ui/toast"
import { AppIcon } from "~/components/ui/huge-icon"
import { callBackend } from "~/backend/calls"
import { cn } from "~/lib/utils"
import {
  type CatalogItem,
  type ManagedHubSpec,
  useCatalogExploreQuery,
  useCatalogToolsQuery,
  useComposioToolkitMutation,
  useMcpConnectOAuthMutation,
  useMcpDeleteMutation,
  useMcpServersQuery,
  useMcpToolsQuery,
  useMcpUpsertMutation,
  usePluginsQuery,
  useVaultSetMutation,
} from "~/state/queries"
import {
  ConnectModal,
  type ConnectModalMode,
  resolveSupportedAuths,
} from "./ConnectModal"
import {
  COMPOSIO_CONNECT_MCP_URL,
  DetailHeader,
  EXPLORE_DETAIL_INNER_CLASS,
  EXPLORE_DETAIL_META_CLASS,
  EXPLORE_META_LINK_CLASS,
  EXPLORE_PAGE_SHELL_CLASS,
  EXPLORE_SCROLL_AREA_CLASS,
  ExploreBreadcrumb,
  ExploreDetailSkeleton,
  ItemIcon,
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
  ScrollBox,
  SectionHeader,
  ShimmerStatus,
  extractHost,
  formatExploreError,
  isComposioCatalogItem,
  isComposioEndpointUrl,
  isMcpServerConnected,
} from "./explore-shared"
import { NO_ITEMS } from "~/lib/no-items"

function shortHashHex(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 6).toUpperCase()
}

function toSecretKeyName(serverName: string, endpointUrl = ""): string {
  const slug = serverName
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 64)
  const nonce = Date.now().toString(36).toUpperCase()
  return `MCP_${slug || "CUSTOM"}_${shortHashHex(`${serverName}\0${endpointUrl}`)}_${nonce}_API_KEY`
}

export function ConnectorDetailPage(): ReactElement {
  const navigate = useNavigate()
  const params = useParams({ strict: false }) as { readonly id?: string }
  const rawId = params.id ?? ""

  const [toolSearch, setToolSearch] = useState("")
  const [connectModal, setConnectModal] = useState<{
    readonly open: boolean
    readonly mode: ConnectModalMode
    readonly hubId?: string
  }>({ open: false, mode: "oauth" })
  const [inlineWorking, setInlineWorking] = useState<string | null>(null)
  const [connectError, setConnectError] = useState<string | null>(null)
  const [oauthFailedFallback, setOauthFailedFallback] = useState(false)
  const [inlineKeyOpen, setInlineKeyOpen] = useState(false)
  const [inlineApiKey, setInlineApiKey] = useState("")
  const [inlineKeyInvalid, setInlineKeyInvalid] = useState(false)
  const [toolkitConnectedOverride, setToolkitConnectedOverride] = useState<boolean | null>(null)

  const exploreQuery = useCatalogExploreQuery({})
  const mcpQuery = useMcpServersQuery()
  const pluginsQuery = usePluginsQuery()
  const connectOAuth = useMcpConnectOAuthMutation()
  const upsertMcp = useMcpUpsertMutation()
  const vaultSet = useVaultSetMutation()
  const deleteMcp = useMcpDeleteMutation()
  const composioToolkit = useComposioToolkitMutation()

  const managedHubs = exploreQuery.data?.managedHubs ?? NO_ITEMS
  const allItems = exploreQuery.data?.items ?? NO_ITEMS

  const matchedHub = useMemo<ManagedHubSpec | undefined>(() => {
    const clean = rawId.replace(/^hub:/i, "").toLowerCase()
    return managedHubs.find(
      (h) => h.id.toLowerCase() === clean || h.name.toLowerCase() === clean,
    )
  }, [managedHubs, rawId])

  const initialCatalogItem = useMemo<CatalogItem | undefined>(() => {
    if (matchedHub) return undefined
    const lower = rawId.toLowerCase()
    return allItems.find(
      (i) =>
        i.kind === "connector" &&
        (i.id === rawId ||
          i.slug.toLowerCase() === lower ||
          i.name.toLowerCase() === lower),
    )
  }, [allItems, rawId, matchedHub])

  const composioLookupSlug =
    !matchedHub && !initialCatalogItem && rawId.toLowerCase().startsWith("composio:")
      ? rawId.slice("composio:".length).trim()
      : ""
  const composioLookupQuery = useCatalogExploreQuery(
    { query: composioLookupSlug, kind: "connector" },
    Boolean(composioLookupSlug),
  )

  const catalogItem = useMemo<CatalogItem | undefined>(() => {
    if (initialCatalogItem) return initialCatalogItem
    if (!composioLookupSlug) return undefined
    const lower = rawId.toLowerCase()
    const slugLower = composioLookupSlug.toLowerCase()
    return (composioLookupQuery.data?.items ?? NO_ITEMS).find(
      (i) =>
        i.kind === "connector" &&
        (i.id.toLowerCase() === lower || i.slug.toLowerCase() === slugLower),
    )
  }, [initialCatalogItem, composioLookupSlug, composioLookupQuery.data?.items, rawId])

  const embeddedPluginConnector = useMemo(() => {
    if (catalogItem || matchedHub) return undefined
    const lower = rawId.toLowerCase()
    for (const plugin of pluginsQuery.data ?? []) {
      const match = plugin.connectors?.find((c) => c.name.toLowerCase() === lower)
      if (match) return { connector: match, pluginName: plugin.name }
    }
    for (const item of allItems) {
      if (item.kind !== "plugin" || !item.connectors) continue
      const match = item.connectors.find((c) => c.name.toLowerCase() === lower)
      if (match) return { connector: match, pluginName: item.name }
    }
    return undefined
  }, [allItems, pluginsQuery.data, catalogItem, matchedHub, rawId])

  const directServer = useMemo(() => {
    const servers = mcpQuery.data ?? []
    const lowerRawId = rawId.toLowerCase()
    const hubUrl = (matchedHub?.endpointUrl ?? matchedHub?.urlPlaceholder)
      ?.trim()
      .replace(/\/+$/, "")
      .toLowerCase()
    const itemUrl = (hubUrl ?? catalogItem?.connectorUrl ?? embeddedPluginConnector?.connector.url)
      ?.trim()
      .replace(/\/+$/, "")
      .toLowerCase()
    return servers.find(
      (s) =>
        s.id === rawId ||
        `mcp:${s.id}` === rawId ||
        s.name.toLowerCase() === lowerRawId ||
        (matchedHub &&
          (s.name.toLowerCase() === matchedHub.name.toLowerCase() ||
            (matchedHub.id === "composio" && isComposioEndpointUrl(s.url)) ||
            (hubUrl && s.url.trim().replace(/\/+$/, "").toLowerCase() === hubUrl))) ||
        (catalogItem && s.name.toLowerCase() === catalogItem.name.toLowerCase()) ||
        (itemUrl &&
          (!catalogItem || itemUrl !== COMPOSIO_CONNECT_MCP_URL) &&
          s.url.trim().replace(/\/+$/, "").toLowerCase() === itemUrl),
    )
  }, [mcpQuery.data, rawId, matchedHub, catalogItem, embeddedPluginConnector])

  const composioHubServer = useMemo(
    () => (mcpQuery.data ?? []).find((s) => isComposioEndpointUrl(s.url)),
    [mcpQuery.data],
  )

  const isComposioItem =
    Boolean(catalogItem && isComposioCatalogItem(catalogItem)) || rawId.startsWith("composio:")
  const composioSlug = isComposioItem
    ? (catalogItem?.slug ?? rawId.replace(/^composio:/, ""))
    : ""

  const composioHub = managedHubs.find((h) => h.id === "composio")
  const composioHubConnected = isMcpServerConnected(composioHubServer)
  const directConnected = isMcpServerConnected(directServer)
  const isConnected =
    toolkitConnectedOverride ??
    (isComposioItem ? Boolean(composioHubConnected && catalogItem?.connected) : directConnected)

  const runComposioToolkit = composioToolkit.mutateAsync
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- hydrate live Composio toolkit status when viewing an app
  useEffect(() => {
    if (!isComposioItem || !composioSlug || !composioHubConnected) return
    let active = true
    void runComposioToolkit({ slug: composioSlug, action: "status" })
      .then((res) => {
        if (!active) return
        setToolkitConnectedOverride(res.connected)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [isComposioItem, composioSlug, composioHubConnected, runComposioToolkit])

  const name =
    matchedHub?.name ??
    catalogItem?.name ??
    directServer?.name ??
    embeddedPluginConnector?.connector.name ??
    rawId
  const slug =
    matchedHub?.id ??
    catalogItem?.slug ??
    directServer?.name ??
    embeddedPluginConnector?.connector.name ??
    rawId
  const composioHubName = composioHub?.name ?? "Composio"
  const activeWorking =
    (isConnected && inlineWorking?.startsWith("Waiting")) ||
    (composioHubConnected && inlineWorking === `Waiting for ${composioHubName}`)
      ? null
      : inlineWorking

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- re-check Composio OAuth status when external tab returns
  useEffect(() => {
    if (!activeWorking?.startsWith("Waiting")) return
    if (!isComposioItem || !composioSlug || !composioHubConnected) return
    let active = true
    const recheck = () => {
      if (document.visibilityState === "hidden") return
      void runComposioToolkit({ slug: composioSlug, action: "status" })
        .then((res) => {
          if (!active) return
          setToolkitConnectedOverride(res.connected)
          if (res.connected) {
            setInlineWorking(null)
            toast.success(`${name} connected`)
          }
        })
        .catch(() => undefined)
    }
    window.addEventListener("focus", recheck)
    document.addEventListener("visibilitychange", recheck)
    return () => {
      active = false
      window.removeEventListener("focus", recheck)
      document.removeEventListener("visibilitychange", recheck)
    }
  }, [activeWorking, isComposioItem, composioSlug, composioHubConnected, runComposioToolkit, name])

  const description =
    matchedHub?.description ||
    catalogItem?.description ||
    embeddedPluginConnector?.connector.description ||
    (directServer ? (extractHost(directServer.url) ?? directServer.url) : "")
  const connectorUrl =
    matchedHub?.endpointUrl ??
    matchedHub?.urlPlaceholder ??
    catalogItem?.connectorUrl ??
    directServer?.url ??
    embeddedPluginConnector?.connector.url ??
    ""
  const rawAuthMode =
    matchedHub?.authMode ??
    catalogItem?.authMode ??
    directServer?.authMode ??
    embeddedPluginConnector?.connector.authMode
  const supportedAuths = useMemo(() => {
    const schemes = matchedHub
      ? matchedHub.keyHeader
        ? ["OAUTH2", "API_KEY"]
        : ["OAUTH2"]
      : catalogItem?.authSchemes
    return resolveSupportedAuths(rawAuthMode, schemes)
  }, [rawAuthMode, matchedHub, catalogItem?.authSchemes])
  const authKind = supportedAuths[0] ?? "oauth"

  const supportsDirectDualAuth =
    !isComposioItem &&
    supportedAuths.includes("oauth") &&
    supportedAuths.includes("key")

  const liveToolsQuery = useMcpToolsQuery(
    directServer?.name ?? "",
    Boolean(directServer && directConnected),
  )
  const catalogToolsQuery = useCatalogToolsQuery(
    catalogItem?.id ?? rawId,
    Boolean(isComposioItem && (catalogItem?.id || rawId)),
  )

  const tools = useMemo<readonly string[]>(() => {
    if (liveToolsQuery.data && liveToolsQuery.data.length > 0) {
      return liveToolsQuery.data.map((t) => t.name)
    }
    if (catalogToolsQuery.data && catalogToolsQuery.data.length > 0) {
      return catalogToolsQuery.data.map((t) => t.slug || t.name)
    }
    if (catalogItem?.tools && catalogItem.tools.length > 0) {
      return catalogItem.tools
    }
    return NO_ITEMS
  }, [liveToolsQuery.data, catalogToolsQuery.data, catalogItem?.tools])

  const filteredTools = useMemo(() => {
    const q = toolSearch.trim().toLowerCase()
    if (!q) return tools
    return tools.filter((t) => t.toLowerCase().includes(q))
  }, [tools, toolSearch])

  const handlePrimaryConnect = async () => {
    setConnectError(null)
    if (matchedHub) {
      setConnectModal({ open: true, mode: "hub", hubId: matchedHub.id })
      return
    }
    if (isComposioItem) {
      if (!composioHubConnected) {
        setConnectModal({ open: true, mode: "hub", hubId: "composio" })
        return
      }
      if (composioSlug) {
        setInlineWorking("Connecting")
        try {
          const res = await runComposioToolkit({ slug: composioSlug, action: "connect" })
          if (res.connected) {
            setToolkitConnectedOverride(true)
            toast.success(`${name} connected`)
          } else if (res.redirectUrl) {
            window.open(res.redirectUrl, "_blank", "noopener,noreferrer")
            setInlineWorking(`Waiting for ${name}`)
            return
          } else {
            setConnectError(res.message ?? `Could not connect ${name} through ${composioHubName}.`)
          }
        } catch (err) {
          setConnectError(formatExploreError(err, `Could not connect ${name}.`))
        } finally {
          setInlineWorking((prev) => (prev?.startsWith("Waiting") ? prev : null))
        }
        return
      }
    }

    if (authKind === "key") {
      setInlineKeyOpen(true)
      return
    }

    if (authKind === "basic") {
      setConnectModal({ open: true, mode: "headers" })
      return
    }

    if (!connectorUrl) {
      setConnectModal({ open: true, mode: "oauth" })
      return
    }

    if (authKind === "none") {
      setInlineWorking("Connecting")
      try {
        await upsertMcp.mutateAsync({
          name,
          url: connectorUrl,
          authMode: "headers",
          headers: {},
          verify: true,
        })
        toast.success(`Connected ${name}`)
      } catch (err) {
        setConnectError(formatExploreError(err, `Could not connect to ${name}.`))
      } finally {
        setInlineWorking(null)
      }
      return
    }

    setInlineWorking("Connecting")
    setOauthFailedFallback(false)
    try {
      const res = await connectOAuth.mutateAsync({
        name,
        url: connectorUrl,
        callbackHost: window.location.origin,
      })
      if (
        res &&
        typeof res === "object" &&
        "authUrl" in res &&
        typeof res.authUrl === "string" &&
        res.authUrl
      ) {
        window.open(res.authUrl, "_blank", "noopener,noreferrer")
        setInlineWorking(`Waiting for ${name}`)
      } else {
        setInlineWorking(null)
        toast.success(`Connected ${name}`)
      }
    } catch (err) {
      setInlineWorking(null)
      setOauthFailedFallback(true)
      setConnectError(
        formatExploreError(err, "Sign-in was cancelled in the other tab. Nothing was connected."),
      )
    }
  }

  const handleInlineKeySubmit = async (e: FormEvent) => {
    e.preventDefault()
    const key = inlineApiKey.trim()
    if (!key || !connectorUrl) return
    setConnectError(null)
    setInlineKeyInvalid(false)
    setInlineWorking("Connecting")
    const secretKey = toSecretKeyName(name, connectorUrl)
    try {
      let origin = ""
      try {
        const parsed = new URL(connectorUrl)
        if (parsed.protocol === "https:") origin = parsed.origin
      } catch {
        origin = ""
      }
      await vaultSet.mutateAsync({
        name: secretKey,
        value: key,
        description: `API key for ${name}`,
        ...(origin ? { origin } : {}),
      })
      const resolvedHeader = matchedHub?.keyHeader?.trim() || "Authorization"
      const resolvedPrefix =
        matchedHub?.keyPrefix !== undefined
          ? matchedHub.keyPrefix
          : resolvedHeader.toLowerCase() === "authorization"
            ? "Bearer "
            : ""
      await upsertMcp.mutateAsync({
        name,
        url: connectorUrl,
        authMode: "headers",
        headers: { [resolvedHeader]: `${resolvedPrefix}{{secret:${secretKey}}}` },
        verify: true,
      })
      setInlineKeyOpen(false)
      setInlineApiKey("")
      toast.success(`Connected ${name}`)
    } catch (err) {
      await callBackend("vault.delete", { name: secretKey }).catch(() => undefined)
      setInlineKeyInvalid(true)
      const detail = err instanceof Error ? err.message : ""
      setConnectError(
        detail.includes("401") || detail.includes("403")
          ? `${name} didn’t accept that key. Check it’s a live key with read access.`
          : formatExploreError(err, `${name} didn’t accept that key. Check it’s valid and try again.`),
      )
    } finally {
      setInlineWorking(null)
    }
  }

  const handleComposioReconnect = async () => {
    if (!composioSlug || !composioHubConnected) return
    setConnectError(null)
    setInlineWorking("Connecting")
    try {
      const res = await runComposioToolkit({ slug: composioSlug, action: "reconnect" })
      if (res.redirectUrl) {
        window.open(res.redirectUrl, "_blank", "noopener,noreferrer")
        setInlineWorking(`Waiting for ${name}`)
        return
      }
      if (res.connected) {
        setToolkitConnectedOverride(true)
        toast.success(`${name} connected`)
      } else {
        setConnectError(res.message ?? `Could not reconnect ${name} through ${composioHubName}.`)
      }
    } catch (err) {
      setConnectError(formatExploreError(err, `Could not reconnect ${name}.`))
    } finally {
      setInlineWorking((prev) => (prev?.startsWith("Waiting") ? prev : null))
    }
  }

  const handleDisconnect = async () => {
    if (isComposioItem && composioSlug) {
      try {
        await runComposioToolkit({ slug: composioSlug, action: "disconnect" })
        setToolkitConnectedOverride(false)
        toast.success(`Disconnected ${name}`)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to disconnect")
      }
      return
    }
    if (!directServer) return
    try {
      await deleteMcp.mutateAsync({ idOrName: directServer.name })
      toast.success(`Disconnected ${name}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to disconnect")
    }
  }

  if (exploreQuery.isLoading && mcpQuery.isLoading && !catalogItem && !directServer && !matchedHub) {
    return <ExploreDetailSkeleton kind="connector" sectionLabel="Apps" />
  }

  const totalToolCount = tools.length || catalogItem?.toolCount || 0
  const websiteHref = matchedHub?.docsUrl ?? catalogItem?.websiteUrl ?? catalogItem?.docsUrl
  const websiteHost = extractHost(websiteHref)
  const endpointHost = extractHost(connectorUrl)
  const makerName = matchedHub?.name ?? catalogItem?.publisher ?? name

  return (
    <div className={EXPLORE_PAGE_SHELL_CLASS}>
      <ExploreBreadcrumb
        segments={[
          { label: "Explore", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
          { label: "Apps", onClick: () => void navigate({ to: KIKO_ROUTES.explore() as never }) },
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
                kind="connector"
                logoUrl={
                  matchedHub?.logoUrl ??
                  catalogItem?.logoUrl ??
                  embeddedPluginConnector?.connector.logoUrl
                }
                websiteUrl={websiteHref ?? connectorUrl}
                size="lg"
                badge={null}
              />
            }
            title={name}
            summary={description}
            actions={
              activeWorking ? (
                <>
                  <ShimmerStatus label={activeWorking} />
                  {activeWorking.startsWith("Waiting") ? (
                    <button
                      type="button"
                      onClick={() => setInlineWorking(null)}
                      className="cursor-pointer border-0 bg-transparent p-0 text-footnote text-muted transition-colors duration-fast ease-out hover:text-primary"
                    >
                      Cancel
                    </button>
                  ) : null}
                </>
              ) : isConnected ? (
                <>
                  <span className="text-footnote text-muted">Connected</span>
                  {isComposioItem && composioHubConnected ? (
                    <button
                      type="button"
                      onClick={() => void handleComposioReconnect()}
                      className={SECONDARY_PILL_BUTTON_CLASS}
                    >
                      Add account
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={deleteMcp.isPending}
                    onClick={() => void handleDisconnect()}
                    className={SECONDARY_PILL_BUTTON_CLASS}
                  >
                    Disconnect
                  </button>
                </>
              ) : (
                <>
                  {supportsDirectDualAuth && !inlineKeyOpen && !matchedHub ? (
                    <button
                      type="button"
                      onClick={() => {
                        setConnectError(null)
                        setInlineKeyOpen(true)
                      }}
                      className={SECONDARY_PILL_BUTTON_CLASS}
                    >
                      Use API key
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => void handlePrimaryConnect()}
                    className={PRIMARY_PILL_BUTTON_CLASS}
                  >
                    Connect
                  </button>
                </>
              )
            }
          />

          <div className={EXPLORE_DETAIL_META_CLASS}>
            {isComposioItem ? (
              <span>
                Through <span className="text-secondary">{composioHubName}</span>
              </span>
            ) : catalogItem?.official || matchedHub ? (
              <span>
                Official <span className="text-secondary">{makerName}</span> connector
              </span>
            ) : endpointHost ? (
              <span>{endpointHost}</span>
            ) : null}

            {totalToolCount > 0 ? (
              <span>
                {totalToolCount} {totalToolCount === 1 ? "tool" : "tools"}
              </span>
            ) : null}

            {websiteHref && websiteHost ? (
              <a
                href={websiteHref}
                target="_blank"
                rel="noopener noreferrer"
                className={EXPLORE_META_LINK_CLASS}
              >
                <span>{websiteHost}</span>
                <AppIcon icon={ArrowUpRight01Icon} className="size-[13px] shrink-0 text-muted" />
              </a>
            ) : null}
          </div>

          {inlineKeyOpen && !isConnected ? (
            <form
              onSubmit={(e) => void handleInlineKeySubmit(e)}
              className="mt-4 flex flex-wrap items-center gap-2 sm:ml-[76px]"
            >
              <Input
                type="password"
                value={inlineApiKey}
                onChange={(e) => {
                  setInlineApiKey(e.target.value)
                  if (inlineKeyInvalid) setInlineKeyInvalid(false)
                }}
                placeholder={`Paste your ${name} API key`}
                aria-invalid={inlineKeyInvalid || undefined}
                className={cn(
                  "h-9 w-[280px] text-base pointer-fine:text-body",
                  inlineKeyInvalid && "border-danger shadow-field-invalid",
                )}
              />
              <button
                type="submit"
                disabled={!inlineApiKey.trim() || Boolean(inlineWorking)}
                className={PRIMARY_PILL_BUTTON_CLASS}
              >
                Save key
              </button>
              <button
                type="button"
                onClick={() => {
                  setInlineKeyOpen(false)
                  setConnectError(null)
                  setInlineKeyInvalid(false)
                }}
                className={SECONDARY_PILL_BUTTON_CLASS}
              >
                Cancel
              </button>
            </form>
          ) : null}

          {connectError ? (
            <div role="alert" className="mt-3 text-footnote text-primary sm:ml-[76px]">
              <p className="m-0">
                <span className="mr-1.5 inline-block size-2 rounded-full bg-fill-danger align-middle" />
                {connectError}
              </p>
              {oauthFailedFallback && !isComposioItem && !inlineKeyOpen && connectorUrl ? (
                <button
                  type="button"
                  onClick={() => {
                    setConnectError(null)
                    setOauthFailedFallback(false)
                    setInlineKeyOpen(true)
                  }}
                  className="mt-1.5 cursor-pointer border-0 bg-transparent p-0 text-footnote text-secondary underline decoration-[var(--yk-n-8)] underline-offset-[3px] hover:decoration-current hover:text-primary"
                >
                  Use an API key instead
                </button>
              ) : null}
            </div>
          ) : null}

          <SectionHeader
            title="Tools"
            count={totalToolCount}
            rightSlot={
              tools.length > 0 ? (
                <label className="flex h-8 w-[220px] items-center gap-2 rounded-pill bg-field px-2.5 text-muted">
                  <AppIcon icon={Search01Icon} className="size-[14px] shrink-0" />
                  <input
                    type="text"
                    value={toolSearch}
                    onChange={(e) => setToolSearch(e.target.value)}
                    placeholder="Find a tool"
                    aria-label="Find a tool"
                    className="w-full min-w-0 bg-transparent text-body text-primary outline-none placeholder:text-muted"
                  />
                </label>
              ) : undefined
            }
          />

          <ScrollBox maxHeightClass="max-h-[396px]">
            {filteredTools.length > 0 ? (
              filteredTools.map((toolName) => (
                <div
                  key={toolName}
                  className="flex h-10 items-center border-b border-hairline font-mono text-footnote text-primary last:border-b-0"
                >
                  {toolName}
                </div>
              ))
            ) : toolSearch.trim() ? (
              <p className="py-6 text-body text-muted">No tool matches “{toolSearch}”.</p>
            ) : null}
          </ScrollBox>
        </div>
      </div>

      <ConnectModal
        open={connectModal.open}
        onOpenChange={(open) => setConnectModal((prev) => ({ ...prev, open }))}
        managedHubs={managedHubs}
        initialMode={connectModal.mode}
        initialHubId={connectModal.hubId}
        initialName={connectModal.hubId ? (managedHubs.find((h) => h.id === connectModal.hubId)?.name ?? name) : name}
        initialSlug={slug}
        initialUrl={
          connectModal.hubId
            ? (managedHubs.find((h) => h.id === connectModal.hubId)?.endpointUrl ??
              managedHubs.find((h) => h.id === connectModal.hubId)?.urlPlaceholder ??
              "")
            : connectorUrl
        }
        initialAuth={authKind}
        initialSupportedAuths={supportedAuths}
        initialDocsUrl={websiteHref}
      />
    </div>
  )
}
