import { ArrowDown01Icon, Cancel01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import type { HTMLAttributes, ReactNode } from "react"
import { buttonClass } from "~/components/ui/button"
import { ScrollArea } from "~/components/ui/scroll-area"
import { cn } from "~/lib/utils"

/**
 * Ported from t3code:apps/web/src/components/chat/ComposerBanner.tsx / apps/web/src/components/chat/composer-banner.tsx,
 * class strings verbatim.
 */
export type ComposerBannerVariant = "default" | "error" | "info" | "success" | "warning"

const surfaceColors = "[--chat-composer-attached-surface:var(--cds-surface-popover)]"

const variantColors: Record<ComposerBannerVariant, string> = {
  default: "",
  error: "[--chat-composer-attached-surface:var(--cds-bg-tint-red)]",
  info: "",
  success: "",
  warning: "[--chat-composer-attached-surface:var(--cds-bg-tint-yellow)]",
}

function ComposerBannerSurface({
  variant = "default",
  detached = false,
  className,
  slot,
  width,
  role,
  children,
  ...rest
}: {
  readonly variant?: ComposerBannerVariant
  readonly detached?: boolean
  readonly className?: string
  readonly slot?: string
  readonly width?: string
  readonly role?: "alert"
  readonly children: ReactNode
} & Omit<HTMLAttributes<HTMLDivElement>, "className" | "role" | "children">) {
  return (
    <div
      {...rest}
      role={role}
      data-composer-banner-surface={detached ? "detached" : "attached"}
      data-variant={variant}
      data-slot={slot}
      data-composer-banner-width={width}
      className={cn(
        surfaceColors,
        "relative isolate bg-transparent shadow-none",
        variantColors[variant],
        detached
          ? "[--chat-composer-attachment-overlap:0px] before:rounded-2xl"
          : "[--chat-composer-attachment-overlap:calc(1rem+1px)] before:rounded-t-2xl before:mask-t-from-transparent before:mask-t-from-4 before:mask-t-to-scrim before:mask-t-to-4",
        "[--glass-fill:var(--chat-composer-attached-surface)] before:pointer-events-none before:absolute before:inset-0 before:-z-1 before:glass",
        className,
      )}
    >
      {children}
    </div>
  )
}

export function ComposerBannerAttachment({
  className,
  children,
}: {
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <div
      data-slot="composer-banner-attachment"
      className={cn(
        "mx-auto -mb-[calc(1rem+1px)] w-[calc(100%-2*var(--chat-composer-drawer-inset))]",
        "[&:has(+[data-slot=composer-banner-attachment])]:[--chat-composer-attached-seam:transparent]",
        "[&+[data-slot=composer-banner-attachment]_[data-composer-banner-surface=attached]]:before:rounded-none [&+[data-slot=composer-banner-attachment]_[data-composer-banner-surface=attached]]:[--composer-banner-corner-top:var(--radius-lg)]",
        className,
      )}
    >
      {children}
    </div>
  )
}

export function ComposerBannerDock({
  className,
  children,
}: {
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <ComposerBannerAttachment
      className={cn("flex items-end gap-1 not-has-data-[composer-banner-surface=attached]:hidden", className)}
    >
      {children}
    </ComposerBannerAttachment>
  )
}

export function ComposerBannerRoot({
  variant,
  detached,
  density = "default",
  width = "fill",
  role,
  className,
  children,
  ...rest
}: {
  readonly variant?: ComposerBannerVariant
  readonly detached?: boolean
  readonly density?: "default" | "comfortable" | "spacious"
  readonly width?: "fill" | "content"
  readonly role?: "alert"
  readonly className?: string
  readonly children: ReactNode
} & Omit<HTMLAttributes<HTMLDivElement>, "className" | "role" | "children">) {
  return (
    <ComposerBannerSurface
      {...rest}
      variant={variant}
      detached={detached}
      role={role}
      slot="composer-banner"
      width={width}
      className={cn(
        "min-w-0 px-1 py-(--composer-banner-padding-block) transition-[opacity,translate] duration-sheet ease-out starting:translate-y-1 starting:opacity-0 after:block after:h-(--chat-composer-attachment-overlap) text-body/5 [--composer-banner-corner-top:var(--radius-xl)] [--composer-banner-icon-column:--spacing(7)] [--composer-banner-padding-block:--spacing(1)] sm:[--composer-banner-icon-column:--spacing(6)]",
        density === "comfortable" && "[--composer-banner-padding-block:--spacing(1.25)]",
        density === "spacious" && "px-3 [--composer-banner-padding-block:--spacing(3)]",
        width === "content" ? "w-fit max-w-full flex-none" : "@container",
        density !== "spacious" &&
          "[&>[data-composer-banner-row]:first-child>[data-slot=composer-banner-actions]>[data-slot=button]:last-child]:rounded-se-(--composer-banner-corner-top) [&>[data-composer-banner-row]:first-child>[data-slot=composer-banner-actions]>:last-child>[data-slot=button]:last-of-type]:rounded-se-(--composer-banner-corner-top) [&>:first-child>[data-composer-banner-row]:first-child>[data-slot=composer-banner-actions]>[data-slot=button]:last-child]:rounded-se-(--composer-banner-corner-top) data-[composer-banner-surface=detached]:[&>[data-composer-banner-row]:only-child>[data-slot=composer-banner-actions]>[data-slot=button]:last-child]:rounded-ee-xl data-[composer-banner-surface=detached]:[&>[data-composer-banner-row]:only-child>[data-slot=composer-banner-actions]>:last-child>[data-slot=button]:last-of-type]:rounded-ee-xl",
        className,
      )}
    >
      {children}
    </ComposerBannerSurface>
  )
}

export const composerBannerRowClass = (
  layout: "inline" | "wrap-actions" | "approval" = "inline",
  extra?: string,
) =>
  cn(
    "group/banner-row grid min-h-(--composer-banner-icon-column) w-full min-w-0 grid-cols-[var(--composer-banner-icon-column)_minmax(0,1fr)_auto] items-center gap-x-1 text-start",
    "not-has-[>[data-slot=composer-banner-actions]]:grid-cols-[var(--composer-banner-icon-column)_minmax(0,1fr)]",
    "[&:is(button)]:cursor-pointer [&:is(button)]:rounded-xl [&:is(button)]:hover:bg-fill-ghost-hover [&:is(button)]:focus-visible:outline-none [&:is(button)]:focus-visible:shadow-focus",
    layout === "wrap-actions" &&
      "flex flex-wrap *:data-[slot=composer-banner-content]:max-w-[calc(100%-var(--composer-banner-icon-column)-var(--spacing))] *:data-[slot=composer-banner-content]:grow",
    layout === "approval" && "items-start gap-x-2 gap-y-3",
    extra,
  )

export function ComposerBannerRow({
  layout = "inline",
  className,
  children,
}: {
  readonly layout?: "inline" | "wrap-actions" | "approval"
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <div
      data-composer-banner-row="true"
      data-composer-banner-layout={layout}
      className={composerBannerRowClass(layout, className)}
    >
      {children}
    </div>
  )
}

export function ComposerBannerIcon({
  className,
  children,
}: {
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <span
      aria-hidden="true"
      data-slot="composer-banner-icon"
      className={cn(
        "col-start-1 row-start-1 flex w-(--composer-banner-icon-column) min-w-0 flex-none items-center justify-center text-secondary [&>svg]:size-3",
        "group-data-[composer-banner-layout=approval]/banner-row:pt-0.5 group-data-[composer-banner-layout=approval]/banner-row:text-warning group-data-[composer-banner-layout=approval]/banner-row:[&>svg]:size-4",
        className,
      )}
    >
      {children}
    </span>
  )
}

export function ComposerBannerContent({
  className,
  children,
}: {
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <span
      data-slot="composer-banner-content"
      className={cn(
        "col-start-2 row-start-1 flex min-w-0 items-center gap-1 *:data-[slot=composer-banner-separator]:mx-0",
        "@max-[560px]:group-data-[composer-banner-layout=approval]/banner-row:col-end-4",
        "group-not-has-[>[data-slot=composer-banner-icon]]/banner-row:col-[1/3] group-not-has-[>[data-slot=composer-banner-icon]]/banner-row:ps-2 sm:group-not-has-[>[data-slot=composer-banner-icon]]/banner-row:ps-1.5",
        "group-not-has-[>[data-slot=composer-banner-icon],>[data-slot=composer-banner-actions]]/banner-row:pe-2 sm:group-not-has-[>[data-slot=composer-banner-icon],>[data-slot=composer-banner-actions]]/banner-row:pe-1.5",
        className,
      )}
    >
      {children}
    </span>
  )
}

export function ComposerBannerActions({
  className,
  children,
}: {
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <span
      data-slot="composer-banner-actions"
      className={cn(
        "col-start-3 row-start-1 flex flex-wrap items-center justify-end gap-1",
        "group-data-[composer-banner-layout=approval]/banner-row:self-center group-data-[composer-banner-layout=approval]/banner-row:gap-1.5 @max-[560px]:group-data-[composer-banner-layout=approval]/banner-row:col-start-2 @max-[560px]:group-data-[composer-banner-layout=approval]/banner-row:col-end-4 @max-[560px]:group-data-[composer-banner-layout=approval]/banner-row:row-start-2",
        "group-data-[composer-banner-layout=wrap-actions]/banner-row:ms-auto",
        className,
      )}
    >
      {children}
    </span>
  )
}

export function ComposerBannerCount({
  className,
  children,
}: {
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <span
      className={cn(
        "inline-flex min-w-(--composer-banner-icon-column,1em) flex-none justify-center font-medium text-secondary tabular-nums",
        className,
      )}
    >
      {children}
    </span>
  )
}

export function ComposerNotice({
  variant = "default",
  icon,
  title,
  description,
  actions,
  className,
}: {
  readonly variant?: ComposerBannerVariant
  readonly icon: ReactNode
  readonly title: ReactNode
  readonly description?: ReactNode
  readonly actions?: ReactNode
  readonly className?: string
}) {
  return (
    <ComposerBannerRoot
      variant={variant}
      density="comfortable"
      className={className}
      role={variant === "error" || variant === "warning" ? "alert" : undefined}
      data-chat-composer-collapsed-controls="true"
    >
      <ComposerBannerRow layout="wrap-actions">
        <ComposerBannerIcon className="h-(--composer-banner-icon-column) self-start">{icon}</ComposerBannerIcon>
        <ComposerBannerContent className="items-baseline whitespace-nowrap">
          <span className="min-w-0 truncate font-medium leading-7 sm:leading-6">{title}</span>
          {description ? (
            <span className="w-0 min-w-0 grow truncate text-secondary @max-[400px]:sr-only">{description}</span>
          ) : null}
        </ComposerBannerContent>
        {actions ? <ComposerBannerActions className="min-w-14 sm:min-w-12">{actions}</ComposerBannerActions> : null}
      </ComposerBannerRow>
    </ComposerBannerRoot>
  )
}

export function ComposerBannerSeparator() {
  return (
    <span aria-hidden="true" data-slot="composer-banner-separator" className="mx-1 inline-block flex-none text-muted">
      ·
    </span>
  )
}

export function ComposerBannerScroll({
  className,
  children,
}: {
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <ScrollArea className={cn("h-auto max-h-[min(24rem,40dvh)]", className)}>
      <div className="[[data-overflow-y]>&]:pe-2">{children}</div>
    </ScrollArea>
  )
}

export function ComposerBannerBody({
  className,
  children,
}: {
  readonly className?: string
  readonly children: ReactNode
}) {
  return <div className={cn("min-w-0 ps-8 sm:ps-7", className)}>{children}</div>
}

export function ComposerBannerToggleIcon({ expanded }: { readonly expanded: boolean }) {
  return (
    <span aria-hidden="true" tabIndex={-1} className={buttonClass("ghost", "icon-xs", "pointer-events-none")}>
      <AppIcon icon={ArrowDown01Icon} className={cn("size-3.5 transition-[rotate] duration-snap ease-out", !expanded && "rotate-180")} />
    </span>
  )
}

export function ComposerBannerDismiss({
  label,
  disabled,
  className,
  onDismiss,
}: {
  readonly label: string
  readonly disabled?: boolean
  readonly className?: string
  readonly onDismiss: () => void
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      data-pending-user-input-dismiss=""
      className={buttonClass("ghost", "icon-xs", className)}
      onClick={onDismiss}
    >
      <AppIcon icon={Cancel01Icon} className="size-3.5" aria-hidden="true" />
    </button>
  )
}

export function ComposerReplyBanner({
  author,
  excerpt,
  onJump,
  onDismiss,
  className,
}: {
  readonly author: string
  readonly excerpt: string
  readonly onJump?: () => void
  readonly onDismiss: () => void
  readonly className?: string
}) {
  return (
    <div data-reply-bar="" className={cn("tk-composer-quote relative z-1", className)}>
      {onJump ? (
        <button
          type="button"
          data-reply-jump=""
          aria-label={`Jump to quoted message from ${author}`}
          onClick={onJump}
          className="flex min-w-0 flex-1 cursor-pointer flex-col border-0 bg-transparent p-0 text-left outline-none focus-visible:shadow-focus"
        >
          <span className="tk-composer-quote-author truncate">{author}</span>
          <span className="tk-composer-quote-text truncate">{excerpt}</span>
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 flex-col text-left">
          <span className="tk-composer-quote-author truncate">{author}</span>
          <span className="tk-composer-quote-text truncate">{excerpt}</span>
        </div>
      )}
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Cancel reply"
        title="Cancel reply (Esc)"
        className="tk-composer-quote-dismiss focus-visible:outline-none focus-visible:shadow-focus"
      >
        <AppIcon icon={Cancel01Icon} className="size-[9px]" strokeWidth={2.4} aria-hidden="true" />
      </button>
    </div>
  )
}
