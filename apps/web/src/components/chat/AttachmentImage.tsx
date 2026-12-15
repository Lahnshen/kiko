import { useEffect, useRef, useState, type Ref, type SyntheticEvent } from "react"
import { isHeicImageFile } from "@kiko/client/timeline/lib/imageCompression"
import { lazyModule } from "~/lib/lazy"

import { runtime } from "~/lib/runtime"

const loadDecodePreview = lazyModule(() => import("@kiko/client/lib/decodeImagePreview"))

/**
 * Ported from t3code:apps/web/src/components/media/AttachmentImage.tsx: the browser cannot show HEIC or TIFF itself,
 * so the picture element's load error starts a worker decode and the img then paints the PNG it hands back.
 */
export interface AttachmentImageProps {
  readonly name: string
  readonly mimeType?: string
  readonly src?: string
  readonly alt?: string
  readonly className?: string
  readonly decoding?: "async" | "sync" | "auto"
  readonly dataPicture?: boolean
  readonly imgRef?: Ref<HTMLImageElement>
  readonly onLoad?: (event: SyntheticEvent<HTMLImageElement>) => void
  readonly onError?: (event?: SyntheticEvent<HTMLImageElement>) => void
}

export function AttachmentImage(props: AttachmentImageProps) {
  const decodable =
    isHeicImageFile({ name: props.name, type: props.mimeType ?? "" }) ||
    /\.tiff?$/i.test(props.name) ||
    /^image\/tiff$/i.test(props.mimeType ?? "")

  if (!decodable) {
    return (
      <img
        ref={props.imgRef}
        src={props.src}
        alt={props.alt ?? ""}
        className={props.className}
        decoding={props.decoding}
        data-picture={props.dataPicture ? "" : undefined}
        draggable={false}
        onLoad={props.onLoad}
        onError={props.onError}
      />
    )
  }

  return <DecodedImage key={props.src ?? props.name} {...props} />
}

type DecodeAttempt = { readonly controller: AbortController; objectUrl?: string }

function DecodedImage({
  name,
  mimeType,
  src,
  alt,
  className,
  decoding,
  dataPicture,
  imgRef,
  onLoad,
  onError,
}: AttachmentImageProps) {
  const [previewUrl, setPreviewUrl] = useState<string | undefined>(undefined)
  const attemptRef = useRef<DecodeAttempt | null>(null)

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- aborts the in-flight image load and revokes its object URL on unmount
  useEffect(() => {
    return () => {
      const current = attemptRef.current
      if (!current) return
      current.controller.abort()
      if (current.objectUrl) URL.revokeObjectURL(current.objectUrl)
      attemptRef.current = null
    }
  }, [])

  const decode = (event: SyntheticEvent<HTMLImageElement>) => {
    if (attemptRef.current !== null || !src) {
      onError?.(event)
      return
    }
    const started: DecodeAttempt = { controller: new AbortController() }
    attemptRef.current = started
    const { signal } = started.controller
    void loadDecodePreview()
      .then(async ({ decodeImagePreview }) => {
        if (signal.aborted) return
        const isHeic = /\.hei[cf]$/i.test(name) || /^image\/hei[cf]$/i.test(mimeType ?? "")
        const blob = await runtime.runPromise(decodeImagePreview(src, isHeic), { signal })
        if (signal.aborted) return
        started.objectUrl = URL.createObjectURL(blob)
        setPreviewUrl(started.objectUrl)
      })
      .catch(() => {
        if (!signal.aborted) onError?.(event)
      })
  }

  return (
    <img
      ref={imgRef}
      src={previewUrl ?? src}
      alt={alt ?? ""}
      className={className}
      decoding={decoding}
      data-picture={dataPicture ? "" : undefined}
      draggable={false}
      onLoad={onLoad}
      onError={decode}
    />
  )
}
