import { Cancel01Icon, Copy01Icon, LinkSquare02Icon, Tick02Icon } from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { useEffect, useEffectEvent, useRef } from "react"
import { AppIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"
import type { ProviderOAuthFlowSnapshot } from "~/state/queries"
import { isClipboardUnavailable, writeTextToClipboard } from "~/lib/clipboard"

const OAUTH_MAX_POLL_ATTEMPTS = 90
const OAUTH_MAX_CONSECUTIVE_ERRORS = 5
const OAUTH_POLL_BACKOFF_MS = [2_000, 4_000, 8_000] as const

export const oauthPollDelayMs = (attempt: number): number =>
  OAUTH_POLL_BACKOFF_MS[Math.min(Math.max(attempt, 0), OAUTH_POLL_BACKOFF_MS.length - 1)]!

const isHidden = () =>
  typeof document !== "undefined" && (document.visibilityState ? document.visibilityState === "hidden" : document.hidden)

/**
 * Store the full ProviderOAuthFlowSnapshot (not a reduced projection).
 * Falls back to the caller-supplied providerId if a snapshot omits it.
 */
export function applyFlowSnapshot(
  snapshot: ProviderOAuthFlowSnapshot,
  providerId?: string,
): ProviderOAuthFlowSnapshot {
  return providerId && !snapshot.providerId ? { ...snapshot, providerId } : snapshot
}

interface BoundedPollingOptions {
  readonly enabled?: boolean
  readonly flowId: string | null
  readonly initialAuthUrl?: string | null
  readonly poll: (flowId: string) => Promise<ProviderOAuthFlowSnapshot>
  readonly onSnapshot: (snapshot: ProviderOAuthFlowSnapshot) => void
  readonly onCompleted: (snapshot: ProviderOAuthFlowSnapshot) => void
  readonly onFailed: (snapshot: ProviderOAuthFlowSnapshot) => void
  readonly onExhausted: (error: unknown) => void
}

/**
 * Bounded OAuth polling: stops after OAUTH_MAX_POLL_ATTEMPTS polls or
 * OAUTH_MAX_CONSECUTIVE_ERRORS consecutive failures, surfacing onExhausted
 * so the caller can clear the flow and offer a retry. A changed authUrl on
 * ANY transition (not just the initial start) is opened in a new tab.
 */
export function useBoundedOAuthPolling({
  enabled = true,
  flowId,
  initialAuthUrl,
  poll,
  onSnapshot,
  onCompleted,
  onFailed,
  onExhausted,
}: BoundedPollingOptions) {
  const pollRef = useRef(poll)
  pollRef.current = poll
  const callbacksRef = useRef({ onSnapshot, onCompleted, onFailed, onExhausted })
  callbacksRef.current = { onSnapshot, onCompleted, onFailed, onExhausted }

  const seedAuthUrl = useEffectEvent(() => initialAuthUrl ?? null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- bounded polling of the OAuth flow on the backend, cancelled on change
  useEffect(() => {
    if (!enabled || !flowId) return
    let cancelled = false
    let inFlight = false
    let attempts = 0
    let consecutiveErrors = 0
    let previousAuthUrl: string | null = seedAuthUrl()
    let timer: number | undefined

    const clearTimer = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer)
        timer = undefined
      }
    }
    const stop = () => {
      cancelled = true
      clearTimer()
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility)
    }
    const schedule = (attempt: number) => {
      if (cancelled) return
      clearTimer()
      timer = window.setTimeout(() => {
        timer = undefined
        void tick()
      }, oauthPollDelayMs(attempt))
    }
    const tick = () => {
      if (cancelled || inFlight || isHidden()) return
      attempts += 1
      if (attempts > OAUTH_MAX_POLL_ATTEMPTS) {
        stop()
        callbacksRef.current.onExhausted(new Error("Sign-in timed out. Please try again."))
        return
      }
      inFlight = true
      void pollRef
        .current(flowId)
        .then((res) => {
          inFlight = false
          if (cancelled) return
          consecutiveErrors = 0
          const nextAuthUrl = res.authUrl ?? null
          if (nextAuthUrl && nextAuthUrl !== previousAuthUrl) {
            window.open(nextAuthUrl, "_blank", "noopener,noreferrer")
          }
          previousAuthUrl = nextAuthUrl
          if (res.status === "completed") {
            stop()
            callbacksRef.current.onCompleted(res)
          } else if (res.status === "failed") {
            stop()
            callbacksRef.current.onFailed(res)
          } else {
            callbacksRef.current.onSnapshot(res)
            if (!isHidden()) schedule(attempts)
          }
        })
        .catch((err) => {
          inFlight = false
          if (cancelled) return
          consecutiveErrors += 1
          if (consecutiveErrors >= OAUTH_MAX_CONSECUTIVE_ERRORS) {
            stop()
            callbacksRef.current.onExhausted(err)
          } else if (!isHidden()) {
            schedule(attempts)
          }
        })
    }
    const onVisibility = () => {
      if (cancelled) return
      if (isHidden()) {
        clearTimer()
        return
      }
      if (!inFlight && timer === undefined) void tick()
    }

    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility)
    schedule(0)

    return stop
  }, [enabled, flowId])
}

/**
 * Shared rendering for a full ProviderOAuthFlowSnapshot, used by both
 * SettingsDialog and OnboardingOverlay so every prompt kind behaves the same.
 */
export function ProviderOAuthFlowPanel({
  flow,
  value,
  onValueChange,
  onSubmit,
  onCancel,
  pending = false,
}: {
  readonly flow: ProviderOAuthFlowSnapshot
  readonly value: string
  readonly onValueChange: (next: string) => void
  readonly onSubmit: (submittedValue: string) => void | Promise<void>
  readonly onCancel: () => void
  readonly pending?: boolean
}) {
  const [copied, flashCopied] = useFlash(1600)
  const prompt = flow.prompt
  const isSecret = prompt?.type === "secret"
  const isSelect = prompt?.type === "select"
  const canSubmitText = !pending && value.trim().length > 0

  const copyUserCode = async () => {
    if (!flow.deviceCode) return
    try {
      await writeTextToClipboard(flow.deviceCode.userCode)
      flashCopied(true)
    } catch (error) {
      if (!isClipboardUnavailable(error)) throw error
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-[var(--yk-radius-card)] bg-field p-3">
      {flow.instructions && (
        <p className="m-0 text-caption text-secondary">{flow.instructions}</p>
      )}
      {flow.progress && <p className="m-0 text-caption text-muted">{flow.progress}</p>}

      {flow.deviceCode && (
        <div className="flex flex-col gap-1.5">
          <span className="text-footnote font-medium text-primary">
            Enter this code at the verification page:
          </span>
          <span className="flex items-center gap-2">
            <code className="font-mono text-body font-medium tracking-wide text-primary">
              {flow.deviceCode.userCode}
            </code>
            <button
              type="button"
              onClick={() => void copyUserCode()}
              aria-label="Copy code"
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[var(--yk-radius-pill)] border-0 bg-raised px-2 text-caption font-medium text-primary hover:bg-hover"
            >
              <AppIcon icon={copied ? Tick02Icon : Copy01Icon} size={12} strokeWidth={1.5} />
              {copied ? "Copied" : "Copy"}
            </button>
          </span>
          <a
            href={flow.deviceCode.verificationUri}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 text-caption font-medium text-[var(--yk-a-300)] no-underline hover:underline"
          >
            <AppIcon icon={LinkSquare02Icon} size={13} strokeWidth={1.5} />
            {flow.deviceCode.verificationUri}
          </a>
        </div>
      )}

      {flow.authUrl && (
        <a
          href={flow.authUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 text-caption font-medium text-[var(--yk-a-300)] no-underline hover:underline"
        >
          <AppIcon icon={LinkSquare02Icon} size={13} strokeWidth={1.5} />
          Open sign-in page
        </a>
      )}

      {prompt && (
        <div className="flex flex-col gap-2">
          <span className="text-footnote text-primary">{prompt.message}</span>
          {isSelect && prompt.options ? (
            <div className="flex flex-col gap-1.5">
              {prompt.options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  disabled={pending}
                  onClick={() => void onSubmit(option.id)}
                  className="flex cursor-pointer flex-col items-start gap-0.5 rounded-[var(--yk-radius-card)] border-0 bg-raised px-3 py-2 text-left hover:bg-hover disabled:opacity-45"
                >
                  <span className="text-footnote font-medium text-primary">{option.label}</span>
                  {option.description && (
                    <span className="text-caption text-secondary">{option.description}</span>
                  )}
                </button>
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <input
                type={isSecret ? "password" : "text"}
                value={value}
                onChange={(e) => onValueChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && canSubmitText) {
                    e.preventDefault()
                    void onSubmit(value.trim())
                  }
                }}
                placeholder={prompt.placeholder || prompt.message}
                aria-label={prompt.message}
                className="h-8 min-w-0 flex-1 rounded-[var(--yk-radius-pill)] border-0 bg-raised px-2.5 text-base pointer-fine:text-footnote text-primary placeholder:text-muted focus:outline-none"
              />
              <button
                type="button"
                disabled={!canSubmitText}
                onClick={() => void onSubmit(value.trim())}
                className="inline-flex h-8 shrink-0 cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 px-3 text-caption font-medium text-white [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] disabled:opacity-45"
              >
                Submit
              </button>
            </div>
          )}
        </div>
      )}

      <div className="flex items-center gap-2">
        <span className="text-caption text-muted">Waiting for sign-in…</span>
        <button
          type="button"
          disabled={pending}
          onClick={onCancel}
          className={cn(
            "ms-auto inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--yk-radius-pill)] border-0 bg-transparent px-2.5",
            "text-caption font-medium text-secondary hover:bg-hover hover:text-primary disabled:opacity-45",
          )}
        >
          <AppIcon icon={Cancel01Icon} size={12} strokeWidth={1.5} />
          Cancel
        </button>
      </div>
    </div>
  )
}
