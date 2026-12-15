import { lazy, Suspense, type ComponentType, type CSSProperties, type ReactNode } from "react"

/**
 * skullet (https://skullet.lochie.me) draws a loading screen from the real component: it renders `sample` unseen,
 * measures every line of text, icon and image, and draws a bar exactly where each will be, so nothing moves when the
 * data lands. It holds a skeleton back 150 ms so a fast load never shows one, and reveals with its `sweep`: rows come in
 * behind one front at the shimmer's slant and pace. Its theme is the design's (index.css): surfaces keep, ink becomes white bars. Its code (~20 KB gz) stays out
 * of the first load: `preloadSkeletons` fetches it once the shell is idle, and until it arrives the sample holds its
 * space unseen.
 */
const loadSkullet = () => import("skullet/react")
/** skullet's Skeleton with its `sweep` reveal: content comes in behind one front at the shimmer's slant and pace. */
const Skullet = lazy(() =>
  loadSkullet().then(({ Skeleton: SkulletSkeleton, SkulletProvider }) => {
    const Measured = SkulletSkeleton as ComponentType<SkulletProps>
    const Swept = (props: SkulletProps) => (
      <SkulletProvider reveal="sweep">
        <Measured {...props} />
      </SkulletProvider>
    )
    return { default: Swept }
  }),
)

export const preloadSkeletons = (): void => void loadSkullet()

interface SkulletProps {
  readonly data?: unknown
  readonly sample?: unknown
  readonly loading?: boolean
  readonly id?: string
  readonly label?: string
  readonly className?: string
  readonly style?: CSSProperties
  readonly children: ReactNode | ((data: unknown) => ReactNode)
}

interface Shared {
  /** Read to screen readers while loading, in the skeleton's place ("Loading routines"). */
  readonly label: string
  /** Remembers the skeleton's shape across visits under this key. */
  readonly id?: string
  readonly className?: string
  readonly style?: CSSProperties
}

/** Loading while `data` is null or undefined (or `loading` is set); `sample` stands in to draw the skeleton. */
export type SkeletonProps<T> = Shared & {
  readonly data: T | null | undefined
  readonly sample: T
  readonly loading?: boolean
  readonly children: (data: T) => ReactNode
}

export function Skeleton<T>({ data, sample, loading, children, label, id, className, style }: SkeletonProps<T>) {
  const waiting = loading === true || data === null || data === undefined
  const fallback = (
    <div aria-busy={waiting || undefined} aria-label={waiting ? label : undefined} className={className} style={waiting ? { ...style, visibility: "hidden" } : style}>
      {children(waiting ? sample : data)}
    </div>
  )
  return (
    <Suspense fallback={fallback}>
      <Skullet
        data={data}
        sample={sample}
        label={label}
        {...(loading === undefined ? {} : { loading })}
        {...(id === undefined ? {} : { id })}
        {...(className === undefined ? {} : { className })}
        {...(style === undefined ? {} : { style })}
      >
        {(value: unknown) => children(value as T)}
      </Skullet>
    </Suspense>
  )
}
