import { describe, expect, it } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ToastManagerEvent } from "@base-ui/react/toast"
import { pushAppToast, useAppStore } from "~/state/app-store"
import * as alertDialog from "./alert-dialog"
import * as button from "./button"
import * as collapsible from "./collapsible"
import * as command from "./command"
import * as controls from "./controls"
import * as dialog from "./dialog"
import * as menu from "./menu"
import * as orb from "./orb"
import * as popover from "./popover"
import * as scrollArea from "./scroll-area"
import * as tabs from "./tabs"
import * as toast from "./toast"
import * as tooltip from "./tooltip"

const UI = { ...alertDialog, ...button, ...collapsible, ...command, ...controls, ...dialog, ...menu, ...orb, ...popover, ...scrollArea, ...tabs, ...toast, ...tooltip }

describe("buttonVariants", () => {
  it("resolves all variants and sizes cleanly", () => {
    expect(UI.buttonVariants()).toContain("--yk-btn-primary")
    expect(UI.buttonVariants({ variant: "primary", size: "md" })).toContain("h-8")
    expect(UI.buttonVariants({ variant: "secondary", size: "sm" })).toContain("bg-control")
    expect(UI.buttonVariants({ variant: "secondary", size: "sm" })).toContain("h-6")
    expect(UI.buttonVariants({ variant: "ghost", size: "xs" })).toContain("bg-transparent")
    expect(UI.buttonVariants({ variant: "ghost", size: "xs" })).toContain("h-6")
    expect(UI.buttonVariants({ variant: "ghost-muted" })).toContain("text-secondary")
    expect(UI.buttonVariants({ variant: "danger" })).toContain("text-primary")
    expect(UI.buttonVariants({ size: "icon-xs" })).toContain("size-6")
    expect(UI.buttonVariants({ size: "icon-sm" })).toContain("size-7")
  })

  it("merges overriding classes via buttonClass", () => {
    const merged = UI.buttonClass("ghost", "sm", "rounded-full px-4")
    expect(merged).toContain("rounded-full")
    expect(merged).toContain("px-4")
    expect(merged).not.toContain(" rounded ")
  })
})

describe("toast helper & app-store forwarding", () => {
  it("emits imperative toast add and dismiss events on toastManager", () => {
    const events: ToastManagerEvent[] = []
    const unsubscribe = UI.toastManager[" subscribe"]((ev) => {
      events.push(ev)
    })

    try {
      const id1 = UI.toast({ type: "info", title: "Saved", description: "Draft updated" })
      const id2 = UI.toast.error("Request failed", "503 Service Unavailable")
      const id3 = UI.toast.success("Copied")
      UI.toast.dismiss(id1)

      expect(typeof id1).toBe("string")
      expect(typeof id2).toBe("string")
      expect(typeof id3).toBe("string")

      expect(events).toHaveLength(4)
      expect(events[0]?.action).toBe("add")
      expect(events[0]?.options).toMatchObject({
        id: id1,
        type: "info",
        title: "Saved",
        description: "Draft updated",
      })
      expect(events[1]?.options).toMatchObject({
        id: id2,
        type: "error",
        title: "Request failed",
        description: "503 Service Unavailable",
        priority: "high",
      })
      expect(events[2]?.options).toMatchObject({
        id: id3,
        type: "success",
        title: "Copied",
      })
      expect(events[3]).toEqual({ action: "close", options: { id: id1 } })
    } finally {
      unsubscribe()
    }
  })

  it("automatically forwards useAppStore lastToast updates without duplicating", () => {
    const received: ToastManagerEvent[] = []
    const unsubscribe = UI.toastManager[" subscribe"]((ev) => {
      if (ev.action === "add") received.push(ev)
    })

    try {
      pushAppToast({
        type: "warning",
        title: "Connection interrupted",
        description: "Reconnecting to server",
      })

      expect(received).toHaveLength(1)
      expect(received[0]?.options).toMatchObject({
        type: "warning",
        title: "Connection interrupted",
        description: "Reconnecting to server",
      })

      // Unrelated store updates must not re-emit the previous lastToast
      useAppStore.setState({ sessionsLoaded: true })
      expect(received).toHaveLength(1)
    } finally {
      unsubscribe()
    }
  })
})

describe("command, scroll-area, and orb helpers", () => {
  it("formats keyboard shortcuts for Apple and non-Apple platforms", () => {
    expect(UI.formatCommandShortcut("mod+k", true)).toBe("⌘K")
    expect(UI.formatCommandShortcut("mod+shift+p", true)).toBe("⌘⇧P")
    expect(UI.formatCommandShortcut("mod+k", false)).toBe("Ctrl+K")
    expect(UI.formatCommandShortcut("alt+enter", false)).toBe("Alt+↵")
  })

  it("builds virtualized scroll fade masks only when overflow edges exist", () => {
    expect(UI.getVirtualizedScrollFadeClassName({ top: false, bottom: false })).toBeUndefined()
    expect(UI.getVirtualizedScrollFadeClassName({ top: true, bottom: false })).toContain(
      "virtualized-scroll-fade",
    )
    expect(UI.getVirtualizedScrollFadeClassName({ top: true, bottom: true })).toContain(
      "calc(100%-var(--fade-size))",
    )
  })

  it("defines status metadata for working, needs, failed, and idle", () => {
    expect(UI.ORB_STATUS.working.label).toBe("Working")
    expect(UI.ORB_STATUS.needs.label).toBe("Needs you")
    expect(UI.ORB_STATUS.failed.label).toBe("Failed")
    expect(UI.ORB_STATUS.idle.label).toBe("Idle")
  })
})

describe("SSR smoke renders", () => {
  it("renders core UI primitives cleanly via React 19 renderToStaticMarkup", () => {
    const html = renderToStaticMarkup(
      createElement(
        "div",
        null,
        createElement(UI.Button, { variant: "primary", size: "sm" }, "Send"),
        createElement(UI.IconButton, { label: "Close", tooltip: false }, "×"),
        createElement(UI.Badge, { variant: "accent" }, "New"),
        createElement(UI.Kbd, null, "⌘K"),
        createElement(UI.Input, { placeholder: "Search" }),
        createElement(UI.Textarea, { placeholder: "Write…" }),
        createElement(UI.Checkbox, { defaultChecked: true }),
        createElement(UI.Switch, { label: "Dark mode", defaultChecked: true }),
        createElement(UI.Slider, { label: "Volume", min: 0, max: 100, defaultValue: 50 }),
        createElement(UI.SkeletonBox, { className: "h-4 w-24" }),
        createElement(UI.Empty, { title: "No threads", description: "Start a chat" }),
        createElement(UI.Orb, { status: "working", label: "Working" }),
        createElement(UI.Orb, { status: "needs" }),
        createElement(UI.Orb, { status: "failed" }),
        createElement(UI.Orb, { status: "idle" }),
        createElement(
          UI.Tabs,
          { defaultValue: "one" },
          createElement(
            UI.TabsList,
            null,
            createElement(UI.TabsTab, { value: "one" }, "One"),
            createElement(UI.TabsTab, { value: "two" }, "Two"),
          ),
          createElement(UI.TabsPanel, { value: "one" }, "Panel one"),
        ),
        createElement(
          UI.Collapsible,
          { defaultOpen: true },
          createElement(UI.CollapsibleTrigger, null, "Toggle"),
          createElement(UI.CollapsiblePanel, null, "Details"),
        ),
        createElement(
          UI.ScrollArea,
          null,
          createElement("p", null, "Scrollable body"),
        ),
        createElement(
          UI.Command,
          null,
          createElement(UI.CommandInput, { placeholder: "Type a command" }),
          createElement(
            UI.CommandList,
            null,
            createElement(UI.CommandEmpty, null, "No results"),
            createElement(
              UI.CommandGroup,
              { heading: "Actions" },
              createElement(
                UI.CommandItem,
                { value: "new-chat" },
                "New chat",
                createElement(UI.CommandShortcut, { keys: "mod+n" }),
              ),
            ),
          ),
        ),
      ),
    )

    expect(html).toContain("Send")
    expect(html).toContain('aria-label="Close"')
    expect(html).toContain('data-slot="badge"')
    expect(html).toContain('data-slot="kbd"')
    expect(html).toContain('data-slot="orb"')
    expect(html).toContain('data-status="working"')
    expect(html).toContain('data-slot="tabs-list"')
    expect(html).toContain('data-slot="collapsible-panel"')
    expect(html).toContain('data-slot="scroll-area"')
    expect(html).toContain('data-slot="command"')
    expect(html).toContain('data-slot="command-shortcut"')
  })
})
