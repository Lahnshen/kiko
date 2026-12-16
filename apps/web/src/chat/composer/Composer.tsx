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
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
  ComposerChipUploadStatus,
  fileAttachments,
  mediaAttachments,
  videoAttachments,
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
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogPopup, AlertDialogTitle } from "~/components/ui/alert-dialog"
import { Button } from "~/components/ui/button"
import { Menu, MenuContent, MenuItem, MenuTrigger } from "~/components/ui/menu"
import { behavior } from "~/lib/behavior"
import { idb } from "~/lib/idb"
import { isChunkLoadError, reloadOnceForChunkLoadError } from "~/lib/chunkReloadGuard"
import { limits } from "~/lib/limits"
import { reconnectNow } from "~/backend/calls"
import { openSignIn, refreshBackend } from "~/backend/actions"
import { reportAndNull } from "~/lib/expected"
import { isConnected, phaseCopy } from "~/backend/connection-model"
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
  isMedia,
  isVideo,
  nextPastedTextFileName,
  useAttachmentItems,
  withFiles,
  type Attachment,
  type AttachmentSnapshot,
  type AttachmentsStore,
  type Rejection,
} from "./attachments"
import type { MentionAttrs } from "./editor-kit"
import {
  buildExpandedImagePreview,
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

interface PendingChipInsertion {
  readonly draftKey: string
  readonly order: number
  from: number
  to: number
  lost: boolean
  readonly wasEmpty: boolean
}

const CHIP_INSERTION_META = "kiko:chip-insertion"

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
const pendingRefId = (key: string) => `${PENDING_REF}${key}`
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

  const copy = phaseCopy(connection, now)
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
  pendingQuestionActions,
}: {
  readonly sessionId: string
  readonly blank: boolean
  readonly tooLong: boolean
  readonly held: boolean
  readonly pendingQuestionActions?: PendingQuestionPrimaryActionsState | undefined
}) {
  const runActive = useThreadRunActive(sessionId)
  const canSend = !blank && !tooLong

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
              aria-label={held ? "Sending when files finish" : "Queue follow-up message"}
              title={held ? "Sending when files finish" : "Queue follow-up (Enter)"}
              data-held={held ? "" : undefined}
              className="hit-coarse relative inline-flex size-[30px] cursor-pointer items-center justify-center rounded-full border-0 [background:var(--yk-btn-primary)] text-white transition-colors duration-fast hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)]"
            >
              <AppIcon icon={ArrowUp02Icon} size={16} strokeWidth={1.75} />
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
          data-empty={!canSend ? "" : undefined}
          data-held={held ? "" : undefined}
          aria-label={held ? "Sending when files finish" : "Send message"}
          title={held ? "Sending when files finish" : "Send message (Enter)"}
          className={cn(
            "hit-coarse relative inline-flex size-[30px] cursor-pointer items-center justify-center rounded-full border-0 transition-colors duration-fast",
            held
              ? "[background:var(--yk-btn-primary)] text-white opacity-80"
              : canSend
                ? "[background:var(--yk-btn-primary)] text-white hover:[background:var(--yk-btn-primary-hover)] active:[background:var(--yk-btn-primary-pressed)]"
                : "pointer-events-none bg-control text-muted",
          )}
        >
          <AppIcon icon={ArrowUp02Icon} size={16} strokeWidth={1.75} />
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
  const { data: storedFiles = [] } = useStoredFilesQuery()
  const { data: workspaceTree } = useWorkspaceTreeDataQuery()
  const workspaceFiles = workspaceTree?.files ?? NO_ITEMS
  const workspaceFolders = workspaceTree?.folders ?? NO_ITEMS
  const { data: skillsData = [] } = useSkillsQuery()
  const { data: pluginsData = [] } = usePluginsQuery()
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
  const [trigger, setTrigger] = useState<ComposerTriggerMatch | null>(null)
  const [inlineFileIds, setInlineFileIds] = useState<ReadonlySet<string>>(() => new Set())
  const [stashed, setStashed] = useState<readonly PromptStashEntry[]>(() => loadStash())
  const [stashOpen, setStashOpen] = useState(false)
  const [editorRequested, setEditorRequested] = useState(() => drafts.has(sessionId))
  const [editorReady, setEditorReady] = useState(false)
  const [plainText, setPlainText] = useState("")
  const [pendingRemoveImage, setPendingRemoveImage] = useState<{
    readonly key: string
    readonly name: string
  } | null>(null)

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
  const insertedAttachmentsRef = useRef<Set<string>>(new Set())
  const submittedAttachmentKeysRef = useRef<Set<string>>(new Set())
  const resolvedAttachmentsRef = useRef<Set<string>>(new Set())
  const prevInlineIdsRef = useRef<Set<string>>(new Set())
  const programmaticAttachmentSyncRef = useRef(false)
  const retainedFilesRef = useRef<Map<string, AttachmentSnapshot>>(new Map())
  const pendingInsertionsRef = useRef<Map<string, PendingChipInsertion>>(new Map())
  const insertionOrderRef = useRef(0)
  const pasteAsTextRef = useRef(0)
  const pastedTextNamesRef = useRef<{ targetKey: string; names: Set<string> }>({
    targetKey: "",
    names: new Set(),
  })
  const attachmentMetaRef = useRef<
    Map<
      string,
      {
        readonly fileId: string | null
        readonly preview: string | null
        readonly name: string
        readonly size: number
        readonly file: File | null
      }
    >
  >(new Map())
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

  const pendingItems = useMemo(
    () => attachmentItems.filter((item) => item.status === "preparing" || item.status === "uploading"),
    [attachmentItems],
  )
  const failedItems = useMemo(
    () => attachmentItems.filter((item) => item.status === "failed"),
    [attachmentItems],
  )
  const blank = empty && attachmentItems.length === 0

  const noteComposer = useCallback((text: string, tone: "failed" | "mono" = "failed") => {
    setNote({ text, tone })
    clearTimeout(noteTimerRef.current)
    noteTimerRef.current = setTimeout(() => setNote(null), tone === "failed" ? C.noteErrorMs : C.noteMs)
  }, [])

  const refuse = useCallback(
    (rejected: readonly Rejection[]) => {
      if (rejected.length === 0) return
      const first = rejected[0]!
      noteComposer(
        rejected.length > 1 ? `${first.title}, and ${rejected.length - 1} more. ${first.hint}` : `${first.title}. ${first.hint}`,
      )
    },
    [noteComposer],
  )

  const addFiles = useCallback(
    (files: Iterable<File>) => {
      const list = Array.from(files)
      if (list.length === 0) return
      const ed = editorRef.current
      const capturedFrom = ed ? ed.state.selection.from : null
      const capturedTo = ed ? ed.state.selection.to : null
      const wasEmpty = ed ? ed.isEmpty : true
      const beforeKeys = new Set(attachmentsRef.current.items().map((entry) => entry.key))
      refuse(attachmentsRef.current.add(list))
      if (capturedFrom !== null && capturedTo !== null) {
        const added = attachmentsRef.current.items().filter((entry) => !beforeKeys.has(entry.key))
        const hasNonMediaInBatch = added.some((entry) => !isMedia(entry.name, entry.mime))
        for (const entry of added) {
          pendingInsertionsRef.current.set(entry.key, {
            draftKey: sessionIdRef.current,
            order: ++insertionOrderRef.current,
            from: capturedFrom,
            to: capturedTo,
            lost: false,
            wasEmpty: wasEmpty && !hasNonMediaInBatch,
          })
        }
      }
    },
    [refuse],
  )

  const activateEditor = useCallback((focusAfter = false) => {
    if (focusAfter) pendingFocusAfterBootRef.current = true
    setEditorRequested(true)
  }, [])

  const updatePlainDraft = useCallback((nextValue: string) => {
    plainTextRef.current = nextValue
    setPlainText(nextValue)
    setEmpty(nextValue.length === 0)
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
    setChars(value.length)
    setTooLong(getComposerPromptLengthValidationMessage(value, limits["prompt-chars"]))
  }, [])

  const scanInlineFiles = useCallback((syncDeletions = false) => {
    const ed = editorRef.current
    const ids = new Set<string>()
    ed?.state.doc.descendants((node) => {
      if (node.type.name === "mention" && node.attrs.kind === "file" && typeof node.attrs.value === "string") {
        const id = node.attrs.value.split("/", 1)[0]
        if (id) ids.add(id)
      }
    })
    if (syncDeletions && !programmaticAttachmentSyncRef.current) {
      const prevIds = prevInlineIdsRef.current
      for (const oldId of prevIds) {
        if (ids.has(oldId)) continue
        const target = attachmentsRef.current
          .items()
          .find((entry) => pendingRefId(entry.key) === oldId || entry.fileId === oldId)
        if (!target) continue
        // Asymmetric image deletion (matches t3code): deleting an inline image chip keeps the image
        // attached in ComposerAttachmentMediaRow until explicitly removed from the strip.
        if (isImage(target.name, target.mime)) continue
        const snap = attachmentsRef.current.snapshot(target.key)
        if (snap) {
          retainedFilesRef.current.set(pendingRefId(target.key), snap)
          if (target.fileId) retainedFilesRef.current.set(target.fileId, snap)
        }
        insertedAttachmentsRef.current.delete(target.key)
        resolvedAttachmentsRef.current.delete(target.key)
        pendingInsertionsRef.current.delete(target.key)
        attachmentMetaRef.current.delete(target.key)
        attachmentsRef.current.remove(target.key)
      }
      // Undo restoration: if Cmd/Ctrl+Z brings back a previously deleted non-image file chip,
      // restore its retained AttachmentSnapshot without losing its File or uploaded fileId.
      for (const id of ids) {
        const live = attachmentsRef.current
          .items()
          .some((entry) => pendingRefId(entry.key) === id || entry.fileId === id)
        if (live) continue
        const retained = retainedFilesRef.current.get(id)
        if (!retained) continue
        if (attachmentsRef.current.restore(retained)) {
          insertedAttachmentsRef.current.add(retained.key)
          if (retained.fileId && id === retained.fileId) {
            resolvedAttachmentsRef.current.add(retained.key)
          }
          const restored = attachmentsRef.current.items().find((entry) => entry.key === retained.key)
          if (restored) {
            rememberFileSize(id, restored.size, restored.preview)
            if (restored.fileId) rememberFileSize(restored.fileId, restored.size, restored.preview)
            attachmentMetaRef.current.set(restored.key, {
              fileId: restored.fileId,
              preview: restored.preview,
              name: restored.name,
              size: restored.size,
              file: restored.file,
            })
          }
        }
      }
    }
    prevInlineIdsRef.current = ids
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
      scanInlineFiles(false)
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

  const adoptInlineAttachments = useCallback(() => {
    const ids = scanInlineFiles(false)
    insertedAttachmentsRef.current.clear()
    resolvedAttachmentsRef.current.clear()
    attachmentMetaRef.current.clear()
    for (const item of attachmentsRef.current.items()) {
      if (ids.has(pendingRefId(item.key))) insertedAttachmentsRef.current.add(item.key)
      if (item.fileId && ids.has(item.fileId)) {
        insertedAttachmentsRef.current.add(item.key)
        resolvedAttachmentsRef.current.add(item.key)
      }
      attachmentMetaRef.current.set(item.key, {
        fileId: item.fileId,
        preview: item.preview,
        name: item.name,
        size: item.size,
        file: item.file,
      })
    }
  }, [scanInlineFiles])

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
      adoptInlineAttachments()
    },
    [adoptInlineAttachments, syncEditorMetrics],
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

  const removeInlineFileChip = useCallback(
    (fileId: string | null | undefined, pendingKey?: string) => {
      const ed = editorRef.current
      if (!ed) return
      const prefixes = [fileId ? `${fileId}/` : null, pendingKey ? `${pendingRefId(pendingKey)}/` : null].filter(
        (p): p is string => p !== null,
      )
      if (prefixes.length === 0) return
      const { state } = ed
      let tr = state.tr
      const ranges: Array<[number, number]> = []
      state.doc.descendants((node, pos) => {
        if (
          node.type.name === "mention" &&
          node.attrs.kind === "file" &&
          typeof node.attrs.value === "string" &&
          prefixes.some((prefix) => node.attrs.value.startsWith(prefix))
        ) {
          ranges.push([pos, pos + node.nodeSize])
        }
      })
      for (let i = ranges.length - 1; i >= 0; i -= 1) {
        const [from, to] = ranges[i]!
        const end = state.doc.textBetween(to, Math.min(to + 1, state.doc.content.size), "", "") === " " ? to + 1 : to
        tr = tr.delete(from, end)
      }
      if (tr.docChanged) {
        programmaticAttachmentSyncRef.current = true
        ed.view.dispatch(tr.setMeta(PROGRAM_EDIT, true))
        programmaticAttachmentSyncRef.current = false
        scanInlineFiles(false)
      }
    },
    [scanInlineFiles],
  )

  const insertInlineAttachment = useCallback(
    (refId: string, name: string, size?: number, preview?: string | null, attachmentKey?: string) => {
      const ed = editorRef.current
      if (!ed) return false
      if (size || preview) rememberFileSize(refId, size ?? 0, preview)
      const value = `${refId}/${name}`
      const tracker = attachmentKey ? pendingInsertionsRef.current.get(attachmentKey) : undefined
      if (attachmentKey) pendingInsertionsRef.current.delete(attachmentKey)

      const mentionType = ed.state.schema.nodes.mention
      if (tracker && !tracker.lost && tracker.draftKey === sessionIdRef.current && mentionType) {
        const { state } = ed
        const docSize = state.doc.content.size
        const from = Math.max(0, Math.min(tracker.from, docSize))
        const to = Math.max(from, Math.min(tracker.to, docSize))
        const $from = state.doc.resolve(from)
        if ($from.parent.type.contentMatch.matchType(mentionType) !== null) {
          const content = [mentionType.create({ kind: "file", value, label: name }), state.schema.text(" ")]
          const textBefore =
            $from.parentOffset > 0 ? $from.parent.textBetween($from.parentOffset - 1, $from.parentOffset, "", "\ufffc") : ""
          if (textBefore && !/\s/.test(textBefore)) {
            content.unshift(state.schema.text(" "))
          }
          const tr = state.tr.replaceWith(from, to, content)
          const end = tr.mapping.map(to, 1)
          tr.setMeta(PROGRAM_EDIT, true).setMeta(CHIP_INSERTION_META, { order: tracker.order, from, end })
          programmaticAttachmentSyncRef.current = true
          ed.view.dispatch(tr)
          programmaticAttachmentSyncRef.current = false
          scanInlineFiles(false)
          return true
        }
      }

      programmaticAttachmentSyncRef.current = true
      ed.chain()
        .setMeta(PROGRAM_EDIT, true)
        .focus()
        .insertContent([
          { type: "mention", attrs: { kind: "file", value, label: name } },
          { type: "text", text: " " },
        ])
        .run()
      programmaticAttachmentSyncRef.current = false
      scanInlineFiles(false)
      return true
    },
    [scanInlineFiles],
  )

  const resolveInlineAttachment = useCallback(
    (key: string, fileId: string, name: string, size?: number, preview?: string | null) => {
      const ed = editorRef.current
      if (!ed) return
      if (size || preview) rememberFileSize(fileId, size ?? 0, preview)
      const oldPrefix = `${pendingRefId(key)}/`
      const nextValue = `${fileId}/${name}`
      const { state } = ed
      let tr = state.tr
      state.doc.descendants((node, pos) => {
        if (
          node.type.name === "mention" &&
          node.attrs.kind === "file" &&
          typeof node.attrs.value === "string" &&
          node.attrs.value.startsWith(oldPrefix)
        ) {
          tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, value: nextValue, label: name })
        }
      })
      if (tr.docChanged) {
        programmaticAttachmentSyncRef.current = true
        ed.view.dispatch(tr.setMeta(PROGRAM_EDIT, true))
        programmaticAttachmentSyncRef.current = false
        scanInlineFiles(false)
      }
    },
    [scanInlineFiles],
  )

  const updateInlineAttachmentChip = useCallback(
    (key: string, oldFileId: string | null, item: Attachment) => {
      const ed = editorRef.current
      if (!ed) return
      const refId = item.fileId ?? pendingRefId(key)
      if (item.size || item.preview) {
        rememberFileSize(pendingRefId(key), item.size, item.preview)
        if (item.fileId) rememberFileSize(item.fileId, item.size, item.preview)
      }
      const prefixes = [`${pendingRefId(key)}/`, ...(oldFileId ? [`${oldFileId}/`] : [])]
      const nextValue = `${refId}/${item.name}`
      const { state } = ed
      let tr = state.tr
      state.doc.descendants((node, pos) => {
        if (
          node.type.name === "mention" &&
          node.attrs.kind === "file" &&
          typeof node.attrs.value === "string" &&
          prefixes.some((prefix) => node.attrs.value.startsWith(prefix)) &&
          (node.attrs.value !== nextValue || node.attrs.label !== item.name)
        ) {
          tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, value: nextValue, label: item.name })
        }
      })
      if (tr.docChanged) {
        programmaticAttachmentSyncRef.current = true
        ed.view.dispatch(tr.setMeta(PROGRAM_EDIT, true))
        programmaticAttachmentSyncRef.current = false
        scanInlineFiles(false)
      } else if (item.preview && editorHostRef.current) {
        for (const chip of editorHostRef.current.querySelectorAll<HTMLElement>('[data-mention][data-kind="file"]')) {
          if (!prefixes.some((prefix) => chip.dataset.value?.startsWith(prefix))) continue
          const thumb = chip.querySelector<HTMLImageElement>("img")
          if (thumb) thumb.src = item.preview
        }
      }
    },
    [scanInlineFiles],
  )

  const submit = useCallback(() => {
    const ed = editorRef.current
    if (!ed) {
      const body = plainTextRef.current.trim()
      if (questionControllerRef.current.onComposerSubmit(body)) {
        return
      }
      const currentAttachments = attachmentsRef.current
      const items = currentAttachments.items()
      const lengthErr = getComposerPromptLengthValidationMessage(plainTextRef.current, limits["prompt-chars"])
      if ((!body && items.length === 0) || lengthErr) {
        return
      }
      const broken = items.filter((item) => item.status === "failed")
      for (const item of broken) currentAttachments.retry(item.key)
      const waiting = currentAttachments
        .items()
        .filter((item) => item.status === "preparing" || item.status === "uploading")
      if (waiting.length > 0) {
        setHeld(true)
        return
      }
      setHeld(false)
      const uploadedFiles = currentAttachments.files()
      const expandedBody = expandPluginSlashCommand(body, pluginsData)
      const bodyText = withFiles(expandedBody, uploadedFiles)
      const quote = quoteFor(sessionIdRef.current)
      const outgoing = withQuote(quote, bodyText)
      edgeWarmer.noteActivity(sessionIdRef.current)
      void sendMessage(sessionIdRef.current, outgoing)
      if (quote) clearQuote(sessionIdRef.current)
      for (const item of items) submittedAttachmentKeysRef.current.add(item.key)
      currentAttachments.clear()
      updatePlainDraft("")
      if (sheetRef.current) setSheet(false)
      plainTextareaRef.current?.focus()
      return
    }
    // Resolve ready `pending:` chips to their uploaded file ids synchronously,
    // before reading the body: the attachment-sync effect may not have swapped
    // them yet, and a missed swap would send the literal `pending:<key>` ref.
    for (const item of attachmentsRef.current.items()) {
      if (item.status === "ready" && item.fileId) {
        resolveInlineAttachment(item.key, item.fileId, item.name, item.size, item.preview)
      }
    }
    const body = readMarkdown()
    if (questionControllerRef.current.onComposerSubmit(body)) {
      return
    }
    const currentAttachments = attachmentsRef.current
    const items = currentAttachments.items()
    const lengthErr = getComposerPromptLengthValidationMessage(ed.getText(), limits["prompt-chars"])
    if ((!body && items.length === 0) || lengthErr) {
      return
    }
    const broken = items.filter((item) => item.status === "failed")
    for (const item of broken) currentAttachments.retry(item.key)
    const waiting = currentAttachments
      .items()
      .filter((item) => item.status === "preparing" || item.status === "uploading")
    if (waiting.length > 0) {
      setHeld(true)
      return
    }
    setHeld(false)
    const inline = scanInlineFiles(false)
    const uploadedFiles = currentAttachments.files()
    const unreferenced = uploadedFiles.filter((file) => !inline.has(file.id) || isMedia(file.name))
    const expandedBody = expandPluginSlashCommand(body, pluginsData)
    const bodyText = withFiles(expandedBody, unreferenced)
    const quote = quoteFor(sessionIdRef.current)
    const outgoing = withQuote(quote, bodyText)

    edgeWarmer.noteActivity(sessionIdRef.current)
    void sendMessage(sessionIdRef.current, outgoing)

    if (quote) clearQuote(sessionIdRef.current)
    // From here the keys are sent: the attachment-sync effect must never
    // re-insert their chips into the fresh draft.
    for (const item of items) submittedAttachmentKeysRef.current.add(item.key)
    insertedAttachmentsRef.current.clear()
    resolvedAttachmentsRef.current.clear()
    retainedFilesRef.current.clear()
    pendingInsertionsRef.current.clear()
    attachmentMetaRef.current.clear()
    pastedTextNamesRef.current = { targetKey: sessionIdRef.current, names: new Set() }
    currentAttachments.clear()
    historyRef.current = null
    stashDraftTextRef.current = ""
    loadDraftDoc(undefined)
    saveDraft(sessionIdRef.current)
    if (sheetRef.current) setSheet(false)
    ed.view.focus()
  }, [edgeWarmer, loadDraftDoc, pluginsData, readMarkdown, resolveInlineAttachment, saveDraft, scanInlineFiles, updatePlainDraft])
  const submitLatest = useStableCallback(submit)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- sends the held message once the uploads it waits on settle in the attachment store
  useEffect(() => {
    if (!held || pendingItems.length > 0) return
    if (failedItems.length > 0) {
      setHeld(false)
    } else {
      submit()
    }
  }, [held, pendingItems.length, failedItems.length, submit])

  // Sync attachments into inline TipTap chips, update chips on in-place replacements,
  // and swap pending:<key> -> fileId on upload completion.
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- mirrors the attachment store into the TipTap document as inline chips
  useEffect(() => {
    if (!editorReady || !editorRef.current) return
    if (shownKeyRef.current !== sessionId) return
    const ed = editorRef.current
    const liveKeys = new Set(attachmentItems.map((item) => item.key))
    for (const key of pendingInsertionsRef.current.keys()) {
      if (!liveKeys.has(key)) pendingInsertionsRef.current.delete(key)
    }
    for (const key of attachmentMetaRef.current.keys()) {
      if (!liveKeys.has(key)) attachmentMetaRef.current.delete(key)
    }
    // Process non-media files before media files when dropped together so non-media chips insert cleanly.
    const ordered = [
      ...attachmentItems.filter((item) => !isMedia(item.name, item.mime)),
      ...attachmentItems.filter((item) => isMedia(item.name, item.mime)),
    ]
    for (const item of ordered) {
      // A submitted key whose clear has not landed yet must not be re-inserted.
      if (submittedAttachmentKeysRef.current.has(item.key)) continue
      if (item.status === "failed") {
        pendingInsertionsRef.current.delete(item.key)
        continue
      }
      const prevMeta = attachmentMetaRef.current.get(item.key)
      if (!insertedAttachmentsRef.current.has(item.key)) {
        // Wait for raster images to finish preparing so HEIC conversion & duplicate dedup settle
        // before inserting an inline chip (paste-time caret tracking preserves the exact paste spot).
        if (isImage(item.name, item.mime) && item.status === "preparing") continue
        insertedAttachmentsRef.current.add(item.key)
        const tracker = pendingInsertionsRef.current.get(item.key)
        // t3code (useComposerAttachmentIntake): a photo or video gets an inline chip when the prompt already holds
        // text or another inline chip; on its own in an empty composer it is just the thumbnail tile.
        if (isMedia(item.name, item.mime) && (tracker ? tracker.wasEmpty : ed.isEmpty)) {
          pendingInsertionsRef.current.delete(item.key)
          attachmentMetaRef.current.set(item.key, {
            fileId: item.fileId,
            preview: item.preview,
            name: item.name,
            size: item.size,
            file: item.file,
          })
          continue
        }
        const refId = item.fileId ?? pendingRefId(item.key)
        if (item.fileId) resolvedAttachmentsRef.current.add(item.key)
        insertInlineAttachment(refId, item.name, item.size, item.preview, item.key)
      } else if (
        prevMeta &&
        (prevMeta.file !== item.file ||
          prevMeta.preview !== item.preview ||
          prevMeta.name !== item.name ||
          prevMeta.size !== item.size)
      ) {
        if (!item.fileId) resolvedAttachmentsRef.current.delete(item.key)
        updateInlineAttachmentChip(item.key, prevMeta.fileId, item)
      } else if (item.fileId && !resolvedAttachmentsRef.current.has(item.key)) {
        resolvedAttachmentsRef.current.add(item.key)
        resolveInlineAttachment(item.key, item.fileId, item.name, item.size, item.preview)
      }
      attachmentMetaRef.current.set(item.key, {
        fileId: item.fileId,
        preview: item.preview,
        name: item.name,
        size: item.size,
        file: item.file,
      })
    }
  }, [
    attachmentItems,
    editorReady,
    sessionId,
    insertInlineAttachment,
    resolveInlineAttachment,
    updateInlineAttachmentChip,
  ])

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
    attachmentsRef.current.clear()
    insertedAttachmentsRef.current.clear()
    resolvedAttachmentsRef.current.clear()
    retainedFilesRef.current.clear()
    pendingInsertionsRef.current.clear()
    attachmentMetaRef.current.clear()
    clearQuote(sessionIdRef.current)
    loadDraftDoc(undefined)
    saveDraft(sessionIdRef.current)
    editorRef.current?.view.focus()
  }, [loadDraftDoc, noteComposer, readMarkdown, saveDraft, stashed.length])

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
      addFiles([new File([value], fileName, { type: "text/plain;charset=utf-8" })])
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
    const retainedFiles = retainedFilesRef.current
    const pendingInsertions = pendingInsertionsRef.current
    const attachmentMeta = attachmentMetaRef.current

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
          if (transaction.docChanged && pendingInsertionsRef.current.size > 0) {
            const insertionMeta = transaction.getMeta(CHIP_INSERTION_META) as
              | { readonly order: number; readonly from: number; readonly end: number }
              | undefined
            const activeSession = sessionIdRef.current
            for (const tracker of pendingInsertionsRef.current.values()) {
              if (tracker.lost || tracker.draftKey !== activeSession) continue
              const followsEarlier = insertionMeta !== undefined && insertionMeta.order < tracker.order
              const start = transaction.mapping.mapResult(tracker.from, followsEarlier ? 1 : -1)
              const end = transaction.mapping.mapResult(tracker.to, followsEarlier ? 1 : -1)
              if (followsEarlier && tracker.from === tracker.to && tracker.from === insertionMeta.from) {
                tracker.from = insertionMeta.end
                tracker.to = insertionMeta.end
              } else {
                if (start.deletedAcross || end.deletedAcross) tracker.lost = true
                tracker.from = start.pos
                tracker.to = start.deletedAfter || end.deletedBefore ? start.pos : end.pos
              }
            }
          }
        },
        onUpdate: ({ editor: next, transaction }) => {
          if (historyRef.current && !recallingRef.current && next.getMarkdown() !== recalledRef.current) {
            historyRef.current = null
          }
          // A held send is cancelled by the user typing, not by our own
          // programmatic chip swaps (pending: -> fileId) landing mid-upload.
          const isProgrammaticEdit =
            Boolean(transaction.getMeta(PROGRAM_EDIT)) ||
            programmaticAttachmentSyncRef.current ||
            recallingRef.current
          if (heldRef.current && !isProgrammaticEdit) setHeld(false)
          if (transaction.docChanged) {
            const isProgram = Boolean(transaction.getMeta(PROGRAM_EDIT))
            scanInlineFilesEvent(!isProgram)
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
        pendingInsertAtRef.current = false
        ed.chain().insertContent({ type: "text", text: ed.isEmpty ? "@" : " @" }).run()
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
      retainedFiles.clear()
      pendingInsertions.clear()
      attachmentMeta.clear()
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
    setPendingRemoveImage(null)
    historyRef.current = null
    stashDraftTextRef.current = ""
    retainedFilesRef.current.clear()
    pendingInsertionsRef.current.clear()
    pastedTextNamesRef.current = { targetKey: sessionId, names: new Set() }
    shownKeyRef.current = sessionId
    const cached = drafts.get(sessionId)
    if (editorRef.current.isEmpty || prevKey !== sessionId) {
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
  }, [sessionId, editorReady, loadDraftDoc, saveDraft, activateEditor, updatePlainDraft])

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

  const mediaList = useMemo(() => mediaAttachments(attachmentItems), [attachmentItems])
  const videoList = useMemo(() => videoAttachments(attachmentItems), [attachmentItems])
  const uninlinedFiles = useMemo(
    () =>
      fileAttachments(attachmentItems).filter(
        (f) => !inlineFileIds.has(pendingRefId(f.key)) && (!f.fileId || !inlineFileIds.has(f.fileId)),
      ),
    [attachmentItems, inlineFileIds],
  )
  const showAttachmentStrip = mediaList.length > 0 || videoList.length > 0 || uninlinedFiles.length > 0

  const handleRemoveAttachment = useCallback(
    (key: string) => {
      const target = attachments.items().find((entry) => entry.key === key)
      insertedAttachmentsRef.current.delete(key)
      resolvedAttachmentsRef.current.delete(key)
      pendingInsertionsRef.current.delete(key)
      attachmentMetaRef.current.delete(key)
      retainedFilesRef.current.delete(pendingRefId(key))
      if (target?.fileId) retainedFilesRef.current.delete(target.fileId)
      removeInlineFileChip(target?.fileId, key)
      attachments.remove(key)
    },
    [attachments, removeInlineFileChip],
  )

  const handleRemoveImage = useCallback(
    (key: string) => {
      const target = attachments.items().find((entry) => entry.key === key)
      if (!target) return
      const inlineIds = scanInlineFiles(false)
      const isReferenced =
        inlineIds.has(pendingRefId(target.key)) ||
        (target.fileId !== null && inlineIds.has(target.fileId))
      if (!isReferenced) {
        handleRemoveAttachment(key)
        return
      }
      setPendingRemoveImage({ key: target.key, name: target.name })
    },
    [attachments, handleRemoveAttachment, scanInlineFiles],
  )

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
    const allItems = attachmentsRef.current.items()
    const matched = allItems.find(
      (entry) => pendingRefId(entry.key) === refId || entry.fileId === refId || entry.key === refId,
    )
    if (matched) {
      if (isImage(matched.name, matched.mime)) {
        const preview = buildExpandedImagePreview(mediaAttachments(allItems), matched.key)
        if (preview) handleExpandPreview(preview, element)
        return
      }
      if (isVideo(matched.name, matched.mime)) {
        const preview = buildExpandedImagePreview([matched], matched.key)
        if (preview) handleExpandPreview(preview, element)
        return
      }
      handlePreviewFile(matched.key, element)
      return
    }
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
      className="group/composer glass-composer-dock chat-composer-lane shrink-0 pb-[calc(0.75rem+env(safe-area-inset-bottom))] [--chat-composer-drawer-inset:1.25rem] [--chat-composer-glass-surface:var(--cds-surface-popover)]"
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

      {held && pendingItems.length > 0 ? (
        <ComposerBannerAttachment>
          <ComposerNotice
            icon={<AppIcon icon={Attachment01Icon} className="size-3.5" aria-hidden="true" />}
            title={`Waiting for ${pendingItems.length === 1 ? "attachment" : `${pendingItems.length} attachments`} to finish uploading…`}
            actions={
              <Button type="button" variant="ghost-muted" size="xs" onClick={() => setHeld(false)}>
                Cancel
              </Button>
            }
          />
        </ComposerBannerAttachment>
      ) : null}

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
            ? "[grid-template-areas:'reply_reply'_'field_send'_'plus_plus']"
            : "[grid-template-areas:'field_send'_'plus_plus']",
        )}
      >
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none min-h-[44px] self-stretch rounded-[var(--yk-radius-composer)] bg-[var(--yk-composer)] transition-colors duration-base group-focus-within/row:bg-[var(--yk-composer-focus)]",
            activeQuote ? "[grid-area:1/1/3/3]" : "[grid-area:1/1/2/3]",
            (dragging || draggingMention || composerMentionDragOver) && "bg-[var(--yk-composer-focus)]",
          )}
        />

        <ReplyBar sessionId={sessionId} onCancel={handleCancelReply} />

        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={handleFileInputChange}
        />

        <div className="mt-1.5 flex items-center justify-between gap-2 px-1.5 [grid-area:plus]">
          <Menu open={plusOpen} onOpenChange={setPlusOpen}>
            <MenuTrigger
              type="button"
              data-composer-plus=""
              aria-label="Add context"
              title="Add"
              className="hit-coarse relative inline-flex size-7 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-secondary transition-colors duration-fast outline-none hover:bg-hover hover:text-primary active:bg-pressed aria-expanded:bg-hover aria-expanded:text-primary"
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
          <ComposerModelPicker sessionId={sessionId} />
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
          data-tall={showAttachmentStrip || sheet ? "" : undefined}
          className="group/field relative z-1 my-2 ms-0 flex min-w-0 flex-col items-stretch justify-end overflow-hidden [grid-area:field]"
        >
          {attachmentItems.map((item) => (
            <ComposerChipUploadStatus
              key={item.key}
              item={item}
              refId={item.fileId ?? pendingRefId(item.key)}
              root={editorHostRef.current}
            />
          ))}

          {showAttachmentStrip ? (
            <div className="flex-none px-3.25 pt-2" data-composer-attachments="">
              <ComposerAttachmentMediaRow
                images={mediaList}
                videos={videoList}
                onRemoveFile={handleRemoveAttachment}
                onExpandImage={handleExpandPreview}
                onRemoveImage={handleRemoveImage}
                onRetry={(key) => attachments.retry(key)}
              />
              <ComposerAttachmentFileList
                files={uninlinedFiles}
                onPreviewFile={handlePreviewFile}
                onRemoveFile={handleRemoveAttachment}
                onRetry={(key) => attachments.retry(key)}
              />
            </div>
          ) : null}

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
          pendingQuestionActions={questionController.primaryActions ?? undefined}
        />
      </form>

      <AlertDialog
        open={pendingRemoveImage !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemoveImage(null)
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingRemoveImage
                ? `Remove ${pendingRemoveImage.name} from the message?`
                : "Remove this image from the message?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              It is referenced in your text; removing it also removes every reference.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button type="button" variant="secondary" />}>Cancel</AlertDialogClose>
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                if (!pendingRemoveImage) return
                const targetKey = pendingRemoveImage.key
                setPendingRemoveImage(null)
                handleRemoveAttachment(targetKey)
                editorRef.current?.view.focus()
              }}
            >
              Remove
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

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
