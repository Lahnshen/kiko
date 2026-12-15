const BUNDLE_CACHE_MAX_ENTRIES = 32
const bundleCache = new Map<string, Promise<string>>()

export function clearSlotBundleCache(): void {
  bundleCache.clear()
}

export function loadSlotBundle(assetUrl: string): Promise<string> {
  const cached = bundleCache.get(assetUrl)
  if (cached) return cached

  const request = fetch(assetUrl).then((response) => {
    if (!response.ok) {
      throw new Error(`Failed to fetch package slot bundle ${assetUrl} (${response.status})`)
    }
    return response.text()
  })
  const tracked = request.catch((error: unknown) => {
    bundleCache.delete(assetUrl)
    throw error
  })
  bundleCache.set(assetUrl, tracked)
  while (bundleCache.size > BUNDLE_CACHE_MAX_ENTRIES) {
    const oldest = bundleCache.keys().next().value
    if (oldest === undefined) break
    bundleCache.delete(oldest)
  }
  return tracked
}
