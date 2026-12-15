import type { RumMark } from "@kiko/protocol"

/** Marks a boot milestone once per page load (P4.4); the Rum service reports the marks with the page's batch. */
export function markOnce(name: RumMark): void {
  if (typeof performance === "undefined" || performance.getEntriesByName(name, "mark").length > 0) return
  performance.mark(name)
}
