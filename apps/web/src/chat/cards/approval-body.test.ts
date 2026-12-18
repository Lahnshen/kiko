// @vitest-environment happy-dom
import { RuntimeRequestId } from "@kiko/client/contracts/index"
import type { ThreadPendingApproval } from "@kiko/client/state/threadRequests"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import {
  FULL_APPROVAL_TEXT_LIMIT,
  approvalBodyRegionLabel,
  approvalDockLayout,
  approvalQueueCaption,
} from "./approval-body"

vi.mock("~/backend/calls", () => ({
  callBackend: () => Promise.resolve({ answered: true }),
  isBackendConnected: () => true,
  subscribeBackend: () => () => undefined,
}))

const { ApprovalDock } = await import("./ApprovalDock")

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

let root: Root | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
})

const makeApproval = (id: number, overrides: Partial<ThreadPendingApproval> = {}): ThreadPendingApproval => ({
  requestId: RuntimeRequestId.make(`call-${id}`),
  askId: `ask-${id}`,
  requestKind: "permission",
  createdAt: new Date(1_700_000_000_000).toISOString(),
  detail: "Allow this?",
  method: "computer_run",
  responseCapability: "live",
  ...overrides,
})

describe("approval-body", () => {
  it("keeps the checklist for groups without bodies and answers body approvals one at a time", () => {
    expect(approvalDockLayout([])).toBe("none")
    expect(approvalDockLayout([makeApproval(1)])).toBe("single")
    expect(approvalDockLayout([makeApproval(1, { method: "thread.delete" }), makeApproval(2, { method: "thread.delete" })])).toBe("grouped")
    expect(approvalDockLayout([makeApproval(1, { body: "ls" }), makeApproval(2, { body: "pwd" })])).toBe("sequential")
    expect(approvalDockLayout([makeApproval(1), makeApproval(2)])).toBe("grouped")
    expect(approvalDockLayout([makeApproval(1, { method: "thread.delete" }), makeApproval(2, { body: "rm -rf build" })])).toBe("sequential")
    expect(approvalDockLayout([makeApproval(1, { body: "" }), makeApproval(2)])).toBe("sequential")
  })

  it("labels the body block by what it shows and captions a queue only when several wait", () => {
    expect(approvalBodyRegionLabel(makeApproval(1, { method: "computer_write_file" }))).toBe("File content to approve")
    expect(approvalBodyRegionLabel(makeApproval(1, { method: "computer_run" }))).toBe("Command to approve")
    expect(approvalBodyRegionLabel(makeApproval(1))).toBe("Command to approve")
    expect(approvalQueueCaption(1)).toBeUndefined()
    expect(approvalQueueCaption(3)).toBe("1 of 3 waiting")
  })

  it("uses a limit high enough to show a 200,000-character body whole", () => {
    expect(FULL_APPROVAL_TEXT_LIMIT.length).toBeGreaterThanOrEqual(200_000)
    expect(FULL_APPROVAL_TEXT_LIMIT.tailLength).toBeGreaterThanOrEqual(200_000)
  })

  it("renders the whole multi-line command with its label, hidden-character names and one-at-a-time caption", async () => {
    const command = `${"a".repeat(200_000)}\nsecond line\r`
    const approvals = [
      makeApproval(1, { body: command, bodyLabel: "In /repo" }),
      makeApproval(2, { body: "pwd" }),
    ]
    const container = document.createElement("div")
    root = createRoot(container)
    await act(async () => {
      root!.render(createElement(ApprovalDock, { sessionId: "chat_host_1", approvals }))
    })

    expect(container.querySelector('[data-approval-dock="grouped"]')).toBeNull()
    expect(container.textContent).toContain("1 of 2 waiting")
    expect(container.textContent).toContain("In /repo")
    const body = container.querySelector('[data-approval-body="complete"]')
    expect(body).not.toBeNull()
    expect(body?.getAttribute("role")).toBe("region")
    expect(body?.getAttribute("aria-label")).toBe("Command to approve")
    expect(body?.getAttribute("dir")).toBe("ltr")
    expect(body?.textContent).toContain(`${"a".repeat(200_000)}\nsecond line`)
    expect(body?.textContent).toContain("\\r")
    expect(container.textContent).not.toContain("Approve all")
  })
})
