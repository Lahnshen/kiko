export interface FileBreadcrumb {
  readonly label: string
  readonly path: string
  readonly kind: "project" | "directory" | "file"
}

export interface FileBreadcrumbEntry {
  readonly path: string
  readonly kind: "file" | "directory"
}

export interface FileBreadcrumbChild extends FileBreadcrumbEntry {
  readonly label: string
}

const WORKSPACE_ROOT_PREFIX = "/workspace/"

export function stripTrailingSlash(path: string): string {
  return path.replace(/\/+$/, "")
}

export function toTreePath(wsPath: string, isDir: boolean): string {
  const stripped = wsPath.startsWith(WORKSPACE_ROOT_PREFIX)
    ? wsPath.slice(WORKSPACE_ROOT_PREFIX.length)
    : wsPath.replace(/^\/+/, "")
  const clean = stripTrailingSlash(stripped)
  if (!clean) return ""
  return isDir ? `${clean}/` : clean
}

export function fromTreePath(treePath: string): string {
  const clean = stripTrailingSlash(treePath).replace(/^\/+/, "")
  return clean ? `${WORKSPACE_ROOT_PREFIX}${clean}` : "/workspace"
}

export function relativeBasename(path: string): string {
  const clean = stripTrailingSlash(path)
  const slash = clean.lastIndexOf("/")
  return slash < 0 ? clean : clean.slice(slash + 1)
}

export function parentDirectoryOf(path: string): string {
  const clean = stripTrailingSlash(path)
  const slash = clean.lastIndexOf("/")
  return slash < 0 ? "" : clean.slice(0, slash)
}

/**
 * Top-level protected zone roots ("channels", "channels/<key>", "shared") cannot be dragged,
 * renamed, or deleted, though users can drop files/folders into them.
 */
export function isProtectedZoneRoot(treePath: string): boolean {
  const clean = stripTrailingSlash(treePath)
  if (!clean) return true
  if (clean === "shared" || clean === "channels") return true
  if (clean.startsWith("channels/") && clean.indexOf("/", "channels/".length) === -1) return true
  return false
}

export function validateEntryName(name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return "Name cannot be empty."
  if (trimmed === "." || trimmed === "..") return "Name cannot be '.' or '..'."
  if (/[/\\\0\r\n]/.test(trimmed)) return "Name contains invalid path characters."
  return null
}

export function fileBreadcrumbs(rootLabel: string, relativePath: string): FileBreadcrumb[] {
  const clean = stripTrailingSlash(
    relativePath.startsWith(WORKSPACE_ROOT_PREFIX)
      ? relativePath.slice(WORKSPACE_ROOT_PREFIX.length)
      : relativePath.replace(/^\/+/, ""),
  )
  const parts = clean ? clean.split("/").filter(Boolean) : []
  return [
    { label: rootLabel, path: "", kind: "project" as const },
    ...parts.map((part, index) => ({
      label: part,
      path: parts.slice(0, index + 1).join("/"),
      kind: index === parts.length - 1 ? ("file" as const) : ("directory" as const),
    })),
  ]
}

export function breadcrumbPathOf(relativePath: string): string {
  return fileBreadcrumbs("", relativePath).at(-1)?.path ?? ""
}

function trailCrumbIndex(trail: string, path: string): number {
  const crumbPath = breadcrumbPathOf(path)
  return fileBreadcrumbs("", trail).findIndex((crumb) => crumb.path === crumbPath)
}

export function retainedBreadcrumbTrail(trail: string | undefined, path: string): string {
  return trail !== undefined && trailCrumbIndex(trail, path) >= 0 ? trail : path
}

export function fileBreadcrumbChildren(
  entries: readonly FileBreadcrumbEntry[],
  directoryPath: string,
): FileBreadcrumbChild[] {
  let collator: Intl.Collator | undefined
  const normalizedDir = stripTrailingSlash(directoryPath)
  const prefix = normalizedDir ? `${normalizedDir}/` : ""
  return entries
    .flatMap((entry) => {
      const normalized = stripTrailingSlash(entry.path)
      if (!normalized.startsWith(prefix)) return []
      const label = normalized.slice(prefix.length)
      if (!label || label.includes("/")) return []
      return [{ path: normalized, kind: entry.kind, label }]
    })
    .toSorted((left, right) => {
      if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1
      collator ??= new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
      return collator.compare(left.label, right.label)
    })
}

export function fileBreadcrumbParent(directoryPath: string): string | null {
  const normalized = stripTrailingSlash(directoryPath)
  if (!normalized) return null
  const separatorIndex = normalized.lastIndexOf("/")
  return separatorIndex === -1 ? "" : normalized.slice(0, separatorIndex)
}

export function isRichPreviewablePath(path: string): boolean {
  return /\.(md|markdown|mdown|mkd|mdx|mmd|mermaid|excalidraw|html?)$/i.test(path)
}

export function mimeForWorkspaceFilename(name: string): string {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf(".")
  const ext = dot < 0 ? "" : lower.slice(dot)
  switch (ext) {
    case ".md":
    case ".markdown":
    case ".mdx":
      return "text/markdown"
    case ".mmd":
    case ".mermaid":
      return "text/vnd.mermaid"
    case ".excalidraw":
      return "application/vnd.excalidraw+json"
    case ".html":
    case ".htm":
      return "text/html"
    case ".csv":
      return "text/csv"
    case ".tsv":
      return "text/tab-separated-values"
    case ".json":
    case ".jsonc":
      return "application/json"
    case ".xml":
      return "application/xml"
    case ".svg":
      return "image/svg+xml"
    case ".css":
      return "text/css"
    case ".js":
    case ".mjs":
    case ".cjs":
      return "application/javascript"
    case ".ts":
    case ".tsx":
      return "text/typescript"
    case ".yaml":
    case ".yml":
      return "application/yaml"
    case ".toml":
      return "application/toml"
    case ".ipynb":
      return "application/x-ipynb+json"
    default:
      return "text/plain"
  }
}
