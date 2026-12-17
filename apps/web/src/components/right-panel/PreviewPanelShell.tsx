import {
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEventHandler,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { cancelTranscriptMotion } from "~/chat/transcript/stream-motion"
import {
  type PreviewPanelInlineSize,
  usePreviewPanelInlineSize,
} from "~/hooks/usePreviewPanelInlineSize"
import { RESIZABLE_WIDTH_PROPERTY } from "~/hooks/useResizableWidth"
import { cn } from "~/lib/utils"
import { holdFrame } from "~/shell/resize"

import { RightPanelResizeHandle } from "./RightPanelResizeHandle"

export type PreviewPanelMode = "inline" | "sheet" | "sidebar" | "embedded"

interface PreviewPanelShellProps {
  mode: PreviewPanelMode
  maximized?: boolean
  inlineSize?: PreviewPanelInlineSize
  open?: boolean
  /** Resolve the return target after unmount, when controls hidden by the panel are visible again. */
  restoreFocusOnUnmount?: (origin: HTMLElement | null) => HTMLElement | null
  /** Use a distinct key per surface to keep remembered widths independent. */
  widthStorageKey?: string
  defaultWidth?: number
  onMouseDown?: MouseEventHandler<HTMLDivElement>
  onMouseUp?: MouseEventHandler<HTMLDivElement>
  children: ReactNode
}

/**
 * Ported from t3code:apps/web/src/components/preview/PreviewPanelShell.tsx.
 * Adaptations: `gt-react` and the workspace-area focus attributes are stripped;
 * `canReturnFocusTo` is inlined for Kiko (no workspace areas); the collapse
 * animation is unconditional because Kiko has no `data-panel-animations` flag.
 */
export function PreviewPanelShell(props: PreviewPanelShellProps) {
  if (props.inlineSize) {
    return <PreviewPanelShellFrame {...props} inlineSize={props.inlineSize} />
  }

  return <ResizablePreviewPanelShell {...props} />
}

function ResizablePreviewPanelShell(props: PreviewPanelShellProps) {
  const inlineSize = usePreviewPanelInlineSize({
    enabled: props.mode === "inline" && !props.maximized,
    widthStorageKey: props.widthStorageKey,
    defaultWidth: props.defaultWidth,
  })
  return <PreviewPanelShellFrame {...props} inlineSize={inlineSize} />
}

function canReturnFocusTo(element: HTMLElement) {
  const view = element.ownerDocument.defaultView
  if (!view) return false
  const style = view.getComputedStyle(element)
  if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
    return false
  }
  const rect = element.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0
}

// Prefers the element focus entered the panel from, falling back to the panel toggle.
function returnFocus(host: HTMLElement, origin: HTMLElement | null) {
  const { ownerDocument } = host
  // focus() is a no-op on a disabled origin, so activeElement says whether it took.
  if (origin?.isConnected && !host.contains(origin) && canReturnFocusTo(origin)) {
    origin.focus({ preventScroll: true })
    if (ownerDocument.activeElement === origin) return true
  }
  const toggle = ownerDocument.querySelector<HTMLButtonElement>("[data-right-panel-toggle]")
  toggle?.focus()
  return toggle !== null && ownerDocument.activeElement === toggle
}

// A pointer press on the toggle takes focus from the panel before its click closes it, and
// unmounting the panel moves the toggle, which drops that focus to the body.
function holdsPanelFocus(host: HTMLElement, pressedToggle: HTMLElement | null) {
  const { activeElement, body } = host.ownerDocument
  return (
    host.contains(activeElement) ||
    (pressedToggle !== null && (activeElement === pressedToggle || activeElement === body))
  )
}

function PreviewPanelShellFrame(
  props: PreviewPanelShellProps & { inlineSize: PreviewPanelInlineSize },
) {
  const isInline = props.mode === "inline"
  const collapsible = isInline && props.open !== undefined
  const restoreFocusOnUnmount = props.restoreFocusOnUnmount ?? collapsible
  const open = props.open ?? true
  const maximized = props.maximized ?? false
  const hostRef = useRef<HTMLDivElement | null>(null)
  const returnedFocus = useRef(false)
  const focusOrigin = useRef<HTMLElement | null>(null)
  const lastBlurred = useRef<EventTarget | null>(null)
  const pressedToggle = useRef<HTMLElement | null>(null)
  const { width, handlers, observeRow } = props.inlineSize
  // Keyboard resize override: the inline-size hook exposes no setter, so
  // arrow-key adjustments live here and are cleared when a pointer drag
  // (which commits through the hook) takes over.
  const [keyboardWidth, setKeyboardWidth] = useState<number | null>(null)
  const resizeMinWidth = 360
  const resizeMaxWidth = Math.max(
    resizeMinWidth,
    typeof window !== "undefined" ? Math.floor(window.innerWidth * 0.7) : 840,
  )
  const clampResizeWidth = (value: number) =>
    Math.max(resizeMinWidth, Math.min(resizeMaxWidth, Math.round(value)))
  const effectiveWidth = clampResizeWidth(keyboardWidth ?? width)
  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 64 : 16
    let next: number | null = null
    switch (event.key) {
      case "ArrowLeft":
        // Handle sits on the panel's left edge: moving it left widens the panel.
        next = effectiveWidth + step
        break
      case "ArrowRight":
        next = effectiveWidth - step
        break
      case "Home":
        next = resizeMinWidth
        break
      case "End":
        next = resizeMaxWidth
        break
      default:
        return
    }
    event.preventDefault()
    holdFrame("panel-resize")
    setKeyboardWidth(clampResizeWidth(next))
  }
  // Width animates only for an open or close. Any other width change disables
  // the transition in the same commit that changes the width, so the browser
  // never starts one; the next open or close re-enables it in its own commit,
  // so nothing waits for a paint.
  const [widthTransition, setWidthTransition] = useState(() => ({
    open,
    width,
    maximized,
    enabled: true,
  }))
  if (
    widthTransition.open !== open ||
    widthTransition.width !== width ||
    widthTransition.maximized !== maximized
  ) {
    setWidthTransition({
      open,
      width,
      maximized,
      enabled: widthTransition.open !== open,
    })
  }
  const suppressWidthTransition = collapsible && !widthTransition.enabled
  const attachHost = (host: HTMLDivElement) => {
    hostRef.current = host
    const stopObservingRow = observeRow(host)
    return () => {
      hostRef.current = null
      stopObservingRow()
    }
  }
  // React focus events, unlike a listener added in attachHost, also see content that focuses
  // itself while mounting. Focus moving within the panel, portalled menus included, first
  // blurs an element of it.
  const rememberFocusOrigin = (event: FocusEvent<HTMLDivElement>) => {
    const from = event.relatedTarget
    if (from === null || from === lastBlurred.current) return
    focusOrigin.current = from instanceof HTMLElement ? from : null
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- on unmount, returns DOM focus to where it came from if removal dropped it on the body
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- restores DOM focus to the toggle when the panel unmounts
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host || !restoreFocusOnUnmount) return
    return () => {
      const heldFocus = holdsPanelFocus(host, pressedToggle.current)
      if (!heldFocus && !returnedFocus.current) return
      const toggle = heldFocus ? pressedToggle.current : null
      const origin = focusOrigin.current
      // Unmount moves the toggle; restore focus at its committed location if removal sent focus to body.
      queueMicrotask(() => {
        const active = host.ownerDocument.activeElement
        if (active === host.ownerDocument.body || (toggle !== null && active === toggle)) {
          returnFocus(
            host,
            typeof restoreFocusOnUnmount === "function" ? restoreFocusOnUnmount(origin) : origin,
          )
        }
      })
    }
  }, [restoreFocusOnUnmount, hostRef])
  // Pause transcript ResizeObserver forced layout sync while the panel's width transition runs.
  const prevOpenRef = useRef(open)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- marks html[data-right-panel-transition] while the inline panel animates and notifies the transcript when settled
  useLayoutEffect(() => {
    if (!collapsible || prevOpenRef.current === open) return
    prevOpenRef.current = open
    const root = document.documentElement
    const host = hostRef.current
    root.dataset.rightPanelTransition = "1"
    cancelTranscriptMotion()
    let done = false
    const finish = () => {
      if (done) return
      done = true
      window.clearTimeout(timer)
      host?.removeEventListener("transitionend", onTransitionEnd)
      delete root.dataset.rightPanelTransition
      window.dispatchEvent(new CustomEvent("kiko:right-panel-settled"))
    }
    const onTransitionEnd = (event: TransitionEvent) => {
      if (event.target === host && event.propertyName === "width") finish()
    }
    host?.addEventListener("transitionend", onTransitionEnd)
    const timer = window.setTimeout(finish, 240)
    return () => {
      window.clearTimeout(timer)
      host?.removeEventListener("transitionend", onTransitionEnd)
      delete root.dataset.rightPanelTransition
    }
  }, [collapsible, open])
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves focus out of the host and sets inert on it before a collapse paints
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- moves DOM focus out before the collapsed panel goes inert
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return
    const collapsed = collapsible && !open
    if (!collapsed) returnedFocus.current = false
    // Move focus before making its current owner inert, while the toggle is reachable.
    if (collapsed && holdsPanelFocus(host, pressedToggle.current)) {
      returnedFocus.current = returnFocus(host, focusOrigin.current)
    }
    // An origin and a press belong to one open; the next one records its own.
    if (collapsed) {
      focusOrigin.current = null
      pressedToggle.current = null
    }
    host.toggleAttribute("inert", collapsed)
  }, [collapsible, open, hostRef])
  return (
    <div
      ref={attachHost}
      onFocus={rememberFocusOrigin}
      onBlur={(event) => {
        lastBlurred.current = event.target
        const to = event.relatedTarget
        // :active is set by the press itself, so keyboard focus on the toggle keeps it.
        pressedToggle.current =
          to instanceof HTMLElement && to.matches("[data-right-panel-toggle]:active") ? to : null
      }}
      data-workspace-unavailable={collapsible && !open ? "true" : undefined}
      onMouseDown={props.onMouseDown}
      onMouseUp={props.onMouseUp}
      className={cn(
        "relative flex h-full min-h-0 min-w-0 max-w-full flex-col self-stretch bg-page",
        isInline
          ? maximized
            ? // Maximizing meets the sidebar border or window edge; omit the duplicate border.
              "flex-1"
            : collapsible && !open
              ? "shrink-0 border-l-0"
              : "shrink-0 border-l border-hairline"
          : "w-full",
        collapsible && "transition-[width] duration-[180ms] ease-snap will-change-[width]",
        collapsible && open && "starting:w-0!",
        collapsible && !open && "pointer-events-none",
      )}
      style={
        isInline
          ? ({
              [RESIZABLE_WIDTH_PROPERTY]: `${effectiveWidth}px`,
              width: maximized
                ? "100%"
                : collapsible && !open
                  ? "0px"
                  : `var(${RESIZABLE_WIDTH_PROPERTY})`,
              transitionDuration: suppressWidthTransition ? "0ms" : undefined,
            } as CSSProperties)
          : undefined
      }
      data-preview-panel-mode={props.mode}
      data-preview-panel-maximized={maximized ? "true" : "false"}
    >
      {isInline && !maximized ? (
        <RightPanelResizeHandle
          handlers={{
            ...handlers,
            onPointerDown: (event) => {
              setKeyboardWidth(null)
              handlers.onPointerDown(event)
            },
          }}
          tabIndex={0}
          aria-label="Resize right panel"
          aria-valuenow={effectiveWidth}
          aria-valuemin={resizeMinWidth}
          aria-valuemax={resizeMaxWidth}
          onKeyDown={handleResizeKeyDown}
        />
      ) : null}
      {/* Content stays pinned to the right edge, so closing uncovers the chat
          instead of sliding the tab bar under the title bar controls. The width
          is passed through explicitly because the property does not inherit. */}
      <div
        className={cn(
          "h-full min-h-0 w-full",
          collapsible && "overflow-clip",
          collapsible && !maximized && "flex justify-end [--resizable-width:inherit]",
        )}
      >
        <div
          className={cn(
            "flex h-full min-h-0 min-w-0 flex-col",
            collapsible && !maximized && "shrink-0 [--resizable-width:inherit] [contain:layout_paint]",
          )}
          style={
            collapsible && !maximized
              ? { width: `calc(var(${RESIZABLE_WIDTH_PROPERTY}) - 1px)` }
              : undefined
          }
        >
          {props.children}
        </div>
      </div>
    </div>
  )
}
