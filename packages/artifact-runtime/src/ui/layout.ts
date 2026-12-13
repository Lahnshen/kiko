import { SidebarLeftIcon } from "@hugeicons/core-free-icons"
import { createContext, h } from "preact"
import { useContext } from "preact/hooks"
import {
  ce,
  dataAttr,
  mergeClass,
  pickDomProps,
  useControllableState,
  type BaseProps,
  type ComponentChildren,
  type UIElement,
} from "./_shared.js"
import { Icon } from "./icon.js"

// ── AspectRatio ───────────────────────────────────────────────────────────────

export interface AspectRatioProps extends BaseProps {
  readonly ratio?: number
}

const OMIT_ASPECT_RATIO = new Set(["ratio"])

export function AspectRatio(props: AspectRatioProps): UIElement {
  const ratio = props.ratio ?? 16 / 9
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_ASPECT_RATIO)
  const mergedStyle =
    typeof props.style === "string"
      ? `aspect-ratio: ${ratio}; ${props.style}`
      : { aspectRatio: String(ratio), ...props.style }

  return h(
    "div",
    {
      "data-slot": "aspect-ratio",
      ...domProps,
      style: mergedStyle,
      class: mergeClass(props),
    },
    props.children,
  )
}

// ── Avatar ────────────────────────────────────────────────────────────────────

export interface AvatarProps extends BaseProps {
  readonly size?: "sm" | "default" | "lg"
  readonly shape?: "circle" | "square"
}

const OMIT_AVATAR = new Set(["size", "shape"])

export function Avatar(props: AvatarProps): UIElement {
  const { size = "default", shape = "circle" } = props
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_AVATAR)
  return ce(
    "ui-avatar",
    {
      "data-slot": "avatar",
      "data-size": size,
      "data-shape": shape,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface AvatarImageProps extends BaseProps {
  readonly src?: string
  readonly alt?: string
  readonly loading?: "eager" | "lazy"
}

const OMIT_AVATAR_IMAGE = new Set(["src", "alt", "loading"])

export function AvatarImage(props: AvatarImageProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_AVATAR_IMAGE)
  return h("img", {
    src: props.src,
    alt: props.alt ?? "",
    loading: props.loading,
    "data-slot": "avatar-image",
    ...domProps,
    class: mergeClass(props),
  })
}

export interface AvatarFallbackProps extends BaseProps {
  readonly delayMs?: number
}

const OMIT_AVATAR_FALLBACK = new Set(["delayMs"])

export function AvatarFallback(props: AvatarFallbackProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_AVATAR_FALLBACK)
  return ce(
    "ui-avatar-fallback",
    {
      delay: props.delayMs !== undefined ? String(props.delayMs) : undefined,
      "data-slot": "avatar-fallback",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function AvatarGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "div",
    {
      "data-slot": "avatar-group",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface AvatarBadgeProps extends BaseProps {
  readonly tone?: "neutral" | "success" | "warning" | "danger" | "info"
}

const OMIT_AVATAR_BADGE = new Set(["tone"])

export function AvatarBadge(props: AvatarBadgeProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_AVATAR_BADGE)
  return h(
    "span",
    {
      "data-slot": "avatar-badge",
      "data-tone": props.tone ?? "neutral",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

// ── Card ──────────────────────────────────────────────────────────────────────

export function Card(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "card", ...domProps, class: mergeClass(props) }, props.children)
}

export function CardHeader(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "card-header", ...domProps, class: mergeClass(props) }, props.children)
}

export function CardTitle(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("h3", { "data-slot": "card-title", ...domProps, class: mergeClass(props) }, props.children)
}

export function CardDescription(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("p", { "data-slot": "card-description", ...domProps, class: mergeClass(props) }, props.children)
}

export function CardAction(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "card-action", ...domProps, class: mergeClass(props) }, props.children)
}

export function CardContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "card-content", ...domProps, class: mergeClass(props) }, props.children)
}

export function CardFooter(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "card-footer", ...domProps, class: mergeClass(props) }, props.children)
}

// ── Direction ─────────────────────────────────────────────────────────────────

export type Direction = "ltr" | "rtl"

const DirectionContext = createContext<Direction>("ltr")

export interface DirectionProviderProps {
  readonly dir: Direction
  readonly children?: ComponentChildren
}

export function DirectionProvider(props: DirectionProviderProps): UIElement {
  return h(
    DirectionContext.Provider,
    { value: props.dir },
    h("div", { dir: props.dir, "data-slot": "direction-provider", "data-dir": props.dir }, props.children),
  )
}

export function useDirection(): Direction {
  return useContext(DirectionContext)
}

// ── Item ──────────────────────────────────────────────────────────────────────

export interface ItemProps extends BaseProps {
  readonly interactive?: boolean
  readonly selected?: boolean
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_ITEM = new Set(["interactive", "selected", "onClick"])

export function Item(props: ItemProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_ITEM)
  return h(
    "div",
    {
      "data-slot": "item",
      "data-interactive": dataAttr(props.interactive ?? Boolean(props.onClick)),
      "data-selected": dataAttr(props.selected),
      onClick: props.onClick,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function ItemGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { role: props.role ?? "list", "data-slot": "item-group", ...domProps, class: mergeClass(props) }, props.children)
}

export function ItemMedia(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "item-media", ...domProps, class: mergeClass(props) }, props.children)
}

export function ItemContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "item-content", ...domProps, class: mergeClass(props) }, props.children)
}

export function ItemTitle(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "item-title", ...domProps, class: mergeClass(props) }, props.children)
}

export function ItemDescription(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("p", { "data-slot": "item-description", ...domProps, class: mergeClass(props) }, props.children)
}

export function ItemActions(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "item-actions", ...domProps, class: mergeClass(props) }, props.children)
}

export function ItemFooter(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "item-footer", ...domProps, class: mergeClass(props) }, props.children)
}

export function ItemSeparator(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { role: "separator", "data-slot": "item-separator", ...domProps, class: mergeClass(props) })
}

// ── Resizable ─────────────────────────────────────────────────────────────────

export interface ResizablePanelGroupProps extends BaseProps {
  readonly direction?: "horizontal" | "vertical"
  readonly orientation?: "horizontal" | "vertical"
}

const OMIT_RESIZABLE = new Set(["direction", "orientation"])

export function ResizablePanelGroup(props: ResizablePanelGroupProps): UIElement {
  const orientation = props.orientation ?? props.direction ?? "horizontal"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_RESIZABLE)
  return ce(
    "ui-resizable",
    {
      orientation,
      "data-slot": "resizable",
      "data-orientation": orientation,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface ResizablePanelProps extends BaseProps {
  readonly defaultSize?: number
  readonly minSize?: number
  readonly maxSize?: number
}

const OMIT_RESIZABLE_PANEL = new Set(["defaultSize", "minSize", "maxSize"])

export function ResizablePanel(props: ResizablePanelProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_RESIZABLE_PANEL)
  return ce(
    "ui-resizable-panel",
    {
      "default-size": props.defaultSize !== undefined ? String(props.defaultSize) : undefined,
      "min-size": props.minSize !== undefined ? String(props.minSize) : undefined,
      "max-size": props.maxSize !== undefined ? String(props.maxSize) : undefined,
      "data-slot": "resizable-panel",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface ResizableHandleProps extends BaseProps {
  readonly withHandle?: boolean
}

const OMIT_RESIZABLE_HANDLE = new Set(["withHandle"])

export function ResizableHandle(props: ResizableHandleProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_RESIZABLE_HANDLE)
  return ce(
    "ui-resizable-handle",
    {
      "data-slot": "resizable-handle",
      "data-with-handle": dataAttr(props.withHandle),
      ...domProps,
      class: mergeClass(props),
    },
    props.withHandle ? h("span", { "data-slot": "resizable-handle-grip", "aria-hidden": "true" }) : null,
    props.children,
  )
}

// ── ScrollArea ────────────────────────────────────────────────────────────────

export interface ScrollAreaProps extends BaseProps {
  readonly orientation?: "vertical" | "horizontal" | "both"
}

const OMIT_SCROLL_AREA = new Set(["orientation"])

export function ScrollArea(props: ScrollAreaProps): UIElement {
  const orientation = props.orientation ?? "vertical"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SCROLL_AREA)
  return ce(
    "ui-scroll-area",
    {
      "data-slot": "scroll-area",
      ...domProps,
      class: mergeClass(props),
    },
    ce(
      "ui-scroll-area-viewport",
      { "data-slot": "scroll-area-viewport" },
      ce("ui-scroll-area-content", { "data-slot": "scroll-area-content" }, props.children),
    ),
    orientation === "vertical" || orientation === "both" ? ScrollBar({ orientation: "vertical" }) : null,
    orientation === "horizontal" || orientation === "both" ? ScrollBar({ orientation: "horizontal" }) : null,
  )
}

export interface ScrollBarProps extends BaseProps {
  readonly orientation?: "vertical" | "horizontal"
}

const OMIT_SCROLL_BAR = new Set(["orientation"])

export function ScrollBar(props: ScrollBarProps): UIElement {
  const orientation = props.orientation ?? "vertical"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SCROLL_BAR)
  return ce(
    "ui-scroll-area-scrollbar",
    {
      orientation,
      "data-slot": "scroll-area-scrollbar",
      "data-orientation": orientation,
      ...domProps,
      class: mergeClass(props),
    },
    ce("ui-scroll-area-thumb", { "data-slot": "scroll-area-thumb" }),
  )
}

// ── Sidebar ───────────────────────────────────────────────────────────────────

export interface SidebarContextValue {
  readonly open: boolean
  readonly state: "expanded" | "collapsed"
  readonly setOpen: (open: boolean) => void
  readonly toggleSidebar: () => void
}

const SidebarContext = createContext<SidebarContextValue | null>(null)

export interface SidebarProviderProps extends BaseProps {
  readonly open?: boolean
  readonly defaultOpen?: boolean
  readonly onOpenChange?: (open: boolean) => void
}

const OMIT_SIDEBAR_PROVIDER = new Set(["open", "defaultOpen", "onOpenChange"])

export function SidebarProvider(props: SidebarProviderProps): UIElement {
  const [open, setOpen] = useControllableState<boolean>({
    value: props.open,
    defaultValue: props.defaultOpen ?? true,
    onChange: props.onOpenChange,
  })
  const state = open ? "expanded" : "collapsed"
  const value: SidebarContextValue = {
    open,
    state,
    setOpen,
    toggleSidebar: () => setOpen(!open),
  }
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SIDEBAR_PROVIDER)
  return h(
    SidebarContext.Provider,
    { value },
    h(
      "div",
      {
        "data-slot": "sidebar-wrapper",
        "data-state": state,
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}

export function useSidebar(): SidebarContextValue {
  const ctx = useContext(SidebarContext)
  if (!ctx) {
    throw new Error("useSidebar must be used within a SidebarProvider")
  }
  return ctx
}

export interface SidebarProps extends BaseProps {
  readonly side?: "left" | "right"
  readonly collapsible?: "offcanvas" | "icon" | "none"
}

const OMIT_SIDEBAR = new Set(["side", "collapsible"])

export function Sidebar(props: SidebarProps): UIElement {
  const ctx = useContext(SidebarContext)
  const state = ctx ? ctx.state : "expanded"
  const side = props.side ?? "left"
  const collapsible = props.collapsible ?? "offcanvas"
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SIDEBAR)
  return h(
    "aside",
    {
      "data-slot": "sidebar",
      "data-state": state,
      "data-side": side,
      "data-collapsible": state === "collapsed" ? collapsible : "",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function SidebarHeader(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "sidebar-header", ...domProps, class: mergeClass(props) }, props.children)
}

export function SidebarContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "sidebar-content", ...domProps, class: mergeClass(props) }, props.children)
}

export function SidebarFooter(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "sidebar-footer", ...domProps, class: mergeClass(props) }, props.children)
}

export function SidebarGroup(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "sidebar-group", ...domProps, class: mergeClass(props) }, props.children)
}

export function SidebarGroupLabel(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("div", { "data-slot": "sidebar-group-label", ...domProps, class: mergeClass(props) }, props.children)
}

export function SidebarMenu(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("ul", { "data-slot": "sidebar-menu", ...domProps, class: mergeClass(props) }, props.children)
}

export function SidebarMenuItem(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("li", { "data-slot": "sidebar-menu-item", ...domProps, class: mergeClass(props) }, props.children)
}

export interface SidebarMenuButtonProps extends BaseProps {
  readonly isActive?: boolean
  readonly disabled?: boolean
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_SIDEBAR_BTN = new Set(["isActive", "disabled", "onClick"])

export function SidebarMenuButton(props: SidebarMenuButtonProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SIDEBAR_BTN)
  return h(
    "button",
    {
      type: "button",
      disabled: Boolean(props.disabled),
      "data-slot": "sidebar-menu-button",
      "data-active": dataAttr(props.isActive),
      "aria-current": props.isActive ? "page" : props["aria-current"],
      onClick: props.onClick,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface SidebarTriggerProps extends BaseProps {
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_SIDEBAR_TRIGGER = new Set(["onClick"])

export function SidebarTrigger(props: SidebarTriggerProps): UIElement {
  const ctx = useContext(SidebarContext)
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_SIDEBAR_TRIGGER)
  return h(
    "button",
    {
      type: "button",
      "data-slot": "sidebar-trigger",
      "aria-label": props["aria-label"] ?? "Toggle sidebar",
      "aria-expanded": ctx ? (ctx.open ? "true" : "false") : undefined,
      onClick: (event: MouseEvent) => {
        props.onClick?.(event)
        ctx?.toggleSidebar()
      },
      ...domProps,
      class: mergeClass(props),
    },
    props.children ?? h(Icon, { icon: SidebarLeftIcon, size: 16 }),
  )
}

export function SidebarInset(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("main", { "data-slot": "sidebar-inset", ...domProps, class: mergeClass(props) }, props.children)
}
