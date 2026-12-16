import {
  Add01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Calendar03Icon,
  Cancel01Icon,
  Clock01Icon,
  Edit02Icon,
  FilterHorizontalIcon,
  FlashIcon,
  Loading03Icon,
  MagicWand01Icon,
  Message01Icon,
  PauseIcon,
  PencilEdit02Icon,
  PlayIcon,
  RepeatIcon,
  Search01Icon,
  SidebarLeft01Icon,
} from "@hugeicons/core-free-icons"
import { KIKO_ROUTES, MAIN_THREAD_ID } from "@kiko/protocol"
import { useNavigate } from "@tanstack/react-router"
import { type ReactElement, useMemo, useRef, useState } from "react"
import { Menu, MenuContent, MenuGroup, MenuGroupLabel, MenuItem, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger, menuItemClass } from "~/components/ui/menu"
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover"
import { SkeletonLine } from "~/components/ui/skeleton"
import { toast } from "~/components/ui/toast"
import { AppIcon } from "~/components/ui/huge-icon"
import { cn } from "~/lib/utils"
import { useSessions } from "~/state/app-store"
import { useWorkspaceStore } from "~/state/workspace-store"
import {
  type RoutineView,
  useRoutineRunNowMutation,
  useRoutineUpsertMutation,
  useRoutinesQuery,
} from "~/state/queries"
import {
  DEFAULT_YUKI_SETUP_PROMPT,
  type RoutineUpsertWithMeta,
  type RoutineViewWithMeta,
  type ScheduledTaskDraft,
  type ScheduledTaskFocusSection,
  ScheduledTaskModal,
  formatScheduleSummary,
  routineToDraft,
  startYukiRoutineSetup,
} from "./ScheduledTaskModal"
import { NO_ITEMS } from "~/lib/no-items"

type StatusFilter = "all" | "enabled" | "attention"
type TriggerFilter = "all" | "schedule" | "event" | "builtin"
type GroupKey = "schedule" | "event" | "builtin" | "disabled"

const STATUS_FILTER_OPTIONS: readonly { readonly value: StatusFilter; readonly label: string }[] = [
  { value: "all", label: "All" },
  { value: "enabled", label: "Enabled" },
  { value: "attention", label: "Needs attention" },
]

const TRIGGER_FILTER_OPTIONS: readonly { readonly value: TriggerFilter; readonly label: string }[] = [
  { value: "all", label: "All triggers" },
  { value: "schedule", label: "Schedule" },
  { value: "event", label: "Event" },
  { value: "builtin", label: "Built in" },
]

const GROUP_META: readonly {
  readonly key: GroupKey
  readonly label: string
  readonly columnLabel: string
}[] = [
  { key: "schedule", label: "Schedule", columnLabel: "Next run" },
  { key: "event", label: "Event", columnLabel: "Waits for" },
  { key: "builtin", label: "Built in", columnLabel: "Next run" },
  { key: "disabled", label: "Disabled", columnLabel: "" },
]

function RoutineGroupBand({
  group,
  count,
  collapsed,
  onToggle,
}: {
  readonly group: (typeof GROUP_META)[number]
  readonly count: number
  readonly collapsed: boolean
  readonly onToggle: () => void
}): ReactElement {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={!collapsed}
      className="flex h-9 w-full cursor-pointer items-center gap-2 rounded-[var(--yk-radius-card)] bg-[var(--yk-group-band)] px-4 text-footnote outline-none transition-colors duration-fast ease-out select-none hover:bg-hover active:bg-pressed focus:outline-none focus-visible:outline-none focus-visible:ring-0"
    >
      <AppIcon icon={collapsed ? ArrowRight01Icon : ArrowDown01Icon} size={12} strokeWidth={1.5} className="shrink-0 text-muted" />
      <span className="font-medium text-primary">{group.label}</span>
      <span className="text-muted tabular-nums">{count}</span>
      {group.columnLabel ? <span className="ml-auto w-[120px] text-right text-caption text-muted">{group.columnLabel}</span> : null}
    </button>
  )
}

function getRoutineTriggerCategory(routine: RoutineView): "schedule" | "event" | "builtin" {
  const meta = routine as RoutineViewWithMeta
  if (meta.triggerKind === "builtin" || routine.id.startsWith("builtin:")) return "builtin"
  if (
    meta.triggerKind === "event" ||
    meta.triggerKind === "telegram" ||
    meta.triggerKind === "webhook"
  ) {
    return "event"
  }
  if (routine.watchKind) return "event"
  if (routine.watchTarget?.startsWith("webhook:")) return "event"
  if (routine.surfaceId && routine.surfaceId.toLowerCase().includes("telegram")) return "event"
  return "schedule"
}

function getRoutineGroup(routine: RoutineView): GroupKey {
  if (!routine.enabled) return "disabled"
  return getRoutineTriggerCategory(routine)
}

function isShoutingLine(line: string): boolean {
  const letters = line.replace(/[^a-zA-Z]/g, "")
  if (letters.length < 6) return false
  const upper = letters.replace(/[^A-Z]/g, "").length
  return upper / letters.length >= 0.72
}

function cleanPromptLine(raw: string): string {
  return raw
    .replace(/^#+\s*/, "")
    .replace(/^[-*•]\s+/, "")
    .replace(/^>\s+/, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
}

function getRoutineShortDescription(routine: RoutineView): string {
  const meta = routine as RoutineViewWithMeta
  const explicit = meta.description?.trim()
  if (explicit) return explicit

  const lines = routine.prompt
    .split(/\r?\n/)
    .map(cleanPromptLine)
    .filter((l) => l.length > 0)

  if (lines.length === 0) return ""

  const calmLine = lines.find((l) => !isShoutingLine(l))
  if (calmLine) {
    const firstSentence = calmLine.split(/(?<=[.!?])\s+/)[0] ?? calmLine
    return firstSentence.length > 110 ? `${firstSentence.slice(0, 107).trimEnd()}…` : firstSentence
  }

  const fallback = lines[0]!
  const softened = fallback.charAt(0).toUpperCase() + fallback.slice(1).toLowerCase()
  return softened.length > 110 ? `${softened.slice(0, 107).trimEnd()}…` : softened
}

function formatNextRunCompact(ts: number | null, isEvent: boolean): string {
  if (!ts) return isEvent ? "On change" : "—"
  const target = new Date(ts)
  const now = new Date()
  const timePart = target.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfTarget = new Date(
    target.getFullYear(),
    target.getMonth(),
    target.getDate(),
  ).getTime()
  const dayDiff = Math.round((startOfTarget - startOfToday) / 86_400_000)

  if (dayDiff === 0) return timePart
  if (dayDiff === 1) return "Tomorrow"
  return target.toLocaleDateString([], { month: "short", day: "numeric" })
}

function formatTriggerChipLabel(routine: RoutineView): string {
  const meta = routine as RoutineViewWithMeta
  if (meta.triggerKind === "telegram") return "Telegram message"
  if (meta.triggerKind === "webhook" || routine.watchTarget?.startsWith("webhook:")) {
    return "Webhook"
  }
  if (routine.watchKind === "url") return "Page changes"
  if (routine.watchKind === "mcp") return "MCP event"
  if (routine.watchKind === "script") return "Script watch"
  if (routine.surfaceId && routine.surfaceId.toLowerCase().includes("telegram")) {
    return "Telegram message"
  }
  return formatScheduleSummary(routine.scheduleType, routine.schedule)
}

function renderRoutineIcon(group: GroupKey): ReactElement {
  switch (group) {
    case "builtin":
      return <AppIcon icon={MagicWand01Icon} size={16} strokeWidth={1.5} className="shrink-0 text-secondary" />
    case "event":
      return <AppIcon icon={FlashIcon} size={16} strokeWidth={1.5} className="shrink-0 text-secondary" />
    case "schedule":
    case "disabled":
      return <AppIcon icon={Calendar03Icon} size={16} strokeWidth={1.5} className="shrink-0 text-secondary" />
  }
}

const PILL_CHIP_CLASS =
  "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-pill)] bg-control px-2 text-caption text-secondary outline-none transition-colors duration-fast ease-out hover:bg-control-hover hover:text-primary active:bg-control-pressed focus:outline-none focus-visible:outline-none focus-visible:ring-0"

function RoutineRow({
  routine,
  groupKey,
  channelName,
  isRunningAction,
  onOpenDetail,
  onOpenChannel,
  onEdit,
  onRunNow,
  onToggleEnabled,
}: {
  readonly routine: RoutineView
  readonly groupKey: GroupKey
  readonly channelName: string | null
  readonly isRunningAction: boolean
  readonly onOpenDetail: () => void
  readonly onOpenChannel: (channelId: string) => void
  readonly onEdit: (focus?: ScheduledTaskFocusSection) => void
  readonly onRunNow: () => void
  readonly onToggleEnabled: (enabled: boolean) => void
}): ReactElement {
  const category = getRoutineTriggerCategory(routine)
  const isEvent = category === "event"
  const shortDesc = getRoutineShortDescription(routine)
  const triggerLabel = formatTriggerChipLabel(routine)
  const isRunning = Boolean(routine.hasActiveRun || isRunningAction)
  const isFailed = routine.enabled && routine.lastRunStatus === "failed"
  const isMainThread = !routine.channelId || routine.channelId === MAIN_THREAD_ID

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpenDetail}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault()
          onOpenDetail()
        }
      }}
      className="group flex h-[42px] cursor-pointer items-center gap-2.5 rounded-[var(--yk-radius-card)] px-4 outline-none transition-colors duration-fast ease-out hover:bg-hover active:bg-pressed focus:outline-none focus-visible:outline-none focus-visible:ring-0"
    >
      <span className="grid size-[18px] shrink-0 place-items-center">
        {renderRoutineIcon(groupKey)}
      </span>

      <span className="max-w-[220px] shrink-0 truncate text-footnote font-medium text-primary">
        {routine.name}
      </span>

      {shortDesc ? (
        <span className="min-w-0 flex-1 truncate text-footnote text-muted">{shortDesc}</span>
      ) : (
        <span className="min-w-0 flex-1" />
      )}

      {/* Rounded-full pill chips */}
      <div
        className="hidden shrink-0 items-center gap-1.5 sm:flex"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={() => onEdit("trigger")}
          title="Edit trigger & schedule"
          className={cn(PILL_CHIP_CLASS, "max-w-[172px]")}
        >
          <AppIcon
            icon={isEvent ? FlashIcon : RepeatIcon}
            size={12}
            strokeWidth={1.5}
            className="shrink-0 text-muted"
          />
          <span className="truncate">{triggerLabel}</span>
        </button>

        {isMainThread ? (
          <button
            type="button"
            onClick={() => onOpenChannel(MAIN_THREAD_ID)}
            title="Open Yuki"
            className={cn(PILL_CHIP_CLASS, "max-w-[150px]")}
          >
            <img
              src="/brand/yuki-fuji.svg"
              alt=""
              aria-hidden="true"
              className="size-3.5 shrink-0 select-none"
            />
            <span className="truncate">Yuki</span>
          </button>
        ) : channelName ? (
          <button
            type="button"
            onClick={() => onOpenChannel(routine.channelId!)}
            title={`Open ${channelName}`}
            className={cn(PILL_CHIP_CLASS, "max-w-[150px]")}
          >
            <AppIcon icon={Message01Icon} size={12} strokeWidth={1.5} className="shrink-0 text-muted" />
            <span className="truncate">{channelName}</span>
          </button>
        ) : null}
      </div>

      {/* Right status column (120px) */}
      <div
        className="flex w-[120px] shrink-0 items-center justify-end gap-2 text-footnote tabular-nums"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {isRunning ? (
          <span className="inline-flex items-center gap-1.5 text-primary">
            <span
              className="size-1.5 shrink-0 rounded-full bg-[var(--yk-run-running)]"
              aria-hidden="true"
            />
            <span>Running now</span>
          </span>
        ) : !routine.enabled ? (
          <button
            type="button"
            onClick={() => onToggleEnabled(true)}
            className="cursor-pointer text-secondary outline-none transition-colors duration-fast ease-out hover:text-primary focus:outline-none focus-visible:outline-none focus-visible:ring-0"
          >
            Enable
          </button>
        ) : isFailed ? (
          <>
            <span className="inline-flex items-center gap-1 font-medium text-primary">
              <AppIcon
                icon={Alert02Icon}
                size={13}
                strokeWidth={1.5}
                className="shrink-0 text-secondary"
              />
              <span>Failed</span>
            </span>
            <button
              type="button"
              onClick={onRunNow}
              className="cursor-pointer font-medium text-primary outline-none hover:underline focus:outline-none focus-visible:outline-none focus-visible:ring-0"
            >
              Retry
            </button>
          </>
        ) : (
          <>
            <span className="text-secondary group-hover:hidden">
              {formatNextRunCompact(routine.nextRunAt, isEvent)}
            </span>

            <div className="hidden items-center justify-end gap-0.5 group-hover:flex">
              <button
                type="button"
                onClick={onRunNow}
                title="Run now"
                aria-label={`Run ${routine.name} now`}
                className="grid size-6 cursor-pointer place-items-center rounded-[var(--yk-radius-pill)] text-secondary outline-none transition-colors duration-fast ease-out hover:bg-selected hover:text-primary focus:outline-none focus-visible:outline-none focus-visible:ring-0"
              >
                <AppIcon icon={PlayIcon} size={14} strokeWidth={1.5} />
              </button>
              <button
                type="button"
                onClick={() => onToggleEnabled(false)}
                title="Pause routine"
                aria-label={`Pause ${routine.name}`}
                className="grid size-6 cursor-pointer place-items-center rounded-[var(--yk-radius-pill)] text-secondary outline-none transition-colors duration-fast ease-out hover:bg-selected hover:text-primary focus:outline-none focus-visible:outline-none focus-visible:ring-0"
              >
                <AppIcon icon={PauseIcon} size={14} strokeWidth={1.5} />
              </button>
              <button
                type="button"
                onClick={() => onEdit()}
                title="Edit routine"
                aria-label={`Edit ${routine.name}`}
                className="grid size-6 cursor-pointer place-items-center rounded-[var(--yk-radius-pill)] text-secondary outline-none transition-colors duration-fast ease-out hover:bg-selected hover:text-primary focus:outline-none focus-visible:outline-none focus-visible:ring-0"
              >
                <AppIcon icon={Edit02Icon} size={14} strokeWidth={1.5} />
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export function ScheduledTasksPage(): ReactElement {
  const navigate = useNavigate()
  const sessions = useSessions()

  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all")
  const [triggerFilter, setTriggerFilter] = useState<TriggerFilter>("all")
  const [collapsedGroups, setCollapsedGroups] = useState<Readonly<Record<GroupKey, boolean>>>({
    schedule: false,
    event: false,
    builtin: false,
    disabled: true,
  })
  const [modalOpen, setModalOpen] = useState(false)
  const [modalDraft, setModalDraft] = useState<ScheduledTaskDraft | null>(null)
  const [modalFocus, setModalFocus] = useState<ScheduledTaskFocusSection | undefined>(undefined)
  const [runningIds, setRunningIds] = useState<ReadonlySet<string>>(() => new Set())
  const searchInputRef = useRef<HTMLInputElement>(null)

  const routinesQuery = useRoutinesQuery()
  const upsertRoutine = useRoutineUpsertMutation()
  const runNow = useRoutineRunNowMutation()

  const routines = routinesQuery.data ?? NO_ITEMS

  const channelTitleById = useMemo(() => {
    const map = new Map<string, string>()
    for (const s of sessions) {
      map.set(s.id, s.title || s.plainTitle || s.id)
    }
    return map
  }, [sessions])

  const activeFilterCount =
    (statusFilter !== "all" ? 1 : 0) + (triggerFilter !== "all" ? 1 : 0)
  const hasSearch = searchQuery.trim().length > 0
  const hasAnyFilterOrSearch = activeFilterCount > 0 || hasSearch

  const groupedRoutines = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const buckets: Record<GroupKey, RoutineView[]> = {
      schedule: [],
      event: [],
      builtin: [],
      disabled: [],
    }

    for (const routine of routines) {
      if (statusFilter === "enabled" && !routine.enabled) continue
      if (statusFilter === "attention" && !(routine.enabled && routine.lastRunStatus === "failed")) {
        continue
      }

      const category = getRoutineTriggerCategory(routine)
      if (triggerFilter !== "all" && category !== triggerFilter) continue

      if (q) {
        const meta = routine as RoutineViewWithMeta
        const channelTitle = routine.channelId ? (channelTitleById.get(routine.channelId) ?? "") : ""
        const hay =
          `${routine.name} ${meta.description ?? ""} ${routine.prompt} ${channelTitle} ${routine.watchTarget ?? ""}`.toLowerCase()
        if (!hay.includes(q)) continue
      }

      buckets[getRoutineGroup(routine)].push(routine)
    }

    for (const key of Object.keys(buckets) as GroupKey[]) {
      buckets[key].sort((a, b) => {
        if (a.hasActiveRun && !b.hasActiveRun) return -1
        if (!a.hasActiveRun && b.hasActiveRun) return 1
        const aNext = a.enabled && a.nextRunAt ? a.nextRunAt : Number.MAX_SAFE_INTEGER
        const bNext = b.enabled && b.nextRunAt ? b.nextRunAt : Number.MAX_SAFE_INTEGER
        if (aNext !== bNext) return aNext - bNext
        return a.name.localeCompare(b.name)
      })
    }

    return buckets
  }, [routines, statusFilter, triggerFilter, searchQuery, channelTitleById])

  const totalVisible =
    groupedRoutines.schedule.length +
    groupedRoutines.event.length +
    groupedRoutines.builtin.length +
    groupedRoutines.disabled.length

  const toggleGroup = (key: GroupKey) => {
    setCollapsedGroups((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const openNewModal = (draft: ScheduledTaskDraft | null = null) => {
    setModalDraft(draft)
    setModalFocus("name")
    setModalOpen(true)
  }

  const openEditModal = (routine: RoutineView, focus?: ScheduledTaskFocusSection) => {
    setModalDraft(routineToDraft(routine))
    setModalFocus(focus)
    setModalOpen(true)
  }

  const handleOpenChannel = (targetChannelId: string) => {
    if (targetChannelId === MAIN_THREAD_ID) {
      void navigate({ to: "/" })
    } else {
      void navigate({ to: KIKO_ROUTES.chat(targetChannelId) as never })
    }
  }

  const handleToggleEnabled = (routine: RoutineView, enabled: boolean) => {
    const meta = routine as RoutineViewWithMeta
    const payload: RoutineUpsertWithMeta = {
      id: routine.id,
      name: routine.name,
      ...(meta.description !== undefined ? { description: meta.description } : {}),
      ...(meta.triggerKind !== undefined ? { triggerKind: meta.triggerKind } : {}),
      schedule: routine.schedule,
      scheduleType: routine.scheduleType,
      prompt: routine.prompt,
      checkScript: routine.checkScript ?? null,
      quietIfUnchanged: routine.quietIfUnchanged,
      enabled,
      channelId: routine.channelId ?? null,
      watchKind: routine.watchKind ?? null,
      watchTarget: routine.watchTarget ?? null,
      autoDeleteOnMatch: routine.autoDeleteOnMatch,
      surfaceId: routine.surfaceId ?? null,
    }
    void upsertRoutine
      .mutateAsync({ routine: payload })
      .then(() => {
        toast.success(enabled ? `Enabled "${routine.name}"` : `Paused "${routine.name}"`)
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : `Failed to update "${routine.name}"`)
      })
  }

  const handleRunNow = (routine: RoutineView) => {
    setRunningIds((prev) => {
      const next = new Set(prev)
      next.add(routine.id)
      return next
    })
    void runNow
      .mutateAsync({ routineId: routine.id })
      .then(() => {
        toast.success(`Started "${routine.name}"`)
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : `Failed to run "${routine.name}"`)
      })
      .finally(() => {
        setRunningIds((prev) => {
          const next = new Set(prev)
          next.delete(routine.id)
          return next
        })
      })
  }

  const sidebarOpen = useWorkspaceStore((s) => s.sidebarOpen)
  const toggleSidebar = useWorkspaceStore((s) => s.toggleSidebar)

  return (
    <div className="relative h-full overflow-x-hidden overflow-y-auto bg-canvas tk-scroll">
      {!sidebarOpen && (
        <div className="sticky top-0 z-20 flex h-12 items-center px-3 md:absolute md:start-3 md:top-3 md:h-auto md:px-0">
          <button
            type="button"
            aria-label="Open sidebar"
            title="Open sidebar (⌘B)"
            onClick={() => toggleSidebar(true)}
            className="grid size-8 cursor-pointer place-items-center rounded-[var(--yk-radius-card)] bg-control text-secondary outline-none transition-colors duration-fast hover:bg-control-hover hover:text-primary active:bg-control-pressed"
          >
            <AppIcon icon={SidebarLeft01Icon} size={16} strokeWidth={1.5} />
          </button>
        </div>
      )}
      <div className="mx-auto w-full max-w-[840px] px-6 pt-6 pb-16 sm:pt-[120px]">
        {/* Header row */}
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <h1 className="m-0 font-title text-display font-normal text-primary/75">Routines</h1>

          <div className="flex items-center gap-1.5">
            {/* Search popover */}
            <Popover
              open={searchOpen}
              onOpenChange={(next) => {
                setSearchOpen(next)
                if (next) {
                  requestAnimationFrame(() => searchInputRef.current?.focus())
                }
              }}
            >
              <PopoverTrigger
                title="Search routines"
                aria-label="Search routines"
                className={cn(
                  "grid size-8 shrink-0 cursor-pointer place-items-center outline-none transition-colors duration-fast ease-out focus:outline-none focus-visible:outline-none focus-visible:ring-0",
                  hasSearch
                    ? "rounded-[var(--yk-radius-card)] bg-selected text-primary [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover"
                    : "rounded-[var(--yk-radius-pill)] bg-control text-primary hover:bg-control-hover active:bg-control-pressed",
                )}
              >
                <AppIcon icon={Search01Icon} size={15} strokeWidth={1.5} />
              </PopoverTrigger>
              <PopoverContent align="end" width="sm" padding="compact">
                <div className="flex items-center gap-2">
                  <AppIcon icon={Search01Icon} size={14} strokeWidth={1.5} className="shrink-0 text-muted" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setSearchOpen(false)
                      }
                    }}
                    placeholder="Search routines…"
                    aria-label="Search routines"
                    autoFocus
                    className="min-w-0 flex-1 bg-transparent text-base text-primary outline-none placeholder:text-muted focus:outline-none focus-visible:outline-none focus-visible:ring-0 pointer-fine:text-footnote"
                  />
                  {hasSearch ? (
                    <button
                      type="button"
                      onClick={() => setSearchQuery("")}
                      aria-label="Clear search"
                      className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-[var(--yk-radius-pill)] text-muted outline-none transition-colors hover:text-primary focus:outline-none focus-visible:outline-none focus-visible:ring-0"
                    >
                      <AppIcon icon={Cancel01Icon} size={13} strokeWidth={1.5} />
                    </button>
                  ) : null}
                </div>
              </PopoverContent>
            </Popover>

            {/* Filter menu */}
            <Menu>
              <MenuTrigger
                aria-label="Filter routines"
                className={cn(
                  "inline-flex h-8 cursor-pointer items-center gap-1.5 px-2.5 text-footnote outline-none transition-colors duration-fast ease-out focus:outline-none focus-visible:outline-none focus-visible:ring-0",
                  activeFilterCount > 0
                    ? "rounded-[var(--yk-radius-card)] bg-selected text-primary [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover"
                    : "rounded-[var(--yk-radius-pill)] bg-control text-primary hover:bg-control-hover active:bg-control-pressed",
                )}
              >
                <AppIcon icon={FilterHorizontalIcon} size={14} strokeWidth={1.5} />
                <span>Filter</span>
                {activeFilterCount > 0 ? (
                  <span className="grid size-4 place-items-center rounded-full [background:var(--yk-btn-primary)] text-3xs font-medium text-white tabular-nums">
                    {activeFilterCount}
                  </span>
                ) : null}
              </MenuTrigger>
              <MenuContent align="end" width="default">
                <MenuGroup>
                  <MenuGroupLabel>Status</MenuGroupLabel>
                  <MenuRadioGroup
                    value={statusFilter}
                    onValueChange={(value) => setStatusFilter(value as StatusFilter)}
                  >
                    {STATUS_FILTER_OPTIONS.map((opt) => (
                      <MenuRadioItem
                        key={opt.value}
                        value={opt.value}
                        className={cn(
                          menuItemClass,
                          statusFilter !== opt.value && "text-secondary",
                        )}
                      >
                        <span>{opt.label}</span>
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuGroup>

                <MenuSeparator />

                <MenuGroup>
                  <MenuGroupLabel>Trigger</MenuGroupLabel>
                  <MenuRadioGroup
                    value={triggerFilter}
                    onValueChange={(value) => setTriggerFilter(value as TriggerFilter)}
                  >
                    {TRIGGER_FILTER_OPTIONS.map((opt) => (
                      <MenuRadioItem
                        key={opt.value}
                        value={opt.value}
                        className={cn(
                          menuItemClass,
                          triggerFilter !== opt.value && "text-secondary",
                        )}
                      >
                        <span>{opt.label}</span>
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                </MenuGroup>

                {activeFilterCount > 0 ? (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      onClick={() => {
                        setStatusFilter("all")
                        setTriggerFilter("all")
                      }}
                      className="text-secondary"
                    >
                      <span>Reset filters</span>
                    </MenuItem>
                  </>
                ) : null}
              </MenuContent>
            </Menu>

            {/* + New routine dropdown */}
            <Menu>
              <MenuTrigger className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-pill)] [background:var(--yk-btn-primary)] px-3 text-footnote font-medium text-white outline-none transition-colors duration-fast ease-out hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)] focus:outline-none focus-visible:outline-none focus-visible:ring-0">
                <AppIcon icon={Add01Icon} size={14} strokeWidth={1.5} />
                <span>New routine</span>
                <AppIcon icon={ArrowDown01Icon} size={13} strokeWidth={1.5} className="opacity-85" />
              </MenuTrigger>
              <MenuContent align="end" width="content">
                <MenuItem
                  onClick={() =>
                    startYukiRoutineSetup(navigate, DEFAULT_YUKI_SETUP_PROMPT, "New routine")
                  }
                >
                  <AppIcon icon={MagicWand01Icon} size={15} strokeWidth={1.5} className="text-secondary" />
                  <span>Ask Yuki</span>
                </MenuItem>
                <MenuItem onClick={() => openNewModal(null)}>
                  <AppIcon icon={PencilEdit02Icon} size={15} strokeWidth={1.5} className="text-secondary" />
                  <span>Set up manually</span>
                </MenuItem>
              </MenuContent>
            </Menu>
          </div>
        </div>

        {/* Main list states: real-measured 36px group band + 42px rows with X.com GPU shimmer */}
        {routinesQuery.isLoading ? (
          <div aria-busy="true" aria-label="Loading routines" className="-mx-4 space-y-2">
            <section>
              <div className="flex h-9 w-full items-center gap-2 rounded-[var(--yk-radius-card)] bg-[var(--yk-group-band)] px-4">
                <SkeletonLine className="h-3 w-24" />
                <SkeletonLine className="h-3 w-5" />
              </div>
              <div className="mt-0.5 space-y-0.5">
                {[
                  { title: "34%", schedule: "18%" },
                  { title: "46%", schedule: "15%" },
                  { title: "28%", schedule: "20%" },
                  { title: "40%", schedule: "16%" },
                ].map((row, idx) => (
                  <div
                    key={idx}
                    className="flex min-h-[42px] items-center gap-3 rounded-[var(--yk-radius-card)] px-4 py-2"
                  >
                    <SkeletonLine className="size-4 flex-none rounded-full" />
                    <SkeletonLine className="h-3.5" style={{ width: row.title }} />
                    <SkeletonLine className="ms-auto h-3" style={{ width: row.schedule }} />
                  </div>
                ))}
              </div>
            </section>
          </div>
        ) : routinesQuery.isError ? (
          <div className="flex flex-col items-center rounded-[var(--yk-radius-card)] bg-[var(--yk-group-band)] px-6 py-10 text-center">
            <div className="text-body text-primary">Couldn’t load routines.</div>
            <div className="mt-1 text-footnote text-secondary">
              {routinesQuery.error instanceof Error
                ? routinesQuery.error.message
                : "Please try again."}
            </div>
            <button
              type="button"
              onClick={() => void routinesQuery.refetch()}
              disabled={routinesQuery.isFetching}
              className="mt-4 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-pill)] bg-control px-3 text-footnote font-medium text-primary outline-none transition-colors duration-fast ease-out hover:bg-control-hover active:bg-control-pressed focus:outline-none focus-visible:outline-none focus-visible:ring-0 disabled:opacity-disabled"
            >
              <AppIcon
                icon={routinesQuery.isFetching ? Loading03Icon : RepeatIcon}
                size={14}
                strokeWidth={1.5}
              />
              <span>Retry</span>
            </button>
          </div>
        ) : (
          <>
            {routines.length === 0 ? (
              <div className="flex flex-col items-center rounded-[var(--yk-radius-card)] bg-[var(--yk-group-band)] px-6 py-10 text-center">
                <span className="grid size-10 place-items-center rounded-[var(--yk-radius-card)] bg-control text-secondary">
                  <AppIcon icon={Clock01Icon} size={20} strokeWidth={1.5} />
                </span>
                <div className="mt-3 text-body font-medium text-primary">No routines yet</div>
                <div className="mt-1 max-w-sm text-footnote text-secondary">
                  Automate recurring briefs, inbox triage, or monitoring on a schedule or event.
                </div>
                <div className="mt-4 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      startYukiRoutineSetup(navigate, DEFAULT_YUKI_SETUP_PROMPT, "New routine")
                    }
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-pill)] [background:var(--yk-btn-primary)] px-3 text-footnote font-medium text-white outline-none transition-colors duration-fast ease-out hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)] focus:outline-none focus-visible:outline-none focus-visible:ring-0"
                  >
                    <AppIcon icon={MagicWand01Icon} size={14} strokeWidth={1.5} />
                    <span>Ask Yuki</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openNewModal(null)}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-pill)] bg-control px-3 text-footnote text-primary outline-none transition-colors duration-fast ease-out hover:bg-control-hover active:bg-control-pressed focus:outline-none focus-visible:outline-none focus-visible:ring-0"
                  >
                    Set up manually
                  </button>
                </div>
              </div>
            ) : totalVisible === 0 ? (
              <div className="flex flex-col items-center rounded-[var(--yk-radius-card)] bg-[var(--yk-group-band)] px-6 py-8 text-center">
                <div className="text-body text-primary">No matching routines</div>
                <div className="mt-1 text-footnote text-secondary">
                  Try adjusting your search or filter settings.
                </div>
                {hasAnyFilterOrSearch ? (
                  <button
                    type="button"
                    onClick={() => {
                      setStatusFilter("all")
                      setTriggerFilter("all")
                      setSearchQuery("")
                    }}
                    className="mt-3 inline-flex h-8 cursor-pointer items-center rounded-[var(--yk-radius-pill)] bg-control px-3 text-footnote text-primary outline-none transition-colors duration-fast ease-out hover:bg-control-hover active:bg-control-pressed focus:outline-none focus-visible:outline-none focus-visible:ring-0"
                  >
                    Clear filters
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="-mx-4 space-y-2">
                {GROUP_META.map((group) => {
                  const items = groupedRoutines[group.key]
                  if (items.length === 0) return null
                  const isCollapsed = collapsedGroups[group.key]

                  return (
                    <section key={group.key} aria-label={group.label}>
                      <RoutineGroupBand
                        group={group}
                        count={items.length}
                        collapsed={isCollapsed}
                        onToggle={() => toggleGroup(group.key)}
                      />

                      {!isCollapsed ? (
                        <div className="mt-0.5 space-y-0.5">
                          {items.map((routine) => (
                            <RoutineRow
                              key={routine.id}
                              routine={routine}
                              groupKey={group.key}
                              channelName={
                                routine.channelId
                                  ? (channelTitleById.get(routine.channelId) ?? "Channel")
                                  : null
                              }
                              isRunningAction={runningIds.has(routine.id)}
                              onOpenDetail={() => {
                                void navigate({
                                  to: KIKO_ROUTES.routine(routine.id) as never,
                                })
                              }}
                              onOpenChannel={handleOpenChannel}
                              onEdit={(focus) => openEditModal(routine, focus)}
                              onRunNow={() => handleRunNow(routine)}
                              onToggleEnabled={(enabled) => handleToggleEnabled(routine, enabled)}
                            />
                          ))}
                        </div>
                      ) : null}
                    </section>
                  )
                })}
              </div>
            )}
          </>
        )}
      </div>

      <ScheduledTaskModal
        open={modalOpen}
        onOpenChange={setModalOpen}
        initialDraft={modalDraft}
        initialFocus={modalFocus}
      />
    </div>
  )
}
