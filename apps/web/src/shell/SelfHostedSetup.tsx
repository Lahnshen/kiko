import { Alert02Icon, CheckmarkCircle02Icon, Copy01Icon, Loading03Icon, ServerStack01Icon } from "@hugeicons/core-free-icons"
import {
  INSTALL_PS1_PATH,
  INSTALL_SCRIPT_PATH,
  selfHostedInstallCommand,
  type CommandShell,
  type SelfHostedPairingState,
} from "@kiko/protocol"
import { useCallback, useEffect, useRef, useState } from "react"
import { AppIcon } from "~/components/ui/huge-icon"
import { acceptServer, preparePairing, type PendingPairing } from "~/backend/tunnel/pairing"
import { reconnectTunnel } from "~/backend/tunnel/manager"
import { createSelfHostedPairing, selfHostedPairingStatus } from "~/lib/cloudflare-onboarding"
import { cn } from "~/lib/utils"
import { SelfHostedConnectForm } from "./SelfHostedConnectForm"
import { expiredWithoutAnswer, initialCommandShell, inOrder, isRateLimited, pairingErrorText } from "./self-hosted-setup"

const POLL_MS = 2_000

type Setup =
  | { readonly phase: "creating" }
  | { readonly phase: "failed"; readonly message: string }
  | {
      readonly phase: "ready"
      readonly pairingId: string
      readonly pending: PendingPairing
      readonly state: SelfHostedPairingState
      readonly expiresAt: number
      readonly serverName?: string
      readonly saved: boolean
    }

const browserPlatform = (): string | undefined => {
  if (typeof navigator === "undefined") return undefined
  return (navigator as Navigator & { readonly userAgentData?: { readonly platform?: string } }).userAgentData?.platform
}

const UNVERIFIED_MESSAGE =
  "Kiko couldn't verify the server that answered, so nothing was saved. Get a new command and try again."

/**
 * Onboarding's other way to a backend: Kiko on the user's own computer or VPS, set up by one pasted command. The command
 * installs Kiko, keeps it running and links it to this account with a one-time code; the server then connects out to
 * app.kiko.works, so there is no address, port or key to deal with. A server already reachable at a public HTTPS
 * address can still be connected by that address.
 */
export function SelfHostedSetup({
  getToken,
  onLinked,
  onConnected,
  onBack,
}: {
  readonly getToken: () => Promise<string | null>
  /** The server connected: sync the account's backend, then continue. */
  readonly onLinked: () => Promise<void>
  /** Connected by address instead. */
  readonly onConnected: () => void
  readonly onBack: () => void
}) {
  const [setup, setSetup] = useState<Setup>({ phase: "creating" })
  const [attempt, setAttempt] = useState(0)
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [byAddress, setByAddress] = useState(false)
  const [shell, setShell] = useState<CommandShell>(() =>
    initialCommandShell(browserPlatform(), typeof navigator === "undefined" ? "" : navigator.userAgent),
  )
  const [linkError, setLinkError] = useState<string | null>(null)
  const [retryBlocked, setRetryBlocked] = useState(false)
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const finishing = useRef(false)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- clears the retry cooldown timer when the setup screen closes
  useEffect(
    () => () => {
      if (retryTimer.current !== null) clearTimeout(retryTimer.current)
    },
    [],
  )

  const blockRetry = useCallback((error: unknown) => {
    if (retryTimer.current !== null) {
      clearTimeout(retryTimer.current)
      retryTimer.current = null
    }
    if (!isRateLimited(error)) {
      setRetryBlocked(false)
      return
    }
    setRetryBlocked(true)
    retryTimer.current = setTimeout(() => {
      retryTimer.current = null
      setRetryBlocked(false)
    }, 60_000)
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- each attempt asks the control plane for a fresh one-time code; nothing in the page holds one
  useEffect(() => {
    let cancelled = false
    finishing.current = false
    setLinkError(null)
    setCopyFailed(false)
    setSetup({ phase: "creating" })
    void (async () => {
      try {
        const token = await getToken()
        if (!token) throw new Error("Sign in first to set up your server.")
        const pending = await preparePairing("link")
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
          setSetup({ phase: "failed", message: pairingErrorText(error) })
          blockRetry(error)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [attempt, getToken, blockRetry])

  const pairingId = setup.phase === "ready" ? setup.pairingId : null
  const pending = setup.phase === "ready" ? setup.pending : null
  const state = setup.phase === "ready" ? setup.state : null
  const expiresAt = setup.phase === "ready" ? setup.expiresAt : null
  const saved = setup.phase === "ready" ? setup.saved : false
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- polls the control plane for what the command on the user's computer has done so far
  useEffect(() => {
    if (pairingId === null || pending === null || state === "expired" || (state === "online" && saved)) return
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
          let nextSaved = saved
          if (!saved) {
            const verdict = await acceptServer(pending, status)
            if (cancelled) return
            if (verdict === "unverified") {
              setSetup({ phase: "failed", message: UNVERIFIED_MESSAGE })
              return
            }
            nextSaved = verdict === "saved"
          }
          setSetup((current) =>
            current.phase === "ready" && current.pairingId === pairingId
              ? {
                  ...current,
                  state: status.state,
                  ...(status.serverName ? { serverName: status.serverName } : {}),
                  saved: current.saved || nextSaved,
                }
              : current,
          )
          if (status.state === "expired" || (status.state === "online" && nextSaved)) return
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

  const runLink = useCallback(() => {
    finishing.current = true
    setLinkError(null)
    reconnectTunnel()
    void onLinked().catch((error: unknown) => {
      finishing.current = false
      setLinkError(pairingErrorText(error))
      blockRetry(error)
    })
  }, [onLinked, blockRetry])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- once the server is connected and its key pinned, reconnect the tunnel, sync the account's backend and move on, once
  useEffect(() => {
    if (state !== "online" || !saved || finishing.current) return
    runLink()
  }, [state, saved, runLink])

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

  if (byAddress) {
    return <SelfHostedConnectForm getToken={getToken} onConnected={onConnected} onBack={() => setByAddress(false)} backLabel="Back to the setup command" />
  }

  const command = setup.phase === "ready" ? selfHostedInstallCommand(window.location.origin, setup.pending.code, shell) : null

  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-footnote text-secondary">
        Your chats, files, keys and commands travel end-to-end encrypted: only your browsers can read them. Pages of apps you publish are served through app.kiko.works like any website.
      </p>

      {setup.phase === "ready" ? (
        <>
          <div role="tablist" aria-label="Operating system" className="flex items-center gap-1 self-start rounded-[var(--yk-radius-pill)] bg-field p-1">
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
            <p role="alert" className="m-0 px-1 text-caption text-[var(--yk-amber)]">
              Copy did not work. Select the command and copy it by hand.
            </p>
          )}
          <p className="m-0 text-caption text-muted">
            {shell === "windows"
              ? "Paste it into PowerShell on that PC. No admin rights needed."
              : "Paste it into a terminal on the computer or server (over SSH works too)."}
          </p>
        </>
      ) : (
        <div className="flex h-12 items-center rounded-[var(--yk-radius-card)] bg-field px-3 text-caption text-muted">
          {setup.phase === "creating" ? "Preparing your command…" : "No command yet."}
        </div>
      )}

      {setup.phase === "ready" && <SetupStatus state={setup.state} serverName={setup.serverName} onRenew={() => setAttempt((n) => n + 1)} />}

      {setup.phase === "failed" && (
        <div role="alert" className="flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2 text-caption text-primary">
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

      {linkError && (
        <div role="alert" className="flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2 text-caption text-primary">
          <AppIcon icon={Alert02Icon} size={14} strokeWidth={1.5} className="mt-0.5 shrink-0 text-[var(--yk-amber)]" />
          <span className="flex-1">{linkError}</span>
          <button
            type="button"
            onClick={runLink}
            disabled={retryBlocked}
            className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-caption font-medium text-[var(--yk-a-300)] hover:underline disabled:cursor-default disabled:opacity-45"
          >
            Try again
          </button>
        </div>
      )}

      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-caption text-muted">
        <li>
          It installs Kiko in {shell === "windows" ? "%USERPROFILE%\\.kiko" : "~/.kiko"}, keeps it running in the background and links it to your account.
        </li>
        <li>No ports to open and no domain needed: your computer connects out to app.kiko.works.</li>
        <li>
          The command works once, for 15 minutes.{" "}
          <a
            href={shell === "windows" ? INSTALL_PS1_PATH : INSTALL_SCRIPT_PATH}
            target="_blank"
            rel="noopener noreferrer"
            className="text-secondary underline-offset-2 hover:underline"
          >
            Read the script
          </a>
        </li>
      </ul>

      <div className="flex flex-col gap-0.5">
        <button
          type="button"
          onClick={() => setByAddress(true)}
          className="inline-flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-[var(--yk-radius-pill)] border-0 bg-transparent text-footnote font-medium text-secondary transition-colors duration-base hover:bg-hover hover:text-primary"
        >
          <AppIcon icon={ServerStack01Icon} size={14} strokeWidth={1.5} />
          Already have a server at an HTTPS address?
        </button>
        <button
          type="button"
          onClick={onBack}
          className="inline-flex h-8 w-full cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent text-footnote font-medium text-secondary transition-colors duration-base hover:bg-hover hover:text-primary"
        >
          Back
        </button>
      </div>
    </div>
  )
}

function SetupStatus({
  state,
  serverName,
  onRenew,
}: {
  readonly state: SelfHostedPairingState
  readonly serverName: string | undefined
  readonly onRenew: () => void
}) {
  if (state === "expired") {
    return (
      <div className="flex items-center justify-between gap-2 rounded-[var(--yk-radius-card)] bg-field px-3 py-2 text-caption text-primary">
        <span>This command expired.</span>
        <button
          type="button"
          onClick={onRenew}
          className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-caption font-medium text-[var(--yk-a-300)] hover:underline"
        >
          Get a new command
        </button>
      </div>
    )
  }
  const done = state === "online"
  const text =
    state === "waiting"
      ? "Waiting for you to run it…"
      : state === "linked"
        ? `Linked ${serverName ? `“${serverName}”` : "your computer"}. Starting Kiko…`
        : `${serverName ? `“${serverName}”` : "Your computer"} is connected.`
  return (
    <div role="status" aria-live="polite" className="flex items-center gap-2 px-1 text-footnote text-secondary">
      <AppIcon
        icon={done ? CheckmarkCircle02Icon : Loading03Icon}
        size={14}
        strokeWidth={1.5}
        className={done ? "shrink-0 text-[var(--yk-green)]" : "shrink-0 animate-spin text-muted"}
      />
      <span>{text}</span>
    </div>
  )
}
