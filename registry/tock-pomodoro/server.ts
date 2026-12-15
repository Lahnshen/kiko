import type { TockKernelContext } from "@tock/package-sdk"
import {
  clampMinutes,
  DEFAULT_POMODORO_SETTINGS,
  formatPromptLine,
  formatRemaining,
  normalizePomodoroState,
  remainingMsOf,
  type PomodoroStartArgs,
  type PomodoroStartResult,
  type PomodoroState,
  type PomodoroStatusResult,
  type PomodoroStopResult,
  type PomodoroTickPayload,
  type PomodoroTickResult,
} from "./shared"

async function readState(kernel: TockKernelContext): Promise<PomodoroState> {
  const snapshot = kernel.state ? await kernel.state.get() : null
  return normalizePomodoroState(snapshot?.value)
}

export async function pomodoro_start(
  args: PomodoroStartArgs | undefined,
  kernel: TockKernelContext,
): Promise<PomodoroStartResult> {
  const prev = await readState(kernel)
  if (prev.scheduleId && kernel.alarms) {
    await kernel.alarms.cancel(prev.scheduleId)
  }

  const defaultMinutes = clampMinutes(
    kernel.config?.defaultMinutes,
    DEFAULT_POMODORO_SETTINGS.defaultMinutes,
  )
  const minutes = clampMinutes(args?.minutes, defaultMinutes)
  const label = typeof args?.label === "string" && args.label.trim().length > 0 ? args.label.trim() : "Deep work"
  const now = Date.now()
  const endsAt = now + minutes * 60_000
  const scheduled = kernel.alarms
    ? await kernel.alarms.schedule("pomodoro_tick", minutes * 60, { label, startedAt: now })
    : { scheduleId: "" }

  const next: PomodoroState = {
    status: "running",
    label,
    durationMinutes: minutes,
    startedAt: now,
    endsAt,
    completedAt: null,
    scheduleId: scheduled.scheduleId || null,
    completedCount: prev.completedCount,
  }
  if (kernel.state) {
    await kernel.state.patch(next)
  }
  return { ok: true, state: next, scheduleId: scheduled.scheduleId }
}

export async function pomodoro_stop(
  _args: Record<string, unknown> | undefined,
  kernel: TockKernelContext,
): Promise<PomodoroStopResult> {
  const prev = await readState(kernel)
  const cancelled =
    prev.scheduleId && kernel.alarms ? await kernel.alarms.cancel(prev.scheduleId) : false

  const next: PomodoroState = {
    status: "idle",
    label: "",
    durationMinutes: prev.durationMinutes,
    startedAt: null,
    endsAt: null,
    completedAt: prev.completedAt,
    scheduleId: null,
    completedCount: prev.completedCount,
  }
  if (kernel.state) {
    await kernel.state.patch(next)
  }
  return { ok: true, cancelled, state: next }
}

export async function pomodoro_status(
  _args: Record<string, unknown> | undefined,
  kernel: TockKernelContext,
): Promise<PomodoroStatusResult> {
  const state = await readState(kernel)
  const remainingMs = remainingMsOf(state, Date.now())
  return {
    state,
    remainingMs,
    formattedRemaining: formatRemaining(remainingMs),
  }
}

export async function renderPromptContext(
  _args: Record<string, unknown> | undefined,
  kernel: TockKernelContext,
): Promise<string> {
  const state = await readState(kernel)
  return formatPromptLine(state, Date.now())
}

export async function pomodoro_tick(
  payload: PomodoroTickPayload | undefined,
  kernel: TockKernelContext,
): Promise<PomodoroTickResult> {
  const prev = await readState(kernel)
  if (prev.status !== "running") {
    return { completed: false, notified: false, state: prev }
  }
  if (
    typeof payload?.startedAt === "number" &&
    prev.startedAt !== null &&
    payload.startedAt !== prev.startedAt
  ) {
    return { completed: false, notified: false, state: prev }
  }

  const label =
    typeof payload?.label === "string" && payload.label.trim().length > 0
      ? payload.label.trim()
      : prev.label || "Focus session"
  const next: PomodoroState = {
    status: "completed",
    label,
    durationMinutes: prev.durationMinutes,
    startedAt: prev.startedAt,
    endsAt: null,
    completedAt: Date.now(),
    scheduleId: null,
    completedCount: prev.completedCount + 1,
  }
  if (kernel.state) {
    await kernel.state.patch(next)
  }
  if (kernel.notify) {
    await kernel.notify(
      "Pomodoro complete",
      `Finished ${prev.durationMinutes}m focus session: ${label}.`,
      "normal",
    )
  }
  return { completed: true, notified: Boolean(kernel.notify), state: next }
}
