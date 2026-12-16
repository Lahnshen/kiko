import { isChannelIcon, KIKO_ROUTES, MAIN_THREAD_ID } from "@kiko/protocol"
import { useNavigate, useRouterState } from "@tanstack/react-router"
import { preloadChunk } from "~/lib/chunkReloadGuard"
import { loadExplore, loadRoutines } from "~/lib/route-chunks"
import {
  Add01Icon,
  Folder01Icon,
  Archive01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  Clock01Icon,
  Compass01Icon,
  Delete02Icon,
  FilterHorizontalIcon,
  HelpCircleIcon,
  KeyboardIcon,
  Logout01Icon,
  Mail01Icon,
  MailOpen01Icon,
  MoreHorizontalIcon,
  Notification01Icon,
  PaintBoardIcon,
  PencilEdit02Icon,
  PinIcon,
  PinOffIcon,
  Search01Icon,
  Settings01Icon,
  Tick01Icon,
} from "@hugeicons/core-free-icons"
import {
  memo,
  useCallback,
  useEffect,
  useSyncExternalStore,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react"
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle } from "~/components/ui/alert-dialog"
import { Button, buttonClass } from "~/components/ui/button"
import { Menu, MenuContent, MenuGroup, MenuGroupLabel, MenuItem, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuShortcut, MenuSubmenu, MenuSubmenuTrigger, MenuTrigger, menuItemClass } from "~/components/ui/menu"
import { Orb } from "~/components/ui/orb"
import { ScrollArea } from "~/components/ui/scroll-area"
import { stackedThreadToast, toastManager } from "~/components/ui/toast"
import { AppIcon } from "~/components/ui/huge-icon"
import { behavior } from "~/lib/behavior"
import { MAIN_CHAT_NAME, getChatDisplayTitle, isEmptyDraftChat } from "~/lib/chat-identity"
import { dirOf } from "~/lib/dir"
import { lockAxis, rubberBand } from "~/lib/gesture"
import { glyphOf } from "~/lib/glyph"
import { limits } from "~/lib/limits"
import {
  THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
  clampThreadSidebarWidth,
  resolveThreadSidebarMaximumWidth,
} from "~/lib/threadSidebarWidth"
import { callBackend } from "~/backend/calls"
import { ActivityInboxMenu } from "./ActivityInboxMenu"
import { cn } from "~/lib/utils"
import {
  createChannel,
  deleteThread,
  noMeta,
  openThread,
  pushAppToast,
  titleOf,
  updateThread,
  useActiveThreadId,
  useAppStore,
  useOwner,
  useSessions,
  useSubagentByChildThread,
  useThreadSidebarSubagents,
  warmThread,
  type OwnerProfile,
  type Session,
} from "~/state/app-store"
import { useRoutinesQuery } from "~/state/queries"
import { useKikoAuth } from "~/backend/auth-react"
import { useWorkspaceStore } from "~/state/workspace-store"
import { AdditiveSlot } from "~/packages/SlotOutlet"
import { useIsBuiltinDisabled } from "~/packages/slot-store"
import { ChannelIconColorDialog } from "./ChannelIconColorDialog"
import { hold } from "./resize"
import { SidebarPeek, hidePeek, peekEnter, peekLeave } from "./SidebarPeek"
import { ReleasePeekCard } from "./ReleasePeekCard"
import { YukiMonoFace } from "~/components/chat/YukiMonoFace"
import * as Schema from "effect/Schema"
import * as Predicate from "effect/Predicate"
import { storedJson, withStorage } from "../lib/web-storage"

export interface LeftSidebarProps {
  readonly onNavigateThread: (id: string) => void
  readonly peek?: boolean
  readonly onPeekPointerEnter?: () => void
  readonly onPeekPointerLeave?: () => void
  readonly onPeekClose?: () => void
  readonly className?: string
}

interface UndoNotice {
  readonly id: string
  readonly title: string
  readonly previousArchived: boolean
}

type SidebarFilter = "all" | "running" | "needs" | "pinned"

function isSidebarFilter(value: unknown): value is SidebarFilter {
  return value === "all" || value === "running" || value === "needs" || value === "pinned"
}

const SECTION_TINTS = [
  { id: "green", label: "Green", textClass: "text-(--yk-tint-green)", swatchClass: "bg-(--yk-tint-green)" },
  { id: "blue", label: "Blue", textClass: "text-(--yk-tint-blue)", swatchClass: "bg-(--yk-tint-blue)" },
  { id: "rose", label: "Rose", textClass: "text-(--yk-tint-rose)", swatchClass: "bg-(--yk-tint-rose)" },
  { id: "yellow", label: "Yellow", textClass: "text-(--yk-tint-yellow)", swatchClass: "bg-(--yk-tint-yellow)" },
  { id: "violet", label: "Violet", textClass: "text-(--yk-tint-violet)", swatchClass: "bg-(--yk-tint-violet)" },
  { id: "orange", label: "Orange", textClass: "text-(--yk-tint-orange)", swatchClass: "bg-(--yk-tint-orange)" },
  { id: "aqua", label: "Aqua", textClass: "text-(--yk-tint-aqua)", swatchClass: "bg-(--yk-tint-aqua)" },
] as const

type SectionTintId = (typeof SECTION_TINTS)[number]["id"]

interface StoredSection {
  readonly name: string
  readonly tint: SectionTintId
}

interface SectionOption {
  readonly name: string
  readonly tint: SectionTintId
  readonly inkClass: string
}

interface SectionFolderGroup extends SectionOption {
  readonly sessions: readonly Session[]
}

const SIDEBAR_SECTIONS_STORAGE_KEY = "kiko.sidebar.sections.v1"
const DEFAULT_SIDEBAR_WIDTH = 272
const MIN_SIDEBAR_WIDTH = 220
const MAX_SIDEBAR_WIDTH = 360

function formatRelativeTime(ts: number | null | undefined): string | null {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return null
  const diffMs = Math.max(0, Date.now() - ts)
  if (diffMs < 60_000) return "now"
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)}m`
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)}h`
  if (diffMs < 7 * 86_400_000) return `${Math.floor(diffMs / 86_400_000)}d`
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

function isSectionTintId(value: unknown): value is SectionTintId {
  return typeof value === "string" && SECTION_TINTS.some((entry) => entry.id === value)
}

function sectionInkClass(tint: SectionTintId): string {
  return SECTION_TINTS.find((entry) => entry.id === tint)?.textClass ?? "text-(--yk-tint-green)"
}

function defaultTintForSectionName(name: string): SectionTintId {
  let hash = 0
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  }
  return SECTION_TINTS[hash % SECTION_TINTS.length]?.id ?? "green"
}

const storedSections = storedJson(SIDEBAR_SECTIONS_STORAGE_KEY, Schema.Array(Schema.Unknown), [])

function readStoredSections(): readonly StoredSection[] {
  const seen = new Set<string>()
  const result: StoredSection[] = []
  for (const item of storedSections.read()) {
    if (!Predicate.isObject(item)) continue
    const candidate = item as { readonly name?: unknown; readonly tint?: unknown }
    if (typeof candidate.name !== "string") continue
    const name = candidate.name.trim().slice(0, 80)
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push({
      name,
      tint: isSectionTintId(candidate.tint) ? candidate.tint : defaultTintForSectionName(name),
    })
  }
  return result
}

function writeStoredSections(sections: readonly StoredSection[]): void {
  storedSections.write(sections)
}

// Shared module-level subscriber store so the main sidebar and the peek
// sidebar (separate LeftSidebar instances) stay 100% in sync.
let storedSectionsSnapshot: readonly StoredSection[] = readStoredSections()
const storedSectionsListeners = new Set<() => void>()

function subscribeStoredSections(onStoreChange: () => void): () => void {
  storedSectionsListeners.add(onStoreChange)
  return () => {
    storedSectionsListeners.delete(onStoreChange)
  }
}

function getStoredSectionsSnapshot(): readonly StoredSection[] {
  return storedSectionsSnapshot
}

function setStoredSectionsSnapshot(updater: (prev: readonly StoredSection[]) => readonly StoredSection[]): void {
  const next = updater(storedSectionsSnapshot)
  if (next === storedSectionsSnapshot) return
  storedSectionsSnapshot = next
  writeStoredSections(next)
  storedSectionsListeners.forEach((listener) => listener())
}

function useStoredSections(): readonly StoredSection[] {
  return useSyncExternalStore(subscribeStoredSections, getStoredSectionsSnapshot, getStoredSectionsSnapshot)
}

function isSessionRunning(session: Session): boolean {
  return Boolean(session.busy || session.status === "working")
}

function isSessionNeedsYou(session: Session): boolean {
  return session.status === "needs" || Boolean(session.meta?.unread)
}

function nextAvailableSectionName(existing: readonly SectionOption[]): string {
  const taken = new Set(existing.map((opt) => opt.name.toLowerCase()))
  if (!taken.has("new section")) return "New section"
  let index = 2
  while (taken.has(`new section ${index}`)) {
    index++
  }
  return `New section ${index}`
}

function nextSectionTint(existing: readonly SectionOption[]): SectionTintId {
  const last = existing[existing.length - 1]
  if (!last) return SECTION_TINTS[0].id
  const idx = SECTION_TINTS.findIndex((t) => t.id === last.tint)
  return SECTION_TINTS[(idx + 1) % SECTION_TINTS.length]?.id ?? SECTION_TINTS[0].id
}

function matchesSidebarFilter(session: Session, filter: SidebarFilter): boolean {
  switch (filter) {
    case "all":
      return true
    case "running":
      return isSessionRunning(session)
    case "needs":
      return isSessionNeedsYou(session)
    case "pinned":
      return Boolean(session.meta?.pinned)
    default: {
      const _exhaustive: never = filter
      return _exhaustive
    }
  }
}

const INITIAL_RECENTS_COUNT = 5

let graphemesCache: Intl.Segmenter | null | undefined
const initialOf = (name: string) => {
  const trimmed = name.trim()
  if (!trimmed) return undefined
  if (graphemesCache === undefined) {
    graphemesCache =
      typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
        : null
  }
  if (graphemesCache) {
    return graphemesCache.segment(trimmed)[Symbol.iterator]().next().value?.segment.toLocaleUpperCase()
  }
  return Array.from(trimmed)[0]?.toLocaleUpperCase()
}

const rowMoreTriggerClass =
  "grid size-6 cursor-pointer place-items-center rounded-sm text-secondary outline-none transition-colors duration-fast hover:bg-hover hover:text-primary data-popup-open:bg-hover data-popup-open:text-primary"

const rowEnd =
  "pointer-events-none absolute end-1 top-1/2 -translate-y-1/2 flex gap-0 opacity-0 transition-opacity duration-fast group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-has-[[data-popup-open]]/row:pointer-events-auto group-has-[[data-popup-open]]/row:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100"

const rowBadgeHide =
  "group-hover/row:hidden group-focus-within/row:hidden group-has-[[data-popup-open]]/row:hidden pointer-coarse:hidden"

const rowTitleMask =
  "[--row-actions:--spacing(7)] group-hover/row:[mask-image:linear-gradient(to_left,transparent_var(--row-actions),black_calc(var(--row-actions)+--spacing(4)))] group-focus-within/row:[mask-image:linear-gradient(to_left,transparent_var(--row-actions),black_calc(var(--row-actions)+--spacing(4)))] group-has-[[data-popup-open]]/row:[mask-image:linear-gradient(to_left,transparent_var(--row-actions),black_calc(var(--row-actions)+--spacing(4)))]"

function readStoredNumber(key: string): number | null {
  const raw = withStorage("local", (storage) => storage.getItem(key))
  if (raw === null || raw === undefined) return null
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function writeStoredNumber(key: string, value: number): void {
  withStorage("local", (storage) => storage.setItem(key, String(Math.round(value))))
}

function isSubagentThreadSession(session: Session): boolean {
  const extra = session as Session & {
    readonly threadKind?: string
    readonly parentThreadId?: string | null
  }
  return extra.threadKind === "subagent" || Boolean(extra.parentThreadId)
}

function RenameField({
  session,
  onClose,
}: {
  readonly session: Session
  readonly onClose: () => void
}) {
  const label = getChatDisplayTitle(session.id, titleOf(session))
  const [draft, setDraft] = useState(label)
  const doneRef = useRef(false)

  const commit = (value: string | undefined) => {
    if (doneRef.current) return
    doneRef.current = true
    onClose()
    const title = value?.trim()
    if (!title || title === label) return
    void updateThread(session.id, { title }).catch((err) => {
      pushAppToast({
        type: "error",
        title: "Couldn’t rename chat",
        description: err instanceof Error ? err.message : String(err),
      })
    })
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation()
    if (e.key === "Enter") {
      e.preventDefault()
      commit(e.currentTarget.value)
    } else if (e.key === "Escape") {
      e.preventDefault()
      commit(undefined)
    }
  }

  return (
    <input
      autoFocus
      onFocus={(event) => event.currentTarget.select()}
      data-rename=""
      maxLength={200}
      aria-label="Chat name"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onKeyDown={handleKeyDown}
      onBlur={(e) => commit(e.currentTarget.value)}
      className="w-full min-w-0 border-0 bg-transparent p-0 text-base pointer-fine:text-body text-primary caret-(--cds-fill-accent) outline-none"
    />
  )
}

function DeleteChannelConfirmDialog({
  session,
  open,
  onOpenChange,
  onConfirm,
}: {
  readonly session: Session | null
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onConfirm: (session: Session) => void
}) {
  const label = session ? getChatDisplayTitle(session.id, titleOf(session)) : "chat"

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogPopup className="max-w-100">
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {label}?</AlertDialogTitle>
          <AlertDialogDescription>
            This permanently removes the chat and its message history. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose className={buttonClass("secondary", "sm")}>Cancel</AlertDialogClose>
          <Button
            size="sm"
            variant="primary"
            onClick={() => {
              if (!session) return
              onOpenChange(false)
              onConfirm(session)
            }}
          >
            Delete
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  )
}

function SectionRenameField({
  currentName,
  onCommit,
  onCancel,
}: {
  readonly currentName: string
  readonly onCommit: (nextName: string) => void
  readonly onCancel: () => void
}) {
  const [draft, setDraft] = useState(currentName)
  const doneRef = useRef(false)

  const finish = (value: string | undefined) => {
    if (doneRef.current) return
    doneRef.current = true
    const trimmed = value?.trim().slice(0, 80)
    if (!trimmed || trimmed === currentName) {
      onCancel()
      return
    }
    onCommit(trimmed)
  }

  return (
    <input
      autoFocus
      onFocus={(event) => event.currentTarget.select()}
      type="text"
      maxLength={80}
      aria-label="Section name"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === "Enter") {
          e.preventDefault()
          finish(e.currentTarget.value)
        } else if (e.key === "Escape") {
          e.preventDefault()
          finish(undefined)
        }
      }}
      onBlur={(e) => finish(e.currentTarget.value)}
      className="w-full min-w-0 border-0 bg-transparent p-0 text-base pointer-fine:text-body font-medium text-primary caret-(--cds-fill-accent) outline-none"
    />
  )
}

function SectionActionMenu({
  sectionName,
  currentTint,
  onStartRename,
  onChangeTint,
  onDelete,
}: {
  readonly sectionName: string
  readonly currentTint: SectionTintId
  readonly onStartRename: () => void
  readonly onChangeTint: (tint: SectionTintId) => void
  readonly onDelete: () => void
}) {
  return (
    <Menu>
      <MenuTrigger
        data-row-more=""
        aria-label={`More for ${sectionName} section`}
        className={rowMoreTriggerClass}
        onClick={(e) => {
          e.stopPropagation()
          hidePeek()
        }}
      >
        <AppIcon icon={MoreHorizontalIcon} size={15} />
      </MenuTrigger>
      <MenuContent side="bottom" align="start" className="w-44 p-1">
        <MenuItem onClick={() => requestAnimationFrame(onStartRename)}>
          <AppIcon icon={PencilEdit02Icon} size={14} strokeWidth={1.5} />
          <span data-slot="menu-item-label" className="min-w-0 truncate">
            Rename
          </span>
        </MenuItem>
        <div
          className="flex items-center justify-between px-2.5 py-1.5"
          role="radiogroup"
          aria-label="Section color"
        >
          {SECTION_TINTS.map((tint) => {
            const selected = currentTint === tint.id
            return (
              <button
                key={tint.id}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={tint.label}
                title={tint.label}
                onClick={(e) => {
                  e.stopPropagation()
                  onChangeTint(tint.id)
                }}
                className={cn(
                  "size-3 cursor-pointer rounded-full border-0 outline-none transition-opacity duration-fast",
                  tint.swatchClass,
                  selected
                    ? "opacity-100 shadow-[0_0_0_1.5px_var(--yk-bg-overlay),0_0_0_2.5px_var(--yk-text-primary)]"
                    : "opacity-65 hover:opacity-100",
                )}
              />
            )
          })}
        </div>
        <MenuSeparator />
        <MenuItem onClick={onDelete}>
          <AppIcon icon={Delete02Icon} size={14} strokeWidth={1.5} />
          <span data-slot="menu-item-label" className="min-w-0 truncate">
            Delete section
          </span>
        </MenuItem>
      </MenuContent>
    </Menu>
  )
}

function ChannelActionMenu({
  session,
  sections,
  onMoveToSection,
  onStartRename,
  onOpenIconPicker,
  onToggleArchive,
  onRequestDelete,
  triggerClassName,
  iconSize = 15,
  defaultOpen = false,
}: {
  readonly session: Session
  readonly sections: readonly SectionOption[]
  readonly onMoveToSection: (folder: string | null) => void
  readonly onStartRename: () => void
  readonly onOpenIconPicker: () => void
  readonly onToggleArchive: () => void
  readonly onRequestDelete: () => void
  readonly triggerClassName: string
  readonly iconSize?: number
  readonly defaultOpen?: boolean
}) {
  const label = getChatDisplayTitle(session.id, titleOf(session))
  const unread = Boolean(session.meta?.unread)
  const pinned = Boolean(session.meta?.pinned)
  const archived = Boolean(session.meta?.archived)
  const currentFolder = session.meta?.folder?.trim() || null

  const handleTogglePin = () => {
    void updateThread(session.id, { pinned: !pinned }).catch((err) => {
      pushAppToast({
        type: "error",
        title: "Couldn’t update pin",
        description: err instanceof Error ? err.message : String(err),
      })
    })
  }

  const handleToggleUnread = () => {
    void updateThread(session.id, { unread: !unread }).catch((err) => {
      pushAppToast({
        type: "error",
        title: "Couldn’t update unread state",
        description: err instanceof Error ? err.message : String(err),
      })
    })
  }

  return (
    <Menu defaultOpen={defaultOpen}>
      <MenuTrigger
        data-row-more=""
        aria-label={`More for the ${label} chat`}
        className={triggerClassName}
        onClick={(e) => {
          e.stopPropagation()
          hidePeek()
        }}
      >
        <AppIcon icon={MoreHorizontalIcon} size={iconSize} />
      </MenuTrigger>
      <MenuContent side="bottom" align="start">
        {!archived && (
          <MenuItem onClick={handleTogglePin}>
            <AppIcon icon={pinned ? PinOffIcon : PinIcon} size={15} />
            <span data-slot="menu-item-label" className="min-w-0 truncate">
              {pinned ? "Unpin" : "Pin"}
            </span>
          </MenuItem>
        )}
        {!archived && (
          <MenuSubmenu>
            <MenuSubmenuTrigger className={menuItemClass}>
              <AppIcon icon={Folder01Icon} size={15} strokeWidth={1.5} />
              <span data-slot="menu-item-label" className="min-w-0 flex-1 truncate">
                Move to section
              </span>
              <AppIcon icon={ArrowRight01Icon} size={14} className="ms-auto text-muted" />
            </MenuSubmenuTrigger>
            <MenuContent side="right" align="start" sideOffset={4}>
              {sections.length > 0 ? (
                sections.map((section) => {
                  const isCurrent = currentFolder === section.name
                  return (
                    <MenuItem
                      key={section.name}
                      onClick={() => {
                        if (!isCurrent) onMoveToSection(section.name)
                      }}
                    >
                      <AppIcon icon={Folder01Icon} size={14} strokeWidth={1.5} className={section.inkClass} />
                      <span data-slot="menu-item-label" className="min-w-0 flex-1 truncate">
                        {section.name}
                      </span>
                      {isCurrent && (
                        <AppIcon icon={Tick01Icon} size={14} className="ms-auto text-primary" />
                      )}
                    </MenuItem>
                  )
                })
              ) : (
                <MenuItem disabled>
                  <span className="text-muted">No sections yet</span>
                </MenuItem>
              )}
              {currentFolder && (
                <>
                  <MenuSeparator />
                  <MenuItem onClick={() => onMoveToSection(null)}>
                    <AppIcon icon={Cancel01Icon} size={14} className="text-secondary" />
                    <span data-slot="menu-item-label" className="min-w-0 truncate">
                      Remove from section
                    </span>
                  </MenuItem>
                </>
              )}
            </MenuContent>
          </MenuSubmenu>
        )}
        <MenuItem onClick={() => requestAnimationFrame(onStartRename)}>
          <AppIcon icon={PencilEdit02Icon} size={15} />
          <span data-slot="menu-item-label" className="min-w-0 truncate">
            Rename
          </span>
        </MenuItem>
        <MenuItem onClick={onOpenIconPicker}>
          <AppIcon icon={PaintBoardIcon} size={15} />
          <span data-slot="menu-item-label" className="min-w-0 truncate">
            Icon &amp; color…
          </span>
        </MenuItem>
        {!archived && (
          <MenuItem onClick={handleToggleUnread}>
            <AppIcon icon={unread ? MailOpen01Icon : Mail01Icon} size={15} />
            <span data-slot="menu-item-label" className="min-w-0 truncate">
              {unread ? "Mark read" : "Mark unread"}
            </span>
          </MenuItem>
        )}
        {!archived && session.id !== MAIN_THREAD_ID && (
          <MenuItem
            onClick={() => {
              void callBackend("channel.subscriptions.set", {
                sourceThreadId: session.id,
                mode: "replies",
                delivery: "wake",
              })
                .then(() => {
                  pushAppToast({
                    type: "info",
                    title: "Yuki will watch this chat",
                    description: `Replies and failures in ${label} will push to Yuki.`,
                  })
                })
                .catch(() => undefined)
            }}
          >
            <AppIcon icon={Notification01Icon} size={15} />
            <span data-slot="menu-item-label" className="min-w-0 truncate">
              Notify Yuki on replies
            </span>
          </MenuItem>
        )}
        <MenuSeparator />
        <MenuItem onClick={onToggleArchive}>
          <AppIcon icon={Archive01Icon} size={15} />
          <span data-slot="menu-item-label" className="min-w-0 truncate">
            {archived ? "Unarchive" : "Archive"}
          </span>
        </MenuItem>
        <MenuItem onClick={onRequestDelete}>
          <AppIcon icon={Delete02Icon} size={15} />
          <span data-slot="menu-item-label" className="min-w-0 truncate">
            Delete
          </span>
        </MenuItem>
      </MenuContent>
    </Menu>
  )
}

/** Avoids mounting a Base UI Menu + Submenu + 10 MenuItems for every sidebar row on boot. */
function LazyChannelActionMenu(props: {
  readonly session: Session
  readonly sections: readonly SectionOption[]
  readonly onMoveToSection: (folder: string | null) => void
  readonly onStartRename: () => void
  readonly onOpenIconPicker: () => void
  readonly onToggleArchive: () => void
  readonly onRequestDelete: () => void
  readonly triggerClassName: string
  readonly iconSize?: number
}) {
  const [mounted, setMounted] = useState(false)
  if (mounted) {
    return <ChannelActionMenu {...props} defaultOpen />
  }
  const label = getChatDisplayTitle(props.session.id, titleOf(props.session))
  return (
    <button
      type="button"
      data-row-more=""
      aria-label={`More for the ${label} chat`}
      aria-haspopup="menu"
      aria-expanded={false}
      className={props.triggerClassName}
      onClick={(e) => {
        e.stopPropagation()
        hidePeek()
        setMounted(true)
      }}
    >
      <AppIcon icon={MoreHorizontalIcon} size={props.iconSize ?? 15} />
    </button>
  )
}

function InlineSubagentFaces({
  threadId,
  hideOnHover = true,
  activeOnly = false,
}: {
  readonly threadId: string
  readonly hideOnHover?: boolean
  readonly activeOnly?: boolean
}) {
  const badges = useThreadSidebarSubagents(threadId)
  const sorted = useMemo(() => {
    const active = badges.filter((b) => b.status === "running" || b.status === "queued")
    const list = activeOnly ? active : active.length > 0 ? active : badges
    return list.slice(0, 3)
  }, [activeOnly, badges])

  if (sorted.length === 0) return null

  const activeCount = badges.filter((b) => b.status === "running" || b.status === "queued").length
  const ariaLabel =
    activeCount > 0
      ? `${activeCount} active ${activeCount === 1 ? "subagent" : "subagents"}`
      : `${badges.length} ${badges.length === 1 ? "subagent" : "subagents"}`

  return (
    <span
      aria-label={ariaLabel}
      className={cn(
        "flex shrink-0 items-center gap-[2px]",
        hideOnHover && "group-hover/row:hidden group-has-[[data-popup-open]]/row:hidden",
      )}
    >
      {sorted.map((badge) => (
        <YukiMonoFace
          key={badge.taskId}
          name={badge.title || badge.taskId}
          hue={badge.hue}
          status={badge.status}
          size={15}
          bg="var(--yk-bg)"
          showDot={false}
        />
      ))}
    </span>
  )
}

function ChannelRow({
  session,
  open,
  renaming,
  draggableToPin,
  sections,
  onMoveToSection,
  onStartRename,
  onFinishRename,
  onOpenIconPicker,
  onToggleArchive,
  onRequestDelete,
  onSelect,
  onDragPinState,
  onCommitPin,
  onDragChatStart,
  onDragChatEnd,
}: {
  readonly session: Session
  readonly open: boolean
  readonly renaming: boolean
  readonly draggableToPin: boolean
  readonly sections: readonly SectionOption[]
  readonly onMoveToSection: (folder: string | null) => void
  readonly onStartRename: () => void
  readonly onFinishRename: () => void
  readonly onOpenIconPicker: () => void
  readonly onToggleArchive: () => void
  readonly onRequestDelete: () => void
  readonly onSelect: () => void
  readonly onDragPinState: (overPins: boolean) => void
  readonly onCommitPin: (id: string) => void
  readonly onDragChatStart?: (id: string) => void
  readonly onDragChatEnd?: () => void
}) {
  // Hard rule: non-pinned chats NEVER change icon from BubbleChatIcon.
  const hasCustomIcon = Boolean(
    session.meta?.pinned && session.meta?.icon && isChannelIcon(session.meta.icon),
  )
  const g = glyphOf(session)
  const GlyphIcon = g.Icon
  const label = getChatDisplayTitle(session.id, titleOf(session))
  const unread = Boolean(session.meta?.unread)
  const subagents = useThreadSidebarSubagents(session.id)
  const hasActiveSubagents = subagents.some(
    (badge) => badge.status === "running" || badge.status === "queued",
  )
  const orbStatus =
    session.status === "working" || session.status === "needs" || session.status === "failed"
      ? session.status
      : session.busy
        ? "working"
        : null

  const rowRef = useRef<HTMLLIElement>(null)
  const warmTimerRef = useRef<number | undefined>(undefined)
  const suppressClickRef = useRef(false)
  const pointerDownRef = useRef<{ readonly x: number; readonly y: number; handled: boolean } | null>(null)
  const pointerFallbackTimerRef = useRef<number | undefined>(undefined)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- cancels the pending hover-warm timer on unmount
  useEffect(
    () => () => {
      clearTimeout(warmTimerRef.current)
      clearTimeout(pointerFallbackTimerRef.current)
    },
    [],
  )

  const handlePointerDown = (e: ReactPointerEvent<HTMLAnchorElement>) => {
    if (renaming) return

    if (e.pointerType !== "touch" && e.button === 0) {
      pointerDownRef.current = { x: e.clientX, y: e.clientY, handled: false }
    }

    if (e.pointerType === "touch") {
      const target = rowRef.current
      const startX = e.clientX
      const startY = e.clientY
      let canceled = false
      const holdTimer = window.setTimeout(() => {
        if (canceled || !target) return
        suppressClickRef.current = true
        target.querySelector<HTMLElement>("[data-row-more]")?.click()
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            suppressClickRef.current = false
          }),
        )
      }, behavior.holdMs)

      const cancelHold = () => {
        canceled = true
        clearTimeout(holdTimer)
        window.removeEventListener("pointermove", onMove)
        window.removeEventListener("pointerup", cancelHold)
        window.removeEventListener("pointercancel", cancelHold)
      }
      const onMove = (ev: PointerEvent) => {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > limits["swipe-intent"]) {
          cancelHold()
        }
      }
      window.addEventListener("pointermove", onMove, { passive: true })
      window.addEventListener("pointerup", cancelHold, { once: true })
      window.addEventListener("pointercancel", cancelHold, { once: true })
      return
    }

    if (!draggableToPin || e.button !== 0 || e.pointerType !== "mouse") return
    const li = rowRef.current
    if (!li) return

    const startX = e.clientX
    const startY = e.clientY
    let axis: "x" | "y" | undefined
    let ghost: HTMLElement | null = null
    let overPins = false

    const cleanup = (didDrag: boolean) => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
      window.removeEventListener("pointercancel", onCancel)
      window.removeEventListener("keydown", onKey)
      onDragPinState(false)
      if (didDrag) {
        suppressClickRef.current = true
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            suppressClickRef.current = false
          }),
        )
      }
    }

    const hitPinsZone = (clientX: number, clientY: number) => {
      const pinsEl = document.querySelector<HTMLElement>("[data-pins]")
      if (pinsEl) {
        const rect = pinsEl.getBoundingClientRect()
        return (
          clientX >= rect.left - 12 &&
          clientX <= rect.right + 12 &&
          clientY >= rect.top - 16 &&
          clientY <= rect.bottom + 16
        )
      }
      const navEl = li.closest("nav")
      if (!navEl) return false
      const navRect = navEl.getBoundingClientRect()
      return (
        clientX >= navRect.left &&
        clientX <= navRect.right &&
        clientY >= navRect.top + 40 &&
        clientY <= navRect.top + 150
      )
    }

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY
      if (!axis) {
        axis = lockAxis(dx, dy)
        if (!axis) return
        if (axis === "x") {
          cleanup(false)
          return
        }
        hidePeek()
        const rect = li.getBoundingClientRect()
        const clone = li.cloneNode(true) as HTMLElement
        clone.style.position = "fixed"
        clone.style.left = `${rect.left}px`
        clone.style.top = `${rect.top}px`
        clone.style.width = `${rect.width}px`
        clone.style.margin = "0"
        clone.style.zIndex = "50"
        clone.style.pointerEvents = "none"
        clone.style.opacity = "0.92"
        clone.style.borderRadius = "6px"
        clone.style.background = "var(--cds-surface-popover)"
        clone.style.boxShadow = "0 12px 30px rgb(0 0 0 / 0.4)"
        document.body.appendChild(clone)
        ghost = clone
      }
      if (ghost) {
        ghost.style.transform = `translate3d(0, ${dy}px, 0)`
        const nowOver = hitPinsZone(ev.clientX, ev.clientY)
        if (nowOver !== overPins) {
          overPins = nowOver
          onDragPinState(nowOver)
        }
      }
    }

    const onUp = () => {
      const didDrag = ghost !== null
      if (ghost) {
        const gEl = ghost
        if (overPins) {
          const pinsEl = document.querySelector<HTMLElement>("[data-pins]")
          const targetRect = pinsEl?.getBoundingClientRect()
          const ghostRect = gEl.getBoundingClientRect()
          const toX = targetRect ? targetRect.left + targetRect.width / 2 - ghostRect.left - ghostRect.width / 2 : 0
          const toY = targetRect ? targetRect.top + targetRect.height / 2 - ghostRect.top - ghostRect.height / 2 : -40
          const anim = gEl.animate(
            [
              { transform: gEl.style.transform, opacity: 0.92 },
              { transform: `translate3d(${toX}px, ${toY}px, 0) scale(0.7)`, opacity: 0 },
            ],
            { duration: 180, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", fill: "forwards" },
          )
          anim.onfinish = () => gEl.remove()
          onCommitPin(session.id)
        } else {
          gEl.remove()
        }
        ghost = null
      }
      cleanup(didDrag)
    }

    const onCancel = () => {
      ghost?.remove()
      ghost = null
      cleanup(false)
    }

    const onKey = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault()
        onCancel()
      }
    }

    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp, { once: true })
    window.addEventListener("pointercancel", onCancel, { once: true })
    window.addEventListener("keydown", onKey)
  }

  return (
    <li
      ref={rowRef}
      data-row-wrap=""
      data-id={session.id}
      draggable={!renaming}
      onDragStart={(e) => {
        if (renaming) return
        const down = pointerDownRef.current
        if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 10) {
          e.preventDefault()
          return
        }
        hidePeek()
        e.dataTransfer.setData("application/x-kiko-chat-id", session.id)
        e.dataTransfer.effectAllowed = "move"
        onDragChatStart?.(session.id)
      }}
      onDragEnd={(e) => {
        onDragChatEnd?.()
        const down = pointerDownRef.current
        if (
          down &&
          !down.handled &&
          !renaming &&
          !suppressClickRef.current &&
          Math.hypot(e.clientX - down.x, e.clientY - down.y) < 10
        ) {
          down.handled = true
          hidePeek()
          onSelect()
        }
      }}
      className={cn(
        "group/row relative rounded-[var(--yk-radius-card)] transition-colors duration-fast",
        open
          ? "bg-selected [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover [--yk-bg:var(--yk-n-5)]"
          : "hover:bg-hover active:bg-pressed hover:[--yk-bg:var(--yk-n-4)]",
      )}
      onContextMenu={(e) => {
        e.preventDefault()
        hidePeek()
        e.currentTarget.querySelector<HTMLElement>("[data-row-more]")?.click()
      }}
    >
      <a
        href={KIKO_ROUTES.chat(session.id)}
        data-row=""
        draggable={false}
        className="flex h-8 w-full min-w-0 cursor-pointer select-none items-center gap-2.5 rounded-[var(--yk-radius-card)] px-2.5 text-start text-body no-underline outline-none"
        aria-current={open ? "page" : undefined}
        aria-label={`${label} chat`}
        onPointerDown={handlePointerDown}
        onPointerUp={(e) => {
          const down = pointerDownRef.current
          if (
            !down ||
            down.handled ||
            e.button !== 0 ||
            renaming ||
            suppressClickRef.current ||
            Math.hypot(e.clientX - down.x, e.clientY - down.y) >= 10
          ) {
            return
          }
          clearTimeout(pointerFallbackTimerRef.current)
          pointerFallbackTimerRef.current = window.setTimeout(() => {
            if (pointerDownRef.current === down && !down.handled && !suppressClickRef.current) {
              down.handled = true
              hidePeek()
              onSelect()
            }
          }, 0)
        }}
        onPointerEnter={(e) => {
          clearTimeout(warmTimerRef.current)
          warmTimerRef.current = window.setTimeout(
            () => warmThread(session.id),
            limits["preload-intent-ms"],
          )
          peekEnter(session, e.currentTarget, "side")
        }}
        onPointerLeave={() => {
          clearTimeout(warmTimerRef.current)
          peekLeave()
        }}
        onBlur={() => {
          clearTimeout(warmTimerRef.current)
        }}
        onClick={(e) => {
          e.preventDefault()
          if (pointerDownRef.current) pointerDownRef.current.handled = true
          clearTimeout(pointerFallbackTimerRef.current)
          hidePeek()
          if (suppressClickRef.current) return
          if (!renaming) onSelect()
        }}
        onDoubleClick={() => onStartRename()}
      >
        <span className="grid size-4.5 flex-none place-items-center">
          {hasCustomIcon ? (
            <GlyphIcon size={16} className="size-4" />
          ) : (
            <AppIcon icon={BubbleChatIcon} size={16} strokeWidth={1.5} className="text-muted" />
          )}
        </span>
        <span
          dir={dirOf(label)}
          title={renaming ? undefined : label}
          className={cn(
            "min-w-0 flex-1 truncate font-medium",
            rowTitleMask,
            open ? "text-primary" : "text-primary/90",
          )}
        >
          {renaming ? <RenameField session={session} onClose={onFinishRename} /> : label}
        </span>
        {orbStatus === "needs" ? (
          <span
            aria-label="Needs you"
            className={cn("size-[7px] flex-none rounded-full bg-[var(--yk-unread)]", rowBadgeHide)}
          />
        ) : subagents.length > 0 && (hasActiveSubagents || !orbStatus) ? (
          <InlineSubagentFaces threadId={session.id} />
        ) : orbStatus ? (
          <span className={cn("flex-none", rowBadgeHide)}>
            <Orb status={orbStatus} />
          </span>
        ) : unread && !open ? (
          <span
            aria-label="Unread"
            className={cn("size-[7px] flex-none rounded-full bg-[var(--yk-unread)]", rowBadgeHide)}
          />
        ) : null}
      </a>
      <span data-part="row-end" className={rowEnd}>
        <LazyChannelActionMenu
          session={session}
          sections={sections}
          onMoveToSection={onMoveToSection}
          onStartRename={onStartRename}
          onOpenIconPicker={onOpenIconPicker}
          onToggleArchive={onToggleArchive}
          onRequestDelete={onRequestDelete}
          triggerClassName={rowMoreTriggerClass}
        />
      </span>
    </li>
  )
}

function SettingsMenu({
  owner,
  onOpenShortcuts,
}: {
  readonly owner: OwnerProfile | null
  readonly onOpenShortcuts: () => void
}) {
  const displayName = owner?.name || "Owner"
  const { signOut } = useKikoAuth()

  return (
    <Menu>
      <MenuTrigger
        className="grid size-7 flex-none cursor-pointer place-items-center rounded-[var(--yk-radius-card)] text-secondary outline-none transition-colors duration-fast hover:bg-hover hover:text-primary active:bg-pressed aria-expanded:bg-hover data-popup-open:bg-hover"
        aria-label="Settings and account"
      >
        <AppIcon icon={ArrowDown01Icon} size={16} strokeWidth={1.5} className="text-secondary" />
      </MenuTrigger>
      <MenuContent side="top" align="end" className="w-65.5">
        <div className="flex items-center gap-2 px-2.5 pt-1.5 pb-2">
          <span
            skullet-block=""
            className="grid size-avatar-sm flex-none place-items-center rounded-full bg-(--cds-fill-warning) text-2xs leading-none font-semibold text-inverse"
            aria-hidden="true"
          >
            {initialOf(displayName) ?? "O"}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-body font-control text-primary">{displayName}</div>
            {owner?.email && (
              <div className="truncate text-caption text-secondary">{owner.email}</div>
            )}
          </div>
        </div>
        <MenuSeparator />
        <MenuItem onClick={() => useWorkspaceStore.getState().openSettings("general")}>
          <AppIcon icon={Settings01Icon} size={15} />
          <span data-slot="menu-item-label" className="min-w-0 truncate">
            Settings
          </span>
          <MenuShortcut>⌘,</MenuShortcut>
        </MenuItem>
        <MenuItem onClick={onOpenShortcuts}>
          <AppIcon icon={KeyboardIcon} size={15} />
          <span data-slot="menu-item-label" className="min-w-0 truncate">
            Keyboard shortcuts
          </span>
          <MenuShortcut>⌘ /</MenuShortcut>
        </MenuItem>
        <MenuSeparator />
        <MenuSeparator />
        <MenuItem
          onClick={() => {
            void signOut().catch((err) => {
              pushAppToast({
                type: "error",
                title: "Couldn’t log out",
                description: err instanceof Error ? err.message : String(err),
              })
            })
          }}
        >
          <AppIcon icon={Logout01Icon} size={15} />
          <span data-slot="menu-item-label" className="min-w-0 truncate">
            Log out
          </span>
        </MenuItem>
      </MenuContent>
    </Menu>
  )
}

const SIDEBAR_SKELETON_WIDTHS = ["58%", "74%", "46%", "66%", "52%"] as const

function useIsMobileViewport(): boolean {
  const [mobile, setMobile] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth < 768 : false,
  )
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- tracks desktop vs mobile breakpoint so closed mobile sidebar skips rendering
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const mq = window.matchMedia("(max-width: 767px)")
    setMobile(mq.matches)
    const onChange = (event: MediaQueryListEvent) => setMobile(event.matches)
    mq.addEventListener("change", onChange)
    return () => mq.removeEventListener("change", onChange)
  }, [])
  return mobile
}

export const LeftSidebar = memo(function LeftSidebar(props: LeftSidebarProps) {
  const sidebarOpen = useWorkspaceStore((s) => s.sidebarOpen)
  const isMobile = useIsMobileViewport()

  // On mobile cold boot, the sidebar starts closed: skip mounting all sidebar rows, hooks, and icons until opened.
  if (!props.peek && !sidebarOpen && isMobile) {
    return (
      <aside
        data-app-sidebar=""
        data-collapsed=""
        inert
        className={cn("relative min-h-0 w-0 flex-none overflow-hidden bg-canvas opacity-0", props.className)}
      />
    )
  }

  return <LeftSidebarContent {...props} />
})

function LeftSidebarContent({
  onNavigateThread,
  peek = false,
  onPeekPointerEnter,
  onPeekPointerLeave,
  onPeekClose,
  className,
}: LeftSidebarProps) {
  const sessions = useSessions()
  const sessionsLoaded = useAppStore((s) => s.sessionsLoaded)
  const activeThreadId = useActiveThreadId()
  const activeSubagent = useSubagentByChildThread(activeThreadId)
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const navigate = useNavigate()
  const isRoutinesRoute =
    pathname.startsWith(KIKO_ROUTES.routines()) || pathname.startsWith("/scheduled")
  const isExploreRoute =
    pathname === KIKO_ROUTES.explore() || pathname.startsWith(`${KIKO_ROUTES.explore()}/`)
  const isNonThreadRoute = isRoutinesRoute || isExploreRoute
  const effectiveActiveThreadId = isNonThreadRoute
    ? null
    : (activeSubagent?.parentThreadId ?? activeThreadId)
  const owner = useOwner()
  const { data: routines = [] } = useRoutinesQuery()
  const routinesDisabled = useIsBuiltinDisabled("@tock/routines")
  const exploreDisabled = useIsBuiltinDisabled("@tock/mcp")

  const sidebarOpen = useWorkspaceStore((s) => s.sidebarOpen)
  const setStoreSidebarWidth = useWorkspaceStore((s) => s.setSidebarWidth)
  const setPaletteOpen = useWorkspaceStore((s) => s.setPaletteOpen)
  const setShortcutsOpen = useWorkspaceStore((s) => s.setShortcutsOpen)
  const toggleSidebar = useWorkspaceStore((s) => s.toggleSidebar)

  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [iconPickerSession, setIconPickerSession] = useState<Session | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null)
  const [showAllRecents, setShowAllRecents] = useState(false)
  const [draggingChatId, setDraggingChatId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  const [droppingPin, setDroppingPin] = useState(false)
  const [undoNotice, setUndoNotice] = useState<UndoNotice | null>(null)
  const [chatFilter, setChatFilter] = useState<SidebarFilter>("all")
  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlySet<string>>(() => new Set())
  const storedSections = useStoredSections()
  const [renamingSection, setRenamingSection] = useState<string | null>(null)

  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === "undefined" ? 1280 : window.innerWidth,
  )
  const [localWidth, setLocalWidth] = useState<number>(
    () => readStoredNumber(THREAD_SIDEBAR_WIDTH_STORAGE_KEY) ?? DEFAULT_SIDEBAR_WIDTH,
  )

  const asideRef = useRef<HTMLElement>(null)
  const undoTimerRef = useRef<number | undefined>(undefined)
  const mainWarmTimerRef = useRef<number | undefined>(undefined)

  const minSidebarWidth = MIN_SIDEBAR_WIDTH
  const maxSidebarWidth = Math.min(
    MAX_SIDEBAR_WIDTH,
    resolveThreadSidebarMaximumWidth(viewportWidth, minSidebarWidth),
  )
  const renderedWidth = clampThreadSidebarWidth(localWidth, minSidebarWidth, maxSidebarWidth)

  const commitSidebarWidth = useCallback(
    (next: number) => {
      const clamped = clampThreadSidebarWidth(
        next,
        minSidebarWidth,
        Math.min(
          MAX_SIDEBAR_WIDTH,
          resolveThreadSidebarMaximumWidth(
            typeof window === "undefined" ? viewportWidth : window.innerWidth,
            minSidebarWidth,
          ),
        ),
      )
      setLocalWidth(clamped)
      writeStoredNumber(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, clamped)
      setStoreSidebarWidth?.(clamped)
      asideRef.current?.style.setProperty("--sidebar-width", `${clamped}px`)
    },
    [minSidebarWidth, setStoreSidebarWidth, viewportWidth],
  )

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- window resize listener keeps the viewport width in step
  useEffect(() => {
    if (typeof window === "undefined") return
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener("resize", onResize, { passive: true })
    return () => window.removeEventListener("resize", onResize)
  }, [])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- writes the sidebar width CSS variable onto the aside DOM node
  useEffect(() => {
    asideRef.current?.style.setProperty("--sidebar-width", `${renderedWidth}px`)
  }, [renderedWidth])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- cancels the undo and warm timers on unmount
  useEffect(() => {
    return () => {
      clearTimeout(undoTimerRef.current)
      clearTimeout(mainWarmTimerRef.current)
    }
  }, [])

  const mainSession = useMemo(
    () => sessions.find((s) => s.id === MAIN_THREAD_ID) ?? null,
    [sessions],
  )
  const mainPeekSession = useMemo<Session>(
    () =>
      mainSession ?? {
        id: MAIN_THREAD_ID,
        title: MAIN_CHAT_NAME,
        preview: "",
        messageCount: 0,
        updatedAt: null,
        busy: false,
        status: "idle",
        needs: null,
        needsKind: null,
        meta: noMeta,
      },
    [mainSession],
  )
  const mainSubagents = useThreadSidebarSubagents(MAIN_THREAD_ID)
  const activeMainSubagents = useMemo(
    () => mainSubagents.filter((b) => b.status === "running" || b.status === "queued"),
    [mainSubagents],
  )

  const channels = useMemo(
    () =>
      sessions.filter(
        (s) => s.id !== MAIN_THREAD_ID && !s.meta?.archived && !isSubagentThreadSession(s),
      ),
    [sessions],
  )
  const archivedChannels = useMemo(
    () =>
      sessions.filter(
        (s) => s.id !== MAIN_THREAD_ID && Boolean(s.meta?.archived) && !isSubagentThreadSession(s),
      ),
    [sessions],
  )

  const hasActiveFilter = chatFilter !== "all"

  const filterableChannels = useMemo(
    () => channels.filter((s) => Boolean(s.meta?.pinned) || Boolean(s.meta?.folder?.trim()) || !isEmptyDraftChat(s)),
    [channels],
  )

  const filterCounts = useMemo(() => {
    let running = 0
    let needs = 0
    let pinned = 0
    for (const s of filterableChannels) {
      if (isSessionRunning(s)) running++
      if (isSessionNeedsYou(s)) needs++
      if (s.meta?.pinned) pinned++
    }
    return {
      all: filterableChannels.length,
      running,
      needs,
      pinned,
    }
  }, [filterableChannels])

  const filteredChannels = useMemo(
    () => filterableChannels.filter((s) => matchesSidebarFilter(s, chatFilter)),
    [chatFilter, filterableChannels],
  )

  const allSectionOptions = useMemo<readonly SectionOption[]>(() => {
    const byLower = new Map<string, SectionOption>()
    for (const stored of storedSections) {
      byLower.set(stored.name.toLowerCase(), {
        name: stored.name,
        tint: stored.tint,
        inkClass: sectionInkClass(stored.tint),
      })
    }
    for (const session of channels) {
      const folder = session.meta?.folder?.trim()
      if (!folder) continue
      const key = folder.toLowerCase()
      if (byLower.has(key)) continue
      const tint = defaultTintForSectionName(folder)
      byLower.set(key, {
        name: folder,
        tint,
        inkClass: sectionInkClass(tint),
      })
    }
    return Array.from(byLower.values())
  }, [channels, storedSections])

  const folderGroups = useMemo<readonly SectionFolderGroup[]>(() => {
    const grouped = new Map<string, Session[]>()
    for (const session of filteredChannels) {
      const folder = session.meta?.folder?.trim()
      if (!folder) continue
      const key = folder.toLowerCase()
      const existing = grouped.get(key)
      if (existing) {
        existing.push(session)
      } else {
        grouped.set(key, [session])
      }
    }
    const groups = allSectionOptions.map((option) => ({
      ...option,
      sessions: grouped.get(option.name.toLowerCase()) ?? [],
    }))
    return hasActiveFilter
      ? groups.filter((g) => g.sessions.length > 0 || g.name === renamingSection)
      : groups
  }, [allSectionOptions, filteredChannels, hasActiveFilter, renamingSection])

  const pinnedChannels = useMemo(
    () => filteredChannels.filter((s) => Boolean(s.meta?.pinned) && !s.meta?.folder?.trim()),
    [filteredChannels],
  )
  const unpinnedChannels = useMemo(
    () =>
      filteredChannels.filter(
        (s) => !s.meta?.pinned && !s.meta?.folder?.trim() && !isEmptyDraftChat(s),
      ),
    [filteredChannels],
  )

  const visibleUnpinnedChannels = useMemo(() => {
    if (hasActiveFilter || showAllRecents || unpinnedChannels.length <= INITIAL_RECENTS_COUNT) {
      return unpinnedChannels
    }
    const head = unpinnedChannels.slice(0, INITIAL_RECENTS_COUNT)
    if (head.some((s) => s.id === effectiveActiveThreadId)) return head
    const active = unpinnedChannels.find((s) => s.id === effectiveActiveThreadId)
    return active ? [...head, active] : head
  }, [effectiveActiveThreadId, hasActiveFilter, showAllRecents, unpinnedChannels])

  const filteredArchivedChannels = useMemo(
    () =>
      hasActiveFilter
        ? archivedChannels.filter((s) => matchesSidebarFilter(s, chatFilter))
        : archivedChannels,
    [archivedChannels, chatFilter, hasActiveFilter],
  )

  const routineRunningCount = useMemo(
    () => routines.filter((r) => r.hasActiveRun || r.lastRunStatus === "running").length,
    [routines],
  )
  const routineFailedCount = useMemo(
    () => routines.filter((r) => r.enabled && r.lastRunStatus === "failed").length,
    [routines],
  )
  const routineAttentionCount = routineRunningCount + routineFailedCount

  const toggleFolderCollapsed = useCallback((folderName: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folderName)) {
        next.delete(folderName)
      } else {
        next.add(folderName)
      }
      return next
    })
  }, [])

  const updateStoredSections = useCallback(
    (updater: (prev: readonly StoredSection[]) => readonly StoredSection[]) => {
      setStoredSectionsSnapshot(updater)
    },
    [],
  )

  const handleCreateSection = useCallback(() => {
    const name = nextAvailableSectionName(allSectionOptions)
    const tint = nextSectionTint(allSectionOptions)
    updateStoredSections((prev) => [...prev, { name, tint }])
    setCollapsedFolders((prev) => {
      if (!prev.has(name)) return prev
      const next = new Set(prev)
      next.delete(name)
      return next
    })
    setRenamingSection(name)
  }, [allSectionOptions, updateStoredSections])

  const handleChangeSectionTint = useCallback(
    (sectionName: string, tint: SectionTintId) => {
      updateStoredSections((prev) => {
        const idx = prev.findIndex(
          (entry) => entry.name.toLowerCase() === sectionName.toLowerCase(),
        )
        if (idx >= 0) {
          return prev.map((entry, i) => (i === idx ? { ...entry, tint } : entry))
        }
        return [...prev, { name: sectionName, tint }]
      })
    },
    [updateStoredSections],
  )

  const handleRenameSection = useCallback(
    (oldName: string, nextNameRaw: string) => {
      setRenamingSection(null)
      const nextName = nextNameRaw.trim().slice(0, 80)
      if (!nextName || nextName === oldName) return
      const isDuplicate = allSectionOptions.some(
        (opt) =>
          opt.name.toLowerCase() !== oldName.toLowerCase() &&
          opt.name.toLowerCase() === nextName.toLowerCase(),
      )
      if (isDuplicate) {
        pushAppToast({
          type: "error",
          title: "A section with that name already exists",
          description: `“${nextName}” is already used by another section.`,
        })
        return
      }

      const existingTint =
        allSectionOptions.find((opt) => opt.name === oldName)?.tint ??
        defaultTintForSectionName(oldName)

      updateStoredSections((prev) => {
        const filtered = prev.filter(
          (entry) =>
            entry.name.toLowerCase() !== oldName.toLowerCase() &&
            entry.name.toLowerCase() !== nextName.toLowerCase(),
        )
        const idx = prev.findIndex((entry) => entry.name.toLowerCase() === oldName.toLowerCase())
        const renamed: StoredSection = { name: nextName, tint: existingTint }
        if (idx >= 0) {
          const insertAt = Math.min(idx, filtered.length)
          return [...filtered.slice(0, insertAt), renamed, ...filtered.slice(insertAt)]
        }
        return [...filtered, renamed]
      })

      setCollapsedFolders((prev) => {
        if (!prev.has(oldName)) return prev
        const next = new Set(prev)
        next.delete(oldName)
        next.add(nextName)
        return next
      })

      const affected = sessions.filter(
        (s) => s.meta?.folder?.trim().toLowerCase() === oldName.toLowerCase(),
      )
      if (affected.length > 0) {
        void Promise.all(
          affected.map((s) => updateThread(s.id, { folder: nextName })),
        ).catch((err) => {
          pushAppToast({
            type: "error",
            title: "Couldn’t rename section",
            description: err instanceof Error ? err.message : String(err),
          })
        })
      }
    },
    [allSectionOptions, sessions, updateStoredSections],
  )

  const handleDeleteSection = useCallback(
    (sectionName: string) => {
      updateStoredSections((prev) =>
        prev.filter((entry) => entry.name.toLowerCase() !== sectionName.toLowerCase()),
      )
      setCollapsedFolders((prev) => {
        if (!prev.has(sectionName)) return prev
        const next = new Set(prev)
        next.delete(sectionName)
        return next
      })
      if (renamingSection === sectionName) {
        setRenamingSection(null)
      }
      const affected = sessions.filter(
        (s) => s.meta?.folder?.trim().toLowerCase() === sectionName.toLowerCase(),
      )
      if (affected.length > 0) {
        void Promise.all(
          affected.map((s) => updateThread(s.id, { folder: null })),
        ).catch((err) => {
          pushAppToast({
            type: "error",
            title: "Couldn’t remove chats from section",
            description: err instanceof Error ? err.message : String(err),
          })
        })
      }
    },
    [renamingSection, sessions, updateStoredSections],
  )

  const handleMoveToSection = useCallback(
    (session: Session, folder: string | null) => {
      if (folder) {
        setCollapsedFolders((prev) => {
          if (!prev.has(folder)) return prev
          const next = new Set(prev)
          next.delete(folder)
          return next
        })
      }
      void updateThread(session.id, { folder }).catch((err) => {
        pushAppToast({
          type: "error",
          title: folder ? `Couldn’t move to ${folder}` : "Couldn’t remove from section",
          description: err instanceof Error ? err.message : String(err),
        })
      })
    },
    [],
  )

  const isEverything =
    !isNonThreadRoute && (!effectiveActiveThreadId || effectiveActiveThreadId === MAIN_THREAD_ID)

  const handleNavigatePath = useCallback(
    (to: ReturnType<typeof KIKO_ROUTES.routines> | ReturnType<typeof KIKO_ROUTES.explore>) => {
      hidePeek()
      useWorkspaceStore.getState().revealMainForNavigation()
      void navigate({ to: to as never })
      if (peek) {
        onPeekClose?.()
      } else if (
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(max-width: 767px)").matches
      ) {
        toggleSidebar(false)
      }
    },
    [navigate, onPeekClose, peek, toggleSidebar],
  )

  const handleSelectThread = useCallback(
    (id: string) => {
      hidePeek()
      useWorkspaceStore.getState().revealMainForNavigation()
      openThread(id)
      onNavigateThread(id)
      if (peek) {
        onPeekClose?.()
      } else if (
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(max-width: 767px)").matches
      ) {
        toggleSidebar(false)
      }
    },
    [onNavigateThread, onPeekClose, peek, toggleSidebar],
  )

  const handleCreateChat = useCallback(() => {
    const id = createChannel("")
    handleSelectThread(id)
  }, [handleSelectThread])

  const handleCommitPin = useCallback((id: string) => {
    void updateThread(id, { pinned: true }).catch((err) => {
      pushAppToast({
        type: "error",
        title: "Couldn’t pin chat",
        description: err instanceof Error ? err.message : String(err),
      })
    })
  }, [])

  const showUndo = useCallback((notice: UndoNotice) => {
    clearTimeout(undoTimerRef.current)
    setUndoNotice(notice)
    undoTimerRef.current = window.setTimeout(() => {
      setUndoNotice(null)
    }, behavior.linger.undo)
  }, [])

  const handleUndoArchive = useCallback(() => {
    if (!undoNotice) return
    const current = undoNotice
    clearTimeout(undoTimerRef.current)
    setUndoNotice(null)
    void updateThread(current.id, { archived: current.previousArchived }).catch((err) => {
      pushAppToast({
        type: "error",
        title: "Couldn’t undo archive",
        description: err instanceof Error ? err.message : String(err),
      })
    })
  }, [undoNotice])

  const handleToggleArchive = useCallback(
    (session: Session) => {
      const nextArchived = !session.meta?.archived
      const label = getChatDisplayTitle(session.id, titleOf(session))
      void updateThread(session.id, {
        archived: nextArchived,
        ...(nextArchived ? { pinned: false } : {}),
      })
        .then(() => {
          if (nextArchived && effectiveActiveThreadId === session.id) {
            handleSelectThread(MAIN_THREAD_ID)
          }
          if (nextArchived) {
            if (sidebarOpen || peek) {
              showUndo({ id: session.id, title: label, previousArchived: false })
            } else {
              toastManager.add(
                stackedThreadToast({
                  type: "info",
                  title: `Archived ${label}`,
                  timeout: behavior.linger.undo,
                  actionProps: {
                    children: "Undo",
                    onClick: () => {
                      void updateThread(session.id, { archived: false })
                    },
                  },
                }),
              )
            }
          }
        })
        .catch((err) => {
          pushAppToast({
            type: "error",
            title: nextArchived ? `Couldn’t archive ${label}` : `Couldn’t unarchive ${label}`,
            description: err instanceof Error ? err.message : String(err),
          })
        })
    },
    [effectiveActiveThreadId, handleSelectThread, peek, showUndo, sidebarOpen],
  )

  const handleConfirmDelete = useCallback(
    (session: Session) => {
      const label = getChatDisplayTitle(session.id, titleOf(session))
      const attempt = () => {
        void deleteThread(session.id)
          .then(() => {
            if (effectiveActiveThreadId === session.id) {
              handleSelectThread(MAIN_THREAD_ID)
            }
            pushAppToast({ type: "info", title: `Deleted ${label}` })
          })
          .catch((err) => {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: `Couldn’t delete ${label}`,
                description: err instanceof Error ? err.message : String(err),
                actionProps: {
                  children: "Retry",
                  onClick: attempt,
                },
              }),
            )
          })
      }
      attempt()
    },
    [effectiveActiveThreadId, handleSelectThread],
  )

  const handleResizePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (peek || e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget
    const aside = asideRef.current
    if (!aside) return

    handle.setPointerCapture(e.pointerId)
    const stopStill = hold("sidebar")
    const startX = e.clientX
    const startWidth = aside.getBoundingClientRect().width || renderedWidth
    let currentRaw = startWidth
    let finished = false

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
      window.removeEventListener("pointercancel", onCancel)
      window.removeEventListener("keydown", onKey)
      if (handle.hasPointerCapture(e.pointerId)) {
        handle.releasePointerCapture(e.pointerId)
      }
      stopStill()
    }

    const onMove = (ev: PointerEvent) => {
      const maxW = Math.min(
        MAX_SIDEBAR_WIDTH,
        resolveThreadSidebarMaximumWidth(window.innerWidth, minSidebarWidth),
      )
      const raw = startWidth + (ev.clientX - startX)
      currentRaw = raw
      let visual = raw
      if (raw < minSidebarWidth) {
        visual = minSidebarWidth - rubberBand(minSidebarWidth - raw, window.innerWidth)
      } else if (raw > maxW) {
        visual = maxW + rubberBand(raw - maxW, window.innerWidth)
      }
      aside.style.setProperty("--sidebar-width", `${visual}px`)
    }

    const onUp = () => {
      if (finished) return
      finished = true
      cleanup()
      commitSidebarWidth(currentRaw)
    }

    const onCancel = () => {
      if (finished) return
      finished = true
      aside.style.setProperty("--sidebar-width", `${startWidth}px`)
      cleanup()
    }

    const onKey = (ev: globalThis.KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault()
        onCancel()
      }
    }

    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp, { once: true })
    window.addEventListener("pointercancel", onCancel, { once: true })
    window.addEventListener("keydown", onKey)
  }

  const handleResizeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? behavior.sidebar.bigStep : behavior.sidebar.step
    if (e.key === "ArrowLeft") {
      e.preventDefault()
      commitSidebarWidth(renderedWidth - step)
    } else if (e.key === "ArrowRight") {
      e.preventDefault()
      commitSidebarWidth(renderedWidth + step)
    } else if (e.key === "Home") {
      e.preventDefault()
      commitSidebarWidth(minSidebarWidth)
    } else if (e.key === "End") {
      e.preventDefault()
      commitSidebarWidth(maxSidebarWidth)
    }
  }

  const displayName = owner?.name || "Owner"
  const mainRelativeTime = formatRelativeTime(mainSession?.updatedAt)
  const mainPreview = mainSession?.preview?.trim() || "Main workspace"
  const hasMoreRecents = !hasActiveFilter && unpinnedChannels.length > INITIAL_RECENTS_COUNT
  const showSectionsGroup =
    !hasActiveFilter || folderGroups.length > 0 || pinnedChannels.length > 0 || droppingPin
  const hasNoFilterMatches =
    hasActiveFilter &&
    folderGroups.length === 0 &&
    pinnedChannels.length === 0 &&
    unpinnedChannels.length === 0

  const filterOptions: ReadonlyArray<{
    readonly id: SidebarFilter
    readonly label: string
    readonly count: number
  }> = [
    { id: "all", label: "All chats", count: filterCounts.all },
    { id: "running", label: "Running", count: filterCounts.running },
    { id: "needs", label: "Needs you", count: filterCounts.needs },
    { id: "pinned", label: "Pinned", count: filterCounts.pinned },
  ]

  return (
    <>
      <aside
        ref={asideRef}
        data-app-sidebar=""
        data-peek={peek ? "" : undefined}
        data-collapsed={!peek && !sidebarOpen ? "" : undefined}
        inert={!peek && !sidebarOpen ? true : undefined}
        onPointerEnter={peek ? onPeekPointerEnter : undefined}
        onPointerLeave={peek ? onPeekPointerLeave : undefined}
        style={{ "--sidebar-width": `${renderedWidth}px` } as CSSProperties}
        className={cn(
          peek
            ? "glass-menu fixed inset-y-2 start-2 z-40 w-(--sidebar-width) overflow-hidden rounded-lg shadow-[0_24px_60px_rgb(0_0_0/0.5)]"
            : "relative min-h-0 w-(--sidebar-width) flex-none overflow-hidden bg-canvas transition-[width,opacity] duration-sheet ease-snap data-collapsed:w-0 data-collapsed:opacity-0",
          className,
        )}
      >
        <nav
          aria-label="Chats"
          data-ys=""
          style={{ width: "var(--sidebar-width)" }}
          className={cn(
            "flex h-full min-h-0 flex-col overflow-hidden [contain:layout_paint]",
            !peek && "bg-canvas",
          )}
        >
          {/* Top Action Bar: [Compose New chat] + Filter Menu */}
          <div className="flex shrink-0 items-center gap-1.5 px-2.5 pt-3 pb-2">
            <button
              type="button"
              onClick={handleCreateChat}
              className="flex h-8.5 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[var(--yk-radius-card)] bg-control px-2.5 text-body text-primary outline-none transition-colors duration-fast hover:bg-control-hover active:bg-control-pressed"
            >
              <AppIcon icon={PencilEdit02Icon} size={16} strokeWidth={1.5} className="shrink-0 text-primary" />
              <span className="truncate">New chat</span>
            </button>
            <Menu>
              <MenuTrigger
                aria-label="Filter chats"
                title="Filter chats"
                className={cn(
                  "relative grid size-8.5 flex-none cursor-pointer place-items-center rounded-[var(--yk-radius-card)] outline-none transition-colors duration-fast",
                  hasActiveFilter
                    ? "bg-selected [box-shadow:var(--yk-edge-top)] text-primary hover:bg-selected-hover"
                    : "bg-control text-secondary hover:bg-control-hover hover:text-primary active:bg-control-pressed",
                )}
              >
                <AppIcon icon={FilterHorizontalIcon} size={16} strokeWidth={1.5} />
                {hasActiveFilter && (
                  <span
                    aria-hidden="true"
                    className="absolute top-1.5 end-1.5 size-1.5 rounded-full bg-[var(--yk-unread)]"
                  />
                )}
              </MenuTrigger>
              <MenuContent side="bottom" align="end" className="w-52">
                <MenuItem onClick={() => setPaletteOpen(true)}>
                  <AppIcon icon={Search01Icon} size={15} />
                  <span data-slot="menu-item-label" className="min-w-0 truncate">
                    Search chats…
                  </span>
                  <MenuShortcut>⌘K</MenuShortcut>
                </MenuItem>
                <MenuSeparator />
                <MenuGroup>
                  <MenuGroupLabel>Filter chats</MenuGroupLabel>
                  <MenuRadioGroup
                    value={chatFilter}
                    onValueChange={(value) => {
                      if (isSidebarFilter(value)) setChatFilter(value)
                    }}
                  >
                    {filterOptions.map((option) => (
                      <MenuRadioItem key={option.id} value={option.id}>
                        <span className="flex items-center justify-between gap-2">
                          <span className="truncate">{option.label}</span>
                          <span className="text-caption tabular-nums text-muted">
                            {option.count}
                          </span>
                        </span>
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuGroup>
                {hasActiveFilter && (
                  <>
                    <MenuSeparator />
                    <MenuItem onClick={() => setChatFilter("all")}>
                      <AppIcon icon={Cancel01Icon} size={15} />
                      <span data-slot="menu-item-label" className="min-w-0 truncate">
                        Clear filter
                      </span>
                    </MenuItem>
                  </>
                )}
              </MenuContent>
            </Menu>
          </div>

          <ScrollArea
            className="min-h-28 flex-1"
            viewportClassName="overflow-x-hidden px-2.5 pt-0.5 pb-2.5"
            orientation="vertical"
          >
            <div className="flex flex-col" data-roster="">
              {/* Primary Navigation Block: Yuki, Routines, Explore */}
              <div className="flex flex-col gap-0.5">
                <a
                  href={KIKO_ROUTES.chat(MAIN_THREAD_ID)}
                  data-row=""
                  aria-current={isEverything ? "page" : undefined}
                  onPointerEnter={(e) => {
                    clearTimeout(mainWarmTimerRef.current)
                    mainWarmTimerRef.current = window.setTimeout(
                      () => warmThread(MAIN_THREAD_ID),
                      limits["preload-intent-ms"],
                    )
                    peekEnter(mainPeekSession, e.currentTarget, "side")
                  }}
                  onPointerLeave={() => {
                    clearTimeout(mainWarmTimerRef.current)
                    peekLeave()
                  }}
                  onBlur={() => {
                    clearTimeout(mainWarmTimerRef.current)
                  }}
                  onClick={(e) => {
                    e.preventDefault()
                    handleSelectThread(MAIN_THREAD_ID)
                  }}
                  className={cn(
                    "mb-1 flex h-[60px] w-full min-w-0 cursor-pointer select-none items-center gap-3 rounded-[var(--yk-radius-card)] px-2.5 text-start no-underline outline-none transition-colors duration-fast",
                    isEverything
                      ? "bg-selected [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover [--yk-bg:var(--yk-n-5)]"
                      : "hover:bg-hover active:bg-pressed hover:[--yk-bg:var(--yk-n-4)]",
                  )}
                >
                  <span className="grid h-[38px] w-[36px] flex-none place-items-center">
                    <img
                      data-avatar=""
                      src="/brand/yuki-fuji.svg"
                      alt=""
                      aria-hidden="true"
                      width={36}
                      height={38}
                      className="h-[38px] w-[36px] select-none"
                    />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 truncate text-body font-medium text-primary">
                        {MAIN_CHAT_NAME}
                      </span>
                      {mainSession?.status === "needs" ? (
                        <span
                          aria-label="Needs you"
                          className="size-[7px] flex-none self-center rounded-full bg-[var(--yk-unread)]"
                        />
                      ) : activeMainSubagents.length > 0 ? (
                        <InlineSubagentFaces threadId={MAIN_THREAD_ID} hideOnHover={false} activeOnly />
                      ) : mainSession?.busy ? (
                        <YukiMonoFace
                          name={MAIN_CHAT_NAME}
                          hue="var(--yk-tint-violet)"
                          status="running"
                          size={15}
                          bg="var(--yk-bg)"
                          showDot={false}
                        />
                      ) : mainRelativeTime ? (
                        <time className="flex-none text-caption tabular-nums text-muted">
                          {mainRelativeTime}
                        </time>
                      ) : null}
                    </div>
                    <span className="truncate text-footnote text-secondary">
                      {mainPreview}
                    </span>
                  </div>
                </a>

                {!routinesDisabled && (
                  <a
                    href={KIKO_ROUTES.routines()}
                    onPointerEnter={() => preloadChunk(loadRoutines)}
                    aria-current={isRoutinesRoute ? "page" : undefined}
                    onClick={(e) => {
                      e.preventDefault()
                      handleNavigatePath(KIKO_ROUTES.routines())
                    }}
                    className={cn(
                      "flex h-8 w-full min-w-0 cursor-pointer select-none items-center gap-2.5 rounded-[var(--yk-radius-card)] px-2.5 text-body text-primary no-underline outline-none transition-colors duration-fast",
                      isRoutinesRoute
                        ? "bg-selected [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover"
                        : "hover:bg-hover active:bg-pressed",
                    )}
                  >
                    <span className="grid size-5 flex-none place-items-center text-secondary">
                      <AppIcon icon={Clock01Icon} size={16} strokeWidth={1.5} />
                    </span>
                    <span className="min-w-0 flex-1 truncate">Routines</span>
                    {routineAttentionCount > 0 && (
                      <span
                        aria-label={
                          routineFailedCount > 0
                            ? `${routineAttentionCount} routines need attention`
                            : `${routineRunningCount} routines running`
                        }
                        className="flex-none text-caption font-medium tabular-nums text-secondary"
                      >
                        {routineAttentionCount}
                      </span>
                    )}
                  </a>
                )}

                {!exploreDisabled && (
                  <a
                    href={KIKO_ROUTES.explore()}
                    onPointerEnter={() => preloadChunk(loadExplore)}
                    aria-current={isExploreRoute ? "page" : undefined}
                    onClick={(e) => {
                      e.preventDefault()
                      handleNavigatePath(KIKO_ROUTES.explore())
                    }}
                    className={cn(
                      "flex h-8 w-full min-w-0 cursor-pointer select-none items-center gap-2.5 rounded-[var(--yk-radius-card)] px-2.5 text-body text-primary no-underline outline-none transition-colors duration-fast",
                      isExploreRoute
                        ? "bg-selected [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover"
                        : "hover:bg-hover active:bg-pressed",
                    )}
                  >
                    <span className="grid size-5 flex-none place-items-center text-secondary">
                      <AppIcon icon={Compass01Icon} size={16} strokeWidth={1.5} />
                    </span>
                    <span className="min-w-0 flex-1 truncate">Explore</span>
                  </a>
                )}
                <AdditiveSlot name="sidebar.nav" props={{ activeThreadId, onNavigateThread }} />
              </div>

              {/* Empty state when filter matches nothing */}
              {hasNoFilterMatches ? (
                <div className="mt-4 flex flex-col items-start gap-2 rounded-md bg-soft px-3 py-2.5">
                  <span className="text-footnote text-secondary">No chats match this filter.</span>
                  <button
                    type="button"
                    onClick={() => setChatFilter("all")}
                    className="cursor-pointer rounded-md bg-selected px-2 py-1 text-caption font-medium text-primary outline-none transition-colors duration-fast hover:bg-selected-hover"
                  >
                    Clear filter
                  </button>
                </div>
              ) : (
                <>
                  {/* Sections Group: collapsible folders + pinned chats */}
                  {showSectionsGroup && (
                    <section aria-label="Sections">
                      <div className="flex items-center justify-between px-2.5 pt-3.5 pb-1">
                        <span className="text-caption text-muted">Sections</span>
                        <button
                          type="button"
                          aria-label="New section"
                          title="New section"
                          onClick={handleCreateSection}
                          className="grid size-5 cursor-pointer place-items-center rounded-sm text-muted outline-none transition-colors duration-fast hover:bg-hover hover:text-primary"
                        >
                          <AppIcon icon={Add01Icon} size={13} />
                        </button>
                      </div>

                      {folderGroups.length > 0 && (
                        <div className="flex flex-col gap-0.5">
                          {folderGroups.map((group) => {
                            const collapsed = !hasActiveFilter && collapsedFolders.has(group.name)
                            const isRenamingThis = renamingSection === group.name
                            const sectionDropKey = `section:${group.name}`
                            const isDropOver = dropTarget === sectionDropKey
                            return (
                              <div
                                key={group.name}
                                className="flex flex-col gap-0.5"
                                onDragOver={(e) => {
                                  if (!draggingChatId) return
                                  e.preventDefault()
                                  e.dataTransfer.dropEffect = "move"
                                  if (dropTarget !== sectionDropKey) setDropTarget(sectionDropKey)
                                }}
                                onDragLeave={(e) => {
                                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                                    setDropTarget((cur) => (cur === sectionDropKey ? null : cur))
                                  }
                                }}
                                onDrop={(e) => {
                                  e.preventDefault()
                                  const id = e.dataTransfer.getData("application/x-kiko-chat-id") || draggingChatId
                                  setDropTarget(null)
                                  setDraggingChatId(null)
                                  if (!id) return
                                  const targetSession = sessions.find((s) => s.id === id)
                                  if (targetSession) {
                                    void updateThread(targetSession.id, { pinned: true, folder: group.name })
                                    setCollapsedFolders((prev) => {
                                      if (!prev.has(group.name)) return prev
                                      const next = new Set(prev)
                                      next.delete(group.name)
                                      return next
                                    })
                                  }
                                }}
                              >
                                <div
                                  className={cn(
                                    "group/row relative rounded-[var(--yk-radius-card)] transition-colors duration-fast",
                                    isDropOver
                                      ? "bg-selected [box-shadow:var(--yk-edge-top)]"
                                      : "hover:bg-hover active:bg-pressed",
                                  )}
                                  onContextMenu={(e) => {
                                    e.preventDefault()
                                    hidePeek()
                                    e.currentTarget
                                      .querySelector<HTMLElement>("[data-row-more]")
                                      ?.click()
                                  }}
                                >
                                  {isRenamingThis ? (
                                    <div className="flex h-8 w-full min-w-0 items-center gap-2.5 rounded-[var(--yk-radius-card)] px-2.5 text-start text-body text-primary">
                                      <span
                                        className={cn(
                                          "grid size-4.5 flex-none place-items-center",
                                          group.inkClass,
                                        )}
                                      >
                                        <AppIcon icon={Folder01Icon} size={16} strokeWidth={1.5} />
                                      </span>
                                      <SectionRenameField
                                        currentName={group.name}
                                        onCommit={(nextName) =>
                                          handleRenameSection(group.name, nextName)
                                        }
                                        onCancel={() => setRenamingSection(null)}
                                      />
                                    </div>
                                  ) : (
                                    <button
                                      type="button"
                                      aria-expanded={!collapsed}
                                      onClick={() => toggleFolderCollapsed(group.name)}
                                      onDoubleClick={(e) => {
                                        e.stopPropagation()
                                        setRenamingSection(group.name)
                                      }}
                                      className="flex h-8 w-full min-w-0 cursor-pointer select-none items-center gap-2.5 rounded-[var(--yk-radius-card)] px-2.5 text-start text-body text-primary outline-none"
                                    >
                                      <span
                                        className={cn(
                                          "grid size-4.5 flex-none place-items-center",
                                          group.inkClass,
                                        )}
                                      >
                                        <AppIcon icon={Folder01Icon} size={16} strokeWidth={1.5} />
                                      </span>
                                      <span
                                        className={cn(
                                          "min-w-0 flex-1 truncate font-medium",
                                          rowTitleMask,
                                        )}
                                      >
                                        {group.name}
                                      </span>
                                      {collapsed && (
                                        <span
                                          className={cn(
                                            "flex-none text-caption tabular-nums text-muted",
                                            rowBadgeHide,
                                          )}
                                        >
                                          {group.sessions.length}
                                        </span>
                                      )}
                                    </button>
                                  )}
                                  {!isRenamingThis && (
                                    <span data-part="row-end" className={rowEnd}>
                                      <SectionActionMenu
                                        sectionName={group.name}
                                        currentTint={group.tint}
                                        onStartRename={() => setRenamingSection(group.name)}
                                        onChangeTint={(tint) =>
                                          handleChangeSectionTint(group.name, tint)
                                        }
                                        onDelete={() => handleDeleteSection(group.name)}
                                      />
                                    </span>
                                  )}
                                </div>
                                {!collapsed && group.sessions.length > 0 && (
                                  <ul className="m-0 flex shrink-0 list-none flex-col gap-0.5 p-0 pl-5">
                                    {group.sessions.map((session) => (
                                      <ChannelRow
                                        key={session.id}
                                        session={session}
                                        open={effectiveActiveThreadId === session.id}
                                        renaming={renamingId === session.id}
                                        draggableToPin={false}
                                        sections={allSectionOptions}
                                        onMoveToSection={(folder) =>
                                          handleMoveToSection(session, folder)
                                        }
                                        onStartRename={() => setRenamingId(session.id)}
                                        onFinishRename={() => setRenamingId(null)}
                                        onOpenIconPicker={() => setIconPickerSession(session)}
                                        onToggleArchive={() => handleToggleArchive(session)}
                                        onRequestDelete={() => setDeleteTarget(session)}
                                        onSelect={() => handleSelectThread(session.id)}
                                        onDragPinState={setDroppingPin}
                                        onCommitPin={handleCommitPin}
                                        onDragChatStart={setDraggingChatId}
                                        onDragChatEnd={() => {
                                          setDraggingChatId(null)
                                          setDropTarget(null)
                                        }}
                                      />
                                    ))}
                                  </ul>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}

                      {(pinnedChannels.length > 0 || droppingPin || Boolean(draggingChatId)) && (
                        <ul
                          data-pins=""
                          data-drop={droppingPin || dropTarget === "pins" ? "" : undefined}
                          onDragOver={(e) => {
                            if (!draggingChatId) return
                            e.preventDefault()
                            e.dataTransfer.dropEffect = "move"
                            if (dropTarget !== "pins") setDropTarget("pins")
                          }}
                          onDragLeave={(e) => {
                            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                              setDropTarget((cur) => (cur === "pins" ? null : cur))
                            }
                          }}
                          onDrop={(e) => {
                            e.preventDefault()
                            const id = e.dataTransfer.getData("application/x-kiko-chat-id") || draggingChatId
                            setDropTarget(null)
                            setDraggingChatId(null)
                            if (id) void updateThread(id, { pinned: true, folder: null })
                          }}
                          className="m-0 flex shrink-0 list-none flex-col gap-0.5 rounded-[var(--yk-radius-card)] p-0 transition-colors data-drop:bg-selected"
                        >
                          {pinnedChannels.map((session) => (
                            <ChannelRow
                              key={session.id}
                              session={session}
                              open={effectiveActiveThreadId === session.id}
                              renaming={renamingId === session.id}
                              draggableToPin={false}
                              sections={allSectionOptions}
                              onMoveToSection={(folder) => handleMoveToSection(session, folder)}
                              onStartRename={() => setRenamingId(session.id)}
                              onFinishRename={() => setRenamingId(null)}
                              onOpenIconPicker={() => setIconPickerSession(session)}
                              onToggleArchive={() => handleToggleArchive(session)}
                              onRequestDelete={() => setDeleteTarget(session)}
                              onSelect={() => handleSelectThread(session.id)}
                              onDragPinState={setDroppingPin}
                              onCommitPin={handleCommitPin}
                              onDragChatStart={setDraggingChatId}
                              onDragChatEnd={() => {
                                setDraggingChatId(null)
                                setDropTarget(null)
                              }}
                            />
                          ))}
                          {pinnedChannels.length === 0 && (droppingPin || Boolean(draggingChatId)) && (
                            <li className="flex h-8 items-center justify-center rounded-[var(--yk-radius-card)] text-caption text-secondary">
                              Drop to pin
                            </li>
                          )}
                        </ul>
                      )}
                    </section>
                  )}

                  {/* Sidebar Loading Skeleton: pixel-matched 32px rows before first sessions list arrives */}
                  {!sessionsLoaded && sessions.length === 0 && (
                    <section aria-label="Loading chats" aria-busy="true">
                      <div className="px-2.5 pt-3.5 pb-1 text-caption text-muted">Recents</div>
                      <ul className="m-0 flex shrink-0 list-none flex-col gap-0.5 p-0">
                        {SIDEBAR_SKELETON_WIDTHS.map((width, index) => (
                          <li
                            key={index}
                            className="flex h-8 w-full items-center gap-2.5 rounded-[var(--yk-radius-card)] px-2.5"
                          >
                            <span className="tk-skel size-4 flex-none rounded-full" />
                            <span className="tk-skel h-3 rounded-sm" style={{ width }} />
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}

                  {/* Recents Section */}
                  {(visibleUnpinnedChannels.length > 0 ||
                    Boolean(draggingChatId) ||
                    (!hasActiveFilter && archivedChannels.length > 0) ||
                    (hasActiveFilter && filteredArchivedChannels.length > 0)) && (
                    <section
                      aria-label="Recents"
                      onDragOver={(e) => {
                        if (!draggingChatId) return
                        e.preventDefault()
                        e.dataTransfer.dropEffect = "move"
                        if (dropTarget !== "recents") setDropTarget("recents")
                      }}
                      onDragLeave={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          setDropTarget((cur) => (cur === "recents" ? null : cur))
                        }
                      }}
                      onDrop={(e) => {
                        e.preventDefault()
                        const id = e.dataTransfer.getData("application/x-kiko-chat-id") || draggingChatId
                        setDropTarget(null)
                        setDraggingChatId(null)
                        if (id) void updateThread(id, { pinned: false, folder: null })
                      }}
                      className={cn(
                        "rounded-[var(--yk-radius-card)] transition-colors",
                        dropTarget === "recents" && "bg-hover",
                      )}
                    >
                      <div className="px-2.5 pt-3.5 pb-1 text-caption text-muted">
                        {dropTarget === "recents" ? "Drop to unpin / move to Recents" : "Recents"}
                      </div>
                      <ul className="m-0 flex shrink-0 list-none flex-col gap-0.5 p-0">
                        {visibleUnpinnedChannels.map((session) => (
                          <ChannelRow
                            key={session.id}
                            session={session}
                            open={effectiveActiveThreadId === session.id}
                            renaming={renamingId === session.id}
                            draggableToPin={false}
                            sections={allSectionOptions}
                            onMoveToSection={(folder) => handleMoveToSection(session, folder)}
                            onStartRename={() => setRenamingId(session.id)}
                            onFinishRename={() => setRenamingId(null)}
                            onOpenIconPicker={() => setIconPickerSession(session)}
                            onToggleArchive={() => handleToggleArchive(session)}
                            onRequestDelete={() => setDeleteTarget(session)}
                            onSelect={() => handleSelectThread(session.id)}
                            onDragPinState={setDroppingPin}
                            onCommitPin={handleCommitPin}
                            onDragChatStart={setDraggingChatId}
                            onDragChatEnd={() => {
                              setDraggingChatId(null)
                              setDropTarget(null)
                            }}
                          />
                        ))}
                      </ul>

                      {hasMoreRecents && (
                        <button
                          type="button"
                          onClick={() => setShowAllRecents((prev) => !prev)}
                          className="mt-1 w-full cursor-pointer rounded-[var(--yk-radius-card)] px-2.5 py-1.5 text-start text-footnote font-medium text-muted outline-none transition-colors duration-fast hover:bg-hover hover:text-primary active:bg-pressed"
                        >
                          {showAllRecents ? "Show less" : "Show all"}
                        </button>
                      )}

                      {filteredArchivedChannels.length > 0 && (
                        <div className="mt-3">
                          <button
                            type="button"
                            aria-expanded={showArchived}
                            onClick={() => setShowArchived((prev) => !prev)}
                            className="flex w-full cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-card)] px-2.5 py-1.5 text-start text-caption font-medium text-muted outline-none transition-colors duration-fast hover:bg-hover hover:text-primary active:bg-pressed"
                          >
                            <AppIcon
                              icon={ArrowDown01Icon}
                              size={13}
                              strokeWidth={1.5}
                              className={cn(
                                "shrink-0 transition-transform duration-fast",
                                !showArchived && "-rotate-90",
                              )}
                            />
                            <span>Archived ({filteredArchivedChannels.length})</span>
                          </button>
                          {showArchived && (
                            <ul className="m-0 mt-0.5 flex list-none flex-col gap-0.5 p-0 opacity-80">
                              {filteredArchivedChannels.map((session) => (
                                <ChannelRow
                                  key={session.id}
                                  session={session}
                                  open={effectiveActiveThreadId === session.id}
                                  renaming={renamingId === session.id}
                                  draggableToPin={false}
                                  sections={allSectionOptions}
                                  onMoveToSection={(folder) =>
                                    handleMoveToSection(session, folder)
                                  }
                                  onStartRename={() => setRenamingId(session.id)}
                                  onFinishRename={() => setRenamingId(null)}
                                  onOpenIconPicker={() => setIconPickerSession(session)}
                                  onToggleArchive={() => handleToggleArchive(session)}
                                  onRequestDelete={() => setDeleteTarget(session)}
                                  onSelect={() => handleSelectThread(session.id)}
                                  onDragPinState={setDroppingPin}
                                  onCommitPin={handleCommitPin}
                                />
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </section>
                  )}
                </>
              )}
            </div>
          </ScrollArea>

          <ReleasePeekCard
            onOpenYukiReleaseChat={() => {
              handleSelectThread(MAIN_THREAD_ID)
            }}
          />

          {/* Borderless bottom footer: [avatar] [name] [optional Undo] [search] [help] [account menu] */}
          <div className="flex shrink-0 items-center gap-1.5 px-3 py-2.5">
            {undoNotice ? (
              <div className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-[var(--yk-radius-card)] bg-soft px-2.5 py-1 text-footnote">
                <span className="min-w-0 truncate text-secondary">
                  Archived {undoNotice.title}
                </span>
                <button
                  type="button"
                  onClick={handleUndoArchive}
                  className="shrink-0 cursor-pointer font-medium text-primary outline-none hover:underline"
                >
                  Undo
                </button>
              </div>
            ) : (
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                <span
                  aria-hidden="true"
                  className="grid size-[26px] flex-none place-items-center rounded-full bg-(--cds-fill-warning) text-caption font-semibold text-inverse"
                >
                  {initialOf(displayName) ?? "O"}
                </span>
                <span className="min-w-0 flex-1 truncate text-body text-primary">
                  {displayName}
                </span>
              </div>
            )}
            <div className="flex shrink-0 items-center gap-0.5">
              <ActivityInboxMenu onSelectThread={handleSelectThread} />
              <button
                type="button"
                aria-label="Settings"
                title="Settings (⌘,)"
                onClick={() => useWorkspaceStore.getState().openSettings("general")}
                className="grid size-7 cursor-pointer place-items-center rounded-[var(--yk-radius-card)] text-secondary outline-none transition-colors duration-fast hover:bg-hover hover:text-primary active:bg-pressed"
              >
                <AppIcon icon={Settings01Icon} size={16} strokeWidth={1.5} className="text-secondary" />
              </button>
              <button
                type="button"
                aria-label="Search chats"
                title="Search chats (⌘K)"
                onClick={() => setPaletteOpen(true)}
                className="grid size-7 cursor-pointer place-items-center rounded-[var(--yk-radius-card)] text-secondary outline-none transition-colors duration-fast hover:bg-hover hover:text-primary active:bg-pressed"
              >
                <AppIcon icon={Search01Icon} size={16} strokeWidth={1.5} className="text-secondary" />
              </button>
              <button
                type="button"
                aria-label="Help and shortcuts"
                title="Help and shortcuts (⌘/)"
                onClick={() => setShortcutsOpen(true)}
                className="grid size-7 cursor-pointer place-items-center rounded-[var(--yk-radius-card)] text-secondary outline-none transition-colors duration-fast hover:bg-hover hover:text-primary active:bg-pressed"
              >
                <AppIcon icon={HelpCircleIcon} size={16} strokeWidth={1.5} className="text-secondary" />
              </button>
              <SettingsMenu owner={owner} onOpenShortcuts={() => setShortcutsOpen(true)} />
            </div>
          </div>
        </nav>

        {!peek && sidebarOpen && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            aria-valuemin={minSidebarWidth}
            aria-valuemax={maxSidebarWidth}
            aria-valuenow={Math.round(renderedWidth)}
            tabIndex={0}
            onPointerDown={handleResizePointerDown}
            onDoubleClick={() => commitSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
            onKeyDown={handleResizeKeyDown}
            className="group/resize absolute inset-y-0 end-0 z-20 hidden w-2 cursor-col-resize select-none outline-hidden md:block"
          >
            <span className="pointer-events-none absolute inset-y-0 end-0 w-[1.5px] bg-transparent transition-colors duration-fast group-hover/resize:bg-fill-accent/60 group-focus-visible/resize:bg-fill-accent" />
          </div>
        )}
      </aside>

      {!peek && <SidebarPeek onOpenThread={handleSelectThread} />}

      {iconPickerSession && (
        <ChannelIconColorDialog
          session={iconPickerSession}
          open={Boolean(iconPickerSession)}
          onOpenChange={(next) => {
            if (!next) setIconPickerSession(null)
          }}
        />
      )}

      <DeleteChannelConfirmDialog
        session={deleteTarget}
        open={Boolean(deleteTarget)}
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null)
        }}
        onConfirm={handleConfirmDelete}
      />
    </>
  )
}
