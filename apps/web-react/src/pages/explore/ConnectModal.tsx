import { ArrowLeft01Icon, ArrowUpRight01Icon, Globe02Icon, Key01Icon, Plug01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { type FormEvent, type ReactElement, useState } from "react"
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog"
import { Input } from "~/components/ui/controls"
import { toast } from "~/components/ui/toast"
import { cn } from "~/lib/utils"
import {
  type ManagedHubSpec,
  useMcpConnectOAuthMutation,
  useMcpUpsertMutation,
  useVaultSetMutation,
} from "~/state/queries"
import {
  ItemIcon,
  PRIMARY_PILL_BUTTON_CLASS,
  SECONDARY_PILL_BUTTON_CLASS,
  extractHost,
} from "./explore-shared"

export type ConnectModalMode = "oauth" | "headers" | "hub"
export type ConnectorAuth = "oauth" | "key" | "none"

export function toConnectorAuth(authMode?: string): ConnectorAuth {
  if (authMode === "headers" || authMode === "key") return "key"
  if (authMode === "none") return "none"
  return "oauth"
}

export interface ConnectModalProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly managedHubs?: readonly ManagedHubSpec[]
  readonly initialMode?: ConnectModalMode
  readonly initialHubId?: string
  readonly initialName?: string
  readonly initialSlug?: string
  readonly initialUrl?: string
  readonly initialAuth?: ConnectorAuth
  readonly initialDocsUrl?: string
}

export interface HubPreset {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly endpointUrl: string
  readonly docsUrl: string
  readonly docsLabel: string
  readonly authKind: "oauth-with-consumer-key" | "api-key"
  readonly keyHeader: string
  readonly keyPrefix: string
  readonly keyLabel: string
  readonly keyPlaceholder: string
}

const KNOWN_HUB_PRESETS: Readonly<Record<string, HubPreset>> = {
  composio: {
    id: "composio",
    name: "Composio",
    description: "Managed OAuth & 250+ app connectors via a single MCP endpoint.",
    endpointUrl: "https://connect.composio.dev/mcp",
    docsUrl: "https://docs.composio.dev",
    docsLabel: "docs.composio.dev",
    authKind: "oauth-with-consumer-key",
    keyHeader: "x-consumer-api-key",
    keyPrefix: "",
    keyLabel: "Consumer API key",
    keyPlaceholder: "Paste your Composio consumer API key",
  },
  monid: {
    id: "monid",
    name: "Monid",
    description: "Unified MCP hub for enterprise SaaS & workspace tools.",
    endpointUrl: "https://mcp.monid.ai/v1",
    docsUrl: "https://monid.ai",
    docsLabel: "monid.ai",
    authKind: "api-key",
    keyHeader: "Authorization",
    keyPrefix: "Bearer ",
    keyLabel: "API key",
    keyPlaceholder: "Paste your Monid API key",
  },
  flovia: {
    id: "flovia",
    name: "Flovia",
    description: "Managed connector hub with automatic token refresh.",
    endpointUrl: "https://api.flovia.dev/mcp",
    docsUrl: "https://flovia.dev",
    docsLabel: "flovia.dev",
    authKind: "api-key",
    keyHeader: "Authorization",
    keyPrefix: "Bearer ",
    keyLabel: "API key",
    keyPlaceholder: "Paste your Flovia API key",
  },
}

const DEFAULT_HUB_LIST: readonly HubPreset[] = [
  KNOWN_HUB_PRESETS.composio!,
  KNOWN_HUB_PRESETS.monid!,
  KNOWN_HUB_PRESETS.flovia!,
]

export function resolveHubPreset(hubId: string, managedHubs?: readonly ManagedHubSpec[]): HubPreset | null {
  const known = KNOWN_HUB_PRESETS[hubId.toLowerCase()]
  if (known) return known
  const spec = managedHubs?.find((h) => h.id === hubId)
  if (!spec) return null
  return {
    id: spec.id,
    name: spec.name,
    description: spec.description,
    endpointUrl: spec.urlPlaceholder.includes("...") ? "" : spec.urlPlaceholder,
    docsUrl: spec.docsUrl,
    docsLabel: extractHost(spec.docsUrl) ?? spec.docsUrl,
    authKind: spec.authMode === "oauth" ? "oauth-with-consumer-key" : "api-key",
    keyHeader: "Authorization",
    keyPrefix: "Bearer ",
    keyLabel: "API key",
    keyPlaceholder: `Paste your ${spec.name} API key`,
  }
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
  const trimmedName = serverName.trim()
  const trimmedUrl = endpointUrl.trim()
  const slug = trimmedName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 80)
  const suffix = shortHashHex(`${trimmedName}\0${trimmedUrl}`)
  return `MCP_${slug || "CUSTOM"}_${suffix}_API_KEY`
}

export function ConnectModal({ open, ...form }: ConnectModalProps): ReactElement {
  return (
    <Dialog open={open} onOpenChange={form.onOpenChange}>
      <DialogPopup className="max-h-[calc(100dvh-2rem)] max-w-[464px]">
        <ConnectModalForm {...form} />
      </DialogPopup>
    </Dialog>
  )
}

/** The dialog's contents mount each time it opens, so every field starts fresh. */
function ConnectModalForm({
  onOpenChange,
  managedHubs,
  initialMode = "oauth",
  initialHubId,
  initialName = "",
  initialSlug,
  initialUrl = "",
  initialAuth,
  initialDocsUrl,
}: Omit<ConnectModalProps, "open">): ReactElement {
  const [selectedHubId, setSelectedHubId] = useState<string | null>(initialHubId ?? null)
  const [customAuth, setCustomAuth] = useState<"oauth" | "headers" | "none">(
    initialAuth === "none" ? "none" : initialMode === "headers" || initialAuth === "key" ? "headers" : "oauth",
  )
  const [useConsumerKey, setUseConsumerKey] = useState(false)
  const [name, setName] = useState(initialName)
  const [url, setUrl] = useState(initialUrl)
  const [headerName, setHeaderName] = useState("Authorization")
  const [headerPrefix, setHeaderPrefix] = useState("Bearer ")
  const [secretValue, setSecretValue] = useState("")
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const connectOAuth = useMcpConnectOAuthMutation()
  const upsertMcp = useMcpUpsertMutation()
  const vaultSet = useVaultSetMutation()

  const hubChoices: readonly HubPreset[] =
    managedHubs && managedHubs.length > 0
      ? managedHubs
          .map((h) => resolveHubPreset(h.id, managedHubs))
          .filter((h): h is HubPreset => h !== null)
      : DEFAULT_HUB_LIST

  const activeHub = selectedHubId ? resolveHubPreset(selectedHubId, managedHubs) : null
  const isHubPicker = !activeHub && initialMode === "hub"
  const trimmedInitialUrl = initialUrl.trim()
  const isKnownConnector = !activeHub && !isHubPicker && trimmedInitialUrl.length > 0
  const knownConnectorAuth: ConnectorAuth =
    initialAuth ?? (initialMode === "headers" ? "key" : "oauth")
  const knownConnectorName = initialName.trim() || extractHost(trimmedInitialUrl) || "Connector"
  const knownConnectorSlug = initialSlug ?? knownConnectorName
  const knownConnectorHost = extractHost(trimmedInitialUrl)

  const isSubmitting = connectOAuth.isPending || upsertMcp.isPending || vaultSet.isPending

  const runOAuthConnect = async (serverName: string, endpointUrl: string) => {
    const res = await connectOAuth.mutateAsync({
      name: serverName,
      url: endpointUrl,
      callbackHost: window.location.origin,
    })
    if (res && typeof res === "object" && "authUrl" in res && typeof res.authUrl === "string" && res.authUrl) {
      window.open(res.authUrl, "_blank", "noopener,noreferrer")
      toast.info(`Continue OAuth sign-in for ${serverName} in the opened tab.`)
    } else {
      toast.success(`Connected ${serverName}`)
    }
    onOpenChange(false)
  }

  const runHeaderConnect = async ({
    serverName,
    endpointUrl,
    secret,
    header,
    prefix,
    description,
  }: {
    readonly serverName: string
    readonly endpointUrl: string
    readonly secret: string
    readonly header: string
    readonly prefix: string
    readonly description: string
  }) => {
    const headers: Record<string, string> = {}
    const trimmedSecret = secret.trim()
    if (trimmedSecret) {
      const secretKey = toSecretKeyName(serverName, endpointUrl)
      let origin = ""
      try {
        const parsed = new URL(endpointUrl)
        if (parsed.protocol === "https:") origin = parsed.origin
      } catch {
        origin = ""
      }
      await vaultSet.mutateAsync({
        name: secretKey,
        value: trimmedSecret,
        description,
        ...(origin ? { origin } : {}),
      })
      const keyHeader = header.trim() || "Authorization"
      headers[keyHeader] = `${prefix}${`{{secret:${secretKey}}}`}`
    }

    await upsertMcp.mutateAsync({
      name: serverName,
      url: endpointUrl,
      authMode: "headers",
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    })
    toast.success(`Connected ${serverName}`)
    onOpenChange(false)
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setErrorMessage(null)

    try {
      if (activeHub) {
        const endpointUrl = activeHub.endpointUrl || url.trim()
        if (!endpointUrl) {
          setErrorMessage("Enter a remote MCP endpoint URL.")
          return
        }

        if (activeHub.authKind === "oauth-with-consumer-key" && !useConsumerKey) {
          await runOAuthConnect(activeHub.name, endpointUrl)
          return
        }

        if (!secretValue.trim()) {
          setErrorMessage(`Enter your ${activeHub.name} ${activeHub.keyLabel.toLowerCase()}.`)
          return
        }

        await runHeaderConnect({
          serverName: activeHub.name,
          endpointUrl,
          secret: secretValue,
          header: activeHub.keyHeader,
          prefix: activeHub.keyPrefix,
          description: `${activeHub.keyLabel} for MCP connector ${activeHub.name}`,
        })
        return
      }

      if (isKnownConnector) {
        if (knownConnectorAuth === "oauth") {
          await runOAuthConnect(knownConnectorName, trimmedInitialUrl)
          return
        }

        if (knownConnectorAuth === "none") {
          await upsertMcp.mutateAsync({
            name: knownConnectorName,
            url: trimmedInitialUrl,
            authMode: "headers",
          })
          toast.success(`Connected ${knownConnectorName}`)
          onOpenChange(false)
          return
        }

        if (!secretValue.trim()) {
          setErrorMessage(`Enter your ${knownConnectorName} API key.`)
          return
        }

        await runHeaderConnect({
          serverName: knownConnectorName,
          endpointUrl: trimmedInitialUrl,
          secret: secretValue,
          header: "Authorization",
          prefix: "Bearer ",
          description: `API key for MCP connector ${knownConnectorName}`,
        })
        return
      }

      const resolvedName = name.trim()
      const resolvedUrl = url.trim()
      if (!resolvedName) {
        setErrorMessage("Enter a connector name.")
        return
      }
      if (!resolvedUrl) {
        setErrorMessage("Enter a remote MCP endpoint URL.")
        return
      }

      if (customAuth === "oauth") {
        await runOAuthConnect(resolvedName, resolvedUrl)
        return
      }

      if (customAuth === "none") {
        await upsertMcp.mutateAsync({
          name: resolvedName,
          url: resolvedUrl,
          authMode: "headers",
        })
        toast.success(`Connected ${resolvedName}`)
        onOpenChange(false)
        return
      }

      await runHeaderConnect({
        serverName: resolvedName,
        endpointUrl: resolvedUrl,
        secret: secretValue,
        header: headerName,
        prefix: headerPrefix,
        description: `API key for MCP connector ${resolvedName}`,
      })
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to connect MCP server.")
    }
  }

  const renderHeader = () => {
    if (activeHub) {
      return (
        <DialogHeader>
          {!initialHubId ? (
            <button
              type="button"
              onClick={() => {
                setSelectedHubId(null)
                setUseConsumerKey(false)
                setSecretValue("")
                setErrorMessage(null)
              }}
              className="mb-1 inline-flex w-fit cursor-pointer items-center gap-1.5 text-footnote text-secondary transition-colors duration-fast ease-out hover:text-primary"
            >
              <AppIcon icon={ArrowLeft01Icon} className="size-3.5" />
              <span>All connector hubs</span>
            </button>
          ) : null}
          <div className="flex items-center gap-3.5">
            <ItemIcon name={activeHub.name} slug={activeHub.id} kind="connector" size="lg" />
            <div className="min-w-0 flex-1">
              <DialogTitle className="font-title font-normal text-title">
                Connect {activeHub.name}
              </DialogTitle>
              <DialogDescription className="mt-0.5 text-footnote text-secondary">
                {activeHub.description}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
      )
    }

    if (isHubPicker) {
      return (
        <DialogHeader>
          <DialogTitle className="font-title font-normal text-title">
            Connect via hub
          </DialogTitle>
          <DialogDescription>
            Choose a managed connector hub to link multiple tools through one endpoint.
          </DialogDescription>
        </DialogHeader>
      )
    }

    if (isKnownConnector) {
      const description =
        knownConnectorAuth === "oauth"
          ? `Authorize Yuki to connect to ${knownConnectorHost ?? knownConnectorName} via OAuth.`
          : knownConnectorAuth === "key"
            ? `Add your API key to connect to ${knownConnectorHost ?? knownConnectorName}.`
            : `Connect directly to ${knownConnectorHost ?? knownConnectorName} with no sign-in required.`

      return (
        <DialogHeader>
          <div className="flex items-center gap-3.5">
            <ItemIcon
              name={knownConnectorName}
              slug={knownConnectorSlug}
              kind="connector"
              size="lg"
            />
            <div className="min-w-0 flex-1">
              <DialogTitle className="font-title font-normal text-title">
                Connect {knownConnectorName}
              </DialogTitle>
              <DialogDescription className="mt-0.5 text-footnote text-secondary">
                {description}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
      )
    }

    return (
      <DialogHeader>
        <DialogTitle className="font-title font-normal text-title">
          Connect remote MCP
        </DialogTitle>
        <DialogDescription>
          Connect a custom remote MCP server using OAuth (DCR), an API key, or no authentication.
        </DialogDescription>
      </DialogHeader>
    )
  }

  const submitLabel = (() => {
    if (isSubmitting) return "Connecting…"
    if (activeHub) {
      return activeHub.authKind === "oauth-with-consumer-key" && !useConsumerKey
        ? "Connect with OAuth"
        : "Connect"
    }
    if (isKnownConnector) {
      return knownConnectorAuth === "oauth" ? "Connect with OAuth" : "Connect"
    }
    return customAuth === "oauth" ? "Connect with OAuth" : "Connect"
  })()

  return (
    <>
      {renderHeader()}

      {isHubPicker ? (
        <>
          <DialogPanel className="space-y-2">
            {hubChoices.map((hub) => (
              <button
                key={hub.id}
                type="button"
                onClick={() => {
                  setSelectedHubId(hub.id)
                  setUseConsumerKey(false)
                  setSecretValue("")
                  setErrorMessage(null)
                }}
                className="flex w-full cursor-pointer items-center gap-3.5 rounded-[12px] bg-fill-ghost-hover px-3.5 py-3 text-left transition-colors duration-fast ease-out hover:bg-fill-ghost-selected"
              >
                <ItemIcon name={hub.name} slug={hub.id} kind="connector" size="md" />
                <div className="min-w-0 flex-1">
                  <div className="text-body text-primary">{hub.name}</div>
                  <div className="mt-0.5 truncate text-footnote text-secondary">
                    {hub.description}
                  </div>
                </div>
              </button>
            ))}
          </DialogPanel>
          <DialogFooter>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className={SECONDARY_PILL_BUTTON_CLASS}
            >
              Cancel
            </button>
          </DialogFooter>
        </>
      ) : (
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={(e) => void handleSubmit(e)}>
          <DialogPanel scrollFade={false} className="space-y-4">
            {activeHub ? (
              <>
                {activeHub.authKind === "oauth-with-consumer-key" && !useConsumerKey ? (
                  <div className="space-y-3">
                    <div className="rounded-[12px] bg-fill-ghost-hover px-3.5 py-3">
                      <div className="text-footnote text-secondary">MCP endpoint</div>
                      <div className="mt-1 break-all font-mono text-caption text-primary">
                        {activeHub.endpointUrl}
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => {
                          setUseConsumerKey(true)
                          setErrorMessage(null)
                        }}
                        className="cursor-pointer text-footnote text-secondary underline underline-offset-2 transition-colors duration-fast ease-out hover:text-primary"
                      >
                        Use consumer API key instead
                      </button>
                      <a
                        href={activeHub.docsUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-0.5 text-footnote text-secondary transition-colors duration-fast ease-out hover:text-primary"
                      >
                        <span>{activeHub.docsLabel}</span>
                        <AppIcon icon={ArrowUpRight01Icon} className="size-3.5" />
                      </a>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <div>
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <label
                          className="text-footnote text-secondary"
                          htmlFor="connect-hub-secret"
                        >
                          {activeHub.keyLabel}
                        </label>
                        <a
                          href={activeHub.docsUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-0.5 text-footnote text-tint-blue underline underline-offset-2"
                        >
                          <span>{activeHub.docsLabel}</span>
                          <AppIcon icon={ArrowUpRight01Icon} className="size-3" />
                        </a>
                      </div>
                      <Input
                        id="connect-hub-secret"
                        type="password"
                        autoFocus
                        value={secretValue}
                        onChange={(e) => setSecretValue(e.target.value)}
                        placeholder={activeHub.keyPlaceholder}
                        className="text-base pointer-fine:text-body"
                      />
                      <div className="mt-1.5 text-caption text-muted">
                        {activeHub.keyHeader === "Authorization"
                          ? "Stored encrypted in your Vault."
                          : `Sent via ${activeHub.keyHeader} and stored encrypted in your Vault.`}
                      </div>
                    </div>

                    {activeHub.authKind === "oauth-with-consumer-key" ? (
                      <button
                        type="button"
                        onClick={() => {
                          setUseConsumerKey(false)
                          setSecretValue("")
                          setErrorMessage(null)
                        }}
                        className="cursor-pointer text-footnote text-secondary underline underline-offset-2 transition-colors duration-fast ease-out hover:text-primary"
                      >
                        Use OAuth instead
                      </button>
                    ) : null}
                  </div>
                )}
              </>
            ) : isKnownConnector ? (
              <div className="space-y-3">
                <div className="rounded-[12px] bg-fill-ghost-hover px-3.5 py-3">
                  <div className="text-footnote text-secondary">MCP endpoint</div>
                  <div className="mt-1 break-all font-mono text-caption text-primary">
                    {trimmedInitialUrl}
                  </div>
                </div>

                {knownConnectorAuth === "key" ? (
                  <div>
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <label
                        className="text-footnote text-secondary"
                        htmlFor="connect-known-secret"
                      >
                        API key
                      </label>
                      {initialDocsUrl ? (
                        <a
                          href={initialDocsUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-0.5 text-footnote text-tint-blue underline underline-offset-2"
                        >
                          <span>{extractHost(initialDocsUrl) ?? "Docs"}</span>
                          <AppIcon icon={ArrowUpRight01Icon} className="size-3" />
                        </a>
                      ) : null}
                    </div>
                    <Input
                      id="connect-known-secret"
                      type="password"
                      autoFocus
                      value={secretValue}
                      onChange={(e) => setSecretValue(e.target.value)}
                      placeholder={`Paste your ${knownConnectorName} API key`}
                      className="text-base pointer-fine:text-body"
                    />
                    <div className="mt-1.5 text-caption text-muted">
                      Stored encrypted in your Vault.
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-3 rounded-[8px] bg-fill-ghost-hover p-0.5 text-footnote">
                  {(
                    [
                      { id: "oauth", label: "OAuth (DCR)", icon: Plug01Icon },
                      { id: "headers", label: "API Key", icon: Key01Icon },
                      { id: "none", label: "No auth", icon: Globe02Icon },
                    ] as const
                  ).map(({ id, label, icon: Icon }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => {
                        setCustomAuth(id)
                        setErrorMessage(null)
                      }}
                      className={cn(
                        "flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-[7px] text-footnote text-secondary transition-colors duration-fast ease-out hover:text-primary",
                        customAuth === id && "bg-fill-ghost-selected text-primary shadow-card-ring",
                      )}
                    >
                      <AppIcon icon={Icon} className="size-3.5" />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>

                <div className="space-y-3">
                  <div>
                    <label
                      className="mb-1.5 block text-footnote text-secondary"
                      htmlFor="connect-name"
                    >
                      Connector name
                    </label>
                    <Input
                      id="connect-name"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="e.g. Linear"
                      className="text-base pointer-fine:text-body"
                    />
                  </div>

                  <div>
                    <label
                      className="mb-1.5 block text-footnote text-secondary"
                      htmlFor="connect-url"
                    >
                      MCP endpoint URL
                    </label>
                    <Input
                      id="connect-url"
                      type="url"
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      placeholder="https://mcp.example.com/mcp"
                      className="text-base pointer-fine:text-body"
                    />
                  </div>

                  {customAuth === "headers" ? (
                    <div className="space-y-3 rounded-[12px] bg-fill-ghost-hover p-3">
                      <div className="text-caption text-secondary">
                        API key is stored encrypted in your Vault
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label
                            className="mb-1 block text-caption text-secondary"
                            htmlFor="connect-header-name"
                          >
                            Header name
                          </label>
                          <Input
                            id="connect-header-name"
                            value={headerName}
                            onChange={(e) => setHeaderName(e.target.value)}
                            placeholder="Authorization"
                            className="text-base pointer-fine:text-body"
                          />
                        </div>
                        <div>
                          <label
                            className="mb-1 block text-caption text-secondary"
                            htmlFor="connect-header-prefix"
                          >
                            Prefix
                          </label>
                          <Input
                            id="connect-header-prefix"
                            value={headerPrefix}
                            onChange={(e) => setHeaderPrefix(e.target.value)}
                            placeholder="Bearer "
                            className="text-base pointer-fine:text-body"
                          />
                        </div>
                      </div>
                      <div>
                        <label
                          className="mb-1 block text-caption text-secondary"
                          htmlFor="connect-secret"
                        >
                          Secret / API key
                        </label>
                        <Input
                          id="connect-secret"
                          type="password"
                          value={secretValue}
                          onChange={(e) => setSecretValue(e.target.value)}
                          placeholder="Paste key or token"
                          className="text-base pointer-fine:text-body"
                        />
                      </div>
                    </div>
                  ) : null}
                </div>
              </>
            )}

            {errorMessage ? (
              <div className="rounded-[8px] bg-danger px-3 py-2 text-footnote text-danger">
                {errorMessage}
              </div>
            ) : null}
          </DialogPanel>

          <DialogFooter>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className={SECONDARY_PILL_BUTTON_CLASS}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className={PRIMARY_PILL_BUTTON_CLASS}
            >
              {submitLabel}
            </button>
          </DialogFooter>
        </form>
      )}
    </>
  )
}
