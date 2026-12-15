import { CommandIcon, HashtagIcon } from "@hugeicons/core-free-icons"
import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  createElement,
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import { createPortal } from "react-dom"
import { LeadOnly, PackageMentionSuggestions, type View } from "~/chat/composer/mention"
import {
  findTriggerMatch,
  type ActiveTriggerMatch,
  type MentionToken,
  type SuggestEditor,
  type TriggerChar,
} from "~/chat/composer/mention-input"
import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon"
import { cn } from "~/lib/utils"
import { PackageErrorBoundary } from "~/packages/PackageErrorBoundary"
import { useAdditiveSlotEntries, usePackageSlotSnapshot } from "~/packages/slot-store"

/**
 * Ported from apps/web/src/components/chat/ComposerCommandMenu.tsx:
 * The composer's @, # and / suggestions driven by TipTap's SuggestEditor adapter.
 * Keeps focus in the editor, handles ArrowUp/ArrowDown/Enter/Tab/Escape, and inserts
 * either a Mention chip node or runs a slash command.
 */
export type ComposerCommandKind = "path" | "thread" | "slash-command" | "mention"

export type ComposerCommandIcon = "hash" | "command"

export interface ComposerCommandItem {
  readonly id: string
  readonly kind: ComposerCommandKind
  readonly label: string
  readonly description: string
  /** The heading this row sits under (helpers, files, apps, commands). */
  readonly group?: string
  /** A path row's file name, drawn with Pierre's icon. */
  readonly path?: string
  /** A mention's chip lead (a helper, an app, a channel, a skill). */
  readonly view?: View
  readonly icon?: ComposerCommandIcon
  /** The chip choosing this row inserts in place of the trigger and query. */
  readonly mention?: MentionToken
  /** What choosing this row does once the trigger and query are removed, when it inserts nothing. */
  readonly run?: () => void
}

export interface ComposerTriggerMatch {
  readonly char: TriggerChar
  readonly query: string
  readonly start: number
  readonly end: number
}

export interface ComposerMenuController {
  readonly isOpen: () => boolean
  readonly close: () => void
  readonly getMatch: () => ActiveTriggerMatch | null
}

function CommandRowIcon({ icon, kind }: { readonly icon?: ComposerCommandIcon; readonly kind: ComposerCommandKind }) {
  if (icon === "hash" || kind === "thread") {
    return <AppIcon icon={HashtagIcon} className="size-3.5" aria-hidden="true" />
  }
  return <AppIcon icon={CommandIcon} className="size-3.5" aria-hidden="true" />
}

type PackageCommandSlotComponent = ComponentType<{
  readonly sdk: NonNullable<TockSlotEntryDescriptor["sdk"]>
  readonly slot: TockSlotEntryDescriptor["slot"]
  readonly props: Readonly<Record<string, unknown>>
}>

function matchesPackageCommandQuery(entry: TockSlotEntryDescriptor, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const command = typeof entry.config.command === "string" ? entry.config.command.replace(/^\//, "") : ""
  const title = entry.title ?? ""
  const description = typeof entry.config.description === "string" ? entry.config.description : ""
  if (!command && !title && !description) return true
  return (
    command.toLowerCase().includes(q) ||
    title.toLowerCase().includes(q) ||
    description.toLowerCase().includes(q)
  )
}

function PackageSlashCommands({
  entries,
  query,
  close,
  onInsert,
}: {
  readonly entries: readonly TockSlotEntryDescriptor[]
  readonly query: string
  readonly close: () => void
  readonly onInsert: (text: string) => void
}): ReactNode {
  const { crashed } = usePackageSlotSnapshot()
  const active = entries.filter(
    (entry) => !crashed.has(entry.packageId) && matchesPackageCommandQuery(entry, query),
  )
  if (active.length === 0) return null
  return (
    <div role="group" aria-label="Package commands">
      <div className="mt-1 px-2 py-1 text-footnote font-medium text-muted">Packages</div>
      {active.map((entry) => {
        const key = `${entry.packageId}@${entry.version}:${entry.exportName}`
        if (entry.component && entry.sdk) {
          const ComponentFn = entry.component as PackageCommandSlotComponent
          return (
            <Fragment key={key}>
              <PackageErrorBoundary
                packageId={entry.packageId}
                slot="composer.command"
                resetKey={key}
                fallback={null}
              >
                {createElement(ComponentFn, {
                  sdk: entry.sdk,
                  slot: "composer.command",
                  props: { query, char: "/", close, insert: onInsert },
                })}
              </PackageErrorBoundary>
            </Fragment>
          )
        }
        const rawCmd =
          typeof entry.config.command === "string"
            ? entry.config.command.replace(/^\//, "")
            : entry.title ?? entry.packageId
        const description =
          typeof entry.config.description === "string" ? entry.config.description : ""
        return (
          <div
            key={key}
            role="option"
            aria-selected={false}
            onMouseDown={(event) => {
              event.preventDefault()
              const action = typeof entry.config.action === "string" ? entry.config.action : undefined
              if (action && entry.sdk) {
                close()
                void entry.sdk.callServer(action, { query })
              } else {
                const insertText =
                  typeof entry.config.insertText === "string"
                    ? entry.config.insertText
                    : `/${rawCmd} `
                onInsert(insertText)
              }
            }}
            className="flex h-8 w-full cursor-default select-none items-center gap-2 rounded-lg px-2 text-body font-control text-secondary outline-none transition-colors duration-fast hover:bg-fill-ghost-hover hover:text-primary"
          >
            <span className="min-w-0 max-w-[60%] shrink-0 truncate font-medium text-primary">
              /{rawCmd}
            </span>
            {description ? (
              <span className="ms-auto min-w-0 truncate ps-3 text-footnote font-normal text-muted" title={description}>
                {description}
              </span>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

export function ComposerCommandMenu({
  editor,
  items,
  label,
  controllerRef,
  onMatchChange,
}: {
  readonly editor: SuggestEditor | undefined
  readonly items: ReadonlyArray<ComposerCommandItem>
  readonly label: string
  readonly controllerRef: { current: ComposerMenuController }
  readonly onMatchChange: (match: ComposerTriggerMatch | null) => void
}) {
  const packageCommandEntries = useAdditiveSlotEntries("composer.command")
  const packageMentionEntries = useAdditiveSlotEntries("composer.mention")
  const [match, setMatch] = useState<ActiveTriggerMatch | null>(null)
  const [dismissedStart, setDismissedStart] = useState<number | null>(null)
  const [highlightedIndex, setHighlightedIndex] = useState(0)
  const [anchorRect, setAnchorRect] = useState<{ left: number; top: number } | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const hasPackageCommands =
    match !== null && match.char === "/" && packageCommandEntries.length > 0
  const hasPackageMentions =
    match !== null && match.char === "@" && packageMentionEntries.length > 0
  const showEmptySlash =
    match !== null &&
    dismissedStart !== match.start &&
    match.char === "/" &&
    items.length === 0 &&
    !hasPackageCommands
  const open =
    match !== null &&
    dismissedStart !== match.start &&
    (items.length > 0 || showEmptySlash || hasPackageCommands || hasPackageMentions)

  // Items can shrink asynchronously (files/skills still loading); never point past the end.
  const clampedHighlightedIndex =
    items.length === 0 ? 0 : Math.min(Math.max(0, highlightedIndex), items.length - 1)


  const matchRef = useRef(match)
  matchRef.current = match
  const openRef = useRef(open)
  openRef.current = open
  const itemsRef = useRef(items)
  itemsRef.current = items
  const highlightedRef = useRef(clampedHighlightedIndex)
  highlightedRef.current = clampedHighlightedIndex

  const closeMenu = useCallback(() => {
    setDismissedStart(matchRef.current?.start ?? -1)
    setMatch(null)
    onMatchChange(null)
  }, [onMatchChange])

  controllerRef.current = {
    isOpen: () => openRef.current,
    close: closeMenu,
    getMatch: () => matchRef.current,
  }

  const selectItem = useCallback(
    (item: ComposerCommandItem) => {
      const current = matchRef.current
      if (!editor || !current) return
      const range = { start: current.start, end: current.end }
      setMatch(null)
      setDismissedStart(null)
      onMatchChange(null)
      if (item.mention) {
        editor.replace(range, {
          type: "mention",
          value: item.mention.value,
          label: item.mention.label,
          data: { ...item.mention },
        })
      } else {
        editor.replace(range, "")
        item.run?.()
      }
    },
    [editor, onMatchChange],
  )

  const insertAtMatch = useCallback(
    (text: string) => {
      const current = matchRef.current
      if (!editor || !current) return
      const range = { start: current.start, end: current.end }
      setMatch(null)
      setDismissedStart(null)
      onMatchChange(null)
      editor.replace(range, text)
    },
    [editor, onMatchChange],
  )

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- follows the TipTap editor transactions to find the active trigger match
  useEffect(() => {
    if (!editor) {
      setMatch(null)
      onMatchChange(null)
      return
    }
    const updateMatch = (fromUserInput: boolean) => {
      const next = findTriggerMatch(editor)
      if (!next) {
        setMatch(null)
        setDismissedStart(null)
        onMatchChange(null)
        return
      }
      if (fromUserInput) {
        setDismissedStart((prev) => (prev === next.start ? null : prev))
      }
      setMatch(next)
      setHighlightedIndex(0)
      onMatchChange(next)
      const rect = editor.rectAt(next.start)
      if (rect) {
        setAnchorRect({ left: rect.x, top: rect.y })
      }
    }

    const unsubscribe = editor.subscribe((change) => {
      if (change.type === "input") {
        if (!change.user) {
          setMatch(null)
          onMatchChange(null)
          return
        }
        updateMatch(true)
      } else if (change.type === "selection") {
        if (matchRef.current) {
          updateMatch(false)
        }
      }
    })

    return unsubscribe
  }, [editor, onMatchChange])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- keydown listener on the editor element drives menu navigation
  useEffect(() => {
    const el = editor?.element
    if (!el) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!openRef.current) return
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === "Escape") {
        event.preventDefault()
        closeMenu()
        return
      }
      // Modified chords belong to the editor/OS, not the menu: Shift+Enter is a
      // newline, Shift+Tab is focus-backwards, Ctrl/Alt+Arrow moves by word/line.
      if (event.key === "Enter" && event.shiftKey) return
      if (event.key === "Tab" && event.shiftKey) return
      if (
        (event.key === "ArrowDown" || event.key === "ArrowUp") &&
        (event.ctrlKey || event.altKey || event.metaKey)
      ) {
        return
      }
      if (event.key === "Enter" || event.key === "Tab") {
        // While open, Enter/Tab must never fall through to submit/focus moves,
        // even with no item to choose (empty slash list).
        event.preventDefault()
        if (itemsRef.current.length === 0) return
        const chosen = itemsRef.current[highlightedRef.current]
        if (!chosen) return
        selectItem(chosen)
        return
      }
      if (itemsRef.current.length === 0) return
      if (event.key === "ArrowDown") {
        event.preventDefault()
        setHighlightedIndex((i) => {
          const current = Math.min(i, itemsRef.current.length - 1)
          return (current + 1) % itemsRef.current.length
        })
        return
      }
      if (event.key === "ArrowUp") {
        event.preventDefault()
        setHighlightedIndex((i) => {
          const current = Math.min(i, itemsRef.current.length - 1)
          return (current - 1 + itemsRef.current.length) % itemsRef.current.length
        })
        return
      }
    }
    el.addEventListener("keydown", onKeyDown, true)
    return () => el.removeEventListener("keydown", onKeyDown, true)
  }, [editor, selectItem, closeMenu])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- document mousedown listener closes the menu on an outside press
  useEffect(() => {
    if (!open) return
    const onPointerDownOutside = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (listRef.current?.contains(target)) return
      if (editor?.element?.contains(target)) return
      closeMenu()
    }
    document.addEventListener("mousedown", onPointerDownOutside)
    return () => document.removeEventListener("mousedown", onPointerDownOutside)
  }, [open, editor, closeMenu])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- scrolls the highlighted DOM item into view
  useEffect(() => {
    if (!open) return
    const active = listRef.current?.querySelector<HTMLElement>('[data-highlighted=""]')
    active?.scrollIntoView({ block: "nearest" })
  }, [open, clampedHighlightedIndex])

  // The anchor is a caret rect captured on input; scrolling or resizing the
  // window (or any scrollable ancestor) moves the caret, so re-anchor live.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- window resize and scroll listeners keep the menu anchored to the caret
  useEffect(() => {
    if (!open) return
    const refreshAnchor = () => {
      const current = matchRef.current
      if (!editor || !current) return
      const rect = editor.rectAt(current.start)
      if (rect) setAnchorRect({ left: rect.x, top: rect.y })
    }
    window.addEventListener("resize", refreshAnchor)
    document.addEventListener("scroll", refreshAnchor, true)
    return () => {
      window.removeEventListener("resize", refreshAnchor)
      document.removeEventListener("scroll", refreshAnchor, true)
    }
  }, [open, editor])

  const sections = useMemo(() => {
    const out: { group: string | undefined; items: { item: ComposerCommandItem; index: number }[] }[] = []
    items.forEach((item, index) => {
      const last = out.at(-1)
      if (last && last.group === item.group) last.items.push({ item, index })
      else out.push({ group: item.group, items: [{ item, index }] })
    })
    return out
  }, [items])

  if (!open || typeof document === "undefined") return null

  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1024
  const menuWidth = 320
  const composerFormRect = editor?.element?.closest("[data-chat-composer-form]")?.getBoundingClientRect()
  const left = Math.max(8, Math.min(anchorRect?.left ?? composerFormRect?.left ?? 16, viewportWidth - menuWidth - 8))
  const anchorTop = composerFormRect ? Math.min(composerFormRect.top, anchorRect?.top ?? composerFormRect.top) : anchorRect?.top
  const bottom =
    typeof window !== "undefined" && anchorTop !== undefined
      ? Math.max(8, window.innerHeight - anchorTop + 8)
      : 72

  const renderRows = (rows: { item: ComposerCommandItem; index: number }[]) =>
    rows.map(({ item, index }) => {
      const isSlash = item.kind === "slash-command"
      return (
        <div
          key={item.id}
          role="option"
          aria-selected={index === clampedHighlightedIndex}
          data-highlighted={index === clampedHighlightedIndex ? "" : undefined}
          onMouseEnter={() => setHighlightedIndex(index)}
          onMouseDown={(event) => {
            event.preventDefault()
            selectItem(item)
          }}
          className="flex h-8 w-full cursor-default select-none items-center gap-2 rounded-lg px-2 text-body font-control text-secondary outline-none transition-colors duration-fast data-highlighted:bg-fill-ghost-hover data-highlighted:text-primary"
        >
          {!isSlash ? (
            <span className="flex size-4 shrink-0 items-center justify-center text-secondary" aria-hidden="true">
              {item.view ? (
                <LeadOnly view={item.view} />
              ) : item.path ? (
                <PierreEntryIcon pathValue={item.path} kind={item.mention?.kind === "folder" ? "directory" : "file"} />
              ) : (
                <CommandRowIcon icon={item.icon} kind={item.kind} />
              )}
            </span>
          ) : null}
          <span className={cn("min-w-0 max-w-[60%] shrink-0 truncate", isSlash && "font-medium text-primary")}>
            {item.label}
          </span>
          {item.description ? (
            <span className="ms-auto min-w-0 truncate ps-3 text-footnote font-normal text-muted" title={item.description}>
              {item.description}
            </span>
          ) : null}
        </div>
      )
    })

  return createPortal(
    <div
      ref={listRef}
      data-composer-suggestions=""
      style={{ position: "fixed", left: `${left}px`, bottom: `${bottom}px` }}
      className="z-[130] w-80 max-w-[min(20rem,calc(100vw-2rem))] rounded-xl border border-hairline bg-surface-popover p-1.5 text-body font-normal text-primary shadow-lg outline-none select-none [-webkit-app-region:no-drag]"
    >
      <div
        role="listbox"
        aria-label={label}
        className="tk-scroll max-h-[min(20rem,45dvh)] w-full overflow-x-hidden overflow-y-auto overscroll-y-contain scroll-py-1.5"
      >
        {showEmptySlash ? (
          <div className="flex h-8 items-center px-2 text-footnote text-muted">No matching skills</div>
        ) : (
          sections.map((section, sIdx) =>
            section.group ? (
              <div key={section.group} role="group" aria-label={section.group}>
                <div className={cn("px-2 py-1 text-footnote font-medium text-muted", sIdx > 0 && "mt-1")}>
                  {section.group}
                </div>
                {renderRows(section.items)}
              </div>
            ) : (
              <div key={`ungrouped-${sIdx}`}>{renderRows(section.items)}</div>
            ),
          )
        )}
        {hasPackageCommands && match ? (
          <PackageSlashCommands
            entries={packageCommandEntries}
            query={match.query}
            close={closeMenu}
            onInsert={insertAtMatch}
          />
        ) : null}
        {hasPackageMentions && match ? (
          <PackageMentionSuggestions
            query={match.query}
            close={closeMenu}
            onInsert={insertAtMatch}
          />
        ) : null}
      </div>
    </div>,
    document.body,
  )
}
