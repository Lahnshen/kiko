// Ported from T3 Code apps/web/src/components/chat/MarkdownMermaidCodeBlock.tsx at a7d41cbd. MIT, T3 Tools Inc. See T3-LICENSE.txt.
import { ArrowExpand01Icon, CodeIcon, Copy01Icon, Tick02Icon, WorkflowIcon } from "@hugeicons/core-free-icons"
import { Suspense, useEffect, useRef, useState, type ReactNode } from "react"

import { ErrorBoundary } from "~/components/ui/error-boundary"
import { IconButton } from "~/components/ui/button"
import { AppIcon } from "~/components/ui/huge-icon"
import { useFlash } from "~/hooks/useFlash"
import { writeTextToClipboard } from "~/lib/clipboard"
import { cn } from "~/lib/utils"
import { MarkdownCodeBlock } from "./MarkdownCodeBlock"
import {
  MermaidDiagram,
  preloadDiagram,
  prepareDiagramExpand,
  type ExpandedDiagramPayload,
} from "./MermaidDiagram"

/**
 * A ```mermaid block: its code while the fence streams, the diagram once it closes, and a switch between the two. The
 * diagram draws on Kiko's Yuki theme (MermaidDiagram).
 */
export default function MarkdownMermaidCodeBlock({
  code,
  fenceTitle,
  isStreaming,
  onExpand,
  standalone = false,
  children,
}: {
  readonly code: string
  readonly fenceTitle: string | null
  readonly isStreaming: boolean
  readonly onExpand: (payload: ExpandedDiagramPayload) => void
  readonly standalone?: boolean
  readonly children: ReactNode
}) {
  const [showCode, setShowCode] = useState(false)
  const [copied, flashCopied] = useFlash(1500)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const canShowDiagram = !isStreaming && code.trim().length > 0
  const showDiagram = canShowDiagram && !showCode
  const toggleLabel = showCode ? "Show diagram" : "Show code"
  // Preload the diagram parser as soon as the first line is known (both streaming and static markdown files).
  const kindKnown = code.includes("\n") || (!isStreaming && code.trim().length > 0)
  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- starts loading the diagram renderer as soon as the diagram kind is known
  useEffect(() => {
    if (kindKnown) preloadDiagram(code)
    // Only the first line matters, and only once it is known.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kindKnown])

  const handleCopy = () => {
    const clean = code.endsWith("\n") ? code.slice(0, -1) : code
    void writeTextToClipboard(clean).then(() => flashCopied(true))
  }

  const handleExpand = () => {
    const svg = bodyRef.current?.querySelector("svg")
    if (svg) onExpand(prepareDiagramExpand(svg))
  }

  if (standalone) {
    return (
      <figure
        className="group/mermaid m-0 w-full min-w-0"
        data-language="mermaid"
        data-standalone-diagram="mermaid"
        data-streaming={isStreaming ? "true" : undefined}
      >
        <figcaption className="flex items-center justify-between gap-2 px-0.5 pb-2 select-none">
          <span className="truncate text-footnote font-medium text-primary">
            {fenceTitle || (isStreaming ? "Building diagram…" : "Diagram")}
          </span>

          <div
            className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity duration-snap group-hover/mermaid:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100"
            role="toolbar"
            aria-label="Diagram actions"
          >
            {showDiagram ? (
              <IconButton
                variant="ghost-muted"
                size="icon-xs"
                label="Expand diagram"
                onClick={handleExpand}
              >
                <AppIcon icon={ArrowExpand01Icon} className="size-3.5" aria-hidden="true" />
              </IconButton>
            ) : null}

            {canShowDiagram ? (
              <IconButton
                variant="ghost-muted"
                size="icon-xs"
                label={toggleLabel}
                onClick={() => setShowCode((value) => !value)}
              >
                <AppIcon icon={showCode ? WorkflowIcon : CodeIcon} className="size-3.5" aria-hidden="true" />
              </IconButton>
            ) : null}

            <IconButton
              variant="ghost-muted"
              size="icon-xs"
              label={copied ? "Copied" : "Copy Mermaid source"}
              onClick={handleCopy}
            >
              <AppIcon
                icon={copied ? Tick02Icon : Copy01Icon}
                className={cn("size-3.5", copied && "text-success")}
                aria-hidden="true"
              />
            </IconButton>
          </div>
        </figcaption>

        <div className="tk-diagram-rule" data-streaming={isStreaming ? "true" : undefined} />

        {showDiagram ? (
          <div ref={bodyRef} className="w-full px-1 py-5 sm:px-2 sm:py-6">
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
          </div>
        ) : (
          <div className="my-2 overflow-hidden rounded-lg border border-hairline bg-code text-start">{children}</div>
        )}

        <div className="tk-diagram-rule" />
      </figure>
    )
  }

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
