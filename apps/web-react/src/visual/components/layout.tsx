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

/** Normalize protocol ToneSchema values (good/warn/bad/info) to VisualTone. */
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
      return "text-[var(--yk-a-300)]"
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
      return "var(--yk-text-primary)"
  }
}

const GAP_CLASSES: Record<"xs" | "sm" | "md" | "lg", string> = {
  xs: "gap-1.5",
  sm: "gap-2.5",
  md: "gap-4",
  lg: "gap-6",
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
  padding = "none",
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
  return (
    <div
      data-visual-card=""
      className={cn("flex min-w-0 flex-col gap-3.5", PAD_CLASSES[padding], interactive && "hover:bg-hover")}
    >
      {title || subtitle || badge ? (
        <VisualSectionHeader title={title ?? ""} subtitle={subtitle} badge={badge} badgeTone={badgeTone} />
      ) : null}
      <div className="flex min-w-0 flex-col gap-6 empty:hidden">{children}</div>
      {footer ? <div className="text-footnote text-muted">{footer}</div> : null}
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
  // Fit the available chat column, including nested grids and narrow split panes.
  const tracks = columns === "auto" ? "repeat(auto-fit, minmax(min(100%, 10rem), 1fr))"
    : `repeat(auto-fill, minmax(min(100%, max(6.25rem, (100% - ${count - 1} * var(--viz-gap)) / ${count})), 1fr))`
  return (
    <div
      className={cn("grid min-w-0 gap-[var(--viz-gap)] [&>*]:min-w-0", {
        xs: "[--viz-gap:0.375rem]",
        sm: "[--viz-gap:0.625rem]",
        md: "[--viz-gap:0.875rem] @md:[--viz-gap:1.25rem]",
        lg: "[--viz-gap:1rem] @md:[--viz-gap:1.75rem]",
      }[gap])}
      style={{ gridTemplateColumns: tracks }}
    >
      {children}
    </div>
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

  // Derive the fallback active tab on every render so switching the `tabs`
  // prop (e.g. tabs streamed in after mount) never leaves a stale selection
  // pointing at a tab that no longer exists.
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
      <div className="flex min-w-0 flex-col gap-3">
        <div
          role="tablist"
          className={cn(
            "flex flex-wrap items-center gap-1",
            variant === "pill"
              ? "w-fit rounded-pill bg-field p-0.5"
              : "gap-x-5",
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
                  "relative inline-flex cursor-pointer items-center gap-1.5 text-body transition-colors duration-fast",
                  variant === "pill" ? "rounded-pill px-3 py-1" : "pb-1.5",
                  selected ? "text-primary" : "text-secondary hover:text-primary",
                )}
              >
                {selected ? (
                  <motion.span
                    layoutId={`visual-tab-${uid}`}
                    transition={{ type: "spring", stiffness: 420, damping: 34 }}
                    className={cn(
                      "absolute inset-0 rounded-md",
                      variant === "pill"
                        ? "bg-control"
                        : "top-auto h-[1.5px] bg-[var(--yk-text-primary)]",
                    )}
                  />
                ) : null}
                <span className="relative z-10">{tab.label}</span>
                {tab.badge ? (
                  <span className="relative z-10 text-footnote text-muted">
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
    </TabsContext>
  )
}

function openUINodeTypeName(element: ReactElement, depth = 0): string | undefined {
  if (depth > 4) return undefined
  const props = element.props as Record<string, unknown> | null
  if (props && typeof props === "object") {
    // OpenUI's RenderNode carries the AST node as its `node` prop, whose
    // `typeName` names the component (e.g. "TabPanel").
    for (const key of ["node", "el", "element"] as const) {
      const candidate = props[key] as { typeName?: unknown; type?: unknown } | null | undefined
      if (candidate && typeof candidate === "object") {
        if (typeof candidate.typeName === "string") return candidate.typeName
        if (typeof candidate.type === "string") return candidate.type
      }
    }
  }
  // Registry children are wrapped in <Fragment>{renderNode(child)}</Fragment>;
  // unwrap Fragments (recursively) to reach the RenderNode inside.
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
  // If children contain TabPanel elements, render all so TabPanel filters by TabsContext;
  // otherwise match child positionally by active tab index.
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
  return <div className="flex min-w-0 flex-col gap-3">{children}</div>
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
    <div className="viz-accordion border-y border-hairline">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full cursor-pointer items-center gap-2.5 py-2.5 text-left hover:text-primary"
      >
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-body text-primary">{title}</span>
            {badge ? (
              <span className="text-footnote text-muted">{badge}</span>
            ) : null}
          </div>
          {subtitle ? <div className="text-body text-secondary">{subtitle}</div> : null}
        </div>
        <motion.span
          animate={{ rotate: open ? 0 : -90 }}
          transition={{ duration: 0.18 }}
          className="order-first shrink-0 text-muted"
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
            <div className="flex flex-col gap-3 pb-3 pl-6 text-secondary">{children}</div>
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
  return <div className={cn("grid min-w-0 grid-cols-1", cols, GAP_CLASSES[gap])}>{children}</div>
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
    <div className="flex items-baseline justify-between gap-2.5">
      <div className="min-w-0">
        {eyebrow ? (
          <div className="text-footnote text-muted">{eyebrow}</div>
        ) : null}
        <div className="text-base font-medium text-primary">{title}</div>
        {subtitle ? <div className="text-body text-secondary">{subtitle}</div> : null}
      </div>
      {badge ? (
        <span
          className={cn(
            "max-w-[45%] text-footnote",
            toneBadgeClasses(badgeTone),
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
  const my = spacing === "lg" ? "my-3" : spacing === "md" ? "my-1.5" : "my-0.5"
  if (!label) return <hr className={cn("border-0 border-t border-hairline", my)} />
  return (
    <div className={cn("flex items-center gap-2.5", my)}>
      <span className="h-px flex-1 bg-hairline" />
      <span className="text-footnote text-muted">{label}</span>
      <span className="h-px flex-1 bg-hairline" />
    </div>
  )
}
