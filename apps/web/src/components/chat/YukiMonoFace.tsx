import { useMemo, type CSSProperties } from "react"
import { WORKING_FACE_COLOR, yukiMono } from "~/lib/yukiusagi/mono"
import "~/lib/yukiusagi/yukiMonoFace.css"
import { cn } from "~/lib/utils"

export type YukiFaceSize = 15 | 22 | 26 | 28
export type YukiFaceStatus = "queued" | "running" | "completed" | "failed" | "cancelled"

export interface YukiMonoFaceProps {
  /** Seed for yukiusagi(name): use the subagent title (fallback: taskId). */
  readonly name: string
  /** Persisted agent hue (agentHue(launchIndex)). Ignored while working. */
  readonly hue: string
  /** Current subagent lifecycle status. */
  readonly status: YukiFaceStatus
  /** Exact size per yuki-mono-faces.md: 15 (sidebar), 22 (rows/header/popover), 26-28 (right edge). */
  readonly size: YukiFaceSize
  /** Background colour behind the face — sets `--yk-bg` AND the status-dot ring colour. */
  readonly bg?: string
  /** Show the 7px bottom-right status dot (running #3B82F6, done #10B981). Default false. */
  readonly showDot?: boolean
  readonly className?: string
}

/** Statuses during which the face stays grey. Everything settled takes the agent's own hue. */
function isYukiFaceWorking(status: YukiFaceStatus): boolean {
  return status === "queued" || status === "running"
}

function statusDotColor(status: YukiFaceStatus): string | null {
  switch (status) {
    case "queued":
    case "running":
      return "#3B82F6"
    case "completed":
      return "#10B981"
    case "failed":
      return "var(--cds-fill-danger, #EF4444)"
    case "cancelled":
      return null
  }
}

/**
 * An agent's yukiusagi drawn as a line face. One colour (`currentColor`), 1.4px
 * non-scaling outlines, and closed shapes filled with the surface behind the face so
 * the back ear stays hidden. No container, background, border, ring, spin or pulse.
 */
export function YukiMonoFace({
  name,
  hue,
  status,
  size,
  bg = "var(--cds-page-bg)",
  showDot = false,
  className,
}: YukiMonoFaceProps) {
  const svg = useMemo(() => yukiMono(name), [name])
  const working = isYukiFaceWorking(status)
  const dotColor = showDot ? statusDotColor(status) : null

  return (
    <span
      className={cn("relative inline-flex shrink-0 items-center justify-center", className)}
      style={
        {
          width: size,
          height: size,
          color: working ? WORKING_FACE_COLOR : hue,
          "--yk-bg": bg,
        } as CSSProperties
      }
    >
      <span className="yk-line" dangerouslySetInnerHTML={{ __html: svg }} />
      {dotColor === null ? null : (
        <span
          aria-hidden="true"
          style={{
            position: "absolute",
            right: -2,
            bottom: 0,
            width: 7,
            height: 7,
            borderRadius: 9999,
            backgroundColor: dotColor,
            boxShadow: "0 0 0 2px var(--yk-bg)",
          }}
        />
      )}
    </span>
  )
}
