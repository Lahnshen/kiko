import { withStorage } from "./web-storage"
/** localStorage prefix of persisted query answers (B6); one current key set, nothing older is read. */
export const PERSISTED_QUERY_PREFIX = "kiko.query.v1:"

/** Drops every persisted query answer: they belong to the signed-in user's backend. */
export function clearPersistedQueries(): void {
  withStorage("local", (storage) => {
    const keys: string[] = []
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (key?.startsWith(PERSISTED_QUERY_PREFIX)) keys.push(key)
    }
    for (const key of keys) storage.removeItem(key)
  })
}
