import type { ComponentProps, ReactNode } from "react"
import { Button as BaseButton } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "~/lib/utils"
import { Tooltip, TooltipContent, TooltipTrigger, type TooltipContentProps } from "./tooltip"

const buttonBase =
  "group/btn relative isolate inline-flex max-w-full shrink-0 cursor-pointer select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--yk-radius-pill)] border-0 font-sans font-medium outline-none transition-[background,background-color,color] duration-base ease-out disabled:pointer-events-none disabled:opacity-40 aria-disabled:pointer-events-none aria-disabled:opacity-40 pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-icon"

const primarySurface =
  "[background:var(--yk-btn-primary)] text-on-accent hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)] aria-expanded:[background:var(--yk-btn-primary-hover)] border-0"

const secondarySurface =
  "bg-control text-primary hover:bg-control-hover active:bg-control-pressed aria-expanded:bg-control-hover border-0"

const ghostSurface =
  "bg-transparent text-primary hover:bg-hover active:bg-pressed aria-expanded:bg-hover aria-pressed:bg-selected border-0"

const quietSurface =
  "bg-transparent text-secondary hover:text-primary hover:bg-hover active:bg-pressed aria-expanded:bg-hover aria-expanded:text-primary border-0"

const destructiveSurface =
  "bg-transparent text-primary hover:bg-hover active:bg-pressed border-0"

export const buttonVariants = cva(buttonBase, {
  variants: {
    variant: {
      default: primarySurface,
      primary: primarySurface,
      secondary: secondarySurface,
      outline: secondarySurface,
      ghost: ghostSurface,
      quiet: quietSurface,
      "ghost-muted": quietSurface,
      destructive: destructiveSurface,
      "destructive-outline": destructiveSurface,
      danger: destructiveSurface,
      "media-close":
        "bg-scrim-control text-on-scrim shadow-sm hover:bg-scrim-control-hover border-0",
      overlay:
        "bg-scrim-control text-on-scrim-muted hover:bg-scrim-control-hover border-0",
    },
    size: {
      xs: "h-6 px-2 text-caption",
      sm: "h-6 px-[9px] text-caption",
      default: "h-7 px-[11px] text-footnote",
      md: "h-8 px-3.5 text-body",
      lg: "h-8 px-3.5 text-body",
      xl: "h-10 px-[18px] text-body",
      icon: "size-7 aspect-square px-0",
      "icon-xs": "size-6 aspect-square px-0",
      "icon-sm": "size-7 aspect-square px-0",
      "icon-md": "size-8 aspect-square px-0",
    },
  },
  defaultVariants: {
    variant: "primary",
    size: "default",
  },
})

export type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>
export type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>["size"]>

export function buttonClass(variant?: ButtonVariant, size?: ButtonSize, className?: string): string {
  return cn(buttonVariants({ variant, size }), className)
}

type BaseButtonProps = Omit<ComponentProps<typeof BaseButton>, "className">

export interface ButtonProps extends BaseButtonProps {
  variant?: ButtonVariant
  size?: ButtonSize
  className?: string
}

export function Button({ variant = "primary", size = "default", className, ...props }: ButtonProps) {
  return (
    <BaseButton
      data-slot="button"
      data-cds="Button"
      className={buttonClass(variant, size, className)}
      {...props}
    />
  )
}

export interface IconButtonProps extends Omit<ButtonProps, "size"> {
  label: string
  size?: "icon-xs" | "icon-sm"
  tooltip?: boolean | ReactNode
  side?: TooltipContentProps["side"]
}

export function IconButton({
  label,
  variant = "ghost",
  size = "icon-sm",
  tooltip = true,
  side = "top",
  className,
  disabled,
  children,
  ...props
}: IconButtonProps) {
  const button = (
    <Button
      variant={variant}
      size={size}
      aria-label={label}
      className={className}
      disabled={disabled}
      aria-disabled={disabled || undefined}
      {...props}
    >
      {children}
    </Button>
  )

  if (tooltip === false) return button

  const tipContent = tooltip === true ? label : tooltip
  const triggerTarget = disabled ? (
    <span className="inline-flex shrink-0">{button}</span>
  ) : (
    button
  )
  return (
    <Tooltip>
      <TooltipTrigger closeOnClick={false} render={triggerTarget} />
      <TooltipContent side={side}>{tipContent}</TooltipContent>
    </Tooltip>
  )
}
