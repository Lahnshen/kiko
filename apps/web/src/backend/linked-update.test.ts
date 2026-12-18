import type { HostInfo, UpdateStatus } from "@kiko/protocol/host"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getHostInfo, getHostUpdate, startHostUpdate, waitForVersion } from "./host-api"
import { linkedUpdateMessage, runLinkedUpdate } from "./linked-update"

vi.mock("./host-api", () => ({
  getHostInfo: vi.fn(),
  getHostUpdate: vi.fn(),
  startHostUpdate: vi.fn(),
  waitForVersion: vi.fn(),
}))

const info: HostInfo = {
  version: "0.4.0",
  platform: "darwin",
  arch: "arm64",
  hostname: "mac-studio",
  user: "mac",
  shell: "/bin/zsh",
  selfUpdate: true,
  computer: { enabled: true, mode: "ask", background: false, workspace: "/Users/mac/Kiko" },
  update: { state: "idle", at: 1 },
}

const updateStatus = (state: UpdateStatus["state"], extra: Partial<UpdateStatus> = {}): UpdateStatus => ({
  state,
  at: 1,
  ...extra,
})

beforeEach(() => {
  vi.resetAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("runLinkedUpdate", () => {
  it("updates through the runner and waits for the staged version", async () => {
    vi.mocked(getHostInfo).mockResolvedValue(info)
    vi.mocked(startHostUpdate).mockResolvedValue(updateStatus("restarting", { targetVersion: "0.5.0" }))
    vi.mocked(waitForVersion).mockResolvedValue({ kind: "updated" })
    const stages: string[] = []
    await expect(
      runLinkedUpdate({ latestVersion: "0.4.0", onStage: (label) => stages.push(label) }),
    ).resolves.toEqual({ kind: "updated", version: "0.5.0" })
    expect(waitForVersion).toHaveBeenCalledWith("0.5.0")
    expect(getHostUpdate).not.toHaveBeenCalled()
    expect(stages).toEqual(["Restarting…"])
  })

  it("returns manual when the server was not installed by the setup command", async () => {
    vi.mocked(getHostInfo).mockResolvedValue({ ...info, selfUpdate: false })
    await expect(runLinkedUpdate({ latestVersion: "0.5.0" })).resolves.toEqual({ kind: "manual" })
    expect(startHostUpdate).not.toHaveBeenCalled()
  })

  it("returns failed with the updater's error", async () => {
    vi.mocked(getHostInfo).mockResolvedValue(info)
    vi.mocked(startHostUpdate).mockResolvedValue(updateStatus("failed", { error: "disk full" }))
    await expect(runLinkedUpdate({ latestVersion: "0.5.0" })).resolves.toEqual({
      kind: "failed",
      message: "disk full",
    })
  })

  it("returns failed with a default message when the updater gives none", async () => {
    vi.mocked(getHostInfo).mockResolvedValue(info)
    vi.mocked(startHostUpdate).mockResolvedValue(updateStatus("failed"))
    await expect(runLinkedUpdate({ latestVersion: "0.5.0" })).resolves.toEqual({
      kind: "failed",
      message: "The update failed.",
    })
  })

  it("returns not_applied with the version the server came back on", async () => {
    vi.mocked(getHostInfo).mockResolvedValue(info)
    vi.mocked(startHostUpdate).mockResolvedValue(updateStatus("idle", { targetVersion: "0.5.0" }))
    vi.mocked(waitForVersion).mockResolvedValue({ kind: "other_version", version: "0.4.0" })
    await expect(runLinkedUpdate({ latestVersion: "0.5.0" })).resolves.toEqual({
      kind: "not_applied",
      running: "0.4.0",
    })
  })

  it("returns timeout when the server does not come back and falls back to the app's latest version", async () => {
    vi.mocked(getHostInfo).mockResolvedValue(info)
    vi.mocked(startHostUpdate).mockResolvedValue(updateStatus("restarting"))
    vi.mocked(waitForVersion).mockResolvedValue({ kind: "timeout" })
    await expect(runLinkedUpdate({ latestVersion: "0.5.0" })).resolves.toEqual({ kind: "timeout" })
    expect(waitForVersion).toHaveBeenCalledWith("0.5.0")
  })

  it("stops polling and waits for the new version when a poll throws while the server swaps", async () => {
    vi.useFakeTimers()
    vi.mocked(getHostInfo).mockResolvedValue(info)
    vi.mocked(startHostUpdate).mockResolvedValue(updateStatus("downloading", { targetVersion: "0.5.0" }))
    vi.mocked(getHostUpdate).mockRejectedValue(new TypeError("Failed to fetch"))
    vi.mocked(waitForVersion).mockResolvedValue({ kind: "updated" })
    const stages: string[] = []
    const run = runLinkedUpdate({ latestVersion: "0.5.0", onStage: (label) => stages.push(label) })
    await vi.advanceTimersByTimeAsync(1_500)
    await expect(run).resolves.toEqual({ kind: "updated", version: "0.5.0" })
    expect(getHostUpdate).toHaveBeenCalledTimes(1)
    expect(stages).toEqual(["Downloading…", "Restarting…"])
  })

  it("reports stage labels in order", async () => {
    vi.useFakeTimers()
    vi.mocked(getHostInfo).mockResolvedValue(info)
    vi.mocked(startHostUpdate).mockResolvedValue(updateStatus("downloading", { targetVersion: "0.5.0" }))
    vi.mocked(getHostUpdate)
      .mockResolvedValueOnce(updateStatus("installing", { targetVersion: "0.5.0" }))
      .mockResolvedValueOnce(updateStatus("restarting", { targetVersion: "0.5.0" }))
    vi.mocked(waitForVersion).mockResolvedValue({ kind: "updated" })
    const stages: string[] = []
    const run = runLinkedUpdate({ latestVersion: "0.5.0", onStage: (label) => stages.push(label) })
    await vi.advanceTimersByTimeAsync(3_000)
    await expect(run).resolves.toEqual({ kind: "updated", version: "0.5.0" })
    expect(stages).toEqual(["Downloading…", "Installing…", "Restarting…"])
  })
})

describe("linkedUpdateMessage", () => {
  it("explains servers that cannot update themselves", () => {
    expect(linkedUpdateMessage({ kind: "manual" })).toBe(
      "This server wasn't installed by the setup command, so it can't update itself from here. Update it the way you installed it: rebuild the Docker image, or pull and rebuild the checkout, then restart it.",
    )
  })

  it("shows the failure's own message", () => {
    expect(linkedUpdateMessage({ kind: "failed", message: "disk full" })).toBe("disk full")
  })

  it("explains a rollback with the running version", () => {
    expect(linkedUpdateMessage({ kind: "not_applied", running: "0.4.0" })).toBe(
      "The update did not apply. Your server restarted on version 0.4.0, the one it had before. Try again, or run `kiko update` on the server.",
    )
  })

  it("explains a timeout while the server is still starting", () => {
    expect(linkedUpdateMessage({ kind: "timeout" })).toBe(
      "The server restarted but did not come back yet. It may still be starting. Check again in a minute.",
    )
  })
})
