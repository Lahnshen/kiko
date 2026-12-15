import { formatMention } from "@kiko/protocol"

const COMPOSER_MENTION_DRAG_TYPE = "application/x-t3code-composer-mention"
const KIKO_TREE_DRAG_TYPE = "application/x-kiko-tree-item"

export interface TreeDragItemPayload {
  readonly source: "workspace" | "file"
  readonly kind: "file" | "directory"
  readonly path?: string
  readonly fileId?: string
  readonly name: string
  readonly mime?: string
  readonly size?: number
}

export interface TreeDragPayload {
  readonly items: readonly TreeDragItemPayload[]
}

export type ComposerMentionInserter = (items: readonly TreeDragItemPayload[]) => boolean

const mentionInserters = new Map<string, ComposerMentionInserter>()

export function registerComposerMentionInserter(
  sessionId: string,
  inserter: ComposerMentionInserter,
): () => void {
  mentionInserters.set(sessionId, inserter)
  return () => {
    if (mentionInserters.get(sessionId) === inserter) {
      mentionInserters.delete(sessionId)
    }
  }
}

export function insertMentionIntoActiveComposer(
  items: readonly TreeDragItemPayload[],
  preferredSessionId?: string | null,
): boolean {
  if (items.length === 0) return false
  if (preferredSessionId) {
    const preferred = mentionInserters.get(preferredSessionId)
    if (preferred && preferred(items)) return true
  }
  for (const inserter of mentionInserters.values()) {
    if (inserter(items)) return true
  }
  return false
}

export function formatTreeItemMention(item: TreeDragItemPayload): string | null {
  if (item.kind === "directory") {
    return item.path ? formatMention("folder", item.path) : null
  }
  if (item.source === "file" && item.fileId) {
    return formatMention("file", `${item.fileId}/${item.name}`)
  }
  return item.path ? formatMention("file", item.path) : null
}

interface FileTreeDragTransfer {
  setData(format: string, data: string): void
}

export interface FileTreeDragStartEvent {
  readonly dataTransfer: FileTreeDragTransfer | null
  composedPath(): ReadonlyArray<unknown>
}

export interface FileTreeDragMentionHost {
  resolveDragItem(treePath: string): TreeDragItemPayload | null
}

export interface FileTreeDragMentionController {
  isDragInProgress(): boolean
  handleSelectionChange(selectedPaths: ReadonlyArray<string>): void
  handleDragStart(event: FileTreeDragStartEvent): void
  handleDragEnd(deselect: (treePath: string) => void): void
}

const itemPathOf = (node: unknown): string | null => {
  if (typeof node !== "object" || node === null) return null
  const element = node as { getAttribute?: (name: string) => string | null }
  return typeof element.getAttribute === "function" ? element.getAttribute("data-item-path") : null
}

export function createFileTreeDragMentionController(
  host: FileTreeDragMentionHost,
): FileTreeDragMentionController {
  let selection: ReadonlyArray<string> = []
  let draggedPaths: ReadonlyArray<string> = []

  return {
    isDragInProgress: () => draggedPaths.length > 0,
    handleSelectionChange(selectedPaths) {
      selection = selectedPaths
    },
    handleDragStart(event) {
      if (event.dataTransfer === null) return
      let itemPath: string | null = null
      for (const node of event.composedPath()) {
        itemPath = itemPathOf(node)
        if (itemPath !== null) break
      }
      if (itemPath === null) return

      const dragged = selection.includes(itemPath) ? selection : [itemPath]
      const items: TreeDragItemPayload[] = []
      const mentions: string[] = []
      for (const rawPath of dragged) {
        const item = host.resolveDragItem(rawPath)
        if (!item) continue
        items.push(item)
        const wire = formatTreeItemMention(item)
        if (wire) mentions.push(wire)
      }
      if (items.length === 0) return

      draggedPaths = dragged
      if (mentions.length > 0) {
        event.dataTransfer.setData(COMPOSER_MENTION_DRAG_TYPE, mentions.join(" "))
      }
      const payload: TreeDragPayload = { items }
      event.dataTransfer.setData(KIKO_TREE_DRAG_TYPE, JSON.stringify(payload))
    },
    handleDragEnd(deselect) {
      if (draggedPaths.length === 0) return
      for (const path of draggedPaths) {
        deselect(path)
      }
      draggedPaths = []
    },
  }
}
