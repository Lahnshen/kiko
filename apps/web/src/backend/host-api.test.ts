import { afterEach, describe, expect, it, vi } from "vitest"
import {
  getHostInfo,
  getHostUpdate,
  HostApiError,
  listDevices,
  removeDevice,
  startHostUpdate,
  updateComputerSettings,
  waitForVersion,
} from "./host-api"

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const info = {
  version: "0.4.0",
  platform: "darwin",
  arch: "arm64",
  hostname: "mac-studio",
  user: "mac",
  shell: "/bin/zsh",
  selfUpdate: true,
  computer: { enabled: true, mode: "ask", workspace: "/Users/mac/Kiko" },
  update: { state: "idle", at: 1 },
}

const device = { id: "dev-1", name: "Chrome on macOS", fingerprint: "ab12 cd34", addedAt: 1, lastSeenAt: null }

const fetchMock = (respond: (url: string, init: RequestInit | undefined) => Promise<Response> | Response) => {
  const mock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    return Promise.resolve(respond(url, init))
  })
  vi.stubGlobal("fetch", mock)
  return mock
}

const callOf = (mock: ReturnType<typeof fetchMock>) => {
  const [input, init] = mock.mock.calls[0]!
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
  return { url, init }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("host api calls", () => {
  it("gets host info and reads a missing background setting as off", async () => {
    const mock = fetchMock(() => json({ ok: true, ...info }))
    await expect(getHostInfo()).resolves.toEqual({
      ...info,
      computer: { ...info.computer, background: false },
    })
    const { url, init } = callOf(mock)
    expect(url).toBe("/api/v1/host/info")
    expect(init?.method).toBe("GET")
    expect(init?.body).toBeUndefined()
  })

  it("keeps a background setting the server sends", async () => {
    fetchMock(() => json({ ok: true, ...info, computer: { ...info.computer, background: true } }))
    await expect(getHostInfo()).resolves.toMatchObject({ computer: { background: true } })
  })

  it("updates computer settings with a JSON patch", async () => {
    const patch = { enabled: false, mode: "auto" as const, workspace: "~/Kiko" }
    const settings = { enabled: false, mode: "auto", background: true, workspace: "/Users/mac/Kiko" }
    const mock = fetchMock(() => json({ ok: true, ...settings }))
    await expect(updateComputerSettings(patch)).resolves.toEqual(settings)
    const { url, init } = callOf(mock)
    expect(url).toBe("/api/v1/host/settings")
    expect(init?.method).toBe("PUT")
    expect(JSON.parse(String(init?.body))).toEqual(patch)
    expect(init?.headers).toMatchObject({ "content-type": "application/json" })
  })

  it("lists devices", async () => {
    const mock = fetchMock(() => json({ ok: true, devices: [device] }))
    await expect(listDevices()).resolves.toEqual([device])
    const { url, init } = callOf(mock)
    expect(url).toBe("/api/v1/host/devices")
    expect(init?.method).toBe("GET")
  })

  it("removes a device by its encoded id and reports whether it was there", async () => {
    const mock = fetchMock(() => json({ ok: true, removed: true }))
    await expect(removeDevice("dev 1/2")).resolves.toBe(true)
    const { url, init } = callOf(mock)
    expect(url).toBe("/api/v1/host/devices/dev%201%2F2")
    expect(init?.method).toBe("DELETE")
    fetchMock(() => json({ ok: true, removed: false }))
    await expect(removeDevice("gone")).resolves.toBe(false)
  })

  it("starts an update with POST and reads its status with GET", async () => {
    const status = { state: "downloading", targetVersion: "0.5.0", at: 2 }
    const post = fetchMock(() => json({ ok: true, ...status }, 202))
    await expect(startHostUpdate()).resolves.toEqual(status)
    expect(callOf(post).url).toBe("/api/v1/host/update")
    expect(callOf(post).init?.method).toBe("POST")
    expect(callOf(post).init?.body).toBeUndefined()

    const get = fetchMock(() => json({ ok: true, ...status }))
    await expect(getHostUpdate()).resolves.toEqual(status)
    expect(callOf(get).url).toBe("/api/v1/host/update")
    expect(callOf(get).init?.method).toBe("GET")
  })

  it("turns an ok:false answer into a HostApiError with its code, message and status", async () => {
    fetchMock(() => json({ ok: false, error: "computer_disabled", message: "Computer access is off in Settings." }, 403))
    const error = await getHostInfo().catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(HostApiError)
    expect(error).toMatchObject({
      code: "computer_disabled",
      message: "Computer access is off in Settings.",
      status: 403,
    })
  })

  it("reports an unknown failure code and a non-JSON answer as failed", async () => {
    fetchMock(() => json({ ok: false, error: "something_new", message: "nope" }, 500))
    await expect(getHostInfo()).rejects.toMatchObject({ code: "failed", message: "nope", status: 500 })
    fetchMock(() => new Response("<html>bad gateway</html>", { status: 502 }))
    await expect(getHostInfo()).rejects.toMatchObject({ code: "failed", status: 502 })
    fetchMock(() => new Response(null, { status: 204 }))
    await expect(getHostInfo()).rejects.toMatchObject({ code: "failed", status: 204 })
  })

  it("reports a network failure as offline", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))),
    )
    await expect(getHostInfo()).rejects.toMatchObject({
      code: "offline",
      message: "Your server is not reachable right now.",
    })
  })

  it("rejects host info with a bad shape as unreadable", async () => {
    fetchMock(() => json({ ok: true, ...info, selfUpdate: "yes" }))
    await expect(getHostInfo()).rejects.toMatchObject({
      code: "failed",
      message: "Your server sent an answer Kiko could not read.",
      status: 200,
    })
    fetchMock(() => json({ ok: true, ...info, computer: { enabled: true, mode: "sometimes", workspace: "/x" } }))
    await expect(getHostInfo()).rejects.toMatchObject({ code: "failed", status: 200 })
    fetchMock(() => json({ ok: true, ...info, hostname: 7 }))
    await expect(getHostInfo()).rejects.toMatchObject({ code: "failed", status: 200 })
  })

  it("rejects update statuses with an unknown state or bad shape as unreadable", async () => {
    fetchMock(() => json({ ok: true, state: "mystery", at: 1 }))
    await expect(startHostUpdate()).rejects.toMatchObject({
      code: "failed",
      message: "Your server sent an answer Kiko could not read.",
      status: 200,
    })
    fetchMock(() => json({ ok: true, state: "downloading", at: "now" }))
    await expect(getHostUpdate()).rejects.toMatchObject({ code: "failed", status: 200 })
    fetchMock(() => json({ ok: true, state: "downloading", at: 1, targetVersion: 5 }))
    await expect(getHostUpdate()).rejects.toMatchObject({ code: "failed", status: 200 })
  })

  it("rejects computer settings with a bad shape as unreadable", async () => {
    fetchMock(() => json({ ok: true, enabled: true, mode: "ask" }))
    await expect(updateComputerSettings({ enabled: true })).rejects.toMatchObject({
      code: "failed",
      message: "Your server sent an answer Kiko could not read.",
      status: 200,
    })
    fetchMock(() => json({ ok: true, enabled: true, mode: "ask", background: "maybe", workspace: "/x" }))
    await expect(updateComputerSettings({ enabled: true })).rejects.toMatchObject({ code: "failed", status: 200 })
  })
})

describe("waitForVersion", () => {
  it("keeps polling through errors and wrong versions until the server reports the target", async () => {
    vi.useFakeTimers()
    const mock = vi.fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(new Response("still waking up", { status: 503 }))
      .mockResolvedValueOnce(json({ ok: true, version: "0.4.0" }))
      .mockResolvedValueOnce(json({ ok: true, version: "0.5.0" }))
    vi.stubGlobal("fetch", mock)

    const wait = waitForVersion("0.5.0", { timeoutMs: 10_000, intervalMs: 1_000 })
    await vi.advanceTimersByTimeAsync(3_000)
    await expect(wait).resolves.toEqual({ kind: "updated" })
    expect(mock).toHaveBeenCalledTimes(4)
    expect(mock.mock.calls[0]?.[0]).toBe("/api/v1/health")
  })

  it("returns timeout when the target version never arrives before the timeout", async () => {
    vi.useFakeTimers()
    const mock = vi.fn(async () => json({ ok: true, version: "0.4.0" }))
    vi.stubGlobal("fetch", mock)

    const wait = waitForVersion("0.5.0", { timeoutMs: 2_500, intervalMs: 1_000 })
    await vi.advanceTimersByTimeAsync(4_000)
    await expect(wait).resolves.toEqual({ kind: "timeout" })
    expect(mock.mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  it("reports the running version once the server answers with the same other version for 5 polls and 45 s", async () => {
    vi.useFakeTimers()
    const mock = vi.fn(async () => json({ ok: true, version: "0.4.0" }))
    vi.stubGlobal("fetch", mock)

    const wait = waitForVersion("0.5.0", { timeoutMs: 180_000, intervalMs: 1_000 })
    let settled = false
    void wait.then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(44_000)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(wait).resolves.toEqual({ kind: "other_version", version: "0.4.0" })
  })

  it("needs 5 polls in a row as well as 45 s before calling it a rollback", async () => {
    vi.useFakeTimers()
    const mock = vi.fn(async () => json({ ok: true, version: "0.4.0" }))
    vi.stubGlobal("fetch", mock)

    const wait = waitForVersion("0.5.0", { timeoutMs: 180_000, intervalMs: 20_000 })
    let settled = false
    void wait.then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(settled).toBe(false)
    expect(mock).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(20_000)
    await expect(wait).resolves.toEqual({ kind: "other_version", version: "0.4.0" })
  })

  it("does not count alternating versions as one same other version", async () => {
    vi.useFakeTimers()
    const versions = ["0.4.0", "0.3.0", "0.4.0", "0.3.0", "0.4.0", "0.3.0", "0.5.0"]
    let index = 0
    const mock = vi.fn(async () => json({ ok: true, version: versions[Math.min(index++, versions.length - 1)] }))
    vi.stubGlobal("fetch", mock)

    const wait = waitForVersion("0.5.0", { timeoutMs: 180_000, intervalMs: 10_000 })
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(wait).resolves.toEqual({ kind: "updated" })
  })
})
