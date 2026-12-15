export type PomodoroStatus = "idle" | "running" | "completed"

export interface PomodoroState {
  readonly status: PomodoroStatus
  readonly label: string
  readonly durationMinutes: number
  readonly startedAt: number | null
  readonly endsAt: number | null
  readonly completedAt: number | null
  readonly scheduleId: string | null
  readonly completedCount: number
}

export interface PomodoroSettings {
  readonly defaultMinutes: number
}

export interface PomodoroStartArgs {
  readonly minutes?: number
  readonly label?: string
}

export interface PomodoroStartResult {
  readonly ok: true
  readonly state: PomodoroState
  readonly scheduleId: string
}

export interface PomodoroStopResult {
  readonly ok: true
  readonly cancelled: boolean
  readonly state: PomodoroState
}

export interface PomodoroStatusResult {
  readonly state: PomodoroState
  readonly remainingMs: number
  readonly formattedRemaining: string
}

export interface PomodoroTickPayload {
  readonly label?: string
  readonly startedAt?: number
}

export interface PomodoroTickResult {
  readonly completed: boolean
  readonly notified: boolean
  readonly state: PomodoroState
}

export const DEFAULT_POMODORO_SETTINGS: PomodoroSettings = {
  defaultMinutes: 25,
}

export const DEFAULT_POMODORO_STATE: PomodoroState = {
  status: "idle",
  label: "",
  durationMinutes: DEFAULT_POMODORO_SETTINGS.defaultMinutes,
  startedAt: null,
  endsAt: null,
  completedAt: null,
  scheduleId: null,
  completedCount: 0,
}

export function clampMinutes(raw: unknown, fallback = DEFAULT_POMODORO_SETTINGS.defaultMinutes): number {
  const num = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(num) || num <= 0) return fallback
  return Math.min(180, Math.max(1, Math.round(num)))
}

export function normalizePomodoroState(raw: unknown): PomodoroState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_POMODORO_STATE }
  }
  const rec = raw as Record<string, unknown>
  const status: PomodoroStatus =
    rec.status === "running" || rec.status === "completed" ? rec.status : "idle"
  const durationMinutes = clampMinutes(rec.durationMinutes, DEFAULT_POMODORO_SETTINGS.defaultMinutes)
  const label = typeof rec.label === "string" ? rec.label : ""
  const startedAt = typeof rec.startedAt === "number" && Number.isFinite(rec.startedAt) ? rec.startedAt : null
  const endsAt = typeof rec.endsAt === "number" && Number.isFinite(rec.endsAt) ? rec.endsAt : null
  const completedAt =
    typeof rec.completedAt === "number" && Number.isFinite(rec.completedAt) ? rec.completedAt : null
  const scheduleId = typeof rec.scheduleId === "string" && rec.scheduleId.length > 0 ? rec.scheduleId : null
  const completedCount =
    typeof rec.completedCount === "number" && Number.isFinite(rec.completedCount) && rec.completedCount >= 0
      ? Math.floor(rec.completedCount)
      : 0

  return {
    status,
    label,
    durationMinutes,
    startedAt,
    endsAt,
    completedAt,
    scheduleId,
    completedCount,
  }
}

export function remainingMsOf(state: PomodoroState, nowMs: number): number {
  if (state.status !== "running" || state.endsAt === null) return 0
  return Math.max(0, state.endsAt - nowMs)
}

export function formatRemaining(ms: number): string {
  const clamped = Number.isFinite(ms) ? Math.max(0, ms) : 0
  const totalSeconds = Math.ceil(clamped / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
}

export function formatPromptLine(state: PomodoroState, nowMs: number): string {
  if (state.status !== "running") return ""
  const remaining = formatRemaining(remainingMsOf(state, nowMs))
  const labelPart = state.label ? ` on "${state.label}"` : ""
  return `Active Pomodoro timer: ${remaining} remaining (${state.durationMinutes}m session${labelPart}).`
}
