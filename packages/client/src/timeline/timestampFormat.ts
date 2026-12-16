import { m, msg } from "../i18n";

// A formatter keeps the zone it was built in, so the UTC formatters below run on the wall-clock time,
// which Date reads from the current zone.
function wallClockAsUtc(date: Date): Date {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
}

let timeFormatter: Intl.DateTimeFormat | undefined;

function formatTime(date: Date): string {
  timeFormatter ??= new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  });
  return timeFormatter.format(wallClockAsUtc(date));
}

function parseTimestampDate(isoDate: string): Date | null {
  const date = new Date(isoDate);
  return Number.isNaN(date.getTime()) ? null : date;
}

let monthNameFormatter: Intl.DateTimeFormat | undefined;

function formatMonthName(date: Date): string {
  monthNameFormatter ??= new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });
  return monthNameFormatter.format(wallClockAsUtc(date));
}

function ordinalSuffix(day: number): string {
  if (day >= 11 && day <= 13) return "th";
  switch (day % 10) {
    case 1:
      return "st";
    case 2:
      return "nd";
    case 3:
      return "rd";
    default:
      return "th";
  }
}

export function formatChatTimestampTooltip(isoDate: string): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const day = date.getDate();
  const month = formatMonthName(date);
  return `${formatTime(date)}, ${day}${ordinalSuffix(day)} ${month} ${date.getFullYear()}`;
}

export function formatShortTimestamp(isoDate: string): string {
  const date = parseTimestampDate(isoDate);
  return date ? formatTime(date) : "";
}

let numericDateFormatter: Intl.DateTimeFormat | undefined;
let numericDateWithYearFormatter: Intl.DateTimeFormat | undefined;

function formatNumericDate(date: Date, includeYear: boolean): string {
  if (includeYear) {
    numericDateWithYearFormatter ??= new Intl.DateTimeFormat(undefined, {
      month: "numeric",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });
    return numericDateWithYearFormatter.format(wallClockAsUtc(date));
  }
  numericDateFormatter ??= new Intl.DateTimeFormat(undefined, {
    month: "numeric",
    day: "numeric",
    timeZone: "UTC",
  });
  return numericDateFormatter.format(wallClockAsUtc(date));
}

function calendarDayIndex(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

export function formatDayAwareTimestamp(isoDate: string, nowMs: number = Date.now()): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const time = formatTime(date);
  const now = new Date(nowMs);
  const dayDiff = calendarDayIndex(now) - calendarDayIndex(date);

  if (dayDiff <= 0) return time;
  if (dayDiff === 1) return m(msg("yesterday at {time}", { time }));
  return `${formatNumericDate(date, date.getFullYear() !== now.getFullYear())} ${time}`;
}
