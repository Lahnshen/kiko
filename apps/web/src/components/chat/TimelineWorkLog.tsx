import type { IconSvgElement } from "@hugeicons/react"
import { AlertCircleIcon, ArrowDown01Icon, ArrowRight01Icon, Brain01Icon, BubbleChatIcon, Cancel01Icon, CheckListIcon, CodeIcon, ComputerIcon, ComputerTerminal01Icon, FlashIcon, GitPullRequestIcon, Globe02Icon, Hammer01Icon, PencilEdit02Icon, Search01Icon, SmartPhone01Icon, SparklesIcon, Tick02Icon, ViewIcon, Wrench01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  createContext,
  createElement,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  type ComponentType,
  type KeyboardEvent,
  type ReactNode,
} from "react"
import type { ToolActivityIcon } from "@kiko/client/contracts/index"
import type { WorkEntryIconName } from "@kiko/client/timeline/TimelineToolActivityIcon"
import { formatChatTimestampTooltip, formatDayAwareTimestamp } from "@kiko/client/timeline/timestampFormat"
import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip"
import { cn } from "~/lib/utils"
import { PackageErrorBoundary } from "~/packages/PackageErrorBoundary"
import { useAdditiveSlotEntries, usePackageSlotSnapshot } from "~/packages/slot-store"

/**
 * t3code's work log parts (ported verbatim from apps/web/src/components/chat/timeline-work-log.tsx)
 * in React 19. Structure and class strings match t3code exactly.
 */

export const ChevronDownIcon = ({ className }: { readonly className?: string }) => (
  <AppIcon icon={ArrowDown01Icon} size={24} className={className} aria-hidden="true" />
)
export const ChevronRightIcon = ({ className }: { readonly className?: string }) => (
  <AppIcon icon={ArrowRight01Icon} size={24} className={className} aria-hidden="true" />
)
export const CircleAlertIcon = ({ className }: { readonly className?: string }) => (
  <AppIcon icon={AlertCircleIcon} size={24} className={className} aria-hidden="true" />
)
export const XIcon = ({ className }: { readonly className?: string }) => (
  <AppIcon icon={Cancel01Icon} size={24} className={className} aria-hidden="true" />
)

// ---- WorkLog.tsx ----

const GroupedRows = createContext(false)

/** Groups may span virtualized timeline items. Each part owns its trailing space. */
export function WorkLogBlock({
  layout,
  continues,
  children,
}: {
  readonly layout?: "standalone" | "group-header" | "group-content"
  readonly continues?: boolean | undefined
  readonly children: ReactNode
}) {
  return (
    <div
      className={
        continues || layout === "group-header"
          ? "pb-0"
          : layout === "group-content"
            ? "pb-1"
            : "pb-2"
      }
    >
      {children}
    </div>
  )
}

export function WorkLogList({ children }: { readonly children: ReactNode }) {
  return (
    <GroupedRows value={true}>
      <div className="flex min-w-0 flex-col">{children}</div>
    </GroupedRows>
  )
}

type RowContent = {
  readonly icon?: ReactNode
  readonly label: ReactNode
  readonly trailing?: ReactNode
  readonly wrapLabel?: boolean
}

const focusRingClassName =
  "rounded-md focus-visible:outline-none focus-visible:shadow-focus"

export type LineProps = {
  readonly role?: "button"
  readonly tabIndex?: 0
  readonly "aria-label"?: string
  readonly "aria-expanded"?: boolean
  readonly "aria-controls"?: string
  readonly onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void
}

function WorkLogLine(props: RowContent & LineProps) {
  return (
    <div
      role={props.role}
      tabIndex={props.tabIndex}
      aria-label={props["aria-label"]}
      aria-expanded={props["aria-expanded"]}
      aria-controls={props["aria-controls"]}
      onKeyDown={(event) => props.onKeyDown?.(event)}
      className={cn(
        "flex min-h-6 min-w-0 gap-1.5 text-body leading-relaxed select-none [&_*]:select-none",
        props.wrapLabel ? "items-start" : "items-center",
        props.role === "button" && focusRingClassName,
      )}
    >
      <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
        {props.icon && (
          <span className="relative w-6 shrink-0 leading-0">
            <span className="inline-block size-6 overflow-hidden align-[calc(0.5cap_-_0.75rem)]">
              <span className="flex size-full items-center justify-center">{props.icon}</span>
            </span>
          </span>
        )}
        <div
          className={cn(
            "min-w-0 flex-1 text-secondary",
            !props.wrapLabel && "truncate [&_*]:whitespace-nowrap",
          )}
        >
          {props.label}
        </div>
      </div>
      {props.trailing}
    </div>
  )
}

function rowClassName(grouped: boolean, interactive: boolean, focusable = interactive) {
  return cn(
    "group/timeline-row relative w-full min-w-0 rounded-md px-0.5 text-left transition-colors",
    grouped ? "py-0" : "py-0.5",
    interactive && "cursor-pointer",
    focusable && focusRingClassName,
  )
}

export function WorkLogButton(
  props: RowContent & {
    readonly "aria-label"?: string
    readonly "aria-expanded"?: boolean
    readonly onClick: () => void
  },
) {
  const grouped = useContext(GroupedRows)
  return (
    <button
      type="button"
      className={rowClassName(grouped, true)}
      aria-label={props["aria-label"]}
      aria-expanded={props["aria-expanded"]}
      onClick={() => props.onClick()}
    >
      <WorkLogLine
        icon={props.icon}
        label={props.label}
        trailing={props.trailing}
        wrapLabel={props.wrapLabel}
      />
    </button>
  )
}

type ToolCallViewComponent = ComponentType<{
  readonly sdk: NonNullable<TockSlotEntryDescriptor["sdk"]>
  readonly slot: TockSlotEntryDescriptor["slot"]
  readonly props: Readonly<Record<string, unknown>>
  readonly defaultContent?: ReactNode
}>

function selectToolCallView(
  entries: readonly TockSlotEntryDescriptor[],
  toolName: string,
  crashed: ReadonlyMap<string, string>,
): TockSlotEntryDescriptor | undefined {
  const target = toolName.trim().toLowerCase()
  if (!target) return undefined
  let wildcard: TockSlotEntryDescriptor | undefined
  for (const entry of entries) {
    if (crashed.has(entry.packageId)) continue
    if (!entry.component || !entry.sdk) continue
    const single = entry.config.tool
    const list = entry.config.tools
    const hasSingle = typeof single === "string" && single.trim().length > 0
    const hasList = Array.isArray(list)
    if (!hasSingle && !hasList) {
      wildcard ??= entry
      continue
    }
    if (hasSingle) {
      const normalized = single.trim().toLowerCase()
      if (normalized === target) return entry
      if (normalized === "*") wildcard ??= entry
    }
    if (hasList) {
      for (const item of list) {
        if (typeof item !== "string") continue
        const normalized = item.trim().toLowerCase()
        if (normalized === target) return entry
        if (normalized === "*") wildcard ??= entry
      }
    }
  }
  return wildcard
}

function PackageToolCallView({
  entries,
  toolName,
  slotProps,
  fallback,
}: {
  readonly entries: readonly TockSlotEntryDescriptor[]
  readonly toolName: string
  readonly slotProps: Readonly<Record<string, unknown>>
  readonly fallback: ReactNode
}): ReactNode {
  const { crashed } = usePackageSlotSnapshot()
  const matched = selectToolCallView(entries, toolName, crashed)
  if (!matched || !matched.component || !matched.sdk) return fallback
  const ComponentFn = matched.component as ToolCallViewComponent
  const key = `${matched.packageId}@${matched.version}:${matched.exportName}`
  return (
    <PackageErrorBoundary
      packageId={matched.packageId}
      slot="tool.callView"
      resetKey={key}
      fallback={fallback}
    >
      {createElement(ComponentFn, {
        sdk: matched.sdk,
        slot: "tool.callView",
        props: slotProps,
        defaultContent: fallback,
      })}
    </PackageErrorBoundary>
  )
}

/**
 * Div disclosure permits selectable detail and nested actions. `toggle` goes on
 * the header line only: assistive tech hides a button's children.
 */
export function WorkLogRow(
  props: RowContent & {
    readonly toggle?: LineProps | undefined
    readonly onClick?: (() => void) | undefined
    readonly children?: ReactNode
    readonly entryId?: string
    readonly itemType?: string
    readonly visibility?: string
    readonly toolName?: string
    readonly toolInput?: unknown
    readonly toolOutput?: unknown
    readonly toolStatus?: string
    readonly role?: "group"
    readonly "aria-label"?: string
  },
) {
  const grouped = useContext(GroupedRows)
  const detailsId = useId()
  const toolCallEntries = useAdditiveSlotEntries("tool.callView")

  const defaultRow = (
    <div
      role={props.role}
      aria-label={props["aria-label"]}
      className={rowClassName(grouped, props.onClick !== undefined, false)}
      onClick={() => props.onClick?.()}
      data-work-entry-id={props.entryId}
      data-v2-item-type={props.itemType}
      data-v2-item-visibility={props.visibility}
    >
      <WorkLogLine
        aria-controls={props.toggle ? detailsId : undefined}
        {...props.toggle}
        icon={props.icon}
        label={props.label}
        trailing={props.trailing}
        wrapLabel={props.wrapLabel}
      />
      {props.toggle ? <div id={detailsId}>{props.children}</div> : props.children}
    </div>
  )

  if (toolCallEntries.length === 0) return defaultRow
  const resolvedToolName = props.toolName ?? props.itemType ?? ""
  if (!resolvedToolName) return defaultRow

  return (
    <PackageToolCallView
      entries={toolCallEntries}
      toolName={resolvedToolName}
      slotProps={{
        toolName: resolvedToolName,
        entryId: props.entryId,
        itemType: props.itemType,
        visibility: props.visibility,
        toolInput: props.toolInput,
        toolOutput: props.toolOutput,
        toolStatus: props.toolStatus,
      }}
      fallback={defaultRow}
    />
  )
}

const LIVE_EDGE_PX = 4

export function WorkLogDetails({
  children,
  kind = "text",
  followLive = false,
}: {
  readonly children: ReactNode
  readonly kind?: "text" | "panel" | "compact-panel" | "media"
  readonly followLive?: boolean
}) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const atLiveEdgeRef = useRef(true)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- pins the work-log scroller DOM to its live edge after layout
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (followLive && atLiveEdgeRef.current && scroller) {
      scroller.scrollTop = scroller.scrollHeight
    }
  })

  return (
    <div
      ref={scrollerRef}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget
        atLiveEdgeRef.current = scrollHeight - scrollTop - clientHeight <= LIVE_EDGE_PX
      }}
      data-scrollable=""
      className={cn(
        // Output never grows the log past this: it scrolls inside, following its live edge while the tool runs.
        "cursor-auto max-h-[min(16rem,42dvh)] overflow-auto overscroll-contain scrollbar-gutter-stable",
        kind === "text"
          ? "ms-7 flex flex-col gap-3 px-0.5 py-1 select-text"
          : kind === "panel"
            ? "ms-1 mt-0.5 mb-1.5 pb-2"
            : kind === "compact-panel"
              ? "ms-1 my-0.5"
              : "ms-1 mt-1",
      )}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  )
}

export function ActivityShimmerOverlay({ children }: { readonly children: ReactNode }) {
  return (
    <span
      aria-hidden="true"
      className="live-activity-focus pointer-events-none absolute inset-y-0 select-none"
    >
      <span className="live-activity-focus-counter block">
        <span className="live-activity-focus-aligned block text-primary">{children}</span>
      </span>
    </span>
  )
}

// ---- TimelineRowParts.tsx ----

/** Kiko has no timestamp-format setting, so rows use t3code's default ("locale"). */
export function TimelineRowTimestamp({
  createdAt,
  className,
  alwaysVisible,
}: {
  readonly createdAt: string
  readonly className?: string
  readonly alwaysVisible?: boolean
}) {
  const shortLabel = formatDayAwareTimestamp(createdAt)
  if (!shortLabel) return null
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className={cn(
              "pointer-events-none absolute me-1 shrink-0 whitespace-nowrap rounded-md text-secondary text-caption tabular-nums opacity-0 group-hover/timeline-row:pointer-events-auto group-hover/timeline-row:static group-hover/timeline-row:opacity-100 group-focus-within/timeline-row:pointer-events-auto group-focus-within/timeline-row:static group-focus-within/timeline-row:opacity-100",
              alwaysVisible && "pointer-events-auto static opacity-100",
              className,
            )}
          />
        }
      >
        {shortLabel}
      </TooltipTrigger>
      <TooltipPopup>{formatChatTimestampTooltip(createdAt)}</TooltipPopup>
    </Tooltip>
  )
}

// ---- TimelineToolActivityIcon.tsx ----

export const failedToolIconClassName = "text-danger"

export function toolIconAcceptsTint(toolIcon: ToolActivityIcon | undefined): boolean {
  return toolIcon === undefined
}

const WORK_ENTRY_ICONS: Record<WorkEntryIconName, IconSvgElement> = {
  bot: SparklesIcon,
  brain: Brain01Icon,
  browser: Globe02Icon,
  check: Tick02Icon,
  "list-todo": CheckListIcon,
  "circle-alert": AlertCircleIcon,
  computer: ComputerIcon,
  code: CodeIcon,
  device: SmartPhone01Icon,
  eye: ViewIcon,
  globe: Globe02Icon,
  hammer: Hammer01Icon,
  "message-circle": BubbleChatIcon,
  search: Search01Icon,
  "square-pen": PencilEdit02Icon,
  terminal: ComputerTerminal01Icon,
  "pull-request": GitPullRequestIcon,
  "t3-code": SparklesIcon,
  wrench: Wrench01Icon,
  x: Cancel01Icon,
  zap: FlashIcon,
}

export function ToolActivityIconView({
  fallbackName,
  className,
  muted,
}: {
  readonly icon: ToolActivityIcon | undefined
  readonly fallbackName: WorkEntryIconName
  readonly className: string
  readonly muted: boolean
}) {
  return <AppIcon icon={WORK_ENTRY_ICONS[fallbackName]} className={cn(className, muted && "text-secondary")} />
}
