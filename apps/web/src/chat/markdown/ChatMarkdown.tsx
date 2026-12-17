import { Alert02Icon, AlertCircleIcon, AlertDiamondIcon, ArrowDown01Icon, ArrowRight01Icon, BulbIcon, Globe02Icon, InformationCircleIcon, SparklesIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { assistantCitationLabel, parseAssistantCitationHref } from "@kiko/client/shared/assistantCitations"
import { parseMarkdownFileLink, safeDecodeURIComponent } from "@kiko/client/shared/markdownLinks"
import { fileParts, type MentionKind } from "@kiko/protocol"
import remarkMath from "remark-math"

import { escapeCurrency, useKatexPlugin, type Pluggable } from "./math"
import { BackendQueriesContext } from "~/state/query-atoms"
import { Children, Suspense, createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react"
import Markdown, { type Components, type ExtraProps, type Options } from "react-markdown"
import remarkGfm from "remark-gfm"
import { skillList, type SkillInfo } from "~/state/skills"
import { ContextChip } from "~/components/chat/ContextChip"
import { lazyChunk } from "~/lib/chunkReloadGuard"
import { threadPath } from "~/lib/thread-path"
import { safeHref } from "~/lib/safe-href"
import { cn } from "~/lib/utils"
import { titleOf, useSessions } from "~/state/app-store"
import { useSkillsQuery, useStoredFilesQuery } from "~/state/queries"
import type { WorkspaceFile } from "~/state/workspace-source"
import { MarkdownCodeBlock, MarkdownCodeBody } from "./MarkdownCodeBlock"
import { isClosedCodeFence } from "./code-fence"
import { isLightboxOpen, openLightbox } from "~/chat/lightbox-state"
import { createIncrementalBlockSplitter, splitOpenUISegments } from "./splitOpenUISegments"
import { unitEndsAfter } from "./stream-units"
import { NO_ITEMS } from "~/lib/no-items"
import type { TockSlotEntryDescriptor } from "@tock/package-sdk/client"
import { PackageErrorBoundary } from "~/packages/PackageErrorBoundary"
import { useAdditiveSlotEntries, usePackageSlotSnapshot } from "~/packages/slot-store"

const loadMarkdownMermaidCodeBlock = () => import("./MarkdownMermaidCodeBlock")
const LazyMarkdownMermaidCodeBlock = lazyChunk(loadMarkdownMermaidCodeBlock)
const LazyStreamingFlowchart = lazyChunk(() => import("~/flowchart/StreamingFlowchart"))
const LazyInlineExcalidrawBlock = lazyChunk(() => import("~/flowchart/excalidraw/InlineExcalidrawBlock"))

export function preloadMarkdownMermaidBlock(): void {
  void loadMarkdownMermaidCodeBlock()
    .then(() => import("./MermaidDiagram"))
    .then((m) => m.preloadCommonDiagrams())
    .catch(() => {})
}

export interface ChatMarkdownProps {
  readonly text: string
  readonly isStreaming?: boolean
  readonly side?: "me" | "agent"
  readonly className?: string
  readonly lineBreaks?: boolean
  readonly onSend?: (text: string) => void
  readonly onOpenFile?: (fileId: string, label: string) => void
  readonly onOpenThread?: (threadId: string) => void
  readonly onOpenImage?: (src: string, alt: string) => void
  readonly renderOpenUI?: (code: string, isStreaming: boolean, index: number) => ReactNode
  readonly renderVisual?: (code: string, isStreaming: boolean, index: number, lang: string) => ReactNode
  readonly renderFlowchart?: (code: string, isStreaming: boolean, index: number) => ReactNode
}

interface MarkdownActionsContextValue {
  readonly hasOpenFile: boolean
  readonly hasOpenThread: boolean
  readonly hasOpenImage: boolean
  readonly openFile: (fileId: string, label: string) => void
  readonly openThread: (threadId: string) => void
  readonly openImage: (src: string, alt: string) => void
}

const MarkdownActionsContext = createContext<MarkdownActionsContextValue>({
  hasOpenFile: false,
  hasOpenThread: false,
  hasOpenImage: false,
  openFile: () => {},
  openThread: () => {},
  openImage: () => {},
})

interface MarkdownDataContextValue {
  readonly storedFiles: readonly WorkspaceFile[]
  readonly skills: readonly SkillInfo[]
}

const DEFAULT_MARKDOWN_DATA: MarkdownDataContextValue = {
  storedFiles: [],
  skills: [],
}

const MarkdownDataContext = createContext<MarkdownDataContextValue>(DEFAULT_MARKDOWN_DATA)

function MarkdownQueriesBridge({ children }: { readonly children: ReactNode }) {
  const { data: storedFiles = NO_ITEMS } = useStoredFilesQuery()
  const skillsQuery = useSkillsQuery()
  const skills = skillsQuery.data ?? NO_ITEMS

  const value = useMemo<MarkdownDataContextValue>(
    () => ({ storedFiles, skills }),
    [skills, storedFiles],
  )

  return <MarkdownDataContext value={value}>{children}</MarkdownDataContext>
}

function MarkdownDataProvider({ children }: { readonly children: ReactNode }) {
  if (!useContext(BackendQueriesContext)) {
    const cachedSkills = skillList()
    const fallback: MarkdownDataContextValue =
      cachedSkills.length > 0 ? { storedFiles: [], skills: cachedSkills } : DEFAULT_MARKDOWN_DATA
    return <MarkdownDataContext value={fallback}>{children}</MarkdownDataContext>
  }
  return <MarkdownQueriesBridge>{children}</MarkdownQueriesBridge>
}

interface HastTextNode {
  readonly type: "text"
  readonly value: string
}

interface HastElementNode {
  readonly type: "element"
  readonly tagName: string
  readonly properties?: Record<string, unknown>
  readonly data?: Record<string, unknown>
  readonly children: HastChildNode[]
}

interface HastRootNode {
  readonly type: "root"
  readonly children: HastChildNode[]
}

type HastChildNode = HastTextNode | HastElementNode | { readonly type: string; readonly children?: HastChildNode[] }

const MAX_HAST_DEPTH = 64
const SKIP_FOG_SUBTREE_TAGS = new Set(["pre", "style", "script", "math", "svg"])
const SKIP_MENTION_SUBTREE_TAGS = new Set(["pre", "code", "a", "style", "script"])
const STRUCTURAL_CONTAINER_TAGS = new Set(["table", "thead", "tbody", "tfoot", "tr", "ul", "ol"])

const MENTION_SIGIL: Readonly<Record<MentionKind, "@" | "#" | "/">> = {
  helper: "@",
  person: "@",
  file: "@",
  folder: "@",
  app: "@",
  date: "@",
  channel: "#",
  task: "#",
  skill: "/",
}

const KIKO_ENTITY_TO_MENTION_KIND: Readonly<Record<string, MentionKind>> = {
  file: "file",
  thread: "channel",
  skill: "skill",
  plugin: "app",
}

const MARKDOWN_MENTION_RE =
  /(?:(?<=^|[\s([{"'“‘«<:,;—–-])(?:([@#])(helper|person|file|folder|app|date|channel|task):(?:"((?:\\.|[^"\\\n])*)"|([^\s"]+))|(?:(?:kiko|tock)-(file|thread|skill|plugin):|\/(?:kiko|tock)-(file|thread|skill|plugin)\/)([\w.-]+)(?![\w/.-]))|(?<=^|[\s(])\/([a-z0-9][a-z0-9_-]{0,63})(?![\w/.-]))/g
const TRAILING_MENTION_PUNCT_RE = /[.,;:!?)\]}'"”’»>]+$/
const TRAILING_DOT_RE = /\.+$/

interface ParsedMarkdownMention {
  readonly kind: MentionKind
  readonly value: string
  readonly raw: string
  readonly start: number
  readonly end: number
}

function splitMarkdownMentions(text: string): (string | ParsedMarkdownMention)[] {
  const parts: (string | ParsedMarkdownMention)[] = []
  let at = 0

  for (const match of text.matchAll(MARKDOWN_MENTION_RE)) {
    const start = match.index
    if (start < at) continue

    let kind: MentionKind | undefined
    let value = ""
    let end = start + match[0].length

    if (match[8] !== undefined) {
      kind = "skill"
      value = match[8]
    } else if (match[7] !== undefined) {
      const entity = (match[5] ?? match[6] ?? "").toLowerCase()
      const mapped = KIKO_ENTITY_TO_MENTION_KIND[entity]
      if (!mapped) continue
      const trail = TRAILING_DOT_RE.exec(match[7])?.[0].length ?? 0
      value = match[7].slice(0, match[7].length - trail)
      if (!value) continue
      kind = mapped
      end -= trail
    } else if (match[2] !== undefined) {
      const candidate = match[2] as MentionKind
      if (MENTION_SIGIL[candidate] !== match[1]) continue
      if (match[3] !== undefined) {
        value = match[3].replace(/\\(.)/g, "$1")
      } else if (match[4] !== undefined) {
        const rawVal = match[4]
        const trail = TRAILING_MENTION_PUNCT_RE.exec(rawVal)?.[0].length ?? 0
        value = rawVal.slice(0, rawVal.length - trail)
        if (!value) continue
        end -= trail
      } else {
        continue
      }
      kind = candidate
    } else {
      continue
    }

    if (start > at) parts.push(text.slice(at, start))
    parts.push({ kind, value, raw: text.slice(start, end), start, end })
    at = end
  }

  if (at === 0) return [text]
  if (at < text.length) parts.push(text.slice(at))
  return parts
}

function rehypeMentions() {
  return (tree: HastRootNode) => {
    const walk = (parent: { children: HastChildNode[] }, parentTag: string | null, depth = 0) => {
      if (depth >= MAX_HAST_DEPTH) return
      const nextChildren: HastChildNode[] = []
      const structural = parentTag !== null && STRUCTURAL_CONTAINER_TAGS.has(parentTag)

      for (const child of parent.children) {
        if (
          !structural &&
          child.type === "text" &&
          "value" in child &&
          typeof child.value === "string" &&
          (child.value.includes("@") ||
            child.value.includes("#") ||
            child.value.includes("/") ||
            child.value.includes("kiko-") ||
            child.value.includes("tock-"))
        ) {
          const parts = splitMarkdownMentions(child.value)
          if (parts.length === 1 && typeof parts[0] === "string") {
            nextChildren.push(child)
            continue
          }
          for (const part of parts) {
            if (typeof part === "string") {
              if (part.length > 0) {
                nextChildren.push({ type: "text", value: part })
              }
            } else {
              nextChildren.push({
                type: "element",
                tagName: "span",
                properties: {
                  "data-tk-mention-kind": part.kind,
                  "data-tk-mention-value": part.value,
                  "data-tk-mention-raw": part.raw,
                },
                children: [],
              })
            }
          }
          continue
        }

        if (child.type === "element" && "tagName" in child && Array.isArray(child.children)) {
          if (!SKIP_MENTION_SUBTREE_TAGS.has(child.tagName)) {
            walk(child, child.tagName, depth + 1)
          }
          nextChildren.push(child)
          continue
        }

        nextChildren.push(child)
      }

      parent.children = nextChildren
    }

    walk(tree, null)
  }
}

/**
 * Marks each unit of a streaming block (useWholeUnits: a sentence, an item, a line) with its own span, so a unit's
 * words fade in once, when it lands. `ends` are where each unit ended in the block's source; text is split on them by
 * its source position. Units only ever append, so earlier spans keep their place and never animate again.
 */
/** A burst's sentences arrive this far apart, and the cascade never takes longer than this many of them. */
const UNIT_BEAT_MS = 55
const UNIT_BEATS = 7

interface Units {
  readonly source: string
  readonly ends: readonly number[]
  /** Each unit's place among the units that landed in the same render; its fade waits that many beats. */
  readonly order: readonly number[]
}

function rehypeUnits({ ends, order }: Units) {
  return () => (tree: HastRootNode) => {
    const unitAt = (offset: number) => {
      let unit = 0
      while (unit < ends.length - 1 && offset >= ends[unit]!) unit++
      return unit
    }
    const walk = (parent: { children: HastChildNode[] }, parentTag: string | null, depth = 0) => {
      if (depth >= MAX_HAST_DEPTH) return
      const next: HastChildNode[] = []
      for (const child of parent.children) {
        if (child.type === "text" && "value" in child && typeof child.value === "string") {
          const position = (child as { position?: { start?: { offset?: number }; end?: { offset?: number } } }).position
          const start = position?.start?.offset
          const end = position?.end?.offset
          // Whitespace between blocks stays a bare text node, so a block element keeps its index (and its instance).
          if (child.value.trim() === "" || start === undefined || end === undefined) {
            next.push(child)
            continue
          }
          // Escapes and entities make the source longer than the text: such a node is one piece.
          const cuts = end - start === child.value.length ? ends.filter((cut) => cut > start && cut < end) : []
          let from = 0
          for (const cut of [...cuts.map((at) => at - start), child.value.length]) {
            const piece = child.value.slice(from, cut)
            const unit = unitAt(start + from)
            const beat = Math.min(order[unit] ?? 0, UNIT_BEATS)
            if (piece) next.push({ type: "element", tagName: "span", properties: { className: ["tk-unit"], "data-unit": String(unit), ...(beat ? { style: `animation-delay:${beat * UNIT_BEAT_MS}ms` } : {}) }, children: [{ type: "text", value: piece }] })
            from = cut
          }
          continue
        }
        if (child.type === "element" && "tagName" in child && Array.isArray(child.children) && !SKIP_FOG_SUBTREE_TAGS.has(child.tagName)) {
          walk(child, child.tagName, depth + 1)
        }
        next.push(child)
      }
      parent.children = next
    }
    walk(tree, null)
  }
}

const SKIP_LINE_BREAK_TAGS = new Set(["pre", "code", "table", "thead", "tbody", "tr", "ul", "ol"])

function rehypeLineBreaks() {
  return (tree: { children: HastChildNode[] }) => {
    const walk = (parent: { children: HastChildNode[] }, parentTag: string | null, depth = 0) => {
      if (depth >= MAX_HAST_DEPTH) return
      const nextChildren: HastChildNode[] = []
      for (const child of parent.children) {
        if (
          child.type === "text" &&
          "value" in child &&
          typeof child.value === "string" &&
          child.value.includes("\n") &&
          parentTag !== null &&
          !SKIP_LINE_BREAK_TAGS.has(parentTag)
        ) {
          const parts = child.value.split("\n")
          for (let i = 0; i < parts.length; i++) {
            const part = parts[i]!
            if (part.length > 0) nextChildren.push({ type: "text", value: part })
            if (i < parts.length - 1) {
              nextChildren.push({ type: "element", tagName: "br", properties: {}, children: [] })
            }
          }
          continue
        }
        if (child.type === "element" && "tagName" in child && Array.isArray(child.children)) {
          if (!SKIP_LINE_BREAK_TAGS.has(child.tagName)) {
            walk(child as { children: HastChildNode[] }, child.tagName, depth + 1)
          }
        }
        nextChildren.push(child)
      }
      parent.children = nextChildren
    }
    walk(tree, null)
  }
}

const REMARK_PLUGINS: NonNullable<Options["remarkPlugins"]> = [remarkGfm, remarkMath]
/** rehype plugins per mode; KaTeX joins once it has loaded (chat/markdown/math.ts). */
function rehypePlugins(katex: Pluggable | null, lineBreaks: boolean | undefined, units: Units | null): NonNullable<Options["rehypePlugins"]> {
  return [
    ...(katex ? [katex] : []),
    rehypeMentions as never,
    ...(lineBreaks ? [rehypeLineBreaks as never] : []),
    ...(units ? [rehypeUnits(units) as never] : []),
  ]
}

const KIKO_FILE_HREF = /^(?:(?:kiko|tock)-file:|\/(?:kiko|tock)-file\/)([\w.-]+)$/i
const KIKO_THREAD_HREF = /^(?:(?:kiko|tock)-thread:|\/(?:kiko|tock)-thread\/)([\w.-]+)$/i
const KIKO_SKILL_HREF = /^(?:(?:kiko|tock)-skill:|\/(?:kiko|tock)-skill\/)([\w.-]+)$/i
const KIKO_PLUGIN_HREF = /^(?:(?:kiko|tock)-plugin:|\/(?:kiko|tock)-plugin\/)([\w.-]+)$/i
const T3_THREAD_HREF = /^t3-thread:\/\/(?:v1\/([^/?#]+)|v2\/[^/?#]+\/([^/?#]+))(?:\?[^#]*)?(?:#.*)?$/i
const T3_CONTEXT_HREF = /^t3-context:\/\/v1\/([^/?#]+)\/([^?#]+?)(?:\?[^#]*)?(?:#.*)?$/i
const STORED_FILE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const IMAGE_FILENAME_EXT_RE = /\.(png|jpe?g|gif|webp|avif|svg)$/i
const CODE_LANG_RE = /(?:^|\s)language-([^\s]+)/
const FENCE_TITLE_ATTR_RE = /(?:^|\s)(?:title|file(?:name)?)=(?:"([^"]+)"|'([^']+)'|(\S+))/i
const FENCE_FILENAME_TOKEN_RE = /^[\w@][\w@./-]*\.[A-Za-z0-9]+$/
const MAILTO_RE = /^mailto:[^\s]+$/i

function parseT3ThreadHref(href: string): string | null {
  const match = T3_THREAD_HREF.exec(href)
  const raw = match?.[1] ?? match?.[2]
  if (!raw) return null
  return safeDecodeURIComponent(raw).trim() || null
}

function parseT3ContextHref(href: string): { readonly kind: string; readonly id: string } | null {
  const match = T3_CONTEXT_HREF.exec(href)
  if (!match?.[1] || !match[2]) return null
  return {
    kind: safeDecodeURIComponent(match[1]).toLowerCase(),
    id: safeDecodeURIComponent(match[2]),
  }
}

function basenameOf(pathValue: string): string {
  return pathValue.replace(/\/+$/, "").split("/").filter(Boolean).at(-1) || pathValue
}

function webHostname(href: string): string | null {
  try {
    const parsed = new URL(href)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return parsed.hostname.replace(/^www\./, "") || null
  } catch {
    return null
  }
}

function kikoUrlTransform(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ""
  if (
    trimmed.startsWith("#") ||
    trimmed.startsWith("t3-citation://") ||
    T3_THREAD_HREF.test(trimmed) ||
    T3_CONTEXT_HREF.test(trimmed) ||
    KIKO_FILE_HREF.test(trimmed) ||
    KIKO_THREAD_HREF.test(trimmed) ||
    KIKO_SKILL_HREF.test(trimmed) ||
    KIKO_PLUGIN_HREF.test(trimmed) ||
    trimmed.startsWith("/api/files/") ||
    MAILTO_RE.test(trimmed)
  ) {
    return trimmed
  }
  const safe = safeHref(trimmed)
  if (safe !== undefined) return safe
  if (parseMarkdownFileLink(trimmed) !== null) return trimmed
  return ""
}

function hastPlainText(node: unknown, depth = 0): string {
  if (depth > MAX_HAST_DEPTH) return ""
  if (!node || typeof node !== "object") return ""
  const candidate = node as { type?: string; value?: unknown; children?: unknown[] }
  if (candidate.type === "text" && typeof candidate.value === "string") return candidate.value
  if (candidate.type === "element") {
    const props = (node as { properties?: Record<string, unknown> }).properties
    const fogText = props?.["data-tk-fog-text"] ?? props?.dataTkFogText
    if (typeof fogText === "string") return fogText
  }
  if (!Array.isArray(candidate.children)) return ""
  let out = ""
  for (const child of candidate.children) out += hastPlainText(child, depth + 1)
  return out
}

function extractFenceTitle(meta: unknown): string | null {
  if (typeof meta !== "string" || !meta.trim()) return null
  const attr = FENCE_TITLE_ATTR_RE.exec(meta)
  const attrTitle = attr?.[1] ?? attr?.[2] ?? attr?.[3]
  if (attrTitle) return attrTitle
  return meta.trim().split(/\s+/).find((token) => FENCE_FILENAME_TOKEN_RE.test(token)) ?? null
}

function extractCodeElement(node: ExtraProps["node"]): {
  readonly code: string
  readonly language: string
  readonly title: string | null
} | null {
  if (!node || !Array.isArray(node.children)) return null
  const meaningful = node.children.filter(
    (child) => child.type !== "text" || (typeof child.value === "string" && child.value.trim() !== ""),
  )
  const only = meaningful.length === 1 ? meaningful[0] : undefined
  if (!only || only.type !== "element" || only.tagName !== "code") return null

  const classProp = only.properties?.className
  const className = Array.isArray(classProp)
    ? classProp.join(" ")
    : typeof classProp === "string"
      ? classProp
      : undefined
  const language = CODE_LANG_RE.exec(className ?? "")?.[1] ?? "text"
  const meta = (only.data as { meta?: unknown } | undefined)?.meta ?? only.properties?.dataCodeMeta
  return {
    code: hastPlainText(only),
    language,
    title: extractFenceTitle(meta),
  }
}

const failedFaviconHosts = new Set<string>()
const MARKDOWN_LINK_FAVICON_CLASS = "inline-block size-[14px] [vertical-align:-0.125em]"

const MarkdownLinkFavicon = memo(function MarkdownLinkFavicon({ host }: { readonly host: string }) {
  const [failed, setFailed] = useState(() => failedFaviconHosts.has(host))
  if (failed || failedFaviconHosts.has(host)) {
    return (
      <span className="ms-[0.15em] me-[0.2em]" aria-hidden="true">
        <AppIcon icon={Globe02Icon} size={24} className={MARKDOWN_LINK_FAVICON_CLASS} />
      </span>
    )
  }
  return (
    <span className="ms-[0.15em] me-[0.2em]" aria-hidden="true">
      <img
        src={`/api/link/icon?host=${encodeURIComponent(host)}`}
        alt=""
        loading="lazy"
        decoding="async"
        draggable={false}
        className={cn(MARKDOWN_LINK_FAVICON_CLASS, "rounded-sm")}
        onError={() => {
          failedFaviconHosts.add(host)
          setFailed(true)
        }}
      />
    </span>
  )
})

/** Ported 1:1 from t3code:apps/web/src/components/chat/MarkdownExternalLink.tsx. */
function leadingExternalLinkTextLength(text: string): number {
  const protocol = /^(?:https?:\/\/)/i.exec(text)?.[0]
  if (protocol) return protocol.length
  return Array.from(text.slice(0, 2))[0]?.length ?? 0
}

function breakableExternalLinkText(text: string): ReactNode[] {
  return Array.from(text.matchAll(/\s+|\S+/g), ({ 0: word, index: start }) =>
    word.length <= 16 ? (
      word
    ) : (
      <span key={start} className="[overflow-wrap:anywhere]">
        {word}
      </span>
    ),
  )
}

function MarkdownExternalLinkContent({
  host,
  plainText,
  children,
}: {
  readonly host: string
  readonly plainText: string | null
  readonly children: ReactNode
}) {
  if (plainText) {
    const leadingLength = leadingExternalLinkTextLength(plainText)
    return (
      <>
        <span className="whitespace-nowrap">
          <MarkdownLinkFavicon host={host} />
          {plainText.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(plainText.slice(leadingLength))}
      </>
    )
  }

  const childNodes = Children.toArray(children)
  const firstChild = childNodes[0]

  if (typeof firstChild === "string" && firstChild.length > 0) {
    const leadingLength = leadingExternalLinkTextLength(firstChild)
    return (
      <>
        <span className="whitespace-nowrap">
          <MarkdownLinkFavicon host={host} />
          {firstChild.slice(0, leadingLength)}
        </span>
        {breakableExternalLinkText(firstChild.slice(leadingLength))}
        {childNodes.slice(1)}
      </>
    )
  }

  return (
    <>
      <span className="[overflow-wrap:anywhere]">
        <MarkdownLinkFavicon host={host} />
        {firstChild}
      </span>
      {childNodes.slice(1)}
    </>
  )
}

function MarkdownAnchor({
  href,
  children,
  node,
}: ComponentPropsWithoutRef<"a"> & ExtraProps) {
  const actions = useContext(MarkdownActionsContext)
  const { storedFiles, skills } = useContext(MarkdownDataContext)
  const sessions = useSessions()
  const rawHref = typeof href === "string" ? href.trim() : ""

  if (!rawHref) {
    return <span>{children}</span>
  }

  const citation = parseAssistantCitationHref(rawHref)
  if (citation) {
    const label = assistantCitationLabel(citation)
    const tip = citation.comment ? `${citation.text} — ${citation.comment}` : citation.text
    return (
      <ContextChip
        kind="citation"
        value={citation.threadId}
        label={label}
        tooltip={tip}
        href={actions.hasOpenThread ? undefined : threadPath(citation.threadId)}
        onClick={actions.hasOpenThread ? () => actions.openThread(citation.threadId) : undefined}
      />
    )
  }

  const fileMatch = KIKO_FILE_HREF.exec(rawHref)
  if (fileMatch) {
    const fileId = fileMatch[1]!
    const matchedFile = storedFiles.find((f) => f.id === fileId)
    const label = hastPlainText(node).trim() || matchedFile?.name || fileId
    const isImg = matchedFile?.kind === "image" || IMAGE_FILENAME_EXT_RE.test(label)
    const thumbSrc = isImg ? `/api/files/${encodeURIComponent(fileId)}` : undefined
    return (
      <ContextChip
        kind="file"
        value={`${fileId}/${label}`}
        label={label}
        sizeBytes={matchedFile?.size}
        thumbSrc={thumbSrc}
        className="chat-markdown-file-link"
        href={actions.hasOpenFile ? undefined : `/api/files/${encodeURIComponent(fileId)}`}
        external={!actions.hasOpenFile}
        onClick={actions.hasOpenFile ? () => actions.openFile(fileId, label) : undefined}
      />
    )
  }

  const threadMatch = KIKO_THREAD_HREF.exec(rawHref)
  const t3ThreadId = threadMatch ? threadMatch[1]! : parseT3ThreadHref(rawHref)
  if (t3ThreadId) {
    const session = sessions.find((s) => s.id === t3ThreadId)
    const rawLabel = hastPlainText(node).trim().replace(/^#/, "")
    const label = rawLabel || (session ? titleOf(session) : t3ThreadId)
    return (
      <ContextChip
        kind="channel"
        value={t3ThreadId}
        label={label}
        href={actions.hasOpenThread ? undefined : threadPath(t3ThreadId)}
        onClick={actions.hasOpenThread ? () => actions.openThread(t3ThreadId) : undefined}
      />
    )
  }

  const skillMatch = KIKO_SKILL_HREF.exec(rawHref)
  if (skillMatch) {
    const skillId = skillMatch[1]!
    const skill = skills.find((s) => s.name === skillId)
    const label = hastPlainText(node).trim().replace(/^\//, "") || skillId
    return (
      <ContextChip
        kind="skill"
        value={skillId}
        label={label}
        tooltip={skill?.description || `/${skillId}`}
      />
    )
  }

  const pluginMatch = KIKO_PLUGIN_HREF.exec(rawHref)
  if (pluginMatch) {
    const pluginId = pluginMatch[1]!
    const rawLabel = hastPlainText(node).trim()
    return (
      <ContextChip
        kind="app"
        value={pluginId}
        label={rawLabel || undefined}
      />
    )
  }

  const contextRef = parseT3ContextHref(rawHref)
  if (contextRef) {
    const rawLabel = hastPlainText(node).trim()
    const label = rawLabel || basenameOf(contextRef.id)
    switch (contextRef.kind) {
      case "file":
      case "image":
      case "video":
      case "attachment": {
        const matchedFile = storedFiles.find((f) => f.id === contextRef.id)
        const isImg =
          contextRef.kind === "image" ||
          matchedFile?.kind === "image" ||
          IMAGE_FILENAME_EXT_RE.test(label)
        const isStored = Boolean(matchedFile) || STORED_FILE_UUID_RE.test(contextRef.id)
        const thumbSrc = isImg && isStored ? `/api/files/${encodeURIComponent(contextRef.id)}` : undefined
        return (
          <ContextChip
            kind="file"
            value={isStored ? `${contextRef.id}/${label}` : contextRef.id}
            label={label}
            sizeBytes={matchedFile?.size}
            thumbSrc={thumbSrc}
            className="chat-markdown-file-link"
            href={!actions.hasOpenFile && isStored ? `/api/files/${encodeURIComponent(contextRef.id)}` : undefined}
            external={!actions.hasOpenFile && isStored}
            onClick={actions.hasOpenFile ? () => actions.openFile(contextRef.id, label) : undefined}
          />
        )
      }
      case "folder":
      case "directory":
        return <ContextChip kind="folder" value={contextRef.id} label={label} />
      case "thread":
      case "channel": {
        const session = sessions.find((s) => s.id === contextRef.id)
        return (
          <ContextChip
            kind="channel"
            value={contextRef.id}
            label={rawLabel.replace(/^#/, "") || (session ? titleOf(session) : contextRef.id)}
            href={actions.hasOpenThread ? undefined : threadPath(contextRef.id)}
            onClick={actions.hasOpenThread ? () => actions.openThread(contextRef.id) : undefined}
          />
        )
      }
      case "skill":
        return (
          <ContextChip
            kind="skill"
            value={contextRef.id}
            label={label.replace(/^\//, "") || contextRef.id}
          />
        )
      case "app":
      case "plugin":
        return <ContextChip kind="app" value={contextRef.id} label={rawLabel || undefined} />
      case "helper":
      case "model":
        return <ContextChip kind="helper" value={contextRef.id} label={rawLabel || undefined} />
      case "person":
      case "user":
        return <ContextChip kind="person" value={contextRef.id} label={label} />
      case "task":
        return <ContextChip kind="task" value={contextRef.id} label={label} />
      case "date":
        return <ContextChip kind="date" value={contextRef.id} label={rawLabel || undefined} />
      case "citation":
      case "quote":
      case "review-comment":
        return <ContextChip kind="citation" value={contextRef.id} label={label} />
      default:
        return <ContextChip kind="file" value={contextRef.id} label={label} tooltip={label} />
    }
  }

  if (rawHref.startsWith("#")) {
    return (
      <a
        href={rawHref}
        className="text-accent underline decoration-strong underline-offset-2 transition-colors duration-snap hover:decoration-accent"
      >
        {children}
      </a>
    )
  }

  const safeExternal = safeHref(rawHref) ?? (MAILTO_RE.test(rawHref) ? rawHref : undefined)
  if (safeExternal) {
    const text = hastPlainText(node).trim()
    const host = MAILTO_RE.test(safeExternal) ? null : webHostname(safeExternal)
    return (
      <a
        href={safeExternal}
        target="_blank"
        rel="noopener noreferrer"
        data-link={host ? "web" : undefined}
        data-markdown-image-link={!text || undefined}
      >
        {host && text ? (
          <MarkdownExternalLinkContent host={host} plainText={text}>
            {children}
          </MarkdownExternalLinkContent>
        ) : (
          children
        )}
      </a>
    )
  }

  const fileLink = parseMarkdownFileLink(rawHref)
  if (fileLink) {
    const label = hastPlainText(node).trim() || basenameOf(fileLink.path)
    return (
      <ContextChip
        kind="file"
        value={fileLink.path}
        label={label}
        tooltip={fileLink.path}
        className="chat-markdown-file-link"
        onClick={actions.hasOpenFile ? () => actions.openFile(fileLink.path, label) : undefined}
      />
    )
  }

  return <span>{children}</span>
}

function isHastElementNode(child: HastChildNode): child is HastElementNode {
  return child.type === "element" && "tagName" in child && typeof child.tagName === "string"
}

function isIgnorableFileParagraphChild(child: HastChildNode): boolean {
  if (child.type === "text" && "value" in child && typeof child.value === "string") {
    return child.value.trim() === ""
  }
  if (isHastElementNode(child)) {
    if (child.tagName === "br") return true
    if (child.tagName === "span") {
      const fogText = child.properties?.["data-tk-fog-text"] ?? child.properties?.dataTkFogText
      if (typeof fogText === "string" && fogText.trim() === "") return true
    }
  }
  return false
}

function extractFileOnlyParagraph(
  node: ExtraProps["node"],
): readonly { readonly id: string; readonly name: string }[] | null {
  if (!node || !Array.isArray(node.children)) return null
  const files: { readonly id: string; readonly name: string }[] = []
  for (const child of node.children as HastChildNode[]) {
    if (isIgnorableFileParagraphChild(child)) continue
    if (!isHastElementNode(child) || child.tagName !== "a") return null
    const href = typeof child.properties?.href === "string" ? child.properties.href.trim() : ""
    const match = KIKO_FILE_HREF.exec(href)
    if (!match?.[1]) return null
    const id = match[1]
    files.push({ id, name: hastPlainText(child).trim() || id })
  }
  return files.length > 0 ? files : null
}

function AttachmentStripImage({
  id,
  name,
  sizeBytes,
}: {
  readonly id: string
  readonly name: string
  readonly sizeBytes?: number
}) {
  const actions = useContext(MarkdownActionsContext)
  const [broken, setBroken] = useState(false)
  const src = `/api/files/${encodeURIComponent(id)}`

  if (broken) {
    return (
      <ContextChip
        kind="file"
        value={`${id}/${name}`}
        label={name}
        sizeBytes={sizeBytes}
        className="chat-markdown-file-link"
        href={actions.hasOpenFile ? undefined : src}
        external={!actions.hasOpenFile}
        onClick={actions.hasOpenFile ? () => actions.openFile(id, name) : undefined}
      />
    )
  }

  return (
    <button
      type="button"
      onClick={() => {
        if (actions.hasOpenImage) actions.openImage(src, name)
        else if (actions.hasOpenFile) actions.openFile(id, name)
      }}
      className="relative overflow-hidden rounded-lg border border-hairline bg-fill-card transition-opacity duration-snap hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fill-accent"
      aria-label={`Preview ${name}`}
      title={name}
    >
      <img
        src={src}
        alt={name}
        loading="lazy"
        decoding="async"
        data-markdown-image=""
        onError={() => setBroken(true)}
        className="block h-28 max-w-48 object-cover"
      />
    </button>
  )
}

function MarkdownParagraph({ children, node }: ComponentPropsWithoutRef<"p"> & ExtraProps) {
  const actions = useContext(MarkdownActionsContext)
  const { storedFiles } = useContext(MarkdownDataContext)
  const files = extractFileOnlyParagraph(node)
  if (!files) return <p>{children}</p>

  return (
    <div className="my-2 flex flex-wrap items-center gap-2" data-attachment-strip="">
      {files.map((file, index) => {
        const matchedFile = storedFiles.find((f) => f.id === file.id)
        const label = file.name || matchedFile?.name || file.id
        const isImg = matchedFile?.kind === "image" || IMAGE_FILENAME_EXT_RE.test(label)
        if (isImg) {
          return (
            <AttachmentStripImage
              key={`${file.id}-${index}`}
              id={file.id}
              name={label}
              sizeBytes={matchedFile?.size}
            />
          )
        }
        return (
          <ContextChip
            key={`${file.id}-${index}`}
            kind="file"
            value={`${file.id}/${label}`}
            label={label}
            sizeBytes={matchedFile?.size}
            className="chat-markdown-file-link"
            href={actions.hasOpenFile ? undefined : `/api/files/${encodeURIComponent(file.id)}`}
            external={!actions.hasOpenFile}
            onClick={actions.hasOpenFile ? () => actions.openFile(file.id, label) : undefined}
          />
        )
      })}
    </div>
  )
}

function MarkdownTable({ children }: ComponentPropsWithoutRef<"table"> & ExtraProps) {
  return (
    <div className="my-[0.65rem] max-w-full overflow-x-auto rounded-lg border border-hairline bg-fill-card tk-scroll">
      <table>{children}</table>
    </div>
  )
}

function MarkdownMentionChip({
  kind,
  value,
  raw,
}: {
  readonly kind: MentionKind
  readonly value: string
  readonly raw?: string
}) {
  const actions = useContext(MarkdownActionsContext)
  const { storedFiles, skills } = useContext(MarkdownDataContext)
  const sessions = useSessions()

  if (kind === "file") {
    const parts = fileParts(value)
    const matchedFile = storedFiles.find((f) => f.id === parts.id)
    const isExplicitWorkspacePath =
      value.startsWith("/") ||
      value.startsWith("./") ||
      value.startsWith("../") ||
      value.startsWith("~/")
    const isStored =
      !isExplicitWorkspacePath &&
      (Boolean(matchedFile) ||
        STORED_FILE_UUID_RE.test(parts.id) ||
        parts.id.startsWith("pending:") ||
        (!value.includes("/") && parseMarkdownFileLink(value) === null))

    if (!isStored) {
      const label = basenameOf(value)
      return (
        <ContextChip
          kind="file"
          value={value}
          label={label}
          tooltip={value}
          onClick={actions.hasOpenFile ? () => actions.openFile(value, label) : undefined}
        />
      )
    }

    const label =
      parts.name !== parts.id
        ? parts.name
        : matchedFile?.name ?? `file-${parts.id.slice(0, 8)}`
    const isImg = matchedFile?.kind === "image" || IMAGE_FILENAME_EXT_RE.test(label)
    const thumbSrc =
      isImg && !parts.id.startsWith("pending:")
        ? `/api/files/${encodeURIComponent(parts.id)}`
        : undefined

    return (
      <ContextChip
        kind="file"
        value={value}
        label={label}
        sizeBytes={matchedFile?.size}
        thumbSrc={thumbSrc}
        href={actions.hasOpenFile ? undefined : `/api/files/${encodeURIComponent(parts.id)}`}
        external={!actions.hasOpenFile}
        onClick={actions.hasOpenFile ? () => actions.openFile(parts.id, label) : undefined}
      />
    )
  }

  if (kind === "channel") {
    const session = sessions.find((s) => s.id === value)
    const label = session ? titleOf(session) : "Deleted chat"
    const gone = !session && sessions.length > 0
    return (
      <ContextChip
        kind="channel"
        value={value}
        label={label}
        gone={gone}
        href={!gone && !actions.hasOpenThread ? threadPath(value) : undefined}
        onClick={!gone && actions.hasOpenThread ? () => actions.openThread(value) : undefined}
      />
    )
  }

  if (kind === "skill") {
    const skill = skills.find((s) => s.name === value)
    if (!skill) {
      return <>{raw ?? `/${value}`}</>
    }
    return (
      <ContextChip
        kind="skill"
        value={value}
        label={value}
        tooltip={skill.description || `/${value}`}
      />
    )
  }

  return <ContextChip kind={kind} value={value} />
}

function MarkdownImage({ src, alt, title }: ComponentPropsWithoutRef<"img"> & ExtraProps) {
  const actions = useContext(MarkdownActionsContext)
  const { storedFiles } = useContext(MarkdownDataContext)
  const raw = typeof src === "string" ? src.trim() : ""

  const contextRef = parseT3ContextHref(raw)
  if (contextRef) {
    const matchedFile = storedFiles.find((f) => f.id === contextRef.id)
    const label = alt?.trim() || title?.trim() || matchedFile?.name || basenameOf(contextRef.id)
    const isImg =
      contextRef.kind === "image" ||
      matchedFile?.kind === "image" ||
      IMAGE_FILENAME_EXT_RE.test(label)
    const isStored = Boolean(matchedFile) || STORED_FILE_UUID_RE.test(contextRef.id)
    const thumbSrc = isImg && isStored ? `/api/files/${encodeURIComponent(contextRef.id)}` : undefined
    return (
      <ContextChip
        kind="file"
        value={isStored ? `${contextRef.id}/${label}` : contextRef.id}
        label={label}
        sizeBytes={matchedFile?.size}
        thumbSrc={thumbSrc}
        className="chat-markdown-file-link"
        href={
          !actions.hasOpenFile && !actions.hasOpenImage && isStored
            ? `/api/files/${encodeURIComponent(contextRef.id)}`
            : undefined
        }
        external={!actions.hasOpenFile && !actions.hasOpenImage && isStored}
        onClick={
          actions.hasOpenImage && thumbSrc
            ? () => actions.openImage(thumbSrc, label)
            : actions.hasOpenFile
              ? () => actions.openFile(contextRef.id, label)
              : undefined
        }
      />
    )
  }

  const kikoFile = KIKO_FILE_HREF.exec(raw)
  const resolved = kikoFile ? `/api/files/${encodeURIComponent(kikoFile[1]!)}` : safeHref(raw)
  if (!resolved) return null
  return (
    <img
      src={resolved}
      alt={alt ?? ""}
      title={title}
      loading="lazy"
      decoding="async"
      data-markdown-image=""
      onClick={
        actions.hasOpenImage
          ? (event) => {
              if ((event.currentTarget as HTMLElement).closest("a")) return
              event.preventDefault()
              event.stopPropagation()
              actions.openImage(resolved, alt ?? title ?? "Image")
            }
          : undefined
      }
      className={cn(
        "my-2 max-h-[30rem] max-w-full rounded-lg object-contain",
        actions.hasOpenImage && "cursor-zoom-in [a_&]:cursor-pointer",
      )}
    />
  )
}

type AlertKind = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION"

const ALERT_META: Record<
  AlertKind,
  { readonly label: string; readonly accent: string; readonly bg: string; readonly icon: typeof InformationCircleIcon }
> = {
  NOTE: {
    label: "Note",
    accent: "border-l-[var(--cds-text-tint-blue)] text-tint-blue",
    bg: "bg-tint-blue",
    icon: InformationCircleIcon,
  },
  TIP: {
    label: "Tip",
    accent: "border-l-[var(--cds-text-tint-green)] text-tint-green",
    bg: "bg-tint-green",
    icon: BulbIcon,
  },
  IMPORTANT: {
    label: "Important",
    accent: "border-l-[var(--cds-text-tint-violet)] text-tint-violet",
    bg: "bg-tint-violet",
    icon: AlertCircleIcon,
  },
  WARNING: {
    label: "Warning",
    accent: "border-l-[var(--cds-text-tint-yellow)] text-tint-yellow",
    bg: "bg-tint-yellow",
    icon: Alert02Icon,
  },
  CAUTION: {
    label: "Caution",
    accent: "border-l-[var(--cds-text-tint-red)] text-tint-red",
    bg: "bg-tint-red",
    icon: AlertDiamondIcon,
  },
}

const ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i

function extractNodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(extractNodeText).join("")
  if (node && typeof node === "object" && "props" in node) {
    return extractNodeText((node as { props?: { children?: ReactNode } }).props?.children)
  }
  return ""
}

function slugifyHeading(children: ReactNode): string | undefined {
  const raw = extractNodeText(children)
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
  return raw || undefined
}

function stripAlertMarker(children: ReactNode): { readonly kind: AlertKind | null; readonly body: ReactNode } {
  const items = Children.toArray(children)
  for (let i = 0; i < items.length; i++) {
    const child = items[i]
    if (typeof child === "string" && !child.trim()) continue
    if (child && typeof child === "object" && "props" in child) {
      const el = child as { type?: unknown; props?: { children?: ReactNode } }
      const inner = Children.toArray(el.props?.children)
      const first = inner[0]
      if (typeof first === "string") {
        const match = ALERT_MARKER_RE.exec(first)
        if (match) {
          const kind = match[1]!.toUpperCase() as AlertKind
          const restFirst = first.slice(match[0].length)
          const nextInner = restFirst ? [restFirst, ...inner.slice(1)] : inner.slice(1)
          const nextFirst =
            nextInner.length > 0 ? <p key={`alert-p-${i}`}>{nextInner}</p> : null
          return {
            kind,
            body: [...items.slice(0, i), ...(nextFirst ? [nextFirst] : []), ...items.slice(i + 1)],
          }
        }
      }
    }
    break
  }
  return { kind: null, body: children }
}

function MarkdownBlockquote({ children }: ComponentPropsWithoutRef<"blockquote"> & ExtraProps) {
  const { kind, body } = stripAlertMarker(children)
  if (!kind) return <blockquote>{children}</blockquote>
  const meta = ALERT_META[kind]
  const Icon = meta.icon
  return (
    <aside
      data-callout={kind.toLowerCase()}
      className={cn(
        "my-3 rounded-lg border-l-[3px] px-3.5 py-2.5 text-body text-primary [&>p:first-of-type]:mt-0 [&>p:last-of-type]:mb-0",
        meta.accent,
        meta.bg,
      )}
    >
      <div className="mb-1 flex items-center gap-1.5 text-footnote font-medium">
        <AppIcon icon={Icon} className="size-3.5 shrink-0" />
        <span>{meta.label}</span>
      </div>
      <div className="text-primary">{body}</div>
    </aside>
  )
}

/** Opens a diagram in the shared viewer using inline SVG DOM (preserving Yuki tones & Allo font) plus a styled export URL. */
function expandDiagram(payload: {
  readonly src: string
  readonly svgMarkup: string
  readonly svgClassName: string
  readonly svgSize: { readonly width: number; readonly height: number }
}) {
  if (isLightboxOpen()) return
  openLightbox(
    [
      {
        id: `mermaid-${payload.src}`,
        name: "Mermaid diagram.svg",
        src: payload.src,
        mime: "image/svg+xml",
        svgMarkup: payload.svgMarkup,
        svgClassName: payload.svgClassName,
        svgSize: payload.svgSize,
      },
    ],
    0,
  )
}

/** Whether the block a component renders in is still being written: read through context, so the same component
 * functions serve both states and nothing remounts when a block closes. */
const StreamingBlock = createContext<{ readonly streaming: boolean; readonly text: string }>({ streaming: false, text: "" })

function selectBlockRenderer(
  entries: readonly TockSlotEntryDescriptor[],
  language: string,
  crashed: ReadonlyMap<string, string>,
): TockSlotEntryDescriptor | undefined {
  const target = language.trim().toLowerCase()
  let wildcard: TockSlotEntryDescriptor | undefined
  for (const entry of entries) {
    if (crashed.has(entry.packageId) || !entry.component || !entry.sdk) continue
    const single = entry.config.language
    const list = entry.config.languages
    const hasSingle = typeof single === "string" && single.trim().length > 0
    const hasList = Array.isArray(list)
    if (!hasSingle && !hasList) {
      wildcard ??= entry
      continue
    }
    if (hasSingle) {
      const normalized = single.trim().toLowerCase()
      if (normalized === target) return entry
      if (normalized === "*") wildcard ??= entry
    }
    if (hasList) {
      for (const item of list) {
        if (typeof item !== "string") continue
        const normalized = item.trim().toLowerCase()
        if (normalized === target) return entry
        if (normalized === "*") wildcard ??= entry
      }
    }
  }
  return wildcard
}

function BlockRendererEntryView({
  entry,
  props,
  defaultContent,
}: {
  readonly entry: TockSlotEntryDescriptor
  readonly props: Readonly<Record<string, unknown>>
  readonly defaultContent: ReactNode
}): ReactNode {
  if (entry.component && entry.sdk) {
    const ComponentFn = entry.component as React.ComponentType<{
      readonly sdk: NonNullable<TockSlotEntryDescriptor["sdk"]>
      readonly slot: TockSlotEntryDescriptor["slot"]
      readonly props: Readonly<Record<string, unknown>>
      readonly defaultContent: ReactNode
    }>
    return (
      <ComponentFn
        sdk={entry.sdk}
        slot={entry.slot}
        props={props}
        defaultContent={defaultContent}
      />
    )
  }
  return defaultContent
}

function CustomBlockRenderer({
  entries,
  language,
  code,
  isStreaming,
  fallback,
}: {
  readonly entries: readonly TockSlotEntryDescriptor[]
  readonly language: string
  readonly code: string
  readonly isStreaming: boolean
  readonly fallback: ReactNode
}): ReactNode {
  const { crashed } = usePackageSlotSnapshot()
  const matched = selectBlockRenderer(entries, language, crashed)
  if (!matched) return fallback
  const resetKey = `${matched.packageId}@${matched.version}:${matched.exportName}`
  return (
    <PackageErrorBoundary
      packageId={matched.packageId}
      slot="message.blockRenderer"
      resetKey={resetKey}
      fallback={fallback}
    >
      <BlockRendererEntryView
        key={resetKey}
        entry={matched}
        props={{ language, code, isStreaming }}
        defaultContent={fallback}
      />
    </PackageErrorBoundary>
  )
}

function makeMarkdownComponents(): Components {
  return {
    a: MarkdownAnchor,
    p: MarkdownParagraph,
    blockquote: MarkdownBlockquote,
    h1({ children }) {
      return <h1 id={slugifyHeading(children)}>{children}</h1>
    },
    h2({ children }) {
      return <h2 id={slugifyHeading(children)}>{children}</h2>
    },
    h3({ children }) {
      return <h3 id={slugifyHeading(children)}>{children}</h3>
    },
    h4({ children }) {
      return <h4 id={slugifyHeading(children)}>{children}</h4>
    },
    table: MarkdownTable,
    img: MarkdownImage,
    pre: function MarkdownPre({ node, children }) {
      const blockRenderers = useAdditiveSlotEntries("message.blockRenderer")
      const block = useContext(StreamingBlock)
      const isStreaming = block.streaming
      const extracted = extractCodeElement(node)
      if (!extracted) return <pre>{children}</pre>
      if (extracted.language?.toLowerCase() === "mermaid") {
        const highlightedCode = <MarkdownCodeBody code={extracted.code} language="mermaid" isStreaming={isStreaming} />
        const fenceStreaming = isStreaming && !isClosedCodeFence(node, block.text, extracted.code)
        return (
          <Suspense fallback={<MarkdownCodeBlock code={extracted.code} language="mermaid" title={extracted.title} isStreaming={fenceStreaming} />}>
            <LazyMarkdownMermaidCodeBlock code={extracted.code} fenceTitle={extracted.title} isStreaming={fenceStreaming} onExpand={expandDiagram}>
              {highlightedCode}
            </LazyMarkdownMermaidCodeBlock>
          </Suspense>
        )
      }
      const defaultCodeBlock = (
        <MarkdownCodeBlock
          code={extracted.code}
          language={extracted.language}
          title={extracted.title}
          isStreaming={isStreaming}
        />
      )
      if (blockRenderers.length === 0) return defaultCodeBlock
      return (
        <CustomBlockRenderer
          entries={blockRenderers}
          language={extracted.language}
          code={extracted.code}
          isStreaming={isStreaming}
          fallback={defaultCodeBlock}
        />
      )
    },
    code({ children, className }) {
      return <code className={className}>{children}</code>
    },
    span(props: ComponentPropsWithoutRef<"span"> & ExtraProps) {
      const data = props as Record<string, unknown>
      const mentionKind = data["data-tk-mention-kind"]
      const mentionValue = data["data-tk-mention-value"]
      const mentionRaw = data["data-tk-mention-raw"]
      if (typeof mentionKind === "string" && typeof mentionValue === "string") {
        return (
          <MarkdownMentionChip
            kind={mentionKind as MentionKind}
            value={mentionValue}
            raw={typeof mentionRaw === "string" ? mentionRaw : undefined}
          />
        )
      }
      const { node: _node, ...rest } = props
      return <span {...rest} />
    },
  }
}

const COMPONENTS = makeMarkdownComponents()

/**
 * One block of a reply. While it is the block still being written (`streaming`) it only ever receives whole units
 * (useWholeUnits), so it parses once per unit, and each unit is its own span that fades in once (index.css .tk-unit).
 * The same component renders it settled, so a block that closes, or a reply that ends, changes props and never
 * remounts: a diagram or a code block inside keeps its place and state.
 */
const MarkdownBlock = memo(function MarkdownBlock({
  content,
  streaming,
  lineBreaks,
}: {
  readonly content: string
  readonly streaming: boolean
  readonly lineBreaks?: boolean
}) {
  const source = useMemo(() => escapeCurrency(content), [content])
  const katex = useKatexPlugin(source)
  // Track whether this block ever streamed so a 1-sentence block keeps its .tk-unit spans when settling
  // instead of tearing down spans mid-blur-fade, while settled history renders plain without overhead.
  const everStreamedRef = useRef(streaming)
  if (streaming) everStreamedRef.current = true
  const [units, setUnits] = useState<Units>(() => {
    if (!streaming) return { source, ends: [source.length], order: [0] }
    const initial = [...unitEndsAfter(source, 0), source.length]
    return { source, ends: initial, order: initial.map((_, index) => index) }
  })
  let current = units
  if (units.source !== source) {
    const appended = source.startsWith(units.source)
    const added = appended ? [...unitEndsAfter(source, units.source.length), source.length] : [source.length]
    current = appended
      ? { source, ends: [...units.ends, ...added], order: [...units.order, ...added.map((_, index) => index)] }
      : { source, ends: [source.length], order: [0] }
    setUnits(current)
  }
  const unitized = everStreamedRef.current || current.ends.length > 1
  const plugins = useMemo(
    () => rehypePlugins(katex, lineBreaks, unitized ? current : null),
    [katex, lineBreaks, unitized, current],
  )
  const block = useMemo(() => ({ streaming, text: content }), [streaming, content])
  return (
    <StreamingBlock value={block}>
      <Markdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={plugins} components={COMPONENTS} urlTransform={kikoUrlTransform}>
        {source}
      </Markdown>
    </StreamingBlock>
  )
})

function OpenUIFallbackCard({ code, isStreaming }: { readonly code: string; readonly isStreaming: boolean }) {
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="my-2 overflow-hidden rounded-card border border-hairline bg-fill-card">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-start text-footnote font-medium text-primary transition-colors duration-snap hover:bg-fill-card-hover"
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <AppIcon icon={SparklesIcon} className="size-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate">{isStreaming ? "Generating interactive visual…" : "Interactive visual"}</span>
        </span>
        {expanded ? (
          <AppIcon icon={ArrowDown01Icon} className="size-3.5 shrink-0 text-secondary" aria-hidden="true" />
        ) : (
          <AppIcon icon={ArrowRight01Icon} className="size-3.5 shrink-0 text-secondary" aria-hidden="true" />
        )}
      </button>
      {expanded ? (
        <div className="border-t border-hairline px-2 pb-1">
          <MarkdownCodeBlock code={code} language="openui" isStreaming={isStreaming} className="my-1.5" />
        </div>
      ) : null}
    </div>
  )
}

function BreakoutSlot({
  streaming,
  single,
  animate = true,
  children,
}: {
  readonly streaming: boolean
  readonly single: boolean
  readonly animate?: boolean
  readonly children: ReactNode
}) {
  const everStreamedRef = useRef(streaming)
  if (streaming) everStreamedRef.current = true
  return (
    <div className={cn(animate && everStreamedRef.current && "tk-viz-in", !single && "my-2")}>
      {children}
    </div>
  )
}

function ProseSegment({
  text,
  isStreaming,
  lineBreaks,
}: {
  readonly text: string
  readonly isStreaming: boolean
  readonly lineBreaks?: boolean
}) {
  const blocks = useMemo(() => createIncrementalBlockSplitter().push(text), [text])
  return blocks.map((block, index) => (
    <MarkdownBlock key={index} content={block} streaming={isStreaming && index === blocks.length - 1} lineBreaks={lineBreaks} />
  ))
}

export function ChatMarkdown({
  text,
  isStreaming = false,
  side = "agent",
  className,
  lineBreaks = false,
  onSend,
  onOpenFile,
  onOpenThread,
  onOpenImage,
  renderOpenUI,
  renderVisual,
  renderFlowchart,
}: ChatMarkdownProps) {
  const callbacksRef = useRef({ onOpenFile, onOpenThread, onOpenImage, onSend })
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- publishes the latest callbacks to the ref that memoized markdown renderers call
  useLayoutEffect(() => {
    callbacksRef.current = { onOpenFile, onOpenThread, onOpenImage, onSend }
  })

  const hasOpenFile = Boolean(onOpenFile)
  const hasOpenThread = Boolean(onOpenThread)
  const hasOpenImage = Boolean(onOpenImage)
  const actions = useMemo<MarkdownActionsContextValue>(
    () => ({
      hasOpenFile,
      hasOpenThread,
      hasOpenImage,
      openFile: (fileId, label) => callbacksRef.current.onOpenFile?.(fileId, label),
      openThread: (threadId) => callbacksRef.current.onOpenThread?.(threadId),
      openImage: (src, alt) => callbacksRef.current.onOpenImage?.(src, alt),
    }),
    [hasOpenFile, hasOpenThread, hasOpenImage],
  )

  const segments = useMemo(() => splitOpenUISegments(text, isStreaming), [text, isStreaming])

  if (segments.length === 0) return null

  const isSingleBreakout = segments.length === 1 && segments[0]!.kind !== "prose"

  let openUICount = 0
  let visualCount = 0
  let flowchartCount = 0
  let mermaidCount = 0
  let excalidrawCount = 0

  return (
    <MarkdownDataProvider>
      <MarkdownActionsContext value={actions}>
        <div
          className={cn(
            "chat-markdown w-full min-w-0 [overflow-wrap:anywhere] [word-break:break-word] text-body text-primary",
            side === "me" && "user-message-markdown",
            className,
          )}
          data-side={side}
          data-streaming={isStreaming ? "" : undefined}
        >
          {segments.map((segment, index) => {
            if (segment.kind === "flowchart") {
              const flowIndex = flowchartCount++
              const fenceTitle = extractFenceTitle(segment.meta)
              return (
                <BreakoutSlot key={`flowchart-${flowIndex}`} streaming={segment.open} single={isSingleBreakout}>
                  {renderFlowchart ? (
                    renderFlowchart(segment.code, segment.open, flowIndex)
                  ) : (
                    <Suspense
                      fallback={
                        <div className="py-3">
                          <div className="tk-diagram-rule" data-streaming="true" />
                        </div>
                      }
                    >
                      <LazyStreamingFlowchart
                        code={segment.code}
                        fenceTitle={fenceTitle}
                        isStreaming={segment.open}
                        onSend={onSend}
                        onOpenFile={onOpenFile}
                      />
                    </Suspense>
                  )}
                </BreakoutSlot>
              )
            }

            if (segment.kind === "mermaid") {
              const diagramIndex = mermaidCount++
              const fenceTitle = extractFenceTitle(segment.meta)
              const highlightedCode = (
                <MarkdownCodeBody code={segment.code} language="mermaid" isStreaming={segment.open} />
              )
              return (
                <BreakoutSlot key={`mermaid-${diagramIndex}`} streaming={segment.open} single={isSingleBreakout}>
                  <Suspense
                    fallback={
                      <MarkdownCodeBlock
                        code={segment.code}
                        language="mermaid"
                        title={fenceTitle}
                        isStreaming={segment.open}
                      />
                    }
                  >
                    <LazyMarkdownMermaidCodeBlock
                      code={segment.code}
                      fenceTitle={fenceTitle}
                      isStreaming={segment.open}
                      onExpand={expandDiagram}
                      standalone
                    >
                      {highlightedCode}
                    </LazyMarkdownMermaidCodeBlock>
                  </Suspense>
                </BreakoutSlot>
              )
            }

            if (segment.kind === "excalidraw") {
              const sceneIndex = excalidrawCount++
              const fenceTitle = extractFenceTitle(segment.meta)
              return (
                <BreakoutSlot key={`excalidraw-${sceneIndex}`} streaming={segment.open} single={isSingleBreakout}>
                  <Suspense
                    fallback={
                      <div className="py-3">
                        <div className="tk-diagram-rule" data-streaming="true" />
                      </div>
                    }
                  >
                    <LazyInlineExcalidrawBlock
                      code={segment.code}
                      title={fenceTitle}
                      isStreaming={segment.open}
                    />
                  </Suspense>
                </BreakoutSlot>
              )
            }

            if (segment.kind === "visual") {
              const visualIndex = visualCount++
              return (
                <BreakoutSlot
                  key={`visual-${visualIndex}`}
                  streaming={segment.open}
                  single={isSingleBreakout}
                  animate={!renderVisual}
                >
                  {renderVisual ? (
                    renderVisual(segment.code, segment.open, visualIndex, segment.lang)
                  ) : (
                    <OpenUIFallbackCard code={segment.code} isStreaming={segment.open} />
                  )}
                </BreakoutSlot>
              )
            }

            if (segment.kind === "openui") {
              const openUIIndex = openUICount++
              return (
                <BreakoutSlot
                  key={`openui-${openUIIndex}`}
                  streaming={segment.open}
                  single={isSingleBreakout}
                  animate={!renderOpenUI && !renderVisual}
                >
                  {renderOpenUI ? (
                    renderOpenUI(segment.code, segment.open, openUIIndex)
                  ) : renderVisual ? (
                    renderVisual(segment.code, segment.open, openUIIndex, "openui")
                  ) : (
                    <OpenUIFallbackCard code={segment.code} isStreaming={segment.open} />
                  )}
                </BreakoutSlot>
              )
            }

            const segmentStreaming = isStreaming && side !== "me" && index === segments.length - 1
            return (
              <ProseSegment
                key={`prose-${index}`}
                text={segment.text}
                isStreaming={segmentStreaming}
                lineBreaks={lineBreaks}
              />
            )
          })}
        </div>
      </MarkdownActionsContext>
    </MarkdownDataProvider>
  )
}
