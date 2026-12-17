// @vitest-environment happy-dom
import { RuntimeRequestId } from "@kiko/client/contracts/index"
import type { ThreadPendingApproval } from "@kiko/client/state/threadRequests"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"

const calls = vi.hoisted(() => ({
  answers: [] as Array<{ sessionId: string; answer: string; askId?: string; askIds?: string[]; all?: boolean }>,
}))

vi.mock("~/backend/calls", () => ({
  callBackend: (tag: string, payload: Record<string, unknown>) => {
    if (tag === "ask.answer") {
      calls.answers.push(payload as (typeof calls.answers)[number])
      return Promise.resolve({ answered: true })
    }
    return new Promise(() => {})
  },
  isBackendConnected: () => true,
  subscribeBackend: () => () => undefined,
}))

const { ApprovalDock, TimelinePendingApprovalRow } = await import("./ApprovalDock")

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  calls.answers.length = 0
})

const makeApproval = (index: number, title: string): ThreadPendingApproval => ({
  requestId: RuntimeRequestId.make(`call-${index}`),
  askId: `ask-${index}`,
  requestKind: "permission",
  createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString(),
  detail: `Delete chat "${title}"?`,
  reason: `Permanently delete "${title}"`,
  method: "thread.delete",
  groupKey: "thread.delete",
  targetLabel: title,
  responseCapability: "live",
})

describe("ApprovalDock & TimelinePendingApprovalRow", () => {
  it("groups multiple parallel approvals into one compact card with Approve all and Decline all", async () => {
    const approvals = [
      makeApproval(1, "Haiku 5.5 Chat 1"),
      makeApproval(2, "Haiku 5.5 Chat 2"),
      makeApproval(3, "Chat A"),
    ]
    const container = document.createElement("div")
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(ApprovalDock, { sessionId: "chat_host_1", approvals }))
    })

    expect(container.querySelector('[data-approval-dock="grouped"]')).not.toBeNull()
    expect(container.textContent).toContain("Delete 3 chats?")
    expect(container.textContent).toContain("Haiku 5.5 Chat 1")
    expect(container.textContent).toContain("Haiku 5.5 Chat 2")
    expect(container.textContent).toContain("Chat A")

    const approveAllBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Approve all (3)"),
    )
    expect(approveAllBtn).toBeDefined()
    await act(async () => {
      approveAllBtn!.click()
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(calls.answers).toEqual([
      { sessionId: "chat_host_1", answer: "Approve", askIds: ["ask-1", "ask-2", "ask-3"] },
    ])
  })

  it("uses a generic heading if any approval lacks the shared method", async () => {
    const { method: _method, groupKey: _group, ...other } = makeApproval(2, "Other")
    const container = document.createElement("div")
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(ApprovalDock, {
        sessionId: "chat_host_1",
        approvals: [makeApproval(1, "Chat"), { ...other, detail: "Deploy?" }],
      }))
    })
    expect(container.textContent).toContain("2 actions need approval")
    expect(container.textContent).not.toContain("Delete 2 chats?")
  })

  it("supports unchecking an item in a grouped batch to approve selected and decline excluded", async () => {
    const approvals = [makeApproval(1, "Keep Me"), makeApproval(2, "Delete Me")]
    const container = document.createElement("div")
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(ApprovalDock, { sessionId: "chat_host_2", approvals }))
    })

    const itemBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Keep Me"),
    )
    expect(itemBtn).toBeDefined()
    await act(async () => {
      itemBtn!.click()
    })

    const approveSelectedBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Approve selected (1)"),
    )
    expect(approveSelectedBtn).toBeDefined()
    await act(async () => {
      approveSelectedBtn!.click()
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(calls.answers).toEqual([
      { sessionId: "chat_host_2", answer: "Approve", askIds: ["ask-2"] },
      { sessionId: "chat_host_2", answer: "Deny", askIds: ["ask-1"] },
    ])
  })

  it("renders TimelinePendingApprovalRow passively without duplicate Approve/Decline buttons", async () => {
    const approval = makeApproval(1, "Haiku 5.5 Chat 1")
    const container = document.createElement("div")
    root = createRoot(container)
    await act(async () => {
      root!.render(
        createElement(TimelinePendingApprovalRow, { sessionId: "chat_host", approval }),
      )
    })

    expect(container.textContent).toContain('Delete chat "Haiku 5.5 Chat 1"?')
    expect(container.textContent).toContain("Waiting for approval below")
    expect(container.querySelectorAll("button")).toHaveLength(0)
  })
})
