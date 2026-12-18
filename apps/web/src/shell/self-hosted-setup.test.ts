import { describe, expect, it } from "vitest"
import { expiredWithoutAnswer, inOrder } from "./self-hosted-setup"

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
