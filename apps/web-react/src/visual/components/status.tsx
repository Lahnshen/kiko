import { observeVisibleAnimation } from "~/lib/visibleAnimation"
import { Alert02Icon, ArrowDown01Icon, Cancel01Icon, Clock01Icon, NextIcon, Tick02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { motion } from "motion/react"
import { useEffect, useState, type ReactNode } from "react"
import { cn } from "~/lib/utils"
import { resolveChartColor } from "../charts/colors"
import { LazySparkline } from "../charts/lazy"
import { VisualGrid, normalizeVisualTone, toneBadgeClasses, toneDotColor, type VisualTone } from "./layout"

export type LiveStatus = "idle" | "running" | "syncing" | "waiting" | "success" | "warning" | "error"
export type StepStatus = "pending" | "running" | "completed" | "failed" | "skipped"

/** Schema statuses may include queued/paused; map them onto LiveStatus. */
export function normalizeLiveStatus(status: unknown): LiveStatus {
  switch (status) {
    case "running":
    case "syncing":
    case "waiting":
    case "success":
    case "warning":
    case "error":
      return status
    case "queued":
      return "waiting"
    case "paused":
    case "idle":
    default:
      return "idle"
  }
}

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60)
    const remM = mins % 60
    return `${hrs}:${String(remM).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
  }
  return `${mins}:${String(secs).padStart(2, "0")}`
}

function ElapsedTimer({
  startedAt,
  active,
}: {
  readonly startedAt: number
  readonly active: boolean
}) {
  const [now, setNow] = useState(() => Date.now())

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- a one-second clock while the status is active
  useEffect(() => {
    if (!active) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [active, startedAt])

  return (
    <span className="inline-flex items-center gap-1 text-footnote tabular-nums text-secondary">
      <AppIcon icon={Clock01Icon} className="size-3 text-muted" aria-hidden="true" />
      <span>{formatElapsed(now - startedAt)}</span>
    </span>
  )
}

function ProgressTrack({ percent, color, label }: {
  readonly percent?: number
  readonly color: string
  readonly label: string
}) {
  return (
    <div role="progressbar" aria-label={label} aria-valuenow={percent} className="h-1 w-full overflow-hidden rounded-full bg-control">
      {percent === undefined ? (
        <div ref={observeVisibleAnimation} className="viz-indeterminate h-full w-[30%] rounded-full" style={{ backgroundColor: color }} />
      ) : (
        <div className="h-full origin-left rounded-full transition-transform duration-slow ease-out"
          style={{ backgroundColor: color, transform: `scaleX(${percent / 100})` }} />
      )}
    </div>
  )
}

export function VisualStatusBanner({
  status: statusProp,
  title,
  detail,
  phase,
  startedAt: startedAtProp,
  updatedAt,
  progress,
  actionLabel,
  onAction,
}: {
  readonly status: LiveStatus | string
  readonly title: string
  readonly detail?: string
  readonly phase?: string
  readonly startedAt?: number
  /** Schema form: ISO/epoch updated timestamp (used as startedAt fallback). */
  readonly updatedAt?: string | number
  readonly progress?: number
  readonly actionLabel?: string
  readonly onAction?: () => void
}) {
  const status = normalizeLiveStatus(statusProp)
  const startedAt =
    startedAtProp ??
    (typeof updatedAt === "number"
      ? updatedAt
      : typeof updatedAt === "string" && /^\d+$/.test(updatedAt.trim())
        ? Number(updatedAt)
        : undefined)
  return (
    <div data-visual-status={status}>
      <VisualStatusCard
        status={status}
        title={title}
        detail={detail}
        phase={phase}
        startedAt={startedAt}
        progress={progress}
        actionLabel={actionLabel}
        onAction={onAction}
      />
    </div>
  )
}

export function VisualStatusCard({
  status: statusProp,
  title,
  subtitle,
  detail,
  phase,
  startedAt,
  progress,
  progressLabel,
  meta: metaProp,
  actionLabel,
  onAction,
  children,
}: {
  readonly status: LiveStatus | string
  readonly title: string
  readonly subtitle?: string
  readonly detail?: string
  readonly phase?: string
  readonly startedAt?: number
  readonly progress?: number
  readonly progressLabel?: string
  /** Schema form is a plain string; the rich form is label/value pairs. */
  readonly meta?: string | readonly { readonly label: string; readonly value: string }[]
  readonly actionLabel?: string
  readonly onAction?: () => void
  readonly children?: ReactNode
}) {
  const status = normalizeLiveStatus(statusProp)
  const meta: readonly { readonly label: string; readonly value: string }[] =
    typeof metaProp === "string"
      ? metaProp.trim()
        ? [{ label: "", value: metaProp }]
        : []
      : Array.isArray(metaProp)
        ? metaProp.map((m) => ({ label: m.label ?? "", value: String(m.value ?? "") }))
        : []
  const isActive = status === "running" || status === "syncing" || status === "waiting"
  const pct = progress !== undefined && Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : undefined
  const tone = status === "waiting" ? "warning" : status
  const icon = status === "success" ? Tick02Icon : status === "warning" ? Alert02Icon : status === "error" ? Cancel01Icon : null
  return (
    <div data-visual-status-card={status} className="flex min-w-0 flex-col gap-2.5">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-footnote text-secondary">
        <span className="sr-only">{status}</span>
        {icon ? <AppIcon icon={icon} className={cn("size-4 self-center", toneBadgeClasses(tone))} /> : null}
        <span ref={isActive ? observeVisibleAnimation : undefined} className={cn("text-base font-medium", isActive ? "live-tool-shine" : "text-primary")}>{title}</span>
        {pct !== undefined ? <span data-visual-progress="">{progressLabel} {Math.round(pct)}%</span> : null}
        {phase ? <span>{phase}</span> : null}
        {startedAt !== undefined ? <ElapsedTimer startedAt={startedAt} active={isActive} /> : null}
        {actionLabel ? (
          <button type="button" onClick={onAction} className="ml-auto cursor-pointer rounded-pill bg-control px-3 py-1 text-primary hover:bg-control-hover">
            {actionLabel}
          </button>
        ) : null}
      </div>
      {subtitle ? <div className="text-secondary">{subtitle}</div> : null}
      {pct !== undefined || isActive ? (
        <ProgressTrack percent={pct} color={toneDotColor(tone)} label={progressLabel ?? title} />
      ) : null}
      {detail ? <div className="text-footnote text-secondary">{detail}</div> : null}
      {meta.length > 0 ? (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-footnote text-secondary">
          {meta.map((item, idx) => (
            <span key={idx}>{item.label ? `${item.label}: ` : ""}{item.value}</span>
          ))}
        </div>
      ) : null}
      {children ? <div className="flex flex-col gap-4 empty:hidden">{children}</div> : null}
    </div>
  )
}

export interface PipelineStep {
  readonly id?: string
  readonly label: string
  readonly status: StepStatus
  readonly detail?: string
  readonly duration?: string
  readonly timestamp?: string
}

function StepNodeIcon({ status }: { readonly status: StepStatus }) {
  const icon = status === "completed" ? Tick02Icon : status === "failed" ? Cancel01Icon : status === "skipped" ? NextIcon : null
  return (
    <span className="flex size-5 shrink-0 items-center justify-center">
      <span className="sr-only">{status}</span>
      {icon ? <AppIcon icon={icon} className={cn("size-4", status === "failed" ? "text-tint-orange" : "text-secondary")} />
        : <span className={cn("size-1.5 rounded-full", status === "running" ? "bg-[var(--yk-a-300)]" : "bg-[var(--yk-n-7)]")} />}
    </span>
  )
}

export function VisualStepPipeline({
  title,
  orientation = "vertical",
  compact = false,
  steps,
}: {
  readonly title?: string
  readonly orientation?: "vertical" | "horizontal"
  readonly compact?: boolean
  readonly steps: readonly PipelineStep[]
}) {
  const safeSteps = Array.isArray(steps) ? steps : []
  const [expandedKey, setExpandedKey] = useState<string | null>(null)

  if (orientation === "horizontal") {
    return (
      <div className="flex flex-col gap-2.5">
        {title ? <div className="text-base font-medium text-primary">{title}</div> : null}
        <div className="flex items-start gap-2 overflow-x-auto pb-1">
          {safeSteps.map((step, idx) => (
            <div key={step.id ?? String(idx)} className="flex min-w-[6.5rem] flex-1 flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <StepNodeIcon status={step.status} />
                {idx < safeSteps.length - 1 ? (
                  <span
                    className="h-px flex-1 bg-hairline"
                  />
                ) : null}
              </div>
              <div className="pr-2">
                <div
                  ref={step.status === "running" ? observeVisibleAnimation : undefined}
                  className={cn(
                    "text-body",
                    step.status === "running"
                      ? "live-tool-shine w-fit"
                      : step.status === "pending" || step.status === "skipped"
                        ? "text-muted"
                        : "text-primary",
                  )}
                >
                  {step.label}
                </div>
                {step.duration ? <div className="text-footnote tabular-nums text-muted">{step.duration}</div> : null}
              </div>
            </div>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2" data-visual-pipeline="">
      {title ? <div className="text-base font-medium text-primary">{title}</div> : null}
      <div className="flex flex-col">
        {safeSteps.map((step, idx) => {
          const key = step.id ?? String(idx)
          const expandable = compact && Boolean(step.detail)
          const isOpen = expandedKey === key
          const isLast = idx === safeSteps.length - 1
          return (
            <div key={key} className="flex gap-3">
              <div className="flex flex-col items-center">
                <StepNodeIcon status={step.status} />
                {!isLast ? (
                  <span
                    className="w-px flex-1 bg-hairline"
                  />
                ) : null}
              </div>
              <div className={cn("min-w-0 flex-1", !isLast && (compact ? "pb-2" : "pb-3"))}>
                <button
                  type="button"
                  disabled={!expandable}
                  aria-expanded={expandable ? isOpen : undefined}
                  onClick={() => expandable && setExpandedKey((cur) => (cur === key ? null : key))}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 text-left",
                    expandable && "cursor-pointer",
                  )}
                >
                  <span
                    ref={step.status === "running" ? observeVisibleAnimation : undefined}
                    className={cn(
                      "text-body",
                      step.status === "running"
                        ? "live-tool-shine"
                        : step.status === "failed"
                          ? "text-tint-orange"
                          : step.status === "pending" || step.status === "skipped"
                            ? "text-secondary"
                            : "text-primary",
                    )}
                  >
                    {step.label}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {step.duration ? (
                      <span className="text-footnote tabular-nums text-muted">{step.duration}</span>
                    ) : null}
                    {expandable ? (
                      <AppIcon icon={ArrowDown01Icon}
                        className={cn(
                          "size-3.5 text-muted transition-transform duration-fast",
                          isOpen && "rotate-180",
                        )}
                      />
                    ) : null}
                  </span>
                </button>
                {step.detail && (!compact || isOpen) ? (
                  <div className="mt-0.5 text-footnote text-secondary">{step.detail}</div>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function VisualTimeline({
  title,
  items: itemsProp,
}: {
  readonly title?: string
  readonly items: readonly {
    readonly id?: string
    readonly title: string
    readonly detail?: string
    readonly timestamp?: string
    /** Schema form: `time` instead of `timestamp`. */
    readonly time?: string
    readonly status?: "neutral" | "running" | "completed" | "warning" | "error"
    /** Schema form: `tone` instead of `status`. */
    readonly tone?: string
    readonly tag?: string
  }[]
}) {
  const items = (Array.isArray(itemsProp) ? itemsProp : []).map((item) => ({
    ...item,
    timestamp: item.timestamp ?? item.time,
    status: ((): "neutral" | "running" | "completed" | "warning" | "error" => {
      if (item.status) return item.status
      switch (item.tone) {
        case "good":
        case "success":
          return "completed"
        case "accent":
        case "info":
          return "running"
        case "warn":
        case "warning":
          return "warning"
        case "bad":
        case "danger":
        case "error":
          return "error"
        default:
          return "neutral"
      }
    })(),
  }))
  const dotTone = (s: string | undefined): VisualTone => {
    if (s === "completed") return "success"
    if (s === "running") return "accent"
    if (s === "warning") return "warning"
    if (s === "error") return "danger"
    return "neutral"
  }
  return (
    <div className="flex flex-col gap-2.5">
      {title ? <div className="text-base font-medium text-primary">{title}</div> : null}
      <div className="flex flex-col">
        {items.map((item, idx) => {
          const isLast = idx === items.length - 1
          return (
            <div key={item.id ?? idx} className="flex gap-3">
              <span className="w-14 shrink-0 text-muted">{item.timestamp}</span>
              <div className="flex flex-col items-center pt-2">
                <span
                  className="size-[5px] shrink-0 rounded-full"
                  style={{ backgroundColor: toneDotColor(dotTone(item.status)) }}
                />
                {!isLast ? <span className="my-1 w-px flex-1 bg-hairline" /> : null}
              </div>
              <div className={cn("min-w-0 flex-1", !isLast && "pb-3")}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className={cn("text-body", item.tone && toneBadgeClasses(item.tone))}>{item.title}</span>
                    {item.tag ? (
                      <span className="rounded-full bg-fill-control px-1.5 py-0.25 text-footnote text-secondary">
                        {item.tag}
                      </span>
                    ) : null}
                  </div>

                </div>
                {item.detail ? <div className="mt-0.5 text-footnote text-secondary">{item.detail}</div> : null}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export interface AnimatedMetricProps {
  readonly label: string
  readonly value: number | string
  readonly prefix?: string
  readonly suffix?: string
  readonly decimals?: number
  readonly delta?: string
  /** Schema form uses good/bad; internal form uses up/down. */
  readonly deltaTone?: "up" | "down" | "neutral" | "good" | "bad"
  readonly caption?: string
  /** Schema form: `hint` instead of `caption`. */
  readonly hint?: string
  readonly sparkline?: readonly number[]
  readonly color?: string
}

function normalizeDeltaTone(
  tone: AnimatedMetricProps["deltaTone"],
): "up" | "down" | "neutral" {
  if (tone === "up" || tone === "good") return "up"
  if (tone === "down" || tone === "bad") return "down"
  return "neutral"
}

export function VisualAnimatedMetric({
  label,
  value,
  prefix = "",
  suffix = "",
  decimals,
  delta,
  deltaTone: deltaToneProp = "neutral",
  caption: captionProp,
  hint,
  sparkline,
  color,
}: AnimatedMetricProps) {
  const deltaTone = normalizeDeltaTone(deltaToneProp)
  const caption = captionProp ?? hint
  const numeric = typeof value === "number" && Number.isFinite(value) ? value : null
  // Keep the supplied precision. Updating a number must not animate through invented intermediate values.
  const display = numeric === null ? String(value ?? "") : numeric.toLocaleString(undefined, {
    minimumFractionDigits: decimals ?? 0,
    maximumFractionDigits: decimals ?? 20,
  })

  return (
    <div data-visual-metric={label} className="flex min-w-0 flex-col gap-0.5">
      <span className="text-footnote text-secondary">{label}</span>
      <div className="flex flex-wrap items-center gap-x-4">
        <span className="min-w-0 text-base text-secondary">
          {prefix}<span className="mx-px text-display font-medium text-primary">{display}</span>{suffix}
        </span>
        {sparkline && sparkline.length >= 2 ? (
          <LazySparkline values={sparkline} color={color ?? "muted"} width={76} height={24} showArea={false} showEndDot />
        ) : null}
      </div>
      {delta || caption ? (
        <div className="flex flex-wrap gap-x-1.5 text-footnote text-muted">
          {delta ? <span className={deltaTone === "up" ? "text-success" : deltaTone === "down" ? "text-tint-orange" : "text-secondary"}>{delta}</span> : null}
          {caption}
        </div>
      ) : null}
    </div>
  )
}

export function VisualStatGrid({
  columns = 3,
  items: itemsProp,
}: {
  readonly columns?: 1 | 2 | 3 | 4 | number
  readonly items: readonly AnimatedMetricProps[]
}) {
  const items = Array.isArray(itemsProp) ? itemsProp : []
  const colCount = Math.max(1, Math.min(4, Math.round(Number(columns) || 3)))
  return (
    <VisualGrid columns={colCount} gap="lg">
      {items.map((item, idx) => <VisualAnimatedMetric key={idx} {...item} />)}
    </VisualGrid>
  )
}

export function VisualProgressBar({
  label,
  value,
  max = 100,
  showValue = true,
  tone: toneProp = "neutral",
  indeterminate = false,
  detail,
}: {
  readonly label?: string
  readonly value: number
  readonly max?: number
  readonly showValue?: boolean
  readonly tone?: VisualTone | string
  readonly indeterminate?: boolean
  readonly detail?: string
}) {
  const tone = normalizeVisualTone(toneProp) ?? "neutral"
  const pct = indeterminate || !Number.isFinite(value) ? undefined : max > 0 ? Math.max(0, Math.min(100, value / max * 100)) : 0
  return (
    <div className="flex flex-col gap-2">
      {label || (showValue && pct !== undefined) ? (
        <div className="flex items-center justify-between gap-2">
          <span>{label}</span>
          {showValue && pct !== undefined ? <span className="text-secondary">{Math.round(pct)}%</span> : null}
        </div>
      ) : null}
      <ProgressTrack label={label ?? "Progress"} color={toneDotColor(tone)} percent={pct} />
      {detail ? <div className="text-footnote text-muted">{detail}</div> : null}
    </div>
  )
}

export function VisualProgressRing({
  value,
  max = 100,
  size: sizeProp = "md",
  strokeWidth = 4,
  label,
  sublabel,
  tone: toneProp = "neutral",
}: {
  readonly value: number
  readonly max?: number
  /** Schema form uses sm/md/lg; internal form uses pixel size. */
  readonly size?: number | "sm" | "md" | "lg"
  readonly strokeWidth?: number
  readonly label?: string
  readonly sublabel?: string
  readonly tone?: VisualTone | string
}) {
  const size =
    sizeProp === "sm" ? 36 : sizeProp === "lg" ? 76 : sizeProp === "md" ? 52 : Number(sizeProp) || 84
  const tone = normalizeVisualTone(toneProp) ?? "neutral"
  const pct = max > 0 && Number.isFinite(value) ? Math.max(0, Math.min(1, value / max)) : 0
  const r = (size - strokeWidth) / 2
  const circumference = 2 * Math.PI * r
  const offset = circumference * (1 - pct)

  return (
    <div className="inline-flex items-center gap-3">
      <div className="relative inline-flex items-center justify-center" style={{ width: size, height: size }}>
        <svg width={size} height={size} className="-rotate-90">
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke="var(--cds-fill-control)"
            strokeWidth={strokeWidth}
          />
          <motion.circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke={pct === 1 && tone === "neutral" ? "var(--yk-text-secondary)" : toneDotColor(tone)}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            initial={false}
            animate={{ strokeDashoffset: offset }}
            transition={{ type: "spring", stiffness: 220, damping: 28 }}
          />
        </svg>
      </div>
      <div className="flex flex-col">
        <span className="text-base font-medium">{Math.round(pct * 100)}%</span>
        {label ? <span className="text-footnote font-medium text-primary">{label}</span> : null}
        {sublabel ? <span className="text-footnote text-secondary">{sublabel}</span> : null}
      </div>
    </div>
  )
}

export function VisualMeter({
  label,
  value,
  max,
  unit,
  detail,
  tone,
  segments,
}: {
  readonly label: string
  readonly value?: number
  readonly max?: number
  readonly unit?: string
  readonly detail?: string
  readonly tone?: string
  readonly segments?: readonly { readonly label: string; readonly value: number; readonly color?: string }[]
}) {
  const items = segments && segments.length > 0 ? segments : [{ label, value: value ?? 0 }]
  const sum = items.reduce((acc, s) => acc + Math.max(0, s.value), 0)
  const denom = Math.max(max ?? sum, sum, 1)

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2 text-body">
        <span className="font-medium text-primary">{label}</span>
        <span className="tabular-nums text-secondary">
          {sum.toLocaleString()}
          {max ? ` / ${max.toLocaleString()}` : ""}
          {unit ? ` ${unit}` : ""}
        </span>
      </div>
      {segments?.length ? (
        <div className="flex h-1 w-full overflow-hidden rounded-full bg-control">
          {items.map((seg, idx) => (
            <span key={idx} style={{ backgroundColor: resolveChartColor(seg.color, idx), width: `${Math.max(0, seg.value) / denom * 100}%` }} />
          ))}
        </div>
      ) : (
        <ProgressTrack label={label} percent={sum / denom * 100} color={toneDotColor(tone ?? (sum / denom >= 0.8 ? "warning" : "neutral"))} />
      )}
      {segments && segments.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-footnote text-secondary">
          {segments.map((seg, idx) => (
            <span key={`${seg.label}-${idx}`} className="inline-flex items-center gap-1.5">
              <span
                className="size-2 rounded-full"
                style={{ backgroundColor: resolveChartColor(seg.color, idx) }}
              />
              <span>{seg.label}</span>
              <span className="tabular-nums text-primary">
                {seg.value.toLocaleString()}
                {unit ? ` ${unit}` : ""}
              </span>
            </span>
          ))}
        </div>
      ) : detail ? (
        <div className="text-footnote text-muted">{detail}</div>
      ) : null}
    </div>
  )
}
