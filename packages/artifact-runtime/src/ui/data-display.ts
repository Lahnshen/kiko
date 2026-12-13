import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  ArrowUpDownIcon,
  Copy01Icon,
  Search01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons"
import { useSignal } from "@preact/signals"
import { h } from "preact"
import { useEffect, useMemo, useState } from "preact/hooks"
import {
  dataAttr,
  mergeClass,
  pickDomProps,
  type BaseProps,
  type ComponentChildren,
  type UIElement,
} from "./_shared.js"
import { Button } from "./actions.js"
import { Empty, EmptyDescription, EmptyTitle } from "./feedback.js"
import { Checkbox, Input } from "./forms.js"
import { Icon } from "./icon.js"

// ── Table ─────────────────────────────────────────────────────────────────────

export function Table(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "div",
    { "data-slot": "table-container" },
    h("table", { "data-slot": "table", ...domProps, class: mergeClass(props) }, props.children),
  )
}

export function TableHeader(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("thead", { "data-slot": "table-header", ...domProps, class: mergeClass(props) }, props.children)
}

export function TableBody(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("tbody", { "data-slot": "table-body", ...domProps, class: mergeClass(props) }, props.children)
}

export function TableFooter(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("tfoot", { "data-slot": "table-footer", ...domProps, class: mergeClass(props) }, props.children)
}

export interface TableRowProps extends BaseProps {
  readonly selected?: boolean
  readonly onClick?: (event: MouseEvent) => void
}

const OMIT_TABLE_ROW = new Set(["selected", "onClick"])

export function TableRow(props: TableRowProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TABLE_ROW)
  return h(
    "tr",
    {
      "data-slot": "table-row",
      "data-state": props.selected ? "selected" : props["data-state"],
      onClick: props.onClick,
      ...domProps,
      class: mergeClass(props),
    },
    props.children,
  )
}

export interface TableHeadProps extends BaseProps {
  readonly numeric?: boolean
  readonly colSpan?: number
  readonly scope?: "col" | "row" | "colgroup" | "rowgroup"
}

const OMIT_TABLE_CELL = new Set(["numeric", "colSpan", "scope"])

export function TableHead(props: TableHeadProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TABLE_CELL)
  return h(
    "th",
    {
      scope: props.scope ?? "col",
      colSpan: props.colSpan,
      "data-slot": "table-head",
      "data-num": dataAttr(props.numeric),
      ...domProps,
      class: mergeClass(props, props.numeric && "yk-num"),
    },
    props.children,
  )
}

export interface TableCellProps extends BaseProps {
  readonly numeric?: boolean
  readonly colSpan?: number
}

export function TableCell(props: TableCellProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_TABLE_CELL)
  return h(
    "td",
    {
      colSpan: props.colSpan,
      "data-slot": "table-cell",
      "data-num": dataAttr(props.numeric),
      ...domProps,
      class: mergeClass(props, props.numeric && "yk-num"),
    },
    props.children,
  )
}

export function TableCaption(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h("caption", { "data-slot": "table-caption", ...domProps, class: mergeClass(props) }, props.children)
}

// ── DataTable (Signals-backed sortable / filterable / selectable / paginated) ─

export interface DataTableColumn<T> {
  readonly id: string
  readonly header: ComponentChildren
  readonly accessor?: keyof T | ((row: T) => unknown)
  readonly cell?: (row: T) => ComponentChildren
  readonly sortable?: boolean
  readonly numeric?: boolean
  readonly sortValue?: (row: T) => string | number
}

export interface DataTableProps<T> extends BaseProps {
  readonly columns: readonly DataTableColumn<T>[]
  readonly data: readonly T[]
  readonly getRowId?: (row: T, index: number) => string
  readonly searchable?: boolean
  readonly searchPlaceholder?: string
  readonly selectable?: boolean
  readonly selectedIds?: readonly string[]
  readonly onSelectionChange?: (ids: readonly string[]) => void
  readonly pageSize?: number
  readonly emptyTitle?: string
  readonly emptyDescription?: string
  readonly caption?: string
}

const OMIT_DATA_TABLE = new Set([
  "columns",
  "data",
  "getRowId",
  "searchable",
  "searchPlaceholder",
  "selectable",
  "selectedIds",
  "onSelectionChange",
  "pageSize",
  "emptyTitle",
  "emptyDescription",
  "caption",
])

function readColumnValue<T>(row: T, col: DataTableColumn<T>): unknown {
  if (row === null || row === undefined) return undefined
  if (typeof col.accessor === "function") return col.accessor(row)
  if (col.accessor !== undefined) return row[col.accessor]
  const record = row as unknown as Record<string, unknown>
  return record[col.id]
}

export function DataTable<T>(props: DataTableProps<T>): UIElement {
  const {
    columns: rawColumns,
    data: rawData,
    getRowId,
    searchable = false,
    searchPlaceholder = "Filter rows...",
    selectable = false,
    selectedIds,
    onSelectionChange,
    pageSize,
    emptyTitle = "No results",
    emptyDescription = "Adjust your filter or add data to get started.",
    caption,
  } = props
  const columns = Array.isArray(rawColumns) ? rawColumns : []
  const data = Array.isArray(rawData) ? rawData : []

  const query = useSignal("")
  const sortState = useSignal<{ readonly colId: string | null; readonly dir: "asc" | "desc" }>({
    colId: null,
    dir: "asc",
  })
  const page = useSignal(1)
  const internalSelected = useSignal<readonly string[]>([])

  const activeSelected = selectedIds ?? internalSelected.value
  const selectedSet = new Set(activeSelected)

  function updateSelection(next: readonly string[]): void {
    if (selectedIds === undefined) {
      internalSelected.value = next
    }
    onSelectionChange?.(next)
  }

  const rowIdOf = (row: T, index: number): string => {
    if (getRowId) return getRowId(row, index)
    const record = row as unknown as Record<string, unknown>
    return typeof record["id"] === "string" || typeof record["id"] === "number" ? String(record["id"]) : String(index)
  }

  const queryValue = query.value
  const currentSort = sortState.value

  const filtered = useMemo(() => {
    const q = queryValue.trim().toLowerCase()
    const indexed = data.map((row, index) => ({ row, id: rowIdOf(row, index) }))
    if (!q) return indexed
    return indexed.filter(({ row }) =>
      columns.some((col) => {
        const val = readColumnValue(row, col)
        return val !== null && val !== undefined && String(val).toLowerCase().includes(q)
      }),
    )
  }, [data, columns, getRowId, queryValue])

  const sorted = useMemo(() => {
    const list = [...filtered]
    const { colId, dir } = currentSort
    if (!colId) return list
    const col = columns.find((c) => c.id === colId)
    if (!col) return list
    list.sort((a, b) => {
      const av = col.sortValue ? col.sortValue(a.row) : readColumnValue(a.row, col)
      const bv = col.sortValue ? col.sortValue(b.row) : readColumnValue(b.row, col)
      let cmp = 0
      if (typeof av === "number" && typeof bv === "number") {
        cmp = av - bv
      } else {
        cmp = String(av ?? "").localeCompare(String(bv ?? ""), undefined, { numeric: true, sensitivity: "base" })
      }
      return dir === "asc" ? cmp : -cmp
    })
    return list
  }, [filtered, columns, currentSort])

  const effectivePageSize = pageSize && pageSize > 0 ? pageSize : sorted.length || 1
  const totalPages = Math.max(1, Math.ceil(sorted.length / effectivePageSize))
  const currentPage = Math.min(page.value, totalPages)
  const visibleRows = pageSize
    ? sorted.slice((currentPage - 1) * effectivePageSize, currentPage * effectivePageSize)
    : sorted

  const allVisibleSelected = visibleRows.length > 0 && visibleRows.every((item) => selectedSet.has(item.id))
  const someVisibleSelected = !allVisibleSelected && visibleRows.some((item) => selectedSet.has(item.id))

  function toggleSort(colId: string): void {
    const cur = sortState.value
    if (cur.colId !== colId) {
      sortState.value = { colId, dir: "asc" }
    } else if (cur.dir === "asc") {
      sortState.value = { colId, dir: "desc" }
    } else {
      sortState.value = { colId: null, dir: "asc" }
    }
    page.value = 1
  }

  function toggleAllVisible(): void {
    if (allVisibleSelected) {
      const visibleSet = new Set(visibleRows.map((r) => r.id))
      updateSelection(activeSelected.filter((id) => !visibleSet.has(id)))
    } else {
      const next = new Set(activeSelected)
      for (const item of visibleRows) next.add(item.id)
      updateSelection([...next])
    }
  }

  function toggleRow(id: string): void {
    if (selectedSet.has(id)) {
      updateSelection(activeSelected.filter((x) => x !== id))
    } else {
      updateSelection([...activeSelected, id])
    }
  }

  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_DATA_TABLE)
  const colSpan = columns.length + (selectable ? 1 : 0)

  return h(
    "div",
    { "data-slot": "data-table", ...domProps, class: mergeClass(props) },
    searchable || selectable
      ? h(
          "div",
          { "data-slot": "data-table-toolbar" },
          searchable
            ? h(
                "div",
                { "data-slot": "data-table-search" },
                h(Icon, { icon: Search01Icon, size: 14, "data-slot": "data-table-search-icon" }),
                h(Input, {
                  type: "search",
                  value: query.value,
                  placeholder: searchPlaceholder,
                  "aria-label": searchPlaceholder,
                  onValueChange: (val) => {
                    query.value = val
                    page.value = 1
                  },
                }),
              )
            : null,
          selectable
            ? h(
                "span",
                { "data-slot": "data-table-selection-count" },
                `${activeSelected.length} of ${sorted.length} selected`,
              )
            : null,
        )
      : null,
    h(
      Table,
      null,
      caption ? h(TableCaption, null, caption) : null,
      h(
        TableHeader,
        null,
        h(
          TableRow,
          null,
          selectable
            ? h(
                TableHead,
                { "data-slot": "data-table-select-col" },
                h(Checkbox, {
                  "aria-label": "Select all rows",
                  checked: allVisibleSelected ? true : someVisibleSelected ? "indeterminate" : false,
                  onCheckedChange: () => toggleAllVisible(),
                }),
              )
            : null,
          columns.map((col) => {
            const isSorted = sortState.value.colId === col.id
            const ariaSort = col.sortable
              ? isSorted
                ? sortState.value.dir === "asc"
                  ? "ascending"
                  : "descending"
                : "none"
              : undefined
            const sortIcon = !isSorted
              ? ArrowUpDownIcon
              : sortState.value.dir === "asc"
                ? ArrowUp01Icon
                : ArrowDown01Icon
            return h(
              TableHead,
              { key: col.id, numeric: col.numeric, "aria-sort": ariaSort as string | undefined },
              col.sortable
                ? h(
                    "button",
                    {
                      type: "button",
                      "data-slot": "data-table-sort",
                      "data-sorted": isSorted ? sortState.value.dir : undefined,
                      onClick: () => toggleSort(col.id),
                    },
                    col.header,
                    h(Icon, { icon: sortIcon, size: 13 }),
                  )
                : col.header,
            )
          }),
        ),
      ),
      h(
        TableBody,
        null,
        visibleRows.length === 0
          ? h(
              TableRow,
              null,
              h(
                TableCell,
                { colSpan },
                h(
                  Empty,
                  null,
                  h(EmptyTitle, null, emptyTitle),
                  h(EmptyDescription, null, emptyDescription),
                ),
              ),
            )
          : visibleRows.map(({ row, id }) => {
              const isSelected = selectedSet.has(id)
              return h(
                TableRow,
                { key: id, selected: isSelected, "data-row-id": id },
                selectable
                  ? h(
                      TableCell,
                      { "data-slot": "data-table-select-col" },
                      h(Checkbox, {
                        "aria-label": `Select row ${id}`,
                        checked: isSelected,
                        onCheckedChange: () => toggleRow(id),
                      }),
                    )
                  : null,
                columns.map((col) => {
                  const content = col.cell ? col.cell(row) : (readColumnValue(row, col) as ComponentChildren)
                  return h(TableCell, { key: col.id, numeric: col.numeric }, content)
                }),
              )
            }),
      ),
    ),
    pageSize && totalPages > 1
      ? h(
          "div",
          { "data-slot": "data-table-pagination" },
          h("span", { "data-slot": "data-table-page-info", class: "yk-num" }, `Page ${currentPage} of ${totalPages}`),
          h(
            "div",
            { "data-slot": "data-table-page-actions" },
            h(
              Button,
              {
                size: "sm",
                variant: "ghost",
                disabled: currentPage <= 1,
                onClick: () => {
                  page.value = Math.max(1, currentPage - 1)
                },
              },
              "Previous",
            ),
            h(
              Button,
              {
                size: "sm",
                variant: "ghost",
                disabled: currentPage >= totalPages,
                onClick: () => {
                  page.value = Math.min(totalPages, currentPage + 1)
                },
              },
              "Next",
            ),
          ),
        )
      : null,
  )
}

// ── CodeBlock (Paper Mono, copy feedback, line numbers, highlighted lines) ────

export interface CodeBlockProps extends BaseProps {
  readonly code: string
  readonly language?: string
  readonly filename?: string
  readonly showLineNumbers?: boolean
  readonly highlightLines?: readonly number[]
  readonly copyable?: boolean
  readonly onCopy?: (code: string) => void
}

const OMIT_CODE_BLOCK = new Set([
  "code",
  "language",
  "filename",
  "showLineNumbers",
  "highlightLines",
  "copyable",
  "onCopy",
])

export function CodeBlock(props: CodeBlockProps): UIElement {
  const {
    code: rawCode,
    language,
    filename,
    showLineNumbers = false,
    highlightLines,
    copyable = true,
    onCopy,
  } = props
  const code = typeof rawCode === "string" ? rawCode : String(rawCode ?? "")
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1800)
    return () => clearTimeout(timer)
  }, [copied])

  const highlightSet = new Set(highlightLines ?? [])
  const lines = code.replace(/\n$/, "").split("\n")
  const hasHeader = Boolean(filename || language || copyable)
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_CODE_BLOCK)

  async function handleCopy(): Promise<void> {
    try {
      await navigator.clipboard?.writeText(code)
    } catch {
      // Clipboard may be unavailable in restricted sandboxes; still reflect feedback and callback.
    }
    setCopied(true)
    onCopy?.(code)
  }

  return h(
    "div",
    {
      "data-slot": "code-block",
      "data-language": language,
      ...domProps,
      class: mergeClass(props),
    },
    hasHeader
      ? h(
          "div",
          { "data-slot": "code-block-header" },
          h(
            "div",
            { "data-slot": "code-block-meta" },
            filename ? h("span", { "data-slot": "code-block-filename" }, filename) : null,
            language ? h("span", { "data-slot": "code-block-lang" }, language) : null,
          ),
          copyable
            ? h(
                "button",
                {
                  type: "button",
                  "data-slot": "code-block-copy",
                  "data-copied": dataAttr(copied),
                  "aria-label": copied ? "Copied" : "Copy code",
                  onClick: () => {
                    void handleCopy()
                  },
                },
                h(Icon, { icon: copied ? Tick02Icon : Copy01Icon, size: 14 }),
                h("span", null, copied ? "Copied" : "Copy"),
              )
            : null,
        )
      : null,
    h(
      "pre",
      { "data-slot": "code-block-pre" },
      h(
        "code",
        { "data-slot": "code-block-code" },
        lines.map((line, index) => {
          const lineNumber = index + 1
          return h(
            "span",
            {
              key: lineNumber,
              "data-slot": "code-block-line",
              "data-highlighted": dataAttr(highlightSet.has(lineNumber)),
            },
            showLineNumbers
              ? h("span", { "data-slot": "code-block-line-number", "aria-hidden": "true" }, String(lineNumber))
              : null,
            h("span", { "data-slot": "code-block-line-content" }, line || " "),
          )
        }),
      ),
    ),
  )
}

// ── Metric & MetricGrid ───────────────────────────────────────────────────────

export type MetricTone = "neutral" | "success" | "warning" | "danger" | "info"

export interface MetricProps extends BaseProps {
  readonly label: ComponentChildren
  readonly value: ComponentChildren
  readonly delta?: ComponentChildren
  readonly tone?: MetricTone
  readonly changed?: boolean
  readonly hint?: ComponentChildren
}

const OMIT_METRIC = new Set(["label", "value", "delta", "tone", "changed", "hint"])

export function Metric(props: MetricProps): UIElement {
  const { label, value, delta, tone = "neutral", changed, hint } = props
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_METRIC)
  return h(
    "div",
    {
      "data-slot": "metric",
      "data-tone": tone,
      ...domProps,
      class: mergeClass(props, changed && "yk-changed"),
    },
    h("span", { "data-slot": "metric-label" }, label),
    h("span", { "data-slot": "metric-value", class: "yk-num" }, value),
    delta !== undefined
      ? h("span", { "data-slot": "metric-delta", "data-tone": tone, class: "yk-num" }, delta)
      : null,
    hint !== undefined ? h("span", { "data-slot": "metric-hint" }, hint) : null,
  )
}

export function MetricGrid(props: BaseProps): UIElement {
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, new Set())
  return h(
    "div",
    {
      "data-slot": "metric-grid",
      ...domProps,
      class: mergeClass(props, "yk-grid"),
    },
    props.children,
  )
}

// ── DiffView (Paper Mono unified diff) ────────────────────────────────────────

export interface DiffLine {
  readonly kind: "add" | "remove" | "context" | "hunk"
  readonly content: string
  readonly oldLine?: number
  readonly newLine?: number
}

export interface DiffViewProps extends BaseProps {
  readonly diff?: string
  readonly lines?: readonly DiffLine[]
  readonly filename?: string
  readonly showLineNumbers?: boolean
}

const OMIT_DIFF = new Set(["diff", "lines", "filename", "showLineNumbers"])

function parseUnifiedDiff(raw: string): readonly DiffLine[] {
  const out: DiffLine[] = []
  let oldNum = 0
  let newNum = 0
  for (const line of raw.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("@@")) {
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (m) {
        oldNum = Number(m[1])
        newNum = Number(m[2])
      }
      out.push({ kind: "hunk", content: line })
    } else if (line.startsWith("+") && !line.startsWith("+++")) {
      out.push({ kind: "add", content: line.slice(1), newLine: newNum || undefined })
      if (newNum) newNum += 1
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      out.push({ kind: "remove", content: line.slice(1), oldLine: oldNum || undefined })
      if (oldNum) oldNum += 1
    } else {
      const stripped = line.startsWith(" ") ? line.slice(1) : line
      out.push({
        kind: "context",
        content: stripped,
        oldLine: oldNum || undefined,
        newLine: newNum || undefined,
      })
      if (oldNum) oldNum += 1
      if (newNum) newNum += 1
    }
  }
  return out
}

export function DiffView(props: DiffViewProps): UIElement {
  const { diff, lines, filename, showLineNumbers = true } = props
  const parsed = Array.isArray(lines) ? lines : typeof diff === "string" ? parseUnifiedDiff(diff) : []
  const domProps = pickDomProps(props as unknown as Record<string, unknown>, OMIT_DIFF)

  return h(
    "div",
    {
      "data-slot": "diff-view",
      ...domProps,
      class: mergeClass(props),
    },
    filename ? h("div", { "data-slot": "diff-header" }, filename) : null,
    h(
      "pre",
      { "data-slot": "diff-pre" },
      h(
        "code",
        { "data-slot": "diff-code" },
        parsed.map((line, index) => {
          const prefix = line.kind === "add" ? "+" : line.kind === "remove" ? "-" : line.kind === "hunk" ? "" : " "
          return h(
            "span",
            {
              key: index,
              "data-slot": "diff-line",
              "data-kind": line.kind,
            },
            showLineNumbers
              ? h(
                  "span",
                  { "data-slot": "diff-line-number", "aria-hidden": "true" },
                  line.kind === "hunk" ? "" : `${line.oldLine ?? ""}`,
                )
              : null,
            showLineNumbers
              ? h(
                  "span",
                  { "data-slot": "diff-line-number", "aria-hidden": "true" },
                  line.kind === "hunk" ? "" : `${line.newLine ?? ""}`,
                )
              : null,
            h("span", { "data-slot": "diff-line-prefix", "aria-hidden": "true" }, prefix),
            h("span", { "data-slot": "diff-line-content" }, line.content || " "),
          )
        }),
      ),
    ),
  )
}
