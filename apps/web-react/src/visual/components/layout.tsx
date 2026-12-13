import { ArrowDown01Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  useContext,
  useId,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import { cn } from "~/lib/utils"

export type VisualTone = "neutral" | "info" | "accent" | "success" | "warning" | "danger"

/**
 * Tracks nesting inside `.viz-shell`:
 * - depth 0: root component directly inside `.viz-shell` (a root Card inhabits the shell seamlessly)
 * - depth >= 1: inner component inside a layout (inner Cards step up to `.viz-block` smooth tonal tiles)
 */
const VisualSurfaceDepthContext = createContext(0)

export function useVisualSurfaceDepth(): number {
  return useContext(VisualSurfaceDepthContext)
}

export function VisualSurfaceLayer({ children }: { readonly children?: ReactNode }) {
  const depth = useVisualSurfaceDepth()
  return <VisualSurfaceDepthContext value={depth + 1}>{children}</VisualSurfaceDepthContext>
}

/** Normalize protocol ToneSchema values (good/warn/bad/info/success/warning/danger/error) to VisualTone. */
export function normalizeVisualTone(tone: unknown): VisualTone | undefined {
  switch (tone) {
    case "success":
    case "good":
      return "success"
    case "warning":
    case "warn":
      return "warning"
    case "danger":
    case "bad":
    case "error":
      return "danger"
    case "info":
      return "info"
    case "accent":
      return "accent"
    case "neutral":
      return "neutral"
    default:
      return undefined
  }
}

export function toneBadgeClasses(tone: VisualTone | string | undefined): string {
  switch (normalizeVisualTone(tone) ?? tone) {
    case "info":
      return "text-info"
    case "accent":
      return "text-[var(--yk-a-200)]"
    case "success":
      return "text-success"
    case "warning":
      return "text-warning"
    case "danger":
      return "text-tint-orange"
    default:
      return "text-secondary"
  }
}

/** Borderless soft-wash pill fills strictly following Tock's Lighter palette. */
export function tonePillClasses(tone: VisualTone | string | undefined): string {
  switch (normalizeVisualTone(tone) ?? tone) {
    case "info":
      return "bg-[var(--yk-info-soft)] text-info"
    case "accent":
      return "bg-[var(--yk-accent-soft)] text-[var(--yk-a-200)]"
    case "success":
      return "bg-[var(--yk-success-soft)] text-success"
    case "warning":
      return "bg-[var(--yk-warning-soft)] text-warning"
    case "danger":
      return "bg-[var(--yk-tint-orange-soft)] text-tint-orange"
    default:
      return "bg-control text-secondary"
  }
}

/** Borderless tonal callout surfaces separated by contrast, not lines. */
export function toneSurfaceClasses(tone: VisualTone | string | undefined): string {
  switch (normalizeVisualTone(tone) ?? tone) {
    case "info":
      return "bg-[color-mix(in_srgb,var(--yk-info)_10%,var(--yk-bg-field))]"
    case "accent":
      return "bg-[color-mix(in_srgb,var(--yk-a-400)_11%,var(--yk-bg-field))]"
    case "success":
      return "bg-[color-mix(in_srgb,var(--yk-success)_10%,var(--yk-bg-field))]"
    case "warning":
      return "bg-[color-mix(in_srgb,var(--yk-warning)_10%,var(--yk-bg-field))]"
    case "danger":
      return "bg-[color-mix(in_srgb,var(--yk-tint-orange)_10%,var(--yk-bg-field))]"
    default:
      return "bg-field"
  }
}

export function toneDotColor(tone: VisualTone | string | undefined): string {
  switch (normalizeVisualTone(tone) ?? tone) {
    case "info":
      return "var(--yk-info)"
    case "accent":
      return "var(--yk-a-300)"
    case "success":
      return "var(--cds-chart-status-good)"
    case "warning":
      return "var(--cds-chart-status-warning)"
    case "danger":
      return "var(--yk-tint-orange)"
    default:
      return "var(--yk-a-300)"
  }
}

const GAP_CLASSES: Record<"xs" | "sm" | "md" | "lg", string> = {
  xs: "gap-1",
  sm: "gap-2",
  md: "gap-3",
  lg: "gap-4",
}

const PAD_CLASSES: Record<"none" | "sm" | "md" | "lg", string> = {
  none: "p-0",
  sm: "p-3",
  md: "p-4",
  lg: "p-5",
}

export function VisualCard({
  title,
  subtitle,
  badge,
  badgeTone,
  footer,
  padding,
  interactive = false,
  children,
}: {
  readonly title?: string
  readonly subtitle?: string
  readonly badge?: string
  readonly badgeTone?: VisualTone
  readonly footer?: string
  readonly padding?: "none" | "sm" | "md" | "lg"
  readonly interactive?: boolean
  readonly children?: ReactNode
}) {
  const depth = useVisualSurfaceDepth()
  const isNested = depth > 0
  const hasHeader = Boolean(title || subtitle || badge)
  const resolvedPad = padding ?? (isNested ? "sm" : "none")

  return (
    <div
      data-visual-card=""
      data-nested={isNested ? "true" : undefined}
      className={cn(
        "flex min-w-0 flex-col",
        isNested && "viz-block transition-colors duration-fast",
        isNested && interactive && "hover:bg-raised",
        !isNested && "gap-4",
      )}
    >
      {hasHeader ? (
        <div className={cn(isNested ? "px-3 pt-3 pb-2" : "pb-1")}>
          <VisualSectionHeader title={title ?? ""} subtitle={subtitle} badge={badge} badgeTone={badgeTone} />
        </div>
      ) : null}
      <VisualSurfaceLayer>
        <div
          className={cn(
            "flex min-w-0 flex-col gap-3 empty:hidden",
            isNested ? PAD_CLASSES[resolvedPad] : padding ? PAD_CLASSES[padding] : undefined,
            isNested && hasHeader && resolvedPad !== "none" && "pt-0",
          )}
        >
          {children}
        </div>
      </VisualSurfaceLayer>
      {footer ? (
        <div className={cn("text-caption text-muted", isNested ? "px-3 pb-3" : "pt-1")}>
          {footer}
        </div>
      ) : null}
    </div>
  )
}

export function VisualStack({
  direction = "vertical",
  gap = "md",
  align = "stretch",
  justify = "start",
  wrap = false,
  children,
}: {
  readonly direction?: "vertical" | "horizontal"
  readonly gap?: "xs" | "sm" | "md" | "lg"
  readonly align?: "start" | "center" | "end" | "stretch"
  readonly justify?: "start" | "center" | "end" | "between"
  readonly wrap?: boolean
  readonly children?: ReactNode
}) {
  const alignCls =
    align === "center"
      ? "items-center"
      : align === "end"
        ? "items-end"
        : align === "start"
          ? "items-start"
          : "items-stretch"
  const justifyCls =
    justify === "between"
      ? "justify-between"
      : justify === "center"
        ? "justify-center"
        : justify === "end"
          ? "justify-end"
          : "justify-start"

  return (
    <VisualSurfaceLayer>
      <div
        className={cn(
          "flex min-w-0",
          direction === "horizontal" ? "flex-row" : "flex-col",
          GAP_CLASSES[gap],
          alignCls,
          justifyCls,
          wrap && "flex-wrap",
        )}
      >
        {children}
      </div>
    </VisualSurfaceLayer>
  )
}

export function VisualGrid({
  columns = 2,
  gap = "md",
  children,
}: {
  readonly columns?: 1 | 2 | 3 | 4 | 5 | 6 | "auto" | number
  readonly gap?: "xs" | "sm" | "md" | "lg"
  readonly children?: ReactNode
}) {
  const count = Math.max(1, Math.min(6, Math.round(Number(columns) || 2)))
  const tracks =
    columns === "auto"
      ? "repeat(auto-fit, minmax(min(100%, 10rem), 1fr))"
      : `repeat(auto-fill, minmax(min(100%, max(7.5rem, (100% - ${count - 1} * var(--viz-gap)) / ${count})), 1fr))`
  return (
    <VisualSurfaceLayer>
      <div
        className={cn(
          "grid min-w-0 gap-[var(--viz-gap)] [&>*]:min-w-0",
          {
            xs: "[--viz-gap:var(--yk-space-1)]",
            sm: "[--viz-gap:var(--yk-space-2)]",
            md: "[--viz-gap:var(--yk-space-3)]",
            lg: "[--viz-gap:var(--yk-space-4)]",
          }[gap],
        )}
        style={{ gridTemplateColumns: tracks }}
      >
        {children}
      </div>
    </VisualSurfaceLayer>
  )
}

interface TabsCtxValue {
  readonly activeTab: string
}

const TabsContext = createContext<TabsCtxValue | null>(null)

export function VisualTabs({
  tabs,
  defaultTab,
  value,
  variant = "underline",
  onValueChange,
  children,
}: {
  readonly tabs: readonly { readonly id: string; readonly label: string; readonly badge?: string }[]
  readonly defaultTab?: string
  readonly value?: string
  readonly variant?: "pill" | "underline"
  readonly onValueChange?: (next: string) => void
  readonly children?: ReactNode
}) {
  const uid = useId()
  const safeTabs = Array.isArray(tabs) ? tabs.filter((t) => t && typeof t.id === "string") : []
  const fallbackFirst =
    (defaultTab && safeTabs.some((t) => t.id === defaultTab) ? defaultTab : undefined) ??
    safeTabs[0]?.id ??
    ""
  const [localTab, setLocalTab] = useState(fallbackFirst)

  const derivedLocal =
    localTab && safeTabs.some((t) => t.id === localTab) ? localTab : fallbackFirst
  const activeTab =
    typeof value === "string" && value.length > 0 && safeTabs.some((t) => t.id === value)
      ? value
      : derivedLocal

  const selectTab = (nextId: string) => {
    setLocalTab(nextId)
    onValueChange?.(nextId)
  }

  const childList = Children.toArray(children)
  const activeIdx = Math.max(
    0,
    safeTabs.findIndex((t) => t.id === activeTab),
  )

  return (
    <TabsContext value={{ activeTab }}>
      <VisualSurfaceLayer>
        <div className="flex min-w-0 flex-col gap-3">
          <div
            role="tablist"
            className={cn(
              "flex flex-wrap items-center",
              variant === "pill"
                ? "w-fit gap-0.5 rounded-lg bg-field p-1"
                : "gap-x-5 border-b border-hairline",
            )}
          >
            {safeTabs.map((tab) => {
              const selected = tab.id === activeTab
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => selectTab(tab.id)}
                  className={cn(
                    "relative inline-flex cursor-pointer items-center gap-1.5 text-footnote font-medium transition-colors duration-fast",
                    variant === "pill"
                      ? "rounded-md px-3 py-1"
                      : "-mb-px pb-2 pt-0.5",
                    selected ? "text-primary" : "text-secondary hover:text-primary",
                  )}
                >
                  {selected ? (
                    <motion.span
                      layoutId={`visual-tab-${uid}`}
                      transition={{ type: "spring", stiffness: 440, damping: 34 }}
                      className={cn(
                        "absolute inset-0",
                        variant === "pill"
                          ? "rounded-md bg-raised [box-shadow:var(--yk-edge-top)]"
                          : "top-auto h-[2px] rounded-full bg-[var(--yk-a-300)]",
                      )}
                    />
                  ) : null}
                  <span className="relative z-10">{tab.label}</span>
                  {tab.badge ? (
                    <span className="relative z-10 rounded-full bg-control px-1.5 py-px text-3xs font-medium text-secondary">
                      {tab.badge}
                    </span>
                  ) : null}
                </button>
              )
            })}
          </div>

          <div role="tabpanel" className="min-w-0 viz-panel" key={activeTab}>
            {childList.length > 0 ? (
              <TabChildrenAdapter activeIdx={activeIdx}>{children}</TabChildrenAdapter>
            ) : null}
          </div>
        </div>
      </VisualSurfaceLayer>
    </TabsContext>
  )
}

function openUINodeTypeName(element: ReactElement, depth = 0): string | undefined {
  if (depth > 4) return undefined
  const props = element.props as Record<string, unknown> | null
  if (props && typeof props === "object") {
    for (const key of ["node", "el", "element"] as const) {
      const candidate = props[key] as { typeName?: unknown; type?: unknown } | null | undefined
      if (candidate && typeof candidate === "object") {
        if (typeof candidate.typeName === "string") return candidate.typeName
        if (typeof candidate.type === "string") return candidate.type
      }
    }
  }
  if (element.type === Fragment && props && "children" in props) {
    for (const nested of Children.toArray(props.children as ReactNode)) {
      if (isValidElement(nested)) {
        const found = openUINodeTypeName(nested, depth + 1)
        if (found) return found
      }
    }
  }
  return undefined
}

function TabChildrenAdapter({
  activeIdx,
  children,
}: {
  readonly activeIdx: number
  readonly children: ReactNode
}) {
  const array = Children.toArray(children)
  const hasExplicitPanels = array.some(
    (child) => isValidElement(child) && openUINodeTypeName(child) === "TabPanel",
  )
  if (hasExplicitPanels) return <>{children}</>
  return <>{array[activeIdx] ?? array[0] ?? null}</>
}

export function VisualTabPanel({
  tabId,
  children,
}: {
  readonly tabId: string
  readonly children?: ReactNode
}) {
  const ctx = useContext(TabsContext)
  if (!ctx || ctx.activeTab !== tabId) return null
  return (
    <VisualSurfaceLayer>
      <div className="flex min-w-0 flex-col gap-3">{children}</div>
    </VisualSurfaceLayer>
  )
}

export function VisualAccordion({
  title,
  subtitle,
  badge,
  defaultOpen = false,
  children,
}: {
  readonly title: string
  readonly subtitle?: string
  readonly badge?: string
  readonly defaultOpen?: boolean
  readonly children?: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  const reduced = useReducedMotion()
  return (
    <div className="viz-block overflow-hidden">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors duration-fast hover:bg-hover"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-body font-medium text-primary">{title}</span>
            {badge ? (
              <span className="rounded-full bg-control px-2 py-0.5 text-3xs font-medium text-secondary">
                {badge}
              </span>
            ) : null}
          </div>
          {subtitle ? <div className="mt-0.5 text-footnote text-secondary">{subtitle}</div> : null}
        </div>
        <motion.span
          animate={{ rotate: open ? 180 : 0 }}
          transition={{ duration: reduced ? 0 : 0.18 }}
          className="shrink-0 text-muted"
        >
          <AppIcon icon={ArrowDown01Icon} className="size-4" />
        </motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: reduced ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <VisualSurfaceLayer>
              <div className="flex flex-col gap-3 px-3 pb-3 pt-1 text-secondary">{children}</div>
            </VisualSurfaceLayer>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  )
}

export function VisualSplit({
  ratio = "50/50",
  gap = "md",
  children,
}: {
  readonly ratio?: "50/50" | "60/40" | "40/60" | "70/30" | "30/70"
  readonly gap?: "xs" | "sm" | "md" | "lg"
  readonly children?: ReactNode
}) {
  const cols =
    ratio === "60/40"
      ? "@md:grid-cols-[3fr_2fr]"
      : ratio === "40/60"
        ? "@md:grid-cols-[2fr_3fr]"
        : ratio === "70/30"
          ? "@md:grid-cols-[7fr_3fr]"
          : ratio === "30/70"
            ? "@md:grid-cols-[3fr_7fr]"
            : "@md:grid-cols-2"
  return (
    <VisualSurfaceLayer>
      <div className={cn("grid min-w-0 grid-cols-1 [&>*]:min-w-0", cols, GAP_CLASSES[gap])}>
        {children}
      </div>
    </VisualSurfaceLayer>
  )
}

export function VisualSectionHeader({
  title,
  subtitle,
  eyebrow,
  badge,
  badgeTone,
}: {
  readonly title: string
  readonly subtitle?: string
  readonly eyebrow?: string
  readonly badge?: string
  readonly badgeTone?: VisualTone
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        {eyebrow ? (
          <div className="mb-0.5 text-caption font-medium text-muted">{eyebrow}</div>
        ) : null}
        <div className="text-heading font-medium text-primary">{title}</div>
        {subtitle ? <div className="mt-0.5 text-footnote text-secondary">{subtitle}</div> : null}
      </div>
      {badge ? (
        <span
          className={cn(
            "shrink-0 rounded-full px-2.5 py-0.5 text-caption font-medium",
            tonePillClasses(badgeTone),
          )}
        >
          {badge}
        </span>
      ) : null}
    </div>
  )
}

export function VisualDivider({
  label,
  spacing = "sm",
}: {
  readonly label?: string
  readonly spacing?: "sm" | "md" | "lg"
}) {
  const my = spacing === "lg" ? "my-3" : spacing === "md" ? "my-2" : "my-1"
  if (!label) return <hr className={cn("border-0 border-t border-hairline", my)} />
  return (
    <div className={cn("flex items-center gap-3", my)}>
      <span className="h-px flex-1 bg-hairline" />
      <span className="text-caption font-medium text-muted">{label}</span>
      <span className="h-px flex-1 bg-hairline" />
    </div>
  )
}
