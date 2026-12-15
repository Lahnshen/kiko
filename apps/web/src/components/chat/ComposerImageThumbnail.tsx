import { useEffect, useState, type ReactNode } from "react"
import {
  createComposerImageThumbnail,
  isHeicImageFile,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
  readComposerImageThumbnail,
} from "@kiko/client/timeline/lib/imageCompression"
import { cn } from "~/lib/utils"

/**
 * Ported from t3code:apps/web/src/components/chat/ComposerImageThumbnail.tsx:8-79.
 * The tile paints a local object URL at once, then swaps to the 256px thumbnail once it decodes,
 * and keeps the local preview when the thumbnail fails.
 */
export function ComposerImageThumbnail({
  file,
  alt,
  className,
  fallback,
}: {
  readonly file: File
  readonly alt: string
  readonly className: string
  readonly fallback: ReactNode
}) {
  const [preview, setPreview] = useState<{ readonly file: File; readonly src: string | null }>(() => ({
    file,
    src: readComposerImageThumbnail(file) ?? null,
  }))
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null)
  const [failedSrc, setFailedSrc] = useState<string | null>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- decodes the image file into a thumbnail object URL and revokes it on change
  useEffect(() => {
    let disposed = false
    let localUrl: string | undefined
    const cached = readComposerImageThumbnail(file)
    if (cached !== undefined) {
      setPreview({ file, src: cached })
    } else if (file.size <= MAX_COMPRESSIBLE_SOURCE_BYTES && !isHeicImageFile(file)) {
      localUrl = URL.createObjectURL(file)
      setPreview({ file, src: localUrl })
    }
    if (cached === undefined) {
      void createComposerImageThumbnail(file).then(async (thumbnail) => {
        if (disposed) return
        if (!thumbnail) {
          if (!localUrl) setPreview({ file, src: null })
          return
        }
        const image = new Image()
        image.src = thumbnail
        try {
          await image.decode()
          if (!disposed) setPreview({ file, src: thumbnail })
        } catch (error) {
          if (!(error instanceof DOMException)) throw error
        }
      })
    }
    return () => {
      disposed = true
      if (localUrl) URL.revokeObjectURL(localUrl)
    }
  }, [file])

  const src = preview.file === file ? preview.src : (readComposerImageThumbnail(file) ?? null)
  const shown = src && failedSrc !== src ? src : null

  if (!shown) {
    return <>{fallback}</>
  }

  return (
    <span className="relative block size-full">
      {loadedSrc !== shown ? fallback : null}
      <img
        ref={(image) => {
          if (image && image.complete && image.naturalWidth > 0 && loadedSrc !== shown) {
            setLoadedSrc(shown)
          }
        }}
        src={shown}
        alt={alt}
        onLoad={() => setLoadedSrc(shown)}
        onError={() => setFailedSrc(shown)}
        className={cn(className, loadedSrc !== shown && "invisible absolute inset-0")}
      />
    </span>
  )
}
