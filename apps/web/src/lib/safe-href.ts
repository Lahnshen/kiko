import { KIKO_API } from "@kiko/protocol"

/** Allowlists http(s) URLs and Kiko's own file paths (canonical `/api/v1/files/`, legacy `/api/files/`), rejecting javascript:/data:/protocol-relative URLs. */
export function safeHref(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const s = raw.trim()
  if (/^https?:\/\//i.test(s) || s.startsWith(`${KIKO_API.files()}/`) || s.startsWith("/api/files/"))
    return s
  return undefined
}
