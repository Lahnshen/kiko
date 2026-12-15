import { ArrowLeft01Icon, ArrowUpRight01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { type FormEvent, type ReactElement, useState } from "react"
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
import { toast } from "~/components/ui/toast"
import { callBackend } from "~/backend/calls"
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
  formatExploreError,
} from "./explore-shared"

export type ConnectModalMode = "oauth" | "headers" | "hub"
export type ConnectorAuth = "none" | "oauth" | "key" | "basic"

export function toConnectorAuth(authMode?: string): ConnectorAuth {
  if (authMode === "headers" || authMode === "key") return "key"
  if (authMode === "none") return "none"
  return "oauth"
}

const AUTH_ORDER: readonly ConnectorAuth[] = ["oauth", "key", "basic", "none"]

export function resolveSupportedAuths(
  authMode?: string,
  authSchemes?: readonly string[],
): readonly ConnectorAuth[] {
  if (authSchemes && authSchemes.length > 0) {
    const found = new Set<ConnectorAuth>()
    for (const raw of authSchemes) {
      const s = raw.trim().toUpperCase()
      if (s === "OAUTH2" || s === "OAUTH1" || s === "OAUTH") found.add("oauth")
      else if (s === "API_KEY" || s === "BEARER_TOKEN" || s === "HEADERS" || s === "KEY") found.add("key")
      else if (s === "BASIC" || s === "BASIC_WITH_JWT") found.add("basic")
      else if (s === "NO_AUTH" || s === "NONE") found.add("none")
    }
    if (found.size > 0) {
      return AUTH_ORDER.filter((a) => found.has(a))
    }
  }
  return [toConnectorAuth(authMode)]
}

const AUTH_LABELS: Readonly<Record<ConnectorAuth, string>> = {
  none: "None",
  oauth: "OAuth",
  key: "API key",
  basic: "Basic",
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
  readonly initialSupportedAuths?: readonly ConnectorAuth[]
  readonly initialKeyHeader?: string
  readonly initialKeyPrefix?: string
  readonly allowCustomHeaders?: boolean
  readonly initialDocsUrl?: string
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

function validateEndpointUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return "Enter an MCP endpoint URL."
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return "Enter a valid URL starting with https://."
  }
  const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1"
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    return "Endpoint URL must use https://."
  }
  if (!parsed.hostname || (!isLocal && !parsed.hostname.includes("."))) {
    return "Enter a valid public hostname."
  }
  return null
}

export function ConnectModal({ open, ...form }: ConnectModalProps): ReactElement {
  return (
    <Dialog open={open} onOpenChange={form.onOpenChange}>
      <DialogPopup className="max-h-[calc(100dvh-2rem)] max-w-[460px]">
        <ConnectModalForm {...form} />
      </DialogPopup>
    </Dialog>
  )
}

/** Mounted fresh each time the dialog opens. */
function ConnectModalForm({
  onOpenChange,
  managedHubs = [],
  initialMode = "oauth",
  initialHubId,
  initialName = "",
  initialSlug = "",
  initialUrl = "",
  initialAuth,
  initialSupportedAuths,
  initialKeyHeader,
  initialKeyPrefix,
  allowCustomHeaders = false,
  initialDocsUrl,
}: Omit<ConnectModalProps, "open">): ReactElement {
  const [selectedHubId, setSelectedHubId] = useState<string | null>(initialHubId ?? null)
  const [hubAuthChoice, setHubAuthChoice] = useState<"oauth" | "key">("oauth")
  const resolvedAuth: ConnectorAuth =
    initialAuth ?? initialSupportedAuths?.[0] ?? (initialMode === "headers" ? "key" : "oauth")
  const knownSupportedAuths: readonly ConnectorAuth[] =
    initialSupportedAuths && initialSupportedAuths.length > 0
      ? initialSupportedAuths
      : [resolvedAuth]
  const [signIn, setSignIn] = useState<ConnectorAuth>(
    knownSupportedAuths.includes(resolvedAuth) ? resolvedAuth : knownSupportedAuths[0]!,
  )
  const [oauthFallbackToKey, setOauthFallbackToKey] = useState(false)
  const [name, setName] = useState(initialName)
  const [url, setUrl] = useState(initialUrl)
  const [headerName, setHeaderName] = useState(initialKeyHeader ?? "Authorization")
  const [headerPrefix, setHeaderPrefix] = useState(
    initialKeyPrefix ?? ((initialKeyHeader ?? "Authorization").toLowerCase() === "authorization" ? "Bearer " : ""),
  )
  const [apiKey, setApiKey] = useState("")
  const [basicUser, setBasicUser] = useState("")
  const [basicPass, setBasicPass] = useState("")
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [keyInvalid, setKeyInvalid] = useState(false)

  const connectOAuth = useMcpConnectOAuthMutation()
  const upsertMcp = useMcpUpsertMutation()
  const vaultSet = useVaultSetMutation()

  const activeHub = selectedHubId
    ? managedHubs.find((h) => h.id.toLowerCase() === selectedHubId.toLowerCase()) ?? null
    : null
  const hubSupportsKey = Boolean(activeHub?.keyHeader)
  const hubSupportsOAuth = activeHub?.authMode === "oauth"
  const effectiveHubAuth: "oauth" | "key" =
    hubSupportsOAuth && hubSupportsKey
      ? hubAuthChoice
      : hubSupportsOAuth
        ? "oauth"
        : "key"
  const isHubPicker = !activeHub && initialMode === "hub" && managedHubs.length > 0
  const isKnownConnector = !activeHub && !isHubPicker && Boolean(initialUrl.trim())
  const isSubmitting = connectOAuth.isPending || upsertMcp.isPending || vaultSet.isPending

  const runOAuthConnect = async (serverName: string, endpointUrl: string) => {
    const res = await connectOAuth.mutateAsync({
      name: serverName,
      url: endpointUrl,
      callbackHost: window.location.origin,
    })
    if (res && typeof res === "object" && "authUrl" in res && typeof res.authUrl === "string" && res.authUrl) {
      window.open(res.authUrl, "_blank", "noopener,noreferrer")
      toast.info(`Continue sign-in for ${serverName} in the opened tab.`)
    } else {
      toast.success(`Connected ${serverName}`)
    }
    onOpenChange(false)
  }

  const runVerifiedHeaderConnect = async ({
    serverName,
    endpointUrl,
    secret,
    headerName: hdr,
    prefix,
    description,
  }: {
    readonly serverName: string
    readonly endpointUrl: string
    readonly secret: string
    readonly headerName: string
    readonly prefix: string
    readonly description: string
  }) => {
    const trimmedSecret = secret.trim()
    let secretKey: string | null = null
    const headers: Record<string, string> = {}
    if (trimmedSecret) {
      secretKey = toSecretKeyName(serverName, endpointUrl)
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
      headers[hdr.trim() || "Authorization"] = `${prefix}{{secret:${secretKey}}}`
    }
    try {
      await upsertMcp.mutateAsync({
        name: serverName,
        url: endpointUrl,
        authMode: "headers",
        headers,
        verify: true,
      })
      toast.success(`Connected ${serverName}`)
      onOpenChange(false)
    } catch (err) {
      // Never leave an orphaned secret in Vault when verification fails.
      if (secretKey) {
        await callBackend("vault.delete", { name: secretKey }).catch(() => undefined)
      }
      throw err
    }
  }

  const handleHubSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!activeHub) return
    setErrorMessage(null)
    setKeyInvalid(false)
    const endpoint = (activeHub.endpointUrl || activeHub.urlPlaceholder).trim()
    const urlError = validateEndpointUrl(endpoint)
    if (urlError) {
      setErrorMessage(urlError)
      return
    }
    try {
      if (effectiveHubAuth === "oauth") {
        await runOAuthConnect(activeHub.name, endpoint)
        return
      }
      if (!apiKey.trim()) {
        setKeyInvalid(true)
        setErrorMessage(`Paste your ${activeHub.keyLabel ?? "API key"} to continue.`)
        return
      }
      const trimmedKey = apiKey.trim()
      const headerName =
        activeHub.id === "composio" && trimmedKey.startsWith("ak_")
          ? "x-api-key"
          : (activeHub.keyHeader ?? "Authorization")
      await runVerifiedHeaderConnect({
        serverName: activeHub.name,
        endpointUrl: endpoint,
        secret: trimmedKey,
        headerName,
        prefix: activeHub.keyPrefix ?? "Bearer ",
        description: `${activeHub.keyLabel ?? "API key"} for ${activeHub.name}`,
      })
    } catch (err) {
      if (effectiveHubAuth !== "oauth") setKeyInvalid(true)
      setErrorMessage(formatExploreError(err, `Could not connect to ${activeHub.name}.`))
    }
  }

  const handleConnectorSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setErrorMessage(null)
    setKeyInvalid(false)
    const trimmedUrl = (isKnownConnector ? initialUrl : url).trim()
    const urlError = validateEndpointUrl(trimmedUrl)
    if (urlError) {
      setErrorMessage(urlError)
      return
    }
    const serverName =
      (isKnownConnector ? initialName : name).trim() ||
      extractHost(trimmedUrl) ||
      "Custom connector"
    const effectiveAuth = isKnownConnector
      ? knownSupportedAuths.length > 1 || oauthFallbackToKey
        ? signIn
        : knownSupportedAuths[0]!
      : signIn

    try {
      if (effectiveAuth === "oauth") {
        await runOAuthConnect(serverName, trimmedUrl)
        return
      }
      if (effectiveAuth === "none") {
        await upsertMcp.mutateAsync({
          name: serverName,
          url: trimmedUrl,
          authMode: "headers",
          headers: {},
          verify: true,
        })
        toast.success(`Connected ${serverName}`)
        onOpenChange(false)
        return
      }
      if (effectiveAuth === "key") {
        if (!apiKey.trim()) {
          setKeyInvalid(true)
          setErrorMessage("Enter an API key.")
          return
        }
        const useCustomHdr = !isKnownConnector || allowCustomHeaders
        const resolvedHeader = (useCustomHdr ? headerName : (initialKeyHeader ?? "Authorization")).trim() || "Authorization"
        const resolvedPrefix = useCustomHdr
          ? headerPrefix
          : (initialKeyPrefix ?? (resolvedHeader.toLowerCase() === "authorization" ? "Bearer " : ""))
        await runVerifiedHeaderConnect({
          serverName,
          endpointUrl: trimmedUrl,
          secret: apiKey,
          headerName: resolvedHeader,
          prefix: resolvedPrefix,
          description: `API key for ${serverName}`,
        })
        return
      }
      // Basic auth
      if (!basicUser.trim() || !basicPass.trim()) {
        setKeyInvalid(true)
        setErrorMessage("Enter both a username and password.")
        return
      }
      const encoded = btoa(`${basicUser.trim()}:${basicPass.trim()}`)
      await runVerifiedHeaderConnect({
        serverName,
        endpointUrl: trimmedUrl,
        secret: encoded,
        headerName: "Authorization",
        prefix: "Basic ",
        description: `Basic credentials for ${serverName}`,
      })
    } catch (err) {
      if (effectiveAuth === "key" || effectiveAuth === "basic") setKeyInvalid(true)
      if (isKnownConnector && effectiveAuth === "oauth" && !knownSupportedAuths.includes("key")) {
        setOauthFallbackToKey(true)
      }
      setErrorMessage(formatExploreError(err, `Could not connect to ${serverName}.`))
    }
  }

  if (isHubPicker) {
    return (
      <>
        <DialogHeader>
          <DialogTitle className="font-title text-title font-normal">Connect a hub</DialogTitle>
          <DialogDescription>
            Bring multiple apps into Yuki with a single sign-in.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-1">
          {managedHubs.map((hub) => (
            <button
              key={hub.id}
              type="button"
              onClick={() => {
                setSelectedHubId(hub.id)
                setHubAuthChoice(hub.authMode === "oauth" ? "oauth" : "key")
                setErrorMessage(null)
              }}
              className="-mx-2 flex w-[calc(100%+16px)] cursor-pointer items-center gap-3 rounded-panel px-2 py-2.5 text-left transition-colors duration-fast hover:bg-hover"
            >
              <ItemIcon name={hub.name} slug={hub.id} logoUrl={hub.logoUrl} kind="connector" size="sm" />
              <div className="min-w-0 flex-1">
                <div className="text-body text-primary">{hub.name}</div>
                <div className="truncate text-footnote text-muted">{hub.description}</div>
              </div>
              {hub.connected ? (
                <span className="text-footnote text-muted">Connected</span>
              ) : null}
            </button>
          ))}
        </DialogPanel>
        <DialogFooter>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className={SECONDARY_PILL_BUTTON_CLASS}
          >
            Close
          </button>
        </DialogFooter>
      </>
    )
  }

  if (activeHub) {
    return (
      <>
        <DialogHeader>
          <div className="flex items-center gap-3">
            <ItemIcon
              name={activeHub.name}
              slug={activeHub.id}
              logoUrl={activeHub.logoUrl}
              kind="connector"
              size="sm"
            />
            <div className="min-w-0">
              <DialogTitle className="font-title text-title font-normal">
                Connect {activeHub.name}
              </DialogTitle>
              <DialogDescription>{activeHub.description}</DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(e) => void handleHubSubmit(e)}
        >
          <DialogPanel className="space-y-4">
            {hubSupportsOAuth && hubSupportsKey ? (
              <div className="inline-flex w-fit self-start items-center rounded-pill bg-control p-0.5 text-footnote">
                <button
                  type="button"
                  onClick={() => {
                    setHubAuthChoice("oauth")
                    setErrorMessage(null)
                  }}
                  className={cn(
                    "h-7 cursor-pointer rounded-pill px-3 text-footnote transition-colors duration-fast",
                    effectiveHubAuth === "oauth"
                      ? "bg-selected text-primary"
                      : "text-secondary hover:text-primary",
                  )}
                >
                  OAuth
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setHubAuthChoice("key")
                    setErrorMessage(null)
                  }}
                  className={cn(
                    "h-7 cursor-pointer rounded-pill px-3 text-footnote transition-colors duration-fast",
                    effectiveHubAuth === "key"
                      ? "bg-selected text-primary"
                      : "text-secondary hover:text-primary",
                  )}
                >
                  API key
                </button>
              </div>
            ) : null}

            {effectiveHubAuth === "oauth" ? (
              <p className="m-0 text-body text-secondary">
                Sign in with {activeHub.name} in a new tab. Once connected, tools from{" "}
                {activeHub.name} are available right inside Yuki.
              </p>
            ) : (
              <div>
                <label
                  htmlFor="hub-api-key"
                  className="mb-1.5 block text-footnote text-secondary"
                >
                  {activeHub.keyLabel ?? "API key"}
                </label>
                <Input
                  id="hub-api-key"
                  type="password"
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value)
                    if (keyInvalid) setKeyInvalid(false)
                  }}
                  placeholder={`Paste your ${activeHub.keyLabel?.toLowerCase() ?? `${activeHub.name} key`}`}
                  aria-invalid={keyInvalid || undefined}
                  autoFocus
                  className={cn(
                    "h-9 text-base pointer-fine:text-body",
                    keyInvalid && "border-danger shadow-field-invalid",
                  )}
                />
                <p className="mt-2 mb-0 text-footnote text-muted">
                  Stored encrypted in your Vault.
                </p>
              </div>
            )}

            {activeHub.docsUrl ? (
              <a
                href={activeHub.docsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-footnote text-secondary hover:text-primary"
              >
                <span>{activeHub.name} docs</span>
                <AppIcon icon={ArrowUpRight01Icon} className="size-3.5" />
              </a>
            ) : null}

            {errorMessage ? (
              <p role="alert" className="m-0 text-footnote text-primary">
                <span className="mr-1.5 inline-block size-2 rounded-full bg-fill-danger align-middle" />
                {errorMessage}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter className="sm:items-center sm:justify-between">
            {initialMode === "hub" && !initialHubId ? (
              <button
                type="button"
                onClick={() => setSelectedHubId(null)}
                className="inline-flex cursor-pointer items-center gap-1.5 text-footnote text-secondary hover:text-primary"
              >
                <AppIcon icon={ArrowLeft01Icon} className="size-3.5" />
                <span>All hubs</span>
              </button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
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
                {isSubmitting
                  ? "Connecting…"
                  : effectiveHubAuth === "oauth"
                    ? `Sign in with ${activeHub.name}`
                    : `Connect ${activeHub.name}`}
              </button>
            </div>
          </DialogFooter>
        </form>
      </>
    )
  }

  if (isKnownConnector) {
    const displayName = initialName.trim() || extractHost(initialUrl) || "Connector"
    const host = extractHost(initialUrl)
    const activeKnownAuth: ConnectorAuth =
      knownSupportedAuths.length > 1 || oauthFallbackToKey ? signIn : knownSupportedAuths[0]!
    return (
      <>
        <DialogHeader>
          <div className="flex items-center gap-3">
            <ItemIcon
              name={displayName}
              slug={initialSlug || displayName}
              websiteUrl={initialUrl}
              kind="connector"
              size="sm"
            />
            <div className="min-w-0">
              <DialogTitle className="font-title text-title font-normal">
                Connect {displayName}
              </DialogTitle>
              {host ? <DialogDescription>{host}</DialogDescription> : null}
            </div>
          </div>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(e) => void handleConnectorSubmit(e)}
        >
          <DialogPanel className="space-y-4">
            {knownSupportedAuths.length > 1 ? (
              <div>
                <div className="mb-1.5 text-footnote text-secondary">Sign-in</div>
                <div className="inline-flex items-center rounded-pill bg-field p-0.5">
                  {knownSupportedAuths.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => {
                        setSignIn(opt)
                        setErrorMessage(null)
                        setKeyInvalid(false)
                      }}
                      className={cn(
                        "h-7 cursor-pointer rounded-pill px-3 text-footnote transition-colors duration-fast ease-out",
                        activeKnownAuth === opt
                          ? "bg-selected text-primary"
                          : "text-secondary hover:text-primary",
                      )}
                    >
                      {AUTH_LABELS[opt]}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {activeKnownAuth === "oauth" ? (
              <p className="m-0 text-body text-secondary">
                Sign in with {displayName} in a new tab. Yuki connects and loads its tools
                automatically.
              </p>
            ) : activeKnownAuth === "none" ? (
              <p className="m-0 text-body text-secondary">
                {displayName} doesn’t require sign-in. Connect to verify the server and load its
                tools.
              </p>
            ) : activeKnownAuth === "key" ? (
              <div className="space-y-3">
                {allowCustomHeaders ? (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label htmlFor="known-mcp-header" className="mb-1.5 block text-footnote text-secondary">
                        Header name
                      </label>
                      <Input
                        id="known-mcp-header"
                        value={headerName}
                        onChange={(e) => {
                          const next = e.target.value
                          setHeaderName(next)
                          if (next.trim().toLowerCase() === "authorization" && headerPrefix === "") {
                            setHeaderPrefix("Bearer ")
                          } else if (next.trim().toLowerCase() !== "authorization" && headerPrefix === "Bearer ") {
                            setHeaderPrefix("")
                          }
                        }}
                        placeholder="Authorization"
                        className="h-9 text-base pointer-fine:text-body"
                      />
                    </div>
                    <div>
                      <label htmlFor="known-mcp-prefix" className="mb-1.5 block text-footnote text-secondary">
                        Prefix
                      </label>
                      <Input
                        id="known-mcp-prefix"
                        value={headerPrefix}
                        onChange={(e) => setHeaderPrefix(e.target.value)}
                        placeholder="Bearer "
                        className="h-9 text-base pointer-fine:text-body"
                      />
                    </div>
                  </div>
                ) : null}
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label htmlFor="known-mcp-key" className="block text-footnote text-secondary">
                      API key
                    </label>
                    {initialDocsUrl ? (
                      <a
                        href={initialDocsUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-footnote text-secondary hover:text-primary"
                      >
                        <span>Docs</span>
                        <AppIcon icon={ArrowUpRight01Icon} className="size-3.5" />
                      </a>
                    ) : null}
                  </div>
                  <Input
                    id="known-mcp-key"
                    type="password"
                    value={apiKey}
                    onChange={(e) => {
                      setApiKey(e.target.value)
                      if (keyInvalid) setKeyInvalid(false)
                    }}
                    placeholder={`Paste your ${displayName} API key`}
                    aria-invalid={keyInvalid || undefined}
                    autoFocus
                    className={cn(
                      "h-9 text-base pointer-fine:text-body",
                      keyInvalid && "border-danger shadow-field-invalid",
                    )}
                  />
                  <p className="mt-2 mb-0 text-footnote text-muted">
                    Keys are stored encrypted in your Vault.
                  </p>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="known-mcp-user" className="mb-1.5 block text-footnote text-secondary">
                    Username
                  </label>
                  <Input
                    id="known-mcp-user"
                    value={basicUser}
                    onChange={(e) => {
                      setBasicUser(e.target.value)
                      if (keyInvalid) setKeyInvalid(false)
                    }}
                    autoFocus
                    className={cn(
                      "h-9 text-base pointer-fine:text-body",
                      keyInvalid && "border-danger shadow-field-invalid",
                    )}
                  />
                </div>
                <div>
                  <label htmlFor="known-mcp-pass" className="mb-1.5 block text-footnote text-secondary">
                    Password
                  </label>
                  <Input
                    id="known-mcp-pass"
                    type="password"
                    value={basicPass}
                    onChange={(e) => {
                      setBasicPass(e.target.value)
                      if (keyInvalid) setKeyInvalid(false)
                    }}
                    className={cn(
                      "h-9 text-base pointer-fine:text-body",
                      keyInvalid && "border-danger shadow-field-invalid",
                    )}
                  />
                </div>
              </div>
            )}

            {errorMessage ? (
              <div role="alert" className="space-y-1.5 text-footnote text-primary">
                <p className="m-0">
                  <span className="mr-1.5 inline-block size-2 rounded-full bg-fill-danger align-middle" />
                  {errorMessage}
                </p>
                {oauthFallbackToKey && activeKnownAuth === "oauth" ? (
                  <button
                    type="button"
                    onClick={() => {
                      setSignIn("key")
                      setErrorMessage(null)
                      setKeyInvalid(false)
                    }}
                    className="cursor-pointer border-0 bg-transparent p-0 text-footnote text-secondary underline decoration-[var(--yk-n-8)] underline-offset-[3px] hover:text-primary"
                  >
                    Use an API key instead
                  </button>
                ) : null}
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
              disabled={isSubmitting || (activeKnownAuth === "key" && !apiKey.trim())}
              className={PRIMARY_PILL_BUTTON_CLASS}
            >
              {isSubmitting
                ? "Connecting…"
                : activeKnownAuth === "oauth"
                  ? `Sign in with ${displayName}`
                  : `Connect ${displayName}`}
            </button>
          </DialogFooter>
        </form>
      </>
    )
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="font-title text-title font-normal">
          Add a custom connector
        </DialogTitle>
        <DialogDescription>
          Bring any remote MCP server. Yuki verifies the endpoint and lists its tools.
        </DialogDescription>
      </DialogHeader>
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(e) => void handleConnectorSubmit(e)}
      >
        <DialogPanel className="space-y-4">
          <div>
            <label htmlFor="custom-mcp-name" className="mb-1.5 block text-footnote text-secondary">
              Name
            </label>
            <Input
              id="custom-mcp-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Linear"
              className="h-9 text-base pointer-fine:text-body"
            />
          </div>

          <div>
            <label htmlFor="custom-mcp-url" className="mb-1.5 block text-footnote text-secondary">
              MCP endpoint URL
            </label>
            <Input
              id="custom-mcp-url"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value)
                if (errorMessage) setErrorMessage(null)
              }}
              placeholder="https://mcp.example.com/mcp"
              className="h-9 text-base pointer-fine:text-body"
            />
          </div>

          <div>
            <div className="mb-1.5 text-footnote text-secondary">Sign-in</div>
            <div className="inline-flex items-center rounded-pill bg-field p-0.5">
              {(
                [
                  { id: "none", label: "None" },
                  { id: "oauth", label: "OAuth" },
                  { id: "key", label: "API key" },
                  { id: "basic", label: "Basic" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setSignIn(opt.id)
                    setErrorMessage(null)
                    setKeyInvalid(false)
                  }}
                  className={cn(
                    "h-7 cursor-pointer rounded-pill px-3 text-footnote transition-colors duration-fast ease-out",
                    signIn === opt.id
                      ? "bg-selected text-primary"
                      : "text-secondary hover:text-primary",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {signIn === "key" ? (
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="custom-mcp-header" className="mb-1.5 block text-footnote text-secondary">
                    Header name
                  </label>
                  <Input
                    id="custom-mcp-header"
                    value={headerName}
                    onChange={(e) => {
                      const next = e.target.value
                      setHeaderName(next)
                      if (next.trim().toLowerCase() === "authorization" && headerPrefix === "") {
                        setHeaderPrefix("Bearer ")
                      } else if (next.trim().toLowerCase() !== "authorization" && headerPrefix === "Bearer ") {
                        setHeaderPrefix("")
                      }
                    }}
                    placeholder="Authorization"
                    className="h-9 text-base pointer-fine:text-body"
                  />
                </div>
                <div>
                  <label htmlFor="custom-mcp-prefix" className="mb-1.5 block text-footnote text-secondary">
                    Prefix
                  </label>
                  <Input
                    id="custom-mcp-prefix"
                    value={headerPrefix}
                    onChange={(e) => setHeaderPrefix(e.target.value)}
                    placeholder="Bearer "
                    className="h-9 text-base pointer-fine:text-body"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="custom-mcp-key" className="mb-1.5 block text-footnote text-secondary">
                  API key
                </label>
                <Input
                  id="custom-mcp-key"
                  type="password"
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value)
                    if (keyInvalid) setKeyInvalid(false)
                  }}
                  placeholder="Paste your API key"
                  aria-invalid={keyInvalid || undefined}
                  className={cn(
                    "h-9 text-base pointer-fine:text-body",
                    keyInvalid && "border-danger shadow-field-invalid",
                  )}
                />
              </div>
            </div>
          ) : null}

          {signIn === "basic" ? (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="custom-mcp-user"
                  className="mb-1.5 block text-footnote text-secondary"
                >
                  Username
                </label>
                <Input
                  id="custom-mcp-user"
                  value={basicUser}
                  onChange={(e) => {
                    setBasicUser(e.target.value)
                    if (keyInvalid) setKeyInvalid(false)
                  }}
                  className={cn(
                    "h-9 text-base pointer-fine:text-body",
                    keyInvalid && "border-danger shadow-field-invalid",
                  )}
                />
              </div>
              <div>
                <label
                  htmlFor="custom-mcp-pass"
                  className="mb-1.5 block text-footnote text-secondary"
                >
                  Password
                </label>
                <Input
                  id="custom-mcp-pass"
                  type="password"
                  value={basicPass}
                  onChange={(e) => {
                    setBasicPass(e.target.value)
                    if (keyInvalid) setKeyInvalid(false)
                  }}
                  className={cn(
                    "h-9 text-base pointer-fine:text-body",
                    keyInvalid && "border-danger shadow-field-invalid",
                  )}
                />
              </div>
            </div>
          ) : null}

          {signIn === "key" || signIn === "basic" || initialDocsUrl ? (
            <p className="m-0 text-footnote text-muted">
              {signIn === "key" || signIn === "basic" ? "Keys are stored encrypted in your Vault." : null}
              {initialDocsUrl ? (
                <>
                  {signIn === "key" || signIn === "basic" ? " " : null}
                  <a
                    href={initialDocsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-secondary underline decoration-[var(--yk-n-8)] underline-offset-[3px] hover:text-primary"
                  >
                    Connector docs
                  </a>
                </>
              ) : null}
            </p>
          ) : null}

          {errorMessage ? (
            <p role="alert" className="m-0 text-footnote text-primary">
              <span className="mr-1.5 inline-block size-2 rounded-full bg-fill-danger align-middle" />
              {errorMessage}
            </p>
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
            disabled={isSubmitting || !url.trim()}
            className={PRIMARY_PILL_BUTTON_CLASS}
          >
            {isSubmitting ? "Connecting…" : "Connect"}
          </button>
        </DialogFooter>
      </form>
    </>
  )
}
