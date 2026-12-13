import { Fragment, h } from "preact"
import { useRef } from "preact/hooks"
import {
  boolAttr,
  ce,
  dataAttr,
  mergeClass,
  pickDomProps,
  readEventBool,
  readEventDetail,
  renderTriggerChild,
  useElementEvents,
  useSyncElementProp,
  type BaseProps,
  type ComponentChildren,
  type UIElement,
} from "./_shared.js"

import type { ButtonSize, ButtonVariant } from "./actions.js"

export interface OverlayButtonProps extends BaseProps {
  readonly variant?: ButtonVariant
  readonly size?: ButtonSize
  readonly asChild?: boolean
}

const OMIT_OVERLAY_BTN = new Set(["variant", "size", "asChild"])

// ── Dialog (ui-dialog) ────────────────────────────────────────────────────────

export interface DialogProps extends BaseProps {
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly modal?: boolean
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_DIALOG = new Set(["open", "defaultOpen", "modal", "onOpenChange"])

export function Dialog(props: DialogProps): UIElement {
  const { open, defaultOpen, modal = true, onOpenChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_DIALOG)

  return ce(
    "ui-dialog",
    {
      ref,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      modal: modal ? "" : "false",
      "data-slot": "dialog",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function DialogTrigger(props: OverlayButtonProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OVERLAY_BTN)
  return ce(
    "ui-dialog-trigger",
    null,
    renderTriggerChild(
      props.children,
      {
        type: "button",
        "data-slot": "dialog-trigger",
        "data-variant": props.variant,
        "data-size": props.size,
        ...domProps,
        class: mergeClass(props),
      },
      props.asChild,
    ),
  )
}

export function DialogContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    Fragment,
    null,
    ce("ui-dialog-backdrop", { "data-slot": "dialog-backdrop" }),
    ce("ui-dialog-content", { "data-slot": "dialog-content", ...domProps, class: mergeClass(props) }, props.children),
  )
}

export function DialogHeader(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "dialog-header", ...domProps, class: mergeClass(props) }, props.children)
}

export function DialogFooter(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "dialog-footer", ...domProps, class: mergeClass(props) }, props.children)
}

export function DialogTitle(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-dialog-title", { "data-slot": "dialog-title", ...domProps, class: mergeClass(props) }, props.children)
}

export function DialogDescription(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-dialog-description", { "data-slot": "dialog-description", ...domProps, class: mergeClass(props) }, props.children)
}

export function DialogClose(props: OverlayButtonProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OVERLAY_BTN)
  return ce(
    "ui-dialog-close",
    null,
    renderTriggerChild(
      props.children,
      {
        type: "button",
        "data-slot": "dialog-close",
        "data-variant": props.variant,
        "data-size": props.size,
        ...domProps,
        class: mergeClass(props),
      },
      props.asChild,
    ),
  )
}

// ── AlertDialog (ui-alert-dialog) ─────────────────────────────────────────────

export interface AlertDialogProps extends BaseProps {
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_ALERT_DIALOG = new Set(["open", "defaultOpen", "onOpenChange"])

export function AlertDialog(props: AlertDialogProps): UIElement {
  const { open, defaultOpen, onOpenChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_ALERT_DIALOG)

  return ce(
    "ui-alert-dialog",
    {
      ref,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      "data-slot": "alert-dialog",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function AlertDialogTrigger(props: OverlayButtonProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OVERLAY_BTN)
  return ce(
    "ui-alert-dialog-trigger",
    null,
    renderTriggerChild(
      props.children,
      {
        type: "button",
        "data-slot": "alert-dialog-trigger",
        "data-variant": props.variant,
        "data-size": props.size,
        ...domProps,
        class: mergeClass(props),
      },
      props.asChild,
    ),
  )
}

export function AlertDialogContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    Fragment,
    null,
    ce("ui-alert-dialog-backdrop", { "data-slot": "alert-dialog-backdrop" }),
    ce("ui-alert-dialog-content", { "data-slot": "alert-dialog-content", ...domProps, class: mergeClass(props) }, props.children),
  )
}

export function AlertDialogHeader(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "alert-dialog-header", ...domProps, class: mergeClass(props) }, props.children)
}

export function AlertDialogFooter(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "alert-dialog-footer", ...domProps, class: mergeClass(props) }, props.children)
}

export function AlertDialogTitle(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-alert-dialog-title", { "data-slot": "alert-dialog-title", ...domProps, class: mergeClass(props) }, props.children)
}

export function AlertDialogDescription(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-alert-dialog-description", { "data-slot": "alert-dialog-description", ...domProps, class: mergeClass(props) }, props.children)
}

export interface AlertDialogActionProps extends BaseProps {
  readonly variant?: "solid" | "destructive" | "default"
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_ALERT_ACTION = new Set(["variant", "onClick"])

export function AlertDialogAction(props: AlertDialogActionProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_ALERT_ACTION)
  return ce(
    "ui-alert-dialog-close",
    null,
    h(
      "button",
      {
        type: "button",
        "data-slot": "alert-dialog-close",
        "data-variant": props.variant ?? "solid",
        onClick: props.onClick,
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}

export interface AlertDialogCancelProps extends BaseProps {
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_ALERT_CANCEL = new Set(["onClick"])

export function AlertDialogCancel(props: AlertDialogCancelProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_ALERT_CANCEL)
  return ce(
    "ui-alert-dialog-close",
    null,
    h(
      "button",
      {
        type: "button",
        "data-slot": "alert-dialog-close",
        "data-variant": "ghost",
        onClick: props.onClick,
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}

// ── Drawer & Sheet (ui-drawer) ────────────────────────────────────────────────

export type DrawerSide = "right" | "left" | "top" | "bottom"

export interface DrawerProps extends BaseProps {
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly side?: DrawerSide
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_DRAWER = new Set(["open", "defaultOpen", "side", "onOpenChange"])

export function Drawer(props: DrawerProps): UIElement {
  const { open, defaultOpen, side = "bottom", onOpenChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_DRAWER)

  return ce(
    "ui-drawer",
    {
      ref,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      side,
      "data-slot": "drawer",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function DrawerTrigger(props: OverlayButtonProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OVERLAY_BTN)
  return ce(
    "ui-drawer-trigger",
    null,
    renderTriggerChild(
      props.children,
      {
        type: "button",
        "data-slot": "drawer-trigger",
        "data-variant": props.variant,
        "data-size": props.size,
        ...domProps,
        class: mergeClass(props),
      },
      props.asChild,
    ),
  )
}

export interface DrawerContentProps extends BaseProps {
  readonly side?: DrawerSide
}

const OMIT_DRAWER_CONTENT = new Set(["side"])

export function DrawerContent(props: DrawerContentProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_DRAWER_CONTENT)
  return h(
    Fragment,
    null,
    ce("ui-drawer-backdrop", { "data-slot": "drawer-backdrop" }),
    ce(
      "ui-drawer-viewport",
      { "data-slot": "drawer-viewport" },
      ce(
        "ui-drawer-content",
        {
          "data-slot": "drawer-content",
          "data-side": props.side,
          ...domProps,
          class: mergeClass(props),
        },
        props.children,
      ),
    ),
  )
}

export function DrawerHeader(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "drawer-header", ...domProps, class: mergeClass(props) }, props.children)
}

export function DrawerFooter(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "drawer-footer", ...domProps, class: mergeClass(props) }, props.children)
}

export function DrawerTitle(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-drawer-title", { "data-slot": "drawer-title", ...domProps, class: mergeClass(props) }, props.children)
}

export function DrawerDescription(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-drawer-description", { "data-slot": "drawer-description", ...domProps, class: mergeClass(props) }, props.children)
}

export function DrawerClose(props: OverlayButtonProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OVERLAY_BTN)
  return ce(
    "ui-drawer-close",
    null,
    renderTriggerChild(
      props.children,
      {
        type: "button",
        "data-slot": "drawer-close",
        "data-variant": props.variant,
        "data-size": props.size,
        ...domProps,
        class: mergeClass(props),
      },
      props.asChild,
    ),
  )
}

// Sheet aliases backed by ui-drawer (defaults to side="right")
export function Sheet(props: DrawerProps): UIElement {
  return Drawer({ side: "right", ...props })
}

export function SheetTrigger(props: OverlayButtonProps): UIElement {
  return DrawerTrigger(props)
}

export function SheetContent(props: DrawerContentProps): UIElement {
  return DrawerContent(props)
}

export function SheetHeader(props: BaseProps): UIElement {
  return DrawerHeader(props)
}

export function SheetFooter(props: BaseProps): UIElement {
  return DrawerFooter(props)
}

export function SheetTitle(props: BaseProps): UIElement {
  return DrawerTitle(props)
}

export function SheetDescription(props: BaseProps): UIElement {
  return DrawerDescription(props)
}

export function SheetClose(props: OverlayButtonProps): UIElement {
  return DrawerClose(props)
}

// ── Popover (ui-popover) ──────────────────────────────────────────────────────

export interface PopoverProps extends BaseProps {
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_POPOVER = new Set(["open", "defaultOpen", "onOpenChange"])

export function Popover(props: PopoverProps): UIElement {
  const { open, defaultOpen, onOpenChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_POPOVER)

  return ce(
    "ui-popover",
    {
      ref,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      "data-slot": "popover",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function PopoverTrigger(props: OverlayButtonProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OVERLAY_BTN)
  return ce(
    "ui-popover-trigger",
    null,
    renderTriggerChild(
      props.children,
      {
        type: "button",
        "data-slot": "popover-trigger",
        "data-variant": props.variant,
        "data-size": props.size,
        ...domProps,
        class: mergeClass(props),
      },
      props.asChild,
    ),
  )
}

export interface PopoverContentProps extends BaseProps {
  readonly side?: "top" | "right" | "bottom" | "left"
  readonly align?: "start" | "center" | "end"
}

const OMIT_POPOVER_CONTENT = new Set(["side", "align"])

export function PopoverContent(props: PopoverContentProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_POPOVER_CONTENT)
  return ce(
    "ui-popover-content",
    {
      side: props.side,
      align: props.align,
      "data-slot": "popover-content",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function PopoverTitle(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-popover-title", { "data-slot": "popover-title", ...domProps, class: mergeClass(props) }, props.children)
}

export function PopoverDescription(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-popover-description", { "data-slot": "popover-description", ...domProps, class: mergeClass(props) }, props.children)
}

export function PopoverClose(props: OverlayButtonProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OVERLAY_BTN)
  return ce(
    "ui-popover-close",
    null,
    renderTriggerChild(
      props.children,
      {
        type: "button",
        "data-slot": "popover-close",
        "data-variant": props.variant,
        "data-size": props.size,
        ...domProps,
        class: mergeClass(props),
      },
      props.asChild,
    ),
  )
}

// ── HoverCard (ui-hover-card) ─────────────────────────────────────────────────

export interface HoverCardProps extends BaseProps {
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly openDelay?: number
  readonly closeDelay?: number
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_HOVER_CARD = new Set(["open", "defaultOpen", "openDelay", "closeDelay", "onOpenChange"])

export function HoverCard(props: HoverCardProps): UIElement {
  const { open, defaultOpen, openDelay, closeDelay, onOpenChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_HOVER_CARD)

  return ce(
    "ui-hover-card",
    {
      ref,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      delay: openDelay !== undefined ? String(openDelay) : undefined,
      "close-delay": closeDelay !== undefined ? String(closeDelay) : undefined,
      "data-slot": "hover-card",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function HoverCardTrigger(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-hover-card-trigger", { "data-slot": "hover-card-trigger", ...domProps, class: mergeClass(props) }, props.children)
}

export function HoverCardContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-hover-card-content", { "data-slot": "hover-card-content", ...domProps, class: mergeClass(props) }, props.children)
}

// ── Tooltip (ui-tooltip) ──────────────────────────────────────────────────────

export interface TooltipProviderProps {
  readonly delayDuration?: number
  readonly children?: ComponentChildren
}

export function TooltipProvider(props: TooltipProviderProps): UIElement {
  return h(Fragment, null, props.children)
}

export interface TooltipProps extends BaseProps {
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly delay?: number
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_TOOLTIP = new Set(["open", "defaultOpen", "delay", "onOpenChange"])

export function Tooltip(props: TooltipProps): UIElement {
  const { open, defaultOpen, delay, onOpenChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TOOLTIP)

  return ce(
    "ui-tooltip",
    {
      ref,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      delay: delay !== undefined ? String(delay) : undefined,
      "data-slot": "tooltip",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function TooltipTrigger(props: OverlayButtonProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OVERLAY_BTN)
  return ce(
    "ui-tooltip-trigger",
    null,
    renderTriggerChild(
      props.children,
      {
        type: "button",
        "data-slot": "tooltip-trigger",
        "data-variant": props.variant,
        "data-size": props.size,
        ...domProps,
        class: mergeClass(props),
      },
      props.asChild,
    ),
  )
}

export interface TooltipContentProps extends BaseProps {
  readonly side?: "top" | "right" | "bottom" | "left"
}

const OMIT_TOOLTIP_CONTENT = new Set(["side"])

export function TooltipContent(props: TooltipContentProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TOOLTIP_CONTENT)
  return ce(
    "ui-tooltip-content",
    {
      side: props.side,
      "data-slot": "tooltip-content",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

// ── DropdownMenu & ContextMenu (ui-menu) ──────────────────────────────────────

export interface MenuProps extends BaseProps {
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_MENU = new Set(["open", "defaultOpen", "onOpenChange"])

export function DropdownMenu(props: MenuProps): UIElement {
  const { open, defaultOpen, onOpenChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "open", open)
  useElementEvents(ref, {
    openchange: onOpenChange ? (e) => onOpenChange(readEventBool(e, "open")) : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_MENU)

  return ce(
    "ui-menu",
    {
      ref,
      open: boolAttr(open),
      "default-open": boolAttr(defaultOpen),
      "data-slot": "menu",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function DropdownMenuTrigger(props: OverlayButtonProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_OVERLAY_BTN)
  return ce(
    "ui-menu-trigger",
    null,
    renderTriggerChild(
      props.children,
      {
        type: "button",
        "data-slot": "menu-trigger",
        "data-variant": props.variant,
        "data-size": props.size,
        ...domProps,
        class: mergeClass(props),
      },
      props.asChild,
    ),
  )
}

export function DropdownMenuContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-menu-content", { "data-slot": "menu-content", ...domProps, class: mergeClass(props) }, props.children)
}

export function DropdownMenuGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-menu-group", { "data-slot": "menu-group", ...domProps, class: mergeClass(props) }, props.children)
}

export function DropdownMenuLabel(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-menu-group-label", { "data-slot": "menu-group-label", ...domProps, class: mergeClass(props) }, props.children)
}

export interface MenuItemProps extends BaseProps {
  readonly value?: string
  readonly disabled?: boolean
  readonly destructive?: boolean
  readonly onSelect?: () => void
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_MENU_ITEM = new Set(["value", "disabled", "destructive", "onSelect", "onClick"])

export function DropdownMenuItem(props: MenuItemProps): UIElement {
  const ref = useRef<HTMLElement | null>(null)
  useElementEvents(ref, {
    select: props.onSelect ? () => props.onSelect!() : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_MENU_ITEM)
  return ce(
    "ui-menu-item",
    {
      ref,
      value: props.value,
      disabled: boolAttr(props.disabled),
      "data-slot": "menu-item",
      "data-destructive": dataAttr(props.destructive),
      onClick: props.onClick,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface MenuCheckboxItemProps extends BaseProps {
  readonly checked?: boolean
  readonly defaultChecked?: boolean
  readonly disabled?: boolean
  readonly onCheckedChange?: (checked: boolean) => void
}

const OMIT_MENU_CHECKBOX = new Set(["checked", "defaultChecked", "disabled", "onCheckedChange"])

export function DropdownMenuCheckboxItem(props: MenuCheckboxItemProps): UIElement {
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "checked", props.checked)
  useElementEvents(ref, {
    checkedchange: props.onCheckedChange
      ? (e) => props.onCheckedChange!(readEventBool(e, "checked"))
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_MENU_CHECKBOX)
  return ce(
    "ui-menu-checkbox-item",
    {
      ref,
      checked: boolAttr(props.checked),
      "default-checked": boolAttr(props.defaultChecked),
      disabled: boolAttr(props.disabled),
      "data-slot": "menu-checkbox-item",
      ...domProps,
      class: mergeClass(props),
    },
    ce("ui-menu-item-indicator", { "data-slot": "menu-item-indicator" }),
    props.children,
  )
}

export interface MenuRadioGroupProps extends BaseProps {
  readonly value?: string
  readonly defaultValue?: string
  readonly onValueChange?: (value: string) => void
}

const OMIT_MENU_RADIO_GROUP = new Set(["value", "defaultValue", "onValueChange"])

export function DropdownMenuRadioGroup(props: MenuRadioGroupProps): UIElement {
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", props.value)
  useElementEvents(ref, {
    valuechange: props.onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          if (typeof detail["value"] === "string") props.onValueChange!(detail["value"])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_MENU_RADIO_GROUP)
  return ce(
    "ui-menu-radio-group",
    {
      ref,
      value: props.value,
      "default-value": props.defaultValue,
      "data-slot": "menu-radio-group",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface MenuRadioItemProps extends BaseProps {
  readonly value: string
  readonly disabled?: boolean
}

const OMIT_MENU_RADIO_ITEM = new Set(["value", "disabled"])

export function DropdownMenuRadioItem(props: MenuRadioItemProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_MENU_RADIO_ITEM)
  return ce(
    "ui-menu-radio-item",
    {
      value: props.value,
      disabled: boolAttr(props.disabled),
      "data-slot": "menu-radio-item",
      ...domProps,
      class: mergeClass(props),
    },
    ce("ui-menu-item-indicator", { "data-slot": "menu-item-indicator" }),
    props.children,
  )
}

export function DropdownMenuSeparator(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-menu-separator", { "data-slot": "menu-separator", ...domProps, class: mergeClass(props) })
}

export function DropdownMenuShortcut(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-menu-shortcut", { "data-slot": "menu-shortcut", ...domProps, class: mergeClass(props) }, props.children)
}

export function DropdownMenuSub(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-menu-sub", { "data-slot": "menu-sub", ...domProps, class: mergeClass(props) }, props.children)
}

export function DropdownMenuSubTrigger(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-menu-sub-trigger", { "data-slot": "menu-item", ...domProps, class: mergeClass(props) }, props.children)
}

export function DropdownMenuSubContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-menu-sub-content", { "data-slot": "menu-content", ...domProps, class: mergeClass(props) }, props.children)
}

// ContextMenu shares ui-menu with ui-menu-context-trigger
export function ContextMenu(props: MenuProps): UIElement {
  return DropdownMenu(props)
}

export function ContextMenuTrigger(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-menu-context-trigger",
    { "data-slot": "menu-context-trigger", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

export const ContextMenuContent = DropdownMenuContent
export const ContextMenuItem = DropdownMenuItem
export const ContextMenuCheckboxItem = DropdownMenuCheckboxItem
export const ContextMenuRadioGroup = DropdownMenuRadioGroup
export const ContextMenuRadioItem = DropdownMenuRadioItem
export const ContextMenuLabel = DropdownMenuLabel
export const ContextMenuSeparator = DropdownMenuSeparator
export const ContextMenuShortcut = DropdownMenuShortcut
export const ContextMenuSub = DropdownMenuSub
export const ContextMenuSubTrigger = DropdownMenuSubTrigger
export const ContextMenuSubContent = DropdownMenuSubContent
