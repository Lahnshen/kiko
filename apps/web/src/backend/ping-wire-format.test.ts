import { RpcMessage, RpcSerialization } from "effect/rpc"
import { describe, expect, it } from "vitest"

// Must stay byte-for-byte identical to TockDO's
// new WebSocketRequestResponsePair('{"_tag":"Ping"}', '{"_tag":"Pong"}')
// so hibernated WebSocket pings resolve at the edge with zero DO wakes.
const TOCK_DO_AUTO_PING_FRAME = '{"_tag":"Ping"}'
const TOCK_DO_AUTO_PONG_FRAME = '{"_tag":"Pong"}'

describe("WebSocket auto-response ping wire format", () => {
  it("encodes Effect RPC Ping to TockDO's exact auto-response frame", () => {
    const parser = RpcSerialization.json.makeUnsafe()
    const literal = parser.encode({ _tag: "Ping" })
    const constant = parser.encode(RpcMessage.constPing)

    expect(literal).toBe(TOCK_DO_AUTO_PING_FRAME)
    expect(constant).toBe(TOCK_DO_AUTO_PING_FRAME)
    expect(parser.encode(RpcMessage.constPong)).toBe(TOCK_DO_AUTO_PONG_FRAME)
  })

  it("emits zero whitespace, extra keys, or trailing bytes", () => {
    const encoded = RpcSerialization.json.makeUnsafe().encode({ _tag: "Ping" })
    expect(typeof encoded).toBe("string")
    const frame = encoded as string
    expect(frame).toBe('{"_tag":"Ping"}')
    expect(frame).toHaveLength(TOCK_DO_AUTO_PING_FRAME.length)
    expect(frame.trim()).toBe(frame)
    expect(frame).not.toMatch(/\s/)
    expect(Object.keys(JSON.parse(frame) as Record<string, unknown>)).toEqual(["_tag"])
  })
})
