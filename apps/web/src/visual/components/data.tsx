import ReactMarkdown from "react-markdown"
import { MarkdownCodeBlock } from "~/chat/markdown/MarkdownCodeBlock"
import { resolveChartColor } from "../charts/colors"
import {
  Alert02Icon,
  ArrowUpDownIcon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  InformationCircleIcon,
  LinkSquare02Icon,
  Search01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { useMemo, useState } from "react"
import { safeHref } from "~/lib/safe-href"
import { cn } from "~/lib/utils"
import { LazySparkline } from "../charts/lazy"
import {
  normalizeVisualTone,
  toneBadgeClasses,
  toneDotColor,
  tonePillClasses,
  toneSurfaceClasses,
  type VisualTone,
} from "./layout"
import { NO_ITEMS } from "~/lib/no-items"

function copyToClipboard(text: string): void {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text)
  }
}

export interface DataTableColumn {
  readonly key: string
  readonly label: string
  readonly align?: "left" | "center" | "right"
  readonly format?: "text" | "number" | "currency" | "percent" | "badge" | "sparkline"
  readonly sortable?: boolean
}

function columnAlign(col: DataTableColumn) {
  if (col.align) return { left: "text-left", right: "text-right", center: "text-center" }[col.align]
  return col.format === "number" || col.format === "currency" || col.format === "percent" ? "text-right" : "text-left"
}

export function VisualDataTable({
  title,
  columns: columnsProp,
  rows: rowsProp,
  searchable = false,
  copyCsv = true,
  maxRows,
  pageSize,
  sortable: sortableDefault = true,
  compact = false,
}: {
  readonly title?: string
  readonly columns: readonly DataTableColumn[]
  readonly rows: readonly Record<string, unknown>[]
  readonly searchable?: boolean
  readonly copyCsv?: boolean
  readonly maxRows?: number
  readonly pageSize?: number
  readonly sortable?: boolean
  readonly compact?: boolean
}) {
  const columns = Array.isArray(columnsProp) ? columnsProp : NO_ITEMS
  const rows = Array.isArray(rowsProp) ? rowsProp : NO_ITEMS
  const effectiveMaxRows = maxRows ?? pageSize
  const [query, setQuery] = useState("")
  const [sortCol, setSortCol] = useState<string | null>(null)
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc")
  const [copied, flashCopied] = useFlash(1600)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const base = q
      ? rows.filter((row) =>
          columns.some((col) => String(row[col.key] ?? "").toLowerCase().includes(q)),
        )
      : [...rows]

    if (sortCol) {
      base.sort((a, b) => {
        const av = a[sortCol]
        const bv = b[sortCol]
        if (typeof av === "number" && typeof bv === "number") {
          return sortDir === "asc" ? av - bv : bv - av
        }
        return sortDir === "asc"
          ? String(av ?? "").localeCompare(String(bv ?? ""))
          : String(bv ?? "").localeCompare(String(av ?? ""))
      })
    }
    return effectiveMaxRows ? base.slice(0, effectiveMaxRows) : base
  }, [rows, columns, query, sortCol, sortDir, effectiveMaxRows])

  const handleSort = (key: string) => {
    if (sortCol === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"))
    } else {
      setSortCol(key)
      setSortDir("asc")
    }
  }

  const handleCopyCsv = () => {
    const esc = (v: unknown) => {
      const s = Array.isArray(v) ? v.join(";") : String(v ?? "")
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
    }
    const header = columns.map((c) => esc(c.label)).join(",")
    const body = filtered.map((r) => columns.map((c) => esc(r[c.key])).join(",")).join("\n")
    copyToClipboard(`${header}\n${body}`)
    flashCopied(true)
  }

  return (
    <div className="viz-block flex min-w-0 flex-col overflow-hidden">
      {title || searchable || copyCsv ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3.5 py-2.5">
          {title ? <div className="text-heading font-medium text-primary">{title}</div> : <span />}
          <div className="flex min-w-0 items-center gap-2">
            {searchable ? (
              <label className="relative flex min-w-0 items-center">
                <AppIcon icon={Search01Icon} className="pointer-events-none absolute left-2.5 size-3.5 text-muted" />
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="Filter rows"
                  placeholder="Filter rows…"
                  className="viz-field viz-field-search h-7 w-44 pr-2.5 text-caption"
                />
              </label>
            ) : null}
            {copyCsv ? (
              <button
                type="button"
                onClick={handleCopyCsv}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--viz-radius-control,8px)] px-2 text-caption font-medium text-secondary transition-colors duration-fast hover:bg-hover hover:text-primary"
              >
                {copied ? (
                  <AppIcon icon={Tick02Icon} className="size-3 text-success" />
                ) : (
                  <AppIcon icon={Copy01Icon} className="size-3" />
                )}
                <span>{copied ? "Copied" : "CSV"}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="overflow-x-auto tk-scroll">
        <table className="w-full border-collapse text-left text-body [overflow-wrap:normal]">
          <thead>
            <tr className="border-b border-hairline bg-band">
              {columns.map((col) => {
                const sortable =
                  sortableDefault && col.sortable !== false && col.format !== "sparkline"
                return (
                  <th
                    key={col.key}
                    className={cn(
                      "whitespace-nowrap px-3.5 py-2 text-caption font-medium text-secondary",
                      columnAlign(col),
                    )}
                    aria-sort={
                      sortCol === col.key ? (sortDir === "asc" ? "ascending" : "descending") : undefined
                    }
                  >
                    {sortable ? (
                      <button
                        type="button"
                        onClick={() => handleSort(col.key)}
                        className={cn(
                          "group/sort inline-flex cursor-pointer items-center gap-1 transition-colors hover:text-primary",
                          columnAlign(col) === "text-right" && "flex-row-reverse",
                        )}
                      >
                        <span>{col.label}</span>
                        {sortCol === col.key ? (
                          <span aria-hidden="true" className="text-[var(--yk-a-300)]">
                            {sortDir === "asc" ? "↑" : "↓"}
                          </span>
                        ) : (
                          <AppIcon
                            icon={ArrowUpDownIcon}
                            className="size-3 opacity-0 transition-opacity group-hover/sort:opacity-100 group-focus-visible/sort:opacity-100"
                          />
                        )}
                      </button>
                    ) : (
                      col.label
                    )}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className="px-3.5 py-6 text-center text-caption text-muted">
                  No matching rows
                </td>
              </tr>
            ) : (
              filtered.map((row, rIdx) => (
                <tr
                  key={rIdx}
                  className="border-b border-hairline transition-colors duration-fast last:border-b-0 hover:bg-hover"
                >
                  {columns.map((col) => {
                    const val = row[col.key]
                    return (
                      <td
                        key={col.key}
                        className={cn(
                          "px-3.5 text-primary",
                          compact ? "py-1.5 text-footnote" : "py-2.5 text-body",
                          columnAlign(col),
                        )}
                      >
                        {renderTableCell(val, col.format)}
                      </td>
                    )
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function renderTableCell(val: unknown, format: DataTableColumn["format"]) {
  if (val === null || val === undefined) return <span className="text-muted">—</span>
  if (format === "sparkline" && Array.isArray(val)) {
    const nums = val.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
    return nums.length >= 2 ? <LazySparkline values={nums} width={72} height={20} showArea showEndDot={false} /> : "—"
  }
  if (format === "badge") {
    const text = String(val)
    const lower = text.toLowerCase()
    const tone: VisualTone =
      /\b(ok|pass|passed|done|active|live|healthy|success|up|growing)\b/.test(lower)
        ? "success"
        : /warn|pending|slow|waiting|degraded|watch|paused/.test(lower)
          ? "warning"
          : /fail|err|down|critical|bad/.test(lower)
            ? "danger"
            : "neutral"
    return (
      <span
        className={cn(
          "inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium",
          tonePillClasses(tone),
        )}
      >
        {text}
      </span>
    )
  }
  if (typeof val === "number") {
    if (format === "currency") return `$${val.toLocaleString()}`
    if (format === "percent") return `${val.toLocaleString()}%`
    return val.toLocaleString()
  }
  return String(val)
}

export interface ComparisonRow {
  readonly label: string
  readonly values?: readonly (string | number | boolean)[]
  readonly highlight?: number
  readonly left?: string | number
  readonly right?: string | number
  readonly winner?: "left" | "right" | "tie"
  readonly delta?: string
}

export function VisualComparisonCard(props: {
  readonly title?: string
  readonly subtitle?: string
  readonly columns?: readonly string[]
  readonly leftLabel?: string
  readonly rightLabel?: string
  readonly rows: readonly ComparisonRow[]
}) {
  const { title, subtitle } = props
  const columns = Array.isArray(props.columns)
    ? props.columns
    : [props.leftLabel ?? "", props.rightLabel ?? ""]
  const rows = Array.isArray(props.rows) ? props.rows : NO_ITEMS
  const gridCols =
    columns.length === 2
      ? "grid-cols-[1.2fr_1fr_1fr]"
      : columns.length <= 1
        ? "grid-cols-[1.2fr_1fr]"
        : `grid-cols-[1.2fr_repeat(${columns.length},1fr)]`
  const gridStyle =
    columns.length > 2 ? { gridTemplateColumns: `1.2fr repeat(${columns.length}, minmax(0, 1fr))` } : undefined

  const rowValues = (row: ComparisonRow): readonly (string | number | boolean)[] =>
    Array.isArray(row.values) ? row.values : [row.left ?? "", row.right ?? ""]
  const highlightedIdx = (row: ComparisonRow): number => {
    if (typeof row.highlight === "number") return row.highlight
    if (row.winner === "left") return 0
    if (row.winner === "right") return 1
    return -1
  }

  return (
    <div className="viz-block flex min-w-0 flex-col overflow-hidden">
      {title || subtitle ? (
        <div className="border-b border-hairline px-4 py-3">
          {title ? <div className="text-heading font-medium text-primary">{title}</div> : null}
          {subtitle ? <div className="mt-0.5 text-footnote text-secondary">{subtitle}</div> : null}
        </div>
      ) : null}
      <div
        className={cn(
          "grid gap-2 border-b border-hairline bg-band px-4 py-2 text-caption font-medium text-secondary",
          columns.length <= 2 && gridCols,
        )}
        style={gridStyle}
      >
        <span />
        {columns.map((col, idx) => (
          <span key={idx} className="text-right">
            {col}
          </span>
        ))}
      </div>
      <div className="divide-y divide-hairline">
        {rows.map((row, idx) => (
          <div
            key={idx}
            className={cn(
              "grid items-center gap-2 px-4 py-2.5 text-body transition-colors duration-fast hover:bg-hover",
              columns.length <= 2 && gridCols,
            )}
            style={gridStyle}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-secondary">{row.label}</span>
              {row.delta ? (
                <span className="text-caption tabular-nums text-muted">{row.delta}</span>
              ) : null}
            </div>
            {rowValues(row).map((value, vIdx) => {
              const isWin = highlightedIdx(row) === vIdx
              return (
                <span
                  key={vIdx}
                  className={cn(
                    "text-right tabular-nums",
                    isWin ? "font-medium text-primary" : "text-secondary",
                  )}
                >
                  {isWin ? (
                    <span className="inline-block rounded-md bg-[var(--yk-accent-faint)] px-1.5 py-0.5 text-[var(--yk-a-100)]">
                      {String(value)}
                    </span>
                  ) : (
                    String(value)
                  )}
                </span>
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}

export function VisualKeyValueList({
  title,
  layout: layoutProp,
  columns,
  items: itemsProp,
}: {
  readonly title?: string
  readonly layout?: "stacked" | "inline" | "grid"
  readonly columns?: "1" | "2"
  readonly items: readonly {
    readonly label?: string
    readonly key?: string
    readonly value: string | number | boolean
    readonly copyable?: boolean
    readonly tone?: VisualTone | string
    readonly href?: string
  }[]
}) {
  const layout =
    layoutProp ?? (columns === "2" ? "grid" : columns === "1" ? "inline" : "inline")
  const items = (Array.isArray(itemsProp) ? itemsProp : NO_ITEMS).map((item) => ({
    ...item,
    label: item.label ?? item.key ?? "",
    tone: normalizeVisualTone(item.tone),
  }))
  const [copiedIdx, flashCopiedIdx] = useFlash<number>(1400)

  const doCopy = (idx: number, text: string) => {
    copyToClipboard(text)
    flashCopiedIdx(idx)
  }

  return (
    <div className="flex flex-col gap-2">
      {title ? <div className="text-heading font-medium text-primary">{title}</div> : null}
      <div
        className={cn(
          layout === "grid"
            ? "grid grid-cols-1 gap-2.5 @sm:grid-cols-2"
            : "viz-block divide-y divide-hairline px-3.5",
        )}
      >
        {items.map((item, idx) => {
          const text = String(item.value)
          const href = item.href ? safeHref(item.href) : undefined
          return (
            <div
              key={idx}
              className={cn(
                layout === "grid"
                  ? "viz-tile flex flex-col gap-1 px-3.5 py-2.5"
                  : layout === "stacked"
                    ? "flex flex-col gap-0.5 py-2.5"
                    : "flex items-baseline justify-between gap-4 py-2.5",
              )}
            >
              <span className="text-caption font-medium text-secondary">{item.label}</span>
              <div className="flex min-w-0 items-center gap-1.5 text-body text-primary">
                {href ? (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 truncate text-footnote font-medium text-accent hover:underline"
                  >
                    <span className="truncate">{text}</span>
                    <AppIcon icon={LinkSquare02Icon} className="size-3 shrink-0" />
                  </a>
                ) : item.copyable ? (
                  <button
                    type="button"
                    aria-label={`Copy ${item.label}: ${text}`}
                    onClick={() => doCopy(idx, text)}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 border-b border-dashed border-strong text-left transition-colors hover:border-current",
                      item.tone && toneBadgeClasses(item.tone),
                    )}
                  >
                    <span>{copiedIdx === idx ? "Copied" : text}</span>
                    <AppIcon
                      icon={copiedIdx === idx ? Tick02Icon : Copy01Icon}
                      className={cn("size-3 shrink-0", copiedIdx === idx ? "text-success" : "text-muted")}
                    />
                  </button>
                ) : (
                  <span className={cn("font-medium", item.tone && toneBadgeClasses(item.tone))}>
                    {text}
                  </span>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function VisualCallout({
  title,
  text: textProp,
  body,
  tone: toneProp = "info",
}: {
  readonly title?: string
  readonly text?: string
  readonly body?: string
  readonly tone?: "info" | "success" | "warning" | "danger" | "neutral" | string
}) {
  const text = textProp ?? body ?? ""
  const tone = ((): "info" | "success" | "warning" | "danger" | "neutral" => {
    switch (normalizeVisualTone(toneProp)) {
      case "success":
        return "success"
      case "warning":
        return "warning"
      case "danger":
        return "danger"
      case "accent":
        return "info"
      case "neutral":
        return "neutral"
      default:
        return "info"
    }
  })()
  const Icon =
    tone === "success"
      ? CheckmarkCircle02Icon
      : tone === "warning"
        ? Alert02Icon
        : tone === "danger"
          ? CancelCircleIcon
          : InformationCircleIcon
  const iconCls = toneBadgeClasses(tone)

  return (
    <div
      className={cn(
        "flex items-start gap-2.5 rounded-[var(--viz-radius-block,10px)] border px-3.5 py-3 shadow-[var(--yk-edge-top)]",
        toneSurfaceClasses(tone),
      )}
    >
      <AppIcon icon={Icon} className={cn("mt-0.5 size-4 shrink-0", iconCls)} />
      <div className="min-w-0 flex-1">
        {title ? <div className="text-body font-medium text-primary">{title}</div> : null}
        {text ? <div className={cn("text-footnote text-secondary", title && "mt-0.5")}>{text}</div> : null}
      </div>
    </div>
  )
}

export function VisualEntityCard({
  name: nameProp,
  title,
  subtitle,
  description,
  avatar,
  initials,
  status: statusProp,
  badge,
  tone,
  statusTone: statusToneProp,
  tags,
  meta,
  href,
}: {
  readonly name?: string
  readonly title?: string
  readonly subtitle?: string
  readonly description?: string
  readonly avatar?: string
  readonly initials?: string
  readonly status?: string
  readonly badge?: string
  readonly tone?: string
  readonly statusTone?: VisualTone | string
  readonly tags?: readonly string[]
  readonly meta?: readonly { readonly label: string; readonly value: string }[]
  readonly href?: string
}) {
  const name = nameProp ?? title ?? ""
  const status = statusProp ?? badge
  const statusTone = normalizeVisualTone(statusToneProp) ?? normalizeVisualTone(tone)
  const safeAvatar = avatar ? safeHref(avatar) : undefined
  const safeLink = href ? safeHref(href) : undefined
  return (
    <div className="viz-block flex flex-col gap-2.5 p-3.5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          {safeAvatar ? (
            <img src={safeAvatar} alt={name} className="size-9 shrink-0 rounded-full object-cover" />
          ) : initials ? (
            <div className="flex size-9 shrink-0 items-center justify-center rounded-full border border-hairline bg-field text-caption font-semibold text-primary">
              {initials}
            </div>
          ) : null}
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              {safeLink ? (
                <a
                  href={safeLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-heading font-medium text-primary hover:text-accent hover:underline"
                >
                  {name}
                </a>
              ) : (
                <span className="text-heading font-medium text-primary">{name}</span>
              )}
            </div>
            {subtitle ? <div className="truncate text-caption text-secondary">{subtitle}</div> : null}
          </div>
        </div>
        {status ? (
          <span
            className={cn(
              "shrink-0 rounded-full border px-2 py-0.5 text-2xs font-medium",
              tonePillClasses(statusTone),
            )}
          >
            {status}
          </span>
        ) : null}
      </div>
      {description ? <p className="text-footnote text-secondary">{description}</p> : null}
      {tags && tags.length > 0 ? <VisualTagList items={tags} /> : null}
      {Array.isArray(meta) && meta.length > 0 ? (
        <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-hairline pt-2 text-caption">
          {meta.map((m, idx) => (
            <span key={idx} className="text-secondary">
              <span className="text-muted">{m.label}: </span>
              <span className="font-medium text-primary">{m.value}</span>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export function VisualLinkCard({
  title,
  url,
  description: descriptionProp,
  subtitle,
  domain,
  badge,
}: {
  readonly title: string
  readonly url: string
  readonly description?: string
  readonly subtitle?: string
  readonly domain?: string
  readonly badge?: string
}) {
  const description = descriptionProp ?? subtitle
  const safe = safeHref(url)
  const resolvedDomain =
    domain ??
    (() => {
      try {
        return new URL(url).hostname.replace(/^www\./, "")
      } catch {
        return url
      }
    })()

  const inner = (
    <div className="viz-block group/link flex items-start justify-between gap-3 px-3.5 py-3 transition-colors duration-fast hover:border-line hover:bg-raised">
      <div className="min-w-0">
        <div className="text-caption text-muted">{resolvedDomain}</div>
        <div className="mt-0.5 flex items-center gap-2">
          <span className="truncate text-body font-medium text-primary">{title}</span>
          {badge ? (
            <span className="rounded-full border border-hairline bg-control px-2 py-0.5 text-3xs font-medium text-secondary">
              {badge}
            </span>
          ) : null}
        </div>
        {description ? <div className="mt-0.5 line-clamp-2 text-footnote text-secondary">{description}</div> : null}
      </div>
      <AppIcon
        icon={LinkSquare02Icon}
        className="mt-0.5 size-4 shrink-0 text-muted transition-transform duration-fast group-hover/link:translate-x-0.5 group-hover/link:-translate-y-0.5 group-hover/link:text-primary"
        aria-hidden="true"
      />
    </div>
  )

  return safe ? (
    <a href={safe} target="_blank" rel="noopener noreferrer" className="block no-underline">
      {inner}
    </a>
  ) : (
    inner
  )
}

export function VisualAvatarGroup({
  items,
  max = 5,
  size = "md",
}: {
  readonly items: readonly {
    readonly name: string
    readonly color?: string
    readonly src?: string
    readonly initials?: string
    readonly status?: "online" | "busy" | "offline"
  }[]
  readonly max?: number
  readonly size?: "sm" | "md" | "lg"
}) {
  const safeItems = Array.isArray(items) ? items : NO_ITEMS
  const visible = safeItems.slice(0, max)
  const overflow = Math.max(0, safeItems.length - visible.length)
  const dim = size === "sm" ? "size-6 text-3xs" : size === "lg" ? "size-9 text-caption" : "size-7 text-2xs"

  return (
    <div className="flex items-center -space-x-2">
      {visible.map((item, idx) => {
        const safeSrc = item.src ? safeHref(item.src) : undefined
        const init =
          item.initials ??
          (item.name ?? "")
            .split(/\s+/)
            .filter((p: string) => Boolean(p))
            .slice(0, 2)
            .map((p: string) => p[0]?.toUpperCase() ?? "")
            .join("")
        return (
          <div
            key={idx}
            title={item.name}
            style={{ backgroundColor: resolveChartColor(item.color, [1, 5, 3, 4][idx % 4]!) }}
            className={cn(
              "relative inline-flex items-center justify-center rounded-full ring-2 ring-[var(--viz-surface-shell,var(--yk-bg-subtle))] font-semibold text-[var(--yk-bg-canvas)]",
              dim,
            )}
          >
            {safeSrc ? (
              <img src={safeSrc} alt={item.name} className="size-full rounded-full object-cover" />
            ) : (
              init
            )}
            {item.status ? (
              <span
                className="absolute right-0 bottom-0 size-2 rounded-full ring-1 ring-[var(--viz-surface-shell,var(--yk-bg-subtle))]"
                style={{
                  backgroundColor:
                    item.status === "online"
                      ? "var(--cds-chart-status-good)"
                      : item.status === "busy"
                        ? "var(--cds-chart-status-warning)"
                        : "var(--cds-text-muted)",
                }}
              />
            ) : null}
          </div>
        )
      })}
      {overflow > 0 ? <span className="pl-4 text-caption text-secondary">+{overflow} more</span> : null}
    </div>
  )
}

export function VisualTagList({
  items: itemsProp,
  tags,
}: {
  readonly items?: readonly (string | { readonly label: string; readonly tone?: VisualTone | string })[]
  readonly tags?: readonly (string | { readonly label: string; readonly tone?: VisualTone | string })[]
}) {
  const items = Array.isArray(itemsProp) ? itemsProp : Array.isArray(tags) ? tags : NO_ITEMS
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {items.map((item, idx) => {
        const label = typeof item === "string" ? item : (item.label ?? "")
        const tone = typeof item === "string" ? "neutral" : normalizeVisualTone(item.tone)
        return (
          <span
            key={idx}
            className={cn(
              "inline-flex items-center rounded-full border px-2.5 py-0.5 text-caption font-medium",
              tonePillClasses(tone),
            )}
          >
            {label}
          </span>
        )
      })}
    </div>
  )
}

export function VisualBadge({
  label,
  tone: toneProp = "neutral",
  dot = false,
  pulse = false,
}: {
  readonly label: string
  readonly tone?: VisualTone | string
  readonly dot?: boolean
  readonly pulse?: boolean
}) {
  const tone = normalizeVisualTone(toneProp) ?? "neutral"
  return (
    <span
      className={cn(
        "inline-flex w-fit items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-caption font-medium",
        tonePillClasses(tone),
      )}
    >
      {dot ? (
        <span className="relative flex size-1.5">
          {pulse ? (
            <span
              className="absolute inline-flex size-full animate-ping rounded-full opacity-60"
              style={{ backgroundColor: toneDotColor(tone) }}
            />
          ) : null}
          <span
            className="relative inline-flex size-1.5 rounded-full"
            style={{ backgroundColor: toneDotColor(tone) }}
          />
        </span>
      ) : null}
      <span>{label}</span>
    </span>
  )
}

export function VisualCodeSnippet({
  code,
  language,
  title,
}: {
  readonly code: string
  readonly language?: string
  readonly title?: string
}) {
  return <MarkdownCodeBlock code={code ?? ""} language={language} title={title} className="my-0" />
}

export function VisualDiffView({
  title,
  filename,
  beforeLabel,
  afterLabel,
  before: beforeProp,
  after: afterProp,
}: {
  readonly title?: string
  readonly filename?: string
  readonly beforeLabel?: string
  readonly afterLabel?: string
  readonly before: string
  readonly after: string
}) {
  const before = typeof beforeProp === "string" ? beforeProp : ""
  const after = typeof afterProp === "string" ? afterProp : ""
  const oldLines = before.split("\n")
  const newLines = after.split("\n")
  const lines = Array.from({ length: Math.max(oldLines.length, newLines.length) }, (_, i) => {
    const a = (oldLines[i] ?? "").split(/(\s+)/)
    const b = (newLines[i] ?? "").split(/(\s+)/)
    let start = 0
    let end = 0
    const len = Math.min(a.length, b.length)
    while (start < len && a[start] === b[start]) start++
    while (end < len - start && a[a.length - end - 1] === b[b.length - end - 1]) end++
    const removed = a.slice(start, a.length - end).join("")
    const added = b.slice(start, b.length - end).join("")
    return (
      <div key={i} className="min-h-5 whitespace-pre-wrap">
        {a.slice(0, start).join("")}
        {removed && (
          <del className="rounded-sm bg-tint-orange px-1 text-muted decoration-[var(--yk-tint-orange)]">
            {removed}
          </del>
        )}
        {removed && added ? " " : null}
        {added && <ins className="rounded-sm bg-success px-1 text-primary no-underline">{added}</ins>}
        {a.slice(a.length - end).join("")}
      </div>
    )
  })

  return (
    <div className="viz-block flex flex-col overflow-hidden">
      {title || filename || beforeLabel || afterLabel ? (
        <div className="flex items-center justify-between border-b border-hairline bg-band px-3.5 py-2 text-caption text-secondary">
          <span className="font-medium text-primary">{title ?? filename ?? ""}</span>
          <span className="flex items-center gap-2 font-mono text-2xs text-muted">
            {beforeLabel ? <span>{beforeLabel}</span> : null}
            {beforeLabel && afterLabel ? <span>→</span> : null}
            {afterLabel ? <span>{afterLabel}</span> : null}
            {title && filename ? <span>{filename}</span> : null}
          </span>
        </div>
      ) : null}
      <div className="max-h-64 space-y-1 overflow-auto p-3.5 font-mono text-code text-secondary tk-scroll">
        {lines}
      </div>
    </div>
  )
}

export function VisualText({
  text,
  variant = "body",
  tone: toneProp = "default",
  weight = "normal",
}: {
  readonly text: string
  readonly variant?: "body" | "muted" | "caption" | "lead" | "heading" | "title" | "mono"
  readonly tone?:
    | "default"
    | "secondary"
    | "muted"
    | "accent"
    | "success"
    | "warning"
    | "danger"
    | "good"
    | "warn"
    | "bad"
    | "info"
    | "neutral"
  readonly weight?: "normal" | "medium" | "semibold"
}) {
  const tone =
    toneProp === "secondary" || toneProp === "muted" || toneProp === "default"
      ? toneProp
      : normalizeVisualTone(toneProp)
  const variantCls =
    variant === "title"
      ? "font-title text-title"
      : variant === "heading"
        ? "text-heading font-medium"
        : variant === "lead"
          ? "text-base"
          : variant === "caption"
            ? "text-caption"
            : variant === "mono"
              ? "font-mono text-code"
              : variant === "muted"
                ? "text-footnote text-secondary"
                : "text-body"
  const toneCls =
    tone === "secondary"
      ? "text-secondary"
      : tone === "muted"
        ? "text-muted"
        : tone === "info"
          ? "text-info"
          : tone === "accent"
            ? "text-[var(--yk-a-200)]"
            : tone === "success"
              ? "text-success"
              : tone === "warning"
                ? "text-warning"
                : tone === "danger"
                  ? "text-tint-orange"
                  : variant === "muted"
                    ? "text-secondary"
                    : "text-primary"
  const weightCls =
    weight === "semibold" ? "font-semibold" : weight === "medium" ? "font-medium" : undefined
  return <p className={cn("m-0 break-words", variantCls, toneCls, weightCls)}>{text}</p>
}

export function VisualMarkdownText({ content }: { readonly content: string }) {
  return (
    <div className="flex flex-col gap-1.5 text-body text-primary [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5">
      <ReactMarkdown
        allowedElements={["p", "strong", "em", "code", "a", "ul", "ol", "li", "br"]}
        unwrapDisallowed
        components={{
          a: ({ href, children }) => {
            const safe = safeHref(href)
            return safe ? (
              <a
                href={safe}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent underline decoration-strong underline-offset-3 hover:decoration-accent"
              >
                {children}
              </a>
            ) : (
              <>{children}</>
            )
          },
          code: ({ children }) => (
            <code className="rounded bg-control px-1.5 py-0.5 font-mono text-code text-primary">
              {children}
            </code>
          ),
        }}
      >
        {typeof content === "string" ? content : ""}
      </ReactMarkdown>
    </div>
  )
}
