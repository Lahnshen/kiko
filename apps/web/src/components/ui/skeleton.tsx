import type { CSSProperties, HTMLAttributes, ReactNode } from "react"
import { cn } from "~/lib/utils"

interface Shared {
  /** Read to screen readers while loading, in the skeleton's place ("Loading routines"). */
  readonly label: string
  /** Optional stable identifier retained for API compatibility. */
  readonly id?: string
  readonly className?: string
  readonly style?: CSSProperties
}

/** Loading while `data` is null or undefined (or `loading` is set); `sample` preserves exact layout geometry. */
export type SkeletonProps<T> = Shared & {
  readonly data: T | null | undefined
  readonly sample: T
  readonly loading?: boolean
  readonly children: (data: T) => ReactNode
}

/**
 * First-party zero-JS skeleton wrapper (no runtime DOM cloning or TreeWalker).
 * When loading, renders the real layout structure with sample data styled via GPU-composited `.tk-skel` shimmer.
 */
export function Skeleton<T>({ data, sample, loading, children, label, className, style }: SkeletonProps<T>) {
  const waiting = loading === true || data === null || data === undefined
  if (!waiting) {
    if (!className && !style) return <>{children(data)}</>
    return (
      <div className={className} style={style}>
        {children(data)}
      </div>
    )
  }
  return (
    <div
      data-tk-skeleton=""
      aria-busy="true"
      aria-label={label}
      className={cn("pointer-events-none select-none", className)}
      style={style}
    >
      {children(sample)}
    </div>
  )
}

/** Single-line text bar primitive with X.com-style 8% fg alpha base and 30vw GPU-composited shimmer. */
export function SkeletonLine({ className, ...props }: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      data-slot="skeleton-line"
      aria-hidden="true"
      className={cn("tk-skel block h-3.5 rounded-[var(--yk-radius-control)]", className)}
      {...props}
    />
  )
}

/** Circular avatar / icon placeholder with GPU-composited shimmer. */
export function SkeletonCircle({ className, ...props }: HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      data-slot="skeleton-circle"
      aria-hidden="true"
      className={cn("tk-skel block shrink-0 rounded-full", className)}
      {...props}
    />
  )
}

/** Surface / card block placeholder with GPU-composited shimmer. */
export function SkeletonCard({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-slot="skeleton-card"
      aria-hidden="true"
      className={cn("tk-skel rounded-[var(--yk-radius-card)]", className)}
      {...props}
    />
  )
}
