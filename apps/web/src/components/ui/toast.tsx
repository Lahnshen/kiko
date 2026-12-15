import { Alert02Icon, AlertCircleIcon, ArrowDown01Icon, ArrowUp01Icon, Cancel01Icon, CheckmarkCircle02Icon, Copy01Icon, InformationCircleIcon, Loading03Icon, Tick02Icon } from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { Toast } from "@base-ui/react/toast"
import { useEffect, useState, type CSSProperties, type ComponentProps, type ComponentPropsWithoutRef, type KeyboardEvent, type ReactNode } from "react"

import { cn } from "~/lib/utils"
import { useActiveThreadId, useAppStore, type AppStoreState } from "~/state/app-store"
import { Button, buttonVariants, type ButtonVariant } from "./button"
import { TooltipLabel } from "./tooltip"
import {
  buildVisibleToastLayout,
  hasVisibleToastAction,
  shouldHideCollapsedToastContent,
  shouldRenderThreadScopedToast,
} from "./toast.logic"
import { isClipboardUnavailable, writeTextToClipboard } from "~/lib/clipboard"
import { unless } from "~/lib/expected"

/**
 * Thread-aware toast payload, ported 1:1 from T3 Code's `ThreadToastData`.
 * Kiko's thread scope is the active thread id (a plain string), so `threadId`
 * replaces T3 Code's `ScopedThreadRef`.
 */
export type ThreadToastData = {
  threadId?: string | null
  leadingIcon?: ReactNode
  tooltipStyle?: boolean
  onClose?: (() => void) | undefined
  dismissAfterVisibleMs?: number
  hideCopyButton?: boolean
  additionalActions?: ReadonlyArray<{
    id: string
    props: ComponentPropsWithoutRef<"button">
  }>
  secondaryActionProps?: ComponentPropsWithoutRef<"button">
  secondaryActionVariant?: ButtonVariant
  /** The description is written for the user and must be read whole, so long errors keep it unclamped. */
  fullDescription?: boolean
  expandableContent?: ReactNode
  expandableLabels?: { expand?: string; collapse?: string }
  expandableDescriptionTrigger?: boolean
  actionLayout?: "inline" | "stacked-end"
  actionVariant?: ButtonVariant
}

type BaseToastManager = ReturnType<typeof Toast.createToastManager<ThreadToastData>>
type ToastManagerListener = Parameters<BaseToastManager[" subscribe"]>[0]
type ToastManagerEvent = Parameters<ToastManagerListener>[0]

/**
 * base-ui's manager drops events while no provider is subscribed. App services raise toasts
 * from before the first render (and while the root error view replaces the providers), so hold
 * those until a provider listens.
 */
function createBufferedToastManager(): BaseToastManager {
  const manager = Toast.createToastManager<ThreadToastData>()
  const listeners = new Set<ToastManagerListener>()
  const pending: ToastManagerEvent[] = []
  manager[" subscribe"]((event) => {
    if (listeners.size === 0) {
      pending.push(event)
      return
    }
    for (const listener of listeners) listener(event)
  })
  return {
    ...manager,
    " subscribe"(listener) {
      listeners.add(listener)
      for (const event of pending.splice(0)) listener(event)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export const toastManager = createBufferedToastManager()
export const anchoredToastManager = createBufferedToastManager()
type ToastId = ReturnType<typeof toastManager.add>
const threadToastVisibleTimeoutRemainingMs = new Map<ToastId, number>()

type ToastIconComponent = (props: { className?: string }) => ReactNode

const TOAST_ICONS: Record<string, ToastIconComponent> = {
  error: (props) => <AppIcon icon={AlertCircleIcon} size={24} {...props} />,
  info: (props) => <AppIcon icon={InformationCircleIcon} size={24} {...props} />,
  loading: (props) => <AppIcon icon={Loading03Icon} size={24} className={cn(props.className, "animate-spin")} />,
  success: (props) => <AppIcon icon={CheckmarkCircle02Icon} size={24} {...props} />,
  warning: (props) => <AppIcon icon={Alert02Icon} size={24} {...props} />,
}

const ERROR_DESCRIPTION_CLAMP_MIN_CHARS = 180
function errorDescriptionClampClass(
  type: unknown,
  description: unknown,
  fullDescription: boolean | undefined,
): string | undefined {
  if (fullDescription || type !== "error" || typeof description !== "string") {
    return undefined
  }
  if (description.length < ERROR_DESCRIPTION_CLAMP_MIN_CHARS) {
    return undefined
  }
  return "line-clamp-4"
}

const toastCornerDismissClass = "absolute z-20 -top-1.5 -right-1.5"
const toastCornerOrbClass = cn(
  "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-surface-popover text-secondary shadow-md outline-none backdrop-blur-sm",
  "transition-[color,background-color,box-shadow] hover:bg-fill-ghost-hover hover:text-primary",
  "focus-visible:shadow-focus",
)

function handleToastDismissClick(
  manager: typeof toastManager | typeof anchoredToastManager,
  toastId: ToastId,
  onClose: (() => void) | undefined,
) {
  onClose?.()
  manager.close(toastId)
}

function CopyErrorButton({ text }: { text: string }) {
  const [isCopied, flashIsCopied] = useFlash(2000)


  const label = isCopied ? "Copied error" : "Copy error"

  const handleCopy = () => {
    void writeTextToClipboard(text)
      .then(() => flashIsCopied(true))
      .catch(unless(isClipboardUnavailable))
  }

  return (
    <TooltipLabel label={label}>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={label}
        className="[--control-icon-color:currentColor] rounded-md text-secondary/80 hover:bg-transparent hover:text-secondary"
        onClick={handleCopy}
        type="button"
      >
        {isCopied ? <AppIcon icon={Tick02Icon} className="size-3 text-success" /> : <AppIcon icon={Copy01Icon} className="size-3" />}
      </Button>
    </TooltipLabel>
  )
}

const toastExpandablePanelClassName =
  "mt-2 max-h-40 min-h-0 overflow-y-auto overscroll-contain pr-0.5 select-text"

function ToastExpandableSection({
  children,
  labels,
}: {
  children: ReactNode
  labels: { expand?: string; collapse?: string }
}) {
  const [open, setOpen] = useState(false)
  const expandLabel = labels.expand ?? "Show details"
  const collapseLabel = labels.collapse ?? "Hide details"

  return (
    <div className="min-w-0">
      <button
        aria-expanded={open}
        className="inline-flex cursor-pointer items-center gap-1 rounded-md py-0.5 text-left text-caption font-medium text-secondary transition-colors hover:text-primary"
        onClick={() => setOpen((prev) => !prev)}
        type="button"
      >
        {open ? (
          <AppIcon icon={ArrowUp01Icon} className="size-3.5 shrink-0 opacity-80" strokeWidth={2.25} />
        ) : (
          <AppIcon icon={ArrowDown01Icon} className="size-3.5 shrink-0 opacity-80" strokeWidth={2.25} />
        )}
        {open ? collapseLabel : expandLabel}
      </button>
      {open ? <div className={toastExpandablePanelClassName}>{children}</div> : null}
    </div>
  )
}

function ToastDescriptionAndExpandable({
  toastData,
  toastDescription,
  toastType,
}: {
  toastData: ThreadToastData | undefined
  toastDescription: unknown
  toastType: unknown
}) {
  const expandableContent = toastData?.expandableContent
  const labels = toastData?.expandableLabels ?? {}
  const descriptionTrigger = toastData?.expandableDescriptionTrigger ?? false
  const descriptionClassName = cn(
    "min-w-0 select-text wrap-break-word text-secondary",
    errorDescriptionClampClass(toastType, toastDescription, toastData?.fullDescription),
  )
  const [open, setOpen] = useState(false)

  if (!expandableContent) {
    return <Toast.Description className={descriptionClassName} data-slot="toast-description" />
  }

  if (!descriptionTrigger) {
    return (
      <>
        <Toast.Description className={descriptionClassName} data-slot="toast-description" />
        <ToastExpandableSection labels={labels}>{expandableContent}</ToastExpandableSection>
      </>
    )
  }

  const expandLabel = labels.expand ?? "Show details"
  const collapseLabel = labels.collapse ?? "Hide details"

  const toggle = () => setOpen((value) => !value)
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      toggle()
    }
  }

  return (
    <>
      <TooltipLabel label={open ? collapseLabel : expandLabel}>
        <div
          aria-label={open ? collapseLabel : expandLabel}
          aria-expanded={open}
          className={cn(
            "group flex w-full min-w-0 cursor-pointer items-start gap-1.5 rounded-sm text-left outline-none",
            "transition-colors hover:bg-fill-ghost-hover",
            "focus-visible:shadow-focus",
          )}
          onClick={toggle}
          onKeyDown={onKeyDown}
          role="button"
          tabIndex={0}
        >
          <div className="min-w-0 flex-1">
            <Toast.Description
              className={cn(
                "min-w-0 select-none wrap-break-word text-secondary",
                errorDescriptionClampClass(
                  toastType,
                  toastDescription,
                  toastData?.fullDescription,
                ),
                "underline-offset-2 decoration-secondary/60 group-hover:underline",
              )}
              data-slot="toast-description"
            />
          </div>
          {open ? (
            <AppIcon icon={ArrowUp01Icon}
              aria-hidden
              className="size-3.5 h-lh shrink-0 text-secondary opacity-80"
              strokeWidth={2.25}
            />
          ) : (
            <AppIcon icon={ArrowDown01Icon}
              aria-hidden
              className="size-3.5 h-lh shrink-0 text-secondary opacity-80"
              strokeWidth={2.25}
            />
          )}
        </div>
      </TooltipLabel>
      {open ? <div className={toastExpandablePanelClassName}>{expandableContent}</div> : null}
    </>
  )
}

interface ToastBodyDescriptor {
  readonly Icon: ToastIconComponent | null | undefined
  readonly stackedActionLayout: boolean
  readonly actionVariant: ButtonVariant
  readonly secondaryActionVariant: ButtonVariant
  readonly copyErrorText: string | null
  readonly hasTrailingControls: boolean
  readonly inlineContentEndPad: string
}

function deriveToastBodyDescriptor(toast: {
  readonly type?: string | undefined
  readonly description?: unknown
  readonly actionProps?: unknown
  readonly data?: ThreadToastData | undefined
}): ToastBodyDescriptor {
  const Icon = toast.type ? TOAST_ICONS[toast.type] : null
  const stackedActionLayout =
    hasVisibleToastAction(toast.actionProps) && toast.data?.actionLayout === "stacked-end"
  const actionVariant: ButtonVariant = toast.data?.actionVariant ?? "primary"
  const secondaryActionVariant: ButtonVariant = toast.data?.secondaryActionVariant ?? "secondary"
  const copyErrorText =
    toast.type === "error" && typeof toast.description === "string" && !toast.data?.hideCopyButton
      ? toast.description
      : null
  const hasAdditionalActions = (toast.data?.additionalActions?.length ?? 0) > 0
  const hasSecondaryAction = toast.data?.secondaryActionProps !== undefined
  const hasTrailingControls =
    copyErrorText !== null ||
    hasVisibleToastAction(toast.actionProps) ||
    hasAdditionalActions ||
    hasSecondaryAction
  const inlineContentEndPad = hasTrailingControls ? "pr-6" : "pr-3.5"
  return {
    Icon,
    stackedActionLayout,
    actionVariant,
    secondaryActionVariant,
    copyErrorText,
    hasTrailingControls,
    inlineContentEndPad,
  }
}

interface ToastBodyContentProps extends ToastBodyDescriptor {
  readonly actionProps: { readonly children?: ReactNode } | undefined
  readonly toastData: ThreadToastData | undefined
  readonly toastDescription: unknown
  readonly toastType: unknown
}

function ToastBodyContent({
  stackedActionLayout,
  Icon,
  copyErrorText,
  actionProps,
  actionVariant,
  secondaryActionVariant,
  hasTrailingControls,
  toastData,
  toastDescription,
  toastType,
}: ToastBodyContentProps) {
  const additionalActions = toastData?.additionalActions ?? []
  const secondaryActionProps = toastData?.secondaryActionProps
  const leadingIcon = toastData?.leadingIcon
  const { className: secondaryActionClassName, ...secondaryActionRest } =
    secondaryActionProps ?? {}

  return (
    <>
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-col gap-0.5",
          stackedActionLayout ? "pr-5" : "flex-1",
        )}
      >
        <div
          className={cn("flex min-w-0 gap-2", !stackedActionLayout && !hasTrailingControls && "pr-6")}
        >
          {leadingIcon ? (
            <div
              className="flex h-lh w-4 shrink-0 items-center justify-center"
              data-slot="toast-icon"
            >
              {leadingIcon}
            </div>
          ) : Icon ? (
            <div
              className="[&>svg]:h-lh [&>svg]:w-4 [&_svg]:pointer-events-none [&_svg]:shrink-0"
              data-slot="toast-icon"
            >
              <Icon className="in-data-[type=error]:text-danger in-data-[type=info]:text-accent in-data-[type=success]:text-success in-data-[type=warning]:text-warning in-data-[type=loading]:opacity-80" />
            </div>
          ) : null}
          <Toast.Title className="min-w-0 wrap-break-word font-medium" data-slot="toast-title" />
        </div>
        <ToastDescriptionAndExpandable
          toastData={toastData}
          toastDescription={toastDescription}
          toastType={toastType}
        />
      </div>
      {hasTrailingControls ? (
        <div
          className={cn(
            "flex items-center gap-1.5",
            stackedActionLayout ? "w-full flex-wrap justify-end" : "shrink-0",
          )}
        >
          {copyErrorText !== null ? <CopyErrorButton text={copyErrorText} /> : null}
          {additionalActions.map(({ id, props: { className, ...props } }) => (
            <Button
              {...props}
              className={className}
              key={id}
              size="xs"
              type="button"
              variant={secondaryActionVariant}
            />
          ))}
          {secondaryActionProps ? (
            <Button
              {...secondaryActionRest}
              className={secondaryActionClassName}
              size="xs"
              type="button"
              variant={secondaryActionVariant}
            />
          ) : null}
          {hasVisibleToastAction(actionProps) ? (
            <Toast.Action
              className={cn(buttonVariants({ size: "xs", variant: actionVariant }), "shrink-0")}
              data-slot="toast-action"
            >
              {actionProps?.children}
            </Toast.Action>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

export type ToastPosition =
  | "top-left"
  | "top-center"
  | "top-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right"

interface ToastProviderProps extends Toast.Provider.Props {
  position?: ToastPosition
}

function ThreadToastVisibleAutoDismiss({
  toastId,
  dismissAfterVisibleMs,
}: {
  toastId: ToastId
  dismissAfterVisibleMs: number | undefined
}) {
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- dismiss timer that runs only while the toast and the page are visible
  useEffect(() => {
    if (!dismissAfterVisibleMs || dismissAfterVisibleMs <= 0) return
    if (typeof window === "undefined" || typeof document === "undefined") return

    let remainingMs = threadToastVisibleTimeoutRemainingMs.get(toastId) ?? dismissAfterVisibleMs
    let startedAtMs: number | null = null
    let timeoutId: number | null = null
    let closed = false

    const clearTimer = () => {
      if (timeoutId === null) return
      window.clearTimeout(timeoutId)
      timeoutId = null
    }

    const closeToast = () => {
      if (closed) return
      closed = true
      threadToastVisibleTimeoutRemainingMs.delete(toastId)
      toastManager.close(toastId)
    }

    const pause = () => {
      if (startedAtMs === null) return
      remainingMs = Math.max(0, remainingMs - (Date.now() - startedAtMs))
      startedAtMs = null
      clearTimer()
      threadToastVisibleTimeoutRemainingMs.set(toastId, remainingMs)
    }

    const start = () => {
      if (closed || startedAtMs !== null) return
      if (remainingMs <= 0) {
        closeToast()
        return
      }
      startedAtMs = Date.now()
      clearTimer()
      timeoutId = window.setTimeout(() => {
        remainingMs = 0
        startedAtMs = null
        closeToast()
      }, remainingMs)
    }

    const syncTimer = () => {
      const shouldRun = document.visibilityState === "visible" && document.hasFocus()
      if (shouldRun) {
        start()
        return
      }
      pause()
    }

    syncTimer()
    document.addEventListener("visibilitychange", syncTimer)
    window.addEventListener("focus", syncTimer)
    window.addEventListener("blur", syncTimer)

    return () => {
      document.removeEventListener("visibilitychange", syncTimer)
      window.removeEventListener("focus", syncTimer)
      window.removeEventListener("blur", syncTimer)
      pause()
      clearTimer()
    }
  }, [dismissAfterVisibleMs, toastId])

  return null
}

const consumeToastEscape: NonNullable<
  ComponentProps<typeof Toast.Root>["onKeyDown"]
> = (event) => {
  if (event.key !== "Escape" || !event.currentTarget.contains(document.activeElement)) return
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
    event.preventBaseUIHandler()
    return
  }
  event.preventDefault()
  event.nativeEvent.stopPropagation()
}

export function ToastProvider({ children, position = "top-right", ...props }: ToastProviderProps) {
  return (
    <Toast.Provider toastManager={toastManager} {...props}>
      {children}
      <Toasts position={position} />
    </Toast.Provider>
  )
}

function Toasts({ position }: { position: ToastPosition }) {
  const { toasts } = Toast.useToastManager<ThreadToastData>()
  const activeThreadId = useActiveThreadId()
  const isTop = position.startsWith("top")
  const visibleToasts = toasts.filter((toast) =>
    shouldRenderThreadScopedToast(toast.data, activeThreadId),
  )
  const visibleToastLayout = buildVisibleToastLayout(visibleToasts)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- prunes the module-level timeout map for toasts that are gone
  useEffect(() => {
    const activeToastIds = new Set(toasts.map((toast) => toast.id))
    for (const toastId of threadToastVisibleTimeoutRemainingMs.keys()) {
      if (!activeToastIds.has(toastId)) {
        threadToastVisibleTimeoutRemainingMs.delete(toastId)
      }
    }
  }, [toasts])

  return (
    <Toast.Portal data-slot="toast-portal">
      <Toast.Viewport
        aria-label="Notifications"
        className={cn(
          "fixed z-100 mx-auto flex w-[calc(100%-var(--toast-inset)*2)] max-w-90 [--toast-header-offset:var(--workspace-topbar-height)] [--toast-inset:--spacing(4)] sm:[--toast-inset:--spacing(8)]",
          "data-[position*=top]:top-[calc(var(--toast-inset)+var(--toast-header-offset))]",
          "data-[position*=bottom]:bottom-(--toast-inset)",
          "data-[position*=left]:left-(--toast-inset)",
          "data-[position*=right]:right-(--toast-inset)",
          "data-[position*=center]:-translate-x-1/2 data-[position*=center]:left-1/2",
        )}
        data-position={position}
        data-slot="toast-viewport"
        style={
          {
            "--toast-frontmost-height": `${visibleToastLayout.frontmostHeight}px`,
          } as CSSProperties
        }
      >
        {visibleToastLayout.items.map(({ toast, visibleIndex, offsetY }) => {
          const hideCollapsedContent = shouldHideCollapsedToastContent(
            visibleIndex,
            visibleToastLayout.items.length,
          )
          const bodyDescriptor = deriveToastBodyDescriptor(toast)
          const { stackedActionLayout, inlineContentEndPad } = bodyDescriptor

          return (
            <Toast.Root
              className={cn(
                "dropdown-glass absolute z-[calc(9999-var(--toast-index))] w-full overflow-visible select-none rounded-lg text-primary shadow-xl shadow-black/25 [transition:transform_.5s_cubic-bezier(.22,1,.36,1),opacity_.5s,height_.15s]",
                "data-[position*=right]:right-0 data-[position*=right]:left-auto",
                "data-[position*=left]:right-auto data-[position*=left]:left-0",
                "data-[position*=center]:right-0 data-[position*=center]:left-0",
                "data-[position*=top]:top-0 data-[position*=top]:bottom-auto data-[position*=top]:origin-top",
                "data-[position*=bottom]:top-auto data-[position*=bottom]:bottom-0 data-[position*=bottom]:origin-bottom",
                "after:absolute after:left-0 after:h-[calc(var(--toast-gap)+1px)] after:w-full",
                "data-[position*=top]:after:top-full",
                "data-[position*=bottom]:after:bottom-full",
                visibleIndex > 0
                  ? "not-data-expanded:[--toast-calc-height:var(--toast-frontmost-height)] data-expanded:[--toast-calc-height:max(var(--toast-frontmost-height,var(--toast-height)),var(--toast-height))]"
                  : "[--toast-calc-height:max(var(--toast-frontmost-height,var(--toast-height)),var(--toast-height))]",
                "[--toast-gap:--spacing(3)] [--toast-peek:--spacing(3)] [--toast-scale:calc(max(0,1-(var(--toast-index)*.1)))] [--toast-shrink:calc(1-var(--toast-scale))]",
                // Base UI measures with height:auto; --toast-height as min-height would prevent shrinking.
                visibleIndex > 0
                  ? "not-data-expanded:h-(--toast-calc-height) data-expanded:h-auto"
                  : "h-auto",
                "data-[position*=top]:[--toast-calc-offset-y:calc(var(--toast-offset-y)+var(--toast-index)*var(--toast-gap)+var(--toast-swipe-movement-y))]",
                "data-[position*=bottom]:[--toast-calc-offset-y:calc(var(--toast-offset-y)*-1+var(--toast-index)*var(--toast-gap)*-1+var(--toast-swipe-movement-y))]",
                "data-[position*=top]:transform-[translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)+(var(--toast-index)*var(--toast-peek))+(var(--toast-shrink)*var(--toast-calc-height))))_scale(var(--toast-scale))]",
                "data-[position*=bottom]:transform-[translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)-(var(--toast-index)*var(--toast-peek))-(var(--toast-shrink)*var(--toast-calc-height))))_scale(var(--toast-scale))]",
                "data-limited:opacity-0",
                "data-position:data-expanded:transform-[translateX(var(--toast-swipe-movement-x))_translateY(var(--toast-calc-offset-y))]",
                "data-[position*=top]:data-starting-style:transform-[translateY(calc(-100%-var(--toast-inset)))]",
                "data-[position*=bottom]:data-starting-style:transform-[translateY(calc(100%+var(--toast-inset)))]",
                "data-[position*=top]:data-[position*=right]:data-starting-style:transform-[translateX(calc(100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
                "data-ending-style:opacity-0",
                "data-ending-style:not-data-limited:not-data-swipe-direction:transform-[translateY(calc(100%+var(--toast-inset)))]",
                "data-[position*=top]:data-[position*=right]:data-ending-style:not-data-limited:not-data-swipe-direction:transform-[translateX(calc(100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
                "data-ending-style:data-[swipe-direction=left]:transform-[translateX(calc(var(--toast-swipe-movement-x)-100%-var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
                "data-ending-style:data-[swipe-direction=right]:transform-[translateX(calc(var(--toast-swipe-movement-x)+100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
                "data-ending-style:data-[swipe-direction=up]:transform-[translateY(calc(var(--toast-swipe-movement-y)-100%-var(--toast-inset)))]",
                "data-ending-style:data-[swipe-direction=down]:transform-[translateY(calc(var(--toast-swipe-movement-y)+100%+var(--toast-inset)))]",
                "data-expanded:data-ending-style:data-[swipe-direction=left]:transform-[translateX(calc(var(--toast-swipe-movement-x)-100%-var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
                "data-expanded:data-ending-style:data-[swipe-direction=right]:transform-[translateX(calc(var(--toast-swipe-movement-x)+100%+var(--toast-inset)))_translateY(var(--toast-calc-offset-y))]",
                "data-expanded:data-ending-style:data-[swipe-direction=up]:transform-[translateY(calc(var(--toast-swipe-movement-y)-100%-var(--toast-inset)))]",
                "data-expanded:data-ending-style:data-[swipe-direction=down]:transform-[translateY(calc(var(--toast-swipe-movement-y)+100%+var(--toast-inset)))]",
              )}
              data-position={position}
              key={toast.id}
              onKeyDown={toast.transitionStatus === "ending" ? undefined : consumeToastEscape}
              style={
                {
                  "--toast-index": visibleIndex,
                  "--toast-offset-y": `${offsetY}px`,
                } as CSSProperties
              }
              swipeDirection={
                position.includes("center")
                  ? [isTop ? "up" : "down"]
                  : position.includes("left")
                    ? ["left", isTop ? "up" : "down"]
                    : ["right", isTop ? "up" : "down"]
              }
              toast={toast}
            >
              <ThreadToastVisibleAutoDismiss
                dismissAfterVisibleMs={toast.data?.dismissAfterVisibleMs}
                toastId={toast.id}
              />
              <div className={toastCornerDismissClass}>
                <button
                  aria-label="Dismiss notification"
                  className={toastCornerOrbClass}
                  data-slot="toast-close"
                  onClick={() =>
                    handleToastDismissClick(toastManager, toast.id, toast.data?.onClose)
                  }
                  type="button"
                >
                  <AppIcon icon={Cancel01Icon} className="size-3" strokeWidth={2.25} />
                </button>
              </div>
              <Toast.Content
                className={cn(
                  // overflow-x:clip preserves visible vertical overflow; hidden would force overflow-y:auto
                  // and clip detail panels.
                  "pointer-events-auto min-h-0 overflow-y-visible pl-3.5 text-body transition-opacity duration-250 [overflow-x:clip] data-expanded:opacity-100",
                  stackedActionLayout
                    ? "flex flex-col gap-2 py-2.5 pr-3.5"
                    : cn("py-3", "flex items-center justify-between gap-1.5", inlineContentEndPad),
                  hideCollapsedContent &&
                    "not-data-expanded:pointer-events-none not-data-expanded:opacity-0",
                )}
              >
                <ToastBodyContent
                  {...bodyDescriptor}
                  actionProps={toast.actionProps}
                  toastData={toast.data}
                  toastDescription={toast.description}
                  toastType={toast.type}
                />
              </Toast.Content>
            </Toast.Root>
          )
        })}
      </Toast.Viewport>
    </Toast.Portal>
  )
}

export function AnchoredToastProvider({ children, ...props }: Toast.Provider.Props) {
  return (
    <Toast.Provider toastManager={anchoredToastManager} {...props}>
      {children}
      <AnchoredToasts />
    </Toast.Provider>
  )
}

function AnchoredToasts() {
  const { toasts } = Toast.useToastManager<ThreadToastData>()
  const activeThreadId = useActiveThreadId()

  return (
    <Toast.Portal data-slot="toast-portal-anchored">
      <Toast.Viewport
        aria-label={undefined}
        className="outline-none"
        data-slot="toast-viewport-anchored"
        role={undefined}
      >
        {toasts
          .filter((toast) => shouldRenderThreadScopedToast(toast.data, activeThreadId))
          .map((toast) => {
            const tooltipStyle = toast.data?.tooltipStyle ?? false
            const positionerProps = toast.positionerProps
            const bodyDescriptor = deriveToastBodyDescriptor(toast)
            const { stackedActionLayout, inlineContentEndPad } = bodyDescriptor

            if (!positionerProps?.anchor) {
              return null
            }

            return (
              <Toast.Positioner
                className="z-100 max-w-[min(--spacing(64),var(--available-width))]"
                data-slot="toast-positioner"
                key={toast.id}
                sideOffset={positionerProps.sideOffset ?? 4}
                toast={toast}
              >
                <Toast.Root
                  className={cn(
                    "dropdown-glass relative overflow-visible text-balance text-primary text-caption shadow-xl shadow-black/25 transition-[scale,opacity] data-ending-style:scale-98 data-starting-style:scale-98 data-ending-style:opacity-0 data-starting-style:opacity-0",
                    tooltipStyle ? "rounded-md" : "rounded-lg",
                  )}
                  data-slot="toast-popup"
                  onKeyDown={toast.transitionStatus === "ending" ? undefined : consumeToastEscape}
                  toast={toast}
                >
                  {tooltipStyle ? (
                    <Toast.Content className="pointer-events-auto px-2 py-1">
                      <Toast.Title data-slot="toast-title" />
                    </Toast.Content>
                  ) : (
                    <>
                      <div className={toastCornerDismissClass}>
                        <button
                          aria-label="Dismiss notification"
                          className={toastCornerOrbClass}
                          data-slot="toast-close"
                          onClick={() =>
                            handleToastDismissClick(
                              anchoredToastManager,
                              toast.id,
                              toast.data?.onClose,
                            )
                          }
                          type="button"
                        >
                          <AppIcon icon={Cancel01Icon} className="size-3" strokeWidth={2.25} />
                        </button>
                      </div>
                      <Toast.Content
                        className={cn(
                          "pointer-events-auto min-h-0 overflow-y-visible pl-3.5 text-body [overflow-x:clip]",
                          stackedActionLayout
                            ? "flex flex-col gap-2 py-2.5 pr-3.5"
                            : cn(
                                "py-3",
                                "flex items-center justify-between gap-1.5",
                                inlineContentEndPad,
                              ),
                        )}
                      >
                        <ToastBodyContent
                          {...bodyDescriptor}
                          actionProps={toast.actionProps}
                          toastData={toast.data}
                          toastDescription={toast.description}
                          toastType={toast.type}
                        />
                      </Toast.Content>
                    </>
                  )}
                </Toast.Root>
              </Toast.Positioner>
            )
          })}
      </Toast.Viewport>
    </Toast.Portal>
  )
}

// ---------------------------------------------------------------------------
// Imperative API.
// ---------------------------------------------------------------------------

export type ToastType = "info" | "success" | "warning" | "error"

export interface ToastInput {
  readonly id?: string
  readonly type?: ToastType
  readonly title: ReactNode
  readonly description?: ReactNode
  readonly timeout?: number
  readonly priority?: "low" | "high"
  readonly actionProps?: ComponentPropsWithoutRef<"button">
  readonly data?: ThreadToastData
  readonly onClose?: () => void
  readonly onRemove?: () => void
}

function addToast(options: ToastInput): string {
  return toastManager.add({
    id: options.id,
    type: options.type ?? "info",
    title: options.title,
    description: options.description,
    timeout: options.timeout,
    priority: options.priority ?? (options.type === "error" ? "high" : "low"),
    actionProps: options.actionProps,
    data: options.data,
    onClose: options.onClose,
    onRemove: options.onRemove,
  })
}

export interface ToastFn {
  (options: ToastInput): string
  info: (title: string, description?: string) => string
  success: (title: string, description?: string) => string
  warning: (title: string, description?: string) => string
  error: (title: string, description?: string) => string
  dismiss: (id?: string) => void
  close: (id?: string) => void
  update: typeof toastManager.update
  promise: typeof toastManager.promise
}

export const toast: ToastFn = Object.assign(addToast, {
  info(title: string, description?: string): string {
    return addToast({ type: "info", title, description })
  },
  success(title: string, description?: string): string {
    return addToast({ type: "success", title, description })
  },
  warning(title: string, description?: string): string {
    return addToast({ type: "warning", title, description })
  },
  error(title: string, description?: string): string {
    return addToast({ type: "error", title, description })
  },
  dismiss(id?: string): void {
    toastManager.close(id)
  },
  close(id?: string): void {
    toastManager.close(id)
  },
  update: toastManager.update.bind(toastManager),
  promise: toastManager.promise.bind(toastManager),
})

let lastForwardedToastId = 0

function forwardAppToast(next: AppStoreState["lastToast"]): string | undefined {
  if (!next || next.id <= lastForwardedToastId) return undefined
  lastForwardedToastId = next.id
  return toast({
    type: next.type,
    title: next.title,
    description: next.description,
  })
}

useAppStore.subscribe((state, prevState) => {
  if (state.lastToast && state.lastToast !== prevState.lastToast) {
    forwardAppToast(state.lastToast)
  }
})

// ---------------------------------------------------------------------------
// Providers / viewport
// ---------------------------------------------------------------------------

export interface ToastViewportProps {
  limit?: number
  timeout?: number
  className?: string
  position?: ToastPosition
}

export { stackedThreadToast } from "./toastHelpers"
export type { StackedThreadToastOptions } from "./toastHelpers"

