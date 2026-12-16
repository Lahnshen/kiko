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
import {
  PresignedUploadError,
  isNativeBrowserUploadTransport,
  isPresignUnavailable,
  uploadFileDirectOrFallback,
} from "../../lib/presigned-upload"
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

export type AttachmentStatus =
  | "preparing"
  | "uploading"
  | "reading"
  | "waiting"
  | "ready"
  | "failed"
  | "rejected"

export interface Attachment {
  readonly key: string
  readonly name: string
  readonly size: number
  readonly mime: string
  readonly preview: string | null
  readonly status: AttachmentStatus
  readonly progress: number
  /** Full failure or rejection reason shown in tooltips. */
  readonly error: string | null
  /** Concise caption rendered directly on the attachment tile (e.g. "Didn’t upload", "Over 30 MB"). */
  readonly shortError: string | null
  /** Preparing step label ("Resizing", "Converting", "Reading frames", "Preparing"). */
  readonly prepLabel: string | null
  /** Video duration in seconds once metadata loads, null for non-videos or unreadable streams. */
  readonly durationSec: number | null
  /** Short excerpt rendered inside the tile when long clipboard text was folded into an attachment. */
  readonly pastedSnippet: string | null
  /** Timestamp (ms) when uploading began so the tray can show shimmer for 400ms before numbers. */
  readonly uploadingStartedAt: number | null
  /** Increments when the same image is dropped again so the existing tile pulses and shows "Already added". */
  readonly duplicatePulse: number
  readonly fileId: string | null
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
const SERVER_EXTRACT_EXTS = new Set(["PDF", "DOCX", "XLSX", "CSV", "TSV", "ICS"])
const SERVER_EXTRACT_MIMES = new Set([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/csv",
  "text/tab-separated-values",
  "text/calendar",
])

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

/** Whether Yuki runs structured document extraction on the server for this file. */
export function needsServerExtraction(name: string, mime = ""): boolean {
  const cleanMime = mime.split(";")[0]?.trim().toLowerCase() ?? ""
  return SERVER_EXTRACT_EXTS.has(extension(name)) || SERVER_EXTRACT_MIMES.has(cleanMime)
}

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
const VIDEO_METADATA_TIMEOUT_MS = 1_500
const EXTRACT_TIMEOUT_MS = 45_000

export interface AttachmentUploadContext {
  readonly sessionId?: string
}

export type AttachmentUploader = (
  file: File,
  onProgress: (fraction: number) => void,
  context?: AttachmentUploadContext,
) => { xhr: { abort: () => void }; done: Promise<FileMeta> }

export type AttachmentExtractor = (fileId: string, signal: AbortSignal) => Promise<void>

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

function isOfflineNetworkError(error: unknown): boolean {
  if (!isBrowserOffline()) return false
  if (error instanceof PresignedUploadError && error.code === "network_error") return true
  if (error instanceof TypeError) return true
  return error instanceof Error && /offline|network|reach the server/i.test(error.message)
}

function mapUploadError(error: unknown, signal: AbortSignal): Error {
  if (signal.aborted) return new Error("Upload cancelled")
  if (error instanceof PresignedUploadError) {
    if (error.status === 413) return new Error("Too large")
    if (error.code === "aborted") return new Error("Upload cancelled")
  }
  if (error instanceof Error && error.name === "AbortError") return new Error("Upload cancelled")
  if (isBrowserOffline()) {
    return new Error("You’re offline. Uploads carry on when you’re back.")
  }
  return new Error("Upload failed. Check your connection, then try again.")
}

function shortErrorFor(error: Error): string {
  if (/too large|over \d+/i.test(error.message)) return `Over ${limits["file-mb"]} MB`
  if (/convert/i.test(error.message)) return "Couldn’t convert"
  if (/timed out/i.test(error.message)) return "Timed out"
  return "Didn’t upload"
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
      if (isOfflineNetworkError(error)) {
        const offline = new Error("Offline")
        offline.name = "OfflineUploadError"
        throw offline
      }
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
  context?: AttachmentUploadContext,
): { xhr: { abort: () => void }; done: Promise<FileMeta> } {
  const sessionId = context?.sessionId
  return startComposerUpload(file, onProgress, async (candidate, options) => {
    const shared = {
      baseUrl: "",
      ...(sessionId === undefined ? {} : { sessionId }),
      ...options,
    }
    // In real browsers, avoid wasted presign/multipart 501 round-trips and main-thread hashing on tiny files or origins without S3 presign.
    if (
      isNativeBrowserUploadTransport() &&
      (candidate.size <= SMALL_FILE_FAST_PATH_BYTES || isPresignUnavailable(""))
    ) {
      return uploadFileFast(candidate, { ...shared, preferSmallFastPath: true })
    }
    if (candidate.size >= MULTIPART_THRESHOLD_BYTES) {
      return uploadFileMultipart(candidate, shared)
    }
    // Keep tiny uploads on the legacy presign shape (existing tests/servers) while medium files get SHA-256 dedup.
    const sha256 =
      candidate.size > SMALL_FILE_FAST_PATH_BYTES && !isPresignUnavailable("")
        ? await computeFileSha256Hex(candidate)
        : undefined
    return uploadFileDirectOrFallback({
      file: candidate,
      ...shared,
      ...(sha256 === undefined ? {} : { sha256 }),
    })
  })
}

/** Ultra-fast composer uploader: tiny files take the single-RTT direct path, large files use parallel multipart. */
export function defaultFastUpload(
  file: File,
  onProgress: (fraction: number) => void,
  context?: AttachmentUploadContext,
): { xhr: { abort: () => void }; done: Promise<FileMeta> } {
  const sessionId = context?.sessionId
  return startComposerUpload(file, onProgress, async (candidate, options) =>
    uploadFileFast(candidate, {
      baseUrl: "",
      ...(sessionId === undefined ? {} : { sessionId }),
      ...options,
    }),
  )
}

async function defaultExtractFile(fileId: string, signal: AbortSignal): Promise<void> {
  if (typeof globalThis.fetch !== "function") return
  const controller = new AbortController()
  const forwardAbort = () => controller.abort()
  if (signal.aborted) return
  signal.addEventListener("abort", forwardAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), EXTRACT_TIMEOUT_MS)
  try {
    const response = await globalThis.fetch(`/api/files/${encodeURIComponent(fileId)}/extract`, {
      method: "POST",
      signal: controller.signal,
    })
    // Older backends without the /extract endpoint degrade cleanly; the model still extracts lazily on read.
    if (!response.ok && response.status !== 404 && response.status !== 501) {
      return
    }
  } catch {
    // Non-fatal: the bytes are already safely stored; file_read extracts lazily if needed.
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", forwardAbort)
  }
}

/** Reads a video clip's duration in seconds with a bounded timeout so unreadable clips never stall. */
async function probeVideoDuration(file: File): Promise<number | null> {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return null
  }
  return new Promise<number | null>((resolve) => {
    const video = document.createElement("video")
    const url = URL.createObjectURL(file)
    let done = false
    const finish = (value: number | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      video.removeAttribute("src")
      video.load()
      URL.revokeObjectURL(url)
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), VIDEO_METADATA_TIMEOUT_MS)
    video.preload = "metadata"
    video.muted = true
    video.onloadedmetadata = () => {
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration) : null
      finish(dur)
    }
    video.onerror = () => finish(null)
    video.src = url
  })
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
  readonly index?: number
  readonly name: string
  readonly size: number
  readonly mime: string
  readonly status: AttachmentStatus
  readonly progress: number
  readonly error: string | null
  readonly shortError?: string | null
  readonly prepLabel?: string | null
  readonly durationSec?: number | null
  readonly pastedSnippet?: string | null
  readonly fileId: string | null
  readonly file: File | null
  readonly dedupKey?: string
  readonly needsPrepare?: boolean
}

export interface AddFilesOptions {
  readonly pastedSnippets?: ReadonlyMap<File, string>
}

export interface AttachmentsStore {
  readonly items: () => readonly Attachment[]
  readonly getSnapshot: () => readonly Attachment[]
  readonly subscribe: (listener: () => void) => () => void
  readonly add: (files: Iterable<File>, options?: AddFilesOptions) => Rejection[]
  readonly remove: (key: string) => void
  readonly replace: (key: string, file: File) => void
  readonly snapshot: (key: string) => AttachmentSnapshot | undefined
  readonly restore: (snapshot: AttachmentSnapshot) => boolean
  readonly clear: () => void
  readonly retry: (key: string) => void
  readonly retryAllFailed: () => void
  readonly resumeWaiting: () => void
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

function prepLabelFor(file: File, name: string, mime: string): string {
  if (isHeic(file)) return "Converting"
  if (isImage(name, mime)) return "Resizing"
  if (isVideo(name, mime)) return "Reading frames"
  return "Preparing"
}

export function createAttachments(options?: {
  readonly sessionId?: string
  readonly uploader?: AttachmentUploader
  readonly prepareFile?: (file: File) => Promise<{ ok: true; file: File } | { ok: false }>
  readonly extractFile?: AttachmentExtractor | null
}): AttachmentsStore {
  const sessionId = options?.sessionId
  const hasCustomUploader = options?.uploader !== undefined
  const hasCustomPrepare = options?.prepareFile !== undefined
  const uploader = options?.uploader ?? defaultUpload
  const prepare = options?.prepareFile ?? defaultPrepare
  const extractFile: AttachmentExtractor | null =
    options?.extractFile !== undefined ? options.extractFile : hasCustomUploader ? null : defaultExtractFile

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

  /** Each attachment's upload or extraction in flight: one at a time per attachment, aborted when the attachment goes. */
  const uploads = new Map<string, { abort: () => void }>()
  const tooLarge = (name: string, size: number) =>
    `${name} is ${formatAttachmentSize(size)}. Files can be up to ${limits["file-mb"]} MB.`

  const finishExtraction = (key: string, file: File, meta: FileMeta) => {
    if (sources.get(key) !== file) return
    if (extractFile && needsServerExtraction(meta.name || file.name, meta.mime || file.type)) {
      const controller = new AbortController()
      const handle = { abort: () => controller.abort() }
      uploads.set(key, handle)
      patch(key, {
        status: "reading",
        progress: 1,
        fileId: meta.id,
        error: null,
        shortError: null,
      })
      void extractFile(meta.id, controller.signal).finally(() => {
        if (uploads.get(key) === handle) uploads.delete(key)
        if (sources.get(key) === file && !controller.signal.aborted) {
          patch(key, { status: "ready", progress: 1, fileId: meta.id })
        }
      })
      return
    }
    patch(key, { status: "ready", progress: 1, fileId: meta.id, error: null, shortError: null })
  }

  const start = (key: string) => {
    const file = sources.get(key)
    if (!file || uploads.has(key)) return
    if (file.size === 0) {
      patch(key, {
        status: "rejected",
        progress: 0,
        error: `${file.name} is empty (0 bytes).`,
        shortError: "Empty file",
      })
      return
    }
    if (file.size > limits["file-mb"] * MB) {
      patch(key, {
        status: "rejected",
        progress: 0,
        error: tooLarge(file.name, file.size),
        shortError: `Over ${limits["file-mb"]} MB`,
      })
      return
    }
    if (isBrowserOffline()) {
      patch(key, {
        status: "waiting",
        error: "Offline. Uploads carry on when you’re back.",
        shortError: "Offline",
      })
      return
    }
    const existing = entries.find((entry) => entry.key === key)
    patch(key, {
      status: "uploading",
      progress: 0,
      error: null,
      shortError: null,
      uploadingStartedAt: existing?.uploadingStartedAt ?? Date.now(),
    })
    const { xhr, done } = uploader(
      file,
      (progress) => {
        if (sources.get(key) === file) patch(key, { progress })
      },
      sessionId === undefined ? undefined : { sessionId },
    )
    uploads.set(key, xhr)
    const finishUpload = () => {
      if (uploads.get(key) === xhr) uploads.delete(key)
    }
    done
      .then((meta) => {
        finishUpload()
        finishExtraction(key, file, meta)
      })
      .catch((error: Error) => {
        finishUpload()
        if (sources.has(key) && sources.get(key) === file) {
          if (error.name === "OfflineUploadError" || isBrowserOffline()) {
            patch(key, {
              status: "waiting",
              error: "Offline. Uploads carry on when you’re back.",
              shortError: "Offline",
            })
            return
          }
          patch(key, {
            status: "failed",
            error: error.message,
            shortError: shortErrorFor(error),
          })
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
    const name = file.name || "pasted"
    const mime = normalizeAttachmentMime(name, file.type)
    const needsImagePrepare = isImage(name, mime) || isHeic(file)
    const needsVideoProbe = !needsImagePrepare && isVideo(name, mime)

    // Non-media files don't need image compression; start uploading immediately unless a custom prepareFile was supplied.
    if (!hasCustomPrepare && !needsImagePrepare && !needsVideoProbe) {
      start(key)
      return
    }

    if (!hasCustomPrepare && needsVideoProbe) {
      void probeVideoDuration(file).then((durationSec) => {
        if (sources.get(key) !== file) return
        if (durationSec !== null) patch(key, { durationSec })
        start(key)
      })
      return
    }

    void prepare(file).then(
      async (prepared) => {
        if (sources.get(key) !== file) return
        if (!prepared.ok) {
          needsPrepare.add(key)
          patch(key, {
            status: "failed",
            error: "Couldn’t convert this photo. Try a JPEG or PNG.",
            shortError: "Couldn’t convert",
          })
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
            let duplicateKey: string | null = null
            for (const [heldKey, heldVal] of held) {
              if (heldKey !== key && heldVal === dedup) {
                duplicateKey = heldKey
                break
              }
            }
            if (duplicateKey !== null) {
              const existingTarget = entries.find((entry) => entry.key === duplicateKey)
              remove(key)
              if (existingTarget) {
                patch(duplicateKey, { duplicatePulse: existingTarget.duplicatePulse + 1 })
              }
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
          patch(key, {
            status: "failed",
            error: "Couldn’t convert this photo. Try a JPEG or PNG.",
            shortError: "Couldn’t convert",
          })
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
      prepLabel: prepLabelFor(file, name, mime),
      progress: 0,
      error: null,
      shortError: null,
      uploadingStartedAt: null,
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
    const index = entries.findIndex((candidate) => candidate.key === key)
    if (index < 0) return undefined
    const entry = entries[index]!
    const dedupKey = held.get(key)
    return {
      key: entry.key,
      index,
      name: entry.name,
      size: entry.size,
      mime: entry.mime,
      status: entry.status,
      progress: entry.progress,
      error: entry.error,
      shortError: entry.shortError,
      prepLabel: entry.prepLabel,
      durationSec: entry.durationSec,
      pastedSnippet: entry.pastedSnippet,
      fileId: entry.fileId,
      file: entry.file ?? sources.get(key) ?? null,
      ...(dedupKey !== undefined ? { dedupKey } : {}),
      ...(needsPrepare.has(key) ? { needsPrepare: true } : {}),
    }
  }

  const insertAt = (list: readonly Attachment[], entry: Attachment, index?: number): readonly Attachment[] => {
    if (index === undefined || index < 0 || index >= list.length) return [...list, entry]
    return [...list.slice(0, index), entry, ...list.slice(index)]
  }

  /** Restores a previously snapshotted attachment without losing its key, File, or uploaded fileId. */
  const restore = (saved: AttachmentSnapshot): boolean => {
    if (entries.some((entry) => entry.key === saved.key)) return false
    const preview = saved.file ? createPreviewUrl(saved.name, saved.file) : null
    if (saved.file) sources.set(saved.key, saved.file)
    if (saved.dedupKey !== undefined) held.set(saved.key, saved.dedupKey)
    if (saved.needsPrepare) needsPrepare.add(saved.key)

    const base: Attachment = {
      key: saved.key,
      name: saved.name,
      size: saved.size,
      mime: saved.mime,
      preview,
      status: saved.status,
      progress: saved.progress,
      error: saved.error,
      shortError: saved.shortError ?? null,
      prepLabel: saved.prepLabel ?? null,
      durationSec: saved.durationSec ?? null,
      pastedSnippet: saved.pastedSnippet ?? null,
      uploadingStartedAt: null,
      duplicatePulse: 0,
      fileId: saved.fileId,
      file: saved.file,
    }

    if (saved.fileId !== null && saved.status !== "reading") {
      setItems(insertAt(entries, { ...base, status: "ready", progress: 1, error: null, shortError: null }, saved.index))
      return true
    }
    if (saved.file !== null && saved.status !== "failed" && saved.status !== "rejected") {
      setItems(insertAt(entries, { ...base, progress: 0, error: null, shortError: null, fileId: null }, saved.index))
      if (saved.status === "preparing") {
        prepareAndUpload(saved.key, saved.file, { isReplacement: true })
      } else {
        start(saved.key)
      }
      return true
    }
    setItems(insertAt(entries, base, saved.index))
    return true
  }

  /** Adds files into the horizontal tray; oversized or empty files appear as rejected tiles with a short reason. */
  const add = (files: Iterable<File>, addOptions?: AddFilesOptions): Rejection[] => {
    const rejected: Rejection[] = []
    const added: Attachment[] = []
    const toProcess: Array<{ readonly key: string; readonly file: File }> = []

    for (const file of files) {
      const name = file.name || "pasted"
      const mime = normalizeAttachmentMime(name, file.type)
      const pastedSnippet = addOptions?.pastedSnippets?.get(file) ?? null
      const key = crypto.randomUUID()

      if (file.size === 0) {
        const title = `${name} is empty`
        const hint = "Empty files can’t be uploaded."
        rejected.push({ title, hint })
        added.push({
          key,
          name,
          size: 0,
          mime,
          preview: null,
          status: "rejected",
          progress: 0,
          error: `${title}. ${hint}`,
          shortError: "Empty file",
          prepLabel: null,
          durationSec: null,
          pastedSnippet,
          uploadingStartedAt: null,
          duplicatePulse: 0,
          fileId: null,
          file,
        })
        continue
      }

      if (file.size > limits["file-mb"] * MB && !isImage(name, mime) && !isHeic(file)) {
        const title = `${name} is ${formatAttachmentSize(file.size)}`
        const hint = `Files can be up to ${limits["file-mb"]} MB. ${
          mime.startsWith("video/") || /\.(mp4|mov|webm|m4v)$/i.test(name)
            ? "Try a shorter clip or a link."
            : "Try a smaller file or a link."
        }`
        rejected.push({ title, hint })
        added.push({
          key,
          name,
          size: file.size,
          mime,
          preview: null,
          status: "rejected",
          progress: 0,
          error: `${title}. ${hint}`,
          shortError: `Over ${limits["file-mb"]} MB`,
          prepLabel: null,
          durationSec: null,
          pastedSnippet,
          uploadingStartedAt: null,
          duplicatePulse: 0,
          fileId: null,
          file,
        })
        continue
      }

      sources.set(key, file)
      const preview = createPreviewUrl(name, file)
      const needsPrep = hasCustomPrepare || isImage(name, mime) || isHeic(file) || isVideo(name, mime)
      added.push({
        key,
        name,
        size: file.size,
        mime,
        preview,
        status: needsPrep ? "preparing" : "uploading",
        progress: 0,
        error: null,
        shortError: null,
        prepLabel: needsPrep ? prepLabelFor(file, name, mime) : null,
        durationSec: null,
        pastedSnippet,
        uploadingStartedAt: needsPrep ? null : Date.now(),
        duplicatePulse: 0,
        fileId: null,
        file,
      })
      toProcess.push({ key, file })
    }

    if (added.length > 0) {
      setItems([...entries, ...added])
      for (const item of toProcess) {
        prepareAndUpload(item.key, item.file)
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
    const entry = entries.find((item) => item.key === key)
    if (!entry || entry.status === "rejected" || entry.status === "ready") return
    if (needsPrepare.has(key)) {
      const file = sources.get(key)
      needsPrepare.delete(key)
      if (!file) return
      patch(key, {
        status: "preparing",
        prepLabel: prepLabelFor(file, entry.name, entry.mime),
        progress: 0,
        error: null,
        shortError: null,
      })
      prepareAndUpload(key, file)
      return
    }
    start(key)
  }

  const retryAllFailed = () => {
    for (const entry of entries) {
      if (entry.status === "failed") retry(entry.key)
    }
  }

  const resumeWaiting = () => {
    if (isBrowserOffline()) return
    for (const entry of entries) {
      if (entry.status === "waiting") start(entry.key)
    }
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
    retryAllFailed,
    resumeWaiting,
    files: () =>
      entries.flatMap((item) =>
        item.status === "ready" && item.fileId ? [{ name: item.name, id: item.fileId }] : [],
      ),
  }
}

const attachmentsBySession = new Map<string, AttachmentsStore>()

if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    for (const store of attachmentsBySession.values()) {
      store.resumeWaiting()
    }
  })
}

export function getAttachmentsForSession(sessionId: string): AttachmentsStore {
  let tray = attachmentsBySession.get(sessionId)
  if (!tray) {
    tray = createAttachments({ sessionId })
    attachmentsBySession.set(sessionId, tray)
  }
  return tray
}

export function useAttachmentItems(store: AttachmentsStore): readonly Attachment[] {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}
