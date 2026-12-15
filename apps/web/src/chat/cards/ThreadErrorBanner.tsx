import { AlertCircleIcon, Cancel01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { memo, useCallback, useId, useState, type ReactNode } from "react"
import {
  dismissThreadErrorBannerForSession,
  getThreadErrorBannerKey,
  getThreadErrorBannerMessage,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
} from "@kiko/client/chat/ThreadErrorBanner"
import { IconButton } from "~/components/ui/button"
import { cn } from "~/lib/utils"
import { clearError, useThreadCommitted } from "~/state/app-store"

export interface ExpandableTextProps {
  readonly text: string
  readonly collapsedText?: string
  readonly className?: string
  readonly collapsedClassName?: string
  readonly expandLabel?: string
}

/** Port of T3 Code's `ExpandableText` (`apps/web/src/components/ui/expandable-text.tsx`). */
function ExpandableText({
  text,
  collapsedText,
  className,
  collapsedClassName,
  expandLabel = "Show full error",
}: ExpandableTextProps) {
  const textId = useId()
  const [expanded, setExpanded] = useState(false)
  const summary = collapsedText ?? text
  const canExpand = summary !== text || text.length > 180 || text.includes("\n")

  return (
    <div className={cn("min-w-0", className)}>
      <div
        id={textId}
        className={cn(
          "whitespace-pre-wrap break-words",
          !expanded && canExpand && (collapsedClassName ?? "line-clamp-3"),
        )}
      >
        {expanded ? text : summary}
      </div>
      {canExpand ? (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={textId}
          data-slot="inline-button"
          className="mt-1 inline-flex shrink-0 cursor-pointer items-center gap-0.5 font-medium text-secondary underline-offset-2 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-fill-accent disabled:pointer-events-none disabled:opacity-64"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show less" : expandLabel}
        </button>
      ) : null}
    </div>
  )
}

export interface ChatBannerLaneProps {
  readonly className?: string
  readonly children: ReactNode
}

/** Pinned top lane for floating thread banners, matching T3 Code's `ChatBannerLane`. */
function ChatBannerLane({ className, children }: ChatBannerLaneProps) {
  return (
    <div
      className={cn(
        "chat-banner-lane pointer-events-none absolute inset-x-0 top-[var(--workspace-topbar-height,3.25rem)] z-30 flex flex-col",
        className,
      )}
    >
      {children}
    </div>
  )
}

export interface ThreadErrorBannerProps {
  readonly sessionId: string
  /** Explicit error override; defaults to `useThreadCommitted(sessionId).error` when omitted. */
  readonly error?: string | null
  /** Render inside the pinned top banner lane (`pointer-events-none absolute inset-x-0 top-0 z-30`). Defaults to `true`. */
  readonly pinned?: boolean
  readonly onDismiss?: () => void
  readonly className?: string
}

/**
 * 1:1 React port of T3 Code's `ChatBannerLane` + `ThreadErrorBanner` + `apps/web/src/components/chat/thread-error-banner.tsx`.
 * Floating glass error banner with JSON error extraction, expandable text, and dismiss calling `clearError(sessionId)`.
 */
export const ThreadErrorBanner = memo(function ThreadErrorBanner({
  sessionId,
  error: errorProp,
  pinned = true,
  onDismiss,
  className,
}: ThreadErrorBannerProps) {
  const committed = useThreadCommitted(sessionId)
  const error = errorProp !== undefined ? errorProp : committed.error
  const [, setDismissTick] = useState(0)

  const bannerKey = getThreadErrorBannerKey(sessionId, error)
  const isDismissed = isThreadErrorBannerDismissedForSession(bannerKey)
  const visible = shouldShowThreadErrorBanner(sessionId, error, isDismissed)

  const handleDismiss = useCallback(() => {
    clearError(sessionId)
    dismissThreadErrorBannerForSession(bannerKey)
    setDismissTick((tick) => tick + 1)
    onDismiss?.()
  }, [bannerKey, onDismiss, sessionId])

  if (!visible || !error) return null

  const banner = (
    <div
      className={cn(
        "pointer-events-auto mx-auto w-fit max-w-[min(48rem,calc(100%-2rem))] pt-3 transition-[opacity,translate] duration-sheet ease-out starting:-translate-y-1 starting:opacity-0",
        !pinned && className,
      )}
    >
      <div
        role="alert"
        data-slot="alert"
        data-variant="error"
        className="glass relative rounded-xl bg-tint-red px-3.5 py-3 text-body text-danger [&_[data-slot=alert-description]]:text-danger [&_svg]:text-danger"
      >
        <div className="flex min-h-7 items-start gap-2 pt-1 sm:min-h-6 sm:pt-0.5">
          <div className="flex h-lh w-4 shrink-0 items-center justify-center [&>svg]:size-4">
            <AppIcon icon={AlertCircleIcon} className="size-3.5" aria-hidden="true" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div data-slot="alert-description" className="flex flex-col gap-2.5 text-danger">
              <ExpandableText text={error} collapsedText={getThreadErrorBannerMessage(error)} />
            </div>
          </div>
          <div className="flex h-lh shrink-0 items-center self-start">
            <div data-slot="alert-action" className="flex gap-1">
              <IconButton
                type="button"
                label="Dismiss error"
                variant="ghost"
                size="icon-xs"
                tooltip={false}
                onClick={handleDismiss}
              >
                <AppIcon icon={Cancel01Icon} className="size-3" aria-hidden="true" />
              </IconButton>
            </div>
          </div>
        </div>
      </div>
    </div>
  )

  return pinned ? <ChatBannerLane className={className}>{banner}</ChatBannerLane> : banner
})
