import { AlertCircleIcon, Notification01Icon, Shield01Icon } from "@hugeicons/core-free-icons"
import { MAIN_THREAD_ID } from "@kiko/protocol"
import { memo, useCallback, useMemo, useState } from "react"
import { AppIcon } from "~/components/ui/huge-icon"
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "~/components/ui/menu"
import { getChatDisplayTitle } from "~/lib/chat-identity"
import {
  markInboxRead,
  refreshChannelInbox,
  titleOf,
  useChannelInbox,
  useSessions,
  useThreadPendingAsks,
  useUnreadInboxCount,
} from "~/state/app-store"

export interface ActivityInboxMenuProps {
  readonly onSelectThread: (threadId: string) => void
}

function inboxKindLabel(kind: string): string {
  switch (kind) {
    case "reply":
      return "Reply"
    case "failure":
      return "Failed"
    case "mention":
      return "Mention"
    case "subscription":
      return "Update"
    default:
      return "Handoff"
  }
}

export const ActivityInboxMenu = memo(function ActivityInboxMenu({
  onSelectThread,
}: ActivityInboxMenuProps) {
  const [open, setOpen] = useState(false)
  const sessions = useSessions()
  const mainPendingAsks = useThreadPendingAsks(MAIN_THREAD_ID)
  const inbox = useChannelInbox()
  const unreadInboxCount = useUnreadInboxCount()

  const needsApproval = useMemo(() => {
    const rows = sessions
      .filter((s) => Boolean(s.needs))
      .map((s) => ({
        id: s.id,
        label: getChatDisplayTitle(s.id, titleOf(s)),
        needs: s.needs ?? "",
      }))
    const hasMain = rows.some((s) => s.id === MAIN_THREAD_ID)
    if (!hasMain && mainPendingAsks.length > 0) {
      const firstAsk = mainPendingAsks[0]!
      return [
        {
          id: MAIN_THREAD_ID,
          label: "Yuki",
          needs: firstAsk.question,
        },
        ...rows,
      ]
    }
    return rows
  }, [mainPendingAsks, sessions])
  const failedChats = useMemo(
    () => sessions.filter((s) => s.status === "failed"),
    [sessions],
  )

  const badgeCount = unreadInboxCount + needsApproval.length

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen)
    if (nextOpen) {
      markInboxRead()
      void refreshChannelInbox()
    }
  }, [])

  return (
    <Menu open={open} onOpenChange={handleOpenChange}>
      <MenuTrigger
        aria-label={badgeCount > 0 ? `Activity inbox (${badgeCount} pending)` : "Activity inbox"}
        title="Activity & cross-chat inbox"
        className="relative grid size-7 flex-none cursor-pointer place-items-center rounded-[var(--yk-radius-card)] text-secondary outline-none transition-colors duration-fast hover:bg-hover hover:text-primary active:bg-pressed aria-expanded:bg-hover data-popup-open:bg-hover"
      >
        <AppIcon icon={Notification01Icon} size={16} strokeWidth={1.5} className="text-secondary" />
        {badgeCount > 0 ? (
          <span
            aria-hidden="true"
            className="absolute top-1 right-1 size-1.5 rounded-full bg-(--cds-fill-warning)"
          />
        ) : null}
      </MenuTrigger>
      <MenuContent side="top" align="end" className="w-80 max-h-96 overflow-y-auto">
        <div className="flex items-center justify-between px-2.5 pt-1.5 pb-1">
          <span className="text-caption font-medium text-primary">Activity & Inbox</span>
          <span className="text-2xs text-secondary">
            {needsApproval.length > 0 ? `${needsApproval.length} waiting` : "Live"}
          </span>
        </div>
        <MenuSeparator />

        {needsApproval.length > 0 ? (
          <>
            <div className="px-2.5 pt-1 pb-0.5 text-2xs font-medium text-secondary">
              Needs approval
            </div>
            {needsApproval.slice(0, 5).map((session) => (
              <MenuItem
                key={`needs:${session.id}`}
                onClick={() => {
                  setOpen(false)
                  onSelectThread(session.id)
                }}
              >
                <AppIcon icon={Shield01Icon} size={14} className="shrink-0 text-warning" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-caption font-medium text-primary">
                    {session.label}
                  </div>
                  <div className="truncate text-2xs text-secondary">{session.needs}</div>
                </div>
              </MenuItem>
            ))}
            <MenuSeparator />
          </>
        ) : null}

        {failedChats.length > 0 ? (
          <>
            <div className="px-2.5 pt-1 pb-0.5 text-2xs font-medium text-secondary">
              Failed runs
            </div>
            {failedChats.slice(0, 4).map((session) => (
              <MenuItem
                key={`failed:${session.id}`}
                onClick={() => {
                  setOpen(false)
                  onSelectThread(session.id)
                }}
              >
                <AppIcon icon={AlertCircleIcon} size={14} className="shrink-0 text-warning" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-caption font-medium text-primary">
                    {getChatDisplayTitle(session.id, titleOf(session))}
                  </div>
                  <div className="truncate text-2xs text-secondary">Last run failed</div>
                </div>
              </MenuItem>
            ))}
            <MenuSeparator />
          </>
        ) : null}

        <div className="px-2.5 pt-1 pb-0.5 text-2xs font-medium text-secondary">
          Cross-chat pushes
        </div>
        {inbox.length === 0 ? (
          <div className="px-2.5 py-3 text-caption text-secondary">
            No cross-chat replies or updates yet.
          </div>
        ) : (
          inbox.slice(0, 10).map((item) => {
            const target = item.sourceThreadId || item.targetThreadId || MAIN_THREAD_ID
            return (
              <MenuItem
                key={item.id}
                onClick={() => {
                  setOpen(false)
                  onSelectThread(target)
                }}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-caption font-medium text-primary">
                      {item.payload.fromTitle || "Chat"}
                    </span>
                    <span className="shrink-0 text-2xs text-secondary">
                      {inboxKindLabel(item.kind)}
                    </span>
                  </div>
                  <div className="truncate text-2xs text-secondary">
                    {item.payload.text || "New activity"}
                  </div>
                </div>
              </MenuItem>
            )
          })
        )}
      </MenuContent>
    </Menu>
  )
})
