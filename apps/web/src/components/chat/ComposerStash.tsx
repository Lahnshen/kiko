import { Bookmark01Icon, Cancel01Icon, File02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { useState, type KeyboardEvent } from "react"
import type { PromptStashEntry } from "@kiko/client/chat/promptStash"
import { stashSnippet } from "@kiko/client/chat/promptStash"
import { buttonClass } from "~/components/ui/button"
import { menuItemClass, menuPopupClass, menuViewportClass } from "~/components/ui/menu"
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover"
import { cn } from "~/lib/utils"
import { plainText } from "~/state/app-store"
import {
  ComposerBannerActions,
  ComposerBannerContent,
  ComposerBannerCount,
  ComposerBannerIcon,
  ComposerBannerRoot,
  ComposerBannerRow,
} from "./composer-banner"

function relativeStashTime(createdAt: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(createdAt)) / 1000))
  if (Number.isNaN(diffSec) || diffSec < 60) return "just now"
  const mins = Math.floor(diffSec / 60)
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

/**
 * Ported from apps/web/src/components/chat/ComposerStash.tsx:
 * A pill above the composer that opens the stashed prompts in a Popover.
 * Enter or click restores a prompt; Delete/Backspace or × removes it.
 */
export function ComposerStash({
  entries,
  open,
  onOpenChange,
  onRestore,
  onDelete,
}: {
  readonly entries: readonly PromptStashEntry[]
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onRestore: (entry: PromptStashEntry) => void
  readonly onDelete: (entry: PromptStashEntry) => void
}) {
  const [highlight, setHighlightedIndex] = useState(0)
  const highlightedIndex = Math.min(highlight, Math.max(0, entries.length - 1))

  const remove = (entry: PromptStashEntry) => {
    onDelete(entry)
    if (entries.length === 1) onOpenChange(false)
  }

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (entries.length === 0) return
    if (event.key === "ArrowDown") {
      event.preventDefault()
      setHighlightedIndex((i) => (i + 1) % entries.length)
      return
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      setHighlightedIndex((i) => (i - 1 + entries.length) % entries.length)
      return
    }
    if (event.key === "Enter") {
      const chosen = entries[highlightedIndex]
      if (!chosen) return
      event.preventDefault()
      onRestore(chosen)
      return
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      const target = entries[highlightedIndex]
      if (!target) return
      event.preventDefault()
      remove(target)
    }
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <ComposerBannerRoot density="comfortable" width="content" className="ml-auto">
        <PopoverTrigger
          data-prompt-stash-badge="true"
          aria-label={`Stashed prompts: ${entries.length}`}
          className="w-full cursor-pointer rounded-[inherit] border-0 bg-transparent p-0 text-secondary outline-none transition-colors duration-snap hover:text-primary focus-visible:ring-2 focus-visible:ring-fill-accent aria-expanded:text-primary"
        >
          <ComposerBannerRow>
            <ComposerBannerIcon>
              <AppIcon icon={Bookmark01Icon} className="size-3.5" aria-hidden="true" />
            </ComposerBannerIcon>
            <ComposerBannerContent>Stash</ComposerBannerContent>
            <ComposerBannerActions>
              <ComposerBannerCount className="text-secondary">{entries.length}</ComposerBannerCount>
            </ComposerBannerActions>
          </ComposerBannerRow>
        </PopoverTrigger>
      </ComposerBannerRoot>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        padding="none"
        data-prompt-stash-menu="true"
        className={cn(menuPopupClass, "w-80 max-w-[min(20rem,calc(100vw-2rem))]")}
      >
        <div
          role="listbox"
          tabIndex={0}
          aria-label="Stashed prompts"
          onKeyDown={handleListKeyDown}
          className={cn(menuViewportClass, "max-h-[min(var(--available-height),14rem)] outline-none")}
        >
          {entries.map((item, idx) => (
            <div
              key={item.id}
              data-highlighted={idx === highlightedIndex ? "" : undefined}
              onMouseEnter={() => setHighlightedIndex(idx)}
              className={cn(menuItemClass, "group/stash-row pe-1")}
            >
              {/* Restore and delete are sibling buttons: a <button> inside a
                  clickable row is invalid nested-interactive markup. */}
              <button
                type="button"
                role="option"
                aria-selected={idx === highlightedIndex}
                onClick={() => onRestore(item)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left text-inherit"
              >
                <AppIcon icon={File02Icon} className="size-4 shrink-0 text-secondary" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  {stashSnippet({ ...item, prompt: plainText(item.prompt) }) || plainText(stashSnippet(item)) || "(empty)"}
                </span>
                <span className="shrink-0 text-footnote font-normal text-muted tabular-nums">
                  {relativeStashTime(item.createdAt)}
                </span>
              </button>
              <button
                type="button"
                tabIndex={-1}
                aria-label="Delete stashed prompt"
                className={cn(buttonClass("ghost-muted", "icon-xs"), "shrink-0 opacity-70 hover:opacity-100")}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation()
                  remove(item)
                }}
              >
                <AppIcon icon={Cancel01Icon} className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}
