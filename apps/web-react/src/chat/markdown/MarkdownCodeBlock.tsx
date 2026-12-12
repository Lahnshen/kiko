import { Copy01Icon, TextWrapIcon, Tick02Icon } from "@hugeicons/core-free-icons"
import { useFlash } from "~/hooks/useFlash"
import { AppIcon } from "~/components/ui/huge-icon"
import { memo, useState } from "react"
import { cn } from "~/lib/utils"
import { highlightCode, SUGAR_HIGH } from "~/lib/code-highlight"
import { isClipboardUnavailable, writeTextToClipboard } from "~/lib/clipboard"

export interface MarkdownCodeBlockProps {
  readonly code: string
  readonly language?: string
  readonly title?: string | null
  readonly isStreaming?: boolean
  readonly className?: string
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
}: MarkdownCodeBlockProps) {
  const displayCode = code.endsWith("\n") ? code.slice(0, -1) : code
  const displayLang = (language ?? "").trim() || "text"
  // sugar-high is synchronous; a block still streaming in is coloured but not cached (its text keeps changing).
  const html = highlightCode(displayCode, language, !isStreaming)
  const [wrapped, setWrapped] = useState(false)
  const [copied, flashCopied] = useFlash(COPY_FEEDBACK_MS)

  const handleCopy = () => {
    void copyText(displayCode).then((ok) => {
      if (!ok) return
      flashCopied(true)
    })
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
