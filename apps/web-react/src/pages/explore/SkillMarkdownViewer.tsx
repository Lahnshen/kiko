import {
  ArrowExpand01Icon,
  ArrowRight01Icon,
  ArrowShrink01Icon,
  Copy01Icon,
  Download04Icon,
  File01Icon,
  FileScriptIcon,
  Folder01Icon,
  FolderOpenIcon,
  LicenseIcon,
  Pdf02Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { type ReactElement, useMemo, useState } from "react"
import ReactMarkdown, { type Components } from "react-markdown"
import remarkGfm from "remark-gfm"
import { toast } from "~/components/ui/toast"
import { cn } from "~/lib/utils"
import { type QueryKey, useBackendQuery } from "~/state/query-atoms"
import { ICON_BUTTON_CLASS } from "./explore-shared"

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
const SCRIPT_EXT_RE = /\.(py|ts|tsx|js|jsx|mjs|cjs|sh|bash|zsh|rb|go|rs|sql|json|ya?ml|toml)$/i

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

function parseFrontmatterTable(markdown: string): {
  readonly entries: readonly (readonly [string, string])[]
  readonly body: string
} {
  const trimmed = markdown.replace(/^\uFEFF/, "")
  if (!trimmed.startsWith("---\n") && !trimmed.startsWith("---\r\n")) {
    return { entries: [], body: markdown }
  }
  const end = trimmed.indexOf("\n---", 4)
  if (end === -1) return { entries: [], body: markdown }
  const rawFm = trimmed.slice(4, end).trim()
  const after = trimmed.indexOf("\n", end + 4)
  const body = after === -1 ? "" : trimmed.slice(after + 1)

  const entries: [string, string][] = []
  for (const line of rawFm.split(/\r?\n/)) {
    const match = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
    if (!match) continue
    const key = match[1]!
    const val = match[2]!.trim().replace(/^["']|["']$/g, "")
    if (val) entries.push([key, val])
  }
  return { entries, body }
}

function collectAncestorFolders(filePath: string): string[] {
  const parts = filePath.replace(/^\/+/, "").split("/").filter(Boolean)
  const folders: string[] = []
  for (let i = 0; i < parts.length - 1; i += 1) {
    folders.push(parts.slice(0, i + 1).join("/"))
  }
  return folders
}

function renderCodeLine(line: string, isMarkdown: boolean, inFrontmatter: boolean): ReactElement {
  if (isMarkdown) {
    if (inFrontmatter) {
      const m = /^([a-zA-Z0-9_-]+)(\s*:\s*)(.*)$/.exec(line)
      if (m) {
        return (
          <>
            <span className="text-muted">{m[1]}</span>
            <span className="text-muted">{m[2]}</span>
            <span className="text-primary">{m[3]}</span>
          </>
        )
      }
      return <span className="text-muted">{line || " "}</span>
    }
    if (/^#{1,6}\s/.test(line)) {
      return <span className="font-semibold text-primary">{line}</span>
    }
    return <>{line || " "}</>
  }

  // Lightweight token-only syntax coloring for scripts (uses tokens.css tint classes)
  const trimmed = line.trimStart()
  if (trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith("--")) {
    return <span className="text-muted">{line}</span>
  }
  const tokens = line.split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b(?:import|from|export|default|const|let|var|function|return|if|else|for|while|def|class|async|await|try|except|catch|with|as|in|not|and|or|true|false|null|None|True|False)\b|\b[a-zA-Z_][a-zA-Z0-9_]*(?=\s*\())/g)
  return (
    <>
      {tokens.map((tok, i) => {
        if (!tok) return null
        if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
          return <span key={i} className="text-tint-green">{tok}</span>
        }
        if (/^(?:import|from|export|default|const|let|var|function|return|if|else|for|while|def|class|async|await|try|except|catch|with|as|in|not|and|or|true|false|null|None|True|False)$/.test(tok)) {
          return <span key={i} className="text-tint-violet">{tok}</span>
        }
        const nextTok = tokens[i + 1] ?? ""
        if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tok) && nextTok.trimStart().startsWith("(")) {
          return <span key={i} className="text-tint-blue">{tok}</span>
        }
        return <span key={i}>{tok}</span>
      })}
    </>
  )
}

function fileTypeIcon(name: string): ReactElement {
  const lower = name.toLowerCase()
  const cls = "size-[15px] shrink-0 text-muted"
  if (lower.endsWith(".pdf")) return <AppIcon icon={Pdf02Icon} className={cls} />
  if (lower.startsWith("license")) return <AppIcon icon={LicenseIcon} className={cls} />
  if (SCRIPT_EXT_RE.test(lower)) return <AppIcon icon={FileScriptIcon} className={cls} />
  return <AppIcon icon={File01Icon} className={cls} />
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
    const skillMd = allFilePaths.find(isSkillMd)
    const readmeMd = allFilePaths.find((p) => /^readme\.md$/i.test(p.replace(/^\/+/, "")))
    return skillMd ?? readmeMd ?? allFilePaths[0] ?? ""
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
      await navigator.clipboard.writeText(activeContent)
      flashCopied(true)
    } catch {
      toast.error("Could not copy file contents")
    }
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

  const resolveInternalLink = (href: string | undefined): string | null => {
    if (!href || /^https?:\/\//i.test(href) || href.startsWith("#")) return null
    const cleanHref = href.replace(/^\.\//, "").replace(/^\/+/, "").split("#")[0] ?? ""
    if (!cleanHref) return null
    if (allFilePathSet.has(cleanHref)) return cleanHref
    const dir = activeFile.includes("/") ? activeFile.slice(0, activeFile.lastIndexOf("/") + 1) : ""
    const joined = `${dir}${cleanHref}`
    if (allFilePathSet.has(joined)) return joined
    const suffixMatch = allFilePaths.find((p) => p.endsWith(`/${cleanHref}`) || p === cleanHref)
    return suffixMatch ?? null
  }

  const markdownComponents: Components = useMemo(
    () => ({
      h1: ({ children }) => (
        <h1 className="mt-0 mb-3 font-title text-title font-normal text-primary">{children}</h1>
      ),
      h2: ({ children }) => (
        <h2 className="mt-6 mb-1.5 text-heading font-medium text-primary">{children}</h2>
      ),
      h3: ({ children }) => (
        <h3 className="mt-4 mb-1 text-body font-medium text-primary">{children}</h3>
      ),
      p: ({ children }) => <p className="mt-0 mb-2.5 text-base text-primary">{children}</p>,
      ul: ({ children }) => (
        <ul className="mt-0 mb-2.5 list-disc pl-5 text-base text-primary">{children}</ul>
      ),
      ol: ({ children }) => (
        <ol className="mt-0 mb-2.5 list-decimal pl-5 text-base text-primary">{children}</ol>
      ),
      li: ({ children }) => <li className="my-1">{children}</li>,
      blockquote: ({ children }) => (
        <blockquote className="mt-0 mb-3 pl-3.5 text-body text-secondary shadow-[inset_2px_0_0_var(--yk-n-6)]">
          {children}
        </blockquote>
      ),
      code: ({ className: codeClass, children }) => {
        const text =
          typeof children === "string"
            ? children
            : Array.isArray(children)
              ? children.map((c) => (typeof c === "string" ? c : "")).join("")
              : ""
        const isBlock = Boolean(codeClass) || text.includes("\n")
        if (isBlock) {
          return <code className="font-mono text-footnote">{children}</code>
        }
        return (
          <code className="rounded-control bg-control px-1.5 py-px font-mono text-footnote text-primary">
            {children}
          </code>
        )
      },
      pre: ({ children }) => (
        <pre className="mt-0 mb-3 overflow-x-auto rounded-panel border border-hairline bg-field px-3.5 py-3 font-mono text-footnote text-primary [&>code]:bg-transparent [&>code]:p-0">
          {children}
        </pre>
      ),
      a: ({ href, children }) => {
        const internalTarget = resolveInternalLink(href)
        if (internalTarget) {
          return (
            <button
              type="button"
              onClick={() => handleSelectFile(internalTarget)}
              className="cursor-pointer text-primary underline decoration-[var(--yk-n-8)] underline-offset-[3px] hover:decoration-primary"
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
            className="text-primary underline decoration-[var(--yk-n-8)] underline-offset-[3px] hover:decoration-primary"
          >
            {children}
          </a>
        )
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allFilePaths, activeFile],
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
              style={{ paddingLeft: `${8 + depth * 16}px` }}
              className="relative flex h-7 w-full cursor-pointer items-center gap-[7px] rounded-card pr-2 text-left text-footnote text-secondary transition-colors duration-fast hover:bg-hover hover:text-primary"
            >
              {depth > 0 ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-0 bottom-0 left-[15px] w-px bg-hairline"
                />
              ) : null}
              <AppIcon
                icon={ArrowRight01Icon}
                className={cn(
                  "-ml-0.5 size-3 shrink-0 text-muted transition-transform duration-base ease-out",
                  isOpen && "rotate-90",
                )}
              />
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
      const rawContent = files[node.path]
      const sizeStr = rawContent !== undefined ? formatByteSize(new Blob([rawContent]).size) : null
      const pinnedSkill = isSkillMd(node.path)

      return [
        <button
          key={`file:${node.path}`}
          type="button"
          onClick={() => handleSelectFile(node.path)}
          style={{ paddingLeft: `${8 + depth * 16}px` }}
          className={cn(
            "group relative flex h-7 w-full cursor-pointer items-center gap-[7px] rounded-card pr-2 text-left text-footnote transition-colors duration-fast",
            selected
              ? "bg-selected text-primary"
              : pinnedSkill
                ? "text-primary hover:bg-hover"
                : "text-secondary hover:bg-hover hover:text-primary",
          )}
        >
          {depth > 0 ? (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-0 bottom-0 left-[15px] w-px bg-hairline"
            />
          ) : null}
          {fileTypeIcon(node.name)}
          <span className="min-w-0 flex-1 truncate">{node.name}</span>
          {sizeStr ? (
            <span
              className={cn(
                "shrink-0 text-caption text-muted tabular-nums transition-opacity duration-fast",
                selected ? "opacity-100" : "opacity-0 group-hover:opacity-100",
              )}
            >
              {sizeStr}
            </span>
          ) : null}
        </button>,
      ]
    })

  const pathParts = activeFile.replace(/^\/+/, "").split("/").filter(Boolean)
  const { entries: frontmatterEntries, body: markdownBody } = useMemo(
    () => (isMarkdownFile ? parseFrontmatterTable(activeContent) : { entries: [], body: "" }),
    [isMarkdownFile, activeContent],
  )
  const sourceLines = useMemo(() => activeContent.split(/\r?\n/), [activeContent])

  return (
    <div
      className={cn(
        "grid grid-cols-1 overflow-hidden rounded-panel border border-hairline bg-subtle shadow-edge md:grid-cols-[220px_minmax(0,1fr)]",
        expanded ? "min-h-[560px]" : "md:h-[560px]",
        className,
      )}
    >
      {/* Left file tree pane */}
      <aside className="min-w-0 overflow-y-auto border-b border-hairline px-1.5 py-3 tk-scroll max-md:max-h-[180px] md:border-r md:border-b-0">
        <div className="flex items-center justify-between px-2 pb-2 text-caption text-muted">
          <span>Files</span>
          <span className="tabular-nums">{allFilePaths.length}</span>
        </div>
        <div className="space-y-0.5">{renderTreeNodes(tree, 0)}</div>
      </aside>

      {/* Right open file pane */}
      <div className="flex min-h-0 min-w-0 flex-col max-md:min-h-[360px]">
        {/* Fixed file header bar */}
        <div className="flex h-10 shrink-0 items-center gap-2 border-b border-hairline px-4">
          <div
            title={activeFile}
            className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden font-mono text-footnote text-muted"
          >
            {(pathParts.length > 3
              ? ["…", pathParts[pathParts.length - 2]!, pathParts[pathParts.length - 1]!]
              : pathParts
            ).map((part, idx, arr) => {
              const isLast = idx === arr.length - 1
              return (
                <span
                  key={`${part}-${idx}`}
                  className={cn(
                    "flex items-center gap-1.5",
                    isLast ? "shrink-0" : "min-w-0",
                  )}
                >
                  {idx > 0 ? <AppIcon icon={ArrowRight01Icon} className="size-[11px] shrink-0" /> : null}
                  <span className={cn(isLast ? "text-primary" : "truncate")}>{part}</span>
                </span>
              )
            })}
          </div>

          {isMarkdownFile ? (
            <div className="inline-flex items-center rounded-pill bg-control p-0.5 text-caption">
              <button
                type="button"
                onClick={() => handleViewChange("md")}
                className={cn(
                  "h-6 cursor-pointer rounded-pill px-2.5 text-caption transition-colors duration-fast",
                  viewMode === "md" ? "bg-selected text-primary" : "text-secondary hover:text-primary",
                )}
              >
                Read
              </button>
              <button
                type="button"
                onClick={() => handleViewChange("raw")}
                className={cn(
                  "h-6 cursor-pointer rounded-pill px-2.5 text-caption transition-colors duration-fast",
                  viewMode === "raw" ? "bg-selected text-primary" : "text-secondary hover:text-primary",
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
          ) : copied ? (
            <span className="px-2 text-caption text-secondary">Copied</span>
          ) : (
            <button
              type="button"
              onClick={() => void handleCopy()}
              aria-label={`Copy ${activeFile}`}
              title="Copy file"
              className={ICON_BUTTON_CLASS}
            >
              <AppIcon icon={Copy01Icon} className="size-4" />
            </button>
          )}

          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-label={expanded ? "Collapse viewer height" : "Expand viewer height"}
            title={expanded ? "Collapse viewer" : "Expand viewer"}
            className={cn(ICON_BUTTON_CLASS, "max-md:hidden")}
          >
            <AppIcon icon={expanded ? ArrowShrink01Icon : ArrowExpand01Icon} className="size-3.5" />
          </button>
        </div>

        {/* Scrollable file body inside the block */}
        <div className="min-h-0 flex-1 overflow-auto px-5 py-4 pb-6 tk-scroll">
          {fileQuery.isLoading ? (
            <p className="py-6 text-footnote text-muted">Loading file…</p>
          ) : fileQuery.error ? (
            <p className="py-6 text-footnote text-secondary">{fileQuery.error.message}</p>
          ) : isBinary ? (
            <div className="flex flex-col items-center justify-center gap-1.5 py-16 text-center">
              <AppIcon icon={Pdf02Icon} className="size-7 text-muted" />
              <div className="text-body font-normal text-primary">
                {activeFile.split("/").pop() || activeFile}
              </div>
              <div className="text-footnote text-muted">
                {formatByteSize(new Blob([activeContent]).size)}. Binary file included in this package.
              </div>
            </div>
          ) : isMarkdownFile && viewMode === "md" ? (
            <div className="max-w-[640px]">
              {frontmatterEntries.length > 0 ? (
                <dl className="mt-0.5 mb-5 grid grid-cols-[96px_1fr] gap-y-1 border-b border-hairline pb-4">
                  {frontmatterEntries.map(([k, v]) => (
                    <div key={k} className="contents">
                      <dt className="font-mono text-footnote text-muted">{k}</dt>
                      <dd className="m-0 text-body text-secondary">{v}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>
                {markdownBody}
              </ReactMarkdown>
            </div>
          ) : (
            <div className="grid grid-cols-[auto_1fr] gap-x-4 overflow-x-auto font-mono text-footnote">
              {(() => {
                let fmFenceCount = 0
                return sourceLines.map((line, idx) => {
                  if (isMarkdownFile && line.trim() === "---") fmFenceCount += 1
                  const inFm = isMarkdownFile && fmFenceCount === 1
                  return (
                    <div key={idx} className="contents">
                      <span className="select-none text-right text-muted tabular-nums">
                        {idx + 1}
                      </span>
                      <span className="whitespace-pre text-primary">
                        {renderCodeLine(line, isMarkdownFile, inFm)}
                      </span>
                    </div>
                  )
                })
              })()}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
