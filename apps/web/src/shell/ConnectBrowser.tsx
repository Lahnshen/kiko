import { Alert02Icon, CheckmarkCircle02Icon, Copy01Icon, Loading03Icon } from "@hugeicons/core-free-icons"
import {
  isRelayOrigin,
  selfHostedAddDeviceCommand,
  type CommandShell,
  type SelfHostedPairingState,
} from "@kiko/protocol"
import { useCallback, useEffect, useRef, useState } from "react"
import type { StoredBackend } from "~/backend/BackendConfig"
import { cachedOwner, useKikoAuth } from "~/backend/auth-react"
import { reconnectTunnel, useTunnelSnapshot } from "~/backend/tunnel/manager"
import { acceptServer, preparePairing, type PendingPairing } from "~/backend/tunnel/pairing"
import { AppIcon } from "~/components/ui/huge-icon"
import { createSelfHostedPairing, disconnectBackend, selfHostedPairingStatus } from "~/lib/cloudflare-onboarding"
import { restartOnboarding } from "~/lib/onboarding-flag"
import { reloadPage } from "~/lib/reload"
import { cn } from "~/lib/utils"
import { clearQueries } from "~/state/query-atoms"
import { expiredWithoutAnswer, inOrder, isRateLimited, pairingErrorText } from "./self-hosted-setup"

const POLL_MS = 2_000
const UNVERIFIED_MESSAGE =
  "Kiko couldn't verify the server that answered, so nothing was saved. Get a new command and try again."

type OverlayStatus = "no_device" | "unauthorized" | "server_unverified"

type Setup =
  | { readonly phase: "creating" }
  | { readonly phase: "failed"; readonly message: string }
  | {
      readonly phase: "ready"
      readonly pairingId: string
      readonly pending: PendingPairing
      readonly state: SelfHostedPairingState
      readonly expiresAt: number
      readonly saved: boolean
    }

const errorText = (error: unknown): string => {
  if (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "not_linked"
  ) {
    return "Link a server first."
  }
  return pairingErrorText(error)
}

function statusCopy(status: OverlayStatus, server: string): { readonly title: string; readonly body: string } {
  switch (status) {
    case "no_device":
      return {
        title: "Connect this browser",
        body: `Your server only answers browsers it knows. Run this on ${server} to add this one:`,
      }
    case "unauthorized":
      return {
        title: "This browser was removed",
        body: `${server} no longer accepts this browser. Run this on it to connect again:`,
      }
    case "server_unverified":
      return {
        title: "Your server's identity changed",
        body: `If you didn't reinstall Kiko on ${server}, don't continue. Otherwise run this on it:`,
      }
  }
}

/**
 * Shown when this browser cannot open the tunnel to its linked server: it has no device key yet, the server removed it,
 * or the server's identity key changed. The user runs one command on the server to add this browser back; the command's
 * one-time code is made here, so app.kiko.works only carries the tagged keys and never learns the code.
 */
export function ConnectBrowser() {
  const auth = useKikoAuth()
  const owner = cachedOwner(auth)
  const { backend, getToken, signOut } = auth
  const snapshot = useTunnelSnapshot()
  const status = snapshot.status
  if (owner === null || backend === null || !isRelayOrigin(backend.backendOrigin)) return null
  if (status !== "no_device" && status !== "unauthorized" && status !== "server_unverified") return null
  return (
    <ConnectBrowserCard
      key={status}
      status={status}
      backend={backend}
      getToken={getToken}
      signOut={signOut}
      userId={owner}
    />
  )
}

function ConnectBrowserCard({
  status,
  backend,
  getToken,
  signOut,
  userId,
}: {
  readonly status: OverlayStatus
  readonly backend: StoredBackend
  readonly getToken: () => Promise<string | null>
  readonly signOut: () => Promise<void>
  readonly userId: string | null
}) {
  const [setup, setSetup] = useState<Setup>({ phase: "creating" })
  const [attempt, setAttempt] = useState(0)
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [retryBlocked, setRetryBlocked] = useState(false)
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [shell, setShell] = useState<CommandShell>(() => (backend.serverPlatform === "win32" ? "windows" : "unix"))
  const [busy, setBusy] = useState<"none" | "backend" | "signout">("none")
  const [actionError, setActionError] = useState<string | null>(null)
  const text = statusCopy(status, backend.serverName || "Your server")
  const focusHeading = useCallback((node: HTMLHeadingElement | null) => {
    node?.focus()
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- clears the retry cooldown timer when the card closes
  useEffect(
    () => () => {
      if (retryTimer.current !== null) clearTimeout(retryTimer.current)
    },
    [],
  )

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- each attempt asks the control plane for a fresh one-time device code; nothing in the page holds one
  useEffect(() => {
    let cancelled = false
    setSetup({ phase: "creating" })
    setCopied(false)
    setCopyFailed(false)
    void (async () => {
      try {
        const pending = await preparePairing("device")
        if (cancelled) return
        const token = await getToken()
        if (!token) throw new Error("Sign in first to add this browser.")
        const pairing = await inOrder(() => createSelfHostedPairing(token, pending.request))
        if (cancelled) return
        setSetup({
          phase: "ready",
          pairingId: pairing.pairingId,
          pending,
          state: "waiting",
          expiresAt: pairing.expiresAt,
          saved: false,
        })
      } catch (error) {
        if (!cancelled) {
          setSetup({ phase: "failed", message: errorText(error) })
          if (isRateLimited(error)) {
            setRetryBlocked(true)
            if (retryTimer.current !== null) clearTimeout(retryTimer.current)
            retryTimer.current = setTimeout(() => {
              retryTimer.current = null
              setRetryBlocked(false)
            }, 60_000)
          } else {
            if (retryTimer.current !== null) {
              clearTimeout(retryTimer.current)
              retryTimer.current = null
            }
            setRetryBlocked(false)
          }
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [attempt, getToken])

  const pairingId = setup.phase === "ready" ? setup.pairingId : null
  const pending = setup.phase === "ready" ? setup.pending : null
  const state = setup.phase === "ready" ? setup.state : null
  const expiresAt = setup.phase === "ready" ? setup.expiresAt : null
  const saved = setup.phase === "ready" ? setup.saved : false
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- polls the control plane for when the command on the server linked this browser's device key
  useEffect(() => {
    if (pairingId === null || pending === null || state === "expired" || saved) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      let answered = false
      try {
        const token = await getToken()
        if (token) {
          const status = await selfHostedPairingStatus(token, pairingId)
          answered = true
          if (cancelled) return
          const verdict = await acceptServer(pending, status)
          if (cancelled) return
          if (verdict === "unverified") {
            setSetup({ phase: "failed", message: UNVERIFIED_MESSAGE })
            return
          }
          const accepted = verdict === "saved"
          if (accepted) reconnectTunnel()
          setSetup((current) =>
            current.phase === "ready" && current.pairingId === pairingId
              ? { ...current, state: status.state, saved: current.saved || accepted }
              : current,
          )
          if (accepted || status.state === "expired") return
        }
      } catch {
        // A missed poll is retried on the next tick.
      }
      if (!answered && state !== null && expiresAt !== null && expiredWithoutAnswer(state, expiresAt, Date.now())) {
        if (cancelled) return
        setSetup((current) =>
          current.phase === "ready" && current.pairingId === pairingId ? { ...current, state: "expired" } : current,
        )
        return
      }
      if (!cancelled) timer = setTimeout(() => void poll(), POLL_MS)
    }
    timer = setTimeout(() => void poll(), POLL_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [pairingId, pending, state, saved, expiresAt, getToken])

  const copy = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      setCopyFailed(false)
      setTimeout(() => setCopied(false), 2_000)
    } catch {
      setCopied(false)
      setCopyFailed(true)
    }
  }

  const switchToAnotherBackend = async () => {
    if (!window.confirm("Disconnect your backend? Yuki will need to be set up again.")) return
    setBusy("backend")
    setActionError(null)
    try {
      const token = await getToken()
      if (!token) throw new Error("Sign in to disconnect your backend.")
      await disconnectBackend(token)
      clearQueries()
      restartOnboarding(userId)
      reloadPage("onboarding-restarted")
    } catch (error) {
      setActionError(errorText(error))
      setBusy("none")
    }
  }

  const signOutNow = async () => {
    setBusy("signout")
    setActionError(null)
    try {
      clearQueries()
      await signOut()
    } catch (error) {
      setActionError(errorText(error))
      setBusy("none")
    }
  }

  const command = setup.phase === "ready" ? selfHostedAddDeviceCommand(setup.pending.code, shell) : null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="connect-browser-title"
      data-connect-browser-overlay=""
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto px-4 pt-12 pb-6 sm:p-4"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 backdrop-blur-[10px]"
        style={{
          background:
            "radial-gradient(420px 300px at 50% 36%, color-mix(in srgb, var(--yk-a-400) 16%, transparent), transparent 70%), color-mix(in srgb, #000 34%, transparent)",
        }}
      />
      <div className="relative z-10 my-auto w-full max-w-[440px] pt-[58px]">
        <img
          src="/brand/yuki-fuji.svg"
          alt="Yuki"
          className="pointer-events-none absolute top-0 left-1/2 z-20 h-[104px] w-[104px] -translate-x-1/2 select-none"
        />
        <div className="rounded-[var(--yk-radius-modal)] bg-overlay px-7 pt-[58px] pb-6 shadow-modal">
          <h1
            id="connect-browser-title"
            tabIndex={-1}
            ref={focusHeading}
            className="m-0 font-title text-title font-normal text-primary focus:outline-none"
          >
            {text.title}
          </h1>
          <p className="mt-1.5 mb-4 text-body text-secondary">{text.body}</p>

          {setup.phase === "ready" ? (
            <>
              <div
                role="tablist"
                aria-label="Operating system"
                className="mb-2 flex items-center gap-1 self-start rounded-[var(--yk-radius-pill)] bg-field p-1"
              >
                {(["unix", "windows"] as const).map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="tab"
                    aria-selected={shell === option}
                    onClick={() => setShell(option)}
                    className={cn(
                      "inline-flex h-7 cursor-pointer items-center rounded-[var(--yk-radius-pill)] border-0 px-2.5 text-caption font-medium transition-colors duration-fast",
                      shell === option
                        ? "text-white [background:var(--yk-btn-primary)]"
                        : "bg-transparent text-secondary hover:text-primary",
                    )}
                  >
                    {option === "windows" ? "Windows" : "macOS / Linux"}
                  </button>
                ))}
              </div>
              <div className="flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field py-2 pr-1.5 pl-3">
                <code
                  aria-label="Setup command"
                  className="min-w-0 flex-1 cursor-text py-1 font-mono text-caption leading-relaxed wrap-anywhere text-primary select-all"
                >
                  {command}
                </code>
                <button
                  type="button"
                  onClick={() => command !== null && void copy(command)}
                  disabled={setup.state === "expired"}
                  className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-pill)] border-0 bg-raised px-3 text-footnote font-medium text-primary transition-colors duration-base hover:bg-hover disabled:cursor-default disabled:opacity-45"
                >
                  <AppIcon icon={copied ? CheckmarkCircle02Icon : Copy01Icon} size={14} strokeWidth={1.5} />
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
              {copyFailed && (
                <p role="alert" className="m-0 mt-1.5 px-1 text-caption text-[var(--yk-amber)]">
                  Copy did not work. Select the command and copy it by hand.
                </p>
              )}
            </>
          ) : (
            <div className="flex h-12 items-center rounded-[var(--yk-radius-card)] bg-field px-3 text-caption text-muted">
              {setup.phase === "creating" ? "Preparing your command…" : "No command yet."}
            </div>
          )}

          {setup.phase === "ready" && setup.state === "expired" && (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2 text-caption text-primary">
              <span>This command expired.</span>
              <button
                type="button"
                onClick={() => setAttempt((n) => n + 1)}
                className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-caption font-medium text-[var(--yk-a-300)] hover:underline"
              >
                Get a new command
              </button>
            </div>
          )}

          {setup.phase === "ready" && setup.state !== "expired" && (
            <div role="status" aria-live="polite" className="mt-3 flex items-center gap-2 px-1 text-footnote text-secondary">
              <AppIcon
                icon={setup.saved ? CheckmarkCircle02Icon : Loading03Icon}
                size={14}
                strokeWidth={1.5}
                className={
                  setup.saved
                    ? "shrink-0 text-[var(--yk-green)]"
                    : "shrink-0 animate-spin text-muted"
                }
              />
              <span>{setup.saved ? "Connecting this browser…" : "Waiting for you to run it on your server…"}</span>
            </div>
          )}

          {setup.phase === "failed" && (
            <div role="alert" className="mt-3 flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2 text-caption text-primary">
              <AppIcon icon={Alert02Icon} size={14} strokeWidth={1.5} className="mt-0.5 shrink-0 text-[var(--yk-amber)]" />
              <span className="flex-1">{setup.message}</span>
              <button
                type="button"
                onClick={() => setAttempt((n) => n + 1)}
                disabled={retryBlocked}
                className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-caption font-medium text-[var(--yk-a-300)] hover:underline disabled:cursor-default disabled:opacity-45"
              >
                Try again
              </button>
            </div>
          )}

          {actionError && (
            <div role="alert" className="mt-3 flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2 text-caption text-primary">
              <AppIcon icon={Alert02Icon} size={14} strokeWidth={1.5} className="mt-0.5 shrink-0 text-[var(--yk-amber)]" />
              <span className="flex-1">{actionError}</span>
            </div>
          )}

          <div className="mt-4 flex flex-col gap-0.5">
            <button
              type="button"
              onClick={() => void switchToAnotherBackend()}
              disabled={busy !== "none"}
              className="inline-flex h-8 w-full cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent text-footnote font-medium text-secondary transition-colors duration-base hover:bg-hover hover:text-primary disabled:cursor-default disabled:opacity-45"
            >
              {busy === "backend" ? "Disconnecting…" : "Use a different backend"}
            </button>
            <button
              type="button"
              onClick={() => void signOutNow()}
              disabled={busy !== "none"}
              className="inline-flex h-8 w-full cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent text-footnote font-medium text-secondary transition-colors duration-base hover:bg-hover hover:text-primary disabled:cursor-default disabled:opacity-45"
            >
              {busy === "signout" ? "Signing out…" : "Sign out"}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
