import { type ReactNode } from "react"

import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "~/components/ui/sheet"

/**
 * Ported from t3code:apps/web/src/components/RightPanelSheet.tsx.
 * Adaptations: `gt-react` copy replaced with plain English, and the `wco:`
 * window-controls-overlay classes are dropped (Kiko has no WCO titlebar).
 */
export function RightPanelSheet(props: {
  animationDurationMs: number
  children: ReactNode
  open: boolean
  onClose: () => void
}) {
  return (
    <Sheet
      open={props.open}
      onOpenChange={(open, eventDetails) => {
        if (open) return
        // Base UI's dismiss handler fires on held Esc repeats after a nested popup closes.
        if (eventDetails.reason === "escape-key" && eventDetails.event.repeat) {
          return eventDetails.cancel()
        }
        props.onClose()
      }}
    >
      <SheetPopup
        transitionDurationMs={props.animationDurationMs}
        side="right"
        showCloseButton={false}
        keepMounted
        className="w-[min(42vw,28rem)] min-w-80 max-w-[28rem] max-[760px]:w-[min(88vw,24rem)] max-[760px]:min-w-0"
      >
        <SheetHeader className="sr-only">
          <SheetTitle>Workspace panel</SheetTitle>
        </SheetHeader>
        {props.children}
      </SheetPopup>
    </Sheet>
  )
}
