import type { FileKind } from "./workspace-source"

export function fileKindFromName(name: string, mime?: string): FileKind {
  const m = (mime ?? "").toLowerCase()
  if (m.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg|avif|ico)$/i.test(name)) return "image"
  if (m.startsWith("video/") || /\.(mp4|mov|webm|m4v)$/i.test(name)) return "video"
  if (m === "application/pdf" || /\.pdf$/i.test(name)) return "pdf"
  if (m.includes("spreadsheet") || m === "text/csv" || /\.(csv|tsv|xlsx)$/i.test(name)) return "table"
  if (
    m.includes("json") ||
    m.includes("javascript") ||
    m.includes("typescript") ||
    /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|html?|css|json|ya?ml|toml|sql|sh|xml)$/i.test(name)
  ) {
    return "code"
  }
  if (m.startsWith("text/") || m.includes("word") || /\.(md|markdown|txt|docx|rtf)$/i.test(name)) return "doc"
  return "other"
}

export function formatFileSize(size: number | undefined): string {
  if (!size || !Number.isFinite(size) || size <= 0) return "0 B"
  if (size < 1024) return `${Math.round(size)} B`
  const kb = size / 1024
  if (kb < 1024) return kb >= 10 ? `${Math.round(kb)} KB` : `${kb.toFixed(1).replace(/\.0$/, "")} KB`
  const mb = kb / 1024
  return `${mb.toFixed(1).replace(/\.0$/, "")} MB`
}
