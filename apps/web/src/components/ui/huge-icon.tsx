import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react"
import type { ComponentProps, ReactElement } from "react"
import { useRegisteredIconOverride } from "~/packages/icon-registry"

export type HugeIconData = IconSvgElement

export interface AppIconProps
  extends Omit<ComponentProps<typeof HugeiconsIcon>, "icon" | "strokeWidth"> {
  readonly icon: IconSvgElement
  readonly name?: string
  readonly strokeWidth?: number
}

/** Standard Hugeicons wrapper matching Kiko's stroke weight and sizing. */
export function AppIcon({
  icon,
  name,
  strokeWidth = 1.5,
  size = 16,
  className,
  style,
  ...rest
}: AppIconProps) {
  const override = useRegisteredIconOverride(name)
  if (override) {
    return (
      <svg
        width={size}
        height={size}
        viewBox={override.viewBox ?? "0 0 24 24"}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        style={style}
        aria-hidden="true"
        focusable="false"
        data-icon-override={name}
        dangerouslySetInnerHTML={{ __html: override.svgInnerHtml }}
      />
    )
  }
  return (
    <HugeiconsIcon
      icon={icon}
      strokeWidth={strokeWidth}
      size={size}
      className={className}
      style={style}
      aria-hidden="true"
      {...rest}
    />
  )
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
