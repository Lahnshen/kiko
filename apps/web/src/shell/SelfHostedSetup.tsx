import { Alert02Icon, CheckmarkCircle02Icon, Copy01Icon, Loading03Icon, ServerStack01Icon } from "@hugeicons/core-free-icons"
import { INSTALL_SCRIPT_PATH, selfHostedInstallCommand, type SelfHostedPairingState } from "@kiko/protocol"
import { useEffect, useRef, useState } from "react"
import { AppIcon } from "~/components/ui/huge-icon"
import { createSelfHostedPairing, selfHostedPairingStatus } from "~/lib/cloudflare-onboarding"
import { SelfHostedConnectForm } from "./SelfHostedConnectForm"
import { expiredWithoutAnswer, inOrder } from "./self-hosted-setup"

const POLL_MS = 2_000

type Setup =
  | { readonly phase: "creating" }
  | { readonly phase: "failed"; readonly message: string }
  | {
      readonly phase: "ready"
      readonly pairingId: string
      readonly command: string
      readonly state: SelfHostedPairingState
      readonly expiresAt: number
      readonly serverName?: string
    }

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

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
  const [byAddress, setByAddress] = useState(false)
  const finishing = useRef(false)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- each attempt asks the control plane for a fresh one-time code; nothing in the page holds one
  useEffect(() => {
    let cancelled = false
    setSetup({ phase: "creating" })
    void (async () => {
      try {
        const token = await getToken()
        if (!token) throw new Error("Sign in first to set up your server.")
        const pairing = await inOrder(() => createSelfHostedPairing(token))
        if (cancelled) return
        setSetup({
          phase: "ready",
          pairingId: pairing.pairingId,
          command: selfHostedInstallCommand(window.location.origin, pairing.code),
          state: "waiting",
          expiresAt: pairing.expiresAt,
        })
      } catch (error) {
        if (!cancelled) setSetup({ phase: "failed", message: errorText(error) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [attempt, getToken])

  const pairingId = setup.phase === "ready" ? setup.pairingId : null
  const state = setup.phase === "ready" ? setup.state : null
  const expiresAt = setup.phase === "ready" ? setup.expiresAt : null
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- polls the control plane for what the command on the user's computer has done so far
  useEffect(() => {
    if (pairingId === null || state === "expired" || state === "online") return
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
          setSetup((current) =>
            current.phase === "ready" && current.pairingId === pairingId
              ? { ...current, state: status.state, ...(status.serverName ? { serverName: status.serverName } : {}) }
              : current,
          )
          if (status.state === "expired" || status.state === "online") return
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
  }, [pairingId, state, expiresAt, getToken])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- once the server is connected, the account's backend is synced and onboarding moves on, once
  useEffect(() => {
    if (state !== "online" || finishing.current) return
    finishing.current = true
    void onLinked().catch((error: unknown) => {
      finishing.current = false
      setSetup({ phase: "failed", message: errorText(error) })
    })
  }, [state, onLinked])

  const copy = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      setTimeout(() => setCopied(false), 2_000)
    } catch {
      setCopied(false)
    }
  }

  if (byAddress) {
    return <SelfHostedConnectForm getToken={getToken} onConnected={onConnected} onBack={() => setByAddress(false)} backLabel="Back to the setup command" />
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-footnote text-secondary">
        Run Yuki's backend on your Mac, a Linux computer or a VPS. Open a terminal on that computer and paste:
      </p>

      {setup.phase === "ready" ? (
        <div className="flex items-start gap-2 rounded-[var(--yk-radius-card)] bg-field py-2 pr-1.5 pl-3">
          <code
            aria-label="Setup command"
            className="min-w-0 flex-1 cursor-text py-1 font-mono text-caption leading-relaxed wrap-anywhere text-primary select-all"
          >
            {setup.command}
          </code>
          <button
            type="button"
            onClick={() => void copy(setup.command)}
            disabled={setup.state === "expired"}
            className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-pill)] border-0 bg-raised px-3 text-footnote font-medium text-primary transition-colors duration-base hover:bg-hover disabled:cursor-default disabled:opacity-45"
          >
            <AppIcon icon={copied ? CheckmarkCircle02Icon : Copy01Icon} size={14} strokeWidth={1.5} />
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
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
            className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-caption font-medium text-[var(--yk-a-300)] hover:underline"
          >
            Try again
          </button>
        </div>
      )}

      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-caption text-muted">
        <li>It installs Kiko in ~/.kiko, keeps it running in the background and links it to your account.</li>
        <li>No ports to open and no domain needed: your computer connects out to app.kiko.works.</li>
        <li>
          The command works once, for 15 minutes. On Windows, run it inside WSL.{" "}
          <a href={INSTALL_SCRIPT_PATH} target="_blank" rel="noopener noreferrer" className="text-secondary underline-offset-2 hover:underline">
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
          Back to Cloudflare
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
