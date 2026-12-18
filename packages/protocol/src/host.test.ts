import { describe, expect, it } from "bun:test"
import { isOlderVersion } from "./host"

describe("isOlderVersion", () => {
  it("orders dotted numbers by value, not by text", () => {
    expect(isOlderVersion("0.3.9", "0.3.10")).toBe(true)
    expect(isOlderVersion("0.3.25", "0.3.26")).toBe(true)
    expect(isOlderVersion("0.3.26", "0.3.25")).toBe(false)
    expect(isOlderVersion("1.0", "1.0.1")).toBe(true)
    expect(isOlderVersion("v0.3.25", "0.4")).toBe(true)
  })

  it("is false for equal versions, whatever their length or build metadata", () => {
    expect(isOlderVersion("0.3.25", "0.3.25")).toBe(false)
    expect(isOlderVersion("1.0", "1.0.0")).toBe(false)
    expect(isOlderVersion("0.3.25+a", "0.3.25+b")).toBe(false)
  })

  it("puts a pre-release before the release it leads to", () => {
    expect(isOlderVersion("0.4.0-rc.1", "0.4.0")).toBe(true)
    expect(isOlderVersion("0.4.0", "0.4.0-rc.1")).toBe(false)
    expect(isOlderVersion("0.4.0-rc.1", "0.4.0-rc.2")).toBe(false)
  })

  it("never calls a version older when either side is not a dotted number", () => {
    expect(isOlderVersion("", "0.3.25")).toBe(false)
    expect(isOlderVersion("dev", "0.3.25")).toBe(false)
    expect(isOlderVersion("0.3.25", "latest")).toBe(false)
    expect(isOlderVersion("0.3.x", "0.4.0")).toBe(false)
  })
})
