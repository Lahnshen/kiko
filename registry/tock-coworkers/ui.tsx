/** @jsx _h */
import type { TockSlotProps } from "@tock/package-sdk/client"
import { useTockSdk } from "@tock/sdk"
import {
  COWORKER_ROSTER,
  normalizeCoworkersState,
  type CoworkerListResult,
  type CoworkersState,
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

export function CoworkersNav(_input: TockSlotProps): unknown {
  const sdk = useTockSdk()
  const stateHandle = sdk.usePackageState<CoworkersState>()
  const state = normalizeCoworkersState(stateHandle.value)
  const activeSet = new Set(state.activeIds)

  const handleRefresh = () => {
    void sdk
      .callServer<CoworkerListResult>("coworker_list", {})
      .then((res) => {
        sdk.toast(`${res.activeCount} active coworker(s)`, "info")
      })
      .catch(() => {
        sdk.toast("Could not refresh coworkers", "error")
      })
  }

  const handleOpen = () => {
    sdk.navigate("/p/@tock/coworkers")
  }

  return (
    <section
      data-tock-package="@tock/coworkers"
      data-slot="sidebar.nav"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "6px",
        padding: "8px 10px",
        borderRadius: "var(--radius)",
        border: "1px solid var(--border)",
        color: "var(--foreground)",
        fontFamily: "var(--font-sans)",
        fontSize: "12px",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <button
          type="button"
          onClick={handleOpen}
          style={{
            background: "transparent",
            border: "none",
            padding: 0,
            color: "var(--foreground)",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Coworkers ({activeSet.size}/{COWORKER_ROSTER.length})
        </button>
        <button type="button" onClick={handleRefresh}>
          Sync
        </button>
      </div>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "4px" }}>
        {COWORKER_ROSTER.map((spec) => {
          const isActive = activeSet.has(spec.actorId)
          return (
            <li
              key={spec.id}
              data-coworker={spec.id}
              data-active={String(isActive)}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                color: isActive ? "var(--foreground)" : "var(--muted-foreground)",
              }}
            >
              <span>
                {spec.name} · {spec.role}
              </span>
              <span>{isActive ? "Active" : "Idle"}</span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
