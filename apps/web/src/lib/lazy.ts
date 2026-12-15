/**
 * A module loaded on first use, kept once it lands and asked for again after it fails. A dynamic import caches its own
 * rejection, so a chunk that 404s while a deploy swaps builds would leave its feature blank for the life of the tab; this
 * drops the failed attempt, so the next use tries again and a recovered network, or the new build after a reload, is
 * enough to bring the feature back.
 */
export function lazyModule<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined
  return () =>
    (pending ??= load().catch((cause: unknown) => {
      pending = undefined
      throw cause
    }))
}
