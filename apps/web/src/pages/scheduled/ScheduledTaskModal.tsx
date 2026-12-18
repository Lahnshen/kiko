import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  Calendar03Icon,
  Copy01Icon,
  Delete02Icon,
  FlashIcon,
  Globe02Icon,
  MagicWand01Icon,
  Message01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { isRelayOrigin, MAIN_THREAD_ID } from "@kiko/protocol"
import { useNavigate } from "@tanstack/react-router"
import { type FormEvent, type ReactElement, useEffect, useMemo, useRef, useState } from "react"
import { Checkbox, Input, Select, Switch, Textarea } from "~/components/ui/controls"
import { Dialog, DialogPanel, DialogPopup, DialogTitle } from "~/components/ui/dialog"
import { toast } from "~/components/ui/toast"
import { AppIcon } from "~/components/ui/huge-icon"
import { getBackendConfig } from "~/lib/backend-config"
import { cn } from "~/lib/utils"
import { createChannel, sendMessage, useSessions } from "~/state/app-store"
import {
  type RoutineUpsertInput,
  type RoutineView,
  useRoutineDeleteMutation,
  useRoutineUpsertMutation,
} from "~/state/queries"

export type ScheduleFrequency = "daily" | "weekdays" | "weekly" | "interval" | "delayed" | "cron"

export type RoutineTriggerKind = "schedule" | "event" | "telegram" | "webhook" | "builtin"

export type RoutineViewWithMeta = RoutineView & {
  readonly description?: string | null
  readonly triggerKind?: RoutineTriggerKind | null
}

export type RoutineUpsertWithMeta = RoutineUpsertInput & {
  readonly description?: string | null
  readonly triggerKind?: RoutineTriggerKind | null
}

type TriggerMode = "schedule" | "event" | "telegram" | "webhook"

export interface ScheduledTaskDraft {
  readonly id?: string
  readonly name: string
  readonly description?: string | null
  readonly triggerKind?: RoutineTriggerKind | null
  readonly prompt: string
  readonly frequency: ScheduleFrequency
  readonly time: string
  readonly weekday?: string
  readonly intervalHours?: string
  readonly delaySeconds?: string
  readonly cronExpr?: string
  readonly rawSchedule?: string
  readonly rawScheduleType?: RoutineUpsertInput["scheduleType"]
  readonly quietIfUnchanged?: boolean
  readonly channelId?: string | null
  readonly checkScript?: string | null
  readonly enabled?: boolean
  readonly watchKind?: "script" | "url" | "mcp" | null
  readonly watchTarget?: string | null
  readonly autoDeleteOnMatch?: boolean
  readonly surfaceId?: string | null
}

export type ScheduledTaskFocusSection =
  | "name"
  | "instructions"
  | "trigger"
  | "permissions"
  | "advanced"

export interface ScheduledTaskModalProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly initialDraft?: ScheduledTaskDraft | null
  readonly initialFocus?: ScheduledTaskFocusSection
  readonly onDeleted?: () => void
}

const TRIGGER_CHIPS: readonly {
  readonly id: TriggerMode
  readonly label: string
}[] = [
  { id: "schedule", label: "Schedule" },
  { id: "event", label: "Event" },
  { id: "telegram", label: "Telegram" },
  { id: "webhook", label: "Webhook" },
]

const FREQUENCY_OPTIONS = [
  { value: "daily", label: "Daily" },
  { value: "weekdays", label: "Weekdays" },
  { value: "weekly", label: "Weekly" },
  { value: "interval", label: "Every N hours" },
  { value: "delayed", label: "One-time delay" },
  { value: "cron", label: "Custom cron" },
] as const

const WEEKDAY_OPTIONS = [
  { value: "MO", label: "Monday" },
  { value: "TU", label: "Tuesday" },
  { value: "WE", label: "Wednesday" },
  { value: "TH", label: "Thursday" },
  { value: "FR", label: "Friday" },
  { value: "SA", label: "Saturday" },
  { value: "SU", label: "Sunday" },
] as const

const WEEKDAY_LABELS: Readonly<Record<string, string>> = {
  MO: "Monday",
  TU: "Tuesday",
  WE: "Wednesday",
  TH: "Thursday",
  FR: "Friday",
  SA: "Saturday",
  SU: "Sunday",
}

const EVENT_WATCH_KIND_OPTIONS = [
  { value: "url", label: "Page changes (URL)" },
  { value: "script", label: "Script pre-check" },
  { value: "mcp", label: "MCP tool check" },
] as const

export const DEFAULT_YUKI_SETUP_PROMPT =
  "Help me set up a new routine. Ask me a couple of quick clarifying questions about what it should do, how often it should run, and where to post results, then create it for me."

export function startYukiRoutineSetup(
  navigate: ReturnType<typeof useNavigate>,
  prompt: string,
  title = "New routine",
): string {
  const threadId = createChannel(title)
  void sendMessage(threadId, prompt)
  void navigate({ to: "/c/$id", params: { id: threadId } })
  return threadId
}

function formatClock12h(raw: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim())
  if (!match) return raw
  const hour24 = Number(match[1])
  const minute = match[2]
  if (!Number.isFinite(hour24)) return raw
  const period = hour24 >= 12 ? "PM" : "AM"
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12
  return `${hour12}:${minute} ${period}`
}

export function formatScheduleSummary(scheduleType: string, schedule: string): string {
  if (scheduleType === "daily") return `Daily ${formatClock12h(schedule)}`
  if (scheduleType === "interval") {
    const sec = Number(schedule)
    if (!Number.isFinite(sec) || sec <= 0) return `Every ${schedule}s`
    if (sec >= 3600) {
      const hrs = Number((sec / 3600).toFixed(2))
      return hrs === 1 ? "Every hour" : `Every ${hrs} hours`
    }
    if (sec >= 60) {
      const mins = Number((sec / 60).toFixed(1))
      return mins === 1 ? "Every minute" : `Every ${mins} minutes`
    }
    return `Every ${Math.round(sec)}s`
  }
  if (scheduleType === "delayed") {
    const sec = Number(schedule)
    if (!Number.isFinite(sec) || sec <= 0) return `Once (${schedule})`
    if (sec >= 3600) {
      const hrs = Number((sec / 3600).toFixed(2))
      return `Once in ${hrs}h`
    }
    if (sec >= 60) {
      const mins = Number((sec / 60).toFixed(1))
      return `Once in ${mins}m`
    }
    return `Once in ${Math.round(sec)}s`
  }
  if (scheduleType === "rrule") {
    const upper = schedule.toUpperCase()
    const hourMatch = /BYHOUR=(\d+)/.exec(upper)
    const minMatch = /BYMINUTE=(\d+)/.exec(upper)
    const timeStr = hourMatch
      ? formatClock12h(`${hourMatch[1]!.padStart(2, "0")}:${(minMatch?.[1] ?? "00").padStart(2, "0")}`)
      : ""
    if (upper.includes("BYDAY=MO,TU,WE,TH,FR")) {
      return timeStr ? `Weekdays ${timeStr}` : "Weekdays"
    }
    const dayMatch = /BYDAY=([A-Z,]+)/.exec(upper)
    if (dayMatch) {
      const days = dayMatch[1]!.split(",")
      const dayLabel =
        days.length === 1 && WEEKDAY_LABELS[days[0]!]
          ? `${WEEKDAY_LABELS[days[0]!]}s`
          : `Weekly (${dayMatch[1]})`
      return timeStr ? `${dayLabel} ${timeStr}` : dayLabel
    }
    return schedule
  }
  if (scheduleType === "cron") return `Cron ${schedule}`
  return schedule
}

export function routineToDraft(routine: RoutineView): ScheduledTaskDraft {
  let frequency: ScheduleFrequency = "cron"
  let time = "08:00"
  let weekday = "MO"
  let intervalHours = "3"
  let delaySeconds = "300"
  let cronExpr = routine.schedule

  if (routine.scheduleType === "daily") {
    frequency = "daily"
    time = routine.schedule
  } else if (routine.scheduleType === "interval") {
    frequency = "interval"
    const sec = Number(routine.schedule)
    intervalHours =
      Number.isFinite(sec) && sec > 0 ? String(Number((sec / 3600).toFixed(4))) : "3"
  } else if (routine.scheduleType === "delayed") {
    frequency = "delayed"
    delaySeconds = routine.schedule
  } else if (routine.scheduleType === "rrule") {
    const upper = routine.schedule.toUpperCase()
    const h = /BYHOUR=(\d+)/.exec(upper)?.[1]
    const m = /BYMINUTE=(\d+)/.exec(upper)?.[1]
    if (h) time = `${h.padStart(2, "0")}:${(m ?? "00").padStart(2, "0")}`
    if (upper.includes("BYDAY=MO,TU,WE,TH,FR")) {
      frequency = "weekdays"
    } else {
      frequency = "weekly"
      const d = /BYDAY=([A-Z]{2})/.exec(upper)?.[1]
      if (d) weekday = d
    }
  } else {
    frequency = "cron"
    cronExpr = routine.schedule
  }

  const meta = routine as RoutineViewWithMeta
  return {
    id: routine.id,
    name: routine.name,
    description: meta.description ?? null,
    triggerKind: meta.triggerKind ?? null,
    prompt: routine.prompt,
    frequency,
    time,
    weekday,
    intervalHours,
    delaySeconds,
    cronExpr,
    rawSchedule: routine.schedule,
    rawScheduleType: routine.scheduleType,
    quietIfUnchanged: routine.quietIfUnchanged,
    channelId: routine.channelId ?? null,
    checkScript: routine.checkScript ?? null,
    enabled: routine.enabled,
    watchKind: routine.watchKind ?? null,
    watchTarget: routine.watchTarget ?? null,
    autoDeleteOnMatch: routine.autoDeleteOnMatch,
    surfaceId: routine.surfaceId ?? null,
  }
}

function inferTriggerMode(draft: ScheduledTaskDraft | null | undefined): TriggerMode {
  if (!draft) return "schedule"
  if (
    draft.triggerKind === "event" ||
    draft.triggerKind === "telegram" ||
    draft.triggerKind === "webhook" ||
    draft.triggerKind === "schedule"
  ) {
    return draft.triggerKind
  }
  if (draft.surfaceId && draft.surfaceId.toLowerCase().includes("telegram")) return "telegram"
  if (draft.watchTarget && draft.watchTarget.startsWith("webhook:")) return "webhook"
  if (draft.watchKind) return "event"
  return "schedule"
}

function parseClockTime(raw: string): { readonly hour: number; readonly minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(raw.trim())
  if (!match) return { hour: 8, minute: 0 }
  const hour = Math.min(23, Math.max(0, Number(match[1])))
  const minute = Math.min(59, Math.max(0, Number(match[2])))
  return { hour, minute }
}

function buildScheduleSpec(
  frequency: ScheduleFrequency,
  time: string,
  weekday: string,
  intervalHours: string,
  delaySeconds: string,
  cronExpr: string,
): {
  readonly scheduleType: RoutineUpsertInput["scheduleType"]
  readonly schedule: string
} {
  const { hour, minute } = parseClockTime(time)
  const hh = String(hour).padStart(2, "0")
  const mm = String(minute).padStart(2, "0")

  switch (frequency) {
    case "daily":
      return { scheduleType: "daily", schedule: `${hh}:${mm}` }
    case "weekdays":
      return {
        scheduleType: "rrule",
        schedule: `FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=${hour};BYMINUTE=${minute}`,
      }
    case "weekly":
      return {
        scheduleType: "rrule",
        schedule: `FREQ=WEEKLY;BYDAY=${weekday || "MO"};BYHOUR=${hour};BYMINUTE=${minute}`,
      }
    case "interval": {
      const hrs = Number(intervalHours)
      const secs = Number.isFinite(hrs) && hrs > 0 ? Math.max(10, Math.round(hrs * 3600)) : 10800
      return { scheduleType: "interval", schedule: String(secs) }
    }
    case "delayed": {
      const secs = Number(delaySeconds)
      const resolved = Number.isFinite(secs) && secs > 0 ? Math.max(1, Math.round(secs)) : 60
      return { scheduleType: "delayed", schedule: String(resolved) }
    }
    case "cron":
      return { scheduleType: "cron", schedule: cronExpr.trim() || "0 8 * * 1-5" }
  }
}

function slugifyRoutineName(raw: string): string {
  const slug = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  return slug || "routine"
}

function webhookSlugFromTarget(watchTarget: string | null | undefined): string | null {
  if (!watchTarget?.startsWith("webhook:")) return null
  const slug = watchTarget.slice("webhook:".length).trim()
  return slug || null
}

function parseWatchKind(value: string): "script" | "url" | "mcp" | null {
  if (value === "script" || value === "url" || value === "mcp") return value
  return null
}

function renderTriggerIcon(id: TriggerMode): ReactElement {
  switch (id) {
    case "schedule":
      return <AppIcon icon={Calendar03Icon} size={14} strokeWidth={1.5} className="shrink-0" />
    case "event":
      return <AppIcon icon={FlashIcon} size={14} strokeWidth={1.5} className="shrink-0" />
    case "telegram":
      return <AppIcon icon={Message01Icon} size={14} strokeWidth={1.5} className="shrink-0" />
    case "webhook":
      return <AppIcon icon={Globe02Icon} size={14} strokeWidth={1.5} className="shrink-0" />
  }
}

const NO_FOCUS_RING = "outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0"
const MODAL_FIELD_CLASS =
  "rounded-[var(--yk-radius-pill)] border-0 bg-[var(--yk-bg-field)] focus:bg-[var(--yk-bg-raised)]"
const MODAL_SELECT_TRIGGER_CLASS = cn(
  NO_FOCUS_RING,
  "rounded-[var(--yk-radius-pill)] border-0 bg-[var(--yk-bg-field)] hover:bg-[var(--yk-bg-raised)]",
)

function getLocalTimezoneLabel(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    return tz.replace(/_/g, " ")
  } catch {
    return "Local time"
  }
}

export function ScheduledTaskModal({ open, ...form }: ScheduledTaskModalProps): ReactElement {
  return (
    <Dialog open={open} onOpenChange={form.onOpenChange}>
      <DialogPopup className="max-w-[680px] rounded-[var(--yk-radius-card)] border-0 bg-overlay p-0">
        <ScheduledTaskModalForm {...form} />
      </DialogPopup>
    </Dialog>
  )
}

/** The dialog's contents mount each time it opens, so every field starts fresh. */
function ScheduledTaskModalForm({
  onOpenChange,
  initialDraft,
  initialFocus,
  onDeleted,
}: Omit<ScheduledTaskModalProps, "open">): ReactElement {
  const navigate = useNavigate()
  const sessions = useSessions()
  const upsertRoutine = useRoutineUpsertMutation()
  const deleteRoutine = useRoutineDeleteMutation()

  const [name, setName] = useState(initialDraft?.name ?? "")
  const [description, setDescription] = useState(initialDraft?.description ?? "")
  const [prompt, setPrompt] = useState(initialDraft?.prompt ?? "")
  const [triggerMode, setTriggerMode] = useState<TriggerMode>(() => inferTriggerMode(initialDraft))
  const [frequency, setFrequency] = useState<ScheduleFrequency>(initialDraft?.frequency ?? "weekdays")
  const [time, setTime] = useState(initialDraft?.time ?? "08:00")
  const [weekday, setWeekday] = useState(initialDraft?.weekday ?? "MO")
  const [intervalHours, setIntervalHours] = useState(initialDraft?.intervalHours ?? "3")
  const [delaySeconds, setDelaySeconds] = useState(initialDraft?.delaySeconds ?? "300")
  const [cronExpr, setCronExpr] = useState(initialDraft?.cronExpr ?? "0 8 * * 1-5")
  const [scheduleTouched, setScheduleTouched] = useState(false)
  const [quietIfUnchanged, setQuietIfUnchanged] = useState(initialDraft ? Boolean(initialDraft.quietIfUnchanged) : true)
  const [channelId, setChannelId] = useState<string>(initialDraft?.channelId ?? "__main__")
  const [checkScript, setCheckScript] = useState(initialDraft?.checkScript ?? "")
  const [watchKind, setWatchKind] = useState<"script" | "url" | "mcp">(initialDraft?.watchKind ?? "url")
  const [watchTarget, setWatchTarget] = useState(initialDraft?.watchTarget ?? "")
  const [autoDeleteOnMatch, setAutoDeleteOnMatch] = useState(Boolean(initialDraft?.autoDeleteOnMatch))
  const [advancedOpen, setAdvancedOpen] = useState(initialFocus === "advanced" || Boolean(initialDraft?.checkScript))
  const [copiedWebhook, flashCopiedWebhook] = useFlash(1800)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const nameInputRef = useRef<HTMLInputElement | null>(null)
  const promptRef = useRef<HTMLTextAreaElement | null>(null)
  const triggerRef = useRef<HTMLDivElement | null>(null)
  const advancedRef = useRef<HTMLButtonElement | null>(null)

  const isEditing = Boolean(initialDraft?.id)
  const isBuiltin = Boolean(initialDraft?.id?.startsWith("builtin:"))
  const localTz = useMemo(() => getLocalTimezoneLabel(), [])

  const webhookPreviewUrl = useMemo(() => {
    const storedOrigin = getBackendConfig()?.backendOrigin
    if (storedOrigin && isRelayOrigin(storedOrigin)) return null
    const backendOrigin =
      storedOrigin?.replace(/\/+$/, "") ||
      (typeof window !== "undefined" && window.location?.origin ? window.location.origin : "")
    const slug =
      webhookSlugFromTarget(initialDraft?.watchTarget) ??
      webhookSlugFromTarget(watchTarget) ??
      (initialDraft?.id ? slugifyRoutineName(initialDraft.id) : slugifyRoutineName(name || "new-routine"))
    return `${backendOrigin}/api/hooks/${encodeURIComponent(slug)}`
  }, [initialDraft?.id, initialDraft?.watchTarget, name, watchTarget])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- moves DOM focus to the requested field once the dialog has painted
  useEffect(() => {
    const rafId = window.requestAnimationFrame(() => {
      if (initialFocus === "instructions") {
        const el = promptRef.current
        if (el) {
          el.focus()
          el.setSelectionRange(el.value.length, el.value.length)
        }
      } else if (initialFocus === "trigger") {
        triggerRef.current?.scrollIntoView({ block: "nearest" })
        triggerRef.current?.querySelector<HTMLElement>("button")?.focus()
      } else if (initialFocus === "advanced") {
        advancedRef.current?.scrollIntoView({ block: "nearest" })
      } else if (!initialDraft?.id || initialFocus === "name") {
        nameInputRef.current?.focus()
      }
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [initialFocus, initialDraft?.id])

  const channelOptions = useMemo(
    () => [
      { value: "__main__", label: "Main Yuki chat" },
      ...sessions
        .filter((s) => s.id !== MAIN_THREAD_ID)
        .slice(0, 30)
        .map((s) => ({
          value: s.id,
          label: s.title || s.plainTitle || s.id,
        })),
    ],
    [sessions],
  )

  const handleCopyWebhook = async () => {
    if (webhookPreviewUrl === null) return
    try {
      await navigator.clipboard.writeText(webhookPreviewUrl)
      flashCopiedWebhook(true)
      toast.success("Copied webhook URL")
    } catch {
      toast.error("Couldn't copy webhook URL")
    }
  }

  const handleDelete = async () => {
    if (!initialDraft?.id || isBuiltin) return
    setErrorMessage(null)
    try {
      await deleteRoutine.mutateAsync({ routineId: initialDraft.id })
      toast.success(`Deleted "${initialDraft.name}"`)
      onOpenChange(false)
      onDeleted?.()
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to delete routine.")
    }
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    setErrorMessage(null)

    if (!name.trim()) {
      setErrorMessage("Enter a name for this routine.")
      nameInputRef.current?.focus()
      return
    }
    if (!prompt.trim()) {
      setErrorMessage("Enter instructions for what Yuki should do.")
      promptRef.current?.focus()
      return
    }

    if (triggerMode === "event" && !watchTarget.trim()) {
      setErrorMessage("Enter a watch target for this event routine (a URL, script target, or MCP tool).")
      document.getElementById("routine-watch-target")?.focus()
      return
    }

    const initialMode = inferTriggerMode(initialDraft)
    const modeChanged = triggerMode !== initialMode
    const canPreserveRawSpec =
      !scheduleTouched && Boolean(initialDraft?.rawSchedule && initialDraft?.rawScheduleType)

    // Event-driven modes (telegram/webhook) must never silently persist the
    // schedule form's weekday rrule/cron: that would fire the prompt on a
    // timer. Preserve the existing spec only when editing that same
    // event-driven mode untouched; otherwise use a far-future one-time
    // placeholder so the routine is driven by its external trigger.
    const eventDrivenSpec: { scheduleType: RoutineUpsertInput["scheduleType"]; schedule: string } =
      canPreserveRawSpec && !modeChanged && (triggerMode === "telegram" || triggerMode === "webhook")
        ? {
            scheduleType: initialDraft!.rawScheduleType!,
            schedule: initialDraft!.rawSchedule!,
          }
        : { scheduleType: "delayed", schedule: "31536000" }

    const spec =
      isBuiltin && canPreserveRawSpec
        ? {
            scheduleType: initialDraft!.rawScheduleType!,
            schedule: initialDraft!.rawSchedule!,
          }
        : triggerMode === "schedule"
          ? canPreserveRawSpec && !modeChanged
            ? {
                scheduleType: initialDraft!.rawScheduleType!,
                schedule: initialDraft!.rawSchedule!,
              }
            : buildScheduleSpec(frequency, time, weekday, intervalHours, delaySeconds, cronExpr)
          : triggerMode === "event"
            ? canPreserveRawSpec && !modeChanged
              ? {
                  scheduleType: initialDraft!.rawScheduleType!,
                  schedule: initialDraft!.rawSchedule!,
                }
              : { scheduleType: "interval" as const, schedule: "1800" }
            : eventDrivenSpec

    // Recompute watch/surface fields cleanly from the selected mode on every
    // submit so switching modes never leaks stale fields from another mode.
    let resolvedWatchKind: "script" | "url" | "mcp" | null = null
    let resolvedWatchTarget: string | null = null
    let resolvedSurfaceId: string | null = null

    if (isBuiltin) {
      // Builtins keep their stored trigger wiring untouched.
      resolvedWatchKind = initialDraft?.watchKind ?? null
      resolvedWatchTarget = initialDraft?.watchTarget ?? null
      resolvedSurfaceId = initialDraft?.surfaceId ?? null
    } else if (triggerMode === "schedule") {
      resolvedWatchKind = null
      resolvedWatchTarget = null
      resolvedSurfaceId = null
    } else if (triggerMode === "event") {
      resolvedWatchKind = parseWatchKind(watchKind) ?? "url"
      resolvedWatchTarget = watchTarget.trim()
      resolvedSurfaceId = null
    } else if (triggerMode === "telegram") {
      resolvedWatchKind = null
      resolvedWatchTarget = null
      resolvedSurfaceId =
        initialDraft?.surfaceId && initialDraft.surfaceId.toLowerCase().includes("telegram")
          ? initialDraft.surfaceId
          : "telegram"
    } else if (triggerMode === "webhook") {
      resolvedWatchKind = null
      resolvedSurfaceId = null
      resolvedWatchTarget = !modeChanged && initialDraft?.watchTarget?.startsWith("webhook:")
        ? initialDraft.watchTarget
        : watchTarget.trim().startsWith("webhook:")
          ? watchTarget.trim()
          : `webhook:${slugifyRoutineName(name)}`
    }

    try {
      const payload: RoutineUpsertWithMeta = {
        ...(initialDraft?.id ? { id: initialDraft.id } : {}),
        name: name.trim(),
        description: description.trim() ? description.trim() : null,
        triggerKind: isBuiltin ? "builtin" : triggerMode,
        prompt: prompt.trim(),
        schedule: spec.schedule,
        scheduleType: spec.scheduleType,
        checkScript: checkScript.trim() ? checkScript.trim() : null,
        quietIfUnchanged,
        enabled: initialDraft?.enabled ?? true,
        channelId: channelId === "__main__" ? null : channelId,
        watchKind: resolvedWatchKind,
        watchTarget: resolvedWatchTarget,
        autoDeleteOnMatch:
          isBuiltin || triggerMode === "event" ? autoDeleteOnMatch : false,
        surfaceId: resolvedSurfaceId,
      }
      await upsertRoutine.mutateAsync({ routine: payload })
      toast.success(isEditing ? `Saved "${name.trim()}"` : `Created "${name.trim()}"`)
      onOpenChange(false)
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to save routine.")
    }
  }

  return (
    <>
      <DialogTitle className="sr-only">
        {isEditing ? `Edit ${initialDraft?.name ?? "routine"}` : "New routine"}
      </DialogTitle>

      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(e) => void handleSubmit(e)}
      >
        {/* Header with large borderless title + optional short description */}
        <div className="px-6 pt-5 pb-3 pr-12">
          <input
            ref={nameInputRef}
            id="routine-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Name your routine"
            aria-label="Routine name"
            className="w-full border-0 bg-transparent p-0 font-title text-page-title font-normal text-primary placeholder:text-muted outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0"
          />
          <input
            id="routine-description"
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Add a short description…"
            aria-label="Short description"
            className="mt-1 w-full border-0 bg-transparent p-0 text-base text-secondary placeholder:text-muted outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0 pointer-fine:text-footnote"
          />
          {!isEditing ? (
            <button
              type="button"
              onClick={() => {
                onOpenChange(false)
                startYukiRoutineSetup(navigate, DEFAULT_YUKI_SETUP_PROMPT, "New routine")
              }}
              className={cn(
                "mt-2 inline-flex cursor-pointer items-center gap-1.5 text-footnote text-secondary transition-colors duration-fast ease-out hover:text-primary",
                NO_FOCUS_RING,
              )}
            >
              <AppIcon icon={MagicWand01Icon} size={14} strokeWidth={1.5} className="text-secondary" />
              <span>Ask Yuki instead</span>
            </button>
          ) : null}
        </div>

        <DialogPanel className="space-y-5 px-6 pt-2 pb-4">
          {/* Step 1: Trigger */}
          <div ref={triggerRef}>
            <div className="flex items-center gap-2.5">
              <span className="grid size-5 shrink-0 place-items-center rounded-[var(--yk-radius-pill)] bg-control text-caption font-medium text-secondary tabular-nums">
                1
              </span>
              <span className="text-body font-medium text-primary">Trigger</span>
            </div>

            <div className="mt-2.5 ml-7 space-y-2.5">
              <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Trigger type">
                {TRIGGER_CHIPS.map((chip) => {
                  const active = triggerMode === chip.id
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => setTriggerMode(chip.id)}
                      className={cn(
                        "inline-flex h-7 cursor-pointer items-center gap-1.5 border-0 px-2.5 text-footnote transition-colors duration-fast ease-out",
                        NO_FOCUS_RING,
                        active
                          ? "rounded-[var(--yk-radius-card)] bg-selected font-medium text-primary [box-shadow:var(--yk-edge-top)] hover:bg-selected-hover"
                          : "rounded-[var(--yk-radius-pill)] bg-control text-secondary hover:bg-control-hover hover:text-primary active:bg-control-pressed",
                      )}
                    >
                      {renderTriggerIcon(chip.id)}
                      <span>{chip.label}</span>
                    </button>
                  )
                })}
              </div>

              {triggerMode === "schedule" ? (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="w-[144px]">
                    <Select
                      value={frequency}
                      onValueChange={(v) => {
                        setFrequency(v as ScheduleFrequency)
                        setScheduleTouched(true)
                      }}
                      options={[...FREQUENCY_OPTIONS]}
                      label="Schedule frequency"
                      triggerClassName={MODAL_SELECT_TRIGGER_CLASS}
                    />
                  </div>

                  {frequency === "weekly" ? (
                    <>
                      <span className="text-footnote text-secondary">on</span>
                      <div className="w-[126px]">
                        <Select
                          value={weekday}
                          onValueChange={(v) => {
                            setWeekday(v)
                            setScheduleTouched(true)
                          }}
                          options={[...WEEKDAY_OPTIONS]}
                          label="Day of week"
                          triggerClassName={MODAL_SELECT_TRIGGER_CLASS}
                        />
                      </div>
                    </>
                  ) : null}

                  {frequency === "daily" || frequency === "weekdays" || frequency === "weekly" ? (
                    <>
                      <span className="text-footnote text-secondary">at</span>
                      <Input
                        type="time"
                        value={time}
                        onChange={(e) => {
                          setTime(e.target.value)
                          setScheduleTouched(true)
                        }}
                        aria-label="Run time"
                        className={cn(
                          "w-[120px] text-base outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0 pointer-fine:text-footnote",
                          MODAL_FIELD_CLASS,
                        )}
                      />
                    </>
                  ) : null}

                  {frequency === "interval" ? (
                    <>
                      <span className="text-footnote text-secondary">every</span>
                      <Input
                        type="number"
                        min="0.01"
                        step="any"
                        value={intervalHours}
                        onChange={(e) => {
                          setIntervalHours(e.target.value)
                          setScheduleTouched(true)
                        }}
                        aria-label="Interval hours"
                        className={cn(
                          "w-[80px] text-base outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0 pointer-fine:text-footnote",
                          MODAL_FIELD_CLASS,
                        )}
                      />
                      <span className="text-footnote text-secondary">hours</span>
                    </>
                  ) : null}

                  {frequency === "delayed" ? (
                    <>
                      <span className="text-footnote text-secondary">in</span>
                      <Input
                        type="number"
                        min="1"
                        step="1"
                        value={delaySeconds}
                        onChange={(e) => {
                          setDelaySeconds(e.target.value)
                          setScheduleTouched(true)
                        }}
                        aria-label="Delay seconds"
                        className={cn(
                          "w-[92px] text-base outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0 pointer-fine:text-footnote",
                          MODAL_FIELD_CLASS,
                        )}
                      />
                      <span className="text-footnote text-secondary">seconds</span>
                    </>
                  ) : null}

                  {frequency === "cron" ? (
                    <Input
                      value={cronExpr}
                      onChange={(e) => {
                        setCronExpr(e.target.value)
                        setScheduleTouched(true)
                      }}
                      placeholder="0 8 * * 1-5"
                      aria-label="Cron expression"
                      className={cn(
                        "w-[168px] font-mono text-base outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0 pointer-fine:text-footnote",
                        MODAL_FIELD_CLASS,
                      )}
                    />
                  ) : null}

                  <span className="text-caption text-muted">{localTz}</span>
                </div>
              ) : triggerMode === "event" ? (
                <div className="space-y-2.5">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[176px_minmax(0,1fr)]">
                    <Select
                      value={watchKind}
                      onValueChange={(v) => {
                        const parsed = parseWatchKind(v)
                        if (parsed) setWatchKind(parsed)
                      }}
                      options={[...EVENT_WATCH_KIND_OPTIONS]}
                      label="Watch type"
                      triggerClassName={MODAL_SELECT_TRIGGER_CLASS}
                    />
                    <Input
                      id="routine-watch-target"
                      value={watchTarget}
                      onChange={(e) => setWatchTarget(e.target.value)}
                      placeholder={
                        watchKind === "url"
                          ? "https://example.com/changelog"
                          : watchKind === "mcp"
                            ? "server.toolName"
                            : "Command or script target"
                      }
                      aria-label="Watch target"
                      className={cn(
                        "text-base outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0 pointer-fine:text-footnote",
                        MODAL_FIELD_CLASS,
                      )}
                    />
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 text-footnote text-secondary hover:text-primary">
                    <Checkbox
                      checked={autoDeleteOnMatch}
                      onCheckedChange={(checked) => setAutoDeleteOnMatch(Boolean(checked))}
                      className={NO_FOCUS_RING}
                    />
                    <span>Auto-delete routine after first match</span>
                  </label>
                </div>
              ) : triggerMode === "telegram" ? (
                <div className="flex flex-wrap items-center gap-2 rounded-[var(--yk-radius-card)] bg-[var(--yk-group-band)] px-3 py-2 text-footnote text-secondary">
                  <AppIcon icon={Message01Icon} size={14} strokeWidth={1.5} className="shrink-0 text-muted" />
                  <span>Runs when an incoming Telegram message arrives on your connected surface.</span>
                </div>
              ) : webhookPreviewUrl === null ? (
                <div className="rounded-[var(--yk-radius-card)] bg-[var(--yk-group-band)] px-3 py-2 text-footnote text-secondary">
                  Webhooks need a public address, which a computer linked with the setup command doesn't have. Connect your server by its HTTPS address to use them.
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-0 flex-1 truncate rounded-[var(--yk-radius-pill)] border-0 bg-[var(--yk-bg-field)] px-3 py-1.5 font-mono text-caption text-secondary">
                    {webhookPreviewUrl}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyWebhook()}
                    className={cn(
                      "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-pill)] bg-control px-2.5 text-caption text-primary transition-colors duration-fast ease-out hover:bg-control-hover active:bg-control-pressed",
                      NO_FOCUS_RING,
                    )}
                  >
                    {copiedWebhook ? (
                      <>
                        <AppIcon icon={Tick02Icon} size={14} strokeWidth={1.5} className="text-primary" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <AppIcon icon={Copy01Icon} size={14} strokeWidth={1.5} />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Step 2: Instructions */}
          <div>
            <div className="flex items-center gap-2.5">
              <span className="grid size-5 shrink-0 place-items-center rounded-[var(--yk-radius-pill)] bg-control text-caption font-medium text-secondary tabular-nums">
                2
              </span>
              <span className="text-body font-medium text-primary">Instructions</span>
            </div>

            <div className="mt-2.5 ml-7 space-y-3">
              <textarea
                ref={promptRef}
                id="routine-prompt"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="What should Yuki do each time this routine runs?"
                rows={4}
                aria-label="Routine instructions"
                className="min-h-[120px] w-full resize-y rounded-[var(--yk-radius-pill)] border-0 bg-[var(--yk-bg-field)] p-3 text-base text-primary placeholder:text-muted outline-none transition-colors duration-fast ease-out focus:bg-[var(--yk-bg-raised)] focus:outline-none focus-visible:outline-none focus-visible:ring-0 pointer-fine:text-footnote"
              />

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <span className="text-caption text-secondary">Posts to</span>
                  <div className="w-[184px]">
                    <Select
                      value={channelId}
                      onValueChange={setChannelId}
                      options={channelOptions}
                      label="Target chat"
                      triggerClassName={MODAL_SELECT_TRIGGER_CLASS}
                    />
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <Switch
                    checked={quietIfUnchanged}
                    label="Stay quiet if nothing changed"
                    onCheckedChange={setQuietIfUnchanged}
                    className={NO_FOCUS_RING}
                  />
                  <span className="text-footnote text-secondary">
                    Stay quiet if nothing changed
                  </span>
                </div>
              </div>

              {/* Optional advanced pre-check script */}
              <div className="pt-1">
                <button
                  ref={advancedRef}
                  type="button"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((v) => !v)}
                  className={cn(
                    "inline-flex cursor-pointer items-center gap-1 text-caption text-muted transition-colors duration-fast ease-out hover:text-secondary",
                    NO_FOCUS_RING,
                  )}
                >
                  <AppIcon icon={advancedOpen ? ArrowDown01Icon : ArrowRight01Icon} size={13} strokeWidth={1.5} />
                  <span>{advancedOpen ? "Hide pre-check script" : "Pre-check script"}</span>
                </button>

                {advancedOpen ? (
                  <div className="mt-2">
                    <Textarea
                      id="routine-check-script"
                      value={checkScript}
                      onChange={(e) => setCheckScript(e.target.value)}
                      placeholder="Optional zero-token command or condition before waking Yuki"
                      rows={2}
                      aria-label="Pre-check script"
                      className={cn(
                        "font-mono text-base outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0 pointer-fine:text-footnote",
                        MODAL_FIELD_CLASS,
                      )}
                    />
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {errorMessage ? (
            <div className="ml-7 flex items-center gap-2 rounded-[var(--yk-radius-card)] bg-[var(--yk-group-band)] px-3 py-2 text-footnote font-medium text-primary">
              <AppIcon icon={Alert02Icon} size={14} strokeWidth={1.5} className="shrink-0 text-secondary" />
              <span>{errorMessage}</span>
            </div>
          ) : null}
        </DialogPanel>

        {/* Clean transparent footer */}
        <div className="flex items-center justify-between gap-3 px-6 py-4">
          <div className="min-w-0">
            {isEditing ? (
              <button
                type="button"
                disabled={isBuiltin || deleteRoutine.isPending}
                onClick={() => void handleDelete()}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--yk-radius-pill)] px-2 py-1 text-footnote font-medium text-primary transition-colors duration-fast ease-out hover:bg-hover active:bg-pressed disabled:pointer-events-none disabled:opacity-disabled",
                  NO_FOCUS_RING,
                )}
              >
                <AppIcon icon={Delete02Icon} size={14} strokeWidth={1.5} />
                <span>{deleteRoutine.isPending ? "Deleting…" : "Delete"}</span>
              </button>
            ) : (
              <div className="flex items-center gap-1.5 text-caption text-muted">
                <AppIcon icon={Globe02Icon} size={14} strokeWidth={1.5} className="shrink-0" />
                <span className="truncate">
                  {getBackendConfig()?.kind === "self_hosted"
                    ? "Runs on your server while it's on, even when the app is closed"
                    : "Runs in the cloud, even when the app is closed"}
                </span>
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className={cn(
                "inline-flex h-7 cursor-pointer items-center rounded-[var(--yk-radius-pill)] bg-control px-3 text-footnote text-primary transition-colors duration-fast ease-out hover:bg-control-hover active:bg-control-pressed",
                NO_FOCUS_RING,
              )}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={upsertRoutine.isPending}
              className={cn(
                "inline-flex h-7 cursor-pointer items-center rounded-[var(--yk-radius-pill)] [background:var(--yk-btn-primary)] px-3 text-footnote font-medium text-white transition-colors duration-fast ease-out hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)] disabled:pointer-events-none disabled:opacity-disabled",
                NO_FOCUS_RING,
              )}
            >
              {upsertRoutine.isPending
                ? isEditing
                  ? "Saving…"
                  : "Creating…"
                : isEditing
                  ? "Save changes"
                  : "Create routine"}
            </button>
          </div>
        </div>
      </form>
    </>
  )
}
