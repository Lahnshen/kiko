const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const
const sameYear = (at: number, now: number) => new Date(at).getFullYear() === new Date(now).getFullYear()

export function shortTime(at: number | null | undefined, now = Date.now()): string {
  if (!at) return ""
  const diff = Math.max(0, now - at)
  if (diff < MIN) return "now"
  if (diff < HOUR) return `${Math.floor(diff / MIN)}m`
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h`
  const date = new Date(at)
  if (diff < 6 * DAY) return DAYS[date.getDay()]!
  const monthDay = `${MONTHS[date.getMonth()]!} ${date.getDate()}`
  return sameYear(at, now) ? monthDay : `${monthDay}, ${date.getFullYear()}`
}
