import { Excalidraw } from "@excalidraw/excalidraw"
import type { ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types"
import "@excalidraw/excalidraw/index.css"
import { useMemo } from "react"
import { parseExcalidrawFile } from "~/flowchart/excalidraw/scene"

export interface ExcalidrawViewerProps {
  readonly text: string
  readonly title?: string
}

/**
 * Lazy-loaded interactive Excalidraw viewer for `.excalidraw` workspace & attachment files.
 */
export default function ExcalidrawViewer({ text, title }: ExcalidrawViewerProps) {
  const parsed = useMemo(() => parseExcalidrawFile(text), [text])

  if (!parsed) {
    return (
      <div
        role="alert"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center"
      >
        <p className="max-w-md text-body font-medium text-secondary">
          Could not parse {title ?? "this Excalidraw file"} as a valid Excalidraw scene.
        </p>
        <p className="text-caption text-muted">Switch to source view to inspect the raw JSON.</p>
      </div>
    )
  }

  const initialData: ExcalidrawInitialDataState = {
    elements: parsed.elements as unknown as NonNullable<ExcalidrawInitialDataState["elements"]>,
    appState: {
      ...parsed.appState,
      theme: "dark",
    },
    files: parsed.files as ExcalidrawInitialDataState["files"],
    scrollToContent: true,
  }

  return (
    <div
      className="tk-excalidraw-viewer min-h-0 min-w-0 flex-1 overflow-hidden bg-sunken"
      data-excalidraw-viewer=""
    >
      <Excalidraw
        theme="dark"
        initialData={initialData}
        UIOptions={{
          canvasActions: {
            saveToActiveFile: false,
            export: { saveFileToDisk: true },
            toggleTheme: true,
          },
        }}
      />
    </div>
  )
}
