import { MAIN_THREAD_ID } from "@kiko/protocol"
import type { Session } from "~/state/app-store"

export const MAIN_CHAT_NAME = "Yuki"

export function isMainChat(id: string | null | undefined): boolean {
  return id === MAIN_THREAD_ID
}

export function getChatDisplayTitle(
  id: string | null | undefined,
  title?: string | null,
): string {
  if (isMainChat(id)) return MAIN_CHAT_NAME
  return title?.trim() || "New chat"
}

export function isEmptyDraftChat(session: Session): boolean {
  if (isMainChat(session.id)) return false
  if (session.meta?.pinned || session.meta?.archived) return false
  if (session.busy || session.status === "working" || session.status === "needs") return false
  if (session.messageCount > 0) return false
  if (session.preview?.trim()) return false
  if (session.meta?.title?.trim()) return false
  if (session.plainTitle?.trim()) return false
  if (session.title?.trim()) return false
  return true
}
