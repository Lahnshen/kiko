const MAX_UPLOADED_FILE_CACHE = 256
const uploadedFileSizes = new Map<string, number>()
const uploadedFilePreviews = new Map<string, string>()

export const rememberFileSize = (id: string, size: number, preview?: string | null) => {
  if (!id) return
  if (size > 0) {
    if (uploadedFileSizes.size >= MAX_UPLOADED_FILE_CACHE && !uploadedFileSizes.has(id)) {
      const oldest = uploadedFileSizes.keys().next().value
      if (oldest !== undefined) uploadedFileSizes.delete(oldest)
    }
    uploadedFileSizes.set(id, size)
  }
  if (preview) {
    if (uploadedFilePreviews.size >= MAX_UPLOADED_FILE_CACHE && !uploadedFilePreviews.has(id)) {
      const oldest = uploadedFilePreviews.keys().next().value
      if (oldest !== undefined) uploadedFilePreviews.delete(oldest)
    }
    uploadedFilePreviews.set(id, preview)
  }
}

export const knownFileSize = (id: string): number | undefined => uploadedFileSizes.get(id)

export const knownFilePreview = (id: string): string | undefined => uploadedFilePreviews.get(id)
