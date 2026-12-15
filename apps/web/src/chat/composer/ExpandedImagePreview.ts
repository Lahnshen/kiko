import { videoMimeType } from "@kiko/client/shared/video"
import type { Attachment } from "./attachments"

/**
 * Ported from t3code:apps/web/src/components/chat/ExpandedImagePreview.tsx:19-37 (the item and preview shapes),
 * :155-159 (expandedImageKey), :161-165 (attachVideoThumbnail) and :167-220 (buildExpandedImagePreview).
 */
export interface ExpandedImageItem {
  id?: string
  src: string | null
  name: string
  mimeType?: string
  size?: number
  file?: File | null
  type?: "video"
  /** Revoke this owned object URL; other blob URLs belong to the draft's own preview. */
  ownsSrc?: boolean
}

export interface ExpandedImagePreview {
  images: ExpandedImageItem[]
  index: number
}

/** Revoke any freshly created owned blob URLs on a preview when it will not be opened. */
export function revokeExpandedImagePreview(preview: ExpandedImagePreview): void {
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return
  for (const item of preview.images) {
    if (item.ownsSrc && item.src?.startsWith("blob:")) {
      URL.revokeObjectURL(item.src)
    }
  }
}

/** t3code:ExpandedImagePreview.tsx:161-165. */
export function attachVideoThumbnail(video: HTMLVideoElement, file: File): () => void {
  const url = URL.createObjectURL(file)
  video.src = url
  return () => URL.revokeObjectURL(url)
}

export function buildExpandedImagePreview(images: ReadonlyArray<Attachment>, selectedImageKey: string): ExpandedImagePreview | null {
  const selected = images.find((image) => image.key === selectedImageKey)
  if (selected?.file && videoMimeType({ name: selected.name, mimeType: selected.mime }) !== null) {
    return {
      images: [
        {
          id: selected.fileId ?? selected.key,
          src: URL.createObjectURL(selected.file),
          name: selected.name,
          mimeType: selected.mime,
          size: selected.size,
          file: selected.file,
          type: "video",
          ownsSrc: true,
        },
      ],
      index: 0,
    }
  }
  const previewableImages = images.flatMap((image) =>
    image.preview
      ? [
          {
            key: image.key,
            id: image.fileId ?? image.key,
            src: image.preview,
            name: image.name,
            mimeType: image.mime,
            size: image.size,
            file: image.file,
          },
        ]
      : [],
  )
  if (previewableImages.length === 0) return null
  const selectedIndex = previewableImages.findIndex((image) => image.key === selectedImageKey)
  if (selectedIndex < 0) return null
  return {
    images: previewableImages.map((image) => ({
      id: image.id,
      src: image.src,
      name: image.name,
      mimeType: image.mimeType,
      size: image.size,
      file: image.file,
    })),
    index: selectedIndex,
  }
}
