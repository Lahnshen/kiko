import { Popover as BasePopover } from "@base-ui/react/popover"
import { useEffect, useSyncExternalStore } from "react"
import { Orb } from "~/components/ui/orb"
import { getChatDisplayTitle } from "~/lib/chat-identity"
import { dirOf } from "~/lib/dir"
import { shortTime } from "~/lib/time"
import { cn } from "~/lib/utils"
import {
  openThread,
  plainText,
  titleOf,
  useAppStore,
  warmThread,
  type Session,
  type ThreadCommitted,
  type ThreadLive,
} from "~/state/app-store"
import * as Predicate from "effect/Predicate"

/** side: beside the sidebar, level with a roster row. below: under a pin, over the roster. */
export type PeekPlace = "side" | "below"

/** The row a peek is opened from. `row` keeps the pre-Duet controller's name for the anchor. */
export interface PeekTarget {
  readonly session: Session
  readonly row: HTMLElement
  readonly place?: PeekPlace
}

interface PeekState {
  readonly session: Session | null
  readonly anchor: HTMLElement | null
  readonly place: PeekPlace
  readonly open: boolean
}

interface PeekLine {
  readonly key: string
  readonly me: boolean
  readonly text: string
}

const REST_MS = 450
const WARM_SWAP_MS = 120
const LEAVE_MS = 140
const COOL_MS = 350

let state: PeekState = { session: null, anchor: null, place: "side", open: false }
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | undefined
let hovered: PeekTarget | undefined
let over = false
let warm = false

const getSnapshot = () => state
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function emit(next: PeekState) {
  state = next
  for (const listener of listeners) listener()
}

function show(target: PeekTarget) {
  if (!target.row.isConnected) return
  clearTimeout(timer)
  over = false
  emit({
    session: target.session,
    anchor: target.row,
    place: target.place ?? "side",
    open: true,
  })
  warm = true
}

/** Resting on a row shows its peek after 450ms; once one is open, moving to the next row swaps it in place after 120ms. */
export function peekEnter(session: Session, row: HTMLElement, place: PeekPlace = "side") {
  hovered = { session, row, place }
  clearTimeout(timer)
  const delay = state.open || warm ? WARM_SWAP_MS : REST_MS
  timer = setTimeout(() => {
    if (!hovered || hovered.session.id !== session.id) return
    show(hovered)
  }, delay)
}

/** Leaving a row starts the 140ms grace; moving onto the card cancels it. */
export function peekLeave() {
  hovered = undefined
  clearTimeout(timer)
  timer = setTimeout(() => {
    if (!over) hidePeek()
  }, LEAVE_MS)
}

export function hidePeek() {
  clearTimeout(timer)
  over = false
  if (!state.open) return
  emit({ ...state, open: false })
  // Keep the payload through the close transition, then forget it. A re-enter inside 350ms is warm.
  timer = setTimeout(() => {
    if (state.open) return
    emit({ session: null, anchor: null, place: state.place, open: false })
    warm = false
  }, COOL_MS)
}

/** Space toggles the peek for the hovered row, or the active row the caller hands us. */
export function peekToggle(fallback?: PeekTarget) {
  if (state.open) {
    hidePeek()
    return
  }
  const target = hovered ?? fallback
  if (target) show(target)
}

/** Non-reactive read for shell key handlers. */
export const peeking = () => state.open


function textOfContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) =>
      Predicate.isObject(part) && part.type === "text" && typeof part.text === "string" ? part.text : "",
    )
    .join(" ")
}

function linesOf(
  committed: ThreadCommitted | undefined,
  liveThread: ThreadLive | undefined,
): PeekLine[] {
  const lines: PeekLine[] = []
  for (const entry of committed?.entries ?? []) {
    for (const message of entry.model ?? []) {
      if (message.role !== "user" && message.role !== "assistant") continue
      const text = plainText(textOfContent((message as { content?: unknown }).content)).trim()
      if (!text) continue
      lines.push({ key: `${entry.id}:${lines.length}`, me: message.role === "user", text })
    }
  }
  for (const pending of committed?.pending ?? []) {
    const text = plainText(pending.text).trim()
    if (!text) continue
    const prev = lines[lines.length - 1]
    if (prev?.me && prev.text === text) continue
    lines.push({ key: `pending:${pending.id}`, me: true, text })
  }
  const liveAssistant = liveThread?.streaming ?? liveThread?.parting
  if (liveAssistant) {
    const text = plainText(textOfContent(liveAssistant.content)).trim()
    if (text) {
      const prev = lines[lines.length - 1]
      if (!prev || prev.me || prev.text !== text) {
        lines.push({ key: `live:${liveThread?.streamingRev ?? 0}`, me: false, text })
      }
    }
  }
  return lines.slice(-3)
}

export interface SidebarPeekProps {
  /** Called when the card is clicked; the sidebar passes its own select-and-navigate handler. */
  readonly onOpenThread?: (id: string) => void
}

/**
 * The hover peek beside a channel row or under a pin: a frosted card with the channel's glyph,
 * title, working status / relative time, its last three committed messages as mini bubbles, and a
 * `Click to open` foot. The rows drive it through the module-level controller above, and Base UI's
 * Popover positions it against the row element without a rendered trigger.
 */
export function SidebarPeek({ onOpenThread }: SidebarPeekProps) {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const sessionId = snapshot.session?.id ?? null
  const live = useAppStore((s) =>
    sessionId ? s.sessions.find((session) => session.id === sessionId) : undefined,
  )
  const committed = useAppStore((s) => (sessionId ? s.committed[sessionId] : undefined))
  const liveThread = useAppStore((s) => (sessionId ? s.live[sessionId] : undefined))
  const session = live ?? snapshot.session

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- warms the peeked thread's history while the peek is open
  useEffect(() => {
    if (!snapshot.open || !sessionId || committed?.loaded) return
    warmThread(sessionId)
  }, [committed?.loaded, sessionId, snapshot.open])

  if (!session || !snapshot.anchor || !snapshot.anchor.isConnected) return null

  const title = getChatDisplayTitle(session.id, titleOf(session))
  const working = session.busy || session.status === "working" || Boolean(liveThread?.runActive)
  const needs = session.status === "needs" || Boolean(session.meta?.unread)

  const liveLines = linesOf(committed, liveThread)
  const preview = plainText(session.preview).trim()
  const lines: readonly PeekLine[] =
    liveLines.length > 0
      ? liveLines
      : preview
        ? [{ key: "preview", me: Boolean(session.mine), text: preview }]
        : []

  const activate = () => {
    const id = session.id
    hidePeek()
    if (onOpenThread) onOpenThread(id)
    else openThread(id)
  }

  return (
    <BasePopover.Root
      open={snapshot.open}
      onOpenChange={(next) => {
        if (!next) hidePeek()
      }}
      modal={false}
    >
      <BasePopover.Portal>
        <BasePopover.Positioner
          anchor={snapshot.anchor}
          side={snapshot.place === "below" ? "bottom" : "right"}
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="z-[140] outline-none"
        >
          <BasePopover.Popup
            data-slot="sidebar-peek"
            initialFocus={false}
            finalFocus={false}
            onPointerEnter={() => {
              over = true
              clearTimeout(timer)
            }}
            onPointerLeave={() => {
              over = false
              peekLeave()
            }}
            className="w-[min(330px,calc(100vw-1rem))] rounded-[var(--yk-radius-modal)] border-0 bg-overlay p-3.5 shadow-overlay outline-none"
          >
            <div
              role="link"
              tabIndex={0}
              aria-label={`Open ${title}`}
              onClick={activate}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return
                event.preventDefault()
                activate()
              }}
              className="flex cursor-pointer flex-col gap-2.5 outline-none focus-visible:shadow-focus"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span
                  dir={dirOf(title)}
                  className="min-w-0 flex-1 truncate text-heading font-medium text-primary"
                >
                  {title}
                </span>
                <span className="flex flex-none items-center gap-1.5 text-2xs text-secondary tabular-nums">
                  {working ? (
                    <>
                      <Orb status="working" size="sm" />
                      <span>Working</span>
                    </>
                  ) : needs ? (
                    <>
                      <span className="size-[7px] rounded-full bg-(--yk-needs-you)" />
                      <span>Needs you</span>
                    </>
                  ) : (
                    <span>{shortTime(session.updatedAt)}</span>
                  )}
                </span>
              </div>

              <div className="flex flex-col gap-1">
                {lines.length > 0 ? (
                  lines.map((line) => (
                    <div
                      key={line.key}
                      dir={dirOf(line.text)}
                      data-me={line.me ? "" : undefined}
                      className={cn(
                        "max-w-[86%] rounded-[var(--yk-radius-bubble)] px-3 py-1.5 text-caption",
                        line.me
                          ? "self-end bg-bubble-me text-on-accent"
                          : "self-start bg-bubble-yuki text-primary",
                      )}
                    >
                      <span className="line-clamp-3 wrap-anywhere">{line.text}</span>
                    </div>
                  ))
                ) : (
                  <div className="text-caption text-secondary">No messages yet</div>
                )}
              </div>

              <div className="flex items-center justify-end pt-0.5 text-2xs leading-4 text-secondary">
                <span>Click to open</span>
              </div>
            </div>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  )
}
