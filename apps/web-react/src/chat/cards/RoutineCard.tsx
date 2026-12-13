import { Clock01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useRouter } from "@tanstack/react-router"
import { memo } from "react"

const WEEKDAY_FULL: Readonly<Record<string, string>> = {
  MO: "Monday",
  TU: "Tuesday",
  WE: "Wednesday",
  TH: "Thursday",
  FR: "Friday",
  SA: "Saturday",
  SU: "Sunday",
}

const WEEKDAY_SHORT: Readonly<Record<string, string>> = {
  MO: "Mon",
  TU: "Tue",
  WE: "Wed",
  TH: "Thu",
  FR: "Fri",
  SA: "Sat",
  SU: "Sun",
}

const CRON_DOW_TO_CODE: Readonly<Record<string, string>> = {
  "0": "SU",
  "7": "SU",
  "1": "MO",
  "2": "TU",
  "3": "WE",
  "4": "TH",
  "5": "FR",
  "6": "SA",
  SUN: "SU",
  MON: "MO",
  TUE: "TU",
  WED: "WE",
  THU: "TH",
  FRI: "FR",
  SAT: "SA",
}

function formatTime12h(hour: number, minute: number): string {
  const period = hour >= 12 ? "PM" : "AM"
  const h12 = hour % 12 === 0 ? 12 : hour % 12
  const mm = String(minute).padStart(2, "0")
  return `${h12}:${mm} ${period}`
}

function formatDayCodes(codes: readonly string[]): string {
  const unique = [...new Set(codes)].filter((c) => c in WEEKDAY_FULL)
  if (unique.length === 0) return ""
  const set = new Set(unique)
  if (
    unique.length === 5 &&
    set.has("MO") &&
    set.has("TU") &&
    set.has("WE") &&
    set.has("TH") &&
    set.has("FR")
  ) {
    return "Weekdays"
  }
  if (unique.length === 2 && set.has("SA") && set.has("SU")) {
    return "Weekends"
  }
  if (unique.length === 7) {
    return "Daily"
  }
  if (unique.length === 1) {
    return `Every ${WEEKDAY_FULL[unique[0]!]}`
  }
  return `Every ${unique.map((c) => WEEKDAY_SHORT[c]).join(", ")}`
}

function formatIntervalSchedule(schedule: string): string {
  const trimmed = schedule.trim()
  const shorthand = /^(\d+)\s*([smhd])$/i.exec(trimmed)
  if (shorthand) {
    return `Every ${shorthand[1]}${shorthand[2]!.toLowerCase()}`
  }
  const sec = Number(trimmed)
  if (Number.isFinite(sec) && sec > 0) {
    if (sec < 60) return `Every ${Math.round(sec)}s`
    if (sec < 3600) return `Every ${Math.max(1, Math.round(sec / 60))}m`
    if (sec < 86400) return `Every ${Math.round(sec / 3600)}h`
    return `Every ${Math.round(sec / 86400)}d`
  }
  return trimmed || "Interval"
}

function formatDailySchedule(schedule: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(schedule.trim())
  if (!match) return schedule ? `Daily at ${schedule.trim()}` : "Daily"
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
    return `Daily at ${formatTime12h(hour, minute)}`
  }
  return `Daily at ${schedule.trim()}`
}

function formatRruleSchedule(schedule: string): string {
  const raw = schedule.trim().replace(/^RRULE:/i, "")
  const parts = new Map<string, string>()
  for (const seg of raw.split(";")) {
    const idx = seg.indexOf("=")
    if (idx > 0) {
      parts.set(seg.slice(0, idx).trim().toUpperCase(), seg.slice(idx + 1).trim().toUpperCase())
    }
  }
  const freq = parts.get("FREQ")
  if (!freq) return schedule || "Recurring"

  const intervalRaw = Number(parts.get("INTERVAL") ?? "1")
  const interval = Number.isFinite(intervalRaw) && intervalRaw > 1 ? Math.round(intervalRaw) : 1
  const hourRaw = parts.get("BYHOUR")
  const minRaw = parts.get("BYMINUTE")
  const hour = hourRaw !== undefined ? Number(hourRaw) : Number.NaN
  const minute = minRaw !== undefined ? Number(minRaw) : 0
  const timeSuffix =
    Number.isFinite(hour) && hour >= 0 && hour <= 23 && Number.isFinite(minute) && minute >= 0 && minute <= 59
      ? ` at ${formatTime12h(hour, minute)}`
      : ""

  if (freq === "MINUTELY") return `Every ${interval}m`
  if (freq === "HOURLY") return interval > 1 ? `Every ${interval}h` : "Hourly"
  if (freq === "DAILY") {
    const lead = interval > 1 ? `Every ${interval}d` : "Daily"
    return `${lead}${timeSuffix}`
  }
  if (freq === "WEEKLY") {
    const byDay = parts.get("BYDAY")
    if (byDay) {
      const codes = byDay.split(",").map((d) => d.replace(/^[+-]?\d+/, "").trim())
      const dayLabel = formatDayCodes(codes)
      if (dayLabel) return `${dayLabel}${timeSuffix}`
    }
    const lead = interval > 1 ? `Every ${interval} weeks` : "Weekly"
    return `${lead}${timeSuffix}`
  }
  if (freq === "MONTHLY") {
    const dom = parts.get("BYMONTHDAY")
    const lead = dom ? `Monthly on day ${dom}` : "Monthly"
    return `${lead}${timeSuffix}`
  }
  return schedule
}

function formatCronSchedule(schedule: string): string {
  const fields = schedule.trim().split(/\s+/)
  if (fields.length !== 5) return schedule || "Scheduled"
  const [minField, hourField, domField, monField, dowField] = fields as [
    string,
    string,
    string,
    string,
    string,
  ]

  if (domField === "*" && monField === "*" && dowField === "*") {
    const stepMin = /^\*\/(\d+)$/.exec(minField)
    if (stepMin && hourField === "*") return `Every ${stepMin[1]}m`
    const stepHour = /^\*\/(\d+)$/.exec(hourField)
    if (minField === "0" && stepHour) return `Every ${stepHour[1]}h`
    if (minField === "0" && hourField === "*") return "Hourly"
  }

  const minute = /^\d+$/.test(minField) ? Number(minField) : Number.NaN
  const hour = /^\d+$/.test(hourField) ? Number(hourField) : Number.NaN
  if (!Number.isFinite(minute) || !Number.isFinite(hour) || hour > 23 || minute > 59) {
    return schedule
  }
  const timeStr = formatTime12h(hour, minute)

  if (domField === "*" && monField === "*" && dowField === "*") {
    return `Daily at ${timeStr}`
  }

  if (domField === "*" && monField === "*" && dowField !== "*") {
    const normalized = dowField.toUpperCase()
    if (normalized === "1-5" || normalized === "MON-FRI") {
      return `Weekdays at ${timeStr}`
    }
    if (normalized === "0,6" || normalized === "6,0" || normalized === "SAT,SUN" || normalized === "SUN,SAT") {
      return `Weekends at ${timeStr}`
    }
    const codes: string[] = []
    for (const token of normalized.split(",")) {
      const code = CRON_DOW_TO_CODE[token.trim()]
      if (!code) return schedule
      codes.push(code)
    }
    const dayLabel = formatDayCodes(codes)
    if (dayLabel) return `${dayLabel} at ${timeStr}`
  }

  if (/^\d+$/.test(domField) && monField === "*" && dowField === "*") {
    return `Monthly on day ${domField} at ${timeStr}`
  }

  return schedule
}

function formatHumanSchedule(scheduleType: string, schedule: string): string {
  switch (scheduleType) {
    case "interval":
      return formatIntervalSchedule(schedule)
    case "daily":
      return formatDailySchedule(schedule)
    case "rrule":
      return formatRruleSchedule(schedule)
    case "cron":
      return formatCronSchedule(schedule)
    case "delayed":
      return schedule ? `Once (${schedule})` : "One-time"
    default:
      return schedule || scheduleType
  }
}

export interface RoutineCardProps {
  readonly routineId?: string
  readonly name: string
  readonly scheduleType: string
  readonly schedule: string
  readonly prompt: string
  readonly enabled?: boolean
}

/**
 * Compact clickable inline routine card matching the Lighter `.rcc` design.
 */
export const RoutineCard = memo(function RoutineCard({
  routineId,
  name,
  scheduleType,
  schedule,
  enabled,
}: RoutineCardProps) {
  let router: ReturnType<typeof useRouter> | undefined
  try {
    router = useRouter({ warn: false })
  } catch {
    router = undefined
  }

  const title = name || "Routine"
  const scheduleLabel = formatHumanSchedule(scheduleType, schedule)
  const isPaused = enabled === false

  const handleClick = () => {
    if (!router) return
    const to = routineId ? `/routines/${encodeURIComponent(routineId)}` : "/routines"
    void router.navigate({ to: to as never })
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-label={`${title} — ${scheduleLabel} (${isPaused ? "Paused" : "Active"})`}
      className="flex w-full max-w-[340px] cursor-pointer items-center gap-3 rounded-xl bg-surface-card px-3 py-2.5 text-left transition-colors hover:bg-surface-card-hover"
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-fill-ghost-hover text-secondary">
        <AppIcon icon={Clock01Icon} className="size-4" aria-hidden="true" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-footnote font-medium text-primary">{title}</span>
        <span className="block truncate text-caption text-secondary">
          {scheduleLabel} · {isPaused ? "Paused" : "Auto"}
        </span>
      </span>
    </button>
  )
})
