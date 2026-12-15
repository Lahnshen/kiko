import { Cancel01Icon, Image01Icon, PlayIcon, RotateClockwiseIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useEffect, useRef } from "react"
import { formatAttachmentSize, formatAttachmentUploadProgress } from "@kiko/client/chat/attachmentFormat"
import { prepareVideoFirstFrame } from "@kiko/client/lib/videoFirstFrame"
import { isHeicImageFile } from "@kiko/client/timeline/lib/imageCompression"
import { isImage, isVideo, type Attachment } from "~/chat/composer/attachments"
import {
  attachVideoThumbnail,
  buildExpandedImagePreview,
  type ExpandedImagePreview,
} from "~/chat/composer/ExpandedImagePreview"
import { AttachmentImage } from "~/components/chat/AttachmentImage"
import { ComposerImageThumbnail } from "~/components/chat/ComposerImageThumbnail"
import { PierreEntryIcon } from "~/components/chat/PierreEntryIcon"
import { Button } from "~/components/ui/button"
import { TooltipLabel } from "~/components/ui/tooltip"
import { behavior } from "~/lib/behavior"
import { useDelayedStatus } from "~/lib/delayed-status"
import { cn } from "~/lib/utils"

/**
 * Ported from t3code:apps/web/src/components/chat/ComposerAttachmentStrip.tsx:67-97, :141-437 (media row)
 * and :440-542 (file list).
 */

/** t3code:ComposerAttachmentStrip.tsx:67-78 (ComposerImageFallback). */
function ComposerImageFallback() {
  return (
    <span role="img" aria-label="Image attachment" className="flex size-full items-center justify-center p-3 text-secondary">
      <AppIcon icon={Image01Icon} aria-hidden="true" className="size-4" />
    </span>
  )
}

/** t3code:ComposerAttachmentStrip.tsx:80-97 (ComposerVideoThumbnail): the clip's first frame under the Play icon. */
function ComposerVideoThumbnail({ file }: { readonly file: File }) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- attaches the video thumbnail source to the video element and releases it on change
  useEffect(() => {
    const el = videoRef.current
    if (!el) return
    return attachVideoThumbnail(el, file)
  }, [file])
  return (
    <video
      ref={videoRef}
      muted
      playsInline
      preload="metadata"
      aria-hidden="true"
      onLoadedMetadata={(event) => prepareVideoFirstFrame(event.currentTarget)}
      className="pointer-events-none absolute inset-0 size-full object-cover"
    />
  )
}

/**
 * t3code:ComposerAttachmentStrip.tsx:58-68 (ComposerAttachmentUploadProgress) over hooks/useAttachmentUploadProgress.ts:
 * the whole-percent label, shown only once the upload has run for behavior.uploadProgressShowMs, else the fallback.
 */
function ComposerAttachmentUploadProgress({
  item,
  fallback,
}: {
  readonly item: Attachment
  readonly fallback?: string
}) {
  const uploading = item.status === "uploading"
  const shown = useDelayedStatus(
    `${item.key}:${uploading ? "uploading" : "idle"}`,
    uploading ? true : null,
    behavior.uploadProgressShowMs,
  )
  return <>{uploading && shown ? formatAttachmentUploadProgress(item.progress) : (fallback ?? null)}</>
}

/** t3code's retry button on a failed upload: the reason (attachmentUploadFailureText) is its tooltip. */
function RetryUploadButton({
  item,
  variant,
  className,
  onRetry,
}: {
  readonly item: Attachment
  readonly variant: "overlay" | "ghost"
  readonly className?: string
  readonly onRetry: (key: string) => void
}) {
  return (
    <TooltipLabel label={item.error ?? "Upload failed"}>
      <Button
        type="button"
        variant={variant}
        size="icon-xs"
        className={className}
        onClick={() => onRetry(item.key)}
        aria-label={`Retry upload for ${item.name}`}
      >
        <AppIcon icon={RotateClockwiseIcon} className="size-3.5" aria-hidden="true" />
      </Button>
    </TooltipLabel>
  )
}

/**
 * t3code:components/composerContextPresentation.tsx:230-330 (useUploadStatusSuffix, attachmentTooltip, ImageContextChip,
 * FileContextChip) for a chip already in the draft: the upload's percentage (or "upload failed") as the chip's suffix,
 * a failed file in the invalid state, and the reason under the name and size in its tooltip.
 */
export function ComposerChipUploadStatus({
  item,
  root,
  refId,
}: {
  readonly item: Attachment
  readonly root: HTMLElement | null | undefined
  readonly refId: string
}) {
  const uploading = item.status === "uploading"
  const progressShown = useDelayedStatus(
    `${item.key}:${uploading ? "uploading" : "idle"}`,
    uploading ? true : null,
    behavior.uploadProgressShowMs,
  )
  const suffix =
    item.status === "failed"
      ? "upload failed"
      : uploading && progressShown
        ? formatAttachmentUploadProgress(item.progress)
        : ""
  const failed = item.status === "failed" && !isImage(item.name, item.mime)
  const tooltip = [
    item.name,
    formatAttachmentSize(item.size),
    ...(item.status === "failed" ? ["", item.error ?? "Upload failed"] : []),
  ].join("\n")

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- writes the upload state onto the matching TipTap chip DOM nodes
  useEffect(() => {
    if (!root) return
    const prefix = `${refId}/`
    for (const chip of root.querySelectorAll<HTMLElement>('[data-mention][data-kind="file"]')) {
      if (!chip.dataset.value?.startsWith(prefix)) continue
      const slot = chip.querySelector<HTMLElement>('[data-slot="context-chip-suffix"]')
      if (slot) slot.textContent = suffix
      if (failed) chip.dataset.state = "invalid"
      else if (chip.dataset.state === "invalid") delete chip.dataset.state
      chip.title = tooltip
    }
  }, [root, refId, suffix, failed, tooltip])

  return null
}

/** t3code:ComposerAttachmentStrip.tsx:141-437 (ComposerAttachmentMediaRow): image and video tiles above the editor. */
export function ComposerAttachmentMediaRow({
  images,
  videos,
  onExpandImage,
  onRemoveImage,
  onRetry,
  onRemoveFile,
}: {
  readonly images: ReadonlyArray<Attachment>
  readonly videos: ReadonlyArray<Attachment>
  readonly onExpandImage: (preview: ExpandedImagePreview, from: HTMLElement) => void
  readonly onRemoveImage: (key: string) => void
  readonly onRetry: (key: string) => void
  readonly onRemoveFile: (key: string) => void
}) {
  if (images.length === 0 && videos.length === 0) return null
  return (
    <div className="mb-3 flex max-w-full flex-wrap gap-2">
      {images.map((image) => {
        const ready = image.status !== "preparing"
        return (
          <div
            key={image.key}
            data-chat-composer-expanded-image="true"
            className="group/attachment relative h-16 w-16 shrink-0 snap-start overflow-hidden rounded-lg bg-page"
          >
            {image.file ? (
              <button
                type="button"
                className={cn("block h-full w-full border-0 bg-transparent p-0 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fill-accent", ready && "cursor-zoom-in")}
                aria-label={`Preview ${image.name}`}
                disabled={!ready}
                onClick={(event) => {
                  const preview = buildExpandedImagePreview(images, image.key)
                  if (preview) onExpandImage(preview, event.currentTarget)
                }}
              >
                <ComposerImageThumbnail
                  file={image.file}
                  alt={image.name}
                  className="h-full w-full object-cover"
                  fallback={
                    ready && isHeicImageFile({ name: image.name, type: image.mime }) ? (
                      <AttachmentImage
                        name={image.name}
                        mimeType={image.mime}
                        src={image.preview ?? undefined}
                        alt=""
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <ComposerImageFallback />
                    )
                  }
                />
              </button>
            ) : (
              <ComposerImageFallback />
            )}
            {!ready || image.status === "uploading" ? (
              <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-backdrop px-1 text-center text-3xs text-primary">
                {image.status === "uploading" ? <ComposerAttachmentUploadProgress item={image} /> : "Preparing"}
              </span>
            ) : null}
            {image.status === "failed" ? (
              <RetryUploadButton item={image} variant="overlay" className="absolute bottom-1 left-1" onRetry={onRetry} />
            ) : null}
            <span className="absolute right-1 top-1 flex">
              <Button
                type="button"
                variant="media-close"
                size="icon-xs"
                onClick={() => onRemoveImage(image.key)}
                aria-label={`Remove ${image.name}`}
              >
                <AppIcon icon={Cancel01Icon} className="size-3" aria-hidden="true" />
              </Button>
            </span>
          </div>
        )
      })}
      {videos.map((file) => (
        <div key={file.key} className="relative h-16 w-16 shrink-0 snap-start overflow-hidden rounded-lg bg-scrim">
          <button
            type="button"
            className="flex h-full w-full cursor-zoom-in flex-col items-center justify-center gap-1 border-0 bg-transparent px-1 text-on-scrim outline-none"
            aria-label={`Play ${file.name}`}
            onClick={(event) => {
              if (!file.file) return
              const preview = buildExpandedImagePreview([file], file.key)
              if (preview) onExpandImage(preview, event.currentTarget)
            }}
          >
            {file.file ? (
              <>
                <ComposerVideoThumbnail file={file.file} />
                <span className="pointer-events-none absolute inset-0 bg-linear-to-t from-(--cds-backdrop) via-(--background-color-scrim-wash) to-(--background-color-scrim-wash)" />
              </>
            ) : null}
            <AppIcon icon={PlayIcon} className="relative z-10 size-4 fill-current" aria-hidden="true" />
          </button>
          {file.status === "uploading" ? (
            <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-backdrop px-1 text-center text-3xs text-primary">
              <ComposerAttachmentUploadProgress item={file} />
            </span>
          ) : null}
          {file.status === "failed" ? (
            <RetryUploadButton item={file} variant="overlay" className="absolute bottom-1 left-1" onRetry={onRetry} />
          ) : null}
          <Button
            type="button"
            variant="media-close"
            size="icon-xs"
            className="absolute right-1 top-1"
            onClick={() => onRemoveFile(file.key)}
            aria-label={`Remove ${file.name}`}
          >
            <AppIcon icon={Cancel01Icon} className="size-3" aria-hidden="true" />
          </Button>
        </div>
      ))}
    </div>
  )
}

/** t3code:ComposerAttachmentStrip.tsx:440-542 (ComposerAttachmentFileList): every other attachment, listed under the media row. */
export function ComposerAttachmentFileList({
  files,
  onPreviewFile,
  onRemoveFile,
  onRetry,
}: {
  readonly files: ReadonlyArray<Attachment>
  readonly onPreviewFile: (key: string, from: HTMLElement) => void
  readonly onRemoveFile: (key: string) => void
  readonly onRetry: (key: string) => void
}) {
  if (files.length === 0) return null
  return (
    <div className="mb-3 flex flex-col gap-1">
      {files.map((file) => (
        <div key={file.key} className="flex min-w-0 items-center gap-2 py-1 text-body text-primary">
          <PierreEntryIcon pathValue={file.name} kind="file" />
          <button
            type="button"
            className="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-inherit hover:underline focus-visible:outline-2"
            onClick={(event) => onPreviewFile(file.key, event.currentTarget)}
          >
            {file.name}
          </button>
          <span className="shrink-0 text-caption text-secondary">
            {file.status === "uploading" ? (
              <ComposerAttachmentUploadProgress item={file} fallback={formatAttachmentSize(file.size)} />
            ) : (
              formatAttachmentSize(file.size)
            )}
          </span>
          {file.status === "failed" ? <RetryUploadButton item={file} variant="ghost" onRetry={onRetry} /> : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={() => onRemoveFile(file.key)}
            aria-label={`Remove ${file.name}`}
          >
            <AppIcon icon={Cancel01Icon} className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      ))}
    </div>
  )
}

/** t3code splits the draft's attachments into images, videos and files at creation; Kiko's Attachment keeps one list. */
export const mediaAttachments = (items: ReadonlyArray<Attachment>) => items.filter((item) => isImage(item.name, item.mime))
export const videoAttachments = (items: ReadonlyArray<Attachment>) =>
  items.filter((item) => !isImage(item.name, item.mime) && isVideo(item.name, item.mime))
export const fileAttachments = (items: ReadonlyArray<Attachment>) =>
  items.filter((item) => !isImage(item.name, item.mime) && !isVideo(item.name, item.mime))
