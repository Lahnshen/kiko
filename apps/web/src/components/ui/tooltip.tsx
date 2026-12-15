import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react"
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip"
import { cn } from "~/lib/utils"

export type TooltipProviderProps = ComponentProps<typeof BaseTooltip.Provider>

export function TooltipProvider({ delay = 400, closeDelay = 0, ...props }: TooltipProviderProps) {
  return <BaseTooltip.Provider delay={delay} closeDelay={closeDelay} {...props} />
}

export const Tooltip = BaseTooltip.Root
export type TooltipProps = ComponentProps<typeof BaseTooltip.Root>

export type TooltipTriggerProps = Omit<ComponentProps<typeof BaseTooltip.Trigger>, "className"> & {
  className?: string
}

export function TooltipTrigger({ className, ...props }: TooltipTriggerProps) {
  return <BaseTooltip.Trigger data-slot="tooltip-trigger" className={className} {...props} />
}

const tooltipVariants = {
  default: "bg-overlay shadow-overlay border-0",
  glass: "bg-overlay shadow-overlay border-0",
  code: "bg-overlay shadow-overlay border-0 max-w-120 text-left font-mono text-2xs leading-relaxed",
} as const

export type TooltipVariant = keyof typeof tooltipVariants

export type TooltipContentProps = Omit<ComponentProps<typeof BaseTooltip.Popup>, "className"> & {
  side?: ComponentProps<typeof BaseTooltip.Positioner>["side"]
  align?: ComponentProps<typeof BaseTooltip.Positioner>["align"]
  sideOffset?: number
  alignOffset?: number
  variant?: TooltipVariant
  className?: string
  positionerClassName?: string
}

export function TooltipContent({
  side = "top",
  align = "center",
  sideOffset = 6,
  alignOffset = 0,
  variant = "default",
  className,
  positionerClassName,
  children,
  ...props
}: TooltipContentProps) {
  return (
    <BaseTooltip.Portal>
      <BaseTooltip.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        className={cn("pointer-events-none z-[140] max-w-(--available-width)", positionerClassName)}
      >
        <BaseTooltip.Popup
          data-slot="tooltip-content"
          className={cn(
            "relative flex origin-(--transform-origin) rounded-[var(--yk-radius-card)] border-0 px-2 py-1 text-caption leading-snug text-primary transition-[opacity,transform] duration-fast ease-out data-instant:duration-(--kiko-dur-instant) data-starting-style:opacity-0 data-starting-style:scale-95 data-ending-style:opacity-0 data-ending-style:scale-95",
            variant === "code" ? tooltipVariants.code : cn("max-w-80 wrap-anywhere whitespace-normal", tooltipVariants[variant]),
            className,
          )}
          {...props}
        >
          {children}
        </BaseTooltip.Popup>
      </BaseTooltip.Positioner>
    </BaseTooltip.Portal>
  )
}

export { TooltipContent as TooltipPopup }

export interface TooltipLabelProps {
  label: ReactNode
  side?: TooltipContentProps["side"]
  align?: TooltipContentProps["align"]
  sideOffset?: number
  variant?: TooltipVariant
  className?: string
  delay?: number
  disabled?: boolean
  render?: BaseTooltip.Trigger.Props["render"]
  children?: ReactElement
}

export function TooltipLabel({
  label,
  side = "top",
  align = "center",
  sideOffset,
  variant = "default",
  className,
  delay,
  disabled,
  render,
  children,
}: TooltipLabelProps) {
  const triggerRender = render ?? (isValidElement(children) ? children : undefined)

  return (
    <Tooltip disabled={disabled}>
      <TooltipTrigger
        delay={delay}
        closeOnClick={false}
        render={triggerRender}
      >
        {triggerRender ? undefined : children}
      </TooltipTrigger>
      <TooltipContent side={side} align={align} sideOffset={sideOffset} variant={variant} className={className}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}
