import { CURRENT_RELEASE, } from "@kiko/protocol"
import {
  Alert02Icon,
  Cancel01Icon,
  FlashIcon,
  MagicWand01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons"
import { useEffect, useState } from "react"
import { AppIcon } from "~/components/ui/huge-icon"
import { useKikoAuth } from "~/backend/auth-react"
import { isLinkedServer } from "~/backend/backend-display"
import { linkedUpdateMessage, runLinkedUpdate } from "~/backend/linked-update"
import { deployCloudflareBackend, startCloudflareOAuth } from "~/lib/cloudflare-onboarding"
import { cn } from "~/lib/utils"
import { withStorage } from "~/lib/web-storage"
import { reloadPage } from "~/lib/reload"

type ReleasePhase = "hidden" | "available" | "unwrapped" | "updating" | "ready" | "after" | "error"

export type PendingUpdate =
  | { readonly kind: "backend"; readonly dismissKey: string; readonly version: string }
  | { readonly kind: "web"; readonly dismissKey: string; readonly buildId: string }

const DISMISSED_VERSION_KEY = "kiko.release.dismissed.v1"
const JUST_UPDATED_KEY = "kiko.release.justUpdated.v1"

/**
 * Resolve which sidebar update card should appear.
 * Backend updates take precedence because deploying the Worker + reloading picks up
 * both the backend and web changes in one step.
 */
export function resolvePendingUpdate(input: {
  readonly backendUpdateAvailable: boolean
  readonly latestBackendVersion: string
  readonly webUpdateAvailable: boolean
  readonly latestWebBuildId: string | null
}): PendingUpdate | null {
  if (input.backendUpdateAvailable) {
    return {
      kind: "backend",
      dismissKey: input.latestBackendVersion,
      version: input.latestBackendVersion,
    }
  }
  if (input.webUpdateAvailable && input.latestWebBuildId) {
    return {
      kind: "web",
      dismissKey: `web:${input.latestWebBuildId}`,
      buildId: input.latestWebBuildId,
    }
  }
  return null
}

export interface ReleasePeekCardProps {
  readonly onOpenYukiReleaseChat?: () => void
  readonly className?: string
}

function highlightIcon(kind: "sparkles" | "flash" | "tick") {
  switch (kind) {
    case "sparkles":
      return MagicWand01Icon
    case "flash":
      return FlashIcon
    case "tick":
      return Tick02Icon
  }
}

/**
 * Sidebar Release Peek (Option 1 compact + Option 4 unwrapped, start to finish).
 * Never uses red text, never spins, and waits cleanly on errors with explicit retry/reconnect.
 */
export function ReleasePeekCard({ onOpenYukiReleaseChat, className }: ReleasePeekCardProps) {
  const { backend, webUpdateAvailable, latestWebBuildId, getToken } = useKikoAuth()
  const [phase, setPhase] = useState<ReleasePhase>("hidden")
  const [afterMarker, setAfterMarker] = useState<string | null>(null)
  const [progress, setProgress] = useState(18)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [needsReconnect, setNeedsReconnect] = useState(false)

  const latestVersion = backend?.latestVersion ?? CURRENT_RELEASE.version
  const pending = resolvePendingUpdate({
    backendUpdateAvailable: Boolean(backend?.updateAvailable),
    latestBackendVersion: latestVersion,
    webUpdateAvailable,
    latestWebBuildId,
  })
  const pendingDismissKey = pending?.dismissKey ?? null

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- reads and clears the just-updated marker in sessionStorage once
  useEffect(() => {
    if (typeof window === "undefined") return
    let justUpdated: string | null = null
    try {
      justUpdated = window.sessionStorage.getItem(JUST_UPDATED_KEY)
      if (justUpdated) window.sessionStorage.removeItem(JUST_UPDATED_KEY)
    } catch {
      justUpdated = null
    }
    if (justUpdated) {
      setAfterMarker(justUpdated)
      setPhase("after")
      const t = window.setTimeout(() => setPhase("hidden"), 10_000)
      return () => window.clearTimeout(t)
    }
    if (!pendingDismissKey) {
      setPhase((cur) => (cur === "available" || cur === "unwrapped" ? "hidden" : cur))
      return
    }
    let dismissed: string | null = null
    try {
      dismissed = window.localStorage.getItem(DISMISSED_VERSION_KEY)
    } catch {
      dismissed = null
    }
    if (dismissed === pendingDismissKey) return
    setPhase((cur) => (cur === "hidden" ? "available" : cur))
  }, [pendingDismissKey])

  if (phase === "hidden") return null

  const dismiss = () => {
    if (pendingDismissKey) {
      withStorage("local", (storage) => storage.setItem(DISMISSED_VERSION_KEY, pendingDismissKey))
    }
    setPhase("hidden")
  }

  const runUpdate = async () => {
    setErrorMsg(null)
    setNeedsReconnect(false)
    setPhase("updating")
    setProgress(24)

    const timer = window.setInterval(() => {
      setProgress((p) => (p < 88 ? Math.min(88, p + 12) : p))
    }, 650)

    const linked = backend !== null && isLinkedServer(backend)
    try {
      if (linked && backend !== null) {
        const result = await runLinkedUpdate({ latestVersion: backend.latestVersion })
        window.clearInterval(timer)
        if (result.kind === "updated") {
          setProgress(100)
          setPhase("ready")
        } else {
          setErrorMsg(linkedUpdateMessage(result))
          setPhase("error")
        }
        return
      }
      if (backend?.kind === "self_hosted") {
        window.clearInterval(timer)
        setErrorMsg(linkedUpdateMessage({ kind: "manual" }))
        setPhase("error")
        return
      }
      const token = await getToken()
      if (!token) throw new Error("Sign in to update your backend")
      await deployCloudflareBackend(token, {
        cfAccessToken: "",
        accountId: backend?.cfAccountId ?? "",
        workerName: backend?.workerName ?? undefined,
      })
      window.clearInterval(timer)
      setProgress(100)
      setPhase("ready")
    } catch (err) {
      window.clearInterval(timer)
      const msg = err instanceof Error ? err.message : String(err)
      if (!linked && msg.includes("cf_reconnect_required")) {
        setNeedsReconnect(true)
        setErrorMsg("Cloudflare sign-in expired. Reconnect to finish the update.")
      } else {
        setErrorMsg(msg || "Update could not be applied. Your current backend is still running.")
      }
      setPhase("error")
    }
  }

  const finishRestart = (marker: string = pendingDismissKey ?? latestVersion) => {
    withStorage("session", (storage) => storage.setItem(JUST_UPDATED_KEY, marker))
    reloadPage(pending?.kind === "web" ? "app-updated" : "backend-update-finished")
  }

  return (
    <div
      data-release-peek=""
      className={cn("group/peek relative mx-2 mt-[56px] mb-2 select-none", className)}
    >
      <img
        src="/brand/yuki-fuji.svg"
        alt=""
        aria-hidden="true"
        width={62}
        height={66}
        className="pointer-events-none absolute right-[14px] -top-[50px] z-0 h-[66px] w-[62px] transition-transform duration-base ease-out group-hover/peek:-translate-y-1"
      />
      <div className="relative z-1 flex flex-col gap-0.5 rounded-[var(--yk-radius-panel)] bg-field px-3.5 pt-3 pb-3.5 [box-shadow:var(--yk-edge-top)]">
        {(phase === "available" || phase === "unwrapped" || phase === "error") && (
          <button
            type="button"
            aria-label="Dismiss update notice"
            onClick={dismiss}
            className="absolute top-2 right-2 grid size-5 cursor-pointer place-items-center rounded-[var(--yk-radius-card)] border-0 bg-transparent text-muted opacity-0 transition-opacity duration-fast hover:bg-hover hover:text-primary focus-visible:opacity-100 group-hover/peek:opacity-100 pointer-coarse:opacity-100"
          >
            <AppIcon icon={Cancel01Icon} size={12} strokeWidth={1.5} />
          </button>
        )}

        {phase === "available" && pending?.kind === "web" && (
          <>
            <span className="text-caption text-[var(--yk-a-300)]">New update</span>
            <b className="pr-14 text-body font-medium text-primary">A newer Yuki is ready</b>
            <span className="text-caption text-secondary">
              Reload to pick up the latest fixes and polish.
            </span>
            <div className="mt-2.5 flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => finishRestart(pending.dismissKey)}
                className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-2.5 text-caption font-medium text-white transition-colors duration-fast [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)]"
              >
                Reload
              </button>
              <button
                type="button"
                onClick={dismiss}
                className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2.5 text-caption font-medium text-primary transition-colors duration-fast hover:bg-hover active:bg-pressed"
              >
                Later
              </button>
            </div>
          </>
        )}

        {phase === "available" && pending?.kind === "backend" && (
          <>
            <span className="text-caption text-[var(--yk-a-300)]">New in {pending.version}</span>
            <b className="pr-14 text-body font-medium text-primary">
              {pending.version === CURRENT_RELEASE.version
                ? CURRENT_RELEASE.headline
                : `Yuki ${pending.version} is ready`}
            </b>
            <span className="text-caption text-secondary">
              {pending.version === CURRENT_RELEASE.version
                ? CURRENT_RELEASE.summary
                : "Update your backend and reload into the latest release."}
            </span>
            <div className="mt-2.5 flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void runUpdate()}
                className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-2.5 text-caption font-medium text-white transition-colors duration-fast [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)]"
              >
                Update
              </button>
              <button
                type="button"
                onClick={() => setPhase("unwrapped")}
                className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2.5 text-caption font-medium text-primary transition-colors duration-fast hover:bg-hover active:bg-pressed"
              >
                What’s new
              </button>
            </div>
          </>
        )}

        {phase === "unwrapped" && (
          <>
            <span className="text-caption text-[var(--yk-a-300)]">Yuki {latestVersion}</span>
            <b className="pr-14 font-title text-heading font-normal text-primary">
              {CURRENT_RELEASE.unwrappedTitle}
            </b>
            <div className="mt-2.5 flex flex-col gap-2.5">
              {CURRENT_RELEASE.highlights.map((item) => (
                <div key={item.title} className="flex items-start gap-2.5">
                  <span className="mt-0.5 flex-none text-[var(--yk-a-300)]">
                    <AppIcon icon={highlightIcon(item.icon)} size={15} strokeWidth={1.5} />
                  </span>
                  <div className="flex min-w-0 flex-col">
                    <span className="text-footnote font-medium text-primary">{item.title}</span>
                    <span className="text-caption text-muted">{item.detail}</span>
                  </div>
                </div>
              ))}
            </div>
            <div className="mt-3 flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void runUpdate()}
                className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-2.5 text-caption font-medium text-white transition-colors duration-fast [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)]"
              >
                Update
              </button>
              <button
                type="button"
                onClick={dismiss}
                className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2.5 text-caption font-medium text-primary transition-colors duration-fast hover:bg-hover active:bg-pressed"
              >
                Later
              </button>
            </div>
          </>
        )}

        {phase === "updating" && (
          <>
            <span className="text-caption text-[var(--yk-a-300)]">Updating</span>
            <b className="pr-14 text-body font-medium text-primary">
              Getting {latestVersion} ready
            </b>
            <div className="mt-2.5 mb-1.5 h-[3px] w-full overflow-hidden rounded-[var(--yk-radius-control)] bg-white/8">
              <div
                className="h-full w-full origin-left rounded-[var(--yk-radius-control)] bg-[var(--yk-a-400)] transition-transform duration-slow ease-out"
                style={{ transform: `scaleX(${Math.max(0, Math.min(1, progress / 100))})` }}
              />
            </div>
            <span className="text-caption text-secondary tabular-nums">
              {progress} percent, keep working
            </span>
          </>
        )}

        {phase === "ready" && (
          <>
            <span className="text-caption text-[var(--yk-a-300)]">Ready</span>
            <b className="pr-14 text-body font-medium text-primary">Restart to finish</b>
            <span className="text-caption text-secondary">Takes about 3 seconds.</span>
            <div className="mt-2.5 flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => finishRestart()}
                className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-2.5 text-caption font-medium text-white transition-colors duration-fast [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)]"
              >
                Restart now
              </button>
              <button
                type="button"
                onClick={() => setPhase("hidden")}
                className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2.5 text-caption font-medium text-primary transition-colors duration-fast hover:bg-hover active:bg-pressed"
              >
                Tonight
              </button>
            </div>
          </>
        )}

        {phase === "after" && (
          <>
            <span className="text-caption text-[var(--yk-a-300)]">
              {afterMarker?.startsWith("web:")
                ? "Updated"
                : `You’re on ${afterMarker ?? latestVersion}`}
            </span>
            <b className="pr-14 text-body font-medium text-primary">All set, nothing lost</b>
            <div className="mt-2.5 flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setPhase("hidden")
                  onOpenYukiReleaseChat?.()
                }}
                className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2.5 text-caption font-medium text-primary transition-colors duration-fast hover:bg-hover active:bg-pressed"
              >
                What’s new
              </button>
            </div>
          </>
        )}

        {phase === "error" && (
          <>
            <span className="inline-flex items-center gap-1 text-caption font-medium text-primary">
              <AppIcon icon={Alert02Icon} size={13} strokeWidth={1.5} />
              Update paused
            </span>
            <span className="text-caption text-secondary">
              {errorMsg ?? "Could not reach Cloudflare."}
            </span>
            <div className="mt-2.5 flex items-center gap-1.5">
              {needsReconnect ? (
                <button
                  type="button"
                  onClick={() =>
                    void startCloudflareOAuth().catch((err) => {
                      setErrorMsg(err instanceof Error ? err.message : "Could not reconnect Cloudflare.")
                      setNeedsReconnect(true)
                      setPhase("error")
                    })
                  }
                  className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-2.5 text-caption font-medium text-white transition-colors duration-fast [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)]"
                >
                  Reconnect Cloudflare
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void runUpdate()}
                  className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-2.5 text-caption font-medium text-white transition-colors duration-fast [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)]"
                >
                  Try again
                </button>
              )}
              <button
                type="button"
                onClick={dismiss}
                className="inline-flex h-6 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2.5 text-caption font-medium text-primary transition-colors duration-fast hover:bg-hover"
              >
                Later
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

