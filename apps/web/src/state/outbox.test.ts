// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest"
import { RequestError } from "~/backend/connection-model"

type Send = { readonly sessionId: string; readonly text: string; readonly operationId: string }
const backend = vi.hoisted(() => ({
  connected: true,
  sends: [] as { readonly text: string; readonly operationId: string; readonly attempt: number }[],
  accepted: [] as { readonly text: string; readonly operationId: string }[],
  answer: (_send: Send, _attempt: number): "accept" | "drop" | "refuse" | "unconnected" => "accept",
}))
vi.mock("~/backend/calls", () => ({
  callBackend: (tag: string, payload: Send) => {
    if (tag !== "chat.send") return new Promise(() => {})
    const attempt = backend.sends.filter((send) => send.operationId === payload.operationId).length + 1
    backend.sends.push({ text: payload.text, operationId: payload.operationId, attempt })
    const answer = backend.answer(payload, attempt)
    if (answer === "drop") return Promise.reject(new RequestError({ code: "disconnected", message: "The live connection dropped." }))
    if (answer === "refuse") return Promise.reject(new RequestError({ code: "forbidden", message: "Not yours" }))
    if (answer === "unconnected") return Promise.reject(new RequestError({ code: "model_not_connected", message: "No model is connected yet." }))
    backend.accepted.push({ text: payload.text, operationId: payload.operationId })
    return Promise.resolve({ entryId: `entry-${payload.operationId}` })
  },
  isBackendConnected: () => backend.connected,
  subscribeBackend: () => () => {},
}))

const { onConnectionPhase, sendMessage, useAppStore } = await import("./app-store")
const { useWorkspaceStore } = await import("./workspace-store")

afterEach(() => {
  backend.connected = true
  backend.sends = []
  backend.accepted = []
  backend.answer = () => "accept"
})

const until = async (check: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out; accepted ${JSON.stringify(backend.accepted.map((send) => send.text))}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

let threads = 0
const thread = () => `outbox-thread-${++threads}`

describe("the outbox", () => {
  it("sends again a message whose answer never came, with the same operation, and keeps the order, while the socket stays up", async () => {
    backend.answer = (send, attempt) => (send.text === "2" && attempt === 1 ? "drop" : "accept")
    const id = thread()
    for (const text of ["1", "2", "3", "4", "5"]) await sendMessage(id, text)
    await until(() => backend.accepted.length >= 5)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(backend.accepted.map((send) => send.text)).toEqual(["1", "2", "3", "4", "5"])
    const tries = backend.sends.filter((send) => send.text === "2")
    expect(tries).toHaveLength(2)
    expect(new Set(tries.map((send) => send.operationId)).size).toBe(1)
  })

  it("does not send again a message the backend refused", async () => {
    backend.answer = (send) => (send.text === "no" ? "refuse" : "accept")
    const id = thread()
    await sendMessage(id, "no")
    await sendMessage(id, "yes")
    await until(() => backend.accepted.length >= 1)
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(backend.sends.map((send) => send.text)).toEqual(["no", "yes"])
  })

  it("sends what was written offline in the order it was written, once connected", async () => {
    backend.connected = false
    const id = thread()
    for (const text of ["a", "b", "c"]) await sendMessage(id, text)
    expect(backend.sends).toEqual([])
    backend.connected = true
    onConnectionPhase({ _tag: "Connected", generation: 2 })
    await until(() => backend.accepted.length >= 3)
    expect(backend.accepted.map((send) => send.text)).toEqual(["a", "b", "c"])
  })

  it("asks to connect a model, and opens where to connect one, when no provider can answer", async () => {
    backend.answer = () => "unconnected"
    await sendMessage(thread(), "hello")
    await until(() => useAppStore.getState().lastToast?.title === "Connect a model to chat")
    expect(useAppStore.getState().lastToast?.description).toBe("No model is connected yet.")
    await until(() => useWorkspaceStore.getState().settingsOpen)
    expect(useWorkspaceStore.getState().settingsSection).toBe("models")
  })
})
