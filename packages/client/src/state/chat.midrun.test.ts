import { describe, expect, it } from "vitest"
import { applyLocalEvent, applyServerEvent, initialChatState, pendingSends, type ChatState } from "./chat"

const send = (state: ChatState, operationId: string) => applyLocalEvent(state, { type: "send", operationId, text: operationId, at: 1 })

describe("a send made while the chat works", () => {
  it("is not mid-run when the chat is idle", () => {
    expect(pendingSends(send(initialChatState, "first"))[0]?.midRun).toBeUndefined()
  })

  it("is mid-run while an earlier send is still on its way, as during an edge turn", () => {
    const pending = pendingSends(send(send(initialChatState, "task"), "side"))
    expect(pending.map((item) => [item.id, item.midRun === true])).toEqual([
      ["task", false],
      ["side", true],
    ])
  })

  it("is mid-run while a run is live", () => {
    const working: ChatState = { ...initialChatState, live: { run: { taskId: "t", turns: 1 } } }
    expect(pendingSends(send(working, "side"))[0]?.midRun).toBe(true)
  })
})

describe("a side reply's last frame", () => {
  const side = (state: ChatState, text: string | null, done?: boolean) =>
    applyServerEvent(state, { type: "streaming", seq: 0, rev: 0, midrun: { side: text }, ...(done ? { midrunDone: ["side"] } : {}) })
  const sent = send(send(initialChatState, "task"), "side")

  it("leaves the reply streaming until the server says it is whole", () => {
    const partial = side(sent, "Going")
    expect(pendingSends(partial).find((item) => item.id === "side")).toMatchObject({ sideReply: "Going" })
    expect(pendingSends(partial).find((item) => item.id === "side")?.sideReplyDone).toBeUndefined()
    const whole = side(partial, "Going well.", true)
    expect(pendingSends(whole).find((item) => item.id === "side")).toMatchObject({ sideReply: "Going well.", sideReplyDone: true })
  })

  it("forgets the reply and its done mark when the server clears it", () => {
    const cleared = side(side(sent, "Going well.", true), null)
    expect(cleared.sideReplies).toEqual({})
    expect(cleared.sideRepliesDone).toEqual({})
  })
})
