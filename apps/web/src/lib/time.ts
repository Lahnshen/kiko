const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const weekday = new Intl.DateTimeFormat("en", { weekday: "short" })
const monthDay = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" })
const monthDayYear = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" })
const sameYear = (at: number, now: number) => new Date(at).getFullYear() === new Date(now).getFullYear()

export function shortTime(at: number | null | undefined, now = Date.now()): string {
  if (!at) return ""
  const diff = Math.max(0, now - at)
  if (diff < MIN) return "now"
  if (diff < HOUR) return `${Math.floor(diff / MIN)}m`
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h`
  if (diff < 6 * DAY) return weekday.format(at)
  return (sameYear(at, now) ? monthDay : monthDayYear).format(at)
}

