import { MAIN_THREAD_ID } from "@kiko/protocol"

/** The route path of a thread: the main thread lives at `/`, every other one at `/c/<id>`. */
export const threadPath = (id: string): string => (id === MAIN_THREAD_ID ? "/" : `/c/${encodeURIComponent(id)}`)

/** The thread a route path shows, the inverse of `threadPath`. */
export function threadIdFromPath(pathname: string): string {
  const id = /^\/c\/([^/?#]+)/.exec(pathname)?.[1]
  return id ? decodeURIComponent(id) : MAIN_THREAD_ID
}
