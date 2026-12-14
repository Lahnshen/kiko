import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  Copy01Icon,
  LinkSquare02Icon,
  PlusSignIcon,
  RefreshIcon,
  Search01Icon,
} from "@hugeicons/core-free-icons"
import { useNavigate, useParams } from "@tanstack/react-router"
import { KIKO_ROUTES, MAIN_THREAD_ID } from "@kiko/protocol"
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from "react"
import { Input } from "~/components/ui/controls"
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "~/components/ui/menu"
import { toast } from "~/components/ui/toast"
import { AppIcon, MoreDotsIcon } from "~/components/ui/huge-icon"
import { callBackend } from "~/backend/calls"
import { cn } from "~/lib/utils"
import { sendMessage } from "~/state/app-store"
import {
  type CatalogItem,
  type ManagedHubSpec,
  useCatalogExploreQuery,
  useCatalogToolsQuery,
  useComposioToolkitMutation,
  useMcpConnectOAuthMutation,
  useMcpDeleteMutation,
  useMcpReconnectMutation,
  useMcpServersQuery,
  useMcpToolsQuery,
  useMcpUpsertMutation,
  useVaultSetMutation,
} from "~/state/queries"
import {
  ConnectModal,
  type ConnectModalMode,
  resolveSupportedAuths,
} from "./ConnectModal"
import {
  COMPOSIO_CONNECT_MCP_URL,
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
  extractHost,
  formatExploreError,
  isComposioCatalogItem,
  isMcpServerConnected,
  resolveItemBadge,
} from "./explore-shared"
import { NO_ITEMS } from "~/lib/no-items"

const COMPOSIO_DASHBOARD_URL = "https://connect.composio.dev"

interface ToolEntry {
  readonly name: string
  readonly description: string
  readonly readOnly: boolean
}

function inferReadOnly(name: string, slug?: string): boolean {
  const text = `${name} ${slug ?? ""}`
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
  if (
    /\b(delete|remove|trash|purge|revoke|destroy|clear|cancel|drop|create|add|insert|send|post|append|upload|reply|draft|compose|invite|publish|schedule|submit|start|run|execute|update|edit|modify|patch|set|move|archive|restore|mark|assign|rename|toggle|enable|disable|replace|configure|write|merge|close)\b/.test(
      text,
    )
  ) {
    return false
  }
  return /\b(get|list|fetch|search|find|read|query|retrieve|lookup|check|count|show|describe|inspect|download|export|view|info|status)\b/.test(
    text,
  )
}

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

interface SourceOption {
  readonly id: string // "direct" or hub id
  readonly kind: "direct" | "hub"
  readonly label: string
  readonly hub?: ManagedHubSpec
  readonly connected: boolean
}

export function ConnectorDetailPage(): ReactElement {
  const navigate = useNavigate()
  const params = useParams({ strict: false }) as { readonly id?: string }
  const rawId = params.id ?? ""

  const [toolSearch, setToolSearch] = useState("")
  const [toolFilter, setToolFilter] = useState<"all" | "read" | "write">("all")
  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null)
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
  const [composioAccounts, setComposioAccounts] = useState<
    readonly { readonly id: string; readonly label?: string }[]
  >(NO_ITEMS)
  const [toolkitConnectedOverride, setToolkitConnectedOverride] = useState<boolean | null>(null)

  const exploreQuery = useCatalogExploreQuery({})
  const mcpQuery = useMcpServersQuery()
  const connectOAuth = useMcpConnectOAuthMutation()
  const upsertMcp = useMcpUpsertMutation()
  const vaultSet = useVaultSetMutation()
  const reconnectMcp = useMcpReconnectMutation()
  const deleteMcp = useMcpDeleteMutation()
  const composioToolkit = useComposioToolkitMutation()

  const managedHubs = exploreQuery.data?.managedHubs ?? NO_ITEMS
  const allItems = exploreQuery.data?.items ?? NO_ITEMS

  const catalogItem = useMemo<CatalogItem | undefined>(() => {
    const lower = rawId.toLowerCase()
    return allItems.find(
      (i) =>
        i.kind === "connector" &&
        (i.id === rawId ||
          i.slug.toLowerCase() === lower ||
          i.name.toLowerCase() === lower),
    )
  }, [allItems, rawId])

  const embeddedPluginConnector = useMemo(() => {
    if (catalogItem) return undefined
    const lower = rawId.toLowerCase()
    for (const item of allItems) {
      if (item.kind !== "plugin" || !item.connectors) continue
      const match = item.connectors.find((c) => c.name.toLowerCase() === lower)
      if (match) return { connector: match, pluginName: item.name }
    }
    return undefined
  }, [allItems, catalogItem, rawId])

  const directServer = useMemo(() => {
    const servers = mcpQuery.data ?? []
    const lowerRawId = rawId.toLowerCase()
    const itemUrl = (catalogItem?.connectorUrl ?? embeddedPluginConnector?.connector.url)
      ?.trim()
      .replace(/\/+$/, "")
      .toLowerCase()
    return servers.find(
      (s) =>
        s.id === rawId ||
        `mcp:${s.id}` === rawId ||
        s.name.toLowerCase() === lowerRawId ||
        (catalogItem && s.name.toLowerCase() === catalogItem.name.toLowerCase()) ||
        (itemUrl &&
          itemUrl !== COMPOSIO_CONNECT_MCP_URL &&
          s.url.trim().replace(/\/+$/, "").toLowerCase() === itemUrl),
    )
  }, [mcpQuery.data, rawId, catalogItem, embeddedPluginConnector])

  const composioHubServer = useMemo(
    () =>
      (mcpQuery.data ?? []).find((s) =>
        s.url.trim().replace(/\/+$/, "").toLowerCase().startsWith("https://connect.composio.dev"),
      ),
    [mcpQuery.data],
  )

  const isComposioItem = Boolean(
    catalogItem && isComposioCatalogItem(catalogItem),
  ) || rawId.startsWith("composio:")
  const composioSlug = isComposioItem
    ? (catalogItem?.slug ?? rawId.replace(/^composio:/, ""))
    : ""

  const composioHubConnected = isMcpServerConnected(composioHubServer)
  const directConnected = isMcpServerConnected(directServer)
  const isConnected =
    toolkitConnectedOverride ??
    (isComposioItem ? Boolean(composioHubConnected && catalogItem?.connected) : directConnected)

  // Poll Composio toolkit status once when hub is connected so accounts & live state stay accurate.
  const runComposioToolkit = composioToolkit.mutateAsync
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- hydrate live Composio toolkit accounts when viewing an app
  useEffect(() => {
    if (!isComposioItem || !composioSlug || !composioHubConnected) return
    let active = true
    void runComposioToolkit({ slug: composioSlug, action: "status" })
      .then((res) => {
        if (!active) return
        setToolkitConnectedOverride(res.connected)
        if (res.accounts && res.accounts.length > 0) setComposioAccounts(res.accounts)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [isComposioItem, composioSlug, composioHubConnected, runComposioToolkit])

  const name =
    catalogItem?.name ?? directServer?.name ?? embeddedPluginConnector?.connector.name ?? rawId
  const slug =
    catalogItem?.slug ?? directServer?.name ?? embeddedPluginConnector?.connector.name ?? rawId
  const composioHubName = managedHubs.find((h) => h.id === "composio")?.name ?? "Composio"
  const activeWorking =
    (isConnected && inlineWorking?.startsWith("Waiting")) ||
    (composioHubConnected && inlineWorking === `Waiting for ${composioHubName}`)
      ? null
      : inlineWorking

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- window focus/visibility listeners re-check Composio OAuth status after external tab returns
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
          if (res.accounts && res.accounts.length > 0) setComposioAccounts(res.accounts)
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
    catalogItem?.description ||
    embeddedPluginConnector?.connector.description ||
    (directServer ? `MCP endpoint at ${extractHost(directServer.url) ?? directServer.url}.` : "")
  const connectorUrl =
    catalogItem?.connectorUrl ??
    directServer?.url ??
    embeddedPluginConnector?.connector.url ??
    ""
  const rawAuthMode =
    catalogItem?.authMode ??
    directServer?.authMode ??
    embeddedPluginConnector?.connector.authMode
  const supportedAuths = useMemo(
    () => resolveSupportedAuths(rawAuthMode, catalogItem?.authSchemes),
    [rawAuthMode, catalogItem?.authSchemes],
  )
  const authKind = supportedAuths[0] ?? "oauth"

  const sourceOptions = useMemo<readonly SourceOption[]>(() => {
    const out: SourceOption[] = []
    if (!isComposioItem && (connectorUrl || directServer)) {
      out.push({
        id: "direct",
        kind: "direct",
        label: extractHost(connectorUrl) || name,
        connected: directConnected,
      })
    }
    if (isComposioItem) {
      const composioHub = managedHubs.find((h) => h.id === "composio")
      out.push({
        id: "composio",
        kind: "hub",
        label: composioHub?.name ?? "Composio",
        ...(composioHub ? { hub: composioHub } : {}),
        connected: composioHubConnected,
      })
    }
    if (out.length === 0) {
      out.push({
        id: "direct",
        kind: "direct",
        label: name,
        connected: directConnected,
      })
    }
    return out
  }, [isComposioItem, connectorUrl, directServer, name, directConnected, managedHubs, composioHubConnected])

  const activeSource = useMemo(() => {
    if (selectedSourceId) {
      const found = sourceOptions.find((s) => s.id === selectedSourceId)
      if (found) return found
    }
    return sourceOptions.find((s) => s.connected) ?? sourceOptions[0]!
  }, [selectedSourceId, sourceOptions])

  const supportsDirectDualAuth =
    activeSource.kind === "direct" &&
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

  const tools = useMemo<readonly ToolEntry[]>(() => {
    if (liveToolsQuery.data && liveToolsQuery.data.length > 0) {
      return liveToolsQuery.data.map((t) => ({
        name: t.name,
        description: t.description || "MCP tool",
        readOnly: t.readOnly ?? inferReadOnly(t.name),
      }))
    }
    if (catalogToolsQuery.data && catalogToolsQuery.data.length > 0) {
      return catalogToolsQuery.data.map((t) => ({
        name: t.slug || t.name,
        description: t.description || t.name,
        readOnly: t.readOnly ?? inferReadOnly(t.name, t.slug),
      }))
    }
    if (catalogItem?.tools && catalogItem.tools.length > 0) {
      return catalogItem.tools.map((t) => ({
        name: t,
        description: "",
        readOnly: inferReadOnly(t),
      }))
    }
    return NO_ITEMS
  }, [liveToolsQuery.data, catalogToolsQuery.data, catalogItem?.tools])

  const readToolsCount = useMemo(() => tools.filter((t) => t.readOnly).length, [tools])
  const writeToolsCount = tools.length - readToolsCount

  const filteredTools = useMemo(() => {
    const q = toolSearch.trim().toLowerCase()
    return tools.filter((t) => {
      if (toolFilter === "read" && !t.readOnly) return false
      if (toolFilter === "write" && t.readOnly) return false
      if (q && !`${t.name} ${t.description}`.toLowerCase().includes(q)) return false
      return true
    })
  }, [tools, toolFilter, toolSearch])

  const groupedTools = useMemo(() => {
    const reads = filteredTools.filter((t) => t.readOnly)
    const writes = filteredTools.filter((t) => !t.readOnly)
    return { reads, writes }
  }, [filteredTools])

  const tryPrompts = useMemo<readonly string[]>(() => {
    if (catalogItem?.tryPrompts && catalogItem.tryPrompts.length > 0) {
      return catalogItem.tryPrompts
    }
    return NO_ITEMS
  }, [catalogItem?.tryPrompts])

  const relatedPlugins = useMemo(
    () =>
      allItems.filter(
        (item) =>
          item.kind === "plugin" &&
          item.connectors?.some(
            (c) =>
              c.name.toLowerCase() === name.toLowerCase() ||
              c.name.toLowerCase() === slug.toLowerCase(),
          ),
      ),
    [allItems, name, slug],
  )

  const badge = resolveItemBadge(
    {
      kind: "connector",
      id: catalogItem?.id ?? rawId,
      name,
      connectorUrl,
      verified: catalogItem?.verified,
      official: catalogItem?.official,
    },
    managedHubs,
    activeSource.kind === "hub" ? activeSource.id : null,
  )

  const primaryButtonLabel = useMemo(() => {
    if (activeSource.kind === "hub") {
      return activeSource.connected ? "Turn on" : `Connect ${activeSource.label}`
    }
    if (authKind === "key" || authKind === "none" || authKind === "basic") return `Connect ${name}`
    return `Sign in with ${name}`
  }, [activeSource, authKind, name])

  const handlePrimaryConnect = async () => {
    setConnectError(null)
    if (activeSource.kind === "hub") {
      if (!activeSource.connected) {
        const hub = activeSource.hub
        const hubEndpoint = (hub?.endpointUrl ?? hub?.urlPlaceholder ?? "").trim()
        if (hub && hub.authMode === "oauth" && hubEndpoint) {
          setInlineWorking(`Waiting for ${hub.name}`)
          try {
            const res = await connectOAuth.mutateAsync({
              name: hub.name,
              url: hubEndpoint,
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
              toast.info(`Continue sign-in for ${hub.name} in the opened tab.`)
            } else {
              setInlineWorking(null)
              toast.success(`Connected ${hub.name}`)
            }
          } catch (err) {
            setInlineWorking(null)
            setConnectError(formatExploreError(err, `Could not connect ${hub.name}.`))
          }
          return
        }
        setConnectModal({ open: true, mode: "hub", hubId: activeSource.id })
        return
      }
      if (activeSource.id === "composio" && composioSlug) {
        setInlineWorking("Connecting")
        try {
          const res = await runComposioToolkit({ slug: composioSlug, action: "connect" })
          if (res.connected) {
            setToolkitConnectedOverride(true)
            if (res.accounts) setComposioAccounts(res.accounts)
            toast.success(`${name} connected`)
          } else if (res.redirectUrl) {
            window.open(res.redirectUrl, "_blank", "noopener,noreferrer")
            setInlineWorking(`Waiting for ${name}`)
            return
          } else {
            setConnectError(res.message ?? `Could not connect ${name} through ${activeSource.label}.`)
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

    setInlineWorking(`Waiting for ${name}`)
    setOauthFailedFallback(false)
    try {
      const res = await connectOAuth.mutateAsync({
        name,
        url: connectorUrl,
        callbackHost: window.location.origin,
      })
      if (res && typeof res === "object" && "authUrl" in res && typeof res.authUrl === "string" && res.authUrl) {
        window.open(res.authUrl, "_blank", "noopener,noreferrer")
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
      await upsertMcp.mutateAsync({
        name,
        url: connectorUrl,
        authMode: "headers",
        headers: { Authorization: `Bearer {{secret:${secretKey}}}` },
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

  const handleCheckConnection = async () => {
    if (isComposioItem && composioSlug) {
      try {
        const res = await runComposioToolkit({ slug: composioSlug, action: "status" })
        setToolkitConnectedOverride(res.connected)
        toast.success(res.connected ? `${name} connection is healthy` : `${name} needs sign-in`)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Connection check failed")
      }
      return
    }
    if (!directServer) return
    try {
      await reconnectMcp.mutateAsync({
        idOrName: directServer.name,
        callbackHost: window.location.origin,
      })
      toast.success(`${name} connection checked`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Connection check failed")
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

  const handleCopyUrl = async () => {
    if (!connectorUrl) return
    try {
      await navigator.clipboard.writeText(connectorUrl)
      toast.success("Copied connector URL")
    } catch {
      toast.error("Could not copy URL")
    }
  }

  if (exploreQuery.isLoading && mcpQuery.isLoading && !catalogItem && !directServer) {
    return <ExploreDetailSkeleton kind="connector" sectionLabel="Apps" />
  }

  const signInDescription = (() => {
    if (activeSource.kind === "hub") {
      const schemes = catalogItem?.authSchemes ?? NO_ITEMS
      if (schemes.length > 0) {
        if (schemes.every((s) => s === "NO_AUTH" || s === "NONE")) {
          return `No sign-in via ${activeSource.label}`
        }
        const hasOAuth = schemes.some((s) => s === "OAUTH2" || s === "OAUTH1")
        const hasKey = schemes.some(
          (s) => s === "API_KEY" || s === "BEARER_TOKEN" || s === "BASIC",
        )
        if (hasOAuth && hasKey) return `OAuth or API key via ${activeSource.label}`
        if (hasOAuth) return `OAuth via ${activeSource.label}`
        if (hasKey) return `API key via ${activeSource.label}`
      }
      return `Through ${activeSource.label}`
    }
    if (!rawAuthMode && !catalogItem?.authSchemes?.length) return "Not configured"
    if (supportsDirectDualAuth) return "OAuth or API key"
    if (authKind === "basic") return "Username and password, kept in your Vault"
    if (authKind === "key") return "API key, kept in your Vault"
    if (authKind === "none") return "No sign-in required"
    return "OAuth"
  })()

  const accounts =
    isComposioItem && composioAccounts.length > 0
      ? composioAccounts.map((a, idx) => ({
          id: a.id,
          label: a.label || a.id,
          isDefault: idx === 0,
        }))
      : NO_ITEMS

  const showSourceSection = activeSource.kind === "hub" || sourceOptions.length > 1
  const sourceOriginLabel =
    catalogItem?.sourceLabel ||
    (embeddedPluginConnector ? `${embeddedPluginConnector.pluginName} plugin` : null) ||
    (directServer ? "Custom connector" : null)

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
          {/* Header */}
          <header className="flex flex-wrap items-center gap-5">
            <ItemIcon
              name={name}
              slug={slug}
              kind="connector"
              logoUrl={catalogItem?.logoUrl}
              websiteUrl={catalogItem?.websiteUrl ?? connectorUrl}
              size="lg"
              badge={badge}
            />

            <div className="min-w-0 flex-1">
              <h1 className="m-0 font-title text-display font-normal text-primary">{name}</h1>
              <p className="mt-1 mb-0 truncate text-base text-secondary">{description}</p>
            </div>

            <div className="flex shrink-0 items-center gap-3">
              {activeWorking ? (
                <div className="flex items-center gap-3">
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
                </div>
              ) : isConnected ? (
                <>
                  <span className="text-footnote text-muted">Connected</span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigate({ to: "/" })
                      void sendMessage(MAIN_THREAD_ID, `Help me with ${name}.`)
                    }}
                    className={SECONDARY_PILL_BUTTON_CLASS}
                  >
                    Start a chat
                  </button>
                  <Menu>
                    <MenuTrigger className={ICON_BUTTON_CLASS} aria-label="Connector options">
                      <MoreDotsIcon size={17} />
                    </MenuTrigger>
                    <MenuContent align="end" width="content">
                      <MenuItem onClick={() => void handleCheckConnection()}>
                        <AppIcon icon={RefreshIcon} className="size-4 text-secondary" />
                        <span>Check the connection</span>
                      </MenuItem>
                      {isComposioItem && composioSlug ? (
                        <MenuItem
                          onClick={() => {
                            setInlineWorking(`Waiting for ${name}`)
                            void runComposioToolkit({ slug: composioSlug, action: "reconnect" })
                              .then((res) => {
                                if (res.redirectUrl) {
                                  window.open(res.redirectUrl, "_blank", "noopener,noreferrer")
                                } else {
                                  setInlineWorking(null)
                                  setToolkitConnectedOverride(res.connected)
                                  toast.success(res.connected ? `Reconnected ${name}` : (res.message ?? `Checked ${name}`))
                                }
                              })
                              .catch((err) => {
                                setInlineWorking(null)
                                toast.error(formatExploreError(err, `Failed to reconnect ${name}`))
                              })
                          }}
                        >
                          <AppIcon icon={RefreshIcon} className="size-4 text-secondary" />
                          <span>Reconnect {name}</span>
                        </MenuItem>
                      ) : null}
                      {connectorUrl && activeSource.kind === "direct" ? (
                        <MenuItem onClick={() => void handleCopyUrl()}>
                          <AppIcon icon={Copy01Icon} className="size-4 text-secondary" />
                          <span>Copy connector URL</span>
                        </MenuItem>
                      ) : null}
                      {activeSource.kind === "hub" ? (
                        <MenuItem
                          onClick={() =>
                            window.open(
                              activeSource.hub?.docsUrl ?? COMPOSIO_DASHBOARD_URL,
                              "_blank",
                              "noopener,noreferrer",
                            )
                          }
                        >
                          <AppIcon icon={LinkSquare02Icon} className="size-4 text-secondary" />
                          <span>Manage and revoke in {activeSource.label}</span>
                        </MenuItem>
                      ) : null}
                      <MenuSeparator />
                      <MenuItem onClick={() => void handleDisconnect()}>
                        <AppIcon icon={Cancel01Icon} className="size-4 text-danger" />
                        <span className="text-primary">Disconnect</span>
                      </MenuItem>
                    </MenuContent>
                  </Menu>
                </>
              ) : (
                <>
                  {supportsDirectDualAuth && !inlineKeyOpen ? (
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
                    {primaryButtonLabel}
                  </button>
                </>
              )}
            </div>
          </header>

          {/* Inline API key entry & error surface in the header area */}
          {inlineKeyOpen && !isConnected ? (
            <form
              onSubmit={(e) => void handleInlineKeySubmit(e)}
              className="mt-4 flex flex-wrap items-center gap-2 pl-[84px]"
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
            <div role="alert" className="mt-3 pl-[84px] text-footnote text-primary">
              <p className="m-0">
                <span className="mr-1.5 inline-block size-2 rounded-full bg-fill-danger align-middle" />
                {connectError}
              </p>
              {oauthFailedFallback && activeSource.kind === "direct" && !inlineKeyOpen && connectorUrl ? (
                <button
                  type="button"
                  onClick={() => {
                    setConnectError(null)
                    setOauthFailedFallback(false)
                    setInlineKeyOpen(true)
                  }}
                  className="mt-1.5 cursor-pointer border-0 bg-transparent p-0 text-footnote text-secondary underline decoration-[var(--yk-n-8)] underline-offset-[3px] hover:text-primary"
                >
                  Use an API key instead
                </button>
              ) : null}
            </div>
          ) : null}

          {/* Two-column body */}
          <div className="mt-10 grid grid-cols-1 gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,1fr)_280px]">
            {/* Main column */}
            <div className="min-w-0">
              {/* Tools section */}
              <section>
                <div className="mb-2.5 flex flex-wrap items-center gap-2">
                  <h2 className="m-0 text-footnote font-normal text-muted">Tools</h2>
                  <span className="text-footnote text-muted tabular-nums">
                    {tools.length || catalogItem?.toolCount || 0}
                  </span>

                  <div className="flex-1" />

                  {tools.length > 6 ? (
                    <label className="flex h-7 w-40 items-center gap-1.5 rounded-pill bg-field px-2 text-muted focus-within:shadow-[0_0_0_1px_var(--yk-n-8)]">
                      <AppIcon icon={Search01Icon} className="size-3.5 shrink-0 text-muted" />
                      <input
                        type="text"
                        value={toolSearch}
                        onChange={(e) => setToolSearch(e.target.value)}
                        placeholder="Find a tool"
                        aria-label="Find a tool"
                        className="w-full min-w-0 bg-transparent text-base pointer-fine:text-footnote text-primary outline-none placeholder:text-muted"
                      />
                    </label>
                  ) : null}

                  {tools.length > 0 ? (
                    <div className="inline-flex items-center rounded-pill bg-field p-0.5 text-caption">
                      {(
                        [
                          { id: "all", label: "All" },
                          { id: "read", label: `Read ${readToolsCount}` },
                          { id: "write", label: `Write ${writeToolsCount}` },
                        ] as const
                      ).map((seg) => (
                        <button
                          key={seg.id}
                          type="button"
                          onClick={() => setToolFilter(seg.id)}
                          className={cn(
                            "h-6 cursor-pointer rounded-pill px-2.5 text-caption transition-colors duration-fast ease-out",
                            toolFilter === seg.id
                              ? "bg-selected text-primary"
                              : "text-secondary hover:text-primary",
                          )}
                        >
                          {seg.label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                {tools.length === 0 ? (
                  <p className="py-3 text-body text-muted">
                    {isConnected
                      ? "No tools reported by this connector yet."
                      : "Yuki checks the live tool list when you connect."}
                  </p>
                ) : filteredTools.length === 0 ? (
                  <p className="py-4 text-body text-muted">No tool matches “{toolSearch}”.</p>
                ) : (
                  <div className={cn(tools.length > 8 && "yk-tools-fade")}>
                    {groupedTools.reads.length > 0 ? (
                      <div>
                        <div className="sticky top-0 z-10 flex items-center gap-2 bg-canvas py-2 text-caption text-muted">
                          <span>Reads and searches</span>
                          <span className="tabular-nums">{groupedTools.reads.length}</span>
                        </div>
                        {groupedTools.reads.map((tool) => (
                          <div
                            key={tool.name}
                            className="flex items-baseline gap-4 py-[7px] text-body"
                          >
                            <code className="w-[200px] shrink-0 truncate font-mono text-footnote text-secondary">
                              {tool.name}
                            </code>
                            <span className="min-w-0 flex-1 text-primary">
                              {tool.description || "Read tool"}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {groupedTools.writes.length > 0 ? (
                      <div>
                        <div className="sticky top-0 z-10 flex items-center gap-2 bg-canvas py-2 text-caption text-muted">
                          <span>Changes things, asks first</span>
                          <span className="tabular-nums">{groupedTools.writes.length}</span>
                        </div>
                        {groupedTools.writes.map((tool) => (
                          <div
                            key={tool.name}
                            className="flex items-baseline gap-4 py-[7px] text-body"
                          >
                            <code className="w-[200px] shrink-0 truncate font-mono text-footnote text-secondary">
                              {tool.name}
                            </code>
                            <span className="min-w-0 flex-1 text-primary">
                              {tool.description || "Write tool"}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                )}

                {!isConnected && tools.length > 0 ? (
                  <p className="mt-2 mb-0 text-footnote text-muted">
                    From the catalog. Yuki checks the live list when you connect.
                  </p>
                ) : null}
              </section>

              {/* Try it (only when upstream provides real prompts) */}
              {tryPrompts.length > 0 ? (
                <section className="mt-9">
                  <h2 className="m-0 mb-2 text-footnote font-normal text-muted">Try it</h2>
                  <div className="space-y-0.5">
                    {tryPrompts.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        disabled={!isConnected}
                        onClick={() => {
                          void navigate({ to: "/" })
                          void sendMessage(MAIN_THREAD_ID, prompt)
                        }}
                        className={cn(
                          "-mx-2.5 flex w-[calc(100%+20px)] items-center justify-between gap-3 rounded-panel px-2.5 py-[9px] text-left text-body transition-colors duration-fast ease-out",
                          isConnected
                            ? "cursor-pointer text-primary hover:bg-hover active:bg-pressed"
                            : "pointer-events-none text-muted",
                        )}
                      >
                        <span className="min-w-0 flex-1">{prompt}</span>
                        <AppIcon icon={ArrowUpRight01Icon} className="size-[15px] shrink-0 text-muted" />
                      </button>
                    ))}
                  </div>
                </section>
              ) : null}

              {/* In these plugins */}
              {relatedPlugins.length > 0 ? (
                <section className="mt-9">
                  <h2 className="m-0 mb-2 text-footnote font-normal text-muted">In these plugins</h2>
                  <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
                    {relatedPlugins.map((plugin) => (
                      <ExploreRow
                        key={plugin.id}
                        compact
                        tile={
                          <ItemIcon
                            name={plugin.name}
                            slug={plugin.slug}
                            kind="plugin"
                            logoUrl={plugin.logoUrl}
                            size="sm"
                            badge={resolveItemBadge(plugin, managedHubs)}
                          />
                        }
                        name={plugin.name}
                        subtitle={plugin.description || "Plugin"}
                        onClick={() =>
                          void navigate({ to: KIKO_ROUTES.explorePlugin(plugin.slug) as never })
                        }
                      />
                    ))}
                  </div>
                </section>
              ) : null}
            </div>

            {/* Side column (280px) */}
            <aside className="min-w-0 space-y-8">
              {/* Connect through / Connected through (only for hubs or multi-source apps) */}
              {showSourceSection ? (
                <section>
                  <h2 className="m-0 mb-2 text-footnote font-normal text-muted">
                    {isConnected
                      ? "Connected through"
                      : sourceOptions.length > 1
                        ? "Connect through"
                        : "Comes from"}
                  </h2>
                  <div className="space-y-1">
                    {sourceOptions.map((opt) => {
                      const selected = activeSource.id === opt.id
                      const sub = isConnected && selected
                        ? "Connected"
                        : opt.kind === "direct"
                          ? catalogItem?.official
                            ? `Official ${name} MCP endpoint.`
                            : "Direct MCP connection."
                          : opt.connected
                            ? `Connected to ${opt.label}.`
                            : `Connect ${opt.label} first.`
                      const showRadio = !isConnected && sourceOptions.length > 1
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            if (!isConnected) setSelectedSourceId(opt.id)
                          }}
                          className={cn(
                            "-mx-2.5 flex w-[calc(100%+20px)] items-start gap-3 rounded-panel px-2.5 py-2 text-left transition-colors duration-fast ease-out",
                            !isConnected && sourceOptions.length > 1 && "cursor-pointer hover:bg-hover",
                          )}
                        >
                          {opt.kind === "direct" ? (
                            <ItemIcon
                              name={name}
                              slug={slug}
                              logoUrl={catalogItem?.logoUrl}
                              websiteUrl={catalogItem?.websiteUrl ?? connectorUrl}
                              kind="connector"
                              size="sm"
                              className="size-7 rounded-modal"
                            />
                          ) : (
                            <ItemIcon
                              name={opt.label}
                              slug={opt.id}
                              logoUrl={opt.hub?.logoUrl}
                              kind="connector"
                              size="sm"
                              className="size-7 rounded-modal"
                            />
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="block text-body text-primary">{opt.label}</span>
                            <span className="mt-0.5 block text-footnote text-muted">{sub}</span>
                          </span>
                          {showRadio ? (
                            <span
                              aria-hidden="true"
                              className={cn(
                                "mt-1 size-4 shrink-0 rounded-full transition-shadow duration-fast",
                                selected
                                  ? "shadow-[inset_0_0_0_5px_var(--yk-text-primary)]"
                                  : "shadow-[inset_0_0_0_1.5px_var(--yk-n-8)]",
                              )}
                            />
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                </section>
              ) : null}

              {/* Accounts (only when Composio actually reports live connected accounts) */}
              {isComposioItem && isConnected && accounts.length > 0 ? (
                <section>
                  <h2 className="m-0 mb-2 text-footnote font-normal text-muted">Accounts</h2>
                  <div className="space-y-1">
                    {accounts.map((acc) => (
                      <div key={acc.id} className="flex h-8 items-center gap-2.5 text-body">
                        <span className="grid size-[22px] shrink-0 place-items-center rounded-full bg-control text-caption text-primary">
                          {(acc.label.charAt(0) || "A").toUpperCase()}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-primary">{acc.label}</span>
                        {acc.isDefault ? (
                          <span className="text-caption text-muted">Default</span>
                        ) : null}
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() =>
                        window.open(COMPOSIO_DASHBOARD_URL, "_blank", "noopener,noreferrer")
                      }
                      className="flex h-8 cursor-pointer items-center gap-2 text-body text-secondary transition-colors duration-fast hover:text-primary"
                    >
                      <AppIcon icon={PlusSignIcon} className="size-3.5" />
                      <span>Manage accounts in Composio</span>
                    </button>
                  </div>
                </section>
              ) : null}

              {/* Details & access */}
              <section>
                <h2 className="m-0 mb-2.5 text-footnote font-normal text-muted">
                  Details
                </h2>
                <dl className="m-0 grid grid-cols-[88px_1fr] gap-y-2 text-body">
                  {sourceOriginLabel ? (
                    <>
                      <dt className="text-muted">Source</dt>
                      <dd className="m-0 truncate text-primary">{sourceOriginLabel}</dd>
                    </>
                  ) : null}
                  {connectorUrl && activeSource.kind === "direct" ? (
                    <>
                      <dt className="text-muted">Endpoint</dt>
                      <dd className="m-0 truncate font-mono text-footnote text-primary" title={connectorUrl}>
                        {extractHost(connectorUrl) ?? connectorUrl}
                      </dd>
                    </>
                  ) : null}
                  <dt className="text-muted">Sign-in</dt>
                  <dd className="m-0 text-primary">{signInDescription}</dd>
                  {catalogItem?.categories[0] ? (
                    <>
                      <dt className="text-muted">Category</dt>
                      <dd className="m-0 text-primary">{catalogItem.categories[0]}</dd>
                    </>
                  ) : null}
                </dl>

                {catalogItem?.websiteUrl || catalogItem?.docsUrl || catalogItem?.privacyUrl ? (
                  <div className="mt-3.5 flex flex-col gap-1.5">
                    {catalogItem.websiteUrl || catalogItem.docsUrl ? (
                      <a
                        href={catalogItem.websiteUrl ?? catalogItem.docsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-body text-secondary transition-colors duration-fast hover:text-primary"
                      >
                        <span>Developer website</span>
                        <AppIcon icon={ArrowUpRight01Icon} className="size-3.5 text-muted" />
                      </a>
                    ) : null}
                    {catalogItem.privacyUrl ? (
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

      <ConnectModal
        open={connectModal.open}
        onOpenChange={(open) => setConnectModal((prev) => ({ ...prev, open }))}
        managedHubs={managedHubs}
        initialMode={connectModal.mode}
        initialHubId={connectModal.hubId}
        initialName={connectModal.hubId ? activeSource.label : name}
        initialSlug={slug}
        initialUrl={
          connectModal.hubId
            ? (activeSource.hub?.endpointUrl ?? activeSource.hub?.urlPlaceholder ?? "")
            : connectorUrl
        }
        initialAuth={authKind}
        initialSupportedAuths={supportedAuths}
        initialDocsUrl={catalogItem?.docsUrl ?? catalogItem?.websiteUrl}
      />
    </div>
  )
}
