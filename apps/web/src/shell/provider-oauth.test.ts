// @vitest-environment happy-dom
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { ProviderOAuthFlowSnapshot } from "~/state/queries"
import { oauthPollDelayMs, useBoundedOAuthPolling } from "./provider-oauth"

const snapshot = (): ProviderOAuthFlowSnapshot => ({
  flowId: "flow-1",
  providerId: "openai",
  status: "awaiting_auth",
  authUrl: null,
  instructions: null,
  deviceCode: null,
  prompt: null,
  progress: null,
  error: null,
})

function Harness({
  poll,
  onSnapshot,
}: {
  readonly poll: (flowId: string) => Promise<ProviderOAuthFlowSnapshot>
  readonly onSnapshot: (snapshot: ProviderOAuthFlowSnapshot) => void
}) {
  useBoundedOAuthPolling({
    flowId: "flow-1",
    poll,
    onSnapshot,
    onCompleted: () => undefined,
    onFailed: () => undefined,
    onExhausted: () => undefined,
  })
  return null
}

const setVisibility = (state: "visible" | "hidden") => {
  visibility.mockReturnValue(state)
  document.dispatchEvent(new Event("visibilitychange"))
}

let visibility: ReturnType<typeof vi.spyOn>
let root: Root | undefined

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

afterEach(async () => {
  if (root) {
    const mounted = root
    root = undefined
    await act(async () => mounted.unmount())
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("provider OAuth polling", () => {
  it("backs off 2s -> 4s -> 8s", async () => {
    expect([0, 1, 2, 3, 10].map(oauthPollDelayMs)).toEqual([2_000, 4_000, 8_000, 8_000, 8_000])
    vi.useFakeTimers()
    visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
    const poll = vi.fn(async () => snapshot())
    root = createRoot(document.createElement("div"))
    await act(async () => {
      root!.render(createElement(Harness, { poll, onSnapshot: () => undefined }))
    })
    expect(poll).not.toHaveBeenCalled()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(poll).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_999)
    })
    expect(poll).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(poll).toHaveBeenCalledTimes(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_999)
    })
    expect(poll).toHaveBeenCalledTimes(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(poll).toHaveBeenCalledTimes(3)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8_000)
    })
    expect(poll).toHaveBeenCalledTimes(4)
  })

  it("pauses while the tab is hidden and resumes immediately when visible", async () => {
    vi.useFakeTimers()
    visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    const poll = vi.fn(async () => snapshot())
    root = createRoot(document.createElement("div"))
    await act(async () => {
      root!.render(createElement(Harness, { poll, onSnapshot: () => undefined }))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(poll).not.toHaveBeenCalled()
    await act(async () => {
      setVisibility("visible")
    })
    expect(poll).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999)
    })
    expect(poll).toHaveBeenCalledTimes(1)
    await act(async () => {
      setVisibility("hidden")
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(poll).toHaveBeenCalledTimes(1)
    await act(async () => {
      setVisibility("visible")
    })
    expect(poll).toHaveBeenCalledTimes(2)
  })
})
