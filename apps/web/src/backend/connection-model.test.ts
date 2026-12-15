import { describe, expect, it } from "vitest"
import { ConnectionBlockedError, ConnectionTransientError, isConnected, phaseCopy, type ConnectionPhase } from "./connection-model"

describe("isConnected", () => {
  it("is true only for a connected phase", () => {
    expect(isConnected({ _tag: "Connected", generation: 1 })).toBe(true)
    expect(isConnected({ _tag: "Idle" })).toBe(false)
    expect(isConnected({ _tag: "Connecting", attempt: 1, stage: "opening" })).toBe(false)
  })
})

describe("phaseCopy", () => {
  it("says nothing while idle, connected, or on the first quick attempt", () => {
    expect(phaseCopy({ _tag: "Idle" }, 0)).toBeNull()
    expect(phaseCopy({ _tag: "Connected", generation: 3 }, 0)).toBeNull()
    expect(phaseCopy({ _tag: "Connecting", attempt: 1, stage: "checking" }, 0)).toBeNull()
  })

  it("says it is trying again from the second attempt", () => {
    expect(phaseCopy({ _tag: "Connecting", attempt: 2, stage: "opening" }, 0)).toEqual({
      title: "Connecting to your backend",
      detail: "Trying again now.",
      action: null,
    })
  })

  it("counts down a backoff in whole seconds, never below one, with Retry now", () => {
    const backoff = (retryAtMs: number): ConnectionPhase => ({
      _tag: "Backoff",
      error: new ConnectionTransientError({ reason: "backend_starting" }),
      retryAtMs,
      attempt: 3,
    })
    expect(phaseCopy(backoff(10_200), 1_000)).toEqual({
      title: "Your backend is starting",
      detail: "It's waking up after being idle. Retrying in 10 s.",
      action: { label: "Retry now", kind: "retry" },
    })
    expect(phaseCopy(backoff(1_000), 5_000)?.detail).toMatch(/Retrying in 1 s\.$/)
  })

  it("names each transient failure", () => {
    const title = (reason: ConnectionTransientError["reason"]) =>
      phaseCopy({ _tag: "Backoff", error: new ConnectionTransientError({ reason }), retryAtMs: 0, attempt: 1 }, 0)?.title
    expect(title("network")).toBe("Can't reach your backend")
    expect(title("timeout")).toBe("Your backend is slow to answer")
    expect(title("backend_starting")).toBe("Your backend is starting")
    expect(title("socket_closed")).toBe("Reconnecting to your backend")
    expect(title("session_pending")).toBe("Confirming your sign-in")
  })

  it("offers the one action that can unblock each blocked reason", () => {
    const action = (reason: ConnectionBlockedError["reason"]) =>
      phaseCopy({ _tag: "Blocked", error: new ConnectionBlockedError({ reason }) }, 0)?.action?.kind
    expect(action("signed_out")).toBe("sign_in")
    expect(action("no_backend")).toBe("refresh_backend")
    expect(action("foreign_backend")).toBe("refresh_backend")
    expect(action("unauthorized")).toBe("retry")
    expect(action("not_a_backend")).toBe("retry")
    expect(action("unsupported_version")).toBe("update")
    expect(action("app_outdated")).toBe("update_app")
    expect(phaseCopy({ _tag: "Blocked", error: new ConnectionBlockedError({ reason: "unsupported_version" }) }, 0)?.title).toBe(
      "Your backend needs an update",
    )
  })
})
