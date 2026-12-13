import { ArrowLeft01Icon, ArrowRight01Icon, MoreHorizontalIcon } from "@hugeicons/core-free-icons"
import { h } from "preact"
import { useRef } from "preact/hooks"
import {
  ce,
  dataAttr,
  mergeClass,
  pickDomProps,
  readEventDetail,
  useElementEvents,
  useSyncElementProp,
  type BaseProps,
  type UIElement,
} from "./_shared.js"
import { Icon } from "./icon.js"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
  type MenuProps,
} from "./overlays.js"

// ── Breadcrumb ────────────────────────────────────────────────────────────────

export function Breadcrumb(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "nav",
    {
      "aria-label": props["aria-label"] ?? "Breadcrumb",
      "data-slot": "breadcrumb",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function BreadcrumbList(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("ol", { "data-slot": "breadcrumb-list", ...domProps, class: mergeClass(props) }, props.children)
}

export function BreadcrumbItem(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("li", { "data-slot": "breadcrumb-item", ...domProps, class: mergeClass(props) }, props.children)
}

export interface BreadcrumbLinkProps extends BaseProps {
  readonly href?: string
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_BREADCRUMB_LINK = new Set(["href", "onClick"])

export function BreadcrumbLink(props: BreadcrumbLinkProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_BREADCRUMB_LINK)
  return h(
    "a",
    {
      href: props.href,
      onClick: props.onClick,
      "data-slot": "breadcrumb-link",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function BreadcrumbPage(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "span",
    {
      role: "link",
      "aria-disabled": "true",
      "aria-current": "page",
      "data-slot": "breadcrumb-page",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function BreadcrumbSeparator(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "li",
    {
      role: "presentation",
      "aria-hidden": "true",
      "data-slot": "breadcrumb-separator",
      ...domProps,
      class: mergeClass(props),
    },
    props.children ?? h(Icon, { icon: ArrowRight01Icon, size: 12 }),
  )
}

export function BreadcrumbEllipsis(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "span",
    {
      role: "presentation",
      "aria-hidden": "true",
      "data-slot": "breadcrumb-ellipsis",
      ...domProps,
      class: mergeClass(props),
    },
    props.children ?? h(Icon, { icon: MoreHorizontalIcon, size: 14 }),
  )
}

// ── Menubar (ui-menubar + ui-menu) ────────────────────────────────────────────

export function Menubar(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-menubar", { "data-slot": "menubar", ...domProps, class: mergeClass(props) }, props.children)
}

export function MenubarMenu(props: MenuProps): UIElement {
  return DropdownMenu(props)
}

export function MenubarTrigger(props: BaseProps): UIElement {
  return DropdownMenuTrigger(props)
}

export const MenubarContent = DropdownMenuContent
export const MenubarItem = DropdownMenuItem
export const MenubarSeparator = DropdownMenuSeparator
export const MenubarShortcut = DropdownMenuShortcut
export const MenubarCheckboxItem = DropdownMenuCheckboxItem
export const MenubarRadioGroup = DropdownMenuRadioGroup
export const MenubarRadioItem = DropdownMenuRadioItem

// ── NavigationMenu (ui-navigation-menu) ───────────────────────────────────────

export interface NavigationMenuProps extends BaseProps {
  readonly orientation?: "horizontal" | "vertical"
  readonly value?: string
  readonly defaultValue?: string
  readonly onValueChange?: (value: string) => void
}

const OMIT_NAV_MENU = new Set(["orientation", "value", "defaultValue", "onValueChange"])

export function NavigationMenu(props: NavigationMenuProps): UIElement {
  const { orientation = "horizontal", value, defaultValue, onValueChange } = props
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "value", value)
  useElementEvents(ref, {
    valuechange: onValueChange
      ? (e) => {
          const detail = readEventDetail(e)
          if (typeof detail["value"] === "string") onValueChange(detail["value"])
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_NAV_MENU)

  return ce(
    "ui-navigation-menu",
    {
      ref,
      orientation,
      value,
      "default-value": defaultValue,
      "data-slot": "navigation-menu",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function NavigationMenuList(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-navigation-menu-list", { "data-slot": "navigation-menu-list", ...domProps, class: mergeClass(props) }, props.children)
}

export interface NavigationMenuItemProps extends BaseProps {
  readonly value?: string
}

const OMIT_NAV_ITEM = new Set(["value"])

export function NavigationMenuItem(props: NavigationMenuItemProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_NAV_ITEM)
  return ce(
    "ui-navigation-menu-item",
    { value: props.value, "data-slot": "navigation-menu-item", ...domProps, class: mergeClass(props) },
    props.children,
  )
}

export function NavigationMenuTrigger(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-navigation-menu-trigger",
    null,
    h("button", { type: "button", "data-slot": "navigation-menu-trigger", ...domProps, class: mergeClass(props) }, props.children),
  )
}

export function NavigationMenuContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-navigation-menu-content", { "data-slot": "navigation-menu-content", ...domProps, class: mergeClass(props) }, props.children)
}

export interface NavigationMenuLinkProps extends BaseProps {
  readonly href?: string
  readonly active?: boolean
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_NAV_LINK = new Set(["href", "active", "onClick"])

export function NavigationMenuLink(props: NavigationMenuLinkProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_NAV_LINK)
  return ce(
    "ui-navigation-menu-link",
    null,
    h(
      "a",
      {
        href: props.href,
        "aria-current": props.active ? "page" : props["aria-current"],
        "data-slot": "navigation-menu-link",
        "data-active": dataAttr(props.active),
        onClick: props.onClick,
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}

export function NavigationMenuViewport(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-navigation-menu-viewport", { "data-slot": "navigation-menu-viewport", ...domProps, class: mergeClass(props) }, props.children)
}

// ── Pagination (ui-pagination) ────────────────────────────────────────────────

export interface PaginationProps extends BaseProps {
  readonly page?: number
  readonly defaultPage?: number
  readonly count?: number
  readonly totalPages?: number
  readonly onPageChange?: (page: number) => void
}

const OMIT_PAGINATION = new Set(["page", "defaultPage", "count", "totalPages", "onPageChange"])

export function Pagination(props: PaginationProps): UIElement {
  const { page, defaultPage, count, totalPages, onPageChange } = props
  const total = totalPages ?? count
  const ref = useRef<HTMLElement | null>(null)
  useSyncElementProp(ref, "page", page)
  useElementEvents(ref, {
    pagechange: onPageChange
      ? (e) => {
          const detail = readEventDetail(e)
          const next = detail["page"] ?? detail["value"]
          if (typeof next === "number") onPageChange(next)
        }
      : undefined,
  })
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_PAGINATION)

  return ce(
    "ui-pagination",
    {
      ref,
      page: page !== undefined ? String(page) : undefined,
      "default-page": defaultPage !== undefined ? String(defaultPage) : undefined,
      "page-count": total !== undefined ? String(total) : undefined,
      "aria-label": props["aria-label"] ?? "Pagination",
      "data-slot": "pagination",
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export function PaginationContent(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-pagination-list", { "data-slot": "pagination-list", ...domProps, class: mergeClass(props) }, props.children)
}

export function PaginationItem(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce("ui-pagination-item", { "data-slot": "pagination-item", ...domProps, class: mergeClass(props) }, props.children)
}

export interface PaginationLinkProps extends BaseProps {
  readonly page?: number
  readonly isActive?: boolean
  readonly disabled?: boolean
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_PAG_LINK = new Set(["page", "isActive", "disabled", "onClick"])

export function PaginationLink(props: PaginationLinkProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_PAG_LINK)
  return ce(
    "ui-pagination-link",
    { page: props.page !== undefined ? String(props.page) : undefined },
    h(
      "button",
      {
        type: "button",
        disabled: Boolean(props.disabled),
        "aria-current": props.isActive ? "page" : props["aria-current"],
        "data-slot": "pagination-link",
        "data-active": dataAttr(props.isActive),
        onClick: props.onClick,
        ...domProps,
        class: mergeClass(props),
      },
      props.children,
    ),
  )
}

export interface PaginationNavProps extends BaseProps {
  readonly disabled?: boolean
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_PAG_NAV = new Set(["disabled", "onClick"])

export function PaginationPrevious(props: PaginationNavProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_PAG_NAV)
  return ce(
    "ui-pagination-previous",
    null,
    h(
      "button",
      {
        type: "button",
        disabled: Boolean(props.disabled),
        "aria-label": props["aria-label"] ?? "Previous page",
        "data-slot": "pagination-previous",
        onClick: props.onClick,
        ...domProps,
        class: mergeClass(props),
      },
      props.children ?? [h(Icon, { key: "i", icon: ArrowLeft01Icon, size: 14 }), h("span", { key: "t" }, "Previous")],
    ),
  )
}

export function PaginationNext(props: PaginationNavProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_PAG_NAV)
  return ce(
    "ui-pagination-next",
    null,
    h(
      "button",
      {
        type: "button",
        disabled: Boolean(props.disabled),
        "aria-label": props["aria-label"] ?? "Next page",
        "data-slot": "pagination-next",
        onClick: props.onClick,
        ...domProps,
        class: mergeClass(props),
      },
      props.children ?? [h("span", { key: "t" }, "Next"), h(Icon, { key: "i", icon: ArrowRight01Icon, size: 14 })],
    ),
  )
}

export function PaginationEllipsis(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return ce(
    "ui-pagination-ellipsis",
    { "aria-hidden": "true", "data-slot": "pagination-ellipsis", ...domProps, class: mergeClass(props) },
    props.children ?? h(Icon, { icon: MoreHorizontalIcon, size: 14 }),
  )
}
