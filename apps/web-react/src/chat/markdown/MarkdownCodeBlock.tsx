import { Copy01Icon, TextWrapIcon, Tick02Icon } from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { memo, useState, type ReactNode } from "react"
import { cn } from "~/lib/utils"
import { highlightCode, SUGAR_HIGH } from "~/lib/code-highlight"
import { isClipboardUnavailable, writeTextToClipboard } from "~/lib/clipboard"

export interface MarkdownCodeBlockProps {
  readonly code: string
  readonly language?: string
  readonly title?: string | null
  readonly isStreaming?: boolean
  readonly className?: string
  /** A switch between this block's code and another view of it (T3 Code's Mermaid block), before copy. */
  readonly viewToggle?: ReactNode
  /** Offers the wrap switch; a diagram has no lines to wrap. */
  readonly canWrap?: boolean
  /** Shows `children` bare under a toolbar of the toggle and copy, without the code frame (T3 Code's diagram view). */
  readonly diagram?: boolean
  /** Replaces the highlighted code under the header. */
  readonly children?: ReactNode
}

const COPY_FEEDBACK_MS = 1500

async function copyText(text: string): Promise<boolean> {
  try {
    await writeTextToClipboard(text)
    return true
  } catch (error) {
    if (isClipboardUnavailable(error)) return false
    throw error
  }
}

export const MarkdownCodeBlock = memo(function MarkdownCodeBlock({
  code,
  language,
  title,
  isStreaming = false,
  className,
  viewToggle,
  canWrap = true,
  diagram = false,
  children,
}: MarkdownCodeBlockProps) {
  const displayCode = code.endsWith("\n") ? code.slice(0, -1) : code
  const displayLang = (language ?? "").trim() || "text"
  // sugar-high is synchronous; a block still streaming in is coloured but not cached (its text keeps changing).
  const html = children === undefined ? highlightCode(displayCode, language, !isStreaming) : ""
  const [wrapped, setWrapped] = useState(false)
  const [copied, flashCopied] = useFlash(COPY_FEEDBACK_MS)

  const handleCopy = () => {
    void copyText(displayCode).then((ok) => {
      if (!ok) return
      flashCopied(true)
    })
  }

  const copyButton = (
    <button
      type="button"
      aria-label={copied ? "Copied" : "Copy code"}
      title={copied ? "Copied" : "Copy code"}
      onClick={handleCopy}
      className={cn(
        "inline-flex size-6 items-center justify-center rounded-sm transition-colors duration-snap ease-out",
        copied
          ? "text-success"
          : "text-secondary hover:bg-fill-ghost-hover hover:text-primary",
      )}
    >
      {copied ? (
        <AppIcon icon={Tick02Icon} className="size-3.5" aria-hidden="true" />
      ) : (
        <AppIcon icon={Copy01Icon} className="size-3.5" aria-hidden="true" />
      )}
    </button>
  )

  if (diagram) {
    return (
      <div className={cn("my-[0.65rem] border border-transparent", className)} data-language={displayLang}>
        <div className="flex items-center justify-end gap-0.5 pt-1.5 pr-1.5 select-none">
          {viewToggle}
          {copyButton}
        </div>
        {children}
      </div>
    )
  }

  return (
    <div
      dir="ltr"
      className={cn(
        "chat-markdown-codeblock my-[0.65rem] overflow-hidden rounded-lg border border-hairline bg-code text-start leading-snug",
        className,
      )}
      data-language={displayLang}
      data-wrap={canWrap && wrapped ? "true" : "false"}
    >
      <div className="chat-markdown-codeblock-header flex items-center justify-between gap-2 border-b border-hairline px-3 py-1.5 select-none">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-2xs font-badge text-secondary">
          <span className="truncate">{title ?? displayLang}</span>
        </span>
        <span className="flex shrink-0 items-center gap-0.5" role="toolbar" aria-label="Code block actions">
          {canWrap ? (
            <button
              type="button"
              aria-pressed={wrapped}
              aria-label={wrapped ? "Disable line wrap" : "Wrap lines"}
              title={wrapped ? "Disable line wrap" : "Wrap lines"}
              onClick={() => setWrapped((prev) => !prev)}
              className={cn(
                "inline-flex size-6 items-center justify-center rounded-sm transition-colors duration-snap ease-out",
                wrapped
                  ? "bg-fill-secondary text-primary"
                  : "text-secondary hover:bg-fill-ghost-hover hover:text-primary",
              )}
            >
              <AppIcon icon={TextWrapIcon} className="size-3.5" aria-hidden="true" />
            </button>
          ) : null}
          {viewToggle}
          {copyButton}
        </span>
      </div>
      {children ?? <CodeBody html={html} />}
    </div>
  )
})

function CodeBody({ html }: { readonly html: string }) {
  return (
    <div className="chat-markdown-code tk-scroll">
      <pre>
        <code className={SUGAR_HIGH} dangerouslySetInnerHTML={{ __html: html }} />
      </pre>
    </div>
  )
}

/** A code block's highlighted code alone, for a block that shows it beside another view (MarkdownMermaidCodeBlock). */
export function MarkdownCodeBody({ code, language, isStreaming = false }: { readonly code: string; readonly language?: string; readonly isStreaming?: boolean }) {
  return <CodeBody html={highlightCode(code.endsWith("\n") ? code.slice(0, -1) : code, language, !isStreaming)} />
}
