export interface StreamedProseSettings {
  readonly maxWidthCh: number
  readonly showTimestamp: boolean
}

export interface StreamedProseMessageProps {
  readonly role?: "user" | "assistant"
  readonly text?: string
  readonly timestamp?: number
  readonly isStreaming?: boolean
  readonly sessionId?: string
  readonly messageRef?: string
}

export const DEFAULT_STREAMED_PROSE_SETTINGS: StreamedProseSettings = {
  maxWidthCh: 68,
  showTimestamp: false,
}

export function resolveStreamedProseSettings(
  raw: Readonly<Record<string, unknown>> | undefined,
): StreamedProseSettings {
  if (!raw) return { ...DEFAULT_STREAMED_PROSE_SETTINGS }
  const widthNum = typeof raw.maxWidthCh === "number" ? raw.maxWidthCh : Number(raw.maxWidthCh)
  const maxWidthCh =
    Number.isFinite(widthNum) && widthNum >= 40 && widthNum <= 120
      ? Math.round(widthNum)
      : DEFAULT_STREAMED_PROSE_SETTINGS.maxWidthCh
  const showTimestamp =
    typeof raw.showTimestamp === "boolean"
      ? raw.showTimestamp
      : DEFAULT_STREAMED_PROSE_SETTINGS.showTimestamp
  return { maxWidthCh, showTimestamp }
}

export function splitProseParagraphs(text: string): readonly string[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  return trimmed
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

export function formatProseTimestamp(timestamp: number | undefined): string {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return ""
  const date = new Date(timestamp)
  const hours = String(date.getUTCHours()).padStart(2, "0")
  const mins = String(date.getUTCMinutes()).padStart(2, "0")
  return `${hours}:${mins} UTC`
}
