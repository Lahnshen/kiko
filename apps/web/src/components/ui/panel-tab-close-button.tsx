import { Cancel01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import type { ReactNode } from "react"
import { TooltipLabel } from "~/components/ui/tooltip"

interface PanelTabCloseButtonProps {
  children: ReactNode
  label: string
  onClick: () => void
  tooltip?: string
}

export function PanelTabCloseButton({
  children,
  label,
  onClick,
  tooltip,
}: PanelTabCloseButtonProps) {
  const button = (
    <button
      type="button"
      className="group/close relative flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm hover:bg-fill-ghost-hover"
      aria-label={label}
      onClick={onClick}
    >
      <span className="relative flex size-3 items-center justify-center group-hover/tab:hidden group-focus-visible/close:hidden pointer-coarse:hidden">
        {children}
      </span>
      <AppIcon icon={Cancel01Icon} className="hidden size-3 group-hover/tab:block group-focus-visible/close:block pointer-coarse:block" />
    </button>
  )

  if (!tooltip) return button

  return <TooltipLabel label={tooltip} render={button} />
}
