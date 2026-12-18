import { Alert02Icon, CheckmarkSquare02Icon, Shield01Icon, SquareIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { Fragment, memo, useCallback, useMemo, useState } from "react"
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@kiko/client/contracts/index"
import {
  approvalTextParts,
  type ApprovalTextPart,
  type ThreadPendingApproval,
} from "@kiko/client/state/threadRequests"
import type { WorkEntryIconName } from "@kiko/client/timeline/TimelineToolActivityIcon"
import {
  FULL_APPROVAL_TEXT_LIMIT,
  approvalBodyRegionLabel,
  approvalDockLayout,
  approvalQueueCaption,
} from "./approval-body"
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
import { answerAsk, useThreadIsRespondingAsk } from "~/state/app-store"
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

const askIdOf = (approval: ThreadPendingApproval): string => approval.askId ?? approval.requestId

function groupHeading(approvals: readonly ThreadPendingApproval[]): string {
  const count = approvals.length
  const sole = approvals[0]?.method ?? approvals[0]?.groupKey
  if (sole && approvals.every((a) => (a.method ?? a.groupKey) === sole)) {
    if (sole === "thread.delete") return `Delete ${count} chats?`
    if (sole === "routine.delete") return `Delete ${count} routines?`
    if (sole === "file.delete") return `Delete ${count} files?`
    return `Allow ${count} ${sole} actions?`
  }
  return `${count} actions need approval`
}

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

function ApprovalTextParts({ parts }: { readonly parts: readonly ApprovalTextPart[] }) {
  return (
    <>
      {parts.map((part, index) =>
        part.named ? (
          <span key={index} className="rounded bg-muted px-0.5 text-warning">
            {part.text}
          </span>
        ) : (
          <Fragment key={index}>{part.text}</Fragment>
        ),
      )}
    </>
  )
}

/**
 * The exact command or file content being approved, in full, with characters a screen does not
 * draw shown by name so nothing can hide inside the text the owner is agreeing to.
 */
function ApprovalBody({ approval }: { readonly approval: ThreadPendingApproval }) {
  const body = approval.body ?? ""
  const scan = useMemo(() => approvalTextParts(body, FULL_APPROVAL_TEXT_LIMIT), [body])
  return (
    <>
      {approval.bodyLabel ? (
        <span className="min-w-0 text-caption text-secondary select-text wrap-break-word">
          {approval.bodyLabel}
        </span>
      ) : null}
      <div
        role="region"
        aria-label={approvalBodyRegionLabel(approval)}
        data-approval-body="complete"
        dir="ltr"
        className="max-h-[40dvh] w-full min-w-0 overflow-auto rounded-md bg-field px-2 py-1.5 font-mono text-caption text-primary whitespace-pre-wrap wrap-anywhere select-text"
      >
        <ApprovalTextParts parts={scan.parts} />
        {scan.hiddenLength > 0 ? (
          <span className="block text-warning">
            {`${scan.hiddenLength} characters are not shown here. Decline and ask for it in smaller pieces.`}
          </span>
        ) : null}
        <ApprovalTextParts parts={scan.tail} />
      </div>
    </>
  )
}

export interface ApprovalDockProps {
  readonly sessionId: string
  readonly approvals: readonly ThreadPendingApproval[]
  readonly disabled?: boolean
}

/**
 * Single authoritative approval surface docked above the composer.
 * - Renders a clean single card when 1 approval is waiting.
 * - Groups N > 1 parallel approvals into one compact checklist card with `Decline all` and `Approve all (N)` / `Approve selected (K)`.
 */
export const ApprovalDock = memo(function ApprovalDock({
  sessionId,
  approvals,
  disabled = false,
}: ApprovalDockProps) {
  const isResponding = useThreadIsRespondingAsk(sessionId)
  const [excludedIds, setExcludedIds] = useState<ReadonlySet<string>>(() => new Set())

  const selectedIds = useMemo(() => {
    const out: string[] = []
    for (const item of approvals) {
      const id = askIdOf(item)
      if (!excludedIds.has(id)) out.push(id)
    }
    return out
  }, [approvals, excludedIds])

  const toggleItem = useCallback((id: string) => {
    setExcludedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const respondSingle = useCallback(
    (requestId: string, decision: ProviderApprovalDecision) => {
      const answer = ANSWER[decision]
      if (!answer || isResponding) return
      const target = approvals.find((a) => a.requestId === requestId || a.askId === requestId)
      const askId = target ? askIdOf(target) : requestId
      void answerAsk(sessionId, answer, { askId }).catch(unless(isRequestError))
    },
    [approvals, isResponding, sessionId],
  )

  const handleDeclineAll = useCallback(() => {
    if (disabled || isResponding) return
    const ids = approvals.map(askIdOf)
    if (ids.length === 0) return
    void answerAsk(sessionId, "Deny", { askIds: ids }).catch(unless(isRequestError))
  }, [approvals, disabled, isResponding, sessionId])

  const handleApproveBatch = useCallback(() => {
    if (disabled || isResponding || selectedIds.length === 0) return
    if (selectedIds.length === approvals.length) {
      void answerAsk(sessionId, "Approve", { askIds: selectedIds }).catch(unless(isRequestError))
      return
    }
    const excluded = approvals.map(askIdOf).filter((id) => !selectedIds.includes(id))
    void (async () => {
      await answerAsk(sessionId, "Approve", { askIds: selectedIds })
      if (excluded.length > 0) {
        await answerAsk(sessionId, "Deny", { askIds: excluded })
      }
    })().catch(unless(isRequestError))
  }, [approvals, disabled, isResponding, selectedIds, sessionId])

  const layout = approvalDockLayout(approvals)

  if (layout === "none") return null

  if (layout === "single" || layout === "sequential") {
    const approval = approvals[0]!
    const queueCaption = approvalQueueCaption(approvals.length)
    return (
      <ComposerBannerAttachment>
        <ComposerBannerRoot
          variant="warning"
          density="comfortable"
          data-chat-composer-top-drawer="true"
          data-approval-dock="single"
          className="max-h-[50dvh] overflow-y-auto overscroll-contain"
        >
          <ComposerBannerRow layout="approval">
            <ComposerBannerIcon>
              <AppIcon icon={Shield01Icon} size={24} aria-hidden="true" />
            </ComposerBannerIcon>
            <ComposerBannerContent className="flex-col items-start gap-0.5 py-0.5">
              {queueCaption ? (
                <span className="min-w-0 text-caption text-secondary">{queueCaption}</span>
              ) : null}
              <span className="min-w-0 font-medium text-primary select-text wrap-break-word">
                {approval.detail || "Permission request"}
              </span>
              {approval.reason ? (
                <span className="min-w-0 text-secondary select-text wrap-break-word">
                  {approval.reason}
                </span>
              ) : null}
              {approval.body !== undefined ? <ApprovalBody approval={approval} /> : null}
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
                onRespondToApproval={respondSingle}
              />
            </ComposerBannerActions>
          </ComposerBannerRow>
        </ComposerBannerRoot>
      </ComposerBannerAttachment>
    )
  }

  const canRespondAll = approvals.every((a) => a.responseCapability === "live")
  const allSelected = selectedIds.length === approvals.length

  return (
    <ComposerBannerAttachment>
      <ComposerBannerRoot
        variant="warning"
        density="comfortable"
        data-chat-composer-top-drawer="true"
        data-approval-dock="grouped"
      >
        <div className="flex w-full min-w-0 flex-col gap-2 py-0.5">
          <ComposerBannerRow layout="approval">
            <ComposerBannerIcon>
              <AppIcon icon={Shield01Icon} size={20} aria-hidden="true" />
            </ComposerBannerIcon>
            <ComposerBannerContent className="flex-col items-start gap-0.5 py-0.5">
              <span className="w-full min-w-0 font-medium text-primary wrap-break-word">
                {groupHeading(approvals)}
              </span>
              <span className="w-full min-w-0 text-caption text-secondary wrap-break-word">
                {allSelected
                  ? `${approvals.length} pending actions grouped into one approval`
                  : `${selectedIds.length} of ${approvals.length} selected (unchecked items will be declined)`}
              </span>
            </ComposerBannerContent>
            <ComposerBannerActions>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={disabled || isResponding || !canRespondAll}
                onClick={handleDeclineAll}
              >
                Decline all
              </Button>
              <Button
                type="button"
                size="xs"
                variant="primary"
                disabled={disabled || isResponding || !canRespondAll || selectedIds.length === 0}
                onClick={handleApproveBatch}
              >
                {allSelected
                  ? `Approve all (${approvals.length})`
                  : `Approve selected (${selectedIds.length})`}
              </Button>
            </ComposerBannerActions>
          </ComposerBannerRow>

          <ul
            className="max-h-[min(11rem,25dvh)] space-y-1 overflow-y-auto rounded-md border border-border/60 bg-background/40 p-1.5 [scrollbar-width:thin]"
            aria-label="Pending actions"
          >
            {approvals.map((item) => {
              const id = askIdOf(item)
              const checked = !excludedIds.has(id)
              const primaryLabel = item.targetLabel || item.detail || "Pending action"
              return (
                <li key={id}>
                  <button
                    type="button"
                    disabled={disabled || isResponding}
                    onClick={() => toggleItem(id)}
                    aria-pressed={checked}
                    title={primaryLabel}
                    className="flex w-full min-w-0 items-center gap-2 rounded px-1.5 py-1 text-left text-caption transition-colors hover:bg-muted/60 disabled:opacity-60"
                  >
                    <AppIcon
                      icon={checked ? CheckmarkSquare02Icon : SquareIcon}
                      className={checked ? "size-3.5 shrink-0 text-primary" : "size-3.5 shrink-0 text-secondary"}
                      aria-hidden="true"
                    />
                    <span className={checked ? "min-w-0 flex-1 truncate font-medium text-primary" : "min-w-0 flex-1 truncate text-secondary line-through"}>
                      {primaryLabel}
                    </span>
                    {item.method ? (
                      <span title={item.method} className="max-w-[42%] shrink-0 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-secondary">
                        {item.method}
                      </span>
                    ) : null}
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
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
 * Passive inline status row inside the timeline. Interactive Decline/Approve controls live exclusively
 * in `<ApprovalDock>` above the composer so parallel approvals never spam duplicate button rows.
 */
export const TimelinePendingApprovalRow = memo(function TimelinePendingApprovalRow({
  approval,
}: TimelinePendingApprovalRowProps) {
  const presentation = APPROVAL_PRESENTATION[approval.requestKind]
  const canRespond = approval.responseCapability === "live"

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
        <span
          aria-label={presentation.detailLabel}
          className="block min-w-0 text-caption leading-5 text-primary select-text wrap-anywhere"
          data-approval-detail="complete"
        >
          {approval.detail || presentation.label}
        </span>
      }
    >
      <div className="ms-7.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 pb-1 text-caption">
        <span className="inline-flex items-center gap-1 text-warning">
          <AppIcon icon={Shield01Icon} aria-hidden="true" className="size-3 shrink-0" />
          {canRespond ? "Waiting for approval below" : "Waiting for a live connection to respond."}
        </span>
      </div>
    </WorkLogRow>
  )
})
