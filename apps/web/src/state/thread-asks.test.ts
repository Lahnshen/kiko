// @vitest-environment happy-dom
import type { EntryRecord, LiveState } from "@kiko/protocol"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

const backend = vi.hoisted(() => ({
  answer: (): Promise<unknown> => Promise.resolve({ answered: true }),
  chats: new Map<string, (event: unknown) => void>(),
}))
vi.mock("~/backend/calls", () => ({
  callBackend: (tag: string) => (tag === "ask.answer" ? backend.answer() : new Promise(() => {})),
  isBackendConnected: () => true,
  subscribeBackend: (_tag: string, payload: () => { readonly sessionId: string }, listener: (event: unknown) => void) => {
    backend.chats.set(payload().sessionId, listener)
    return () => backend.chats.delete(payload().sessionId)
  },
}))

const { answerAsk, warmThread } = await import("./app-store")
const { useThreadPendingApprovals } = await import("./thread-timeline")

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  backend.answer = () => Promise.resolve({ answered: true })
})

const at = (seconds: number) => Date.UTC(2026, 11, 11, 9, 0, seconds)
const askTurn = (callId: string, answer?: string): EntryRecord => ({
  id: `turn-${callId}`,
  kind: "message",
  model: [
    { role: "user", content: "Ship it", timestamp: at(0) },
    {
      role: "assistant",
      timestamp: at(1),
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: callId, name: "ask_owner", arguments: { kind: "approval", question: "Ship the staged change?" } }],
    },
    ...(answer === undefined
      ? []
      : [{ role: "toolResult" as const, toolCallId: callId, toolName: "ask_owner", content: [{ type: "text" as const, text: answer }], isError: false, timestamp: at(2) }]),
  ],
})
const waiting: LiveState = { run: { taskId: "task-1", turns: 1 } }

let threads = 0
let seq = 0
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)))
const setEntries = async (id: string, entries: readonly EntryRecord[]) => {
  backend.chats.get(id)?.({ type: "snapshot", streamId: `stream-${id}`, seq: ++seq, entries, live: waiting, streaming: null, rev: 0, steps: [], queued: [], placed: [] })
  await settle()
}
const showThread = async (entries: readonly EntryRecord[]) => {
  const id = `ask-thread-${++threads}`
  warmThread(id)
  await setEntries(id, entries)
  return id
}

async function dockOf(id: string) {
  let latest: readonly { readonly requestId: string }[] = []
  const Dock = () => {
    latest = useThreadPendingApprovals(id)
    return null
  }
  root = createRoot(document.createElement("div"))
  await act(async () => root!.render(createElement(Dock)))
  return () => latest.map((approval) => approval.requestId)
}

describe("the composer dock's pending asks", () => {
  it("come from the thread's own entries, with no transcript mounted", async () => {
    const dock = await dockOf(await showThread([askTurn("call-ask")]))
    expect(dock()).toEqual(["call-ask"])
  })

  it("leave the dock once the backend takes the answer, and stay gone while the run catches up", async () => {
    const id = await showThread([askTurn("call-ask")])
    const dock = await dockOf(id)
    await act(async () => answerAsk(id, "Approve"))
    expect(dock()).toEqual([])
    await setEntries(id, [askTurn("call-ask", "Approve")])
    expect(dock()).toEqual([])
    await setEntries(id, [askTurn("call-ask", "Approve"), askTurn("call-next")])
    expect(dock()).toEqual(["call-next"])
  })

  it("stay in the dock when the backend refuses the answer", async () => {
    const id = await showThread([askTurn("call-ask")])
    const dock = await dockOf(id)
    backend.answer = () => Promise.reject(new Error("no_pending_ask"))
    await act(async () => answerAsk(id, "Approve").catch(() => undefined))
    await settle()
    expect(dock()).toEqual(["call-ask"])
  })
})
