import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type FormEvent,
} from "react"
import { useStableCallback } from "~/hooks/useStableCallback"
import { useThreadPendingApprovals, useThreadPendingQuestions } from "~/state/thread-timeline"
import { createPortal } from "react-dom"
import { useNavigate } from "@tanstack/react-router"
import type { Editor, JSONContent } from "@tiptap/core"
import {
  clipboardHtmlImageContent,
  imagesToAttachBesidePastedText,
  shouldHandleComposerAttachmentPaste,
} from "@kiko/client/chat/composerAttachmentFiles"
import {
  buildComposerPromptHistoryEntries,
  stepComposerPromptHistory,
  type ComposerPromptHistoryEntry,
  type ComposerPromptHistoryMessage,
  type ComposerPromptHistoryPosition,
} from "@kiko/client/chat/composerPromptHistory"
import { getComposerPromptLengthValidationMessage } from "@kiko/client/chat/composerSubmission"
import { loadStash, pushStash, removeStash, type PromptStashEntry } from "@kiko/client/chat/promptStash"
import {
  pasteTextToFocusComposer,
  shouldRedirectInputToComposer,
  shouldTypeToFocusComposer,
} from "@kiko/client/timeline/composerFocusRedirect"
import { getTimelinePageScrollKey } from "@kiko/client/timeline/pageScrollController"
import {
  KIKO_API,
  fileParts,
  MAIN_THREAD_ID,
  parseMentions,
  type EntryRecord,
  type MentionKind,
} from "@kiko/protocol"
import {
  Add01Icon,
  AlertCircleIcon,
  ArrowUp02Icon,
  AtIcon,
  Attachment01Icon,
  File02Icon,
  Image01Icon,
  StopIcon,
  WifiOff01Icon,
} from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { ApprovalDock } from "~/chat/cards/ApprovalDock"
import { ComposerPendingUserInputPanel, PendingQuestionPrimaryActions, usePendingQuestionController, type PendingQuestionPrimaryActionsState } from "~/chat/cards/ComposerPendingUserInputPanel"
import { SubagentWaitingBar } from "~/chat/cards/SubagentWaitingBar"
import { registerComposerMentionInserter } from "~/components/files/fileTreeDragMention"
import { openLightbox, type LightboxItem } from "~/chat/lightbox-state"
import {
  clearQuote,
  excerpt,
  focusComposer,
  authorOf,
  quoteFor,
  scrollToQuotedMessage,
  useQuote,
  withQuote,
} from "~/chat/quote"
import {
  ComposerAttachmentTray,
  formatCompactAttachmentSize,
} from "~/components/chat/ComposerAttachmentStrip"
import {
  ComposerCommandMenu,
  type ComposerCommandItem,
  type ComposerMenuController,
  type ComposerTriggerMatch,
} from "~/components/chat/ComposerCommandMenu"
import { ComposerModelPicker } from "~/components/chat/ComposerModelPicker"
import { ComposerStash } from "~/components/chat/ComposerStash"
import {
  ComposerBannerAttachment,
  ComposerBannerDock,
  ComposerNotice,
  ComposerReplyBanner,
} from "~/components/chat/composer-banner"
import { usePierreIcons } from "~/components/chat/PierreEntryIcon"
import { Button } from "~/components/ui/button"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "~/components/ui/menu"
import { behavior } from "~/lib/behavior"
import { idb } from "~/lib/idb"
import { isChunkLoadError, reloadOnceForChunkLoadError } from "~/lib/chunkReloadGuard"
import { limits } from "~/lib/limits"
import { reconnectNow } from "~/backend/calls"
import { openSignIn, refreshBackend } from "~/backend/actions"
import { useKikoAuth } from "~/backend/auth-react"
import { reportAndNull } from "~/lib/expected"
import { isConnected, phaseCopy, type BackendPlace } from "~/backend/connection-model"
import { createEdgeChatWarmer } from "~/backend/edge-chat-warm"
import { toast } from "~/components/ui/toast"
import { updateBackend } from "~/lib/cloudflare-onboarding"
import { updateApp } from "~/lib/update-app"
import { STATUS_LABEL, statusOf } from "~/lib/status"
import { cn } from "~/lib/utils"
import {
  abortThread,
  sendMessage,
  stopAllSubagents,
  stopSubagent,
  titleOf,
  useAppStore,
  useConnection,
  useSessionById,
  useSessions,
  useSubagentByChildThread,
  useThreadRunActive,
  useThreadSubagents,
} from "~/state/app-store"
import {
  type PluginRecord,
  usePluginsQuery,
  useSkillsQuery,
  useStoredFilesQuery,
  useWorkspaceTreeDataQuery,
} from "~/state/queries"
import {
  exceedsPastedTextByteThreshold,
  extension,
  getAttachmentsForSession,
  isImage,
  nextPastedTextFileName,
  useAttachmentItems,
  withFiles,
  type AddFilesOptions,
  type Attachment,
  type AttachmentSnapshot,
  type AttachmentsStore,
} from "./attachments"
import type { MentionAttrs } from "./editor-kit"
import {
  revokeExpandedImagePreview,
  type ExpandedImagePreview,
} from "./ExpandedImagePreview"
import {
  APPS,
  GROUP_NAMES,
  HELPERS,
  rememberFileSize,
  upgradePendingPierreChips,
  viewOf,
} from "./mention"
import { editorAdapter, PROGRAM_EDIT, type EditorAdapter } from "./mention-input"
import { QueueStrip } from "./QueueStrip"
import { AdditiveSlot } from "~/packages/SlotOutlet"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { NO_ITEMS } from "~/lib/no-items"

const LazyScriptApprovalDock = lazy(() =>
  import("~/chat/cards/ScriptApprovalDock").then((m) => ({ default: m.ScriptApprovalDock })),
)

type Kit = typeof import("./editor-kit")

interface LightboxEditResult {
  readonly src: string
  readonly file: File
  readonly ownsSrc?: boolean
}

interface LightboxEditSpec {
  readonly file: File
  readonly name: string
  readonly mimeType: string
  readonly save: (file: File) => LightboxEditResult | null | void | Promise<LightboxEditResult | null | void>
}

type EditableLightboxItem = LightboxItem & {
  readonly edit?: LightboxEditSpec
}

type QueueSendStyle = CSSProperties & {
  "--q": string
}

const UNDO_REMOVE_MS = 5_000

function isPasteAsTextKey(event: KeyboardEvent): boolean {
  const key = event.key.toLowerCase()
  const isV = /^[a-z]$/.test(key) ? key === "v" : event.code === "KeyV"
  return isV && event.shiftKey && !event.altKey && (event.metaKey || event.ctrlKey)
}

const isMacPlatform = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)

const C = behavior.composer
const messageCount = (n: number) => `${n} ${n === 1 ? "message" : "messages"}`

const OVERLAY_SELECTORS = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="lightbox"]',
  '[data-slot="menu-content"]',
  '[data-slot="popover-content"]',
  '[data-slot="dialog-content"]',
  '[data-slot="dialog-popup"]',
  '[data-slot="select-content"]',
  "[data-composer-suggestions]",
].join(", ")

const overlayOpen = () => typeof document !== "undefined" && document.querySelector(OVERLAY_SELECTORS) !== null

const pressable = (el: Element | null) =>
  el instanceof HTMLElement &&
  (el.tagName === "BUTTON" ||
    el.tagName === "A" ||
    el.getAttribute("role") === "button" ||
    el.getAttribute("role") === "link")

/**
 * The draft's rich text, in t3code's values: marks, code, lists, quotes, links, headings, rules and task lists, and long
 * unbroken input that wraps inside the field instead of running under Send.
 */
const inputRich =
  "composer-tiptap min-h-7 ps-0 py-[calc((--spacing(7)-1lh)/2)] text-base pointer-fine:text-body text-primary caret-[var(--yk-caret)] whitespace-pre-wrap outline-none [&_p]:m-0 [&_p+p]:mt-[0.65rem] [&_p.is-editor-empty:first-child]:relative [&_p.is-editor-empty:first-child]:before:pointer-events-none [&_p.is-editor-empty:first-child]:before:absolute [&_p.is-editor-empty:first-child]:before:inset-x-0 [&_p.is-editor-empty:first-child]:before:truncate [&_p.is-editor-empty:first-child]:before:text-muted [&_p.is-editor-empty:first-child]:before:content-[attr(data-placeholder)] min-w-0 wrap-anywhere break-words [&_strong]:font-semibold [&_code]:rounded-sm [&_code]:bg-fill-secondary [&_code]:px-1 [&_code]:font-mono [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_ol]:m-0 [&_ol]:list-decimal [&_ol]:ps-5 [&_ul]:m-0 [&_ul]:list-disc [&_ul]:ps-5 [&_li_p]:m-0 [&_blockquote]:m-0 [&_blockquote]:ps-2.5 [&_blockquote]:text-primary [&_blockquote]:shadow-[inset_2px_0_0_var(--cds-fill-secondary)] [&_a]:text-primary [&_a]:underline [&_a]:decoration-(--cds-text-accent) [&_a]:decoration-dotted [&_a]:underline-offset-[3px] [&_:is(h1,h2,h3)]:m-0 [&_:is(h1,h2,h3)]:text-body [&_:is(h1,h2,h3)]:leading-(--text-body--line-height) [&_:is(h1,h2,h3)]:font-semibold [&_:is(h1,h2,h3)]:tracking-(--text-body--letter-spacing) [&_hr]:my-2 [&_hr]:h-px [&_hr]:border-0 [&_hr]:bg-fill-secondary [&_hr.ProseMirror-selectednode]:bg-fill-accent [&_ul[data-type=taskList]]:list-none [&_ul[data-type=taskList]]:ps-0 [&_li[data-checked]]:flex [&_li[data-checked]]:items-start [&_li[data-checked]]:gap-1.5 [&_li[data-checked]>label]:grid [&_li[data-checked]>label]:h-[calc(20/15*1em)] [&_li[data-checked]>label]:flex-none [&_li[data-checked]>label]:place-items-center [&_li[data-checked]>label_input]:m-0 [&_li[data-checked]>label_input]:accent-(--cds-fill-accent) [&_li[data-checked]>div]:min-w-0 [&_li[data-checked]>div]:flex-1 [&_li[data-checked=true]>div]:text-secondary [&_li[data-checked=true]>div]:line-through [&_[data-composer-chip-selected=true]]:relative [&_[data-composer-chip-selected=true]]:bg-context-chip [&_[data-composer-chip-selected=true]]:after:pointer-events-none [&_[data-composer-chip-selected=true]]:after:absolute [&_[data-composer-chip-selected=true]]:after:inset-0 [&_[data-composer-chip-selected=true]]:after:rounded-sm [&_[data-composer-chip-selected=true]]:after:bg-[Highlight] [&_[data-composer-chip-selected=true]]:after:opacity-30 [&_[data-composer-chip-selected=true]]:after:content-['']"

function expandPluginSlashCommand(body: string, plugins: readonly PluginRecord[]): string {
  const match = body.match(/^\/([^\s/]+)(?:\s+([\s\S]*))?$/)
  if (!match) return body
  const cmdName = match[1]!.toLowerCase()
  const args = (match[2] ?? "").trim()
  for (const plugin of plugins) {
    if (!plugin.enabled || !plugin.commands?.length) continue
    const cmd = plugin.commands.find(
      (entry) => entry.name.replace(/^\/+/, "").toLowerCase() === cmdName,
    )
    if (!cmd) continue
    const rawBody = cmd.bodyMd?.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/, "").trim()
    if (!rawBody) return body
    const expanded = rawBody.includes("$ARGUMENTS")
      ? rawBody.replace(/\$ARGUMENTS/g, args).trim()
      : args
        ? `${rawBody}\n\n${args}`
        : rawBody
    const normalized = cmd.name.replace(/^\/+/, "")
    return `/${normalized}${args ? ` ${args}` : ""}\n\n${expanded}`
  }
  return body
}

/** Each chat's draft as document JSON, newest last (evicted drafts stay in IndexedDB). */
const drafts = new Map<string, JSONContent>()
const DRAFTS_KEPT = 32
const keepDraft = (key: string, json: JSONContent) => {
  drafts.delete(key)
  drafts.set(key, json)
  for (const oldest of drafts.keys()) {
    if (drafts.size <= DRAFTS_KEPT) break
    drafts.delete(oldest)
  }
}

const PENDING_REF = "pending:"
const isPendingChip = (node: JSONContent) =>
  node.type === "mention" &&
  node.attrs?.kind === "file" &&
  typeof node.attrs.value === "string" &&
  node.attrs.value.startsWith(PENDING_REF)

/** A draft as it is stored: a chip for an upload still in flight names nothing a later session can resolve, so it is left out. */
export const storableDraft = (node: JSONContent): JSONContent =>
  node.content ? { ...node, content: node.content.filter((child) => !isPendingChip(child)).map(storableDraft) } : node

/** Text as the document it was typed as: a blank line starts a paragraph and a single newline is a line break. */
export const sourceContent = (value: string): JSONContent[] =>
  value
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((block) => ({
      type: "paragraph",
      content: block
        .split("\n")
        .flatMap((line, index) => [...(index > 0 ? [{ type: "hardBreak" }] : []), ...(line ? [{ type: "text", text: line }] : [])]),
    }))

const STRUCTURED_HTML = /<(table|h[1-6]|ul|ol|blockquote|pre|hr)[\s>]/i
const MARKDOWN =
  /(^|\n)(#{1,6} |[-*+] |\d+\. |> |```|---)|~~[^~\n]+~~|\*\*[^*\n]+\*\*|(^|\s)_[^_\n]+_(\s|$)|`[^`\n]+`|\[[^\]\n]+\]\([^)\s]+\)/
const TABLE_ROW = /^\s*\|.*\|\s*$/
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/
const hasTable = (markdown: string) =>
  markdown.split("\n").some((line, index, lines) => TABLE_ROW.test(line) && TABLE_RULE.test(lines[index + 1] ?? ""))

/** Extract recallable user prompts from committed transcript entries (oldest first). */
export function extractSentPromptHistory(entries: readonly EntryRecord[]): ComposerPromptHistoryEntry[] {
  const messages: ComposerPromptHistoryMessage[] = []
  for (const entry of entries) {
    for (const [index, message] of (entry.model ?? []).entries()) {
      if (message.role !== "user") continue
      const rawText =
        typeof message.content === "string"
          ? message.content
          : message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
      messages.push({
        id: `${entry.id}:${index}`,
        role: message.role,
        text: rawText,
      })
    }
  }
  return buildComposerPromptHistoryEntries(messages)
}

const COMPOSER_MENTION_DRAG_TYPE = "application/x-t3code-composer-mention"
const KIKO_TREE_DRAG_TYPE = "application/x-kiko-tree-item"

interface TreeDragItemPayload {
  readonly source: "workspace" | "file"
  readonly kind: "file" | "directory"
  readonly path?: string
  readonly fileId?: string
  readonly name: string
  readonly mime?: string
  readonly size?: number
}

interface TreeDragPayload {
  readonly items: readonly TreeDragItemPayload[]
}

function hasTreeMention(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false
  const types = Array.from(dataTransfer.types)
  return types.includes(KIKO_TREE_DRAG_TYPE) || types.includes(COMPOSER_MENTION_DRAG_TYPE)
}

function treeBasename(value: string): string {
  const trimmed = value.replace(/\/+$/, "")
  const slash = trimmed.lastIndexOf("/")
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

const decodeDragJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

function parseTreeDragPayload(dataTransfer: DataTransfer | null | undefined): TreeDragItemPayload[] {
  if (!dataTransfer) return []
  const rawJson = dataTransfer.getData(KIKO_TREE_DRAG_TYPE)
  if (rawJson) {
    const parsed = Option.getOrUndefined(decodeDragJson(rawJson)) as Partial<TreeDragPayload> | null | undefined
    if (parsed && Array.isArray(parsed.items)) {
      const valid: TreeDragItemPayload[] = []
      for (const item of parsed.items) {
        if (
          item &&
          (item.source === "workspace" || item.source === "file") &&
          (item.kind === "file" || item.kind === "directory") &&
          typeof item.name === "string" &&
          item.name.length > 0
        ) {
          valid.push(item)
        }
      }
      if (valid.length > 0) return valid
    }
  }
  const rawMentions = dataTransfer.getData(COMPOSER_MENTION_DRAG_TYPE)
  if (!rawMentions) return []
  const out: TreeDragItemPayload[] = []
  for (const mention of parseMentions(rawMentions)) {
    if (mention.kind === "folder") {
      out.push({
        source: "workspace",
        kind: "directory",
        path: mention.value,
        name: treeBasename(mention.value),
      })
    } else if (mention.kind === "file") {
      if (mention.value.startsWith("/")) {
        out.push({
          source: "workspace",
          kind: "file",
          path: mention.value,
          name: treeBasename(mention.value),
        })
      } else {
        const { id, name } = fileParts(mention.value)
        out.push({
          source: "file",
          kind: "file",
          fileId: id,
          name,
        })
      }
    }
  }
  return out
}

/**
 * Full-pane native HTML5 drag-and-drop bound directly to `#main`, matching apps/web/src/chat/thread.tsx:100-126.
 * Dropping OS files anywhere on the chat pane attaches them immediately; dragging items from the `@pierre/trees`
 * file tree inserts mention chips without triggering the full-pane OS upload overlay.
 */
function useMainPaneFileDrop(
  onDropFiles: (files: File[]) => void,
  onDropTreeMentions: (items: readonly TreeDragItemPayload[]) => void,
) {
  const [dragging, setDragging] = useState(false)
  const [draggingMention, setDraggingMention] = useState(false)
  const [mainEl, setMainEl] = useState<HTMLElement | null>(null)
  const dropFiles = useEffectEvent(onDropFiles)
  const dropMentions = useEffectEvent(onDropTreeMentions)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- file and mention drag listeners on the #main pane while the composer is mounted
  useEffect(() => {
    const el = document.getElementById("main")
    setMainEl(el)
    if (!el) return

    let fileDepth = 0
    let mentionDepth = 0
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files") ?? false
    const onDragEnter = (e: DragEvent) => {
      if (hasTreeMention(e.dataTransfer)) {
        e.preventDefault()
        e.stopPropagation()
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move"
        mentionDepth += 1
        setDraggingMention(true)
        return
      }
      if (!hasFiles(e)) return
      e.preventDefault()
      fileDepth += 1
      setDragging(true)
    }
    const onDragOver = (e: DragEvent) => {
      if (hasTreeMention(e.dataTransfer)) {
        e.preventDefault()
        e.stopPropagation()
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move"
        return
      }
      if (!hasFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"
    }
    const onDragLeave = (e: DragEvent) => {
      if (hasTreeMention(e.dataTransfer)) {
        mentionDepth -= 1
        if (mentionDepth <= 0) {
          mentionDepth = 0
          setDraggingMention(false)
        }
        return
      }
      if (!hasFiles(e)) return
      fileDepth -= 1
      if (fileDepth <= 0) {
        fileDepth = 0
        setDragging(false)
      }
    }
    const onDrop = (e: DragEvent) => {
      if (hasTreeMention(e.dataTransfer)) {
        e.preventDefault()
        e.stopPropagation()
        mentionDepth = 0
        setDraggingMention(false)
        const items = parseTreeDragPayload(e.dataTransfer)
        if (items.length > 0) dropMentions(items)
        return
      }
      if (!hasFiles(e)) return
      e.preventDefault()
      fileDepth = 0
      setDragging(false)
      const files = [...(e.dataTransfer?.files ?? [])]
      if (files.length > 0) dropFiles(files)
    }
    const onDragEnd = () => {
      fileDepth = 0
      mentionDepth = 0
      setDragging(false)
      setDraggingMention(false)
    }
    // Outside `#main` nothing handles the drag, and the browser's default drop
    // would navigate away from the chat: swallow dragover/drop there.
    const outsideMain = (e: DragEvent) =>
      !(e.target instanceof Node) || !el.contains(e.target)
    const onWindowDragOver = (e: DragEvent) => {
      if (outsideMain(e)) e.preventDefault()
    }
    const onWindowDrop = (e: DragEvent) => {
      if (!outsideMain(e)) return
      e.preventDefault()
      onDragEnd()
    }

    el.addEventListener("dragenter", onDragEnter)
    el.addEventListener("dragover", onDragOver)
    el.addEventListener("dragleave", onDragLeave)
    el.addEventListener("drop", onDrop)
    window.addEventListener("dragover", onWindowDragOver)
    window.addEventListener("drop", onWindowDrop)
    window.addEventListener("dragend", onDragEnd)
    return () => {
      el.removeEventListener("dragenter", onDragEnter)
      el.removeEventListener("dragover", onDragOver)
      el.removeEventListener("dragleave", onDragLeave)
      el.removeEventListener("drop", onDrop)
      window.removeEventListener("dragover", onWindowDragOver)
      window.removeEventListener("drop", onWindowDrop)
      window.removeEventListener("dragend", onDragEnd)
    }
  }, [])

  return { dragging, draggingMention, mainEl }
}

const ConnectionNotice = memo(function ConnectionNotice() {
  const connection = useConnection()
  const auth = useKikoAuth()
  const place: BackendPlace = !auth.enabled ? "this_server" : auth.backend?.kind === "self_hosted" ? "own_server" : "cloudflare"
  const [now, setNow] = useState(() => Date.now())
  const [updating, setUpdating] = useState(false)
  // A backoff shows a live countdown: tick once a second while it lasts.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- a one-second interval drives the reconnect countdown while the connection is in backoff
  useEffect(() => {
    if (connection._tag !== "Backoff") return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [connection])

  const copy = phaseCopy(connection, now, place)
  if (!copy) return null
  const act = () => {
    switch (copy.action?.kind) {
      case "retry":
        return reconnectNow()
      case "refresh_backend":
        return void refreshBackend().then(reconnectNow)
      case "sign_in":
        return void openSignIn().catch(reportAndNull)
      case "update_app":
        setUpdating(true)
        void updateApp()
        return
      case "update":
        setUpdating(true)
        void updateBackend()
          .then(reconnectNow)
          .catch((err: unknown) => toast.error(err instanceof Error ? err.message : "Could not update your backend."))
          .finally(() => setUpdating(false))
        return
      case undefined:
        return
    }
  }

  return (
    <ComposerBannerAttachment>
      <ComposerNotice
        variant={connection._tag === "Blocked" ? "error" : "warning"}
        icon={<AppIcon icon={WifiOff01Icon} className="size-3.5" aria-hidden="true" />}
        title={copy.title}
        description={copy.detail}
        actions={
          copy.action ? (
            <Button type="button" size="xs" variant="ghost" disabled={updating} onClick={act}>
              {updating ? "Updating…" : copy.action.label}
            </Button>
          ) : undefined
        }
      />
    </ComposerBannerAttachment>
  )
})

export const ReplyBar = memo(function ReplyBar({
  sessionId,
  onCancel,
}: {
  readonly sessionId: string
  readonly onCancel: () => void
}) {
  const quote = useQuote(sessionId)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- Escape on window cancels the quoted reply while one is shown
  useEffect(() => {
    if (!quote) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return
      if (
        event.target instanceof Element &&
        event.target.closest("input, textarea, select") &&
        !event.target.closest("[data-composer-wrap]")
      ) {
        return
      }
      if (overlayOpen()) return
      event.preventDefault()
      event.stopPropagation()
      onCancel()
    }
    window.addEventListener("keydown", onKey, { capture: true })
    return () => window.removeEventListener("keydown", onKey, { capture: true })
  }, [quote, onCancel])

  if (!quote) return null

  return (
    <div className="relative z-1 min-w-0 px-1.5 pt-1.5 pb-0.5 [grid-area:reply]">
      <ComposerReplyBanner
        author={quote.author ?? authorOf(quote.ref)}
        excerpt={excerpt(quote.text)}
        onJump={() => scrollToQuotedMessage(quote.ref, sessionId)}
        onDismiss={onCancel}
      />
    </div>
  )
})

const ComposerSubmitActions = memo(function ComposerSubmitActions({
  sessionId,
  blank,
  tooLong,
  held,
  queueProgress,
  pendingQuestionActions,
}: {
  readonly sessionId: string
  readonly blank: boolean
  readonly tooLong: boolean
  readonly held: boolean
  readonly queueProgress: number
  readonly pendingQuestionActions?: PendingQuestionPrimaryActionsState | undefined
}) {
  const runActive = useThreadRunActive(sessionId)
  const canSend = !blank && !tooLong
  const sendStyle: QueueSendStyle = { "--q": held ? queueProgress.toFixed(3) : "0" }

  if (pendingQuestionActions) {
    return (
      <div className="relative z-1 my-[7px] me-[7px] flex items-center gap-1.5 justify-self-end [grid-area:send]">
        <PendingQuestionPrimaryActions action={pendingQuestionActions} blank={blank} />
      </div>
    )
  }

  return (
    <div className="relative z-1 my-[7px] me-[7px] flex items-center gap-1.5 justify-self-end [grid-area:send]">
      {runActive ? (
        <>
          {canSend ? (
            <button
              type="submit"
              style={sendStyle}
              aria-label={held ? "Sending when files finish" : "Queue follow-up message"}
              title={held ? "Sending when files finish" : "Queue follow-up (Enter)"}
              data-held={held ? "" : undefined}
              className="tk-at-send hit-coarse relative inline-flex size-[30px] cursor-pointer items-center justify-center rounded-full border-0 [background:var(--yk-btn-primary)] text-white transition-colors duration-fast hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)]"
            >
              <AppIcon icon={ArrowUp02Icon} size={16} strokeWidth={1.75} className="relative z-1" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => void abortThread(sessionId)}
            aria-label="Stop response"
            title="Stop response"
            className="hit-coarse relative inline-flex size-[30px] cursor-pointer items-center justify-center rounded-full border-0 bg-control text-primary transition-colors duration-fast hover:bg-control-hover active:bg-control-pressed"
          >
            <AppIcon icon={StopIcon} size={14} />
          </button>
        </>
      ) : (
        <button
          type="submit"
          disabled={!canSend}
          style={sendStyle}
          data-empty={!canSend ? "" : undefined}
          data-held={held ? "" : undefined}
          aria-label={held ? "Sending when files finish" : "Send message"}
          title={held ? "Sending when files finish" : "Send message (Enter)"}
          className={cn(
            "tk-at-send hit-coarse relative inline-flex size-[30px] cursor-pointer items-center justify-center rounded-full border-0 transition-colors duration-fast",
            held
              ? "[background:var(--yk-btn-primary)] text-white"
              : canSend
                ? "[background:var(--yk-btn-primary)] text-white hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)]"
                : "pointer-events-none bg-control text-muted",
          )}
        >
          <AppIcon icon={ArrowUp02Icon} size={16} strokeWidth={1.75} className="relative z-1" />
        </button>
      )}
    </div>
  )
})

export function Composer({
  sessionId,
  channel,
  onFocus,
}: {
  readonly sessionId: string
  readonly channel?: string
  readonly onFocus?: () => void
}) {
  const navigate = useNavigate()
  const session = useSessionById(sessionId)
  const sessions = useSessions()
  const [trigger, setTrigger] = useState<ComposerTriggerMatch | null>(null)
  const [slashDraft, setSlashDraft] = useState(false)
  // Mentions and slash commands are opt-in: fetch files, workspace tree, skills and plugins only once the draft asks.
  const mentionsOpen = trigger?.char === "@"
  const slashOpen = trigger?.char === "/" || slashDraft
  const { data: storedFiles = [] } = useStoredFilesQuery(mentionsOpen)
  const { data: workspaceTree } = useWorkspaceTreeDataQuery(mentionsOpen)
  const workspaceFiles = workspaceTree?.files ?? NO_ITEMS
  const workspaceFolders = workspaceTree?.folders ?? NO_ITEMS
  const { data: skillsData = [] } = useSkillsQuery(slashOpen)
  const { data: pluginsData = [] } = usePluginsQuery(slashOpen)
  const pierreLoaded = usePierreIcons()

  const attachments: AttachmentsStore = useMemo(() => getAttachmentsForSession(sessionId), [sessionId])
  const attachmentItems = useAttachmentItems(attachments)

  const [empty, setEmpty] = useState(true)
  const [chars, setChars] = useState(0)
  const [tooLong, setTooLong] = useState<string | null>(null)
  const [note, setNote] = useState<{ readonly text: string; readonly tone: "failed" | "mono" } | null>(null)
  const [held, setHeld] = useState(false)
  const [plusOpen, setPlusOpen] = useState(false)
  const [sheet, setSheet] = useState(false)
  const [adapter, setAdapter] = useState<EditorAdapter | undefined>(undefined)
  const [inlineFileIds, setInlineFileIds] = useState<ReadonlySet<string>>(() => new Set())
  const [stashed, setStashed] = useState<readonly PromptStashEntry[]>(() => loadStash())
  const [stashOpen, setStashOpen] = useState(false)
  const [editorRequested, setEditorRequested] = useState(() => drafts.has(sessionId))
  const [editorReady, setEditorReady] = useState(false)
  const [plainText, setPlainText] = useState("")
  const [undoEntry, setUndoEntry] = useState<AttachmentSnapshot | null>(null)

  const wrapRef = useRef<HTMLDivElement | null>(null)
  const editorHostRef = useRef<HTMLDivElement | null>(null)
  const plainTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const plainTextRef = useRef("")
  const pendingFocusAfterBootRef = useRef(false)
  const pendingFocusAfterMountRef = useRef(false)
  const pendingInsertAtRef = useRef(false)
  const pendingSlashCmdRef = useRef<string | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const editorRef = useRef<Editor | null>(null)
  const kitRef = useRef<Kit | null>(null)
  const adapterRef = useRef<EditorAdapter | undefined>(undefined)
  const noteTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const menuControllerRef = useRef<ComposerMenuController>({
    isOpen: () => false,
    close: () => {},
    getMatch: () => null,
  })
  const historyRef = useRef<ComposerPromptHistoryPosition | null>(null)
  const stashDraftTextRef = useRef("")
  const recalledRef = useRef("")
  const recallingRef = useRef(false)
  const heldRef = useRef(held)
  heldRef.current = held
  const sheetRef = useRef(sheet)
  sheetRef.current = sheet
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const attachmentsRef = useRef(attachments)
  attachmentsRef.current = attachments
  const storedFilesRef = useRef(storedFiles)
  storedFilesRef.current = storedFiles
  const shownKeyRef = useRef("")
  const programmaticAttachmentSyncRef = useRef(false)
  const pasteAsTextRef = useRef(0)
  const pastedTextNamesRef = useRef<{ targetKey: string; names: Set<string> }>({
    targetKey: "",
    names: new Set(),
  })
  const handleChipClickRef = useRef<(attrs: MentionAttrs, element: HTMLElement) => void>(() => {})

  const activeQuote = useQuote(sessionId)
  const connection = useConnection()
  const online = isConnected(connection)
  const onlineRef = useRef(online)
  onlineRef.current = online
  const edgeWarmer = useMemo(() => createEdgeChatWarmer({ baseUrl: "" }), [])
  const maybeWarmEvent = useEffectEvent((text: string) => {
    if (!onlineRef.current) return
    void edgeWarmer.maybeWarm({ text, sessionId: sessionIdRef.current })
  })
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- disposes in-flight edge pre-warm abort controller on unmount
  useEffect(() => () => edgeWarmer.dispose(), [edgeWarmer])
  const pendingQuestions = useThreadPendingQuestions(sessionId)
  const pendingApprovals = useThreadPendingApprovals(sessionId)
  const threadSubagents = useThreadSubagents(sessionId)
  const subagentMeta = useSubagentByChildThread(sessionId)
  const handleOpenSubagentThread = useCallback(
    (threadId: string) => {
      if (threadId === MAIN_THREAD_ID) {
        void navigate({ to: "/" })
      } else {
        void navigate({ to: "/c/$id", params: { id: threadId } })
      }
    },
    [navigate],
  )
  const activeQuestion = pendingQuestions[0]
  const activeApprovals = activeQuestion ? [] : pendingApprovals
  const activeApproval = activeApprovals[0]
  const questionController = usePendingQuestionController(sessionId, activeQuestion, {
    disabled: !online,
  })
  const hasPendingQuestionRef = useRef(false)
  hasPendingQuestionRef.current = Boolean(activeQuestion)
  const questionControllerRef = useRef(questionController)
  questionControllerRef.current = questionController

  const rawTitle =
    sessionId === MAIN_THREAD_ID
      ? undefined
      : channel?.trim() ||
        (session && (session.meta?.title || session.plainTitle || session.title)
          ? titleOf(session).trim()
          : undefined)
  const chatName =
    rawTitle && rawTitle !== "Everything" && rawTitle !== "Untitled"
      ? rawTitle
      : undefined
  const placeholderText =
    questionController.placeholder ??
    (activeApproval
      ? "Send a message to decline and redirect the agent"
      : activeQuote
        ? "Reply to this message"
        : chatName
          ? `Message ${chatName}`
          : "Message Yuki")
  const placeholderRef = useRef(placeholderText)
  placeholderRef.current = placeholderText

  const liveItems = useMemo(
    () => attachmentItems.filter((item) => item.status !== "rejected"),
    [attachmentItems],
  )
  const pendingItems = useMemo(
    () =>
      attachmentItems.filter(
        (item) =>
          item.status === "preparing" ||
          item.status === "uploading" ||
          item.status === "reading" ||
          item.status === "waiting",
      ),
    [attachmentItems],
  )
  const waitingItems = useMemo(
    () => attachmentItems.filter((item) => item.status === "waiting"),
    [attachmentItems],
  )
  const failedItems = useMemo(
    () => attachmentItems.filter((item) => item.status === "failed"),
    [attachmentItems],
  )
  const liveTotalBytes = useMemo(
    () => liveItems.reduce((sum, item) => sum + item.size, 0),
    [liveItems],
  )
  const queueProgress = useMemo(() => {
    if (liveItems.length === 0) return 0
    const total = liveTotalBytes || 1
    const done = liveItems.reduce(
      (sum, item) =>
        sum +
        item.size *
          (item.status === "ready"
            ? 1
            : item.status === "reading"
              ? 0.95
              : item.status === "uploading" || item.status === "waiting"
                ? item.progress * 0.9
                : 0),
      0,
    )
    return Math.max(0, Math.min(1, done / total))
  }, [liveItems, liveTotalBytes])
  const blank = empty && liveItems.length === 0

  const noteComposer = useCallback((text: string, tone: "failed" | "mono" = "failed") => {
    setNote({ text, tone })
    clearTimeout(noteTimerRef.current)
    noteTimerRef.current = setTimeout(() => setNote(null), tone === "failed" ? C.noteErrorMs : C.noteMs)
  }, [])

  const clearUndo = useCallback(() => {
    clearTimeout(undoTimerRef.current)
    setUndoEntry(null)
  }, [])

  const addFiles = useCallback((files: Iterable<File>, addOptions?: AddFilesOptions) => {
    const list = Array.from(files)
    if (list.length === 0) return
    // Oversized or empty files stay visible as rejected tiles in the horizontal tray.
    attachmentsRef.current.add(list, addOptions)
  }, [])

  const activateEditor = useCallback((focusAfter = false) => {
    if (focusAfter) pendingFocusAfterBootRef.current = true
    setEditorRequested(true)
  }, [])

  const updatePlainDraft = useCallback((nextValue: string) => {
    plainTextRef.current = nextValue
    setPlainText(nextValue)
    setEmpty(nextValue.length === 0)
    setSlashDraft(nextValue.trimStart().startsWith("/"))
    setChars(nextValue.length)
    setTooLong(getComposerPromptLengthValidationMessage(nextValue, limits["prompt-chars"]))
  }, [])

  const readMarkdown = useCallback(() => {
    const ed = editorRef.current
    if (!ed) return plainTextRef.current.trim()
    if (ed.isEmpty) return ""
    return ed.getMarkdown().replace(/&nbsp;|\u00a0/g, " ").trim()
  }, [])

  const syncEditorMetrics = useCallback(() => {
    const ed = editorRef.current
    if (!ed) return
    setEmpty(ed.isEmpty)
    const value = ed.getText()
    setSlashDraft(value.trimStart().startsWith("/"))
    setChars(value.length)
    setTooLong(getComposerPromptLengthValidationMessage(value, limits["prompt-chars"]))
  }, [])

  const scanInlineFiles = useCallback(() => {
    const ed = editorRef.current
    const ids = new Set<string>()
    ed?.state.doc.descendants((node) => {
      if (node.type.name === "mention" && node.attrs.kind === "file" && typeof node.attrs.value === "string") {
        const id = node.attrs.value.split("/", 1)[0]
        if (id) ids.add(id)
      }
    })
    setInlineFileIds(ids)
    return ids
  }, [])

  const insertTreeMentions = useCallback(
    (items: readonly TreeDragItemPayload[]) => {
      const ed = editorRef.current
      if (!ed || items.length === 0) return
      const nodes: JSONContent[] = []
      const text = ed.getText()
      if (text.length > 0 && !/\s$/.test(text)) {
        nodes.push({ type: "text", text: " " })
      }
      for (const item of items) {
        if (item.source === "file" && item.fileId && item.size !== undefined) {
          rememberFileSize(item.fileId, item.size)
        }
        const attrs: MentionAttrs =
          item.kind === "directory"
            ? { kind: "folder", value: item.path ?? item.name, label: item.name }
            : item.source === "file" && item.fileId
              ? { kind: "file", value: `${item.fileId}/${item.name}`, label: item.name }
              : { kind: "file", value: item.path ?? item.name, label: item.name }
        nodes.push({ type: "mention", attrs }, { type: "text", text: " " })
      }
      programmaticAttachmentSyncRef.current = true
      ed.chain().setMeta(PROGRAM_EDIT, true).focus("end").insertContent(nodes).run()
      programmaticAttachmentSyncRef.current = false
      scanInlineFiles()
    },
    [scanInlineFiles],
  )

  const [composerMentionDragOver, setComposerMentionDragOver] = useState(false)
  const composerMentionDragDepthRef = useRef(0)
  const { dragging, draggingMention, mainEl } = useMainPaneFileDrop(addFiles, insertTreeMentions)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- a window dragend listener clears the mention drop highlight if the drag ends elsewhere
  useEffect(() => {
    if (!composerMentionDragOver) return
    const reset = () => {
      composerMentionDragDepthRef.current = 0
      setComposerMentionDragOver(false)
    }
    window.addEventListener("dragend", reset)
    return () => window.removeEventListener("dragend", reset)
  }, [composerMentionDragOver])

  const handleComposerDragEnterCapture = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasTreeMention(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = "move"
    composerMentionDragDepthRef.current += 1
    setComposerMentionDragOver(true)
  }, [])

  const handleComposerDragOverCapture = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasTreeMention(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = "move"
  }, [])

  const handleComposerDragLeaveCapture = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasTreeMention(event.dataTransfer)) return
    composerMentionDragDepthRef.current -= 1
    if (composerMentionDragDepthRef.current <= 0) {
      composerMentionDragDepthRef.current = 0
      setComposerMentionDragOver(false)
    }
  }, [])

  const handleComposerDropCapture = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!hasTreeMention(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      composerMentionDragDepthRef.current = 0
      setComposerMentionDragOver(false)
      const items = parseTreeDragPayload(event.dataTransfer)
      if (items.length > 0) insertTreeMentions(items)
    },
    [insertTreeMentions],
  )

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- registers this composer as the mention inserter for its session until unmount
  useEffect(() => {
    return registerComposerMentionInserter(sessionId, (items) => {
      if (items.length === 0) return false
      insertTreeMentions(items)
      return true
    })
  }, [insertTreeMentions, sessionId])

  const saveDraft = useCallback((forKey: string) => {
    clearTimeout(saveTimerRef.current)
    const ed = editorRef.current
    if (!ed || !forKey) return
    if (ed.isEmpty) {
      drafts.delete(forKey)
      void idb.del("drafts", forKey)
      return
    }
    const json = ed.getJSON()
    keepDraft(forKey, json)
    void idb.put("drafts", forKey, storableDraft(json))
  }, [])

  const loadDraftDoc = useCallback(
    (content: JSONContent | undefined) => {
      const ed = editorRef.current
      const kit = kitRef.current
      if (!ed || !kit) return
      let doc = ed.schema.topNodeType.createAndFill()!
      if (content) {
        try {
          doc = ed.schema.nodeFromJSON(content)
        } catch (error) {
          if (!(error instanceof RangeError)) throw error
        }
      }
      programmaticAttachmentSyncRef.current = true
      ed.view.updateState(kit.EditorState.create({ doc, plugins: ed.state.plugins }))
      programmaticAttachmentSyncRef.current = false
      menuControllerRef.current.close()
      setTrigger(null)
      syncEditorMetrics()
      scanInlineFiles()
    },
    [scanInlineFiles, syncEditorMetrics],
  )

  const setText = useCallback(
    (value: string) => {
      const ed = editorRef.current
      if (!ed) {
        updatePlainDraft(value)
        activateEditor(true)
        return
      }
      programmaticAttachmentSyncRef.current = true
      ed.chain()
        .setMeta(PROGRAM_EDIT, true)
        .setContent({ type: "doc", content: sourceContent(value) }, { emitUpdate: true })
        .focus("end")
        .run()
      programmaticAttachmentSyncRef.current = false
    },
    [activateEditor, updatePlainDraft],
  )

  const submit = useCallback(() => {
    const ed = editorRef.current
    const currentAttachments = attachmentsRef.current
    const items = currentAttachments.items()
    const live = items.filter((item) => item.status !== "rejected")

    if (!ed) {
      const body = plainTextRef.current.trim()
      if (questionControllerRef.current.onComposerSubmit(body)) {
        return
      }
      const lengthErr = getComposerPromptLengthValidationMessage(plainTextRef.current, limits["prompt-chars"])
      if ((!body && live.length === 0) || lengthErr) {
        if (heldRef.current) setHeld(false)
        return
      }
      const broken = live.filter((item) => item.status === "failed")
      const waiting = live.filter(
        (item) =>
          item.status === "preparing" ||
          item.status === "uploading" ||
          item.status === "reading" ||
          item.status === "waiting",
      )
      if (waiting.length > 0 || broken.length > 0) {
        if (heldRef.current && broken.length === 0) {
          setHeld(false)
        } else {
          setHeld(true)
        }
        return
      }
      setHeld(false)
      clearUndo()
      for (const item of currentAttachments.items()) {
        if (item.status === "ready" && item.fileId) rememberFileSize(item.fileId, item.size)
      }
      const uploadedFiles = currentAttachments.files()
      const expandedBody = expandPluginSlashCommand(body, pluginsData)
      const bodyText = withFiles(expandedBody, uploadedFiles)
      const quote = quoteFor(sessionIdRef.current)
      const outgoing = withQuote(quote, bodyText)
      edgeWarmer.noteActivity(sessionIdRef.current)
      void sendMessage(sessionIdRef.current, outgoing)
      if (quote) clearQuote(sessionIdRef.current)
      currentAttachments.clear()
      updatePlainDraft("")
      if (sheetRef.current) setSheet(false)
      plainTextareaRef.current?.focus()
      return
    }

    const body = readMarkdown()
    if (questionControllerRef.current.onComposerSubmit(body)) {
      return
    }
    const lengthErr = getComposerPromptLengthValidationMessage(ed.getText(), limits["prompt-chars"])
    if ((!body && live.length === 0) || lengthErr) {
      if (heldRef.current) setHeld(false)
      return
    }
    const broken = live.filter((item) => item.status === "failed")
    const waiting = live.filter(
      (item) =>
        item.status === "preparing" ||
        item.status === "uploading" ||
        item.status === "reading" ||
        item.status === "waiting",
    )
    if (waiting.length > 0 || broken.length > 0) {
      if (heldRef.current && broken.length === 0) {
        setHeld(false)
      } else {
        setHeld(true)
      }
      return
    }
    setHeld(false)
    clearUndo()
    for (const item of currentAttachments.items()) {
      if (item.status === "ready" && item.fileId) rememberFileSize(item.fileId, item.size)
    }
    const uploadedFiles = currentAttachments.files()
    const expandedBody = expandPluginSlashCommand(body, pluginsData)
    const bodyText = withFiles(expandedBody, uploadedFiles)
    const quote = quoteFor(sessionIdRef.current)
    const outgoing = withQuote(quote, bodyText)

    edgeWarmer.noteActivity(sessionIdRef.current)
    void sendMessage(sessionIdRef.current, outgoing)

    if (quote) clearQuote(sessionIdRef.current)
    pastedTextNamesRef.current = { targetKey: sessionIdRef.current, names: new Set() }
    currentAttachments.clear()
    historyRef.current = null
    stashDraftTextRef.current = ""
    loadDraftDoc(undefined)
    saveDraft(sessionIdRef.current)
    if (sheetRef.current) setSheet(false)
    ed.view.focus()
  }, [clearUndo, edgeWarmer, loadDraftDoc, pluginsData, readMarkdown, saveDraft, updatePlainDraft])
  const submitLatest = useStableCallback(submit)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- sends the held message once all queued attachments settle cleanly
  useEffect(() => {
    if (!held || pendingItems.length > 0) return
    if (failedItems.length > 0) return
    submit()
  }, [held, pendingItems.length, failedItems.length, submit])

  // Upgrade any inline Pierre chips once the Pierre icons chunk finishes loading.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- upgrades chip icons in the editor DOM once the Pierre icon chunk loads
  useEffect(() => {
    if (pierreLoaded && editorHostRef.current) {
      upgradePendingPierreChips(editorHostRef.current)
    }
  }, [pierreLoaded, inlineFileIds])

  const stashDraft = useCallback(() => {
    const body = readMarkdown()
    if (!body) {
      if (stashed.length > 0) setStashOpen((open) => !open)
      else noteComposer("Type a prompt first to stash it", "mono")
      return
    }
    const res = pushStash(body)
    if (!res.ok) {
      noteComposer("Could not save stash", "failed")
      return
    }
    setStashed(res.entries)
    // Stashing takes the text only: attachments and a pending quote must not
    // linger into the next draft (the restored prompt is plain text).
    clearUndo()
    attachmentsRef.current.clear()
    clearQuote(sessionIdRef.current)
    loadDraftDoc(undefined)
    saveDraft(sessionIdRef.current)
    editorRef.current?.view.focus()
  }, [clearUndo, loadDraftDoc, noteComposer, readMarkdown, saveDraft, stashed.length])

  const restoreStash = useCallback(
    (entry: PromptStashEntry) => {
      const current = readMarkdown()
      // Remove first, then push the current draft: pushing first and removing
      // second (from a fresh load inside removeStash) would resurrect the
      // restored entry and drop the just-stashed current text from state.
      const removed = removeStash(entry.id)
      if (current) {
        const pushed = pushStash(current)
        setStashed(pushed.entries)
      } else {
        setStashed(removed.entries)
      }
      setStashOpen(false)
      setText(entry.prompt)
    },
    [readMarkdown, setText],
  )

  const deleteStash = useCallback((entry: PromptStashEntry) => {
    const res = removeStash(entry.id)
    setStashed(res.entries)
  }, [])

  const longPaste = useCallback(
    (value: string) => {
      const lines = value.split("\n").length
      if (!exceedsPastedTextByteThreshold(value) && lines <= limits["paste-lines"] && value.length <= limits["paste-chars"]) {
        return false
      }
      const currentSession = sessionIdRef.current
      if (pastedTextNamesRef.current.targetKey !== currentSession) {
        pastedTextNamesRef.current = { targetKey: currentSession, names: new Set() }
      }
      const existingNames = new Set(pastedTextNamesRef.current.names)
      for (const entry of attachmentsRef.current.items()) existingNames.add(entry.name)
      const fileName = nextPastedTextFileName(existingNames)
      pastedTextNamesRef.current.names.add(fileName)
      const pastedFile = new File([value], fileName, { type: "text/plain;charset=utf-8" })
      const snippet = value.replace(/\s+/g, " ").trim().slice(0, 140)
      addFiles([pastedFile], { pastedSnippets: new Map([[pastedFile, snippet || fileName]]) })
      const shortcut = isMacPlatform() ? "⌘⇧V" : "Ctrl+Shift+V"
      noteComposer(`Large paste attached as ${fileName} (use ${shortcut} to paste inline)`, "mono")
      return true
    },
    [addFiles, noteComposer],
  )

  const pasteSource = useCallback((value: string) => {
    const ed = editorRef.current
    const kit = kitRef.current
    if (!ed || !kit) return false
    const { schema } = ed.state
    const blocks = value
      .replace(/\r\n?/g, "\n")
      .split(/\n{2,}/)
      .map((block) =>
        schema.nodes.paragraph!.create(
          null,
          block
            .split("\n")
            .flatMap((line, index) => [
              ...(index > 0 ? [schema.nodes.hardBreak!.create()] : []),
              ...(line ? [schema.text(line)] : []),
            ]),
        ),
      )
    ed.view.dispatch(ed.state.tr.replaceSelection(new kit.Slice(kit.Fragment.from(blocks), 1, 1)).scrollIntoView())
    return true
  }, [])

  const pasteMarkdown = useCallback(
    (value: string) => {
      const ed = editorRef.current
      if (!ed || !value) return false
      if (hasTable(value) || !MARKDOWN.test(value)) return pasteSource(value)
      try {
        return ed.commands.insertContent(value, { contentType: "markdown" }) || pasteSource(value)
      } catch {
        return pasteSource(value)
      }
    },
    [pasteSource],
  )

  const insertPluginSlashCommand = useCallback(
    (commandName: string) => {
      const ed = editorRef.current
      const normalized = commandName.replace(/^\/+/, "")
      if (!normalized) return
      if (!ed) {
        pendingSlashCmdRef.current = normalized
        activateEditor(true)
        return
      }
      ed.chain()
        .setMeta(PROGRAM_EDIT, true)
        .focus()
        .insertContent({ type: "text", text: `/${normalized} ` })
        .run()
    },
    [activateEditor],
  )

  // Mount TipTap v3 editor once using the lazy editor-kit chunk.
  const syncEditorMetricsEvent = useEffectEvent(syncEditorMetrics)
  const scanInlineFilesEvent = useEffectEvent(scanInlineFiles)
  const longPasteEvent = useEffectEvent(longPaste)
  const saveDraftEvent = useEffectEvent(saveDraft)
  const noteComposerEvent = useEffectEvent(noteComposer)
  const addFilesEvent = useEffectEvent(addFiles)
  const pasteMarkdownEvent = useEffectEvent(pasteMarkdown)
  const pasteSourceEvent = useEffectEvent(pasteSource)
  const setTextEvent = useEffectEvent(setText)
  const onFocusEvent = useEffectEvent(() => onFocus?.())
  const submitEvent = useEffectEvent(() => submitLatest())

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- creates the TipTap editor on its host node once requested and destroys it on unmount
  useEffect(() => {
    if (!editorRequested) return
    const host = editorHostRef.current
    if (!host) return
    let cancelled = false

    void import("./editor-kit").then((kit) => {
      if (cancelled || !host.isConnected) return
      kitRef.current = kit
      const {
        Editor: TipTapEditor,
        StarterKit,
        Markdown,
        Placeholder,
        Mention,
        MentionSource,
        ComposerChipSelection,
        CodeHighlight,
        CodeExit,
        RichTextExtensions,
        backspaceMention,
        linkSelection,
        exitCodeBlockOnClosingFence,
        convertCodeFenceOnEnter,
        splitOrLiftListItem,
      } = kit

      const ed = new TipTapEditor({
        element: host,
        extensions: [
          StarterKit.configure({
            codeBlock: false,
            heading: false,
            horizontalRule: false,
            blockquote: false,
            bulletList: false,
            orderedList: false,
            listItem: false,
            underline: false,
            dropcursor: false,
            gapcursor: false,
            trailingNode: false,
            link: { openOnClick: false, autolink: false, linkOnPaste: false },
          }),
          ...RichTextExtensions,
          Markdown,
          Mention.configure({
            onChipClick: (attrs, element) => handleChipClickRef.current(attrs, element),
          }),
          MentionSource,
          ComposerChipSelection,
          CodeHighlight,
          CodeExit,
          Placeholder.configure({ placeholder: () => placeholderRef.current }),
        ],
        editorProps: {
          handlePaste: (_view, event) => {
            const bypassAutoAttachment = Date.now() <= pasteAsTextRef.current
            pasteAsTextRef.current = 0
            const files = [...(event.clipboardData?.files ?? [])]
            const value = event.clipboardData?.getData("text/plain") ?? ""
            const html = event.clipboardData?.getData("text/html") ?? ""
            const htmlContent = clipboardHtmlImageContent(html)
            if (files.length > 0) {
              if (
                shouldHandleComposerAttachmentPaste({
                  files,
                  plainText: value,
                  bypassAutoAttachment,
                  htmlIsOnlyImage: htmlContent === "only-image",
                })
              ) {
                addFilesEvent(files)
                return true
              }
              const beside = imagesToAttachBesidePastedText({
                files,
                plainText: value,
                bypassAutoAttachment,
                htmlHasImageAndText: htmlContent === "image-and-text",
              })
              if (beside.length > 0) addFilesEvent(beside)
            }
            if (bypassAutoAttachment) {
              return value.length > 0 ? pasteSourceEvent(value) : false
            }
            if (longPasteEvent(value)) return true
            if (!html) return pasteMarkdownEvent(value)
            if (!STRUCTURED_HTML.test(html)) return false
            // Capture the target session and caret now: the import resolves
            // later, possibly after a thread switch or caret move, and the
            // paste must land where (and in the chat) it started.
            const pasteSessionId = sessionIdRef.current
            const pasteFrom = ed.state.selection.from
            const pasteTo = ed.state.selection.to
            const pasteCaptured = (markdown: string) => {
              if (sessionIdRef.current !== pasteSessionId) return
              if (pasteFrom !== ed.state.selection.from || pasteTo !== ed.state.selection.to) {
                const docSize = ed.state.doc.content.size
                if (pasteFrom <= docSize && pasteTo <= docSize) {
                  try {
                    ed.commands.setTextSelection({ from: pasteFrom, to: pasteTo })
                  } catch (error) {
                    if (!(error instanceof RangeError)) throw error
                  }
                }
              }
              pasteMarkdownEvent(markdown)
            }
            void import("@kiko/client/timeline/markdown-clipboard").then(
              (module) =>
                pasteCaptured(
                  module.serializeRenderedMarkdownFragment(new DOMParser().parseFromString(html, "text/html").body),
                ),
              () => pasteCaptured(value),
            )
            return true
          },
          attributes: {
            class: inputRich,
            role: "textbox",
            "aria-multiline": "true",
            "aria-label": placeholderRef.current,
            enterkeyhint: "send",
          },
          handleKeyDown: (view, event) => {
            if (event.isComposing || event.keyCode === 229) return false
            if (isPasteAsTextKey(event)) {
              pasteAsTextRef.current = Date.now() + 1_000
              return false
            }
            if (!["Shift", "Meta", "Control", "Alt"].includes(event.key)) {
              pasteAsTextRef.current = 0
            }
            if (event.defaultPrevented) return true
            // History recall only from an empty selection on the first line
            // (ArrowUp) or last line (ArrowDown); elsewhere the arrows move
            // the caret within the multiline draft as usual.
            const historyLineEligible = (() => {
              const sel = view.state.selection
              if (!sel.empty) return false
              const $from = sel.$from
              let hardBreakBefore = false
              let hardBreakAfter = false
              $from.parent.forEach((child, offset) => {
                if (child.type.name !== "hardBreak") return
                if (offset < $from.parentOffset) hardBreakBefore = true
                if (offset >= $from.parentOffset) hardBreakAfter = true
              })
              if (event.key === "ArrowUp") {
                return (
                  !hardBreakBefore &&
                  !view.state.doc.textBetween(0, sel.from, "\n", "\ufffc").includes("\n")
                )
              }
              if (event.key === "ArrowDown") {
                return (
                  !hardBreakAfter &&
                  !view.state.doc
                    .textBetween(sel.to, view.state.doc.content.size, "\n", "\ufffc")
                    .includes("\n")
                )
              }
              return false
            })()
            if (
              (event.key === "ArrowUp" || event.key === "ArrowDown") &&
              historyLineEligible &&
              !event.shiftKey &&
              !event.altKey &&
              !event.metaKey &&
              !event.ctrlKey &&
              !menuControllerRef.current.isOpen()
            ) {
              const current = ed.getMarkdown() ?? ""
              const committed = useAppStore.getState().committed[sessionIdRef.current]
              const entries = extractSentPromptHistory(committed?.entries ?? [])
              const step = stepComposerPromptHistory({
                direction: event.key === "ArrowUp" ? "backward" : "forward",
                entries,
                position: historyRef.current,
                currentPrompt: current,
              })
              if (step) {
                event.preventDefault()
                if (!historyRef.current) stashDraftTextRef.current = current
                historyRef.current = step.position
                recallingRef.current = true
                setTextEvent(step.prompt)
                recallingRef.current = false
                recalledRef.current = ed.getMarkdown() ?? step.prompt
                return true
              }
              if (step === null && historyRef.current && event.key === "ArrowDown" && current === "") {
                event.preventDefault()
                const restored = stashDraftTextRef.current
                historyRef.current = null
                stashDraftTextRef.current = ""
                recallingRef.current = true
                setTextEvent(restored)
                recallingRef.current = false
                recalledRef.current = ed.getMarkdown() ?? restored
                return true
              }
            }
            if (event.key === "Escape") {
              if (menuControllerRef.current.isOpen()) return true
              if (heldRef.current) {
                setHeld(false)
                return true
              }
              if (sheetRef.current) {
                setSheet(false)
                return true
              }
              if (quoteFor(sessionIdRef.current)) {
                clearQuote(sessionIdRef.current)
                return true
              }
              return false
            }
            if (event.key === "Backspace" && backspaceMention(view)) return true
            if (
              (event.metaKey || event.ctrlKey) &&
              !event.altKey &&
              !event.shiftKey &&
              event.key.toLowerCase() === "k"
            ) {
              event.preventDefault()
              event.stopPropagation()
              return linkSelection(ed)
            }
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              submitEvent()
              return true
            }
            if (event.key !== "Enter") return false
            if (ed.isActive("codeBlock")) return !event.shiftKey && exitCodeBlockOnClosingFence(view.state, view.dispatch)
            if (convertCodeFenceOnEnter(view.state, view.dispatch)) {
              event.preventDefault()
              return true
            }
            if (event.shiftKey && ed.isActive("blockquote") && view.state.selection.$from.parent.content.size === 0) {
              return ed.commands.lift("blockquote")
            }
            if (event.shiftKey) return splitOrLiftListItem(ed) || ed.commands.splitBlock()
            event.preventDefault()
            submitEvent()
            return true
          },
        },
        onFocus: () => onFocusEvent(),
        onTransaction: ({ editor: next, transaction }) => {
          adapterRef.current?.transaction(transaction, transaction.before, next.state.doc)
        },
        onUpdate: ({ editor: next, transaction }) => {
          if (historyRef.current && !recallingRef.current && next.getMarkdown() !== recalledRef.current) {
            historyRef.current = null
          }
          const isProgrammaticEdit =
            Boolean(transaction.getMeta(PROGRAM_EDIT)) ||
            programmaticAttachmentSyncRef.current ||
            recallingRef.current
          if (heldRef.current && !isProgrammaticEdit) setHeld(false)
          if (transaction.docChanged) {
            scanInlineFilesEvent()
            if (!isProgrammaticEdit) {
              maybeWarmEvent(next.getText())
            }
          }
          syncEditorMetricsEvent()
          clearTimeout(saveTimerRef.current)
          const forKey = sessionIdRef.current
          saveTimerRef.current = setTimeout(() => saveDraftEvent(forKey), C.draftSaveMs)
        },
      })

      editorRef.current = ed
      const nextAdapter = editorAdapter(ed.view)
      adapterRef.current = nextAdapter
      setAdapter(nextAdapter)
      const typedBeforeBoot = plainTextRef.current
      const hadPlainFocus =
        pendingFocusAfterBootRef.current ||
        (plainTextareaRef.current !== null && document.activeElement === plainTextareaRef.current)
      pendingFocusAfterBootRef.current = false
      if (typedBeforeBoot) {
        plainTextRef.current = ""
        setPlainText("")
        programmaticAttachmentSyncRef.current = true
        ed.chain()
          .setMeta(PROGRAM_EDIT, true)
          .setContent({ type: "doc", content: sourceContent(typedBeforeBoot) }, { emitUpdate: true })
          .run()
        programmaticAttachmentSyncRef.current = false
      }
      if (pendingInsertAtRef.current) {
        pendingFocusAfterMountRef.current = true
      } else if (pendingSlashCmdRef.current) {
        const cmd = pendingSlashCmdRef.current
        pendingSlashCmdRef.current = null
        ed.chain().setMeta(PROGRAM_EDIT, true).insertContent({ type: "text", text: `/${cmd} ` }).run()
        pendingFocusAfterMountRef.current = true
      } else if (hadPlainFocus) {
        pendingFocusAfterMountRef.current = true
      }
      setEditorReady(true)
    }).catch((err) => {
      if (isChunkLoadError(err)) reloadOnceForChunkLoadError()
      else if (!cancelled) noteComposerEvent("The message editor could not be loaded. Please reload the page.")
    })

    return () => {
      cancelled = true
      saveDraftEvent(sessionIdRef.current)
      clearTimeout(saveTimerRef.current)
      clearTimeout(noteTimerRef.current)
      clearTimeout(undoTimerRef.current)
      editorRef.current?.destroy()
      editorRef.current = null
      adapterRef.current = undefined
      setAdapter(undefined)
      setEditorReady(false)
    }
  }, [editorRequested])

  // Hand off focus synchronously on the exact commit that unmounts the deferred
  // textarea and reveals TipTap's host so rapid click -> type -> Enter never loses focus.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- imperative focus handoff to the mounted TipTap host
  useLayoutEffect(() => {
    if (!editorReady || !pendingFocusAfterMountRef.current) return
    pendingFocusAfterMountRef.current = false
    const ed = editorRef.current
    if (!ed) return
    const trailing = plainTextRef.current
    if (trailing) {
      plainTextRef.current = ""
      setPlainText("")
      programmaticAttachmentSyncRef.current = true
      ed.chain()
        .setMeta(PROGRAM_EDIT, true)
        .insertContent({ type: "text", text: trailing })
        .run()
      programmaticAttachmentSyncRef.current = false
    }
    ed.commands.focus("end")
    if (pendingInsertAtRef.current) {
      pendingInsertAtRef.current = false
      requestAnimationFrame(() => {
        ed.chain().focus().insertContent({ type: "text", text: ed.isEmpty ? "@" : " @" }).run()
      })
    }
  }, [editorReady])

  // Update TipTap placeholder when channel name changes.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- pushes the placeholder and aria-label into the TipTap view
  useEffect(() => {
    const ed = editorRef.current
    if (!ed) return
    ed.view.dom.setAttribute("aria-label", placeholderText)
    ed.view.dispatch(ed.state.tr.setMeta("addToHistory", false))
  }, [placeholderText, editorReady])

  // Switch drafts cleanly when sessionId changes or when the editor finishes booting.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- swaps the TipTap document to the new session draft and saves the old one
  useEffect(() => {
    if (!editorReady || !editorRef.current) {
      if (plainTextRef.current) updatePlainDraft("")
      if (drafts.has(sessionId)) activateEditor(false)
      return
    }
    const prevKey = shownKeyRef.current
    if (prevKey && prevKey !== sessionId) {
      saveDraft(prevKey)
    }
    setHeld(false)
    clearUndo()
    historyRef.current = null
    stashDraftTextRef.current = ""
    pastedTextNamesRef.current = { targetKey: sessionId, names: new Set() }
    shownKeyRef.current = sessionId
    const cached = drafts.get(sessionId)
    if (editorRef.current.isEmpty || (prevKey !== "" && prevKey !== sessionId)) {
      loadDraftDoc(cached)
    }
    if (!cached) {
      void idb.get<JSONContent>("drafts", sessionId).then((stored) => {
        if (!stored || sessionIdRef.current !== sessionId || !editorRef.current) return
        if (!editorRef.current.isEmpty) return
        keepDraft(sessionId, stored)
        loadDraftDoc(stored)
      })
    }
  }, [sessionId, editorReady, clearUndo, loadDraftDoc, saveDraft, activateEditor, updatePlainDraft])

  // Global composer interactions: type-to-focus, paste-to-focus, Paste-as-Text shortcut, PageUp/PageDown, Mod+S stash, custom fill event.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- document-level keyboard, paste and fill listeners for the composer while mounted
  useEffect(() => {
    const onPasteAsTextShortcut = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (isPasteAsTextKey(event)) {
        pasteAsTextRef.current = Date.now() + 1_000
      } else if (!["Shift", "Meta", "Control", "Alt"].includes(event.key)) {
        pasteAsTextRef.current = 0
      }
    }

    const onTypeToFocus = (event: KeyboardEvent) => {
      if (!shouldTypeToFocusComposer(event) || event.keyCode === 229 || !wrapRef.current?.isConnected) return
      if (overlayOpen()) return
      if (hasPendingQuestionRef.current && /^[1-9]$/.test(event.key)) return
      if (event.key === " " && pressable(document.activeElement)) return
      const ed = editorRef.current
      if (!ed) {
        event.preventDefault()
        updatePlainDraft(plainTextRef.current + event.key)
        plainTextareaRef.current?.focus()
        activateEditor(true)
        return
      }
      event.preventDefault()
      ed.chain().focus("end").insertContent({ type: "text", text: event.key }).run()
    }

    let forwarding = false
    const onPasteToFocus = (event: ClipboardEvent) => {
      if (forwarding || !wrapRef.current?.isConnected || event.clipboardData === null) return
      const text = pasteTextToFocusComposer(event)
      // A files-only clipboard (screenshot copied as a file, no text) also
      // belongs to the composer when focus is nowhere editable.
      const fileOnly =
        text === null &&
        event.clipboardData.files.length > 0 &&
        shouldRedirectInputToComposer(event)
      if (text === null && !fileOnly) return
      const ed = editorRef.current
      if (!ed) {
        event.preventDefault()
        event.stopPropagation()
        const files = [...event.clipboardData.files]
        if (files.length > 0) addFiles(files)
        if (text) updatePlainDraft(plainTextRef.current + text)
        plainTextareaRef.current?.focus()
        activateEditor(true)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      ed.commands.focus("end")
      forwarding = true
      ed.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: event.clipboardData, bubbles: true, cancelable: true }),
      )
      forwarding = false
    }

    const onPageKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>(".ProseMirror") : null
      if (!target) return
      if (event.key !== "PageUp" && event.key !== "PageDown") return
      const key = getTimelinePageScrollKey({
        altKey: event.altKey,
        clientHeight: target.clientHeight,
        ctrlKey: event.ctrlKey,
        defaultPrevented: event.defaultPrevented,
        isComposing: event.isComposing,
        key: event.key,
        keyCode: event.keyCode,
        metaKey: event.metaKey,
        scrollHeight: target.scrollHeight,
        scrollTop: target.scrollTop,
        shiftKey: event.shiftKey,
      })
      if (!key) return
      event.preventDefault()
      window.dispatchEvent(
        new CustomEvent("kiko:composer-page-scroll", {
          detail: { direction: key === "PageUp" ? "up" : "down", key },
        }),
      )
    }

    const onStashHotkey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "s") return
      if (event.defaultPrevented || event.isComposing || !wrapRef.current?.isConnected) return
      if (!stashOpen && overlayOpen()) return
      if (
        event.target instanceof Element &&
        event.target.closest("input, textarea, select, [contenteditable]") &&
        !event.target.closest("[data-composer-wrap]")
      ) {
        return
      }
      event.preventDefault()
      if (!blank) stashDraft()
      else if (stashed.length > 0) setStashOpen((open) => !open)
    }

    const onFill = (event: Event) => {
      setText((event as CustomEvent<string>).detail)
    }

    window.addEventListener("keydown", onPasteAsTextShortcut, true)
    window.addEventListener("keydown", onTypeToFocus, true)
    window.addEventListener("paste", onPasteToFocus, true)
    window.addEventListener("keydown", onPageKeyDown, true)
    window.addEventListener("keydown", onStashHotkey)
    window.addEventListener("kiko:composer-fill", onFill)
    return () => {
      window.removeEventListener("keydown", onPasteAsTextShortcut, true)
      window.removeEventListener("keydown", onTypeToFocus, true)
      window.removeEventListener("paste", onPasteToFocus, true)
      window.removeEventListener("keydown", onPageKeyDown, true)
      window.removeEventListener("keydown", onStashHotkey)
      window.removeEventListener("kiko:composer-fill", onFill)
    }
  }, [activateEditor, addFiles, blank, setText, stashDraft, stashOpen, stashed.length, updatePlainDraft])

  const handleMatchChange = useCallback((match: ComposerTriggerMatch | null) => {
    setTrigger(match)
  }, [])

  const suggestions = useMemo<ComposerCommandItem[]>(() => {
    if (!trigger) return []
    const query = trigger.query.toLowerCase()
    const hit = (label: string) => label.toLowerCase().includes(query)
    const item = (kind: MentionKind, value: string, meta: string): ComposerCommandItem => {
      const view = viewOf(kind, value)
      const label = kind === "skill" ? `/${view.label}` : view.label
      return {
        id: `${kind}:${value}`,
        kind: kind === "file" || kind === "folder" ? "path" : kind === "channel" ? "thread" : kind === "skill" ? "slash-command" : "mention",
        group: GROUP_NAMES[kind],
        label,
        description: meta,
        path: kind === "file" || kind === "folder" ? label : undefined,
        view,
        mention: { kind, value, label: view.label },
      }
    }
    const limit = limits["mention-results"]
    if (trigger.char === "/") {
      const skills = skillsData
        .filter((skill) => hit(skill.name) || hit(skill.description))
        .slice(0, limit)
        .map((skill) => item("skill", skill.name, skill.description))
      const pluginCommands: ComposerCommandItem[] = []
      for (const plugin of pluginsData) {
        if (!plugin.enabled || !plugin.commands?.length) continue
        for (const cmd of plugin.commands) {
          const normalized = cmd.name.replace(/^\/+/, "")
          if (!normalized) continue
          if (query && !hit(normalized) && !hit(cmd.description) && !hit(plugin.name)) continue
          pluginCommands.push({
            id: `plugin-command:${plugin.slug}:${normalized}`,
            kind: "slash-command",
            group: plugin.name,
            label: `/${normalized}`,
            description: cmd.description || `${plugin.name} command`,
            icon: "command",
            run: () => insertPluginSlashCommand(normalized),
          })
        }
      }
      return [...skills, ...pluginCommands.slice(0, limit)]
    }
    if (trigger.char === "#") {
      return sessions
        .filter((s) => {
          if (s.id === sessionId || s.meta.archived) return false
          const label = s.id === MAIN_THREAD_ID ? "Yuki" : titleOf(s)
          return hit(label)
        })
        .slice(0, limit)
        .map((s) =>
          item(
            "channel",
            s.id,
            statusOf(s) === "idle" ? messageCount(s.messageCount) : STATUS_LABEL[statusOf(s)],
          ),
        )
    }

    const storedEntries = storedFiles
      .filter((file) => hit(file.name))
      .sort((a, b) => Number(b.sessionId === sessionId) - Number(a.sessionId === sessionId))
      .map((file) => [file.id, file.name] as const)

    const wsPaths = workspaceFiles
      .map((entry) => entry.path)
      .filter((p) => hit(p))
      .slice(0, limit)

    const folderSet = new Set<string>()
    for (const entry of workspaceFolders) {
      if (entry.path) folderSet.add(entry.path.replace(/\/+$/, ""))
    }
    for (const entry of workspaceFiles) {
      const parts = entry.path.split("/").filter(Boolean)
      for (let i = 1; i < parts.length; i += 1) {
        const prefix = entry.path.startsWith("/") ? `/${parts.slice(0, i).join("/")}` : parts.slice(0, i).join("/")
        folderSet.add(prefix)
      }
    }
    const wsFolderPaths = Array.from(folderSet)
      .sort((a, b) => a.localeCompare(b))
      .filter((p) => hit(p))
      .slice(0, limit)

    return [
      ...Object.keys(HELPERS)
        .filter(hit)
        .map((key) => item("helper", key, "helper")),
      ...storedEntries.slice(0, limit).map(([id, name]) => item("file", `${id}/${name}`, extension(name).toLowerCase())),
      ...wsPaths.slice(0, limit).map((path) => item("file", path, extension(path).toLowerCase())),
      ...wsFolderPaths.map((path) => item("folder", path, "folder")),
      ...Object.entries(APPS)
        .filter(([key, entry]) => hit(entry.label) || hit(key))
        .map(([key]) => item("app", key, "app")),
    ]
  }, [
    insertPluginSlashCommand,
    pluginsData,
    sessionId,
    sessions,
    skillsData,
    storedFiles,
    trigger,
    workspaceFiles,
    workspaceFolders,
  ])

  const hasAttachments = attachmentItems.length > 0

  const handleRemoveAttachment = useCallback(
    (key: string) => {
      const snap = attachments.snapshot(key)
      attachments.remove(key)
      if (snap && snap.status !== "rejected") {
        setUndoEntry(snap)
        clearTimeout(undoTimerRef.current)
        undoTimerRef.current = setTimeout(() => setUndoEntry(null), UNDO_REMOVE_MS)
      }
    },
    [attachments],
  )

  const handleUndoRemove = useCallback(() => {
    if (!undoEntry) return
    const saved = undoEntry
    clearUndo()
    attachments.restore(saved)
  }, [attachments, clearUndo, undoEntry])

  const handleSendWithoutFailed = useCallback(() => {
    const failed = attachments.items().filter((item) => item.status === "failed")
    for (const item of failed) attachments.remove(item.key)
    const remainingPending = attachments
      .items()
      .filter(
        (item) =>
          item.status === "preparing" ||
          item.status === "uploading" ||
          item.status === "reading" ||
          item.status === "waiting",
      )
    if (remainingPending.length === 0) {
      setHeld(false)
      window.setTimeout(() => submitLatest(), 0)
    }
  }, [attachments, submitLatest])

  const buildLightboxEdit = useCallback((attachment: Attachment | undefined): LightboxEditSpec | undefined => {
    if (!attachment?.file || !isImage(attachment.name, attachment.mime)) return undefined
    const file = attachment.file
    return {
      file,
      name: attachment.name,
      mimeType: attachment.mime || file.type || "image/png",
      save: (edited: File) => {
        attachmentsRef.current.replace(attachment.key, edited)
        const updated = attachmentsRef.current.items().find((entry) => entry.key === attachment.key)
        if (updated?.preview) {
          return { src: updated.preview, file: edited, ownsSrc: false }
        }
        return undefined
      },
    }
  }, [])

  const handleExpandPreview = useCallback(
    (preview: ExpandedImagePreview, from: HTMLElement) => {
      const currentAttachments = attachmentsRef.current.items()
      const items: EditableLightboxItem[] = preview.images.flatMap((img, idx) => {
        if (!img.src) return []
        const matched = currentAttachments.find(
          (entry) =>
            (img.file && entry.file === img.file) ||
            entry.key === img.id ||
            (entry.fileId !== null && entry.fileId === img.id) ||
            (img.src !== null && entry.preview === img.src),
        )
        const edit = img.type !== "video" ? buildLightboxEdit(matched) : undefined
        return [
          {
            id: img.id ?? `${img.name}:${idx}`,
            name: img.name,
            src: img.src,
            mime: img.mimeType,
            size: img.size,
            blob: img.file ?? undefined,
            revokeOnClose: img.ownsSrc,
            ...(edit ? { edit } : {}),
          },
        ]
      })
      if (items.length === 0) {
        revokeExpandedImagePreview(preview)
        return
      }
      if (!openLightbox(items, preview.index, from)) {
        revokeExpandedImagePreview(preview)
      }
    },
    [buildLightboxEdit],
  )

  const handlePreviewFile = useCallback(
    (key: string, from: HTMLElement) => {
      const item: Attachment | undefined = attachments.items().find((entry) => entry.key === key)
      if (!item) return
      if (item.file) {
        const src = URL.createObjectURL(item.file)
        const opened = openLightbox(
          [
            {
              id: item.fileId ?? item.key,
              name: item.name,
              src,
              mime: item.mime || undefined,
              size: item.size,
              blob: item.file,
              revokeOnClose: true,
            },
          ],
          0,
          from,
        )
        if (!opened) {
          URL.revokeObjectURL(src)
        }
        return
      }
      if (!item.fileId) return
      openLightbox(
        [
          {
            id: item.fileId,
            name: item.name,
            src: KIKO_API.file(item.fileId),
            mime: item.mime || undefined,
            size: item.size,
          },
        ],
        0,
        from,
      )
    },
    [attachments],
  )

  handleChipClickRef.current = (attrs, element) => {
    if (attrs.kind === "channel" && attrs.value) {
      if (attrs.value === MAIN_THREAD_ID) {
        void navigate({ to: "/" })
      } else {
        void navigate({ to: "/c/$id", params: { id: attrs.value } })
      }
      return
    }
    if (attrs.kind === "link" && /^https?:\/\//i.test(attrs.value)) {
      window.open(attrs.value, "_blank", "noopener,noreferrer")
      return
    }
    if (attrs.kind !== "file" || !attrs.value) return
    const { id: refId, name } = fileParts(attrs.value)
    const stored = storedFilesRef.current.find((f) => f.id === refId)
    if (stored) {
      openLightbox(
        [
          {
            id: stored.id,
            name: attrs.label || stored.name,
            src: KIKO_API.file(stored.id),
            mime: stored.mime,
            size: stored.size,
          },
        ],
        0,
        element,
      )
      return
    }
    if (!refId.startsWith(PENDING_REF) && attrs.value.includes("/") && !attrs.value.startsWith("/") && !attrs.value.startsWith(".")) {
      openLightbox(
        [
          {
            id: refId,
            name: attrs.label || name,
            src: KIKO_API.file(refId),
          },
        ],
        0,
        element,
      )
    }
  }

  const handleCancelReply = useCallback(() => {
    // Move focus synchronously to .ProseMirror BEFORE unmounting ReplyBar so detaching
    // a focused button inside ReplyBar never drops focus back to document.body.
    focusComposer()
    editorRef.current?.commands.focus()
    clearQuote(sessionId)
  }, [sessionId])

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : []
    if (files.length > 0) addFiles(files)
    event.target.value = ""
    editorRef.current?.commands.focus("end")
  }

  const handleInsertAt = () => {
    const ed = editorRef.current
    if (!ed) {
      pendingInsertAtRef.current = true
      activateEditor(true)
      return
    }
    requestAnimationFrame(() => {
      ed.chain().focus().insertContent({ type: "text", text: ed.isEmpty ? "@" : " @" }).run()
    })
  }

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    submit()
  }

  return (
    <div
      ref={wrapRef}
      data-composer-dock=""
      data-composer-wrap=""
      onDragEnterCapture={handleComposerDragEnterCapture}
      onDragOverCapture={handleComposerDragOverCapture}
      onDragLeaveCapture={handleComposerDragLeaveCapture}
      onDropCapture={handleComposerDropCapture}
      className="group/composer glass-composer-dock chat-composer-lane shrink-0 pb-[calc(0.75rem+env(safe-area-inset-bottom))] [--chat-composer-glass-surface:var(--cds-surface-popover)]"
    >
      <div className="mx-auto w-full max-w-(--chat-content-max-width)">
      <ComposerCommandMenu
        editor={adapter}
        controllerRef={menuControllerRef}
        items={suggestions}
        label={
          trigger?.char === "@"
            ? "Mention a helper, file or app"
            : trigger?.char === "#"
              ? "Mention a channel"
              : "Skills and commands"
        }
        onMatchChange={handleMatchChange}
      />

      {tooLong ? (
        <p className="mb-2 text-caption text-primary" role="alert">
          {tooLong}
        </p>
      ) : null}

      {!tooLong && chars > limits["prompt-chars"] * 0.9 ? (
        <p className="mb-2 text-caption text-secondary tabular-nums">
          {`${chars.toLocaleString()} / ${limits["prompt-chars"].toLocaleString()}`}
        </p>
      ) : null}

      {note ? (
        <p
          className="mb-2 text-caption text-primary data-[tone=mono]:text-secondary"
          data-tone={note.tone}
          role="status"
        >
          {note.text}
        </p>
      ) : null}

      <ConnectionNotice />
      <QueueStrip sessionId={sessionId} />

      <Suspense fallback={null}>
        <LazyScriptApprovalDock sessionId={sessionId} disabled={!online} />
      </Suspense>

      {questionController.panelProps ? (
        <ComposerPendingUserInputPanel {...questionController.panelProps} />
      ) : activeApprovals.length > 0 ? (
        <ApprovalDock sessionId={sessionId} approvals={activeApprovals} disabled={!online} />
      ) : null}

      {stashed.length > 0 ? (
        <ComposerBannerDock className="justify-end">
          <ComposerStash
            entries={stashed}
            open={stashOpen}
            onOpenChange={setStashOpen}
            onRestore={restoreStash}
            onDelete={deleteStash}
          />
        </ComposerBannerDock>
      ) : null}

      {!subagentMeta && threadSubagents.length > 0 ? (
        <SubagentWaitingBar
          activeSubagents={threadSubagents}
          parentThreadId={sessionId}
          onOpenThread={handleOpenSubagentThread}
          stopSubagent={stopSubagent}
          stopAllSubagents={stopAllSubagents}
        />
      ) : null}

      <form
        data-chat-composer-form="true"
        onSubmit={handleFormSubmit}
        className={cn(
          "group/row relative grid grid-cols-[minmax(0,1fr)_auto] items-end gap-0",
          activeQuote
            ? "[grid-template-areas:'reply_reply'_'tray_tray'_'field_send'_'plus_plus']"
            : "[grid-template-areas:'tray_tray'_'field_send'_'plus_plus']",
        )}
      >
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none min-h-[44px] self-stretch rounded-[var(--yk-radius-composer)] bg-[var(--yk-composer)] transition-colors duration-base group-focus-within/row:bg-[var(--yk-composer-focus)]",
            activeQuote ? "[grid-area:1/1/4/3]" : "[grid-area:1/1/3/3]",
            (dragging || draggingMention || composerMentionDragOver) && "bg-[var(--yk-composer-focus)]",
          )}
        />

        <ReplyBar sessionId={sessionId} onCancel={handleCancelReply} />

        <ComposerAttachmentTray
          items={attachmentItems}
          onRemove={handleRemoveAttachment}
          onRetry={(key) => attachments.retry(key)}
          onExpandImage={handleExpandPreview}
          onPreviewFile={handlePreviewFile}
        />

        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleFileInputChange}
        />

        <div className="mt-1.5 flex items-center justify-between gap-2 px-1.5 [grid-area:plus]">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <Menu open={plusOpen} onOpenChange={setPlusOpen}>
              <MenuTrigger
                type="button"
                data-composer-plus=""
                aria-label="Add context"
                title="Add"
                className="hit-coarse relative inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-secondary transition-colors duration-fast outline-none hover:bg-hover hover:text-primary active:bg-pressed aria-expanded:bg-hover aria-expanded:text-primary"
              >
                <AppIcon icon={Add01Icon} size={16} strokeWidth={1.5} />
              </MenuTrigger>
              <MenuContent side="top" align="start" sideOffset={C.menuOffset}>
                <MenuItem onClick={() => fileInputRef.current?.click()}>
                  <AppIcon icon={Attachment01Icon} className="size-4" aria-hidden="true" />
                  <span>Add files</span>
                </MenuItem>
                <MenuItem onClick={handleInsertAt}>
                  <AppIcon icon={AtIcon} className="size-4" aria-hidden="true" />
                  <span>Mention</span>
                </MenuItem>
              </MenuContent>
            </Menu>
            <AdditiveSlot name="composer.action" props={{ sessionId, empty }} />
            <div className="tk-at-ast" role="status" aria-live="polite">
              {held && failedItems.length > 0 ? (
                <>
                  <AppIcon icon={AlertCircleIcon} size={14} className="shrink-0 text-muted" aria-hidden="true" />
                  <span className="truncate">
                    {`${failedItems.length} ${failedItems.length === 1 ? "file" : "files"} didn’t upload`}
                  </span>
                  <button type="button" onClick={() => attachments.retryAllFailed()}>
                    Retry
                  </button>
                  <button type="button" onClick={handleSendWithoutFailed}>
                    {`Send without ${failedItems.length === 1 ? "it" : "them"}`}
                  </button>
                </>
              ) : held && pendingItems.length > 0 ? (
                <>
                  <span className="truncate">
                    {`Sends when ${pendingItems.length} ${pendingItems.length === 1 ? "file finishes" : "files finish"}`}
                  </span>
                  <button type="button" onClick={() => setHeld(false)}>
                    Cancel
                  </button>
                </>
              ) : (!online || waitingItems.length > 0) && pendingItems.length > 0 ? (
                <>
                  <AppIcon icon={WifiOff01Icon} size={14} className="shrink-0 text-muted" aria-hidden="true" />
                  <span className="truncate">Offline. Uploads carry on when you’re back.</span>
                </>
              ) : undoEntry ? (
                <>
                  <span className="truncate text-secondary">{`Removed ${undoEntry.name}`}</span>
                  <button type="button" onClick={handleUndoRemove}>
                    Undo
                  </button>
                </>
              ) : null}
            </div>
          </div>
          <div className="flex min-w-0 shrink items-center justify-end gap-2">
            {liveItems.length > 1 ? (
              <span className="hidden text-caption whitespace-nowrap text-muted tabular-nums @min-[420px]/chat:inline">
                {`${liveItems.length} files, ${formatCompactAttachmentSize(liveTotalBytes)}`}
              </span>
            ) : null}
            <ComposerModelPicker sessionId={sessionId} />
          </div>
        </div>

        <button
          type="button"
          onClick={() => {
            setSheet((prev) => !prev)
            editorRef.current?.commands.focus()
          }}
          aria-label={sheet ? "Collapse composer" : "Expand composer"}
          aria-expanded={sheet}
          className="hit-coarse absolute -top-4.25 left-1/2 z-20 grid h-6 w-15 -translate-x-1/2 cursor-pointer place-items-center border-0 bg-transparent opacity-0 transition-opacity duration-snap ease-out outline-none before:h-1 before:w-9 before:rounded-full before:bg-fill-ghost-hover before:content-[''] hover:before:bg-fill-secondary group-has-data-sheet/row:opacity-100 group-has-data-tall/row:opacity-100 focus-visible:opacity-100 pointer-fine:group-hover/row:opacity-100"
        />

        <div
          data-sheet={sheet ? "" : undefined}
          data-invalid={tooLong ? "" : undefined}
          data-tall={hasAttachments || sheet ? "" : undefined}
          className="group/field relative z-1 my-2 ms-0 flex min-w-0 flex-col items-stretch justify-end overflow-hidden [grid-area:field]"
        >
          <div className="flex min-w-0 flex-1 items-end ps-4 pe-1.5 pt-0 group-data-sheet/field:min-h-0 group-data-sheet/field:items-stretch">
            {!editorReady && (
              <textarea
                ref={plainTextareaRef}
                role="textbox"
                aria-multiline="true"
                rows={1}
                value={plainText}
                placeholder={placeholderText}
                aria-label={placeholderText}
                enterKeyHint="send"
                onFocus={() => {
                  onFocus?.()
                  activateEditor(true)
                }}
                onPointerDown={() => activateEditor(true)}
                onChange={(event) => {
                  const nextValue = event.currentTarget.value
                  updatePlainDraft(nextValue)
                  if (online) {
                    void edgeWarmer.maybeWarm({ text: nextValue, sessionId: sessionIdRef.current })
                  }
                  activateEditor(true)
                }}
                onPaste={(event) => {
                  const files = [...(event.clipboardData?.files ?? [])]
                  if (files.length > 0) {
                    event.preventDefault()
                    addFiles(files)
                  }
                  activateEditor(true)
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault()
                    submitLatest()
                  }
                }}
                className={cn(
                  "tk-scroll [scrollbar-gutter:stable] block h-7 min-h-7 min-w-0 flex-1 resize-none border-0 bg-transparent ps-0 pe-2 py-[calc((--spacing(7)-1lh)/2)] text-base pointer-fine:text-body leading-(--text-body--line-height) text-primary placeholder:text-muted caret-[var(--yk-caret)] outline-none",
                  sheet ? "h-[min(28rem,56dvh)] max-h-none" : "max-h-[min(14rem,40dvh)]",
                )}
              />
            )}
            <div
              ref={editorHostRef}
              onMouseDown={(event) => {
                if (event.target === event.currentTarget) {
                  event.preventDefault()
                  if (editorRef.current) {
                    editorRef.current.commands.focus("end")
                  } else {
                    plainTextareaRef.current?.focus()
                    activateEditor(true)
                  }
                }
              }}
              className={cn(
                "tk-scroll [scrollbar-gutter:stable] min-w-0 flex-1 cursor-text overflow-y-auto pe-2",
                sheet ? "h-[min(28rem,56dvh)] max-h-none" : "max-h-[min(14rem,40dvh)]",
                !editorReady && "hidden",
              )}
              data-edge-fade="y"
            />
          </div>
        </div>

        <ComposerSubmitActions
          sessionId={sessionId}
          blank={blank}
          tooLong={Boolean(tooLong)}
          held={held}
          queueProgress={queueProgress}
          pendingQuestionActions={questionController.primaryActions ?? undefined}
        />
      </form>

      {dragging && mainEl
        ? createPortal(
            <div
              data-drop-overlay=""
              className="bg-backdrop pointer-events-none absolute inset-1.5 z-35 flex flex-col items-center justify-center gap-1 rounded-3xl text-center backdrop-blur-sm [&_b]:text-body [&_b]:font-medium [&_b]:text-accent [&>span:last-child]:text-caption [&>span:last-child]:text-secondary"
              aria-hidden="true"
            >
              <span className="mb-2 flex gap-0 [&_i]:-mx-1 [&_i]:grid [&_i]:h-14 [&_i]:w-11.5 [&_i]:place-items-center [&_i]:rounded-xl [&_i]:bg-neutral [&_i]:text-primary [&_i]:shadow-md [&_i:first-child]:translate-x-2.5 [&_i:first-child]:translate-y-1 [&_i:first-child]:-rotate-10 [&_i:last-child]:-translate-x-2.5 [&_i:last-child]:translate-y-1 [&_i:last-child]:rotate-10">
                <i>
                  <AppIcon icon={File02Icon} className="size-4" />
                </i>
                <i>
                  <AppIcon icon={Image01Icon} className="size-4" />
                </i>
                <i>
                  <AppIcon icon={File02Icon} className="size-4" />
                </i>
              </span>
              <b>Drop files here</b>
              <span>{`Images, PDFs, docs, code, audio and video, up to ${limits["file-mb"]} MB each`}</span>
            </div>,
            mainEl,
          )
        : null}
      </div>
    </div>
  )
}
