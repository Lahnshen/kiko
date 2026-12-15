import { describe, expect, it } from "vitest"
import { MAIN_THREAD_ID } from "@kiko/protocol"
import { threadIdFromPath, threadPath } from "./thread-path"

describe("thread paths", () => {
  it("reads the thread a /c/ route shows, and main for everything else", () => {
    expect(threadIdFromPath("/c/thr-9")).toBe("thr-9")
    expect(threadIdFromPath("/c/thr%209/")).toBe("thr 9")
    expect(threadIdFromPath("/")).toBe(MAIN_THREAD_ID)
    expect(threadIdFromPath("/t/thr-9")).toBe(MAIN_THREAD_ID)
    expect(threadIdFromPath("/explore")).toBe(MAIN_THREAD_ID)
  })

  it("round-trips ids through threadPath", () => {
    for (const id of ["thr-9", "a b/c", MAIN_THREAD_ID]) expect(threadIdFromPath(threadPath(id))).toBe(id)
  })
})
