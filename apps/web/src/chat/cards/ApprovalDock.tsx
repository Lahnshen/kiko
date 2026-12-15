import { Alert02Icon, Shield01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { memo, useCallback, useState } from "react"
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@kiko/client/contracts/index"
import type { ThreadPendingApproval } from "@kiko/client/state/threadRequests"
import type { WorkEntryIconName } from "@kiko/client/timeline/TimelineToolActivityIcon"
import {
  ComposerBannerActions,
  ComposerBannerAttachment,
  ComposerBannerContent,
  ComposerBannerIcon,
  ComposerBannerRoot,
  ComposerBannerRow,
} from "~/components/chat/composer-banner"
import { ToolActivityIconView, WorkLogRow } from "~/components/chat/TimelineWorkLog"
import { Button } from "~/components/ui/button"
import { answerAsk } from "~/state/app-store"
import { isRequestError, unless } from "~/lib/expected"

/** T3 Code's primary approval option pair for approvals that carry no custom options. */
const DEFAULT_OPTIONS: readonly ProviderApprovalOption[] = [
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
]

/** Kiko's ask_owner reads "Approve" or "Deny"; the decision becomes that answer only here. */
const ANSWER: Partial<Record<ProviderApprovalDecision, string>> = {
  accept: "Approve",
  decline: "Deny",
}

const APPROVAL_PRESENTATION = {
  command: { icon: "terminal", label: "Command approval", detailLabel: "Command" },
  "file-change": { icon: "square-pen", label: "File change approval", detailLabel: "File change" },
  "file-read": { icon: "eye", label: "File read approval", detailLabel: "File to read" },
  permission: {
    icon: "wrench",
    label: "App permission approval",
    detailLabel: "Permission request",
  },
  "mcp-elicitation": {
    icon: "hammer",
    label: "App access approval",
    detailLabel: "App access request",
  },
} satisfies Record<
  ThreadPendingApproval["requestKind"],
  { readonly icon: WorkEntryIconName; readonly label: string; readonly detailLabel: string }
>

function PendingApprovalActions({
  requestId,
  isResponding,
  canRespond,
  disabled = false,
  options,
  onRespondToApproval,
}: {
  readonly requestId: string
  readonly isResponding: boolean
  readonly canRespond: boolean
  readonly disabled?: boolean
  readonly options: readonly ProviderApprovalOption[] | undefined
  readonly onRespondToApproval: (requestId: string, decision: ProviderApprovalDecision) => void
}) {
  const primaryOptions = (options ?? DEFAULT_OPTIONS).filter(
    (option) => option.decision === "decline" || option.decision === "accept",
  )

  return (
    <>
      {primaryOptions.map((option) => (
        <Button
          key={`${option.decision}:${option.label}`}
          type="button"
          size="xs"
          variant={option.decision === "accept" ? "primary" : "secondary"}
          disabled={disabled || isResponding || !canRespond}
          aria-description={option.warning}
          onClick={() => {
            if (!disabled && !isResponding && canRespond) {
              onRespondToApproval(requestId, option.decision)
            }
          }}
        >
          {option.warning ? <AppIcon icon={Alert02Icon} className="size-3 shrink-0" aria-hidden="true" /> : null}
          <span className="max-w-40 truncate">{option.label}</span>
        </Button>
      ))}
    </>
  )
}

export interface ApprovalDockProps {
  readonly sessionId: string
  readonly approval: ThreadPendingApproval
  readonly disabled?: boolean
}

/**
 * Waiting approval docked above the composer: T3 Code's `ComposerBanner` approval row
 * (`warning` variant, comfortable density, shield icon, detail + reason, Decline & Approve xs buttons).
 */
export const ApprovalDock = memo(function ApprovalDock({
  sessionId,
  approval,
  disabled = false,
}: ApprovalDockProps) {
  const [isResponding, setIsResponding] = useState(false)

  const respond = useCallback(
    (_requestId: string, decision: ProviderApprovalDecision) => {
      const answer = ANSWER[decision]
      if (!answer || isResponding) return
      setIsResponding(true)
      void answerAsk(sessionId, answer)
        .catch(unless(isRequestError))
        .finally(() => setIsResponding(false))
    },
    [isResponding, sessionId],
  )

  return (
    <ComposerBannerAttachment>
      <ComposerBannerRoot
        variant="warning"
        density="comfortable"
        data-chat-composer-top-drawer="true"
      >
        <ComposerBannerRow layout="approval">
          <ComposerBannerIcon>
            <AppIcon icon={Shield01Icon} size={24} aria-hidden="true" />
          </ComposerBannerIcon>
          <ComposerBannerContent className="flex-col items-start gap-0.5 py-0.5">
            <span className="min-w-0 font-medium text-primary select-text wrap-anywhere">
              {approval.detail || "Permission request"}
            </span>
            {approval.reason ? (
              <span className="min-w-0 text-secondary select-text wrap-anywhere">
                {approval.reason}
              </span>
            ) : null}
            {approval.responseCapability !== "live" ? (
              <span className="min-w-0 text-caption text-secondary">
                Waiting for a live connection to respond.
              </span>
            ) : null}
          </ComposerBannerContent>
          <ComposerBannerActions>
            <PendingApprovalActions
              requestId={approval.requestId}
              isResponding={isResponding}
              canRespond={approval.responseCapability === "live"}
              disabled={disabled}
              options={approval.options}
              onRespondToApproval={respond}
            />
          </ComposerBannerActions>
        </ComposerBannerRow>
      </ComposerBannerRoot>
    </ComposerBannerAttachment>
  )
})

export interface TimelinePendingApprovalRowProps {
  readonly approval: ThreadPendingApproval
  readonly sessionId: string
  readonly disabled?: boolean
}

/**
 * Inline approval row inside the timeline, ported from T3 Code's `TimelinePendingApprovalRow.tsx`.
 */
export const TimelinePendingApprovalRow = memo(function TimelinePendingApprovalRow({
  approval,
  sessionId,
  disabled = false,
}: TimelinePendingApprovalRowProps) {
  const [isResponding, setIsResponding] = useState(false)
  const presentation = APPROVAL_PRESENTATION[approval.requestKind]
  const canRespond = approval.responseCapability === "live"

  const respond = useCallback(
    (_requestId: string, decision: ProviderApprovalDecision) => {
      const answer = ANSWER[decision]
      if (!answer || isResponding) return
      setIsResponding(true)
      void answerAsk(sessionId, answer)
        .catch(unless(isRequestError))
        .finally(() => setIsResponding(false))
    },
    [isResponding, sessionId],
  )

  return (
    <WorkLogRow
      role="group"
      aria-label={presentation.label}
      itemType="approval_request"
      wrapLabel
      icon={
        <ToolActivityIconView
          icon={undefined}
          fallbackName={presentation.icon}
          className="block size-4 shrink-0 stroke-2 text-secondary"
          muted
        />
      }
      label={
        <code
          aria-label={presentation.detailLabel}
          className="block max-h-40 min-w-0 overflow-auto whitespace-pre-wrap font-mono text-caption leading-5 text-primary select-text! wrap-anywhere [scrollbar-width:thin] focus-visible:outline-none focus-visible:shadow-focus"
          data-approval-detail="complete"
          tabIndex={0}
        >
          {approval.detail || presentation.label}
        </code>
      }
    >
      <div className="ms-7.5 flex min-w-0 flex-col gap-1 pb-1 text-caption">
        {approval.appName ? (
          <span className="text-secondary wrap-anywhere">{approval.appName}</span>
        ) : null}
        {approval.reason ? (
          <span className="text-secondary select-text wrap-anywhere">{approval.reason}</span>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {canRespond ? (
            <>
              <span className="inline-flex items-center gap-1 text-warning">
                <AppIcon icon={Shield01Icon} aria-hidden="true" className="size-3 shrink-0" />
                Waiting for approval
              </span>
              <span aria-hidden="true" className="text-secondary">
                ·
              </span>
              <PendingApprovalActions
                requestId={approval.requestId}
                isResponding={isResponding}
                canRespond={canRespond}
                disabled={disabled}
                options={approval.options}
                onRespondToApproval={respond}
              />
            </>
          ) : (
            <span className="text-warning">
              Waiting for a live connection to respond.
            </span>
          )}
        </div>
      </div>
    </WorkLogRow>
  )
})
