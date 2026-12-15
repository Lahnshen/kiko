import type { ComponentProps, ReactNode } from "react"
import { Popover as BasePopover } from "@base-ui/react/popover"
import { cn } from "~/lib/utils"

export const Popover = BasePopover.Root
export type PopoverProps = ComponentProps<typeof BasePopover.Root>

export const PopoverTrigger = BasePopover.Trigger
export type PopoverTriggerProps = ComponentProps<typeof BasePopover.Trigger>

export const PopoverClose = BasePopover.Close
export type PopoverCloseProps = ComponentProps<typeof BasePopover.Close>

const popoverWidthClasses = {
  auto: "",
  sm: "w-64",
  md: "w-80",
  lg: "w-96",
} as const

const popoverPaddingClasses = {
  default: "p-3",
  compact: "px-2.5 py-2",
  none: "p-0",
} as const

export interface PopoverContentProps
  extends Omit<ComponentProps<typeof BasePopover.Popup>, "className" | "children"> {
  side?: ComponentProps<typeof BasePopover.Positioner>["side"]
  align?: ComponentProps<typeof BasePopover.Positioner>["align"]
  sideOffset?: number
  alignOffset?: number
  width?: keyof typeof popoverWidthClasses
  padding?: keyof typeof popoverPaddingClasses
  className?: string
  positionerClassName?: string
  children?: ReactNode
}

export function PopoverContent({
  side = "bottom",
  align = "center",
  sideOffset = 4,
  alignOffset = 0,
  width = "auto",
  padding = "default",
  className,
  positionerClassName,
  children,
  ...props
}: PopoverContentProps) {
  return (
    <BasePopover.Portal>
      <BasePopover.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        className={cn("z-[130] outline-none", positionerClassName)}
      >
        <BasePopover.Popup
          data-slot="popover-content"
          className={cn(
            "relative flex max-h-(--available-height) max-w-[min(var(--available-width,100vw),calc(100vw-2rem))] origin-(--transform-origin) flex-col overflow-y-auto rounded-[var(--yk-radius-modal)] border-0 bg-overlay text-body text-primary shadow-overlay outline-none focus:outline-none [-webkit-app-region:no-drag] tk-scroll transition-[scale,opacity] duration-fast ease-out data-starting-style:opacity-0 data-starting-style:scale-98 data-ending-style:opacity-0 data-ending-style:scale-98 data-ending-style:pointer-events-none data-closed:pointer-events-none",
            popoverWidthClasses[width],
            popoverPaddingClasses[padding],
            className,
          )}
          {...props}
        >
          {children}
        </BasePopover.Popup>
      </BasePopover.Positioner>
    </BasePopover.Portal>
  )
}

