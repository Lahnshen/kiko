import { KeyboardIcon, PaintBoardIcon, PencilEdit02Icon, Search01Icon, Settings01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { MAIN_THREAD_ID } from "@kiko/protocol"
import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { createElement, Fragment, useEffect, useMemo, useState, type ComponentType, type ReactNode } from "react"
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandShortcut } from "~/components/ui/command"
import { Orb } from "~/components/ui/orb"
import { MAIN_CHAT_NAME, getChatDisplayTitle, isEmptyDraftChat } from "~/lib/chat-identity"
import { dirOf } from "~/lib/dir"
import { glyphOf } from "~/lib/glyph"
import { shortTime } from "~/lib/time"
import { applyBubbleStrength, getStoredBubbleStrength } from "~/lib/theme"
import { PackageErrorBoundary } from "~/packages/PackageErrorBoundary"
import { useAdditiveSlotEntries, usePackageSlotSnapshot } from "~/packages/slot-store"
import {
  createChannel,
  openThread,
  plainText,
  titleOf,
  useActiveThreadId,
  useSessions,
  warmThread,
  type Session,
} from "~/state/app-store"
import { useSessionSearchQuery } from "~/state/queries"
import { useWorkspaceStore } from "~/state/workspace-store"
import { NO_ITEMS } from "~/lib/no-items"

export interface CommandPaletteProps {
  readonly onNavigateThread: (id: string) => void
}

const RECENT_THREAD_LIMIT = 12

const FOOTER_HINTS: readonly (readonly [readonly string[], string])[] = [
  [["↑", "↓"], "Navigate"],
  [["Enter"], "Open"],
  [["Esc"], "Close"],
]

type CommandPaletteActionComponent = ComponentType<{
  readonly sdk: NonNullable<TockSlotEntryDescriptor["sdk"]>
  readonly slot: TockSlotEntryDescriptor["slot"]
  readonly props: Readonly<Record<string, unknown>>
}>

function PackageCommandGroup({
  entries,
  query,
  onClose,
}: {
  readonly entries: readonly TockSlotEntryDescriptor[]
  readonly query: string
  readonly onClose: () => void
}): ReactNode {
  const { crashed } = usePackageSlotSnapshot()
  const active = entries.filter((entry) => !crashed.has(entry.packageId))
  if (active.length === 0) return null
  return (
    <CommandGroup heading="Packages">
      {active.map((entry) => {
        const key = `${entry.packageId}@${entry.version}:${entry.exportName}`
        const label =
          entry.title ??
          (typeof entry.config.label === "string"
            ? entry.config.label
            : typeof entry.config.title === "string"
              ? entry.config.title
              : entry.packageId)
        const shortcut = typeof entry.config.shortcut === "string" ? entry.config.shortcut : undefined
        const keywords = Array.isArray(entry.config.keywords)
          ? entry.config.keywords.filter((k): k is string => typeof k === "string")
          : [entry.packageId]
        const runEntry = () => {
          const action = typeof entry.config.action === "string" ? entry.config.action : undefined
          const navigatePath = typeof entry.config.navigate === "string" ? entry.config.navigate : undefined
          if (action && entry.sdk) {
            onClose()
            void entry.sdk.callServer(action, { query })
          } else if (navigatePath && entry.sdk) {
            onClose()
            useWorkspaceStore.getState().revealMainForNavigation()
            entry.sdk.navigate(navigatePath)
          }
        }
        return (
          <Fragment key={key}>
            <PackageErrorBoundary
              packageId={entry.packageId}
              slot="commandPalette.action"
              resetKey={key}
              fallback={null}
            >
              <CommandItem
                value={`pkg:${entry.packageId}:${entry.exportName} ${label}`}
                keywords={keywords}
                onSelect={runEntry}
              >
                {entry.component && entry.sdk ? (
                  createElement(entry.component as CommandPaletteActionComponent, {
                    sdk: entry.sdk,
                    slot: "commandPalette.action",
                    props: { query, close: onClose },
                  })
                ) : (
                  <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body text-primary">
                    <span className="truncate" dir="auto">
                      {label}
                    </span>
                  </span>
                )}
                {shortcut ? <CommandShortcut keys={shortcut} /> : null}
              </CommandItem>
            </PackageErrorBoundary>
          </Fragment>
        )
      })}
    </CommandGroup>
  )
}

export function CommandPalette({ onNavigateThread }: CommandPaletteProps) {
  const open = useWorkspaceStore((s) => s.paletteOpen)
  const setOpen = useWorkspaceStore((s) => s.setPaletteOpen)
  const setShortcutsOpen = useWorkspaceStore((s) => s.setShortcutsOpen)
  const openSettings = useWorkspaceStore((s) => s.openSettings)
  const packageActionEntries = useAdditiveSlotEntries("commandPalette.action")

  const activeThreadId = useActiveThreadId()
  const [query, setQuery] = useState("")
  const [now, setNow] = useState(() => Date.now())

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- a one-minute clock for relative times while the palette is open
  useEffect(() => {
    if (!open) {
      setQuery("")
      return
    }
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [open])

  const sessions = useSessions()
  // Debounce the server search (~120ms) so typing doesn't spam RPCs.
  const [debouncedQuery, setDebouncedQuery] = useState("")
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- debounce timer for the server search query
  useEffect(() => {
    if (!open) {
      setDebouncedQuery("")
      return
    }
    const timer = window.setTimeout(() => setDebouncedQuery(query), 120)
    return () => window.clearTimeout(timer)
  }, [query, open])
  const sessionSearch = useSessionSearchQuery(debouncedQuery, open)
  // Ignore stale placeholder data from a previous query.
  const searchData = sessionSearch.isPlaceholderData ? NO_ITEMS : (sessionSearch.data ?? NO_ITEMS)

  const trimmedQuery = query.trim()
  const typed = trimmedQuery.length > 0

  const matchedIds = useMemo(
    () => new Set(searchData.map((s) => s.id)),
    [searchData],
  )

  const mainSession = useMemo(
    () => sessions.find((s) => s.id === MAIN_THREAD_ID),
    [sessions],
  )

  const channelItems = useMemo(() => {
    const loaded = sessions.filter(
      (s) => s.id !== MAIN_THREAD_ID && !s.meta?.archived && !isEmptyDraftChat(s),
    )
    if (!typed) {
      const others = loaded.filter((s) => s.id !== activeThreadId)
      const list = others.length > 0 ? others : loaded
      return [...list]
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .slice(0, RECENT_THREAD_LIMIT)
    }

    const known = new Set(loaded.map((s) => s.id))
    const extras: Session[] = searchData
      .filter((hit) => hit.id !== MAIN_THREAD_ID && !known.has(hit.id))
      .map((hit) => ({
        ...hit,
        busy: Boolean(hit.busy),
        status: "idle" as const,
      }))
    return [...loaded, ...extras]
  }, [sessions, searchData, typed, activeThreadId])

  const runAndClose = (fn: () => void) => {
    setOpen(false)
    fn()
  }

  const navigateChannel = (id: string) => {
    runAndClose(() => {
      warmThread(id)
      openThread(id)
      onNavigateThread(id)
    })
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpen}
      title="Search or run a command"
      description="Search chats or run a command."
      className="rounded-[calc(var(--cds-radius)+var(--spacing)*1.5)]"
    >
      <CommandInput
        value={query}
        onValueChange={setQuery}
        autoFocus
        icon={<AppIcon icon={Search01Icon} className="size-4" />}
        aria-label="Search or run a command"
        placeholder="Search or run a command"
      />
      <div role="status" aria-live="polite" className="sr-only">
        {sessionSearch.isFetching && typed ? "Searching…" : null}
      </div>
      <CommandList>
        <CommandEmpty>No matches. Try a chat name or command.</CommandEmpty>

        {sessionSearch.isError && typed && (
          <div className="flex items-center justify-between gap-3 px-3 py-2 text-footnote text-primary">
            <span>Search failed. Results may be incomplete.</span>
            <button
              type="button"
              onClick={() => void sessionSearch.refetch()}
              className="shrink-0 cursor-pointer rounded-md border-0 bg-control px-2 py-1 text-caption font-medium text-primary hover:bg-control-hover"
            >
              Retry
            </button>
          </div>
        )}

        <CommandGroup heading="Actions">
          <CommandItem
            value="action:new New chat"
            keywords={["new", "chat", "channel", "thread"]}
            onSelect={() => navigateChannel(createChannel(""))}
          >
            <span className="flex h-5 shrink-0 items-center self-start pt-0.5">
              <AppIcon icon={PencilEdit02Icon} className="size-4" />
            </span>
            <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body text-primary">
              <span className="truncate" dir="auto">
                New chat
              </span>
            </span>
            <CommandShortcut keys="Mod+N" />
          </CommandItem>

          <CommandItem
            value="action:bubbles:cycle Bubble strength"
            keywords={["bubbles", "soft", "medium", "deep", "appearance", "theme"]}
            onSelect={() =>
              runAndClose(() => {
                const cur = getStoredBubbleStrength()
                const next = cur === "soft" ? "medium" : cur === "medium" ? "deep" : "soft"
                applyBubbleStrength(next)
              })
            }
          >
            <span className="flex h-5 shrink-0 items-center self-start pt-0.5">
              <AppIcon icon={PaintBoardIcon} className="size-4" />
            </span>
            <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body text-primary">
              <span className="truncate">Cycle bubble strength ({getStoredBubbleStrength()})</span>
            </span>
          </CommandItem>

          <CommandItem
            value="action:settings Open Settings…"
            keywords={["settings", "preferences"]}
            onSelect={() => runAndClose(() => openSettings("general"))}
          >
            <span className="flex h-5 shrink-0 items-center self-start pt-0.5">
              <AppIcon icon={Settings01Icon} className="size-4" />
            </span>
            <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body text-primary">
              <span className="truncate" dir="auto">
                Open Settings…
              </span>
            </span>
            <CommandShortcut keys="Mod+," />
          </CommandItem>

          <CommandItem
            value="action:shortcuts Keyboard Shortcuts"
            keywords={["keyboard", "shortcuts", "hotkeys", "help"]}
            onSelect={() => runAndClose(() => setShortcutsOpen(true))}
          >
            <span className="flex h-5 shrink-0 items-center self-start pt-0.5">
              <AppIcon icon={KeyboardIcon} className="size-4" />
            </span>
            <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body text-primary">
              <span className="truncate" dir="auto">
                Keyboard Shortcuts
              </span>
            </span>
            <CommandShortcut keys="Mod+/" />
          </CommandItem>
        </CommandGroup>

        {packageActionEntries.length > 0 ? (
          <PackageCommandGroup
            entries={packageActionEntries}
            query={query}
            onClose={() => setOpen(false)}
          />
        ) : null}

        <CommandGroup heading={typed ? "Chats" : "Recent"}>
          <CommandItem
            value={`chat:${MAIN_THREAD_ID} ${MAIN_CHAT_NAME}`}
            keywords={[
              "yuki",
              "main",
              "chat",
              ...(mainSession?.preview ? [plainText(mainSession.preview)] : []),
            ]}
            onSelect={() => navigateChannel(MAIN_THREAD_ID)}
          >
            <span className="flex h-5 shrink-0 items-center self-start pt-0.5">
              <img
                src="/brand/yuki-fuji.svg"
                alt=""
                aria-hidden="true"
                className="size-4.5 select-none"
              />
            </span>
            <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body text-primary">
              <span className="truncate">{getChatDisplayTitle(MAIN_THREAD_ID)}</span>
            </span>
            {mainSession && (
              <span className="min-w-12 shrink-0 text-right text-caption tabular-nums text-secondary">
                {mainSession.busy ? (
                  <Orb status="working" className="ms-auto" />
                ) : (
                  shortTime(mainSession.updatedAt, now)
                )}
              </span>
            )}
          </CommandItem>

          {channelItems.map((session) => {
            const label = getChatDisplayTitle(session.id, titleOf(session))
            const isPinned = Boolean(session.meta?.pinned)
            const g = isPinned ? glyphOf(session) : null
            const GlyphIcon = g?.Icon ?? null
            const keywords = [
              plainText(session.preview ?? ""),
              ...(matchedIds.has(session.id) && typed ? [trimmedQuery] : []),
            ]
            return (
              <CommandItem
                key={session.id}
                value={`chat:${session.id} ${label}`}
                keywords={keywords}
                onSelect={() => navigateChannel(session.id)}
              >
                <span
                  className="flex h-5 w-5 shrink-0 items-center self-start justify-center pt-0.5"
                  aria-hidden="true"
                >
                  {GlyphIcon ? <GlyphIcon size={16} className="size-4" /> : null}
                </span>
                <span className="flex min-w-0 flex-1 items-center gap-1.5 text-body text-primary">
                  <span className="truncate" dir={dirOf(label)}>
                    {label}
                  </span>
                </span>
                <span className="min-w-12 shrink-0 text-right text-caption tabular-nums text-secondary">
                  {session.busy ? (
                    <Orb status="working" className="ms-auto" />
                  ) : (
                    shortTime(session.updatedAt, now)
                  )}
                </span>
              </CommandItem>
            )
          })}
        </CommandGroup>
      </CommandList>

      <div
        data-slot="command-footer"
        className="relative flex flex-none items-center justify-between gap-2 rounded-b-[calc(var(--cds-radius)+var(--spacing)*1.5)] bg-surface-2/70 px-(--command-content-inset) py-2.5 font-medium text-body text-secondary [&_[data-slot=kbd-group]]:font-sans [&_[data-slot=kbd]]:bg-fill-ghost-hover [&_[data-slot=kbd]]:text-primary [&_[data-slot=kbd]]:ring-0"
        aria-hidden="true"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          {FOOTER_HINTS.map(([keys, label]) => (
            <span key={label} data-slot="kbd-group" className="inline-flex items-center gap-1">
              {keys.map((k) => (
                <kbd
                  key={k}
                  data-slot="kbd"
                  className="pointer-events-none inline-flex h-5 min-w-5 select-none items-center justify-center gap-1 rounded-sm px-1 font-medium font-sans text-caption"
                >
                  {k}
                </kbd>
              ))}
              <span>{label}</span>
            </span>
          ))}
        </div>
      </div>
    </CommandDialog>
  )
}
