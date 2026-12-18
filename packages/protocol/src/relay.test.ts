/// <reference types="bun" />
import { describe, expect, test } from "bun:test"
import { decodeControl } from "./relay"

describe("decodeControl", () => {
  test("rejects non-safe-integer and out-of-range numeric fields", () => {
    const malformed = [
      '{"t":"ack","id":"a1","n":1e999}',
      '{"t":"ack","id":"a1","n":-1}',
      '{"t":"ack","id":"a1","n":1.5}',
      '{"t":"ack","id":"a1","n":"1"}',
      '{"t":"res","id":"a1","status":1e999,"headers":[]}',
      '{"t":"res","id":"a1","status":99,"headers":[]}',
      '{"t":"res","id":"a1","status":600,"headers":[]}',
      '{"t":"res","id":"a1","status":200.5,"headers":[]}',
      '{"t":"ws-reject","id":"a1","status":99}',
      '{"t":"ws-reject","id":"a1","status":600}',
      '{"t":"ws-reject","id":"a1","status":1.5}',
      '{"t":"ws-close","id":"a1","code":999,"reason":""}',
      '{"t":"ws-close","id":"a1","code":5000,"reason":""}',
      '{"t":"ws-close","id":"a1","code":1000.5,"reason":""}',
      '{"t":"ws-close","id":"a1","code":1e999,"reason":""}',
    ]
    for (const text of malformed) expect(decodeControl(text)).toBeNull()
  })

  test("accepts valid numeric fields at their bounds", () => {
    expect(decodeControl('{"t":"ack","id":"a1","n":0}')).toEqual({ t: "ack", id: "a1", n: 0 })
    expect(decodeControl('{"t":"res","id":"a1","status":100,"headers":[]}')).toEqual({ t: "res", id: "a1", status: 100, headers: [] })
    expect(decodeControl('{"t":"res","id":"a1","status":599,"headers":[]}')).toEqual({ t: "res", id: "a1", status: 599, headers: [] })
    expect(decodeControl('{"t":"ws-reject","id":"a1","status":503}')).toEqual({ t: "ws-reject", id: "a1", status: 503 })
    expect(decodeControl('{"t":"ws-close","id":"a1","code":1000,"reason":"bye"}')).toEqual({
      t: "ws-close",
      id: "a1",
      code: 1000,
      reason: "bye",
    })
    expect(decodeControl('{"t":"ws-close","id":"a1","code":4999,"reason":""}')).toEqual({
      t: "ws-close",
      id: "a1",
      code: 4999,
      reason: "",
    })
  })
})
