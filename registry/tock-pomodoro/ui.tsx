/** @jsx _h */
import type { TockSlotProps } from "@tock/package-sdk/client"
import { useTockSdk } from "@tock/sdk"
import {
  clampMinutes,
  DEFAULT_POMODORO_SETTINGS,
  formatRemaining,
  normalizePomodoroState,
  remainingMsOf,
  type PomodoroStartResult,
  type PomodoroState,
  type PomodoroStopResult,
} from "./shared"

interface HostReactRuntime {
  readonly react?: {
    readonly createElement: (
      type: unknown,
      props: Record<string, unknown> | null,
      ...children: unknown[]
    ) => unknown
  }
}

function _h(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown {
  const runtime = (globalThis as { readonly __TOCK_UI_RUNTIME__?: HostReactRuntime }).__TOCK_UI_RUNTIME__
  if (runtime?.react?.createElement) {
    return runtime.react.createElement(type, props, ...children)
  }
  return { type, props: { ...props, children } }
}

export function PomodoroOverlay(_input: TockSlotProps): unknown {
  const sdk = useTockSdk()
  const stateHandle = sdk.usePackageState<PomodoroState>()
  const settings = sdk.usePackageSettings()
  const state = normalizePomodoroState(stateHandle.value)
  const defaultMinutes = clampMinutes(settings?.defaultMinutes, DEFAULT_POMODORO_SETTINGS.defaultMinutes)
  const remaining =
    state.status === "running"
      ? formatRemaining(remainingMsOf(state, Date.now()))
      : formatRemaining(defaultMinutes * 60_000)

  const handleStart = () => {
    void sdk
      .callServer<PomodoroStartResult>("pomodoro_start", { minutes: defaultMinutes, label: "Deep work" })
      .then((res) => {
        sdk.toast(`Started ${res.state.durationMinutes}m Pomodoro`, "success")
      })
      .catch(() => {
        sdk.toast("Could not start Pomodoro timer", "error")
      })
  }

  const handleStop = () => {
    void sdk
      .callServer<PomodoroStopResult>("pomodoro_stop", {})
      .then(() => {
        sdk.toast("Pomodoro timer stopped", "info")
      })
      .catch(() => {
        sdk.toast("Could not stop Pomodoro timer", "error")
      })
  }

  return (
    <aside
      data-tock-package="@tock/pomodoro"
      data-slot="chrome.overlay"
      style={{
        position: "fixed",
        right: "16px",
        bottom: "16px",
        display: "flex",
        alignItems: "center",
        gap: "10px",
        padding: "8px 12px",
        borderRadius: "999px",
        border: "1px solid var(--border)",
        background: "var(--card)",
        color: "var(--foreground)",
        fontFamily: "var(--font-sans)",
        fontSize: "13px",
      }}
    >
      <span style={{ fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>
        {remaining}
      </span>
      <span style={{ color: "var(--muted-foreground)" }}>
        {state.status === "running"
          ? state.label || "Focus"
          : state.status === "completed"
            ? `Done (${state.completedCount})`
            : "Ready"}
      </span>
      {state.status === "running" ? (
        <button type="button" onClick={handleStop}>
          Stop
        </button>
      ) : (
        <button type="button" onClick={handleStart}>
          Start {defaultMinutes}m
        </button>
      )}
    </aside>
  )
}

export function PomodoroHeaderPill(_input: TockSlotProps): unknown {
  const sdk = useTockSdk()
  const stateHandle = sdk.usePackageState<PomodoroState>()
  const settings = sdk.usePackageSettings()
  const state = normalizePomodoroState(stateHandle.value)
  const defaultMinutes = clampMinutes(settings?.defaultMinutes, DEFAULT_POMODORO_SETTINGS.defaultMinutes)
  const isRunning = state.status === "running"
  const pillText = isRunning
    ? `Focus ${formatRemaining(remainingMsOf(state, Date.now()))}`
    : `Pomodoro ${defaultMinutes}m`

  const handleToggle = () => {
    if (isRunning) {
      void sdk.callServer<PomodoroStopResult>("pomodoro_stop", {}).then(() => {
        sdk.toast("Pomodoro stopped", "info")
      })
      return
    }
    void sdk
      .callServer<PomodoroStartResult>("pomodoro_start", { minutes: defaultMinutes, label: "Deep work" })
      .then(() => {
        sdk.toast(`Started ${defaultMinutes}m focus timer`, "success")
      })
  }

  return (
    <button
      type="button"
      data-tock-package="@tock/pomodoro"
      data-slot="header.action"
      onClick={handleToggle}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "6px",
        padding: "4px 10px",
        borderRadius: "999px",
        border: "1px solid var(--border)",
        background: isRunning ? "var(--primary)" : "transparent",
        color: "var(--foreground)",
        fontFamily: "var(--font-mono)",
        fontVariantNumeric: "tabular-nums",
        fontSize: "12px",
        cursor: "pointer",
      }}
    >
      {pillText}
    </button>
  )
}
