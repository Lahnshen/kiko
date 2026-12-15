import { Cancel01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import type { ComponentProps, HTMLAttributes, ReactNode } from "react"
import { Dialog as BaseDialog } from "@base-ui/react/dialog"
import { cn } from "~/lib/utils"
import { buttonClass, type ButtonSize } from "./button"
import { ScrollArea } from "./scroll-area"

export const DIALOG_BACKDROP_CLASS =
  "fixed inset-0 z-50 bg-[var(--yk-bg-scrim)] transition-opacity duration-base ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:pointer-events-none data-closed:pointer-events-none"

export const DIALOG_VIEWPORT_CLASS =
  "fixed inset-0 z-50 grid grid-rows-[1fr_auto_1fr] justify-items-center overflow-y-auto p-4 [-webkit-app-region:no-drag] data-ending-style:pointer-events-none data-closed:pointer-events-none max-sm:grid-rows-[1fr_auto] max-sm:p-0 max-sm:pt-12"

export const DIALOG_POPUP_CLASS =
  "relative row-start-2 flex min-h-0 w-full max-w-[512px] min-w-0 flex-col rounded-[var(--yk-radius-modal)] border-0 bg-overlay text-primary shadow-modal outline-none [-webkit-app-region:no-drag] transition-[scale,opacity,translate] duration-base ease-out data-starting-style:opacity-0 data-starting-style:scale-98 data-ending-style:opacity-0 data-ending-style:scale-98 data-ending-style:pointer-events-none data-closed:pointer-events-none"

export const DIALOG_MOBILE_SHEET_CLASS =
  "max-sm:max-w-none max-sm:rounded-none max-sm:border-0 max-sm:data-starting-style:translate-y-4 max-sm:data-ending-style:translate-y-4"

export const Dialog = BaseDialog.Root
export type DialogProps = ComponentProps<typeof BaseDialog.Root>

export type DialogTriggerProps = ComponentProps<typeof BaseDialog.Trigger>

export const DialogClose = BaseDialog.Close
export type DialogCloseProps = ComponentProps<typeof BaseDialog.Close>

export interface DialogPopupProps extends Omit<ComponentProps<typeof BaseDialog.Popup>, "className"> {
  className?: string
  backdropClassName?: string
  viewportClassName?: string
  showCloseButton?: boolean
  closeButtonSize?: Extract<ButtonSize, `icon${string}`>
  bottomStickOnMobile?: boolean
  children?: ReactNode
}

export function DialogPopup({
  className,
  backdropClassName,
  viewportClassName,
  showCloseButton = true,
  closeButtonSize = "icon-sm",
  bottomStickOnMobile = true,
  children,
  ...props
}: DialogPopupProps) {
  return (
    <BaseDialog.Portal>
      <BaseDialog.Backdrop
        data-slot="dialog-backdrop"
        className={cn(DIALOG_BACKDROP_CLASS, backdropClassName)}
      />
      <BaseDialog.Viewport
        data-slot="dialog-viewport"
        className={cn(DIALOG_VIEWPORT_CLASS, viewportClassName)}
      >
        <BaseDialog.Popup
          data-slot="dialog-popup"
          className={cn(
            DIALOG_POPUP_CLASS,
            bottomStickOnMobile && DIALOG_MOBILE_SHEET_CLASS,
            className,
          )}
          {...props}
        >
          {children}
          {showCloseButton && (
            <BaseDialog.Close
              aria-label="Close"
              data-slot="dialog-close"
              className={cn(
                buttonClass("ghost-muted", closeButtonSize),
                closeButtonSize === "icon-sm" && "size-7",
                "absolute top-3.5 end-3.5 rounded-[var(--yk-radius-pill)]",
              )}
            >
              <AppIcon icon={Cancel01Icon} className="size-3.5" />
            </BaseDialog.Close>
          )}
        </BaseDialog.Popup>
      </BaseDialog.Viewport>
    </BaseDialog.Portal>
  )
}

export { DialogPopup as DialogContent }

export function DialogHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="dialog-header"
      className={cn(
        "flex flex-col gap-1 px-5 pt-4 pb-0 in-[[data-slot=dialog-popup]:has([data-slot=dialog-close])]:pe-12",
        className,
      )}
      {...props}
    />
  )
}

export function DialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 bg-transparent px-5 pt-0 pb-4 sm:flex-row sm:justify-end",
        className,
      )}
      {...props}
    />
  )
}

export type DialogTitleProps = Omit<ComponentProps<typeof BaseDialog.Title>, "className"> & {
  className?: string
}

export function DialogTitle({ className, ...props }: DialogTitleProps) {
  return (
    <BaseDialog.Title
      data-slot="dialog-title"
      className={cn("wrap-anywhere font-semibold text-title leading-snug text-primary", className)}
      {...props}
    />
  )
}

export type DialogDescriptionProps = Omit<
  ComponentProps<typeof BaseDialog.Description>,
  "className"
> & {
  className?: string
}

export function DialogDescription({ className, ...props }: DialogDescriptionProps) {
  return (
    <BaseDialog.Description
      data-slot="dialog-description"
      className={cn("text-body text-secondary", className)}
      {...props}
    />
  )
}

export interface DialogPanelProps extends HTMLAttributes<HTMLDivElement> {
  scrollFade?: boolean
  compact?: boolean
}

export function DialogPanel({
  scrollFade = true,
  compact = false,
  className,
  ...props
}: DialogPanelProps) {
  return (
    <ScrollArea scrollFade={scrollFade} className="min-h-0 flex-1">
      <div
        data-slot="dialog-panel"
        className={cn(
          "flex flex-col px-5",
          compact ? "gap-3 py-4" : "gap-4 py-4",
          className,
        )}
        {...props}
      />
    </ScrollArea>
  )
}
