import { Search01Icon } from "@hugeicons/core-free-icons"
import { Dialog as BaseDialog } from "@base-ui/react/dialog"
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react"
import { AppIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"
import { DIALOG_BACKDROP_CLASS } from "./dialog"

export function formatCommandShortcut(keys: string, isApple?: boolean): string {
  const apple =
    isApple ??
    (typeof navigator !== "undefined" &&
      /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent))

  const tokens = keys
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean)

  const mapped = tokens.map((token) => {
    const lower = token.toLowerCase()
    if (lower === "mod" || lower === "cmd" || lower === "meta") return apple ? "⌘" : "Ctrl"
    if (lower === "ctrl" || lower === "control") return apple ? "⌃" : "Ctrl"
    if (lower === "alt" || lower === "option") return apple ? "⌥" : "Alt"
    if (lower === "shift") return apple ? "⇧" : "Shift"
    if (lower === "enter" || lower === "return") return "↵"
    if (lower === "escape" || lower === "esc") return "Esc"
    if (lower === "backspace") return apple ? "⌫" : "Backspace"
    return token.length === 1 ? token.toUpperCase() : token
  })

  return apple ? mapped.join("") : mapped.join("+")
}

/**
 * The command palette's state, kept by `CommandDialog`: the query, which items match it and which one is active.
 * Items filter themselves from the query; the list reads the DOM for what is visible (order, empty state, groups).
 */
interface CommandState {
  readonly search: string
  readonly setSearch: (value: string) => void
  readonly active: string | null
  readonly setActive: (value: string | null) => void
  readonly listRef: { current: HTMLDivElement | null }
}

const CommandContext = createContext<CommandState | null>(null)

const useCommand = (): CommandState => {
  const state = useContext(CommandContext)
  if (!state) throw new Error("Command parts must render inside CommandDialog")
  return state
}

/** cmdk's matching: every word of the query appears in the item's value or keywords. */
const matches = (search: string, value: string, keywords: readonly string[]): boolean => {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return true
  const haystack = `${value} ${keywords.join(" ")}`.toLowerCase()
  return words.every((word) => haystack.includes(word))
}

const visibleItems = (list: HTMLElement | null): HTMLElement[] =>
  list ? [...list.querySelectorAll<HTMLElement>('[data-slot="command-item"]:not([hidden]):not([data-disabled])')] : []

/** The palette root: holds the query and the active item for the input, list and items inside it. */
export function Command({ className, children }: { readonly className?: string; readonly children?: ReactNode }) {
  const [search, setSearch] = useState("")
  const [active, setActive] = useState<string | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  return (
    <CommandContext.Provider value={{ search, setSearch, active, setActive, listRef }}>
      <div
        data-slot="command"
        className={cn("flex h-full w-full min-h-0 flex-1 flex-col overflow-hidden text-primary outline-none", className)}
      >
        {children}
      </div>
    </CommandContext.Provider>
  )
}

export interface CommandDialogProps {
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  title?: string
  description?: string
  className?: string
  children?: ReactNode
}

/** A searchable command list in a Base UI dialog (replaces cmdk and its Radix dialog). */
export function CommandDialog({
  open,
  defaultOpen,
  onOpenChange,
  title = "Command palette",
  description = "Search commands and actions",
  className,
  children,
}: CommandDialogProps) {
  return (
    <BaseDialog.Root open={open} defaultOpen={defaultOpen} onOpenChange={(nextOpen) => onOpenChange?.(nextOpen)}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop
          data-slot="command-dialog-backdrop"
          className={cn(DIALOG_BACKDROP_CLASS, "data-closed:pointer-events-none")}
        />
        <BaseDialog.Viewport
          data-slot="command-dialog-viewport"
          className="fixed inset-0 z-50 flex flex-col items-center px-4 pt-[max(--spacing(4),14vh)] pb-4"
        >
          <BaseDialog.Popup
            data-slot="command-dialog-popup"
            className={cn(
              "dialog-glass relative flex max-h-[min(--spacing(105),calc(100dvh-2*max(--spacing(4),14vh)))] w-full max-w-168 flex-col overflow-hidden rounded-xl border text-primary outline-none focus:outline-none [-webkit-app-region:no-drag] transition-[scale,opacity] duration-fast ease-out data-starting-style:opacity-0 data-starting-style:scale-98 data-ending-style:opacity-0 data-ending-style:scale-98",
              className,
            )}
          >
            <BaseDialog.Title className="sr-only">{title}</BaseDialog.Title>
            <BaseDialog.Description className="sr-only">{description}</BaseDialog.Description>
            <Command>{children}</Command>
          </BaseDialog.Popup>
        </BaseDialog.Viewport>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  )
}

export interface CommandInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> {
  value?: string
  onValueChange?: (value: string) => void
  icon?: ReactNode
  badge?: ReactNode
  wrapperClassName?: string
}

export function CommandInput({ value, onValueChange, icon, badge, className, wrapperClassName, onKeyDown, ...props }: CommandInputProps) {
  const command = useCommand()
  const search = value ?? command.search
  const move = (event: KeyboardEvent<HTMLInputElement>, step: 1 | -1 | "first" | "last") => {
    event.preventDefault()
    const items = visibleItems(command.listRef.current)
    if (items.length === 0) return
    const at = items.findIndex((item) => item.dataset.value === command.active)
    const next =
      step === "first" ? items[0] : step === "last" ? items.at(-1) : items[(at + step + items.length) % items.length]
    command.setActive(next?.dataset.value ?? null)
    next?.scrollIntoView({ block: "nearest" })
  }
  return (
    <div
      data-slot="command-input-wrapper"
      className={cn("flex flex-none items-center border-b border-subtle px-4 pt-1 pb-0.5", wrapperClassName)}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none me-2.5 flex shrink-0 items-center text-secondary [&_svg:not([class*='size-'])]:size-4"
      >
        {icon ?? <AppIcon icon={Search01Icon} className="size-4" />}
      </span>
      {badge && <span className="me-2 flex shrink-0 items-center">{badge}</span>}
      <input
        data-slot="command-input"
        role="combobox"
        aria-expanded="true"
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        value={search}
        onChange={(event) => {
          command.setSearch(event.target.value)
          onValueChange?.(event.target.value)
        }}
        onKeyDown={(event) => {
          onKeyDown?.(event)
          if (event.defaultPrevented || event.nativeEvent.isComposing) return
          if (event.key === "ArrowDown") move(event, 1)
          else if (event.key === "ArrowUp") move(event, -1)
          else if (event.key === "Home") move(event, "first")
          else if (event.key === "End") move(event, "last")
          else if (event.key === "Enter") {
            const target = visibleItems(command.listRef.current).find((item) => item.dataset.value === command.active)
            if (target) {
              event.preventDefault()
              target.click()
            }
          }
        }}
        className={cn(
          "h-11 w-full min-w-0 flex-1 bg-transparent text-base text-primary outline-none placeholder:text-muted pointer-fine:text-body disabled:pointer-events-none disabled:opacity-disabled",
          className,
        )}
        {...props}
      />
    </div>
  )
}

export function CommandList({ className, children, ...props }: HTMLAttributes<HTMLDivElement>) {
  const command = useCommand()
  const [empty, setEmpty] = useState(false)
  // The DOM is the source of what is visible: groups with no matching item hide, the active item stays a visible one.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- reads the filtered items from the DOM after layout to hide empty groups and keep a visible active item
  useLayoutEffect(() => {
    const list = command.listRef.current
    if (!list) return
    for (const group of list.querySelectorAll<HTMLElement>('[data-slot="command-group"]'))
      group.hidden = group.querySelector('[data-slot="command-item"]:not([hidden])') === null
    const items = visibleItems(list)
    setEmpty(items.length === 0)
    if (!items.some((item) => item.dataset.value === command.active)) command.setActive(items[0]?.dataset.value ?? null)
  }, [command, children])
  return (
    <div
      ref={(node) => {
        command.listRef.current = node
      }}
      data-slot="command-list"
      role="listbox"
      data-empty={empty || undefined}
      className={cn(
        "group/command-list max-h-[min(24rem,60vh)] flex-1 overflow-x-hidden overflow-y-auto p-2 tk-scroll scroll-py-2",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  )
}

export function CommandEmpty({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="command-empty"
      className={cn("hidden py-10 text-center text-body text-secondary group-data-empty/command-list:block", className)}
      {...props}
    />
  )
}

export interface CommandGroupProps extends HTMLAttributes<HTMLDivElement> {
  heading?: ReactNode
}

export function CommandGroup({ heading, className, children, ...props }: CommandGroupProps) {
  return (
    <div data-slot="command-group" role="group" className={cn("overflow-hidden text-primary", className)} {...props}>
      {heading && <div className="px-3 pt-2 pb-1 text-footnote font-medium text-muted">{heading}</div>}
      {children}
    </div>
  )
}

export interface CommandItemProps extends Omit<HTMLAttributes<HTMLDivElement>, "onSelect"> {
  value: string
  keywords?: readonly string[]
  disabled?: boolean
  onSelect?: () => void
}

export function CommandItem({ value, keywords = [], disabled, onSelect, className, ...props }: CommandItemProps) {
  const command = useCommand()
  const selected = command.active === value
  return (
    <div
      data-slot="command-item"
      data-value={value}
      role="option"
      aria-selected={selected}
      aria-disabled={disabled || undefined}
      data-selected={selected || undefined}
      data-disabled={disabled || undefined}
      hidden={!matches(command.search, value, keywords)}
      onPointerMove={() => {
        if (!selected && !disabled) command.setActive(value)
      }}
      onClick={() => {
        if (!disabled) onSelect?.()
      }}
      className={cn(
        "relative flex min-h-10 cursor-pointer select-none items-center gap-2 rounded-md px-2.5 py-2 text-base font-control text-primary outline-none pointer-fine:text-body data-selected:bg-selected data-disabled:pointer-events-none data-disabled:opacity-disabled [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-secondary",
        className,
      )}
      {...props}
    />
  )
}

export interface CommandShortcutProps extends HTMLAttributes<HTMLElement> {
  keys?: string
}

export function CommandShortcut({ keys, className, children, ...props }: CommandShortcutProps) {
  return (
    <kbd
      data-slot="command-shortcut"
      className={cn(
        "ms-auto shrink-0 font-sans text-caption font-medium text-secondary pointer-coarse:hidden",
        className,
      )}
      {...props}
    >
      {children ?? (keys ? formatCommandShortcut(keys) : null)}
    </kbd>
  )
}
