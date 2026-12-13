import {
  Key01Icon,
  LinkSquare02Icon,
  MinusSignIcon,
  Plug01Icon,
  SecurityCheckIcon,
  Tick02Icon,
  ViewIcon,
  ViewOffIcon,
} from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react"
import type { OrchestrationV2TurnItem } from "@kiko/client/contracts/index"
import { WorkLogRow } from "~/components/chat/TimelineWorkLog"
import { Button, buttonClass } from "~/components/ui/button"
import { callBackend } from "~/backend/calls"
import { cn } from "~/lib/utils"
import { answerAsk } from "~/state/app-store"

export type OAuthRequestItem = Extract<OrchestrationV2TurnItem, { type: "oauth_request" }>

export interface OAuthConnectCardProps {
  readonly sessionId: string
  readonly item: OAuthRequestItem
}

const receiptLabel = (item: OAuthRequestItem): string => {
  if (item.oauthStatus === "connected") {
    return typeof item.toolCount === "number" && item.toolCount > 0
      ? `Connected · ${item.toolCount} ${item.toolCount === 1 ? "tool" : "tools"}`
      : "Connected"
  }
  return item.oauthStatus === "declined" ? "Cancelled" : "Connection ended"
}

function parseSafeHttpUrl(raw: string | undefined): { readonly href: string; readonly host: string; readonly origin: string } | null {
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return { href: parsed.href, host: parsed.host, origin: parsed.origin }
    }
    return null
  } catch {
    return null
  }
}

export const OAuthConnectCard = memo(function OAuthConnectCard({
  sessionId,
  item,
}: OAuthConnectCardProps) {
  const startedPendingRef = useRef(item.oauthStatus === "pending")

  if (item.oauthStatus !== "pending") {
    return <OAuthReceipt item={item} enter={startedPendingRef.current} />
  }

  return <PendingOAuthCard sessionId={sessionId} item={item} />
})

function OAuthReceipt({
  item,
  enter,
}: {
  readonly item: OAuthRequestItem
  readonly enter: boolean
}) {
  return (
    <div className={cn(enter && "transition-opacity duration-snap ease-out starting:opacity-0")}>
      <WorkLogRow
        itemType={item.type}
        icon={
          item.oauthStatus === "connected" ? (
            <AppIcon icon={Tick02Icon} className="size-3.5 text-secondary" aria-hidden="true" />
          ) : (
            <AppIcon icon={MinusSignIcon} className="size-3.5 text-secondary" aria-hidden="true" />
          )
        }
        label={
          <span className="flex min-w-0 text-body text-secondary">
            <span className="min-w-0 truncate">{item.serverName}</span>
            <span className="shrink-0">&nbsp;· {receiptLabel(item)}</span>
          </span>
        }
      />
    </div>
  )
}

function PendingOAuthCard({
  sessionId,
  item,
}: {
  readonly sessionId: string
  readonly item: OAuthRequestItem
}) {
  const inputId = useId()
  const errorId = useId()
  const [mode, setMode] = useState<"oauth" | "key" | "composio">(item.authMode)
  const [launched, setLaunched] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [apiKey, setApiKey] = useState("")
  const [revealed, setRevealed] = useState(false)
  const [headerName, setHeaderName] = useState(item.headerName ?? "Authorization")
  const [headerPrefix, setHeaderPrefix] = useState(item.headerPrefix ?? "Bearer ")
  const [showHeaderOpts, setShowHeaderOpts] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inFlightRef = useRef(false)
  const fieldRef = useRef<HTMLInputElement | null>(null)

  const serverLink = useMemo(() => parseSafeHttpUrl(item.serverUrl), [item.serverUrl])
  const authLink = useMemo(() => parseSafeHttpUrl(item.authUrl), [item.authUrl])

  const decline = useCallback(() => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setSubmitting(true)
    setError(null)
    void answerAsk(sessionId, "declined")
      .catch(() => setError("Couldn’t cancel the connection. Try again."))
      .finally(() => {
        inFlightRef.current = false
        setSubmitting(false)
      })
  }, [sessionId])

  const confirmConnected = useCallback(async () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setSubmitting(true)
    setError(null)
    try {
      if (mode === "composio" && item.toolkitSlug) {
        const status = await callBackend("mcp.composioToolkit", {
          slug: item.toolkitSlug,
          action: "status",
        })
        if (!status.connected) {
          setError("Authorization isn’t complete yet. Finish sign-in in the opened tab, then try again.")
          return
        }
      }
      await answerAsk(sessionId, "connected")
    } catch {
      setError("Couldn’t verify connection yet. Try again.")
    } finally {
      inFlightRef.current = false
      setSubmitting(false)
    }
  }, [item.toolkitSlug, mode, sessionId])

  // Auto-detect Composio OAuth completion when the user switches back from the OAuth tab.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- subscribes to external window focus events after opening the Composio OAuth popup so authorization auto-completes on return
  useEffect(() => {
    if (!launched || mode !== "composio" || !item.toolkitSlug) return
    const slug = item.toolkitSlug
    const onFocus = () => {
      if (inFlightRef.current) return
      void callBackend("mcp.composioToolkit", { slug, action: "status" })
        .then((res) => {
          if (res.connected && !inFlightRef.current) {
            inFlightRef.current = true
            return answerAsk(sessionId, "connected").finally(() => {
              inFlightRef.current = false
            })
          }
          return undefined
        })
        .catch(() => undefined)
    }
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [item.toolkitSlug, launched, mode, sessionId])

  const startOAuth = async () => {
    if (inFlightRef.current) return
    setError(null)
    if (authLink) {
      window.open(authLink.href, "_blank", "noopener,noreferrer")
      setLaunched(true)
      return
    }
    if (mode === "composio") {
      if (!item.toolkitSlug) {
        setError("Missing Composio toolkit identifier.")
        return
      }
      inFlightRef.current = true
      setSubmitting(true)
      try {
        const res = await callBackend("mcp.composioToolkit", {
          slug: item.toolkitSlug,
          action: "connect",
        })
        if (res.connected) {
          await answerAsk(sessionId, "connected")
          return
        }
        const link = parseSafeHttpUrl(res.redirectUrl ?? res.manageUrl)
        if (link) {
          window.open(link.href, "_blank", "noopener,noreferrer")
          setLaunched(true)
        } else {
          setError(res.message ?? "Composio did not provide an authorization URL.")
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to start Composio authorization.")
      } finally {
        inFlightRef.current = false
        setSubmitting(false)
      }
      return
    }
    if (!item.serverUrl) {
      setError("Missing server URL for OAuth.")
      return
    }
    inFlightRef.current = true
    setSubmitting(true)
    try {
      const res = (await callBackend("mcp.connectOAuth", {
        name: item.serverName,
        url: item.serverUrl,
        callbackHost: window.location.origin,
      })) as { readonly authUrl?: string; readonly state?: string } | null
      const url = parseSafeHttpUrl(res?.authUrl)
      if (url) {
        window.open(url.href, "_blank", "noopener,noreferrer")
        setLaunched(true)
      } else if (res?.state === "connected") {
        await answerAsk(sessionId, "connected")
      } else {
        setError("Server did not return an OAuth sign-in URL. Try pasting an API key instead.")
        setMode("key")
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "OAuth sign-in failed. Try using an API key.")
    } finally {
      inFlightRef.current = false
      setSubmitting(false)
    }
  }

  const saveApiKey = async () => {
    const typed = apiKey.trim()
    if (inFlightRef.current || !typed) return
    inFlightRef.current = true
    setSubmitting(true)
    setError(null)
    setApiKey("")
    try {
      const vaultName = item.vaultName || `MCP_${item.serverName.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`
      const origin = serverLink?.origin.startsWith("https://") ? serverLink.origin : ""
      await callBackend("vault.set", {
        name: vaultName,
        value: typed,
        description: `API key for MCP server ${item.serverName}`,
        scopes: "",
        origin,
      })
      const keyHeader = headerName.trim() || "Authorization"
      await callBackend("mcp.upsert", {
        name: item.serverName,
        url: item.serverUrl,
        authMode: "headers",
        headers: { [keyHeader]: `${headerPrefix}{{secret:${vaultName}}}` },
      })
      await answerAsk(sessionId, "connected")
    } catch {
      setApiKey(typed)
      setError("Couldn’t save API key and connect. Try again.")
    } finally {
      inFlightRef.current = false
      setSubmitting(false)
    }
  }

  const handleKeySubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    void saveApiKey()
  }

  return (
    <div
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface-panel p-4"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-fill-ghost-hover text-primary">
          <AppIcon icon={mode === "key" ? Key01Icon : Plug01Icon} className="size-4" aria-hidden="true" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-body font-medium text-primary wrap-anywhere">
            Connect {item.serverName}
          </span>
          {serverLink ? (
            <span className="font-mono text-caption text-secondary wrap-anywhere">
              {serverLink.host}
            </span>
          ) : null}
          {item.reason ? (
            <p className="mt-0.5 text-body text-secondary wrap-anywhere" dir="auto">
              {item.reason}
            </p>
          ) : null}
        </div>
      </div>

      {mode === "key" ? (
        <form className="flex min-w-0 flex-col gap-2.5" autoComplete="off" onSubmit={handleKeySubmit}>
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-7 min-w-0 flex-1 items-center rounded-md bg-line-strong ps-2.5 pe-1 focus-within:ring-1 focus-within:ring-strong">
              <input
                ref={fieldRef}
                id={inputId}
                type={revealed ? "text" : "password"}
                value={apiKey}
                disabled={submitting}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="off"
                spellCheck={false}
                data-1p-ignore=""
                data-lpignore="true"
                data-bwignore=""
                placeholder={`Paste ${item.serverName} API key`}
                aria-invalid={error !== null ? "true" : undefined}
                aria-describedby={error !== null ? errorId : undefined}
                onChange={(event) => {
                  setApiKey(event.currentTarget.value)
                  if (error !== null) setError(null)
                }}
                className="w-full min-w-0 bg-transparent font-mono text-base pointer-fine:text-body text-primary outline-none placeholder:text-secondary disabled:pointer-events-none disabled:opacity-disabled"
              />
              <button
                type="button"
                disabled={submitting}
                aria-label={revealed ? "Hide API key" : "Show API key"}
                aria-pressed={revealed}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setRevealed((prev) => !prev)}
                className={buttonClass("ghost", "icon-xs", "shrink-0")}
              >
                <AppIcon icon={revealed ? ViewOffIcon : ViewIcon} className="size-3.5" aria-hidden="true" />
              </button>
            </div>
            <Button type="submit" disabled={submitting || !apiKey.trim()}>
              {submitting ? "Connecting…" : "Save & Connect"}
            </Button>
          </div>

          {showHeaderOpts ? (
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={headerName}
                onChange={(e) => setHeaderName(e.currentTarget.value)}
                placeholder="Authorization"
                aria-label="Header name"
                className="h-7 rounded-md bg-line-strong px-2 font-mono text-caption text-primary outline-none"
              />
              <input
                type="text"
                value={headerPrefix}
                onChange={(e) => setHeaderPrefix(e.currentTarget.value)}
                placeholder="Bearer "
                aria-label="Header prefix"
                className="h-7 rounded-md bg-line-strong px-2 font-mono text-caption text-primary outline-none"
              />
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-secondary">
            <span className="flex items-center gap-1.5">
              <AppIcon icon={SecurityCheckIcon} className="size-3.5 shrink-0" aria-hidden="true" />
              <span>
                {serverLink?.origin.startsWith("https://")
                  ? `Encrypted in Vault, locked to ${serverLink.origin}.`
                  : "Encrypted in your Vault."}
              </span>
            </span>
            <div className="flex items-center gap-2 ms-auto">
              <button
                type="button"
                onClick={() => setShowHeaderOpts((v) => !v)}
                className="cursor-pointer underline underline-offset-2 hover:text-primary"
              >
                {showHeaderOpts ? "Hide header" : `${headerName}`}
              </button>
              {item.authMode !== "composio" ? (
                <button
                  type="button"
                  onClick={() => {
                    setMode("oauth")
                    setError(null)
                  }}
                  className="cursor-pointer underline underline-offset-2 hover:text-primary"
                >
                  Use OAuth
                </button>
              ) : null}
              <Button type="button" size="xs" variant="ghost-muted" disabled={submitting} onClick={decline}>
                Cancel
              </Button>
            </div>
          </div>
        </form>
      ) : (
        <div className="flex min-w-0 flex-col gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" disabled={submitting} onClick={() => void startOAuth()}>
              {submitting
                ? "Starting…"
                : launched
                  ? "Re-open authorization"
                  : mode === "composio"
                    ? `Authorize ${item.serverName}`
                    : `Authorize & Connect`}
              <AppIcon icon={LinkSquare02Icon} className="size-3.5" aria-hidden="true" />
            </Button>
            {launched ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={submitting}
                onClick={() => void confirmConnected()}
              >
                {submitting ? "Checking…" : "I’ve authorized"}
              </Button>
            ) : null}
          </div>

          {launched ? (
            <p className="text-caption text-secondary">
              Finish sign-in in the opened tab — this chat will resume automatically as soon as authorization completes.
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 text-caption text-secondary">
            {mode === "oauth" ? (
              <button
                type="button"
                onClick={() => {
                  setMode("key")
                  setError(null)
                }}
                className="cursor-pointer underline underline-offset-2 hover:text-primary"
              >
                Use API key instead
              </button>
            ) : (
              <span />
            )}
            <Button type="button" size="xs" variant="ghost-muted" className="ms-auto" disabled={submitting} onClick={decline}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {error !== null ? (
        <p id={errorId} role="alert" className="text-caption text-danger">
          {error}
        </p>
      ) : null}
    </div>
  )
}
