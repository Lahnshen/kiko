import {
  ArrowExpand01Icon,
  Cancel01Icon,
  Copy01Icon,
  Download04Icon,
  File02Icon,
  Folder01Icon,
  FolderOpenIcon,
  Pdf02Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { Dialog, DialogPopup } from "~/components/ui/dialog"
import { type ReactElement, useMemo, useState } from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { toast } from "~/components/ui/toast"
import { cn } from "~/lib/utils"
import { type QueryKey, useBackendQuery } from "~/state/query-atoms"
import { ICON_BUTTON_CLASS, ScrollBox, ShimmerStatus } from "./explore-shared"

export type SkillViewMode = "md" | "raw"

interface TreeFolderNode {
  readonly kind: "folder"
  readonly name: string
  readonly path: string
  readonly children: TreeNode[]
}

interface TreeFileNode {
  readonly kind: "file"
  readonly name: string
  readonly path: string
}

type TreeNode = TreeFolderNode | TreeFileNode

const BINARY_EXT_RE = /\.(pdf|png|jpe?g|gif|webp|ico|woff2?|ttf|otf|zip|tar|gz|bin|exe|wasm|mp3|mp4)$/i

function isSkillMd(path: string): boolean {
  const clean = path.replace(/^\/+/, "").toLowerCase()
  return clean === "skill.md" || clean.endsWith("/skill.md")
}

function isBinaryPath(path: string): boolean {
  return BINARY_EXT_RE.test(path)
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(kb >= 10 ? 0 : 1)} KB`
  return `${(kb / 1024).toFixed(1)} MB`
}

function buildFileTree(paths: readonly string[]): TreeNode[] {
  const root: TreeFolderNode = { kind: "folder", name: "", path: "", children: [] }

  for (const rawPath of paths) {
    const clean = rawPath.replace(/^\/+/, "")
    if (!clean) continue
    const parts = clean.split("/").filter(Boolean)
    let cursor = root
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!
      const currentPath = parts.slice(0, i + 1).join("/")
      const isFile = i === parts.length - 1
      if (isFile) {
        if (!cursor.children.some((c) => c.kind === "file" && c.path === rawPath)) {
          cursor.children.push({ kind: "file", name: part, path: rawPath })
        }
      } else {
        let folder = cursor.children.find(
          (c): c is TreeFolderNode => c.kind === "folder" && c.path === currentPath,
        )
        if (!folder) {
          folder = { kind: "folder", name: part, path: currentPath, children: [] }
          cursor.children.push(folder)
        }
        cursor = folder
      }
    }
  }

  const sortNodes = (nodes: TreeNode[], isRoot: boolean) => {
    nodes.sort((a, b) => {
      if (isRoot) {
        const aSkill = a.kind === "file" && isSkillMd(a.path)
        const bSkill = b.kind === "file" && isSkillMd(b.path)
        if (aSkill !== bSkill) return aSkill ? -1 : 1
      }
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    for (const node of nodes) {
      if (node.kind === "folder") sortNodes(node.children, false)
    }
  }
  sortNodes(root.children, true)
  return root.children
}

/** Parse YAML frontmatter key/value pairs, folding `key: >-` / `key: |` multiline blocks into one value. */
export function parseFrontmatterTable(markdown: string): {
  readonly entries: readonly (readonly [string, string])[]
  readonly body: string
} {
  const trimmed = markdown.replace(/^\uFEFF/, "")
  if (!trimmed.startsWith("---\n") && !trimmed.startsWith("---\r\n")) {
    return { entries: [], body: markdown }
  }
  const end = trimmed.indexOf("\n---", 4)
  if (end === -1) return { entries: [], body: markdown }
  const rawFm = trimmed.slice(4, end)
  const after = trimmed.indexOf("\n", end + 4)
  const body = after === -1 ? "" : trimmed.slice(after + 1)

  const entries: [string, string][] = []
  for (const line of rawFm.split(/\r?\n/)) {
    const match = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line)
    if (match) {
      const key = match[1]!
      const rawVal = match[2]!.trim()
      const val = /^[>|]-?$/.test(rawVal) ? "" : rawVal
      entries.push([key, val])
    } else if (entries.length > 0 && /^\s+/.test(line)) {
      const last = entries[entries.length - 1]!
      last[1] = `${last[1]} ${line.trim()}`.trim()
    }
  }
  return {
    entries: entries
      .map(([k, v]) => [k, v.replace(/^["']|["']$/g, "").trim()] as const)
      .filter(([, v]) => v.length > 0),
    body,
  }
}

function collectAncestorFolders(filePath: string): string[] {
  const parts = filePath.replace(/^\/+/, "").split("/").filter(Boolean)
  const folders: string[] = []
  for (let i = 0; i < parts.length - 1; i += 1) {
    folders.push(parts.slice(0, i + 1).join("/"))
  }
  return folders
}

export function ExploreMarkdown({
  source,
  resolveInternalLink,
  onSelectInternalLink,
}: {
  readonly source: string
  readonly resolveInternalLink?: (href: string | undefined) => string | null
  readonly onSelectInternalLink?: (targetPath: string) => void
}): ReactElement {
  const components: Components = useMemo(
    () => ({
      h1: ({ children }) => (
        <h3 className="mt-0 mb-2 text-heading font-medium text-primary">{children}</h3>
      ),
      h2: ({ children }) => (
        <h4 className="mt-6 mb-1.5 text-body font-medium text-primary">{children}</h4>
      ),
      h3: ({ children }) => (
        <h4 className="mt-4 mb-1 text-body font-medium text-primary">{children}</h4>
      ),
      h4: ({ children }) => (
        <h4 className="mt-4 mb-1 text-body font-medium text-primary">{children}</h4>
      ),
      p: ({ children }) => <p className="mt-0 mb-3 text-body text-secondary">{children}</p>,
      ul: ({ children }) => (
        <ul className="my-2 list-disc pl-5 text-body text-secondary marker:text-muted">
          {children}
        </ul>
      ),
      ol: ({ children }) => (
        <ol className="my-2 list-decimal pl-5 text-body text-secondary marker:text-muted">
          {children}
        </ol>
      ),
      li: ({ children }) => <li className="my-1">{children}</li>,
      blockquote: ({ children }) => (
        <blockquote className="mt-0 mb-3 pl-3.5 text-body text-secondary shadow-[inset_2px_0_0_var(--yk-n-6)]">
          {children}
        </blockquote>
      ),
      table: ({ children }) => (
        <div className="my-3 overflow-x-auto">
          <table className="w-full border-collapse text-left text-footnote text-secondary">
            {children}
          </table>
        </div>
      ),
      thead: ({ children }) => <thead className="border-b border-hairline text-primary">{children}</thead>,
      th: ({ children }) => <th className="py-1.5 pr-4 font-medium">{children}</th>,
      td: ({ children }) => <td className="border-b border-hairline py-1.5 pr-4 align-top">{children}</td>,
      code: ({ className: codeClass, children }) => {
        const text =
          typeof children === "string"
            ? children
            : Array.isArray(children)
              ? children.map((c) => (typeof c === "string" ? c : "")).join("")
              : ""
        const isBlock = Boolean(codeClass) || text.includes("\n")
        if (isBlock) {
          return <code className="font-mono text-footnote text-primary">{children}</code>
        }
        return (
          <code className="rounded-control bg-control px-1.5 py-px font-mono text-footnote text-primary">
            {children}
          </code>
        )
      },
      pre: ({ children }) => (
        <pre className="my-3 overflow-x-auto rounded-card bg-control px-3 py-2.5 font-mono text-footnote leading-6 text-primary [&>code]:bg-transparent [&>code]:p-0">
          {children}
        </pre>
      ),
      a: ({ href, children }) => {
        const internalTarget = resolveInternalLink?.(href) ?? null
        if (internalTarget && onSelectInternalLink) {
          return (
            <button
              type="button"
              onClick={() => onSelectInternalLink(internalTarget)}
              className="cursor-pointer border-0 bg-transparent p-0 text-primary underline decoration-[var(--yk-n-8)] underline-offset-[3px] hover:decoration-current"
            >
              {children}
            </button>
          )
        }
        return (
          <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary underline decoration-[var(--yk-n-8)] underline-offset-[3px] hover:decoration-current"
          >
            {children}
          </a>
        )
      },
      img: () => null,
    }),
    [resolveInternalLink, onSelectInternalLink],
  )

  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
      {source}
    </ReactMarkdown>
  )
}

export interface SkillMarkdownViewerProps {
  readonly files: Readonly<Record<string, string>>
  readonly filePaths?: readonly string[]
  readonly readFile?: { readonly key: QueryKey; readonly read: (path: string) => Promise<string> }
  readonly selectedFile?: string
  readonly onSelectFile?: (path: string) => void
  readonly viewMode?: SkillViewMode
  readonly onViewModeChange?: (mode: SkillViewMode) => void
  readonly onRefresh?: () => void
  readonly isRefreshing?: boolean
  readonly treeWidth?: "compact" | "wide"
  readonly showFileCount?: boolean
  readonly className?: string
}

export function SkillMarkdownViewer({
  files,
  filePaths: externalFilePaths,
  readFile,
  selectedFile: controlledFile,
  onSelectFile,
  viewMode: controlledView,
  onViewModeChange,
  onRefresh,
  isRefreshing = false,
  treeWidth = "compact",
  showFileCount = false,
  className,
}: SkillMarkdownViewerProps): ReactElement {
  const allFilePaths = useMemo(() => {
    const merged = new Set<string>(Object.keys(files))
    if (externalFilePaths) {
      for (const path of externalFilePaths) {
        if (path) merged.add(path)
      }
    }
    return [...merged].sort((a, b) => a.localeCompare(b))
  }, [files, externalFilePaths])

  const allFilePathSet = useMemo(() => new Set(allFilePaths), [allFilePaths])

  const defaultFile = useMemo(() => {
    const rootSkillMd = allFilePaths.find((p) => p.replace(/^\/+/, "").toLowerCase() === "skill.md")
    const readmeMd = allFilePaths.find((p) => /^readme\.md$/i.test(p.replace(/^\/+/, "")))
    const anySkillMd = allFilePaths.find(isSkillMd)
    return rootSkillMd ?? readmeMd ?? anySkillMd ?? allFilePaths[0] ?? ""
  }, [allFilePaths])

  const [internalFile, setInternalFile] = useState(defaultFile)
  const [internalView, setInternalView] = useState<SkillViewMode>("md")
  const [expanded, setExpanded] = useState(false)
  const [copied, flashCopied] = useFlash(1400)

  const activeFile =
    controlledFile && (allFilePathSet.has(controlledFile) || Boolean(readFile))
      ? controlledFile
      : internalFile && allFilePathSet.has(internalFile)
        ? internalFile
        : defaultFile
  const viewMode = controlledView ?? internalView

  const hasInlineContent = activeFile !== "" && files[activeFile] !== undefined
  const isBinary = isBinaryPath(activeFile)
  const fileQuery = useBackendQuery({
    queryKey: [...(readFile?.key ?? ["catalog"]), "file", activeFile],
    queryFn: () => readFile!.read(activeFile),
    enabled: activeFile !== "" && !isBinary && !hasInlineContent && readFile !== undefined,
  })

  const [openFolders, setOpenFolders] = useState<ReadonlySet<string>>(
    () => new Set(collectAncestorFolders(activeFile)),
  )
  const [revealedFile, setRevealedFile] = useState(activeFile)
  if (revealedFile !== activeFile) {
    setRevealedFile(activeFile)
    const hidden = collectAncestorFolders(activeFile).filter((folder) => !openFolders.has(folder))
    if (hidden.length > 0) setOpenFolders(new Set([...openFolders, ...hidden]))
  }

  const tree = useMemo(() => buildFileTree(allFilePaths), [allFilePaths])
  const activeContent = files[activeFile] ?? fileQuery.data ?? ""
  const isMarkdownFile = activeFile.toLowerCase().endsWith(".md")

  const handleSelectFile = (path: string) => {
    setInternalFile(path)
    onSelectFile?.(path)
  }

  const handleViewChange = (mode: SkillViewMode) => {
    setInternalView(mode)
    onViewModeChange?.(mode)
  }

  const toggleFolder = (folderPath: string) => {
    setOpenFolders((prev) => {
      const next = new Set(prev)
      if (next.has(folderPath)) next.delete(folderPath)
      else next.add(folderPath)
      return next
    })
  }

  const handleCopy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(activeContent)
        flashCopied(true)
        return
      }
    } catch {
      // Fall back to execCommand when clipboard API is blocked (e.g. non-HTTPS or headless).
    }
    try {
      const textarea = document.createElement("textarea")
      textarea.value = activeContent
      textarea.setAttribute("readonly", "")
      textarea.style.position = "fixed"
      textarea.style.opacity = "0"
      document.body.appendChild(textarea)
      textarea.select()
      const ok = document.execCommand("copy")
      document.body.removeChild(textarea)
      if (ok) {
        flashCopied(true)
        return
      }
    } catch {
      // handled below
    }
    toast.error("Could not copy file contents")
  }

  const handleDownload = () => {
    const blob = new Blob([activeContent], { type: "application/octet-stream" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = activeFile.split("/").pop() || "file"
    a.click()
    URL.revokeObjectURL(url)
  }

  const resolveInternalLink = useMemo(
    () => (href: string | undefined): string | null => {
      if (!href || /^https?:\/\//i.test(href) || href.startsWith("#")) return null
      const cleanHref = href.replace(/^\.\//, "").replace(/^\/+/, "").split("#")[0] ?? ""
      if (!cleanHref) return null
      if (allFilePathSet.has(cleanHref)) return cleanHref
      const dir = activeFile.includes("/") ? activeFile.slice(0, activeFile.lastIndexOf("/") + 1) : ""
      const joined = `${dir}${cleanHref}`
      if (allFilePathSet.has(joined)) return joined
      const suffixMatch = allFilePaths.find((p) => p.endsWith(`/${cleanHref}`) || p === cleanHref)
      return suffixMatch ?? null
    },
    [allFilePathSet, allFilePaths, activeFile],
  )

  const renderTreeNodes = (nodes: readonly TreeNode[], depth: number): ReactElement[] =>
    nodes.flatMap((node) => {
      if (node.kind === "folder") {
        const isOpen = openFolders.has(node.path)
        return [
          <div key={`folder:${node.path}`}>
            <button
              type="button"
              onClick={() => toggleFolder(node.path)}
              style={{ paddingLeft: `${8 + depth * 14}px` }}
              className="relative flex h-7 w-full cursor-pointer items-center gap-[7px] rounded-card pr-2 text-left text-footnote text-secondary transition-colors duration-fast hover:bg-hover hover:text-primary"
            >
              <AppIcon
                icon={isOpen ? FolderOpenIcon : Folder01Icon}
                className="size-[15px] shrink-0 text-muted"
              />
              <span className="min-w-0 flex-1 truncate">{node.name}</span>
            </button>
            {isOpen ? renderTreeNodes(node.children, depth + 1) : null}
          </div>,
        ]
      }

      const selected = node.path === activeFile
      return [
        <button
          key={`file:${node.path}`}
          type="button"
          onClick={() => handleSelectFile(node.path)}
          style={{ paddingLeft: `${8 + depth * 14}px` }}
          className={cn(
            "relative flex h-7 w-full cursor-pointer items-center gap-[7px] rounded-card pr-2 text-left text-footnote transition-colors duration-fast",
            selected
              ? "bg-selected text-primary"
              : "text-secondary hover:bg-hover hover:text-primary",
          )}
        >
          <AppIcon icon={File02Icon} className="size-[15px] shrink-0 text-muted" />
          <span className="min-w-0 flex-1 truncate">{node.name}</span>
        </button>,
      ]
    })

  const { entries: frontmatterEntries, body: markdownBody } = useMemo(
    () => (isMarkdownFile ? parseFrontmatterTable(activeContent) : { entries: [], body: "" }),
    [isMarkdownFile, activeContent],
  )

  const renderFileBody = () => {
    if (fileQuery.isLoading) {
      return <ShimmerStatus label="Loading" />
    }
    if (fileQuery.error) {
      return <p className="py-4 text-footnote text-secondary">{fileQuery.error.message}</p>
    }
    if (isBinary) {
      return (
        <div className="flex flex-col items-center justify-center gap-1.5 py-16 text-center">
          <AppIcon icon={Pdf02Icon} className="size-7 text-muted" />
          <div className="text-body font-normal text-primary">
            {activeFile.split("/").pop() || activeFile}
          </div>
          <div className="text-footnote text-muted">
            {formatByteSize(new Blob([activeContent]).size)}
          </div>
        </div>
      )
    }
    if (isMarkdownFile && viewMode === "md") {
      return (
        <div>
          {frontmatterEntries.length > 0 ? (
            <dl className="mt-0.5 mb-5 grid grid-cols-[96px_1fr] gap-y-1 border-b border-hairline pb-4 text-footnote">
              {frontmatterEntries.map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-muted">{k}</dt>
                  <dd className="m-0 text-secondary">{v}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          <ExploreMarkdown
            source={markdownBody}
            resolveInternalLink={resolveInternalLink}
            onSelectInternalLink={handleSelectFile}
          />
        </div>
      )
    }
    return (
      <pre className="m-0 whitespace-pre-wrap font-mono text-footnote leading-6 text-primary">
        {activeContent}
      </pre>
    )
  }

  const renderHeaderControls = (inModal: boolean) => (
    <div className="mb-3 flex h-8 shrink-0 items-center gap-2">
      <span className="truncate text-body font-normal text-primary" title={activeFile}>
        {activeFile}
      </span>
      <span className="ml-auto" />

      {isMarkdownFile ? (
        <div className="flex items-center gap-0.5 rounded-pill bg-control p-0.5">
          <button
            type="button"
            onClick={() => handleViewChange("md")}
            className={cn(
              "h-6 cursor-pointer rounded-pill px-2 text-footnote transition-colors duration-fast",
              viewMode === "md"
                ? "bg-selected text-primary"
                : "text-secondary hover:text-primary",
            )}
          >
            Preview
          </button>
          <button
            type="button"
            onClick={() => handleViewChange("raw")}
            className={cn(
              "h-6 cursor-pointer rounded-pill px-2 text-footnote transition-colors duration-fast",
              viewMode === "raw"
                ? "bg-selected text-primary"
                : "text-secondary hover:text-primary",
            )}
          >
            Source
          </button>
        </div>
      ) : null}

      {onRefresh ? (
        <button
          type="button"
          disabled={isRefreshing}
          onClick={onRefresh}
          aria-label="Refresh files"
          title="Refresh files"
          className={ICON_BUTTON_CLASS}
        >
          <AppIcon icon={RefreshIcon} className={cn("size-4", isRefreshing && "animate-spin")} />
        </button>
      ) : null}

      {isBinary ? (
        <button
          type="button"
          onClick={handleDownload}
          aria-label={`Download ${activeFile}`}
          title="Download file"
          className={ICON_BUTTON_CLASS}
        >
          <AppIcon icon={Download04Icon} className="size-4" />
        </button>
      ) : (
        <button
          type="button"
          onClick={() => void handleCopy()}
          aria-label={copied ? "Copied" : `Copy ${activeFile}`}
          title={copied ? "Copied" : "Copy"}
          className={cn(ICON_BUTTON_CLASS, "relative")}
        >
          <AppIcon
            icon={Copy01Icon}
            className={cn(
              "size-4 transition-[opacity,transform] duration-fast ease-out",
              copied ? "scale-75 opacity-0" : "scale-100 opacity-100",
            )}
          />
          <AppIcon
            icon={Tick02Icon}
            className={cn(
              "absolute size-4 text-tint-green transition-[opacity,transform] duration-fast ease-out",
              copied ? "scale-100 opacity-100" : "scale-75 opacity-0",
            )}
          />
        </button>
      )}

      <button
        type="button"
        onClick={() => setExpanded(!inModal)}
        aria-label={inModal ? "Close expanded viewer" : "Open viewer in popup"}
        title={inModal ? "Close" : "Expand"}
        className={ICON_BUTTON_CLASS}
      >
        <AppIcon icon={inModal ? Cancel01Icon : ArrowExpand01Icon} className="size-3.5" />
      </button>
    </div>
  )

  const treeHeaderLabel = showFileCount ? `${allFilePaths.length} files` : "Files"

  return (
    <>
      <div
        className={cn(
          "grid grid-cols-1 gap-6",
          treeWidth === "wide"
            ? "md:grid-cols-[240px_minmax(0,1fr)]"
            : "md:grid-cols-[216px_minmax(0,1fr)]",
          className,
        )}
      >
        <div className="min-w-0">
          <div className="mb-1.5 px-2 text-caption text-secondary">{treeHeaderLabel}</div>
          <ScrollBox maxHeightClass="max-h-[560px]">
            <div className="space-y-0.5">{renderTreeNodes(tree, 0)}</div>
          </ScrollBox>
        </div>

        <div className="min-w-0">
          {renderHeaderControls(false)}
          <ScrollBox maxHeightClass="max-h-[560px]">{renderFileBody()}</ScrollBox>
        </div>
      </div>

      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogPopup
          showCloseButton={false}
          className="h-[min(86dvh,840px)] w-[min(1120px,calc(100vw-32px))] max-w-none overflow-hidden bg-canvas p-0"
        >
          <div className="grid h-full w-full grid-cols-1 overflow-hidden md:grid-cols-[260px_minmax(0,1fr)]">
            <aside className="min-w-0 overflow-y-auto border-b border-hairline px-3 py-4 [scrollbar-color:var(--yk-n-6)_transparent] [scrollbar-width:thin] max-md:max-h-[180px] md:border-r md:border-b-0">
              <div className="mb-1.5 px-2 text-caption text-secondary">{treeHeaderLabel}</div>
              <div className="space-y-0.5">{renderTreeNodes(tree, 0)}</div>
            </aside>
            <div className="flex min-h-0 min-w-0 flex-col px-6 py-4">
              {renderHeaderControls(true)}
              <div className="min-h-0 flex-1 overflow-y-auto pr-1 [scrollbar-color:var(--yk-n-6)_transparent] [scrollbar-width:thin]">
                {renderFileBody()}
              </div>
            </div>
          </div>
        </DialogPopup>
      </Dialog>
    </>
  )
}
