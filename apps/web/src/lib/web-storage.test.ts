// @vitest-environment happy-dom
import * as Schema from "effect/Schema"
import { afterEach, describe, expect, it, vi } from "vitest"
import { isStorageRefused, storedJson, withStorage } from "./web-storage"

const Point = Schema.Struct({ x: Schema.Number, y: Schema.Number })

const refuseLocal = (error: unknown) => {
  const fail = () => {
    throw error
  }
  vi.spyOn(window, "localStorage", "get").mockReturnValue({ getItem: fail, setItem: fail, removeItem: fail } as unknown as Storage)
}

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  sessionStorage.clear()
})

describe("storedJson", () => {
  it("round-trips a value through the chosen storage area", () => {
    const local = storedJson("point", Point, null)
    const session = storedJson("point", Point, null, "session")
    local.write({ x: 1, y: 2 })
    session.write({ x: 3, y: 4 })
    expect(local.read()).toEqual({ x: 1, y: 2 })
    expect(session.read()).toEqual({ x: 3, y: 4 })
    expect(JSON.parse(localStorage.getItem("point")!)).toEqual({ x: 1, y: 2 })
    local.remove()
    expect(local.read()).toBeNull()
    expect(localStorage.getItem("point")).toBeNull()
    expect(session.read()).toEqual({ x: 3, y: 4 })
  })

  it("reads a missing, corrupt or foreign value as the fallback", () => {
    const point = storedJson("point", Point, "none" as const)
    expect(point.read()).toBe("none")
    localStorage.setItem("point", "{not json")
    expect(point.read()).toBe("none")
    localStorage.setItem("point", JSON.stringify({ x: "1" }))
    expect(point.read()).toBe("none")
  })

  it("drops a write the schema cannot encode", () => {
    const point = storedJson("point", Point, null)
    point.write({ x: 1, y: 2 })
    point.write({ x: "oops" } as never)
    expect(point.read()).toEqual({ x: 1, y: 2 })
  })

  it("treats a browser refusal as an absent value and a dropped write", () => {
    const point = storedJson("point", Point, null)
    point.write({ x: 1, y: 2 })
    refuseLocal(new DOMException("full", "QuotaExceededError"))
    expect(point.read()).toBeNull()
    expect(() => point.write({ x: 5, y: 6 })).not.toThrow()
    expect(() => point.remove()).not.toThrow()
    vi.restoreAllMocks()
    expect(point.read()).toEqual({ x: 1, y: 2 })
  })

  it("rethrows a failure that is not a browser refusal", () => {
    refuseLocal(new TypeError("bug"))
    expect(() => storedJson("point", Point, null).read()).toThrow(TypeError)
  })
})

describe("withStorage", () => {
  it("answers what the call returns", () => {
    localStorage.setItem("k", "v")
    expect(withStorage("local", (storage) => storage.getItem("k"))).toBe("v")
  })

  it("answers undefined when the storage area itself is refused", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError")
    })
    const use = vi.fn(() => "used")
    expect(withStorage("local", use)).toBeUndefined()
    expect(use).not.toHaveBeenCalled()
  })

  it("rethrows a non-refusal from reaching the storage area", () => {
    vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
      throw new TypeError("bug")
    })
    expect(() => withStorage("session", () => "used")).toThrow(TypeError)
  })
})

describe("isStorageRefused", () => {
  it("accepts DOMExceptions only", () => {
    expect(isStorageRefused(new DOMException("full", "QuotaExceededError"))).toBe(true)
    expect(isStorageRefused(new Error("full"))).toBe(false)
  })
})
