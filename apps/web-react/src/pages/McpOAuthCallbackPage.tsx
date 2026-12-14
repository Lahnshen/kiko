import * as Effect from "effect/Effect"
import { useEffect, useState } from "react"
import { useNavigate } from "@tanstack/react-router"
import { CheckmarkCircle02Icon, AlertCircleIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { Button } from "~/components/ui/button"
import { BackendSync } from "~/backend/BackendSync"
import { retireL0Paint } from "~/lib/l0"
import { runtime } from "~/lib/runtime"
import { withStorage } from "~/lib/web-storage"

const MCP_OAUTH_CHANNEL = "kiko-mcp-oauth"
const MCP_OAUTH_STORAGE_KEY = "kiko:mcp-oauth-complete"

interface CallbackPayload {
  readonly ok?: boolean
  readonly serverId?: string
  readonly serverName?: string
  readonly error?: string
}

type CallbackState =
  | { readonly kind: "working" }
  | { readonly kind: "connected"; readonly serverName?: string }
  | { readonly kind: "error"; readonly message: string }

function announceOAuthComplete(payload: { readonly serverId?: string; readonly serverName?: string }): void {
  const message = {
    type: "mcp-oauth-complete",
    serverId: payload.serverId ?? null,
    serverName: payload.serverName ?? null,
    at: Date.now(),
  }
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(MCP_OAUTH_CHANNEL)
      channel.postMessage(message)
      channel.close()
    }
  } catch {
    // BroadcastChannel can fail in restricted contexts; localStorage fallback below still notifies peer tabs.
  }
  withStorage("local", (store) => store.setItem(MCP_OAUTH_STORAGE_KEY, JSON.stringify(message)))
}

async function callOAuthCallback(search: string): Promise<Response> {
  const endpoint = `/api/mcp/oauth/callback${search}`
  const requestInit: RequestInit = {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    headers: { Accept: "application/json" },
  }
  const first = await fetch(endpoint, requestInit)
  if (first.status !== 401) return first
  // Refresh the SameSite=Strict gateway session once if it expired while signing in on the OAuth provider.
  await runtime.runPromise(Effect.ignore(Effect.flatMap(BackendSync, (sync) => sync.refresh)))
  return fetch(endpoint, requestInit)
}

export default function McpOAuthCallbackPage() {
  const navigate = useNavigate()
  const [state, setState] = useState<CallbackState>({ kind: "working" })

  // Runs the one-shot OAuth code exchange against the same-origin gateway on mount.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- completes external OAuth redirect callback on page mount
  useEffect(() => {
    retireL0Paint(true)
    let cancelled = false
    let closeTimer: number | undefined

    const run = async () => {
      const search = window.location.search
      const params = new URLSearchParams(search)
      const providerError = params.get("error")
      if (providerError) {
        const desc = params.get("error_description")
        if (!cancelled) {
          setState({ kind: "error", message: desc ? `${providerError}: ${desc}` : providerError })
        }
        return
      }
      if (!params.get("state")) {
        if (!cancelled) {
          setState({ kind: "error", message: "Missing OAuth state parameter." })
        }
        return
      }
      try {
        const response = await callOAuthCallback(search)
        const body = (await response.json().catch(() => null)) as CallbackPayload | null
        if (cancelled) return
        if (response.ok && body?.ok) {
          announceOAuthComplete({ serverId: body.serverId, serverName: body.serverName })
          setState({ kind: "connected", serverName: body.serverName })
          closeTimer = window.setTimeout(() => {
            window.close()
          }, 450)
          return
        }
        const message =
          body?.error ||
          (response.status === 401
            ? "Your Kiko session expired. Sign in to Kiko and try connecting again."
            : `Authorization failed (HTTP ${response.status}).`)
        setState({ kind: "error", message })
      } catch (err) {
        if (!cancelled) {
          setState({
            kind: "error",
            message: err instanceof Error ? err.message : "Could not reach your Kiko backend to finish sign-in.",
          })
        }
      }
    }

    void run()
    return () => {
      cancelled = true
      if (closeTimer !== undefined) window.clearTimeout(closeTimer)
    }
  }, [])

  return (
    <div className="flex min-h-dvh w-full items-center justify-center bg-canvas p-6 text-primary">
      <div className="w-full max-w-sm rounded-xl border border-line bg-surface-subtle p-6 text-center shadow-sm">
        {state.kind === "working" ? (
          <>
            <h1 className="m-0 text-body font-medium text-primary">Finishing connection…</h1>
            <p className="mt-2 mb-0 text-footnote text-secondary">
              Completing OAuth sign-in with your Kiko backend.
            </p>
          </>
        ) : state.kind === "connected" ? (
          <>
            <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-full bg-fill-ghost-hover text-success">
              <AppIcon icon={CheckmarkCircle02Icon} className="size-5" aria-hidden="true" />
            </div>
            <h1 className="m-0 text-body font-medium text-primary">
              {state.serverName ? `Connected to ${state.serverName}` : "Connection complete"}
            </h1>
            <p className="mt-2 mb-5 text-footnote text-secondary">
              You can close this tab and return to your chat.
            </p>
            <Button type="button" size="sm" onClick={() => void navigate({ to: "/", replace: true })}>
              Return to Kiko
            </Button>
          </>
        ) : (
          <>
            <div className="mx-auto mb-3 flex size-10 items-center justify-center rounded-full bg-fill-ghost-hover text-danger">
              <AppIcon icon={AlertCircleIcon} className="size-5" aria-hidden="true" />
            </div>
            <h1 className="m-0 text-body font-medium text-primary">Connection couldn’t finish</h1>
            <p className="mt-2 mb-5 break-words text-footnote text-secondary">{state.message}</p>
            <Button type="button" size="sm" onClick={() => void navigate({ to: "/", replace: true })}>
              Return to Kiko
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
