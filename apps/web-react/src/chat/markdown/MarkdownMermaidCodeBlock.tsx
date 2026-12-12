// Adapted from T3 Code apps/web/src/components/chat/ at 1809b8df. MIT, T3 Tools Inc. See T3-LICENSE.txt.
import { CodeIcon, WorkflowIcon } from "@hugeicons/core-free-icons"
import { Suspense, useEffect, useRef, useState } from "react"
import { IconButton } from "~/components/ui/button"
import { AppIcon } from "~/components/ui/huge-icon"
import { ErrorBoundary } from "~/components/ui/error-boundary"
import { behavior } from "~/lib/behavior"
import { MarkdownCodeBlock } from "./MarkdownCodeBlock"
import { MermaidDiagram, UNSAFE_MERMAID_SYNTAX } from "./MermaidDiagram"

// T3 switches from source to preview at fence close. For a live response
// also allow complete lines through, without assigning a partial edge an ID.
function useDiagramSource(code: string, streaming: boolean) {
  const lines = streaming ? code.slice(0, code.lastIndexOf("\n") + 1) : code
  const [preview, setPreview] = useState("")
  const last = useRef(0)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- coalesce diagram layouts against a fixed deadline, never debounce the final program
  useEffect(() => {
    if (!streaming || !lines.trim().includes("\n")) return
    const timer = window.setTimeout(
      () => {
        last.current = performance.now()
        setPreview(lines)
      },
      Math.max(0, last.current + behavior.diagramPreviewMs - performance.now()),
    )
    return () => window.clearTimeout(timer)
  }, [lines, streaming])
  return streaming ? (lines.startsWith(preview) ? preview : "") : code
}

export default function MarkdownMermaidCodeBlock({
  code,
  fenceTitle,
  isStreaming,
}: {
  code: string
  fenceTitle?: string
  isStreaming: boolean
}) {
  const [showCode, setShowCode] = useState(false)
  const source = useDiagramSource(code, isStreaming)
  const canShowDiagram = Boolean(source.trim()) && !UNSAFE_MERMAID_SYNTAX.test(code)
  const showDiagram = canShowDiagram && !showCode
  const toggleLabel = showCode ? "Show diagram" : "Show code"
  return (
    <MarkdownCodeBlock
      code={code}
      language="mermaid"
      title={fenceTitle}
      isStreaming={isStreaming}
      diagram={showDiagram}
      viewToggle={
        canShowDiagram ? (
          <IconButton
            variant="ghost-muted"
            size="icon-xs"
            onClick={() => setShowCode((value) => !value)}
            label={toggleLabel}
          >
            <AppIcon icon={showCode ? WorkflowIcon : CodeIcon} className="size-3" aria-hidden="true" />
          </IconButton>
        ) : null
      }
    >
      {showDiagram ? (
        <ErrorBoundary variant="inline" label="diagram" fallback={<pre>{code}</pre>}>
          <Suspense
            fallback={
              <pre className="invisible" aria-hidden data-thread-find-ignore>
                {source}
              </pre>
            }
          >
            <MermaidDiagram source={source} streaming={isStreaming} />
          </Suspense>
        </ErrorBoundary>
      ) : null}
    </MarkdownCodeBlock>
  )
}
