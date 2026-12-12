import { Copy01Icon, TextWrapIcon, Tick02Icon } from "@hugeicons/core-free-icons"
import { IconButton } from "~/components/ui/button"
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
  readonly diagram?: boolean
  readonly viewToggle?: ReactNode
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
  diagram = false,
  viewToggle,
  children,
  className,
}: MarkdownCodeBlockProps) {
  const displayCode = code.endsWith("\n") ? code.slice(0, -1) : code
  const displayLang = (language ?? "").trim() || "text"
  // sugar-high is synchronous; a block still streaming in is coloured but not cached (its text keeps changing).
  const html = diagram ? "" : highlightCode(displayCode, language, !isStreaming)
  const [wrapped, setWrapped] = useState(false)
  const [copied, flashCopied] = useFlash(COPY_FEEDBACK_MS)

  const handleCopy = () => {
    void copyText(displayCode).then((ok) => {
      if (!ok) return
      flashCopied(true)
    })
  }

  const copyButton = (
    <IconButton size="icon-xs" variant="ghost-muted" label={copied ? "Copied" : "Copy code"} onClick={handleCopy}>
      <AppIcon icon={copied ? Tick02Icon : Copy01Icon} className={cn("size-3", copied && "text-success")} aria-hidden="true" />
    </IconButton>
  )

  // T3 Code MarkdownCodeBlock diagram frame, 1809b8df (MIT, see T3-LICENSE.txt).
  if (diagram) {
    return (
      <div className="my-[0.65rem] border border-transparent" data-language={displayLang}>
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
      data-wrap={wrapped ? "true" : "false"}
    >
      <div className="chat-markdown-codeblock-header flex items-center justify-between gap-2 border-b border-hairline px-3 py-1.5 select-none">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-2xs font-badge text-secondary">
          <span className="truncate">{title ?? displayLang}</span>
        </span>
        <span className="flex shrink-0 items-center gap-0.5" role="toolbar" aria-label="Code block actions">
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
          {viewToggle}
          {copyButton}
        </span>
      </div>
      <div className="chat-markdown-code tk-scroll">
        <pre>
          <code className={SUGAR_HIGH} dangerouslySetInnerHTML={{ __html: html }} />
        </pre>
      </div>
    </div>
  )
})
