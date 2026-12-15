import { ArrowDown01Icon, MinusSignIcon, Tick02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import type {
  ComponentProps,
  HTMLAttributes,
  InputHTMLAttributes,
  ReactNode,
  TextareaHTMLAttributes,
} from "react"
import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox"
import { Select as BaseSelect } from "@base-ui/react/select"
import { Slider as BaseSlider } from "@base-ui/react/slider"
import { Switch as BaseSwitch } from "@base-ui/react/switch"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "~/lib/utils"

// ============================================================================
// Checkbox
// ============================================================================

export interface CheckboxProps
  extends Omit<ComponentProps<typeof BaseCheckbox.Root>, "className" | "children"> {
  className?: string
}

export function Checkbox({ className, indeterminate, ...props }: CheckboxProps) {
  return (
    <BaseCheckbox.Root
      data-slot="checkbox"
      indeterminate={indeterminate}
      className={cn(
        "grid size-4 shrink-0 cursor-pointer place-items-center rounded-[var(--yk-radius-control)] border-0 bg-control shadow-[inset_0_0_0_1px_var(--yk-line-strong)] outline-none transition-[background,background-color,color] duration-fast ease-out hover:bg-control-hover data-[checked]:shadow-none data-[checked]:[background:var(--yk-btn-primary)] data-[checked]:text-white data-[indeterminate]:shadow-none data-[indeterminate]:[background:var(--yk-btn-primary)] data-[indeterminate]:text-white data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
        className,
      )}
      {...props}
    >
      <BaseCheckbox.Indicator data-slot="checkbox-indicator" className="grid place-items-center">
        {indeterminate ? <AppIcon icon={MinusSignIcon} className="size-3 stroke-[2.5]" /> : <AppIcon icon={Tick02Icon} className="size-3 stroke-[2.5]" />}
      </BaseCheckbox.Indicator>
    </BaseCheckbox.Root>
  )
}

// ============================================================================
// Switch
// ============================================================================

export interface SwitchProps
  extends Omit<ComponentProps<typeof BaseSwitch.Root>, "className" | "children"> {
  label?: string
  size?: "default" | "sm"
  className?: string
}

export function Switch({
  label,
  size = "default",
  className,
  "aria-label": ariaLabel,
  ...props
}: SwitchProps) {
  const isSm = size === "sm"
  return (
    <BaseSwitch.Root
      data-slot="switch"
      aria-label={ariaLabel ?? label}
      className={cn(
        "relative inline-flex shrink-0 cursor-pointer items-center rounded-full border-0 bg-[var(--yk-switch-off)] p-0.5 shadow-[inset_0_0_0_1px_var(--yk-line-strong)] outline-none transition-[background,background-color] duration-snap ease-out data-[checked]:shadow-none data-[checked]:[background:var(--yk-switch-on)] data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
        isSm ? "h-4 w-7" : "h-5 w-[34px]",
        className,
      )}
      {...props}
    >
      <BaseSwitch.Thumb
        data-slot="switch-thumb"
        className={cn(
          "pointer-events-none block translate-x-0 rounded-full bg-[var(--yk-switch-knob-off)] transition-[transform,background-color] duration-snap ease-out data-[checked]:bg-[var(--yk-switch-knob-on)]",
          isSm ? "size-3 data-[checked]:translate-x-3" : "size-4 data-[checked]:translate-x-3.5",
        )}
      />
    </BaseSwitch.Root>
  )
}

// ============================================================================
// Slider
// ============================================================================

export interface SliderProps
  extends Omit<
    ComponentProps<typeof BaseSlider.Root>,
    "className" | "value" | "defaultValue" | "onValueChange" | "children"
  > {
  value?: number
  defaultValue?: number
  onValueChange?: (value: number) => void
  label?: string
  className?: string
}

export function Slider({
  value,
  defaultValue,
  onValueChange,
  label,
  className,
  ...props
}: SliderProps) {
  return (
    <BaseSlider.Root
      data-slot="slider"
      value={value}
      defaultValue={defaultValue}
      onValueChange={
        onValueChange
          ? (next) => {
              onValueChange(Array.isArray(next) ? (next[0] ?? 0) : next)
            }
          : undefined
      }
      className={cn(
        "flex h-6 w-full min-w-0 shrink-0 items-center data-disabled:opacity-disabled",
        className,
      )}
      {...props}
    >
      <BaseSlider.Control
        data-slot="slider-control"
        className="flex h-full w-full cursor-pointer items-center data-disabled:cursor-not-allowed"
      >
        <BaseSlider.Track
          data-slot="slider-track"
          className="relative h-1.5 w-full rounded-full bg-fill-secondary"
        >
          <BaseSlider.Indicator
            data-slot="slider-indicator"
            className="absolute h-full rounded-full bg-ink"
          />
          <BaseSlider.Thumb
            data-slot="slider-thumb"
            aria-label={label}
            className="size-4 rounded-full bg-surface-panel shadow-sm outline-none ring-1 ring-stronger"
          />
        </BaseSlider.Track>
      </BaseSlider.Control>
    </BaseSlider.Root>
  )
}

// ============================================================================
// Select & SelectItem
// ============================================================================

export interface SelectOption {
  readonly value: string
  readonly label: string
  readonly disabled?: boolean
}

export interface SelectProps {
  value?: string
  defaultValue?: string
  onValueChange?: (value: string) => void
  options?: readonly SelectOption[]
  placeholder?: string
  disabled?: boolean
  name?: string
  required?: boolean
  label?: string
  className?: string
  triggerClassName?: string
  contentClassName?: string
  children?: ReactNode
}

export function Select({
  value,
  defaultValue,
  onValueChange,
  options,
  placeholder = "Choose…",
  disabled,
  name,
  required,
  label,
  className,
  triggerClassName,
  contentClassName,
  children,
}: SelectProps) {
  const items = options
    ? options.map((opt) => ({ value: opt.value, label: opt.label }))
    : undefined

  return (
    <BaseSelect.Root<string>
      value={value}
      defaultValue={defaultValue}
      disabled={disabled}
      name={name}
      required={required}
      items={items}
      onValueChange={
        onValueChange
          ? (next) => {
              if (next !== null) onValueChange(next)
            }
          : undefined
      }
    >
      <BaseSelect.Trigger
        data-slot="select-trigger"
        aria-label={label}
        className={cn(
          "relative flex h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--yk-radius-pill)] border-0 bg-[var(--yk-bg-field)] px-2.5 text-base text-primary outline-none transition-[color,background-color] duration-fast ease-out hover:bg-[var(--yk-bg-raised)] focus:bg-[var(--yk-bg-raised)] disabled:pointer-events-none disabled:opacity-40 pointer-fine:text-body",
          className,
          triggerClassName,
        )}
      >
        <BaseSelect.Value
          data-slot="select-value"
          placeholder={placeholder}
          className="truncate data-placeholder:text-secondary"
        />
        <BaseSelect.Icon className="shrink-0 text-secondary">
          <AppIcon icon={ArrowDown01Icon} className="size-3.5 opacity-70" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner
          side="bottom"
          align="start"
          sideOffset={4}
          className="z-[130] select-none outline-none"
        >
          <BaseSelect.Popup
            data-slot="select-content"
            className={cn(
              "relative max-h-(--available-height) min-w-[max(var(--anchor-width),11rem)] origin-(--transform-origin) rounded-[var(--yk-radius-modal)] border-0 bg-overlay p-1 text-footnote text-primary shadow-overlay outline-none focus:outline-none [-webkit-app-region:no-drag] transition-[opacity,transform] duration-fast ease-out data-starting-style:opacity-0 data-starting-style:scale-98 data-ending-style:opacity-0 data-ending-style:scale-98",
              contentClassName,
            )}
          >
            <BaseSelect.List
              data-slot="select-list"
              className="flex max-h-60 flex-col gap-0.5 overflow-y-auto tk-scroll"
            >
              {options
                ? options.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value} disabled={opt.disabled}>
                      {opt.label}
                    </SelectItem>
                  ))
                : children}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  )
}

export interface SelectItemProps
  extends Omit<ComponentProps<typeof BaseSelect.Item>, "className" | "children"> {
  className?: string
  children?: ReactNode
}

function SelectItem({ className, children, ...props }: SelectItemProps) {
  return (
    <BaseSelect.Item
      data-slot="select-item"
      className={cn(
        "relative flex min-h-[30px] pointer-coarse:min-h-9 cursor-pointer select-none items-center justify-between gap-2 rounded-[var(--yk-radius-card)] px-[9px] py-1 text-footnote font-control text-primary outline-none data-[highlighted]:bg-[var(--yk-menu-hover)] data-[selected]:bg-[var(--yk-menu-selected)] data-[disabled]:pointer-events-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40",
        className,
      )}
      {...props}
    >
      <BaseSelect.ItemText className="min-w-0 truncate">{children}</BaseSelect.ItemText>
      <span aria-hidden="true" className="flex w-4 shrink-0 items-center justify-center">
        <BaseSelect.ItemIndicator className="flex shrink-0 items-center text-accent">
          <AppIcon icon={Tick02Icon} className="size-3.5" />
        </BaseSelect.ItemIndicator>
      </span>
    </BaseSelect.Item>
  )
}

// ============================================================================
// Input & Textarea
// ============================================================================

const fieldSurfaceClass =
  "w-full min-w-0 rounded-[var(--yk-radius-pill)] border-0 bg-[var(--yk-bg-field)] px-2.5 text-base pointer-fine:text-body font-normal text-primary caret-[var(--yk-caret)] outline-none placeholder:text-muted transition-[background-color] duration-fast ease-out hover:bg-[var(--yk-bg-raised)] focus:bg-[var(--yk-bg-raised)] disabled:pointer-events-none disabled:opacity-40"

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  bare?: boolean
}

export function Input({ bare = false, className, ...props }: InputProps) {
  return (
    <input
      data-slot="input"
      className={cn(
        bare
          ? "w-full min-w-0 border-0 bg-transparent text-base pointer-fine:text-body text-primary caret-[var(--yk-caret)] outline-none placeholder:text-secondary disabled:pointer-events-none disabled:opacity-40"
          : cn(fieldSurfaceClass, "h-8"),
        className,
      )}
      {...props}
    />
  )
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  bare?: boolean
}

export function Textarea({ bare = false, className, ...props }: TextareaProps) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        bare
          ? "w-full min-w-0 resize-none border-0 bg-transparent text-base pointer-fine:text-body text-primary caret-[var(--yk-caret)] outline-none placeholder:text-secondary disabled:pointer-events-none disabled:opacity-40"
          : cn(fieldSurfaceClass, "resize-none px-3 py-2.5"),
        className,
      )}
      {...props}
    />
  )
}

// ============================================================================
// Badge
// ============================================================================

const badgeVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-caption font-badge leading-none select-none [&_svg]:pointer-events-none [&_svg]:size-3",
  {
    variants: {
      variant: {
        default: "bg-fill-secondary text-primary",
        secondary: "bg-neutral text-secondary",
        accent: "bg-accent text-accent",
        success: "bg-success text-success",
        warning: "bg-warning text-warning",
        danger: "bg-danger text-danger",
        pro: "bg-pro text-pro",
        outline: "border border-line bg-transparent text-secondary",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
)

export type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>["variant"]>

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  variant?: BadgeVariant
}

export function Badge({ variant = "default", className, ...props }: BadgeProps) {
  return (
    <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />
  )
}

// ============================================================================
// Kbd
// ============================================================================

export interface KbdProps extends HTMLAttributes<HTMLElement> {
  variant?: "default" | "outline"
}

export function Kbd({ variant = "default", className, ...props }: KbdProps) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "pointer-events-none inline-flex h-5 min-w-5 select-none items-center justify-center gap-1 rounded-sm px-1 font-sans text-caption font-medium text-secondary [&_svg:not([class*='size-'])]:size-3",
        variant === "outline" ? "bg-fill-secondary px-1.5" : "bg-fill-ghost-hover",
        className,
      )}
      {...props}
    />
  )
}

// ============================================================================
// Empty
// ============================================================================

const emptySizeClasses = {
  compact:
    "min-h-64 gap-4 p-6 md:p-10 [&_[data-slot=empty-media]]:mb-0 [&_[data-slot=empty-title]]:text-heading [&_[data-slot=empty-title]]:leading-6 [&_[data-slot=empty-description]]:text-body",
  default: "gap-6 p-6 md:p-12",
  hero: "gap-6 p-6 md:p-12 [&_[data-slot=empty-title]]:text-page-title sm:[&_[data-slot=empty-title]]:text-display",
} as const

export interface EmptyProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  size?: keyof typeof emptySizeClasses
  icon?: ReactNode
  title?: ReactNode
  description?: ReactNode
  action?: ReactNode
}

export function Empty({
  size = "default",
  icon,
  title,
  description,
  action,
  className,
  children,
  ...props
}: EmptyProps) {
  return (
    <div
      data-slot="empty"
      className={cn(
        "flex min-w-0 flex-1 flex-col items-center justify-center text-balance text-center",
        emptySizeClasses[size],
        className,
      )}
      {...props}
    >
      {children ?? (
        <>
          {(icon || title || description) && (
            <EmptyHeader>
              {icon && <EmptyMedia>{icon}</EmptyMedia>}
              {title && <EmptyTitle>{title}</EmptyTitle>}
              {description && <EmptyDescription>{description}</EmptyDescription>}
            </EmptyHeader>
          )}
          {action && <EmptyContent>{action}</EmptyContent>}
        </>
      )}
    </div>
  )
}

function EmptyHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="empty-header"
      className={cn("flex max-w-sm flex-col items-center text-center", className)}
      {...props}
    />
  )
}

function EmptyMedia({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="empty-media"
      className={cn(
        "relative mb-4 flex shrink-0 items-center justify-center bg-transparent text-secondary [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className,
      )}
      {...props}
    />
  )
}

function EmptyTitle({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="empty-title"
      className={cn("font-semibold text-title text-primary", className)}
      {...props}
    />
  )
}

function EmptyDescription({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="empty-description"
      className={cn(
        "text-body text-secondary [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-accent [[data-slot=empty-title]+&]:mt-1 [[data-slot=empty-description]+&]:mt-1",
        className,
      )}
      {...props}
    />
  )
}

function EmptyContent({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="empty-content"
      className={cn(
        "flex w-full min-w-0 max-w-sm flex-col items-center gap-4 text-balance text-body",
        className,
      )}
      {...props}
    />
  )
}

// ============================================================================
// SkeletonBox
// ============================================================================

export type SkeletonBoxProps = HTMLAttributes<HTMLDivElement>

/**
 * One bar in the loading skeleton's look, for a placeholder whose content has no shape to measure yet (a visual still building).
 * Anything with real content to stand in for uses the measured Skeleton in ~/components/ui/skeleton.
 */
export function SkeletonBox({ className, ...props }: SkeletonBoxProps) {
  return (
    <div
      data-slot="skeleton"
      aria-hidden="true"
      className={cn("animate-skeleton rounded-md bg-fill-control", className)}
      {...props}
    />
  )
}
