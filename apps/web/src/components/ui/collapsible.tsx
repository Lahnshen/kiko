import type { ComponentProps } from "react"
import { Collapsible as BaseCollapsible } from "@base-ui/react/collapsible"
import { cn } from "~/lib/utils"

export const Collapsible = BaseCollapsible.Root
export type CollapsibleProps = ComponentProps<typeof BaseCollapsible.Root>

export type CollapsibleTriggerProps = Omit<
  ComponentProps<typeof BaseCollapsible.Trigger>,
  "className"
> & {
  className?: string
}

export function CollapsibleTrigger({ className, ...props }: CollapsibleTriggerProps) {
  return (
    <BaseCollapsible.Trigger
      data-slot="collapsible-trigger"
      className={cn("cursor-pointer outline-none focus-visible:shadow-focus", className)}
      {...props}
    />
  )
}

export type CollapsiblePanelProps = Omit<
  ComponentProps<typeof BaseCollapsible.Panel>,
  "className"
> & {
  className?: string
}

export function CollapsiblePanel({ className, ...props }: CollapsiblePanelProps) {
  return (
    <BaseCollapsible.Panel
      data-slot="collapsible-panel"
      className={cn(
        "h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-snap ease-out data-starting-style:h-0 data-ending-style:h-0",
        className,
      )}
      {...props}
    />
  )
}
