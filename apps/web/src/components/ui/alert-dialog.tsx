import type { ComponentProps, HTMLAttributes, ReactNode } from "react"
import { AlertDialog as BaseAlertDialog } from "@base-ui/react/alert-dialog"
import { cn } from "~/lib/utils"
import {
  DIALOG_BACKDROP_CLASS,
  DIALOG_MOBILE_SHEET_CLASS,
  DIALOG_POPUP_CLASS,
  DIALOG_VIEWPORT_CLASS,
} from "./dialog"

export const AlertDialog = BaseAlertDialog.Root
export type AlertDialogProps = ComponentProps<typeof BaseAlertDialog.Root>

export type AlertDialogTriggerProps = ComponentProps<typeof BaseAlertDialog.Trigger>

export const AlertDialogClose = BaseAlertDialog.Close
export type AlertDialogCloseProps = ComponentProps<typeof BaseAlertDialog.Close>

export interface AlertDialogPopupProps
  extends Omit<ComponentProps<typeof BaseAlertDialog.Popup>, "className"> {
  className?: string
  backdropClassName?: string
  viewportClassName?: string
  bottomStickOnMobile?: boolean
  children?: ReactNode
}

export function AlertDialogPopup({
  className,
  backdropClassName,
  viewportClassName,
  bottomStickOnMobile = true,
  children,
  ...props
}: AlertDialogPopupProps) {
  return (
    <BaseAlertDialog.Portal>
      <BaseAlertDialog.Backdrop
        data-slot="alert-dialog-backdrop"
        className={cn(DIALOG_BACKDROP_CLASS, backdropClassName)}
      />
      <BaseAlertDialog.Viewport
        data-slot="alert-dialog-viewport"
        className={cn(DIALOG_VIEWPORT_CLASS, viewportClassName)}
      >
        <BaseAlertDialog.Popup
          data-slot="alert-dialog-popup"
          className={cn(
            DIALOG_POPUP_CLASS,
            bottomStickOnMobile && DIALOG_MOBILE_SHEET_CLASS,
            className,
          )}
          {...props}
        >
          {children}
        </BaseAlertDialog.Popup>
      </BaseAlertDialog.Viewport>
    </BaseAlertDialog.Portal>
  )
}

export function AlertDialogHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="alert-dialog-header"
      className={cn(
        "flex min-h-0 flex-col gap-1.5 px-5 pt-4 pb-4 text-center sm:text-left",
        className,
      )}
      {...props}
    />
  )
}

export function AlertDialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 bg-transparent px-5 pt-0 pb-4 sm:flex-row sm:justify-end",
        className,
      )}
      {...props}
    />
  )
}

export type AlertDialogTitleProps = Omit<
  ComponentProps<typeof BaseAlertDialog.Title>,
  "className"
> & {
  className?: string
}

export function AlertDialogTitle({ className, ...props }: AlertDialogTitleProps) {
  return (
    <BaseAlertDialog.Title
      data-slot="alert-dialog-title"
      className={cn(
        "wrap-anywhere shrink-0 font-semibold text-title leading-snug text-primary",
        className,
      )}
      {...props}
    />
  )
}

export type AlertDialogDescriptionProps = Omit<
  ComponentProps<typeof BaseAlertDialog.Description>,
  "className"
> & {
  className?: string
}

export function AlertDialogDescription({ className, ...props }: AlertDialogDescriptionProps) {
  return (
    <BaseAlertDialog.Description
      data-slot="alert-dialog-description"
      className={cn(
        "wrap-anywhere max-h-[min(24rem,60dvh)] min-h-0 overflow-y-auto overscroll-contain text-body text-secondary select-text",
        className,
      )}
      {...props}
    />
  )
}
