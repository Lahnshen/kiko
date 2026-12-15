import { Window } from "happy-dom"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import { MAIN_THREAD_ID, type ScriptRunView } from "@kiko/protocol"
import { normalizeAppEvent } from "~/lib/live-sync"
import {
  buildInitialFormState,
  coerceFormValues,
  extractSchemaFields,
  formatScriptStatusLabel,
  ScriptApprovalCard,
  selectActiveScriptRun,
  type ScriptResolveSubmission,
} from "./ScriptApprovalCard"

function makeRun(overrides: Partial<ScriptRunView> = {}): ScriptRunView {
  return {
    id: "run-1",
    channelId: MAIN_THREAD_ID,
    purpose: "Sync invoices to QuickBooks",
    status: "waiting_approval",
    trustedTools: [],
    pendingInterrupt: {
      kind: "approval",
      seq: 2,
      title: "Create invoice #1042",
      details: "Will create a new invoice for $250.00",
      toolKey: "mcp:quickbooks.create_invoice",
      opKind: "callMcp",
      args: { amount: 250, currency: "USD" },
    },
    resultJson: null,
    error: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  }
}

interface MountedCard {
  readonly container: HTMLElement
  readonly cleanup: () => void
}

let activeCleanup: (() => void) | null = null

afterEach(() => {
  activeCleanup?.()
  activeCleanup = null
})

function mountCard(props: Parameters<typeof ScriptApprovalCard>[0]): MountedCard {
  const win = new Window()
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevHTMLElement = globalThis.HTMLElement
  const prevNode = globalThis.Node
  const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT

  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Node: win.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  })

  const container = win.document.createElement("div")
  win.document.body.appendChild(container)
  const root = createRoot(container as unknown as Element)

  act(() => {
    root.render(createElement(ScriptApprovalCard, props))
  })

  const cleanup = () => {
    act(() => {
      root.unmount()
    })
    Object.assign(globalThis, {
      window: prevWindow,
      document: prevDocument,
      HTMLElement: prevHTMLElement,
      Node: prevNode,
      IS_REACT_ACT_ENVIRONMENT: prevActEnv,
    })
    win.close()
  }
  activeCleanup = cleanup
  return { container: container as unknown as HTMLElement, cleanup }
}

describe("ScriptApprovalCard helpers", () => {
  it("extracts typed fields, defaults, and coerces/validates required elicitation values", () => {
    const schema = {
      type: "object",
      required: ["env", "retries"],
      properties: {
        env: { type: "string", title: "Environment", enum: ["staging", "prod"], default: "staging" },
        retries: { type: "integer", description: "Retry count", default: 3 },
        dryRun: { type: "boolean", title: "Dry run", default: true },
        notes: { type: "string", format: "textarea" },
      },
    }
    const fields = extractSchemaFields(schema)
    expect(fields.map((f) => [f.name, f.type, f.required])).toEqual([
      ["env", "enum", true],
      ["retries", "integer", true],
      ["dryRun", "boolean", false],
      ["notes", "textarea", false],
    ])

    const initial = buildInitialFormState(fields)
    expect(initial).toEqual({ env: "staging", retries: "3", dryRun: true, notes: "" })

    expect(coerceFormValues(fields, initial)).toEqual({
      ok: true,
      values: { env: "staging", retries: 3, dryRun: true },
    })

    expect(coerceFormValues(fields, { ...initial, retries: "" })).toEqual({
      ok: false,
      missing: ["Retries"],
    })
  })

  it("prioritizes waiting_approval > waiting_input > running > yielded and ignores terminal runs", () => {
    const completed = makeRun({ id: "done", status: "completed", pendingInterrupt: null })
    const running = makeRun({ id: "run", status: "running", pendingInterrupt: null })
    const waitingInput = makeRun({
      id: "input",
      status: "waiting_input",
      pendingInterrupt: { kind: "input", seq: 0, prompt: "Enter email" },
    })
    const waitingApproval = makeRun({ id: "approval", status: "waiting_approval" })
    const otherThread = makeRun({
      id: "other",
      channelId: "thread-2",
      status: "waiting_approval",
    })

    expect(selectActiveScriptRun([completed, otherThread], MAIN_THREAD_ID)).toBeNull()
    expect(selectActiveScriptRun([completed, running], MAIN_THREAD_ID)?.id).toBe("run")
    expect(selectActiveScriptRun([running, waitingInput], MAIN_THREAD_ID)?.id).toBe("input")
    expect(selectActiveScriptRun([running, waitingInput, waitingApproval], MAIN_THREAD_ID)?.id).toBe(
      "approval",
    )
    expect(selectActiveScriptRun([otherThread], "thread-2")?.id).toBe("other")
  })

  it("formats status labels cleanly and normalizes script.updated live-sync events", () => {
    expect(formatScriptStatusLabel("waiting_approval")).toBe("Waiting for approval")
    expect(formatScriptStatusLabel("waiting_input")).toBe("Input needed")
    expect(formatScriptStatusLabel("yielded")).toBe("Resuming slice")

    const normalized = normalizeAppEvent({
      seq: 10,
      event: "script.updated",
      payload: { id: "run-9", channelId: "main", status: "waiting_approval" },
    })
    expect(normalized).toEqual({
      domain: "scripts",
      action: "upsert",
      id: "run-9",
      channelId: "main",
      sourceEvent: "script.updated",
      payload: { id: "run-9", channelId: "main", status: "waiting_approval" },
    })
  })
})

describe("ScriptApprovalCard rendering and interactions", () => {
  it("renders approval details and dispatches Approve, Approve All, and Deny decisions", () => {
    const submissions: ScriptResolveSubmission[] = []
    const { container } = mountCard({
      run: makeRun(),
      onResolve: (s) => void submissions.push(s),
    })

    expect(container.textContent).toContain("Create invoice #1042")
    expect(container.textContent).toContain("Sync invoices to QuickBooks")
    expect(container.textContent).toContain("mcp:quickbooks.create_invoice")
    expect(container.textContent).toContain("Waiting for approval")

    const buttons = Array.from(container.querySelectorAll("button"))
    const approveBtn = buttons.find((b) => b.textContent?.trim() === "Approve")
    const approveAllBtn = buttons.find((b) => b.textContent?.trim() === "Approve All")
    const denyBtn = buttons.find((b) => b.textContent?.trim() === "Deny")

    expect(approveBtn).toBeDefined()
    expect(approveAllBtn).toBeDefined()
    expect(denyBtn).toBeDefined()

    act(() => {
      approveBtn!.click()
      approveAllBtn!.click()
      denyBtn!.click()
    })

    expect(submissions).toEqual([
      { runId: "run-1", decision: "approve" },
      { runId: "run-1", decision: "approve_all" },
      { runId: "run-1", decision: "deny" },
    ])
  })

  it("renders structured elicitation fields and submits coerced values", () => {
    const submissions: ScriptResolveSubmission[] = []
    const run = makeRun({
      id: "run-input",
      status: "waiting_input",
      purpose: "Configure export",
      pendingInterrupt: {
        kind: "input",
        seq: 1,
        prompt: "Provide export options",
        schema: {
          type: "object",
          required: ["destination"],
          properties: {
            destination: { type: "string", title: "Destination", default: "s3://exports" },
            limit: { type: "integer", title: "Row limit", default: 50 },
          },
        },
      },
    })

    const { container } = mountCard({
      run,
      onResolve: (s) => void submissions.push(s),
    })

    expect(container.textContent).toContain("Provide export options")
    expect(container.textContent).toContain("Input needed")

    const form = container.querySelector("form")
    expect(form).not.toBeNull()
    act(() => {
      form!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }))
    })

    expect(submissions).toEqual([
      {
        runId: "run-input",
        decision: "submit",
        values: { destination: "s3://exports", limit: 50 },
      },
    ])
  })

  it("renders live running status and wires the Cancel action", () => {
    const onCancel = vi.fn()
    const run = makeRun({
      id: "run-live",
      status: "yielded",
      purpose: "Backfill 500 records",
      pendingInterrupt: null,
      trustedTools: ["mcp:crm.update"],
    })

    const { container } = mountCard({
      run,
      onResolve: () => {},
      onCancel,
    })

    expect(container.textContent).toContain("Backfill 500 records")
    expect(container.textContent).toContain("Resuming slice")
    expect(container.textContent).toContain("1 trusted")

    const cancelBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Cancel",
    )
    expect(cancelBtn).toBeDefined()
    act(() => {
      cancelBtn!.click()
    })
    expect(onCancel).toHaveBeenCalledWith("run-live")
  })

  it("uses only tokenized styling (no hardcoded hex/rgb colors in class/style attributes)", () => {
    const html = renderToStaticMarkup(
      createElement(ScriptApprovalCard, {
        run: makeRun(),
        onResolve: () => {},
      }),
    )
    const attrs = [...html.matchAll(/(?:class|style)="([^"]*)"/g)].map((m) => m[1]).join(" ")
    expect(attrs).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(attrs).not.toMatch(/\brgba?\(/i)
  })
})
