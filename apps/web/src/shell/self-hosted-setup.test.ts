import { describe, expect, it } from "vitest"
import { expiredWithoutAnswer, initialCommandShell, inOrder, isRateLimited, pairingErrorText } from "./self-hosted-setup"

describe("inOrder", () => {
  it("starts a task only after the previous one settles", async () => {
    let releaseA!: () => void
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    const calls: string[] = []
    const taskA = inOrder(async () => {
      calls.push("a:start")
      await gateA
      calls.push("a:end")
      return "a"
    })
    const taskB = inOrder(async () => {
      calls.push("b:start")
      return "b"
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toEqual(["a:start"])
    releaseA()
    await expect(Promise.all([taskA, taskB])).resolves.toEqual(["a", "b"])
    expect(calls).toEqual(["a:start", "a:end", "b:start"])
  })

  it("runs the next task after one rejects", async () => {
    let rejectA!: (error: Error) => void
    const gateA = new Promise<never>((_, reject) => {
      rejectA = reject
    })
    const calls: string[] = []
    const taskA = inOrder(() => {
      calls.push("a:start")
      return gateA
    })
    const taskB = inOrder(async () => {
      calls.push("b:start")
      return "b"
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toEqual(["a:start"])
    rejectA(new Error("boom"))
    await expect(taskA).rejects.toThrow("boom")
    await expect(taskB).resolves.toBe("b")
    expect(calls).toEqual(["a:start", "b:start"])
  })
})

describe("expiredWithoutAnswer", () => {
  it("expires a waiting pairing past its expiry", () => {
    expect(expiredWithoutAnswer("waiting", 1_000, 1_001)).toBe(true)
  })

  it("keeps a waiting pairing before its expiry", () => {
    expect(expiredWithoutAnswer("waiting", 1_000, 999)).toBe(false)
  })

  it("does not expire a linked pairing past its expiry", () => {
    expect(expiredWithoutAnswer("linked", 1_000, 1_001)).toBe(false)
  })
})

describe("initialCommandShell", () => {
  it("opens Windows when the browser platform or user agent says Windows", () => {
    expect(initialCommandShell("Windows", "Mozilla/5.0")).toBe("windows")
    expect(initialCommandShell(undefined, "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows")
    expect(initialCommandShell("Win32", "Mozilla/5.0")).toBe("windows")
  })

  it("opens macOS / Linux otherwise, including macOS and Darwin platforms", () => {
    expect(initialCommandShell("macOS", "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)")).toBe("unix")
    expect(initialCommandShell("Darwin", "Mozilla/5.0")).toBe("unix")
    expect(initialCommandShell("Linux", "Mozilla/5.0 (X11; Linux x86_64)")).toBe("unix")
    expect(initialCommandShell(undefined, "")).toBe("unix")
  })
})

describe("pairingErrorText", () => {
  it("explains the known pairing refusals in plain sentences", () => {
    const code = (value: string) => Object.assign(new Error(value), { code: value })
    expect(pairingErrorText(code("rate_limited"))).toBe(
      "Too many setup codes were made in the last hour. Wait a few minutes, then try again.",
    )
    expect(pairingErrorText(code("invalid_clerk_token"))).toBe("Your sign-in expired. Sign in again, then try once more.")
    expect(pairingErrorText(code("not_configured"))).toBe("Setting up your own server is not available on this site yet.")
    expect(pairingErrorText(code("code_in_use"))).toBe("That code was already used. Make a new one.")
  })

  it("keeps a sentence message from any other failure", () => {
    expect(pairingErrorText(new Error("The server did not answer."))).toBe("The server did not answer.")
    expect(pairingErrorText({ code: "other_failure", message: "The command has expired." })).toBe("The command has expired.")
  })

  it("falls back to a generic sentence for codes and messages without one", () => {
    expect(pairingErrorText(new Error("unknown_error"))).toBe("Something went wrong. Try again.")
    expect(pairingErrorText({ code: "unknown_error", message: "unknown_error" })).toBe("Something went wrong. Try again.")
    expect(pairingErrorText(null)).toBe("Something went wrong. Try again.")
    expect(pairingErrorText({})).toBe("Something went wrong. Try again.")
  })
})

describe("isRateLimited", () => {
  it("is true only for the rate_limited code", () => {
    expect(isRateLimited(Object.assign(new Error("slow down"), { code: "rate_limited" }))).toBe(true)
    expect(isRateLimited({ code: "code_in_use" })).toBe(false)
    expect(isRateLimited(new Error("rate_limited"))).toBe(false)
    expect(isRateLimited(null)).toBe(false)
  })
})
