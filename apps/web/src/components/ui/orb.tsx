import { AlertCircleIcon, BubbleChatQuestionIcon, CheckmarkCircle02Icon, CircleIcon, DashedLineCircleIcon, Shield02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import type { HTMLAttributes } from "react"
import type { ChatStatus } from "~/lib/status"
import { cn } from "~/lib/utils"

export type OrbStatus = ChatStatus | "thinking" | "approval" | "done"
export type OrbSize = "sm" | "md" | "row" | "corner"

export const ORB_STATUS: Record<OrbStatus, { readonly label: string; readonly colorClass: string }> = {
  working: { label: "Working", colorClass: "text-accent" },
  thinking: { label: "Thinking", colorClass: "text-accent" },
  needs: { label: "Needs you", colorClass: "text-tint-violet" },
  approval: { label: "Approval", colorClass: "text-warning" },
  failed: { label: "Failed", colorClass: "text-danger" },
  done: { label: "Done", colorClass: "text-success" },
  idle: { label: "Idle", colorClass: "text-muted" },
}

const orbSizeClasses: Record<OrbSize, string> = {
  sm: "size-3",
  md: "size-4",
  row: "size-3",
  corner: "size-4 rounded-full bg-surface-sidebar p-0.5",
}

export interface OrbProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  status: OrbStatus
  size?: OrbSize
  label?: string
}

function StatusGlyph({ status }: { status: OrbStatus }) {
  switch (status) {
    case "working":
    case "thinking":
      return <AppIcon icon={DashedLineCircleIcon} className="size-full animate-spin" />
    case "needs":
      return <AppIcon icon={BubbleChatQuestionIcon} className="size-full" />
    case "approval":
      return <AppIcon icon={Shield02Icon} className="size-full" />
    case "failed":
      return <AppIcon icon={AlertCircleIcon} className="size-full" />
    case "done":
      return <AppIcon icon={CheckmarkCircle02Icon} className="size-full" />
    case "idle":
      return <AppIcon icon={CircleIcon} className="size-full opacity-50" />
    default: {
      const _exhaustive: never = status
      return _exhaustive
    }
  }
}

export function Orb({ status, size = "row", label, className, ...props }: OrbProps) {
  const meta = ORB_STATUS[status]

  return (
    <span
      data-slot="orb"
      data-status={status}
      data-size={size}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn(
        "pointer-events-none grid shrink-0 place-items-center select-none",
        orbSizeClasses[size],
        meta.colorClass,
        className,
      )}
      {...props}
    >
      <StatusGlyph status={status} />
    </span>
  )
}
