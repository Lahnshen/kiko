// Ported from T3 Code apps/web/src/components/chat/MarkdownMermaidCodeBlock.tsx at a7d41cbd. MIT, T3 Tools Inc. See T3-LICENSE.txt.
import { CodeIcon, WorkflowIcon } from "@hugeicons/core-free-icons"
import { Suspense, useEffect, useState, type ReactNode } from "react"

import { ErrorBoundary } from "~/components/ui/error-boundary"
import { IconButton } from "~/components/ui/button"
import { AppIcon } from "~/components/ui/huge-icon"
import { MarkdownCodeBlock } from "./MarkdownCodeBlock"
import { MermaidDiagram, preloadDiagram } from "./MermaidDiagram"

/**
 * A ```mermaid block: its code while the fence streams, the diagram once it closes, and a switch between the two. The
 * diagram draws on Kiko's Yuki theme (MermaidDiagram).
 */
export default function MarkdownMermaidCodeBlock({
  code,
  fenceTitle,
  isStreaming,
  onExpand,
  children,
}: {
  readonly code: string
  readonly fenceTitle: string | null
  readonly isStreaming: boolean
  readonly onExpand: (imageUrl: string) => void
  readonly children: ReactNode
}) {
  const [showCode, setShowCode] = useState(false)
  const canShowDiagram = !isStreaming && code.trim().length > 0
  const showDiagram = canShowDiagram && !showCode
  const toggleLabel = showCode ? "Show diagram" : "Show code"
  // The first line names the kind of diagram: load its renderer while the rest streams.
  const kindKnown = isStreaming && code.includes("\n")
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- starts loading the diagram renderer while the fence still streams
  useEffect(() => {
    if (kindKnown) preloadDiagram(code)
    // Only the first line matters, and only once it is known.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kindKnown])
  return (
    <MarkdownCodeBlock
      code={code}
      language="mermaid"
      title={fenceTitle}
      isStreaming={isStreaming}
      canWrap={!showDiagram}
      diagram={showDiagram}
      viewToggle={
        canShowDiagram ? (
          <IconButton
            variant="ghost-muted"
            size="icon-xs"
            label={toggleLabel}
            onClick={() => setShowCode((value) => !value)}
          >
            <AppIcon icon={showCode ? WorkflowIcon : CodeIcon} className="size-3" aria-hidden="true" />
          </IconButton>
        ) : null
      }
    >
      {showDiagram ? (
        <ErrorBoundary variant="silent" label="diagram" resetKey={code} fallback={children}>
          <Suspense
            fallback={
              <pre className="invisible" aria-hidden>
                {code}
              </pre>
            }
          >
            <MermaidDiagram source={code} onExpand={onExpand} />
          </Suspense>
        </ErrorBoundary>
      ) : (
        children
      )}
    </MarkdownCodeBlock>
  )
}
