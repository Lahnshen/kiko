export interface ParsedExcalidrawScene {
  readonly elements: readonly Record<string, unknown>[]
  readonly appState?: Record<string, unknown>
  readonly files?: Record<string, unknown>
}

/** Safely parses a `.excalidraw` JSON document (or bare element array) into an initial scene. */
export function parseExcalidrawFile(raw: string): ParsedExcalidrawScene | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (Array.isArray(parsed)) {
      return {
        elements: parsed.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null),
      }
    }
    if (typeof parsed !== "object" || parsed === null) return null
    const obj = parsed as Record<string, unknown>
    if (!Array.isArray(obj.elements)) return null
    const elements = obj.elements.filter(
      (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
    )
    const appState =
      typeof obj.appState === "object" && obj.appState !== null
        ? (obj.appState as Record<string, unknown>)
        : undefined
    const files =
      typeof obj.files === "object" && obj.files !== null
        ? (obj.files as Record<string, unknown>)
        : undefined
    return { elements, ...(appState ? { appState } : {}), ...(files ? { files } : {}) }
  } catch {
    return null
  }
}

export function serializeExcalidrawScene(
  elements: readonly unknown[],
  appState?: Record<string, unknown>,
  files?: Record<string, unknown>,
): string {
  return JSON.stringify(
    {
      type: "excalidraw",
      version: 2,
      source: "kiko",
      elements,
      appState: {
        viewBackgroundColor: appState?.viewBackgroundColor ?? "#ffffff",
        gridSize: appState?.gridSize ?? null,
      },
      files: files ?? {},
    },
    null,
    2,
  )
}
