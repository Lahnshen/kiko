import { ArrowRight01Icon, Tick02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import type { ComponentProps, HTMLAttributes, ReactNode } from "react"
import { Menu as BaseMenu } from "@base-ui/react/menu"
import { cn } from "~/lib/utils"

export const Menu = BaseMenu.Root
export type MenuProps = ComponentProps<typeof BaseMenu.Root>

export const MenuTrigger = BaseMenu.Trigger
export type MenuTriggerProps = ComponentProps<typeof BaseMenu.Trigger>

export const MenuGroup = BaseMenu.Group
export type MenuGroupProps = ComponentProps<typeof BaseMenu.Group>

export const MenuSubmenu = BaseMenu.SubmenuRoot
export const MenuRadioGroup = BaseMenu.RadioGroup

export const menuPopupClass =
  "relative flex min-w-[min(10rem,calc(100vw-2rem))] max-w-[min(320px,calc(100vw-2rem))] origin-(--transform-origin) flex-col rounded-[var(--yk-radius-modal)] border-0 bg-overlay p-1 text-footnote font-normal text-primary shadow-overlay outline-none focus:outline-none select-none [-webkit-app-region:no-drag] transition-[opacity,transform] duration-fast ease-out data-starting-style:opacity-0 data-starting-style:scale-98 data-ending-style:opacity-0 data-ending-style:scale-98 data-ending-style:pointer-events-none data-closed:pointer-events-none"

export const menuViewportClass =
  "max-h-(--available-height) w-full overflow-x-hidden overflow-y-auto rounded-[inherit] tk-scroll"

export const menuItemClass =
  "flex min-h-[30px] pointer-coarse:min-h-9 w-full cursor-pointer select-none items-center gap-2 rounded-[var(--yk-radius-card)] px-[9px] py-1 text-footnote font-control text-primary outline-none data-[highlighted]:bg-[var(--yk-menu-hover)] data-[popup-open]:bg-[var(--yk-menu-hover)] data-[selected]:bg-[var(--yk-menu-selected)] data-[disabled]:pointer-events-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40 data-[variant=danger]:font-medium data-[variant=destructive]:font-medium data-inset:ps-8 [&>svg]:pointer-events-none [&>svg]:shrink-0 [&>svg:not([class*='size-'])]:size-3.5 [&>svg:not([class*='text-'])]:text-secondary"

export function MenuRadioItem({
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof BaseMenu.RadioItem>, "className"> & { className?: string }) {
  return (
    <BaseMenu.RadioItem
      data-slot="menu-radio-item"
      className={cn(
        "flex min-h-[30px] pointer-coarse:min-h-9 w-full cursor-pointer select-none items-center gap-2 rounded-[var(--yk-radius-card)] px-[9px] py-1 text-footnote font-control text-primary outline-none data-[checked]:bg-[var(--yk-menu-selected)] data-[highlighted]:bg-[var(--yk-menu-hover)] data-[disabled]:pointer-events-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        className,
      )}
      {...props}
    >
      <span className="min-w-0 flex-1">{children}</span>
      <span aria-hidden="true" className="ms-auto flex w-4 shrink-0 items-center justify-center">
        <BaseMenu.RadioItemIndicator className="flex shrink-0 items-center text-accent">
          <AppIcon icon={Tick02Icon} className="size-3.5" />
        </BaseMenu.RadioItemIndicator>
      </span>
    </BaseMenu.RadioItem>
  )
}

export function MenuSubmenuTrigger({
  className,
  children,
  ...props
}: Omit<ComponentProps<typeof BaseMenu.SubmenuTrigger>, "className"> & { className?: string }) {
  return (
    <BaseMenu.SubmenuTrigger
      data-slot="menu-sub-trigger"
      className={cn(menuItemClass, className)}
      {...props}
    >
      {children}
      <AppIcon icon={ArrowRight01Icon} className="-me-0.5 ms-auto size-3.5 opacity-80" />
    </BaseMenu.SubmenuTrigger>
  )
}

export interface MenuContentProps
  extends Omit<ComponentProps<typeof BaseMenu.Popup>, "className" | "children"> {
  side?: ComponentProps<typeof BaseMenu.Positioner>["side"]
  align?: ComponentProps<typeof BaseMenu.Positioner>["align"]
  sideOffset?: number
  alignOffset?: number
  width?: "default" | "content"
  className?: string
  viewportClassName?: string
  positionerClassName?: string
  children?: ReactNode
}

export function MenuContent({
  side = "bottom",
  align = "start",
  sideOffset = 4,
  alignOffset = 0,
  width = "default",
  className,
  viewportClassName,
  positionerClassName,
  children,
  ...props
}: MenuContentProps) {
  return (
    <BaseMenu.Portal>
      <BaseMenu.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        className={cn("z-[130] outline-none", positionerClassName)}
      >
        <BaseMenu.Popup
          data-slot="menu-content"
          className={cn(
            menuPopupClass,
            width === "content" && "w-max min-w-0",
            className,
          )}
          {...props}
        >
          <div data-slot="menu-viewport" className={cn(menuViewportClass, viewportClassName)}>
            {children}
          </div>
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  )
}

export { MenuContent as MenuPopup }

export interface MenuItemProps extends Omit<ComponentProps<typeof BaseMenu.Item>, "className"> {
  inset?: boolean
  variant?: "default" | "danger" | "destructive"
  destructive?: boolean
  density?: "default" | "touch"
  className?: string
}

export function MenuItem({
  inset,
  variant = "default",
  destructive = false,
  density = "default",
  className,
  ...props
}: MenuItemProps) {
  const resolvedVariant = destructive ? "destructive" : variant
  return (
    <BaseMenu.Item
      data-slot="menu-item"
      data-inset={inset ? "" : undefined}
      data-variant={resolvedVariant}
      data-density={density}
      className={cn(menuItemClass, density === "touch" && "min-h-10", className)}
      {...props}
    />
  )
}

export type MenuSeparatorProps = Omit<ComponentProps<typeof BaseMenu.Separator>, "className"> & {
  className?: string
}

export function MenuSeparator({ className, ...props }: MenuSeparatorProps) {
  return (
    <BaseMenu.Separator
      data-slot="menu-separator"
      className={cn("mx-1 my-1 h-[0.5px] bg-line", className)}
      {...props}
    />
  )
}

export interface MenuGroupLabelProps
  extends Omit<ComponentProps<typeof BaseMenu.GroupLabel>, "className"> {
  inset?: boolean
  className?: string
}

export function MenuGroupLabel({ inset, className, ...props }: MenuGroupLabelProps) {
  return (
    <BaseMenu.GroupLabel
      data-slot="menu-group-label"
      data-inset={inset ? "" : undefined}
      className={cn(
        "px-2 py-1 text-caption font-medium text-muted data-inset:ps-8",
        className,
      )}
      {...props}
    />
  )
}

export function MenuShortcut({ className, ...props }: HTMLAttributes<HTMLElement>) {
  return (
    <kbd
      data-slot="menu-shortcut"
      className={cn(
        "ms-auto inline-flex shrink-0 items-baseline gap-[0.15em] font-sans text-caption text-muted pointer-coarse:hidden",
        className,
      )}
      {...props}
    />
  )
}
