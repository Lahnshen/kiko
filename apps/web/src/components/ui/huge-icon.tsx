import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react"
import type { ComponentProps, ReactElement } from "react"

export type HugeIconData = IconSvgElement

export interface AppIconProps
  extends Omit<ComponentProps<typeof HugeiconsIcon>, "icon" | "strokeWidth"> {
  readonly icon: IconSvgElement
  readonly strokeWidth?: number
}

/** Standard Hugeicons wrapper matching Kiko's stroke weight and sizing. */
export function AppIcon({ icon, strokeWidth = 1.5, size = 16, ...rest }: AppIconProps) {
  return <HugeiconsIcon icon={icon} strokeWidth={strokeWidth} size={size} aria-hidden="true" {...rest} />
}

export interface MoreDotsIconProps {
  readonly size?: number
  readonly className?: string
}

/** Three solid dots: Hugeicons' `MoreHorizontal` variants draw hollow stroked rings, not the filled ellipsis UI needs. */
export function MoreDotsIcon({ size = 16, className }: MoreDotsIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="5" cy="12" r="1.65" fill="currentColor" />
      <circle cx="12" cy="12" r="1.65" fill="currentColor" />
      <circle cx="19" cy="12" r="1.65" fill="currentColor" />
    </svg>
  )
}
