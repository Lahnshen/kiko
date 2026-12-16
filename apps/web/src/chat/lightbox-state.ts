import { useSyncExternalStore } from "react"

/** The stored result of an in-place image annotation edit: the new bytes and a URL that shows them. */
export interface EditedImage {
  readonly src: string
  readonly file: File
  readonly ownsSrc?: boolean
}

export interface ImageAnnotationTarget {
  readonly file: File
  readonly name: string
  readonly mimeType: string
  /** Stores the flattened annotated file. Returning `null` signals save failure; returning `void` or `EditedImage` updates the lightbox in place. */
  readonly save: (file: File) => EditedImage | null | void | Promise<EditedImage | null | void>
}

export interface LightboxItem {
  readonly id: string
  readonly name: string
  /** A draft's object URL (t3code's ExpandedImageItem.src) for a file the composer holds but has not uploaded yet. */
  readonly src?: string
  /** Optional MIME type hint for preview classification. */
  readonly mime?: string
  /** Optional file size in bytes (displays immediately in the header when already known). */
  readonly size?: number
  /** Optional in-memory Blob/File so composer drafts preview immediately before upload completes. */
  readonly blob?: Blob
  /** Revoke `src` via URL.revokeObjectURL when the lightbox closes (used for owned video/file/SVG export blobs). */
  readonly revokeOnClose?: boolean
  /** Optional sanitized inline SVG markup rendered directly in the DOM so page CSS tokens & web fonts (e.g. Allo, .tk-pele tones) apply natively. */
  readonly svgMarkup?: string
  /** Optional wrapper class for `svgMarkup` (e.g. `"tk-pele"`). */
  readonly svgClassName?: string
  /** Intrinsic viewBox size for `svgMarkup`. */
  readonly svgSize?: { readonly width: number; readonly height: number }
  /** Optional original external URL shown as a fallback link when media fails to load. */
  readonly originalUrl?: string
  /** Enables in-place annotation overlay (Draw / Arrow / Text / Erase) on this image. */
  readonly edit?: ImageAnnotationTarget
  /** Optional callback to attach this media item directly into the chat composer. */
  readonly onAttachToChat?: () => void
}

export interface Opening {
  readonly items: readonly LightboxItem[]
  readonly index: number
  readonly from: HTMLElement | null
}

let currentOpening: Opening | undefined
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getLightboxOpening(): Opening | undefined {
  return currentOpening
}

export function isLightboxOpen(): boolean {
  return Boolean(currentOpening)
}

/**
 * Opens the shared viewer anchored to `from` (TDS px4 Lightbox).
 * A second open while one is already open, or with an empty list, is ignored.
 */
export function openLightbox(
  items: readonly LightboxItem[],
  index: number,
  from?: HTMLElement | null,
): boolean {
  if (currentOpening || items.length === 0) return false
  const safeIndex = ((Math.trunc(index) % items.length) + items.length) % items.length
  currentOpening = { items, index: safeIndex, from: from ?? null }
  emit()
  return true
}

export function closeLightbox(): void {
  const previous = currentOpening
  if (!previous) return
  currentOpening = undefined
  emit()
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    for (const item of previous.items) {
      if (item.revokeOnClose && item.src?.startsWith("blob:")) {
        URL.revokeObjectURL(item.src)
      }
    }
  }
}

export function useLightboxOpening(): Opening | undefined {
  return useSyncExternalStore(subscribe, getLightboxOpening, getLightboxOpening)
}
