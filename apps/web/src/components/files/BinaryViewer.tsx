import { AlertCircleIcon, ArrowDown01Icon, ArrowLeft01Icon, ArrowRight01Icon, ArrowUp01Icon, ArrowUpDownIcon, Database01Icon, TextWrapIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { formatAttachmentSize } from "@kiko/client/chat/attachmentFormat"
import type { Database } from "sql.js"
import { lang } from "sugar-high/lang"
import { previewDelimiter, previewKind } from "~/chat/composer/preview-kind"
import { decodeText, parseDelimited } from "~/chat/preview-read"
import { AttachmentImage } from "~/components/chat/AttachmentImage"
import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon"
import { Button, IconButton } from "~/components/ui/button"
import { Select } from "~/components/ui/controls"
import { highlightCode, SUGAR_HIGH } from "~/lib/code-highlight"
import { limits } from "~/lib/limits"
import { cn } from "~/lib/utils"

const MAX_BINARY_BYTES = 50 * 1024 * 1024
const MAX_ARCHIVE_ENTRY_BYTES = 8 * 1024 * 1024
const SQLITE_PAGE_SIZE = 100
const SQLITE_MAX_TABLES = 100
const SQLITE_MAX_COLUMNS = 50

interface ArchiveEntryItem {
  readonly path: string
  readonly size: number
  readonly directory: boolean
  readonly modified: string | null
  readonly readBytes?: () => Promise<Uint8Array<ArrayBuffer>>
}

interface ArchiveFolderRow {
  readonly path: string
  readonly entryPath: string
  readonly directory: boolean
  readonly size: number
  readonly modified: string | null
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function compareArchiveRows(a: ArchiveFolderRow, b: ArchiveFolderRow): number {
  if (a.directory !== b.directory) return a.directory ? -1 : 1
  return a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" })
}

function formatShortDate(iso: string | null): string {
  if (!iso) return ""
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(date)
}

function guessImageMime(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? ""
  const map: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    bmp: "image/bmp",
    ico: "image/x-icon",
    avif: "image/avif",
    heic: "image/heic",
    heif: "image/heif",
    tif: "image/tiff",
    tiff: "image/tiff",
  }
  return map[ext] ?? "application/octet-stream"
}

function langForPath(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? ""
  return lang(ext) && lang(ext) !== "plaintext" ? ext : "text"
}

async function gunzipBounded(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const cap = Math.min(Math.max(MAX_BINARY_BYTES, bytes.length), bytes.length * limits["archive-ratio"])
  const reader = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      length += next.value.length
      if (length > cap) {
        throw new Error("This archive expands too far to preview safely.")
      }
      chunks.push(next.value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const out = new Uint8Array(new ArrayBuffer(length))
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function parseTarEntries(bytes: Uint8Array<ArrayBuffer>): ArchiveEntryItem[] {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true })
  const field = (at: number, len: number) =>
    decoder.decode(bytes.subarray(at, at + len)).split("\0", 1)[0] ?? ""
  const entries: ArchiveEntryItem[] = []
  let longPath: string | null = null

  for (let at = 0; at + 512 <= bytes.length; ) {
    if (bytes.subarray(at, at + 512).every((b) => b === 0)) break
    if (entries.length >= limits["archive-entries"]) {
      throw new Error("This archive has too many entries to list.")
    }
    const rawName = field(at, 100)
    const prefix = field(at + 257, 5) === "ustar" ? field(at + 345, 155) : ""
    const sizeOctal = field(at + 124, 12).trim()
    const size = Number.parseInt(sizeOctal || "0", 8)
    if (!Number.isSafeInteger(size) || size < 0 || at + 512 + size > bytes.length) {
      throw new Error("This tar archive appears damaged.")
    }
    const type = field(at + 156, 1)
    const contentStart = at + 512
    const contentEnd = contentStart + size

    if (type === "L") {
      longPath = decoder.decode(bytes.subarray(contentStart, contentEnd)).replace(/\0.*$/s, "")
    } else if (type !== "x" && type !== "g" && type !== "K") {
      const path = longPath || (prefix ? `${prefix}/${rawName}` : rawName)
      longPath = null
      if (path) {
        const directory = type === "5" || path.endsWith("/")
        const mtimeSec = Number.parseInt(field(at + 136, 12).trim() || "0", 8)
        const modifiedDate = mtimeSec > 0 ? new Date(mtimeSec * 1000) : null
        const modified = modifiedDate && !Number.isNaN(modifiedDate.getTime()) ? modifiedDate.toISOString() : null
        const sliceStart = contentStart
        const sliceEnd = contentEnd
        entries.push({
          path,
          size,
          directory,
          modified,
          readBytes: directory
            ? undefined
            : async () => {
                if (size > MAX_ARCHIVE_ENTRY_BYTES) {
                  throw new Error("This archived file is larger than 8 MB. Save the archive to open it.")
                }
                const copy = new Uint8Array(new ArrayBuffer(sliceEnd - sliceStart))
                copy.set(bytes.subarray(sliceStart, sliceEnd))
                return copy
              },
        })
      }
    }
    at += 512 + Math.ceil(size / 512) * 512
  }
  return entries
}

async function loadArchiveEntries(name: string, buffer: ArrayBuffer): Promise<ArchiveEntryItem[]> {
  const bytes = new Uint8Array(buffer)
  const isZipMagic =
    bytes.length >= 4 &&
    (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05))

  if (isZipMagic || /\.(zip|jar|epub)$/i.test(name)) {
    const { default: JSZip } = await import("jszip")
    const zip = await JSZip.loadAsync(buffer)
    const entries: ArchiveEntryItem[] = []
    for (const [path, obj] of Object.entries(zip.files)) {
      if (entries.length >= limits["archive-entries"]) {
        throw new Error("This archive has too many entries to list.")
      }
      const rawData = (obj as unknown as { _data?: { uncompressedSize?: number } })._data
      const size = typeof rawData?.uncompressedSize === "number" ? rawData.uncompressedSize : 0
      const modified =
        obj.date && !Number.isNaN(obj.date.getTime()) ? obj.date.toISOString() : null
      entries.push({
        path,
        size,
        directory: obj.dir || path.endsWith("/"),
        modified,
        readBytes: obj.dir
          ? undefined
          : async () => {
              if (size > MAX_ARCHIVE_ENTRY_BYTES) {
                throw new Error("This archived file is larger than 8 MB. Save the archive to open it.")
              }
              const arr = await obj.async("uint8array")
              if (arr.byteLength > MAX_ARCHIVE_ENTRY_BYTES) {
                throw new Error("This archived file is larger than 8 MB. Save the archive to open it.")
              }
              const copy = new Uint8Array(new ArrayBuffer(arr.byteLength))
              copy.set(arr)
              return copy
            },
      })
    }
    if (entries.length === 0) throw new Error("This archive is empty.")
    return entries
  }

  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const inner = await gunzipBounded(bytes)
    const looksLikeTar =
      /\.(tar\.gz|tgz)$/i.test(name) ||
      (inner.length > 262 && new TextDecoder().decode(inner.subarray(257, 262)) === "ustar")
    if (looksLikeTar) {
      const tarred = parseTarEntries(inner)
      if (tarred.length === 0) throw new Error("This archive is empty.")
      return tarred
    }
    const innerName = name.replace(/\.gz$/i, "") || "contents"
    return [
      {
        path: innerName,
        size: inner.byteLength,
        directory: false,
        modified: null,
        readBytes: async () => inner,
      },
    ]
  }

  const tarred = parseTarEntries(bytes)
  if (tarred.length === 0) throw new Error("This archive is empty.")
  return tarred
}

function ArchiveEntryPreview({
  path,
  bytes,
}: {
  readonly path: string
  readonly bytes: Uint8Array<ArrayBuffer>
}) {
  const kind = useMemo(() => previewKind(path), [path])
  const delimiter = useMemo(() => previewDelimiter(path), [path])
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [wrap, setWrap] = useState(false)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- owns an object URL for the image bytes and revokes it on change
  useEffect(() => {
    if (kind !== "image") {
      setImageUrl(null)
      return
    }
    const url = URL.createObjectURL(new Blob([bytes], { type: guessImageMime(path) }))
    setImageUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [bytes, kind, path])

  const decoded = useMemo(() => {
    if (kind === "image") return null
    try {
      return decodeText(bytes)
    } catch {
      return null
    }
  }, [bytes, kind])

  if (kind === "image") {
    if (!imageUrl) {
      return (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-caption text-secondary" role="status">
          Loading image…
        </div>
      )
    }
    return (
      <div className="tk-scroll flex min-h-0 flex-1 items-center justify-center overflow-auto bg-fill-card p-6">
        <AttachmentImage
          name={path}
          mimeType={guessImageMime(path)}
          src={imageUrl}
          alt={path}
          className="max-h-full max-w-full rounded-md object-contain shadow-sm"
        />
      </div>
    )
  }

  if (!decoded) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center" role="status">
        <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
          <AppIcon icon={AlertCircleIcon} className="size-4" aria-hidden="true" />
        </span>
        <p className="max-w-sm text-caption text-secondary">
          Only UTF-8 text, CSV/TSV, JSON, and images can be previewed inside an archive.
        </p>
      </div>
    )
  }

  if (delimiter) {
    const { rows, truncated } = parseDelimited(decoded.text, delimiter)
    const [head, ...body] = rows
    return (
      <div className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto bg-page">
        {truncated ? (
          <p className="border-b border-hairline bg-fill-card px-3 py-1.5 text-caption text-secondary" role="status">
            Showing the first {body.length} rows.
          </p>
        ) : null}
        <table aria-label={path} className="min-w-full border-separate border-spacing-0 text-caption">
          <thead>
            <tr>
              <th className="sticky top-0 z-10 w-12 border-b border-line bg-fill-card px-2 py-1.5 text-right text-muted" />
              {(head ?? []).map((cell, idx) => (
                <th
                  key={idx}
                  className="sticky top-0 z-10 max-w-72 border-b border-line bg-fill-card px-3 py-1.5 text-left font-medium whitespace-nowrap"
                >
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {body.map((row, rIdx) => (
              <tr key={rIdx} className="even:bg-neutral/30">
                <td className="w-12 border-b border-hairline px-2 py-1 text-right text-muted tabular-nums">
                  {rIdx + 1}
                </td>
                {row.map((cell, cIdx) => (
                  <td
                    key={cIdx}
                    className="max-w-72 border-b border-hairline px-3 py-1 align-top whitespace-pre-wrap break-words tabular-nums"
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  const displayText = useMemo(() => {
    if (/\.json$/i.test(path)) {
      try {
        return JSON.stringify(JSON.parse(decoded.text), null, 2)
      } catch {
        return decoded.text
      }
    }
    return decoded.text
  }, [decoded.text, path])

  const normalized = displayText.replace(/\r\n?/g, "\n")
  const language = langForPath(path)
  const highlighted = useMemo(() => {
    if (normalized.length > limits["code-highlight"]) return null
    return highlightCode(normalized, language, false)
  }, [normalized, language])

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between border-b border-hairline bg-fill-card px-3 py-1 text-caption text-secondary">
        <span className="tabular-nums">
          {formatAttachmentSize(bytes.byteLength)}
          {decoded.truncated ? " · Preview limited to 1 MB" : ""}
        </span>
        <IconButton
          size="icon-xs"
          variant="ghost-muted"
          label={wrap ? "Disable word wrap" : "Enable word wrap"}
          aria-pressed={wrap ? "true" : "false"}
          onClick={() => setWrap((w) => !w)}
        >
          <AppIcon icon={TextWrapIcon} className="size-3.5" aria-hidden="true" />
        </IconButton>
      </div>
      <div
        dir="ltr"
        className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto bg-page p-4 font-mono text-caption leading-6"
      >
        {highlighted !== null ? (
          <pre className="m-0 bg-transparent p-0 font-mono text-caption leading-6">
            <code
              className={cn(
                "block",
                wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
                SUGAR_HIGH,
              )}
              dangerouslySetInnerHTML={{ __html: highlighted }}
            />
          </pre>
        ) : (
          <pre className="m-0 bg-transparent p-0 font-mono text-caption leading-6 text-primary">
            <code className={cn("block", wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre")}>
              {normalized}
            </code>
          </pre>
        )}
      </div>
    </div>
  )
}

function ArchiveBrowser({
  bytes,
  name,
  sizeBytes,
  onError,
}: {
  readonly bytes: ArrayBuffer
  readonly name: string
  readonly sizeBytes: number
  readonly onError: (message: string) => void
}) {
  const [entries, setEntries] = useState<readonly ArchiveEntryItem[] | null>(null)
  const [folder, setFolder] = useState("")
  const [selected, setSelected] = useState<{
    readonly path: string
    readonly bytes: Uint8Array<ArrayBuffer>
  } | null>(null)
  const [entryLoading, setEntryLoading] = useState(false)
  const [entryError, setEntryError] = useState<string | null>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- lists the archive entries off the render path, dropping stale results
  useEffect(() => {
    let cancelled = false
    setEntries(null)
    setFolder("")
    setSelected(null)
    setEntryError(null)
    void loadArchiveEntries(name, bytes)
      .then((list) => {
        if (!cancelled) setEntries(list)
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          onError(cause instanceof Error ? cause.message : "Could not read this archive.")
        }
      })
    return () => {
      cancelled = true
    }
  }, [bytes, name, onError])

  const entryMap = useMemo(() => {
    const map = new Map<string, ArchiveEntryItem>()
    for (const item of entries ?? []) map.set(item.path, item)
    return map
  }, [entries])

  const folderRows = useMemo(() => {
    const map = new Map<string, ArchiveFolderRow>()
    for (const item of entries ?? []) {
      const memberPath = item.directory ? `${item.path}/` : item.path
      const clean = memberPath
        .split("/")
        .filter((seg, idx, arr) => seg && (seg !== "." || idx === arr.length - 1))
        .join("/")
      if (!clean.startsWith(folder)) continue
      const rest = clean.slice(folder.length)
      if (!rest) continue
      const slash = rest.indexOf("/")
      const path = slash < 0 ? clean : `${folder}${rest.slice(0, slash)}`
      const directory = slash >= 0 || item.directory
      const key = directory ? `d:${path}` : `f:${item.path}`
      const prev = map.get(key)
      if (prev && directory) {
        map.set(key, {
          ...prev,
          size: prev.size + item.size,
          modified: slash < 0 && item.directory ? item.modified : prev.modified,
        })
      } else {
        map.set(key, {
          path,
          entryPath: item.path,
          directory,
          size: item.size,
          modified: item.modified,
        })
      }
    }
    return [...map.values()].sort(compareArchiveRows)
  }, [entries, folder])

  const handleOpenEntry = useCallback(
    (row: ArchiveFolderRow) => {
      if (row.directory) {
        setFolder(`${row.path}/`)
        setSelected(null)
        setEntryError(null)
        return
      }
      const item = entryMap.get(row.entryPath)
      if (!item?.readBytes) return
      setEntryLoading(true)
      setEntryError(null)
      void item
        .readBytes()
        .then((data) => {
          setSelected({ path: row.path, bytes: data })
          setEntryLoading(false)
        })
        .catch((cause: unknown) => {
          setEntryError(cause instanceof Error ? cause.message : "Could not open this archive entry.")
          setEntryLoading(false)
        })
    },
    [entryMap],
  )

  const handleBack = () => {
    if (selected || entryError) {
      setSelected(null)
      setEntryError(null)
      return
    }
    if (folder) {
      setFolder(folder.replace(/(?:[^/]+)?\/$/, ""))
    }
  }

  if (!entries) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-caption text-secondary" role="status">
        Inspecting archive…
      </div>
    )
  }

  const fileCount = entries.filter((e) => !e.directory).length

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-hairline bg-page px-3 text-caption">
        <IconButton
          size="icon-xs"
          variant="ghost-muted"
          label={selected || entryError ? "Back to archive" : "Parent folder"}
          disabled={!selected && !entryError && !folder}
          onClick={handleBack}
        >
          <AppIcon icon={ArrowLeft01Icon} className="size-3.5" aria-hidden="true" />
        </IconButton>
        <span className="min-w-0 flex-1 truncate font-medium text-primary">
          {selected?.path ?? (folder || "Archive contents")}
        </span>
        <span className="shrink-0 text-secondary tabular-nums">
          {fileCount.toLocaleString()} {fileCount === 1 ? "file" : "files"} · {formatAttachmentSize(sizeBytes)}
        </span>
      </div>

      {entryLoading ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-caption text-secondary" role="status">
          Extracting entry…
        </div>
      ) : entryError ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center" role="alert">
          <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
            <AppIcon icon={AlertCircleIcon} className="size-4" aria-hidden="true" />
          </span>
          <p className="max-w-sm text-caption text-secondary">{entryError}</p>
        </div>
      ) : selected ? (
        <ArchiveEntryPreview path={selected.path} bytes={selected.bytes} />
      ) : (
        <div className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto bg-page">
          <table aria-label={`${name} archive entries`} className="w-full border-separate border-spacing-0 text-caption">
            <thead className="sticky top-0 z-10 bg-fill-card text-secondary">
              <tr>
                <th scope="col" className="border-b border-line px-3 py-2 text-left font-medium">
                  Name
                </th>
                <th scope="col" className="w-24 border-b border-line px-3 py-2 text-right font-medium">
                  Size
                </th>
                <th scope="col" className="hidden w-32 border-b border-line px-3 py-2 text-right font-medium sm:table-cell">
                  Modified
                </th>
              </tr>
            </thead>
            <tbody>
              {folderRows.map((row) => (
                <tr
                  key={row.directory ? `d:${row.path}` : `f:${row.entryPath}`}
                  className="transition-colors duration-fast hover:bg-fill-ghost-hover"
                >
                  <td className="max-w-0 border-b border-hairline">
                    <button
                      type="button"
                      onClick={() => handleOpenEntry(row)}
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-primary outline-none focus-visible:shadow-focus"
                    >
                      <PierreEntryIcon
                        pathValue={row.path}
                        kind={row.directory ? "directory" : "file"}
                        className="size-4 shrink-0"
                      />
                      <span className="min-w-0 truncate">{row.path.slice(folder.length)}</span>
                    </button>
                  </td>
                  <td className="w-24 border-b border-hairline px-3 py-2 text-right whitespace-nowrap text-secondary tabular-nums">
                    {row.size > 0 || !row.directory ? formatAttachmentSize(row.size) : "—"}
                  </td>
                  <td className="hidden w-32 border-b border-hairline px-3 py-2 text-right whitespace-nowrap text-muted sm:table-cell">
                    {formatShortDate(row.modified)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {folderRows.length === 0 ? (
            <p className="p-6 text-caption text-secondary">This folder is empty.</p>
          ) : null}
        </div>
      )}
    </div>
  )
}

interface SqliteTableInfo {
  readonly name: string
  readonly count: number
}

interface SqlitePageData {
  readonly columns: readonly string[]
  readonly rows: readonly (readonly (string | null)[])[]
}

function SqliteBrowser({
  bytes,
  name,
  sizeBytes,
  onError,
}: {
  readonly bytes: ArrayBuffer
  readonly name: string
  readonly sizeBytes: number
  readonly onError: (message: string) => void
}) {
  const dbRef = useRef<Database | null>(null)
  const [tables, setTables] = useState<readonly SqliteTableInfo[] | null>(null)
  const [selectedTable, setSelectedTable] = useState("")
  const [page, setPage] = useState(0)
  const [sort, setSort] = useState<{ readonly column: string; readonly dir: "asc" | "desc" } | null>(null)
  const [pageData, setPageData] = useState<SqlitePageData | null>(null)

  const queryRows = useCallback(
    (db: Database, tableName: string, pageIndex: number, sortSpec: { readonly column: string; readonly dir: "asc" | "desc" } | null) => {
      try {
        const pragmaRes = db.exec(`PRAGMA table_xinfo(${quoteIdent(tableName)})`)[0]
        const columns =
          pragmaRes?.values
            .filter((row) => row[6] !== 1)
            .map((row) => String(row[1]))
            .slice(0, SQLITE_MAX_COLUMNS) ?? []

        if (columns.length === 0) {
          setPageData({ columns: [], rows: [] })
          return
        }

        const fields = columns.map((col) => {
          const q = quoteIdent(col)
          return `CASE WHEN typeof(${q}) = 'blob' THEN '[blob: ' || length(${q}) || CASE length(${q}) WHEN 1 THEN ' byte]' ELSE ' bytes]' END ELSE substr(CAST(${q} AS TEXT), 1, 1024) END`
        })
        const orderClause =
          sortSpec && columns.includes(sortSpec.column)
            ? ` ORDER BY ${quoteIdent(sortSpec.column)} ${sortSpec.dir === "desc" ? "DESC" : "ASC"}`
            : ""
        const res = db.exec(
          `SELECT ${fields.join(",")} FROM ${quoteIdent(tableName)}${orderClause} LIMIT ${SQLITE_PAGE_SIZE} OFFSET ${pageIndex * SQLITE_PAGE_SIZE}`,
        )[0]
        const rows =
          res?.values.map((row) =>
            row.map((cell) => (cell === null || cell === undefined ? null : String(cell))),
          ) ?? []
        setPageData({ columns, rows })
      } catch (cause) {
        onError(cause instanceof Error ? cause.message : "Could not read this database table.")
      }
    },
    [onError],
  )

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- opens the SQLite database in sql.js wasm and closes it on change
  useEffect(() => {
    let cancelled = false
    let localDb: Database | null = null
    setTables(null)
    setPageData(null)
    setSort(null)
    setPage(0)

    void (async () => {
      const [{ default: initSqlJs }, { default: wasmUrl }] = await Promise.all([
        import("sql.js"),
        import("sql.js/dist/sql-wasm.wasm?url"),
      ])
      if (cancelled) return
      const SQL = await initSqlJs({ locateFile: () => wasmUrl })
      if (cancelled) return

      const db = new SQL.Database(new Uint8Array(bytes))
      localDb = db
      db.run("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")

      const tableRows =
        db
          .exec(
            `SELECT name FROM sqlite_schema WHERE type='table' AND substr(name, 1, 7) != 'sqlite_' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name LIMIT ${SQLITE_MAX_TABLES + 1}`,
          )[0]
          ?.values.map((row) => String(row[0])) ?? []

      if (tableRows.length > SQLITE_MAX_TABLES) {
        throw new Error("Preview limited to SQLite databases with up to 100 tables.")
      }

      const list: SqliteTableInfo[] = tableRows.map((tableName) => ({
        name: tableName,
        count: Number(db.exec(`SELECT count(*) FROM ${quoteIdent(tableName)}`)[0]?.values[0]?.[0] ?? 0),
      }))

      if (cancelled) {
        db.close()
        return
      }
      dbRef.current = db
      setTables(list)
      const first = list[0]
      if (first) {
        setSelectedTable(first.name)
        queryRows(db, first.name, 0, null)
      }
    })().catch((cause: unknown) => {
      if (!cancelled) {
        onError(cause instanceof Error ? cause.message : "Could not open this SQLite database.")
      }
    })

    return () => {
      cancelled = true
      dbRef.current = null
      localDb?.close()
    }
  }, [bytes, onError, queryRows])

  const activeTable = tables?.find((t) => t.name === selectedTable)

  const handleSelectTable = (tableName: string) => {
    const db = dbRef.current
    if (!db) return
    setSelectedTable(tableName)
    setPage(0)
    setSort(null)
    queryRows(db, tableName, 0, null)
  }

  const handleSelectPage = (nextPage: number) => {
    const db = dbRef.current
    if (!db || !activeTable) return
    setPage(nextPage)
    queryRows(db, activeTable.name, nextPage, sort)
  }

  const handleToggleSort = (column: string) => {
    const db = dbRef.current
    if (!db || !activeTable) return
    const nextSort: { readonly column: string; readonly dir: "asc" | "desc" } | null =
      sort?.column !== column
        ? { column, dir: "asc" }
        : sort.dir === "asc"
          ? { column, dir: "desc" }
          : null
    setSort(nextSort)
    setPage(0)
    queryRows(db, activeTable.name, 0, nextSort)
  }

  if (!tables) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-caption text-secondary" role="status">
        Opening SQLite database…
      </div>
    )
  }

  if (tables.length === 0 || !activeTable) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-caption text-secondary">
        <AppIcon icon={Database01Icon} className="size-5 text-muted" aria-hidden="true" />
        <p className="m-0">This SQLite database has no readable tables.</p>
      </div>
    )
  }

  const tableOptions = tables.map((t) => ({
    value: t.name,
    label: `${t.name} (${t.count.toLocaleString()} ${t.count === 1 ? "row" : "rows"})`,
  }))

  const rangeStart = activeTable.count === 0 ? 0 : page * SQLITE_PAGE_SIZE + 1
  const rangeEnd = Math.min(activeTable.count, (page + 1) * SQLITE_PAGE_SIZE)

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-hairline bg-page px-3 py-1 text-caption">
        <div className="min-w-44 max-w-xs flex-1">
          <Select
            label="Database table"
            value={selectedTable}
            options={tableOptions}
            onValueChange={handleSelectTable}
            triggerClassName="h-control-xs text-caption"
          />
        </div>
        <div className="ms-auto flex items-center gap-1 text-secondary">
          <IconButton
            size="icon-xs"
            variant="ghost-muted"
            label="Previous rows"
            disabled={page === 0}
            onClick={() => handleSelectPage(page - 1)}
          >
            <AppIcon icon={ArrowLeft01Icon} className="size-3.5" aria-hidden="true" />
          </IconButton>
          <span className="px-1 whitespace-nowrap tabular-nums" aria-live="polite">
            {activeTable.count === 0
              ? "0 rows"
              : `${rangeStart.toLocaleString()}–${rangeEnd.toLocaleString()} of ${activeTable.count.toLocaleString()}`}
          </span>
          <IconButton
            size="icon-xs"
            variant="ghost-muted"
            label="Next rows"
            disabled={(page + 1) * SQLITE_PAGE_SIZE >= activeTable.count}
            onClick={() => handleSelectPage(page + 1)}
          >
            <AppIcon icon={ArrowRight01Icon} className="size-3.5" aria-hidden="true" />
          </IconButton>
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline bg-fill-card px-3 py-1.5 text-caption text-secondary" role="status">
        <span className="tabular-nums">
          Read-only · {pageData?.columns.length ?? 0}{" "}
          {pageData?.columns.length === 1 ? "column" : "columns"} · {formatAttachmentSize(sizeBytes)}
        </span>
        <span className="hidden text-muted sm:inline">Click any column header to sort</span>
      </div>

      <div className="tk-scroll [scrollbar-gutter:stable_both-edges] min-h-0 flex-1 overflow-auto bg-page">
        {pageData && pageData.columns.length > 0 ? (
          <>
            <table
              aria-label={`${name}: ${activeTable.name}`}
              className="min-w-full border-separate border-spacing-0 text-caption"
            >
              <thead className="sticky top-0 z-10 bg-fill-card">
                <tr>
                  {pageData.columns.map((col) => {
                    const activeSort = sort?.column === col ? sort.dir : null
                    return (
                      <th
                        key={col}
                        scope="col"
                        aria-sort={
                          activeSort === "asc"
                            ? "ascending"
                            : activeSort === "desc"
                              ? "descending"
                              : "none"
                        }
                        className="border-r border-b border-line p-0 text-left font-medium whitespace-nowrap"
                      >
                        <button
                          type="button"
                          onClick={() => handleToggleSort(col)}
                          className="flex w-full cursor-pointer items-center justify-between gap-1.5 px-3 py-2 text-left text-primary outline-none hover:bg-fill-ghost-hover focus-visible:shadow-focus"
                        >
                          <span className="truncate">{col}</span>
                          {activeSort === "asc" ? (
                            <AppIcon icon={ArrowUp01Icon} className="size-3 shrink-0 text-accent" aria-hidden="true" />
                          ) : activeSort === "desc" ? (
                            <AppIcon icon={ArrowDown01Icon} className="size-3 shrink-0 text-accent" aria-hidden="true" />
                          ) : (
                            <AppIcon icon={ArrowUpDownIcon} className="size-3 shrink-0 text-muted" aria-hidden="true" />
                          )}
                        </button>
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {pageData.rows.map((row, rowIdx) => (
                  <tr key={rowIdx} className="even:bg-neutral/30">
                    {row.map((cell, colIdx) => (
                      <td
                        key={colIdx}
                        className="max-w-80 min-w-28 border-r border-b border-hairline px-3 py-1.5 align-top whitespace-pre-wrap break-words tabular-nums"
                      >
                        {cell === null ? (
                          <span className="text-muted italic">NULL</span>
                        ) : (
                          cell
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {pageData.rows.length === 0 ? (
              <p className="p-6 text-caption text-secondary">This table is empty.</p>
            ) : null}
          </>
        ) : (
          <p className="p-6 text-caption text-secondary">No readable columns in this table.</p>
        )}
      </div>
    </div>
  )
}

export interface BinaryViewerProps {
  readonly kind: "archive" | "sqlite"
  readonly blob: Blob
  readonly name: string
  readonly sizeBytes?: number
  readonly onFail?: (message: string) => void
}

export default function BinaryViewer({ kind, blob, name, sizeBytes }: BinaryViewerProps) {
  const [bytes, setBytes] = useState<ArrayBuffer | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [allowLarge, setAllowLarge] = useState(false)
  const [attempt, setAttempt] = useState(0)

  const effectiveSize = sizeBytes ?? blob.size
  const tooLarge = blob.size > MAX_BINARY_BYTES && !allowLarge

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- reads the Blob into bytes, dropping a stale read when the file changes
  useEffect(() => {
    if (tooLarge) {
      setBytes(null)
      return
    }
    let cancelled = false
    setBytes(null)
    setError(null)
    void blob
      .arrayBuffer()
      .then((buffer) => {
        if (!cancelled) setBytes(buffer)
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "Could not read this file.")
        }
      })
    return () => {
      cancelled = true
    }
  }, [blob, tooLarge, attempt])

  const handleError = useCallback((message: string) => {
    setError(message)
  }, [])

  if (tooLarge) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center" role="status">
        <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
          <AppIcon icon={AlertCircleIcon} className="size-4" aria-hidden="true" />
        </span>
        <p className="max-w-md text-body text-secondary">
          This file is {formatAttachmentSize(effectiveSize)} (preview limit is 50 MB). Save it or load anyway.
        </p>
        <Button type="button" size="xs" variant="secondary" onClick={() => setAllowLarge(true)}>
          Load anyway
        </Button>
      </div>
    )
  }

  if (error) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center" role="alert">
        <span className="grid size-10 place-items-center rounded-lg bg-neutral text-secondary">
          <AppIcon icon={AlertCircleIcon} className="size-4" aria-hidden="true" />
        </span>
        <p className="max-w-md text-body text-secondary wrap-anywhere">{error}</p>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => {
            setError(null)
            setAttempt((n) => n + 1)
          }}
        >
          Try again
        </Button>
      </div>
    )
  }

  if (!bytes) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-caption text-secondary" role="status">
        Loading file…
      </div>
    )
  }

  return kind === "sqlite" ? (
    <SqliteBrowser bytes={bytes} name={name} sizeBytes={effectiveSize} onError={handleError} />
  ) : (
    <ArchiveBrowser bytes={bytes} name={name} sizeBytes={effectiveSize} onError={handleError} />
  )
}
