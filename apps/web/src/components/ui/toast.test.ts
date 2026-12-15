import { describe, expect, it } from "vitest"
import type { ToastManagerEvent } from "@base-ui/react/toast"

import {
  buildVisibleToastLayout,
  hasVisibleToastAction,
  shouldHideCollapsedToastContent,
  shouldRenderThreadScopedToast,
} from "./toast.logic"
import { stackedThreadToast } from "./toastHelpers"
import { ANCHORED_COPY_TOAST_TIMEOUT_MS, showAnchoredCopyErrorToast } from "./anchoredCopyToast"
import { anchoredToastManager, toast, toastManager } from "./toast"

function collectEvents(
  manager: typeof toastManager | typeof anchoredToastManager,
): { events: ToastManagerEvent[]; unsubscribe: () => void } {
  const events: ToastManagerEvent[] = []
  const unsubscribe = manager[" subscribe"]((event) => {
    events.push(event)
  })
  return { events, unsubscribe }
}

describe("toast.logic", () => {
  it("treats only non-empty action children as visible", () => {
    expect(hasVisibleToastAction(undefined)).toBe(false)
    expect(hasVisibleToastAction(null)).toBe(false)
    expect(hasVisibleToastAction("Retry")).toBe(false)
    expect(hasVisibleToastAction({})).toBe(false)
    expect(hasVisibleToastAction({ children: null })).toBe(false)
    expect(hasVisibleToastAction({ children: undefined })).toBe(false)
    expect(hasVisibleToastAction({ children: false })).toBe(false)
    expect(hasVisibleToastAction({ children: "" })).toBe(false)
    expect(hasVisibleToastAction({ children: "Retry" })).toBe(true)
    expect(hasVisibleToastAction({ children: 0 })).toBe(true)
  })

  it("hides collapsed content for every toast behind the frontmost one", () => {
    expect(shouldHideCollapsedToastContent(0, 1)).toBe(false)
    expect(shouldHideCollapsedToastContent(0, 3)).toBe(false)
    expect(shouldHideCollapsedToastContent(1, 3)).toBe(true)
    expect(shouldHideCollapsedToastContent(2, 3)).toBe(true)
  })

  it("lays out live toasts without counting leaving toasts in the stack", () => {
    const layout = buildVisibleToastLayout([
      { id: "front", height: 50 },
      { id: "leaving", height: 30, transitionStatus: "ending" as const },
      { id: "back", height: 20 },
    ])

    expect(layout.frontmostHeight).toBe(50)
    expect(
      layout.items.map(({ toast: item, visibleIndex, offsetY }) => ({
        id: item.id,
        visibleIndex,
        offsetY,
      })),
    ).toEqual([
      { id: "front", visibleIndex: 0, offsetY: 0 },
      { id: "leaving", visibleIndex: 1, offsetY: 50 },
      { id: "back", visibleIndex: 1, offsetY: 50 },
    ])
  })

  it("normalizes missing and non-finite heights to zero", () => {
    const layout = buildVisibleToastLayout([
      { height: Number.NaN },
      { height: -10 },
      { height: null },
      { height: undefined },
    ])

    expect(layout.frontmostHeight).toBe(0)
    expect(layout.items.map((item) => item.offsetY)).toEqual([0, 0, 0, 0])
  })

  it("renders unscoped toasts everywhere and scoped toasts only on their thread", () => {
    expect(shouldRenderThreadScopedToast(undefined, "t1")).toBe(true)
    expect(shouldRenderThreadScopedToast({}, "t1")).toBe(true)
    expect(shouldRenderThreadScopedToast({ threadId: null }, "t1")).toBe(true)
    expect(shouldRenderThreadScopedToast({ threadId: "t1" }, "t1")).toBe(true)
    expect(shouldRenderThreadScopedToast({ threadId: "t1" }, "t2")).toBe(false)
    expect(shouldRenderThreadScopedToast({ threadId: "t1" }, null)).toBe(false)
  })
})

describe("stackedThreadToast", () => {
  it("marks stacked-end layout and merges caller data", () => {
    const payload = stackedThreadToast({
      type: "error",
      title: "Couldn't delete channel",
      description: "The server refused the request.",
      timeout: 8000,
      priority: "high",
      actionVariant: "danger",
      actionProps: { children: "Retry" },
      data: { threadId: "t1", hideCopyButton: true },
    })

    expect(payload).toMatchObject({
      type: "error",
      title: "Couldn't delete channel",
      description: "The server refused the request.",
      timeout: 8000,
      priority: "high",
      actionProps: { children: "Retry" },
    })
    expect(payload.data).toMatchObject({
      threadId: "t1",
      hideCopyButton: true,
      actionLayout: "stacked-end",
      actionVariant: "danger",
    })
  })

  it("omits undefined options instead of emitting undefined keys", () => {
    const payload = stackedThreadToast({ type: "info", title: "Saved" })

    expect(payload).toEqual({
      type: "info",
      title: "Saved",
      data: { actionLayout: "stacked-end" },
    })
  })
})

describe("anchored copy toast", () => {
  it("exposes the 1s timeout constant", () => {
    expect(ANCHORED_COPY_TOAST_TIMEOUT_MS).toBe(1000)
  })

  it("does nothing when the anchor ref is empty", () => {
    const { events, unsubscribe } = collectEvents(anchoredToastManager)
    try {
      showAnchoredCopyErrorToast({ current: null }, new Error("nope"))
      expect(events).toHaveLength(0)
    } finally {
      unsubscribe()
    }
  })

  it("anchors a 'Failed to copy' error toast to the button", () => {
    const anchor = {} as HTMLButtonElement
    const { events, unsubscribe } = collectEvents(anchoredToastManager)
    try {
      showAnchoredCopyErrorToast({ current: anchor }, new Error("Clipboard denied"))

      expect(events).toHaveLength(1)
      expect(events[0]?.action).toBe("add")
      expect(events[0]?.options).toMatchObject({
        type: "error",
        title: "Failed to copy",
        description: "Clipboard denied",
        positionerProps: { anchor },
      })
    } finally {
      unsubscribe()
    }
  })
})

describe("backward-compatible toast API", () => {
  it("keeps toast(...) and the typed shorthands emitting manager events", () => {
    const { events, unsubscribe } = collectEvents(toastManager)
    try {
      const primary = toast({ type: "info", title: "Saved", description: "Draft updated" })
      const failure = toast.error("Request failed", "503 Service Unavailable")
      const success = toast.success("Copied")
      toast.dismiss(primary)

      expect(typeof primary).toBe("string")
      expect(events[0]?.action).toBe("add")
      expect(events[0]?.options).toMatchObject({
        id: primary,
        type: "info",
        title: "Saved",
        description: "Draft updated",
      })
      expect(events[1]?.options).toMatchObject({
        id: failure,
        type: "error",
        title: "Request failed",
        description: "503 Service Unavailable",
        priority: "high",
      })
      expect(events[2]?.options).toMatchObject({
        id: success,
        type: "success",
        title: "Copied",
      })
      expect(events[3]).toEqual({ action: "close", options: { id: primary } })
    } finally {
      unsubscribe()
    }
  })

  it("supports explicit ids and close aliases", () => {
    const { events, unsubscribe } = collectEvents(toastManager)
    try {
      const id = toast({ id: "fixed-id", type: "warning", title: "Careful" })
      expect(id).toBe("fixed-id")
      toast.close(id)
      expect(events.at(-1)).toEqual({ action: "close", options: { id } })
    } finally {
      unsubscribe()
    }
  })
})
