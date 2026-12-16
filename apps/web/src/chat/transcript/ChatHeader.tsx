import { MAIN_THREAD_ID } from "@kiko/protocol"
import {
  ArrowDown01Icon,
  ArrowTurnBackwardIcon,
  ArrowUp01Icon,
  Cancel01Icon,
  Delete02Icon,
  Mail01Icon,
  MailOpen01Icon,
  PencilEdit02Icon,
  PinIcon,
  PinOffIcon,
  Search01Icon,
  SidebarLeft01Icon,
  SidebarRight01Icon,
  SquareStopIcon,
} from "@hugeicons/core-free-icons"
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react"
import { YukiMonoFace } from "~/components/chat/YukiMonoFace"
import { Button, buttonClass, IconButton } from "~/components/ui/button"
import { Input } from "~/components/ui/controls"
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog"
import { AppIcon } from "~/components/ui/huge-icon"
import { holdFrame } from "~/shell/resize"
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "~/components/ui/menu"
import { MAIN_CHAT_NAME, getChatDisplayTitle, isMainChat } from "~/lib/chat-identity"
import { dirOf } from "~/lib/dir"
import { glyphOf } from "~/lib/glyph"
import { STATUS_LABEL } from "~/lib/status"
import { cn } from "~/lib/utils"
import { preloadChunk } from "~/lib/chunkReloadGuard"
import { loadChatRightPanel, loadFilePreviewPanel } from "~/lib/route-chunks"
import { useSidebarPeekControl } from "~/shell/AppShell"
import {
  deleteThread,
  pushAppToast,
  stopAllSubagents,
  stopSubagent,
  titleOf,
  updateThread,
  useSessionById,
  useSubagentByChildThread,
  useSubagentParent,
  useThreadSubagents,
  type Session,
} from "~/state/app-store"
import { useWorkspaceStore } from "~/state/workspace-store"
import { AdditiveSlot, ExclusiveSlot } from "~/packages/SlotOutlet"

export interface ChatHeaderProps {
  readonly sessionId: string
  readonly onNavigateThread?: (id: string) => void
  readonly className?: string
}

function subagentStatusLabel(status: string): string {
  switch (status) {
    case "running":
      return "Running"
    case "queued":
      return "Queued"
    case "completed":
      return "Done"
    case "failed":
      return "Failed"
    case "cancelled":
      return "Stopped"
    default:
      return status
  }
}

function Finder({ onClose }: { readonly onClose: () => void }) {
  const [query, setQuery] = useState("")
  const [at, setAt] = useState(0)
  const [count, setCount] = useState(0)
  const rangesRef = useRef<Range[]>([])
  const inputRef = useRef<HTMLInputElement>(null)

  const paint = useCallback((q: string, index: number) => {
    const root = document.querySelector(
      "[data-timeline-viewport][data-timeline-column], [data-timeline-column]",
    )
    const highlights = typeof Highlight === "undefined" ? undefined : CSS.highlights
    const all = highlights ? new Highlight() : undefined
    const current = highlights ? new Highlight() : undefined
    const ranges: Range[] = []

    if (root && q.trim()) {
      const needle = q.toLowerCase()
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent?.toLowerCase() ?? ""
        for (
          let i = text.indexOf(needle);
          i !== -1;
          i = text.indexOf(needle, i + needle.length)
        ) {
          const range = new Range()
          range.setStart(node, i)
          range.setEnd(node, i + needle.length)
          ranges.push(range)
        }
      }
    }

    rangesRef.current = ranges
    const pick = ranges.length ? ((index % ranges.length) + ranges.length) % ranges.length : 0
    if (highlights && all && current) {
      ranges.forEach((range, i) => (i === pick ? current : all).add(range))
      highlights.set("t3-thread-find", all)
      highlights.set("t3-thread-find-active", current)
    }

    setCount(ranges.length)
    setAt(pick)
    ranges[pick]?.startContainer.parentElement?.scrollIntoView({
      block: "center",
      behavior: "instant",
    })
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- repaints the CSS Highlight API ranges for the find query
  useEffect(() => {
    paint(query, 0)
  }, [paint, query])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- focuses the find input on open and clears the CSS highlights on close
  useEffect(() => {
    const el = inputRef.current
    if (el) {
      el.focus()
      el.select()
    }
    return () => {
      if (typeof Highlight === "undefined") return
      CSS.highlights.delete("t3-thread-find")
      CSS.highlights.delete("t3-thread-find-active")
    }
  }, [])

  const step = (by: number) => paint(query, at + by)

  return (
    <div
      data-find=""
      role="search"
      className="flex h-7 min-w-0 items-center gap-1 rounded-md bg-line-strong pr-0.5 pl-2"
    >
      <span className="text-secondary">
        <AppIcon icon={Search01Icon} size={14} />
      </span>
      <input
        ref={inputRef}
        type="text"
        value={query}
        placeholder="Search in chat"
        aria-label="Search in chat"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return
          if (event.key === "Enter") {
            event.preventDefault()
            step(event.shiftKey ? -1 : 1)
            return
          }
          if (event.key === "Escape") {
            event.preventDefault()
            event.stopPropagation()
            onClose()
          }
        }}
        className="w-40 bg-transparent text-caption text-primary outline-none placeholder:text-muted"
      />
      <span
        className={cn(
          "whitespace-nowrap text-caption tabular-nums",
          query.trim() && count === 0 ? "text-danger" : "text-secondary",
        )}
      >
        {!query.trim()
          ? ""
          : count
            ? `${(at + 1).toLocaleString()} of ${count.toLocaleString()}`
            : "No matches"}
      </span>
      <IconButton
        size="icon-xs"
        label="Previous match"
        disabled={count === 0}
        onClick={() => step(-1)}
      >
        <AppIcon icon={ArrowUp01Icon} size={13} />
      </IconButton>
      <IconButton
        size="icon-xs"
        label="Next match"
        disabled={count === 0}
        onClick={() => step(1)}
      >
        <AppIcon icon={ArrowDown01Icon} size={13} />
      </IconButton>
      <IconButton size="icon-xs" label="Close search" onClick={onClose}>
        <AppIcon icon={Cancel01Icon} size={13} />
      </IconButton>
    </div>
  )
}

interface RenameChannelProps {
  readonly session: Session
  readonly onOpenChange: (open: boolean) => void
}

function RenameChannelDialog({ open, ...form }: RenameChannelProps & { readonly open: boolean }) {
  return (
    <Dialog open={open} onOpenChange={form.onOpenChange}>
      <DialogPopup className="max-w-sm">
        <RenameChannelForm {...form} />
      </DialogPopup>
    </Dialog>
  )
}

/** Mounts each time the dialog opens, so the field starts from the current title. */
function RenameChannelForm({ session, onOpenChange }: RenameChannelProps) {
  const [name, setName] = useState(() => getChatDisplayTitle(session.id, titleOf(session)))

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = name.trim()
    if (!trimmed) return
    try {
      await updateThread(session.id, { title: trimmed })
      onOpenChange(false)
    } catch (error) {
      pushAppToast({
        type: "error",
        title: "Couldn’t rename chat",
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return (
    <form onSubmit={(event) => void submit(event)} className="flex min-h-0 flex-col">
      <DialogHeader>
        <DialogTitle>Rename chat</DialogTitle>
      </DialogHeader>
      <DialogPanel scrollFade={false}>
        <Input
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Chat name"
        />
      </DialogPanel>
      <DialogFooter>
        <DialogClose className={buttonClass("secondary", "sm")}>Cancel</DialogClose>
        <Button type="submit" size="sm" variant="primary" disabled={!name.trim()}>
          Save
        </Button>
      </DialogFooter>
    </form>
  )
}

function DefaultChatHeader({ sessionId, onNavigateThread, className }: ChatHeaderProps) {
  const session = useSessionById(sessionId)
  const subagentMeta = useSubagentByChildThread(sessionId)
  const parentInfo = useSubagentParent(sessionId)
  const threadSubagents = useThreadSubagents(sessionId)

  const sidebarOpen = useWorkspaceStore((s) => s.sidebarOpen)
  const toggleSidebar = useWorkspaceStore((s) => s.toggleSidebar)
  const rightSidebarOpen = useWorkspaceStore((s) => s.rightSidebarOpen)
  const toggleRightSidebar = useWorkspaceStore((s) => s.toggleRightSidebar)
  const sidebarPeek = useSidebarPeekControl()

  const [finding, setFinding] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- window Mod+F listener opens or refocuses the thread finder
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" && !event.shiftKey) {
        event.preventDefault()
        if (finding) {
          const input = document.querySelector<HTMLInputElement>("[data-find] input")
          input?.focus()
          input?.select()
        } else {
          setFinding(true)
        }
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [finding])

  const isMain = isMainChat(sessionId)
  const title = subagentMeta
    ? subagentMeta.title
    : getChatDisplayTitle(sessionId, session ? titleOf(session) : undefined)
  const parentTitle = isMainChat(subagentMeta?.parentThreadId)
    ? MAIN_CHAT_NAME
    : parentInfo?.title || "Parent thread"
  const status = session?.status && session.status !== "idle" ? session.status : undefined
  const hasActiveThreadSubagents = threadSubagents.some(
    (s) => s.status === "running" || s.status === "queued",
  )
  const isSubagentActive =
    subagentMeta?.status === "running" || subagentMeta?.status === "queued"

  const handleDelete = () => {
    if (!session || isMain) return
    setConfirmingDelete(true)
  }

  const confirmDelete = async () => {
    if (!session || isMain || deleting) return
    setDeleting(true)
    try {
      await deleteThread(session.id)
      setConfirmingDelete(false)
      onNavigateThread?.(MAIN_THREAD_ID)
    } catch (error) {
      // Stay on the chat (deleteThread already restored it) and say why.
      pushAppToast({
        type: "error",
        title: `Couldn’t delete ${title}`,
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setDeleting(false)
    }
  }

  const runThreadUpdate = useCallback(
    (patch: Parameters<typeof updateThread>[1], failureTitle: string) => {
      if (!session) return
      void updateThread(session.id, patch).catch((error: unknown) => {
        pushAppToast({
          type: "error",
          title: failureTitle,
          description: error instanceof Error ? error.message : String(error),
        })
      })
    },
    [session],
  )

  return (
    <>
      <header
        data-chat-header=""
        className={cn(
          "pointer-events-none absolute inset-x-0 top-0 z-20 flex h-[52px] items-center gap-0 px-4 *:pointer-events-auto before:pointer-events-none before:absolute before:inset-x-0 before:top-0 before:bottom-0 before:-z-1 before:bg-linear-to-b before:from-(--cds-page-bg) before:from-78% before:via-(--cds-page-bg)/90 before:to-transparent",
          className,
        )}
      >
        <h1 className="sr-only">{title}</h1>

        {!sidebarOpen && (
          <span
            className="absolute start-2 top-2.5 hidden size-avatar-md place-items-center md:grid"
            onPointerEnter={sidebarPeek.enter}
            onPointerLeave={sidebarPeek.leave}
          >
            <IconButton
              variant="ghost-muted"
              label="Show sidebar"
              side="bottom"
              onClick={() => {
                sidebarPeek.close()
                holdFrame("sidebar")
                toggleSidebar(true)
              }}
            >
              <AppIcon icon={SidebarLeft01Icon} size={18} />
            </IconButton>
          </span>
        )}

        <span className="absolute start-2 top-2.5 grid size-avatar-md place-items-center md:hidden">
          <IconButton
            variant="ghost-muted"
            label="Chats"
            side="bottom"
            onClick={() => {
              holdFrame("sidebar")
              toggleSidebar(true)
            }}
          >
            <AppIcon icon={SidebarLeft01Icon} size={18} />
          </IconButton>
        </span>

        <div
          data-chat-header-start=""
          className={cn(
            "flex min-w-0 flex-1 items-center gap-0.5 pe-3",
            !sidebarOpen ? "ps-6" : "max-md:ps-6",
          )}
        >
          {subagentMeta ? (
            <>
              <button
                type="button"
                onClick={() => onNavigateThread?.(subagentMeta.parentThreadId)}
                aria-label={`Open parent thread: ${parentTitle}`}
                className="inline-flex min-w-0 max-w-[14rem] cursor-pointer items-center truncate rounded-md px-1.5 py-1 text-body text-secondary outline-hidden transition-colors hover:bg-fill-ghost-hover hover:text-primary focus-visible:shadow-focus"
              >
                <span className="truncate">{parentTitle}</span>
              </button>
              <span aria-hidden="true" className="shrink-0 px-0.5 text-muted">
                /
              </span>
              <Menu>
                <MenuTrigger
                  aria-label={`${subagentMeta.title}, subagent options`}
                  className={cn(buttonClass("ghost", "default"), "max-w-full gap-1.5 text-body font-normal")}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <YukiMonoFace
                      name={subagentMeta.title || subagentMeta.taskId}
                      hue={subagentMeta.hue}
                      status={subagentMeta.status}
                      size={22}
                      bg="var(--cds-page-bg)"
                      showDot
                    />
                    <span
                      className="min-w-0 truncate"
                      dir={dirOf(subagentMeta.title)}
                      title={subagentMeta.title}
                    >
                      {subagentMeta.title}
                    </span>
                  </span>
                  <AppIcon icon={ArrowDown01Icon} size={13} className="shrink-0 opacity-60" />
                </MenuTrigger>
                <MenuContent align="start" sideOffset={4}>
                  <MenuItem onClick={() => onNavigateThread?.(subagentMeta.parentThreadId)}>
                    <AppIcon icon={ArrowTurnBackwardIcon} size={15} />
                    <span>Open parent thread</span>
                  </MenuItem>
                  <MenuItem onClick={() => setFinding(true)}>
                    <AppIcon icon={Search01Icon} size={15} />
                    <span className="flex-1">Find in thread</span>
                    <MenuShortcut>⌘F</MenuShortcut>
                  </MenuItem>
                  {isSubagentActive && (
                    <>
                      <MenuSeparator />
                      <MenuItem
                        variant="danger"
                        onClick={() => void stopSubagent(subagentMeta.taskId)}
                      >
                        <AppIcon icon={SquareStopIcon} size={15} />
                        <span>Stop subagent</span>
                      </MenuItem>
                    </>
                  )}
                </MenuContent>
              </Menu>
            </>
          ) : isMain ? (
            <span
              className={cn(
                buttonClass("ghost", "default"),
                "pointer-events-none max-w-full gap-2 text-body font-normal",
              )}
            >
              <img
                data-avatar=""
                src="/brand/yuki-fuji.svg"
                alt=""
                aria-hidden="true"
                width={20}
                height={20}
                className="size-5 shrink-0 select-none"
              />
              <span className="min-w-0 truncate" dir={dirOf(title)} title={title}>
                {title}
              </span>
            </span>
          ) : session ? (
            <Menu>
              <MenuTrigger
                aria-label={`${title}, chat options`}
                className={cn(buttonClass("ghost", "default"), "max-w-full gap-1.5 text-body font-normal")}
              >
                {session.meta?.pinned ? (
                  (() => {
                    const g = glyphOf(session)
                    const GlyphIcon = g.Icon
                    return (
                      <span
                        className="inline-flex size-4 shrink-0 items-center justify-center"
                        aria-hidden="true"
                      >
                        <GlyphIcon size={16} className="size-4" />
                      </span>
                    )
                  })()
                ) : null}
                <span className="min-w-0 truncate" dir={dirOf(title)} title={title}>
                  {title}
                </span>
                <AppIcon icon={ArrowDown01Icon} size={13} className="shrink-0 opacity-60" />
              </MenuTrigger>
              <MenuContent align="start" sideOffset={4}>
                <MenuItem onClick={() => setFinding(true)}>
                  <AppIcon icon={Search01Icon} size={15} />
                  <span className="flex-1">Find in chat</span>
                  <MenuShortcut>⌘F</MenuShortcut>
                </MenuItem>
                {!isMain && (
                  <MenuItem onClick={() => setRenaming(true)}>
                    <AppIcon icon={PencilEdit02Icon} size={15} />
                    <span>Rename</span>
                  </MenuItem>
                )}
                <MenuItem
                  onClick={() =>
                    runThreadUpdate(
                      { pinned: !session.meta?.pinned },
                      session.meta?.pinned ? "Couldn’t unpin chat" : "Couldn’t pin chat",
                    )
                  }
                >
                  {session.meta?.pinned ? (
                    <>
                      <AppIcon icon={PinOffIcon} size={15} />
                      <span>Unpin</span>
                    </>
                  ) : (
                    <>
                      <AppIcon icon={PinIcon} size={15} />
                      <span>Pin to grid</span>
                    </>
                  )}
                </MenuItem>
                <MenuItem
                  onClick={() =>
                    runThreadUpdate(
                      { unread: !session.meta?.unread },
                      session.meta?.unread ? "Couldn’t mark chat read" : "Couldn’t mark chat unread",
                    )
                  }
                >
                  {session.meta?.unread ? (
                    <>
                      <AppIcon icon={MailOpen01Icon} size={15} />
                      <span>Mark read</span>
                    </>
                  ) : (
                    <>
                      <AppIcon icon={Mail01Icon} size={15} />
                      <span>Mark unread</span>
                    </>
                  )}
                </MenuItem>

                {threadSubagents.length > 0 && (
                  <>
                    <MenuSeparator />
                    <div className="px-2 py-1 text-2xs font-medium text-muted">Subagents</div>
                    {threadSubagents.slice(0, 6).map((sub) => (
                      <MenuItem
                        key={sub.taskId}
                        onClick={() => onNavigateThread?.(sub.childThreadId)}
                      >
                        <YukiMonoFace
                          name={sub.title || sub.taskId}
                          hue={sub.hue}
                          status={sub.status}
                          size={15}
                          bg="var(--cds-surface-popover)"
                          showDot={false}
                        />
                        <span
                          data-slot="menu-item-label"
                          className="min-w-0 flex-1 truncate"
                        >
                          {sub.title || "Subagent"}
                        </span>
                        <span className="shrink-0 text-2xs text-muted">
                          {subagentStatusLabel(sub.status)}
                        </span>
                      </MenuItem>
                    ))}
                    {hasActiveThreadSubagents && (
                      <MenuItem
                        variant="danger"
                        onClick={() => void stopAllSubagents(sessionId)}
                      >
                        <AppIcon icon={SquareStopIcon} size={15} />
                        <span>Stop all subagents</span>
                      </MenuItem>
                    )}
                  </>
                )}

                {!isMain && (
                  <>
                    <MenuSeparator />
                    <MenuItem variant="danger" onClick={handleDelete}>
                      <AppIcon icon={Delete02Icon} size={15} />
                      <span>Delete</span>
                    </MenuItem>
                  </>
                )}
              </MenuContent>
            </Menu>
          ) : (
            <span
              className={cn(
                buttonClass("ghost", "sm"),
                "pointer-events-none max-w-full",
              )}
            >
              <span className="min-w-0 truncate" dir={dirOf(title)} title={title}>
                {title}
              </span>
            </span>
          )}

          <span className="sr-only" role="status">
            {status ? STATUS_LABEL[status] : ""}
          </span>
        </div>

        <div
          className="flex min-w-0 flex-1 items-center justify-end gap-1.5 ps-3"
          data-finding={finding ? "" : undefined}
        >
          {finding && <Finder onClose={() => setFinding(false)} />}
          <AdditiveSlot name="header.action" props={{ sessionId, onNavigateThread }} />
          <IconButton
            data-right-panel-toggle=""
            variant="ghost-muted"
            label={rightSidebarOpen ? "Hide right sidebar" : "Show right sidebar"}
            aria-pressed={Boolean(rightSidebarOpen)}
            side="bottom"
            onPointerEnter={() => {
              preloadChunk(loadChatRightPanel)
              preloadChunk(loadFilePreviewPanel)
            }}
            onFocus={() => {
              preloadChunk(loadChatRightPanel)
              preloadChunk(loadFilePreviewPanel)
            }}
            onClick={() => {
              toggleRightSidebar?.()
            }}
          >
            <AppIcon icon={SidebarRight01Icon} size={18} />
          </IconButton>
        </div>
      </header>

      {session && !subagentMeta && !isMain && (
        <RenameChannelDialog
          session={session}
          open={renaming}
          onOpenChange={setRenaming}
        />
      )}

      {session && !isMain && (
        <Dialog open={confirmingDelete} onOpenChange={(open) => !deleting && setConfirmingDelete(open)}>
          <DialogPopup className="max-w-sm">
            <DialogHeader>
              <DialogTitle>Delete {title}?</DialogTitle>
            </DialogHeader>
            <DialogPanel scrollFade={false}>
              <p className="m-0 text-body text-secondary">
                This permanently deletes this chat and its history. This can’t be undone.
              </p>
            </DialogPanel>
            <DialogFooter>
              <DialogClose className={buttonClass("secondary", "sm")} disabled={deleting}>
                Cancel
              </DialogClose>
              <Button
                type="button"
                size="sm"
                variant="danger"
                disabled={deleting}
                onClick={() => void confirmDelete()}
              >
                {deleting ? "Deleting…" : "Delete"}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </>
  )
}

export function ChatHeader(props: ChatHeaderProps) {
  return (
    <ExclusiveSlot
      name="chat.header"
      props={{
        sessionId: props.sessionId,
        onNavigateThread: props.onNavigateThread,
        className: props.className,
      }}
    >
      <DefaultChatHeader {...props} />
    </ExclusiveSlot>
  )
}
