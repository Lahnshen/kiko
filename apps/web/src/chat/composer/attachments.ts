import { useSyncExternalStore } from "react"
import { formatAttachmentSize } from "@kiko/client/chat/attachmentFormat"
import {
  classifyComposerAttachmentFile,
  composerImageDedupKey,
  readComposerImageBytes,
} from "@kiko/client/chat/composerAttachmentFiles"
import { isSvgAttachment } from "@kiko/client/shared/image"
import { videoMimeType } from "@kiko/client/shared/video"
import { isHeicImageFile, prepareImageForAttachment } from "@kiko/client/timeline/lib/imageCompression"
import type { FileMeta } from "@kiko/protocol"
import {
  MULTIPART_THRESHOLD_BYTES,
  SMALL_FILE_FAST_PATH_BYTES,
  computeFileSha256Hex,
  uploadFileFast,
  uploadFileMultipart,
} from "../../lib/fast-upload"
import { limits } from "~/lib/limits"
import { PresignedUploadError, uploadFileDirectOrFallback } from "../../lib/presigned-upload"
import { previewKind } from "./preview-kind"

/** t3code's byte-based threshold for folding large clipboard text pastes into an attached `.txt` file. */
const PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES = 32 * 1024

const pastedTextEncoder = new TextEncoder()

/** Whether `text` reaches or exceeds `PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES` in UTF-8. */
export function exceedsPastedTextByteThreshold(text: string): boolean {
  if (text.length === 0) return false
  return (
    text.length >= PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES ||
    pastedTextEncoder.encode(text).byteLength >= PASTED_TEXT_ATTACHMENT_THRESHOLD_BYTES
  )
}

/**
 * Picks the next unused pasted-text filename (`pasted-text.txt`, `pasted-text-2.txt`, `pasted-text-3.txt`, …),
 * matching t3code's `packages/client-runtime/src/textPaste.ts`.
 */
export function nextPastedTextFileName(existingNames: Iterable<string>): string {
  const names = new Set<string>()
  for (const name of existingNames) names.add(name.toLowerCase())
  if (!names.has("pasted-text.txt")) {
    return "pasted-text.txt"
  }
  for (let sequence = 2; ; sequence += 1) {
    const candidate = `pasted-text-${sequence}.txt`
    if (!names.has(candidate)) {
      return candidate
    }
  }
}

/**
 * t3code's attachment lifecycle (lib/attachmentUploadState.ts AttachmentUploadState, with preparingComposerImages for the
 * step before it): preparing while prepareImageForAttachment runs, then uploading, ready or failed with its reason.
 */
export type AttachmentStatus = "preparing" | "uploading" | "ready" | "failed"

export interface Attachment {
  readonly key: string
  readonly name: string
  readonly size: number
  readonly mime: string
  readonly preview: string | null
  readonly status: AttachmentStatus
  readonly progress: number
  /** t3code's failed upload reason (attachmentUploadFailureText), shown in the retry button's tooltip. */
  readonly error: string | null
  readonly fileId: string | null
  /** The bytes the tile thumbnails and the lightbox can paint before the upload lands (t3code's ComposerImageAttachment.file). */
  readonly file: File | null
}

export interface Rejection {
  readonly title: string
  readonly hint: string
}

/** A kiko-file link (legacy messages may carry `tock-file:`; parsers accept both); its name escapes Markdown's [ ] * _ ` and \ (withFiles), so a name keeps every character it had. */
const LINK = /\[((?:\\.|[^\]\\\n])+)\]\((?:kiko|tock)-file:([\w-]+)\)/g
const MB = 1024 * 1024
/** HEIC is a kind of its own here: attachments converts it to JPEG before upload (heic-to), and preview-kind's table predates it. */
const HEIC = /\.(heic|heif)$/i

/**
 * t3code's rule for what a picture is (t3code:apps/web/src/components/chat/composerAttachmentFiles.ts:
 * classifyComposerAttachmentFile): a supported image type on the image path, an SVG or a TIFF on the file path.
 */
export const isImage = (name: string, mime = "") =>
  classifyComposerAttachmentFile({ name, type: mime }) === "image" ||
  (mime === "" && previewKind(name, mime) === "image")
/** t3code:apps/web/src/types.ts:71-73 (isVideoAttachment) on the same attachment facts. */
export const isVideo = (name: string, mime = "") => videoMimeType({ name, mimeType: mime }) !== null
/** Photos and videos: the attachments a sent bubble draws as thumbnails. */
export const isMedia = (name: string, mime = "") => isImage(name, mime) || isVideo(name, mime)
export const extension = (name: string) => (/\.([a-z0-9]{1,8})$/i.exec(name)?.[1] ?? "file").toUpperCase()
export const fileUrl = (id: string) => `/api/files/${encodeURIComponent(id)}`

/** Files ride in the message text as kiko-file links, so the model sees the id it can read with file_read. */
export const withFiles = (text: string, files: readonly { name: string; id: string }[]) =>
  [
    text.trim(),
    files.map((file) => `[${file.name.replace(/[[\]*_`\\]/g, "\\$&")}](kiko-file:${file.id})`).join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n")

const FILE_LINE = /^\s*(\[(?:\\.|[^\]\\\n])+\]\((?:kiko|tock)-file:[\w-]+\)\s*)+$/

export function splitFiles(text: string) {
  const lines = text.split("\n")
  let cut = lines.length
  while (cut > 0) {
    const line = lines[cut - 1]!
    if (line.trim() === "" || FILE_LINE.test(line)) cut--
    else break
  }
  const tail = lines.slice(cut).join("\n")
  const files = [...tail.matchAll(LINK)].map((match) => ({ name: match[1]!.replace(/\\(.)/g, "$1"), id: match[2]! }))
  if (files.length === 0) return { text: text.trim(), files: [] }
  return { text: lines.slice(0, cut).join("\n").trim(), files }
}

/** Long enough for a full-size file on a slow link, short enough that a stalled upload fails instead of holding a send forever. */
const UPLOAD_TIMEOUT_MS = 120_000

export type AttachmentUploader = (
  file: File,
  onProgress: (fraction: number) => void,
) => { xhr: { abort: () => void }; done: Promise<FileMeta> }

function mapUploadError(error: unknown, signal: AbortSignal): Error {
  if (signal.aborted) return new Error("Upload cancelled")
  if (error instanceof PresignedUploadError) {
    if (error.status === 413) return new Error("Too large")
    if (error.code === "aborted") return new Error("Upload cancelled")
  }
  if (error instanceof Error && error.name === "AbortError") return new Error("Upload cancelled")
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return new Error("You’re offline. Reconnect, then attach the file again.")
  }
  return new Error("Upload failed. Check your connection, then attach the file again.")
}

function startComposerUpload(
  file: File,
  onProgress: (fraction: number) => void,
  upload: (
    file: File,
    options: {
      readonly signal: AbortSignal
      readonly onProgress: (pct: number) => void
    },
  ) => Promise<FileMeta>,
): { xhr: { abort: () => void }; done: Promise<FileMeta> } {
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const done = (async () => {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, UPLOAD_TIMEOUT_MS)
    try {
      return await upload(file, {
        signal: controller.signal,
        onProgress: (pct) => onProgress(Math.max(0, Math.min(1, pct / 100))),
      })
    } catch (error) {
      if (timedOut) throw new Error("Upload timed out. Check your connection, then try again.")
      throw mapUploadError(error, controller.signal)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  })()

  return {
    xhr: {
      abort: () => {
        controller.abort()
      },
    },
    done,
  }
}

export function defaultUpload(
  file: File,
  onProgress: (fraction: number) => void,
): { xhr: { abort: () => void }; done: Promise<FileMeta> } {
  return startComposerUpload(file, onProgress, async (candidate, options) => {
    if (candidate.size >= MULTIPART_THRESHOLD_BYTES) {
      return uploadFileMultipart(candidate, { baseUrl: "", ...options })
    }
    // Keep tiny uploads on the legacy presign shape (existing tests/servers) while medium files get SHA-256 dedup.
    const sha256 =
      candidate.size > SMALL_FILE_FAST_PATH_BYTES ? await computeFileSha256Hex(candidate) : undefined
    return uploadFileDirectOrFallback({
      file: candidate,
      baseUrl: "",
      ...options,
      ...(sha256 === undefined ? {} : { sha256 }),
    })
  })
}

/** Ultra-fast composer uploader: tiny files take the single-RTT direct path, large files use parallel multipart. */
export function defaultFastUpload(
  file: File,
  onProgress: (fraction: number) => void,
): { xhr: { abort: () => void }; done: Promise<FileMeta> } {
  return startComposerUpload(file, onProgress, async (candidate, options) =>
    uploadFileFast(candidate, { baseUrl: "", ...options }),
  )
}

/**
 * t3code's own attachment preparation (t3code:apps/web/src/lib/imageCompression.ts:623-636, prepareImageForAttachment):
 * HEIC converts to JPEG once and shares that decode with the tile's thumbnail; anything else downscales to
 * IMAGE_ATTACHMENT_MAX_EDGE and re-encodes within the upload limit.
 */
const isHeic = (file: File) => isHeicImageFile({ name: file.name, type: file.type }) || HEIC.test(file.name)

const defaultPrepare = async (file: File): Promise<{ ok: true; file: File } | { ok: false }> => {
  const prepared = await prepareImageForAttachment(file, limits["file-mb"] * MB)
  return prepared.ok ? { ok: true, file: prepared.file } : { ok: false }
}

export interface AttachmentSnapshot {
  readonly key: string
  readonly name: string
  readonly size: number
  readonly mime: string
  readonly status: AttachmentStatus
  readonly progress: number
  readonly error: string | null
  readonly fileId: string | null
  readonly file: File | null
  readonly dedupKey?: string
  readonly needsPrepare?: boolean
}

export interface AttachmentsStore {
  readonly items: () => readonly Attachment[]
  readonly getSnapshot: () => readonly Attachment[]
  readonly subscribe: (listener: () => void) => () => void
  readonly add: (files: Iterable<File>) => Rejection[]
  readonly remove: (key: string) => void
  readonly replace: (key: string, file: File) => void
  readonly snapshot: (key: string) => AttachmentSnapshot | undefined
  readonly restore: (snapshot: AttachmentSnapshot) => boolean
  readonly clear: () => void
  readonly retry: (key: string) => void
  readonly files: () => readonly { readonly name: string; readonly id: string }[]
}

function revokePreviewUrl(url: string | null | undefined): void {
  if (url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    URL.revokeObjectURL(url)
  }
}

function createPreviewUrl(name: string, file: File): string | null {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return null
  if (isImage(name, file.type) && !isHeic(file)) {
    return URL.createObjectURL(file)
  }
  if (isSvgAttachment({ name, mimeType: file.type })) {
    const svgBlob = file.type === "image/svg+xml" ? file : new Blob([file], { type: "image/svg+xml" })
    return URL.createObjectURL(svgBlob)
  }
  return null
}

function normalizeAttachmentMime(name: string, mime: string): string {
  if (isSvgAttachment({ name, mimeType: mime })) return "image/svg+xml"
  return mime
}

export function createAttachments(options?: {
  readonly uploader?: AttachmentUploader
  readonly prepareFile?: (file: File) => Promise<{ ok: true; file: File } | { ok: false }>
}): AttachmentsStore {
  const uploader = options?.uploader ?? defaultUpload
  const prepare = options?.prepareFile ?? defaultPrepare

  let entries: readonly Attachment[] = []
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of listeners) listener()
  }
  const setItems = (next: readonly Attachment[]) => {
    entries = next
    emit()
  }

  /** t3code's draft drops a picture it already holds, by bytes and name (composerAttachmentFiles.ts: composerImageDedupKey). */
  const held = new Map<string, string>()
  const sources = new Map<string, File>()
  /** Keys whose last preparation failed; retry must re-run preparation before uploading. */
  const needsPrepare = new Set<string>()
  const patch = (key: string, change: Partial<Attachment>) => {
    let changed = false
    const next = entries.map((entry) => {
      if (entry.key !== key) return entry
      changed = true
      return { ...entry, ...change }
    })
    if (changed) setItems(next)
  }

  /** Each attachment's upload in flight: one at a time per attachment, aborted when the attachment goes. */
  const uploads = new Map<string, { abort: () => void }>()
  const tooLarge = (name: string, size: number) =>
    `${name} is ${formatAttachmentSize(size)}. Files can be up to ${limits["file-mb"]} MB.`

  const start = (key: string) => {
    const file = sources.get(key)
    if (!file || uploads.has(key)) return
    if (file.size > limits["file-mb"] * MB) {
      patch(key, { status: "failed", error: tooLarge(file.name, file.size) })
      return
    }
    patch(key, { status: "uploading", progress: 0, error: null })
    const { xhr, done } = uploader(file, (progress) => patch(key, { progress }))
    uploads.set(key, xhr)
    const finishUpload = () => {
      if (uploads.get(key) === xhr) uploads.delete(key)
    }
    done
      .then((meta) => {
        finishUpload()
        if (sources.get(key) === file) patch(key, { status: "ready", progress: 1, fileId: meta.id })
      })
      .catch((error: Error) => {
        finishUpload()
        if (sources.has(key) && sources.get(key) === file) {
          patch(key, { status: "failed", error: error.message })
        }
      })
  }

  const abort = (key: string) => {
    const xhr = uploads.get(key)
    uploads.delete(key)
    xhr?.abort()
  }

  const remove = (key: string) => {
    const preview = entries.find((entry) => entry.key === key)?.preview
    revokePreviewUrl(preview)
    abort(key)
    sources.delete(key)
    held.delete(key)
    needsPrepare.delete(key)
    setItems(entries.filter((entry) => entry.key !== key))
  }

  const prepareAndUpload = (key: string, file: File, opts?: { readonly isReplacement?: boolean }) => {
    needsPrepare.delete(key)
    void prepare(file).then(
      async (prepared) => {
        if (sources.get(key) !== file) return
        if (!prepared.ok) {
          needsPrepare.add(key)
          patch(key, { status: "failed", error: "Couldn’t convert this photo. Try a JPEG or PNG." })
          return
        }
        const ready = prepared.file
        if (isImage(ready.name, ready.type)) {
          await readComposerImageBytes(ready)
          if (sources.get(key) !== file) return
          const dedup = composerImageDedupKey({
            mimeType: ready.type,
            sizeBytes: ready.size,
            name: ready.name,
            file: ready,
          })
          if (!opts?.isReplacement) {
            let duplicate = false
            for (const [heldKey, heldVal] of held) {
              if (heldKey !== key && heldVal === dedup) {
                duplicate = true
                break
              }
            }
            if (duplicate) {
              remove(key)
              return
            }
          }
          held.set(key, dedup)
        }
        if (sources.get(key) !== file) return
        needsPrepare.delete(key)
        sources.set(key, ready)
        if (ready !== file) {
          const previousPreview = entries.find((entry) => entry.key === key)?.preview ?? null
          const nextPreview = isHeic(file) ? createPreviewUrl(ready.name, ready) : undefined
          patch(key, {
            name: ready.name,
            size: ready.size,
            mime: normalizeAttachmentMime(ready.name, ready.type),
            file: ready,
            ...(nextPreview !== undefined ? { preview: nextPreview } : {}),
          })
          if (nextPreview !== undefined && previousPreview && previousPreview !== nextPreview) {
            revokePreviewUrl(previousPreview)
          }
        }
        start(key)
      },
      () => {
        if (sources.get(key) === file) {
          needsPrepare.add(key)
          patch(key, { status: "failed", error: "Couldn’t convert this photo. Try a JPEG or PNG." })
        }
      },
    )
  }

  /**
   * Replaces an existing attachment's file in place (mirrors t3code's `replaceImageFile`):
   * aborts any in-flight upload, revokes the old preview URL, mints a fresh preview URL,
   * and re-runs preparation + upload under the exact same `key`.
   */
  const replace = (key: string, file: File): void => {
    const existing = entries.find((entry) => entry.key === key)
    if (!existing) return
    abort(key)
    held.delete(key)
    needsPrepare.delete(key)
    const name = file.name || existing.name || "pasted"
    const mime = normalizeAttachmentMime(name, file.type)
    const nextPreview = createPreviewUrl(name, file)
    const previousPreview = existing.preview
    sources.set(key, file)
    patch(key, {
      name,
      size: file.size,
      mime,
      preview: nextPreview,
      status: "preparing",
      progress: 0,
      error: null,
      fileId: null,
      file,
    })
    if (previousPreview && previousPreview !== nextPreview) {
      revokePreviewUrl(previousPreview)
    }
    prepareAndUpload(key, file, { isReplacement: true })
  }

  /** Captures an attachment's recoverable state before removal so composer Undo can bring it back. */
  const snapshot = (key: string): AttachmentSnapshot | undefined => {
    const entry = entries.find((candidate) => candidate.key === key)
    if (!entry) return undefined
    const dedupKey = held.get(key)
    return {
      key: entry.key,
      name: entry.name,
      size: entry.size,
      mime: entry.mime,
      status: entry.status,
      progress: entry.progress,
      error: entry.error,
      fileId: entry.fileId,
      file: entry.file ?? sources.get(key) ?? null,
      ...(dedupKey !== undefined ? { dedupKey } : {}),
      ...(needsPrepare.has(key) ? { needsPrepare: true } : {}),
    }
  }

  /** Restores a previously snapshotted attachment without losing its key, File, or uploaded fileId. */
  const restore = (saved: AttachmentSnapshot): boolean => {
    if (entries.some((entry) => entry.key === saved.key)) return false
    const preview = saved.file ? createPreviewUrl(saved.name, saved.file) : null
    if (saved.file) sources.set(saved.key, saved.file)
    if (saved.dedupKey !== undefined) held.set(saved.key, saved.dedupKey)
    if (saved.needsPrepare) needsPrepare.add(saved.key)
    if (saved.fileId !== null) {
      setItems([
        ...entries,
        {
          key: saved.key,
          name: saved.name,
          size: saved.size,
          mime: saved.mime,
          preview,
          status: "ready",
          progress: 1,
          error: null,
          fileId: saved.fileId,
          file: saved.file,
        },
      ])
      return true
    }
    if (saved.file !== null && saved.status !== "failed") {
      setItems([
        ...entries,
        {
          key: saved.key,
          name: saved.name,
          size: saved.size,
          mime: saved.mime,
          preview,
          status: saved.status,
          progress: 0,
          error: null,
          fileId: null,
          file: saved.file,
        },
      ])
      if (saved.status === "preparing") {
        prepareAndUpload(saved.key, saved.file, { isReplacement: true })
      } else {
        start(saved.key)
      }
      return true
    }
    setItems([
      ...entries,
      {
        key: saved.key,
        name: saved.name,
        size: saved.size,
        mime: saved.mime,
        preview,
        status: saved.status,
        progress: saved.progress,
        error: saved.error,
        fileId: saved.fileId,
        file: saved.file,
      },
    ])
    return true
  }

  /** Adds what Claude can read and returns why it refused the rest; refused files never reach the strip. */
  const add = (files: Iterable<File>): Rejection[] => {
    const rejected: Rejection[] = []
    const added: Attachment[] = []
    for (const file of files) {
      const name = file.name || "pasted"
      const mime = normalizeAttachmentMime(name, file.type)
      if (file.size > limits["file-mb"] * MB && !isImage(name, mime) && !isHeic(file)) {
        rejected.push({
          title: `${name} is ${formatAttachmentSize(file.size)}`,
          hint: `Files can be up to ${limits["file-mb"]} MB. ${
            mime.startsWith("video/") || /\.(mp4|mov|webm|m4v)$/i.test(name)
              ? "Try a shorter clip or a link."
              : "Try a smaller file or a link."
          }`,
        })
        continue
      }
      const key = crypto.randomUUID()
      sources.set(key, file)
      const preview = createPreviewUrl(name, file)
      added.push({
        key,
        name,
        size: file.size,
        mime,
        preview,
        status: "preparing",
        progress: 0,
        error: null,
        fileId: null,
        file,
      })
    }
    if (added.length > 0) {
      setItems([...entries, ...added])
      for (const entry of added) {
        prepareAndUpload(entry.key, entry.file!)
      }
    }
    return rejected
  }

  const clear = () => {
    for (const item of entries) {
      revokePreviewUrl(item.preview)
    }
    for (const xhr of uploads.values()) xhr.abort()
    uploads.clear()
    sources.clear()
    held.clear()
    needsPrepare.clear()
    setItems([])
  }

  const retry = (key: string) => {
    if (needsPrepare.has(key)) {
      const file = sources.get(key)
      needsPrepare.delete(key)
      if (!file) return
      patch(key, { status: "preparing", progress: 0, error: null })
      prepareAndUpload(key, file)
      return
    }
    start(key)
  }

  return {
    items: () => entries,
    getSnapshot: () => entries,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    add,
    remove,
    replace,
    snapshot,
    restore,
    clear,
    retry,
    files: () => entries.flatMap((item) => (item.fileId ? [{ name: item.name, id: item.fileId }] : [])),
  }
}

const attachmentsBySession = new Map<string, AttachmentsStore>()

export function getAttachmentsForSession(sessionId: string): AttachmentsStore {
  let tray = attachmentsBySession.get(sessionId)
  if (!tray) {
    tray = createAttachments()
    attachmentsBySession.set(sessionId, tray)
  }
  return tray
}

export function useAttachmentItems(store: AttachmentsStore): readonly Attachment[] {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}
