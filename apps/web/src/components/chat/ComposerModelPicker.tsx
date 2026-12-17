import { Search01Icon, StarIcon, Tick02Icon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react"
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover"
import { toast } from "~/components/ui/toast"
import { ProviderLogo } from "~/components/ui/provider-logo"
import { useWorkspaceStore } from "~/state/workspace-store"
import { cn } from "~/lib/utils"
import { MAIN_THREAD_ID } from "@kiko/protocol"
import {
  setThreadModelOverride,
  useSessionById,
  useThreadMeta,
  useThreadModelOverride,
} from "~/state/app-store"
import {
  useModelsQuery,
  useSessionConfigureMutation,
  useSettingsQuery,
  type ModelListEntry,
} from "~/state/queries"
import * as Schema from "effect/Schema"
import { storedJson } from "../../lib/web-storage"

const FAVORITES_STORAGE_KEY = "kiko.model-favorites.v1"

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  opencode: "OpenCode",
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  deepseek: "DeepSeek",
  mistral: "Mistral",
  openrouter: "OpenRouter",
}

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  none: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
}

const EFFORT_TRIGGER_LABELS: Readonly<Record<string, string>> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
}

interface SessionConfigShape {
  readonly model?: string
  readonly thinkingLevel?: string
}

function readSessionConfig(meta: unknown): SessionConfigShape | null {
  if (!meta || typeof meta !== "object" || !("config" in meta)) return null
  const config = meta.config
  if (!config || typeof config !== "object") return null
  const model = "model" in config && typeof config.model === "string" ? config.model : undefined
  const thinkingLevel =
    "thinkingLevel" in config && typeof config.thinkingLevel === "string"
      ? config.thinkingLevel
      : undefined
  if (!model && !thinkingLevel) return null
  return { model, thinkingLevel }
}

function modelSpecOf(model: ModelListEntry): string {
  return `${model.provider}/${model.id}`
}

function formatProviderLabel(provider: string): string {
  const known = PROVIDER_LABELS[provider.toLowerCase()]
  if (known) return known
  return provider.length > 0 ? provider[0]!.toUpperCase() + provider.slice(1) : provider
}

function formatModelFallbackName(spec: string): string {
  const trimmed = spec.trim()
  if (!trimmed) return "Choose model"
  const slash = trimmed.indexOf("/")
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

function formatEffortLabel(level: string): string {
  return (
    EFFORT_LABELS[level.toLowerCase()] ??
    (level.length > 0 ? level[0]!.toUpperCase() + level.slice(1) : level)
  )
}

function formatEffortTrigger(level: string, supported: readonly string[]): string | null {
  if (!level || level === "off" || level === "none" || supported.length === 0) return null
  if (!supported.includes(level)) return null
  return (
    EFFORT_TRIGGER_LABELS[level.toLowerCase()] ??
    (level.length > 0 ? level[0]!.toUpperCase() + level.slice(1) : null)
  )
}

function isUnknownThreadError(err: unknown): boolean {
  if (err && typeof err === "object") {
    if ("code" in err && err.code === "unknown_thread") return true
    if (
      "message" in err &&
      typeof err.message === "string" &&
      err.message.includes("unknown_thread")
    ) {
      return true
    }
  }
  return err instanceof Error && err.message.includes("unknown_thread")
}

const storedFavorites = storedJson(FAVORITES_STORAGE_KEY, Schema.Array(Schema.String), [])

function loadFavorites(): ReadonlySet<string> {
  return new Set(storedFavorites.read())
}

function saveFavorites(next: ReadonlySet<string>): void {
  storedFavorites.write([...next])
}

function ProviderGlyph({
  provider,
  className,
}: {
  readonly provider: string
  readonly className?: string
}) {
  const key = provider.toLowerCase()
  if (key === "anthropic" || key.includes("claude")) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className={cn("shrink-0", className)}
      >
        <path d="M13.83 3.5h-3.66L3.5 20.5h3.58l1.36-3.64h7.12l1.36 3.64h3.58L13.83 3.5Zm-4.2 10.36L12 7.52l2.37 6.34H9.63Z" />
      </svg>
    )
  }
  if (key === "openai" || key === "codex") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className={cn("shrink-0", className)}
      >
        <path d="M22.28 9.82a5.98 5.98 0 0 0-.52-4.91 6.05 6.05 0 0 0-6.51-2.9A6.07 6.07 0 0 0 4.98 4.18a5.98 5.98 0 0 0-4 2.9 6.05 6.05 0 0 0 .74 7.1 5.98 5.98 0 0 0 .51 4.91 6.05 6.05 0 0 0 6.51 2.9A5.98 5.98 0 0 0 13.26 24a6.06 6.06 0 0 0 5.77-4.21 5.99 5.99 0 0 0 4-2.9 6.06 6.06 0 0 0-.75-7.07Zm-9.02 12.61a4.48 4.48 0 0 1-2.88-1.04l.14-.08 4.78-2.76a.8.8 0 0 0 .39-.68v-6.74l2.02 1.17a.07.07 0 0 1 .04.05v5.58a4.5 4.5 0 0 1-4.49 4.5Zm-9.66-4.13a4.47 4.47 0 0 1-.54-3.01l.14.09 4.78 2.76a.77.77 0 0 0 .78 0l5.84-3.37v2.33a.08.08 0 0 1-.03.06l-4.84 2.79a4.5 4.5 0 0 1-6.13-1.65ZM2.34 7.9a4.49 4.49 0 0 1 2.37-1.97V11.6a.77.77 0 0 0 .39.68l5.81 3.35-2.02 1.17a.08.08 0 0 1-.07 0l-4.83-2.79A4.5 4.5 0 0 1 2.34 7.9Zm16.6 3.86-5.83-3.39 2.02-1.16a.08.08 0 0 1 .07 0l4.83 2.79a4.49 4.49 0 0 1-.68 8.1v-5.67a.79.79 0 0 0-.41-.67Zm2.01-3.02-.14-.09-4.77-2.78a.78.78 0 0 0-.79 0L9.41 9.23V6.9a.07.07 0 0 1 .03-.06l4.83-2.79a4.5 4.5 0 0 1 6.68 4.66ZM8.31 12.86 6.29 11.7a.08.08 0 0 1-.04-.06V6.07a4.5 4.5 0 0 1 7.38-3.45l-.14.08-4.78 2.76a.8.8 0 0 0-.39.68l-.01 6.72Zm1.1-2.37 2.6-1.5 2.6 1.5v3l-2.6 1.5-2.6-1.5v-3Z" />
      </svg>
    )
  }
  if (key === "google" || key.includes("gemini")) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="currentColor"
        aria-hidden="true"
        className={cn("shrink-0", className)}
      >
        <path d="M12 2c.6 5.1 4.9 9.4 10 10-5.1.6-9.4 4.9-10 10-.6-5.1-4.9-9.4-10-10 5.1-.6 9.4-4.9 10-10Z" />
      </svg>
    )
  }
  if (key === "openrouter") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={cn("shrink-0", className)}
      >
        <circle cx="5" cy="12" r="2.2" />
        <circle cx="19" cy="6" r="2.2" />
        <circle cx="19" cy="18" r="2.2" />
        <path d="M7.2 12h4.3l5.5-5.2M11.5 12l5.5 5.2" />
      </svg>
    )
  }
  if (key === "opencode") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={cn("shrink-0", className)}
      >
        <rect x="4" y="4" width="16" height="16" rx="3" />
        <path d="M9 10l2.5 2L9 14M13 14h2.5" />
      </svg>
    )
  }
  return <ProviderLogo providerId={provider} label={formatProviderLabel(provider)} size={14} className={className} />
}

export const ComposerModelPicker = memo(function ComposerModelPicker({
  sessionId,
}: {
  readonly sessionId: string
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [selectedTab, setSelectedTab] = useState<string>("favorites")
  const [highlightedIndex, setHighlightedIndex] = useState(0)
  const [favorites, setFavorites] = useState<ReadonlySet<string>>(() => loadFavorites())
  const [indicatorTop, setIndicatorTop] = useState<number | null>(null)

  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const sidebarRef = useRef<HTMLDivElement | null>(null)
  const effortColRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef<Array<HTMLDivElement | null>>([])

  const {
    data: models = [],
    isLoading: isModelsLoading,
    isError: isModelsError,
    refetch: refetchModels,
  } = useModelsQuery()
  const { data: settings } = useSettingsQuery()
  const session = useSessionById(sessionId)
  const threadMeta = useThreadMeta(sessionId)
  const override = useThreadModelOverride(sessionId)
  const sessionConfigure = useSessionConfigureMutation()

  const sessionConfig = useMemo(() => readSessionConfig(threadMeta), [threadMeta])

  const activeModelSpec = override?.model || sessionConfig?.model || settings?.model || ""
  const activeThinking = override?.thinkingLevel || sessionConfig?.thinkingLevel || ""

  const selectedModel = useMemo(() => {
    if (!activeModelSpec) return undefined
    // Exact match only: falling back to models[0] silently overwrites the
    // configured model (notably on effort changes) with an unrelated one.
    return (
      models.find((m) => modelSpecOf(m) === activeModelSpec) ??
      models.find((m) => m.id === activeModelSpec)
    )
  }, [models, activeModelSpec])

  const providers = useMemo(() => {
    const seen = new Set<string>()
    const list: { readonly id: string; readonly label: string }[] = []
    for (const model of models) {
      if (seen.has(model.provider)) continue
      seen.add(model.provider)
      list.push({ id: model.provider, label: formatProviderLabel(model.provider) })
    }
    return list
  }, [models])

  const modelLabel = selectedModel?.name || formatModelFallbackName(activeModelSpec)
  const effortLabel = useMemo(
    () => formatEffortTrigger(activeThinking, selectedModel?.thinkingLevels ?? []),
    [activeThinking, selectedModel],
  )

  const isSearching = query.trim().length > 0

  const visibleModels = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle) {
      return models.filter(
        (m) =>
          m.name.toLowerCase().includes(needle) ||
          m.id.toLowerCase().includes(needle) ||
          m.provider.toLowerCase().includes(needle) ||
          formatProviderLabel(m.provider).toLowerCase().includes(needle),
      )
    }
    if (selectedTab === "favorites") {
      return models.filter((m) => favorites.has(modelSpecOf(m)))
    }
    return models.filter((m) => m.provider === selectedTab)
  }, [favorites, models, query, selectedTab])

  const [shownOpen, setShownOpen] = useState(open)
  if (shownOpen !== open) {
    setShownOpen(open)
    if (open) {
      setSelectedTab(selectedModel?.provider ?? (favorites.size > 0 ? "favorites" : providers[0]?.id ?? "favorites"))
    } else {
      setQuery("")
    }
  }

  const listBasis = `${selectedTab}\u0000${query}\u0000${visibleModels.length}`
  const [highlightBasis, setHighlightBasis] = useState<string | null>(null)
  if (open && highlightBasis !== listBasis) {
    setHighlightBasis(listBasis)
    const selectedIdx = visibleModels.findIndex(
      (m) => selectedModel && modelSpecOf(m) === modelSpecOf(selectedModel),
    )
    setHighlightedIndex(selectedIdx >= 0 ? selectedIdx : 0)
  } else if (!open && highlightBasis !== null) {
    setHighlightBasis(null)
  }

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- moves DOM focus to the search input once the popover has painted
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => {
      searchInputRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [open])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- scrolls the highlighted DOM row into view
  useEffect(() => {
    if (!open) return
    itemRefs.current[highlightedIndex]?.scrollIntoView({ block: "nearest" })
  }, [highlightedIndex, open])

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- measures the active provider button in the DOM to place the indicator
  useLayoutEffect(() => {
    if (!open) return
    const container = sidebarRef.current
    if (!container) return
    const activeBtn = Array.from(
      container.querySelectorAll<HTMLElement>("[data-model-picker-provider]"),
    ).find((el) => el.dataset.modelPickerProvider === selectedTab)
    if (!activeBtn) {
      setIndicatorTop(null)
      return
    }
    setIndicatorTop(activeBtn.offsetTop + activeBtn.offsetHeight / 2 - 10)
  }, [open, selectedTab, providers])

  const focusEffortColumn = useCallback(() => {
    const column = effortColRef.current
    if (!column) return false
    const target =
      column.querySelector<HTMLElement>('[data-effort-level][aria-checked="true"]:not(:disabled)') ??
      column.querySelector<HTMLElement>("[data-effort-level]:not(:disabled)")
    target?.focus({ preventScroll: true })
    target?.scrollIntoView({ block: "nearest" })
    return target != null
  }, [])

  const focusSidebar = useCallback(() => {
    const container = sidebarRef.current
    if (!container) return
    const target =
      container.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:not(:disabled)') ??
      container.querySelector<HTMLButtonElement>("button:not(:disabled)")
    target?.focus({ preventScroll: true })
  }, [])

  const persistConfiguration = useCallback(
    (nextModel: string | undefined, nextThinking: string | undefined) => {
      if (!session && sessionId !== MAIN_THREAD_ID) return
      sessionConfigure.mutate(
        {
          sessionId,
          ...(nextModel ? { model: nextModel } : {}),
          ...(nextThinking ? { thinkingLevel: nextThinking } : {}),
        },
        {
          onError: (err) => {
            if (isUnknownThreadError(err)) return
            toast.error(
              "Couldn’t update model",
              err instanceof Error ? err.message : String(err),
            )
          },
        },
      )
    },
    [session, sessionConfigure, sessionId],
  )

  const handleSelectModel = useCallback(
    (model: ModelListEntry) => {
      const nextSpec = modelSpecOf(model)
      const nextThinking =
        activeThinking && model.thinkingLevels.includes(activeThinking)
          ? activeThinking
          : undefined
      setThreadModelOverride(sessionId, {
        model: nextSpec,
        thinkingLevel: nextThinking,
      })
      persistConfiguration(nextSpec, nextThinking)
      if (model.thinkingLevels.length > 0) {
        requestAnimationFrame(() => {
          focusEffortColumn()
        })
      }
    },
    [activeThinking, focusEffortColumn, persistConfiguration, sessionId],
  )

  const handleSelectThinking = useCallback(
    (level: string) => {
      const nextModel = selectedModel ? modelSpecOf(selectedModel) : activeModelSpec || undefined
      setThreadModelOverride(sessionId, {
        ...(nextModel ? { model: nextModel } : {}),
        thinkingLevel: level,
      })
      persistConfiguration(nextModel, level)
    },
    [activeModelSpec, persistConfiguration, selectedModel, sessionId],
  )

  const handleToggleFavorite = useCallback((spec: string) => {
    setFavorites((prev) => {
      const next = new Set(prev)
      if (next.has(spec)) {
        next.delete(spec)
      } else {
        next.add(spec)
      }
      saveFavorites(next)
      return next
    })
  }, [])

  const handleSearchKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent.isComposing) return
      if (event.key === "ArrowDown") {
        event.preventDefault()
        if (visibleModels.length === 0) return
        setHighlightedIndex((prev) => (prev + 1) % visibleModels.length)
      } else if (event.key === "ArrowUp") {
        event.preventDefault()
        if (visibleModels.length === 0) return
        setHighlightedIndex((prev) => (prev - 1 + visibleModels.length) % visibleModels.length)
      } else if (event.key === "ArrowLeft" && query.length === 0) {
        event.preventDefault()
        focusSidebar()
      } else if (
        event.key === "ArrowRight" &&
        event.currentTarget.selectionStart === query.length
      ) {
        event.preventDefault()
        focusEffortColumn()
      } else if (event.key === "Enter") {
        event.preventDefault()
        const picked = visibleModels[highlightedIndex]
        if (picked) handleSelectModel(picked)
      } else if (event.key === "Escape") {
        event.preventDefault()
        setOpen(false)
      }
    },
    [
      focusEffortColumn,
      focusSidebar,
      handleSelectModel,
      highlightedIndex,
      query.length,
      visibleModels,
    ],
  )

  const handleSidebarKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const tabs = ["favorites", ...providers.map((p) => p.id)]
      if (event.key === "ArrowRight") {
        event.preventDefault()
        searchInputRef.current?.focus()
        return
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault()
        const currentIdx = tabs.indexOf(selectedTab)
        const nextIdx =
          event.key === "ArrowDown"
            ? (currentIdx + 1) % tabs.length
            : (currentIdx - 1 + tabs.length) % tabs.length
        const nextTab = tabs[nextIdx]
        if (nextTab) {
          setSelectedTab(nextTab)
          requestAnimationFrame(() => {
            sidebarRef.current
              ?.querySelector<HTMLButtonElement>(
                `[data-model-picker-provider="${nextTab}"] button`,
              )
              ?.focus({ preventScroll: true })
          })
        }
      } else if (event.key === "Escape") {
        event.preventDefault()
        setOpen(false)
      }
    },
    [providers, selectedTab],
  )

  const handleEffortKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault()
      searchInputRef.current?.focus()
      return
    }
    if (event.key === "Escape") {
      event.preventDefault()
      setOpen(false)
      return
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    const rows = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-effort-level]:not(:disabled)"),
    )
    const idx = rows.findIndex((row) => row === document.activeElement)
    const next =
      rows[Math.min(rows.length - 1, Math.max(0, idx + (event.key === "ArrowDown" ? 1 : -1)))]
    if (!next) return
    event.preventDefault()
    next.focus()
    next.scrollIntoView({ block: "nearest" })
  }, [])

  const thinkingLevels = selectedModel?.thinkingLevels ?? []

  // Effective level for the radiogroup: the configured level when this
  // model supports it, else "off" when supported, else the first supported
  // level. This guarantees exactly one checked radio (and exactly one
  // tabIndex=0 stop), so the group is always keyboard-reachable even when
  // the stored effort is unsupported by the selected model.
  const effectiveThinkingLevel = thinkingLevels.includes(activeThinking)
    ? activeThinking
    : thinkingLevels.includes("off")
      ? "off"
      : thinkingLevels[0]

  if (!isModelsLoading && !isModelsError && models.length === 0) {
    return (
      <button
        type="button"
        data-composer-model-picker=""
        onClick={() => useWorkspaceStore.getState().openSettings("models")}
        className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border-0 bg-transparent px-2 text-footnote text-secondary transition-colors duration-fast hover:bg-fill-ghost-hover hover:text-primary"
      >
        <span>Connect a model</span>
      </button>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        type="button"
        data-composer-model-picker=""
        aria-label={effortLabel ? `${modelLabel}, ${effortLabel}` : modelLabel}
        className="inline-flex h-7 min-w-0 max-w-full cursor-pointer items-center gap-1.5 overflow-hidden rounded-lg border-0 bg-transparent px-2 text-footnote transition-colors duration-fast hover:bg-fill-ghost-hover focus-visible:shadow-focus focus-visible:outline-none aria-expanded:bg-fill-ghost-hover"
      >
        {selectedModel ? (
          <ProviderGlyph provider={selectedModel.provider} className="size-3.5 shrink-0 text-secondary" />
        ) : null}
        <span className="min-w-0 max-w-48 truncate text-primary">{modelLabel}</span>
        {effortLabel ? <span className="shrink-0 whitespace-nowrap text-secondary">{effortLabel}</span> : null}
      </PopoverTrigger>

      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        padding="none"
        className="overflow-hidden border border-line bg-surface-popover! p-0 shadow-lg"
      >
        {/* 1:1 T3 Code 3-pane docked picker: Provider sidebar | Search + Models | Effort column */}
        <div className="flex h-86.5 min-h-0 max-sm:h-auto max-sm:max-h-[70dvh] max-sm:flex-col">
          {/* Pane 1: Provider sidebar */}
          <div
            data-model-picker-sidebar="true"
            role="toolbar"
            aria-label="Providers"
            aria-orientation="vertical"
            onKeyDown={handleSidebarKeyDown}
            className="w-11 shrink-0 overflow-hidden bg-surface-0/40 max-sm:w-full"
          >
            <div className="h-full overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              <div
                ref={sidebarRef}
                className="relative flex min-h-full flex-col gap-1 p-1 max-sm:flex-row max-sm:overflow-x-auto"
              >
                {indicatorTop !== null ? (
                  <div
                    data-model-picker-selected-indicator="true"
                    className="pointer-events-none absolute top-0 right-1 z-10 h-5 w-0.75 rounded-full bg-fill-accent transition-transform duration-200 ease-out max-sm:hidden"
                    style={{ transform: `translate3d(0, ${indicatorTop}px, 0)` }}
                  />
                ) : null}

                <div className="relative w-full max-sm:w-9" data-model-picker-provider="favorites">
                  <button
                    type="button"
                    aria-label="Favorites"
                    title="Favorites"
                    aria-pressed={selectedTab === "favorites"}
                    onClick={() => setSelectedTab("favorites")}
                    className={cn(
                      "relative isolate flex aspect-square w-full cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-secondary transition-colors hover:bg-fill-ghost-hover hover:text-primary focus-visible:bg-fill-ghost-hover focus-visible:outline-none",
                      selectedTab === "favorites" && "text-primary",
                    )}
                  >
                    <AppIcon icon={StarIcon} className="size-4.5 shrink-0 fill-current" aria-hidden="true" />
                  </button>
                </div>

                <div className="border-b border-hairline max-sm:border-r max-sm:border-b-0" aria-hidden="true" />

                {providers.map((provider) => {
                  const isSelected = selectedTab === provider.id
                  return (
                    <div
                      key={provider.id}
                      className="relative w-full max-sm:w-9"
                      data-model-picker-provider={provider.id}
                    >
                      <button
                        type="button"
                        aria-label={provider.label}
                        title={provider.label}
                        aria-pressed={isSelected}
                        onClick={() => setSelectedTab(provider.id)}
                        className={cn(
                          "relative isolate flex aspect-square w-full cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-secondary transition-colors hover:bg-fill-ghost-hover hover:text-primary focus-visible:bg-fill-ghost-hover focus-visible:outline-none",
                          isSelected && "text-primary",
                        )}
                      >
                        <ProviderGlyph provider={provider.id} className="size-4.5" />
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          </div>

          {/* Pane 2: Search + Model list */}
          <div
            data-model-picker-content="true"
            className="flex min-h-0 w-64 flex-1 flex-col overflow-hidden border-l border-hairline bg-surface-1/40 sm:w-72 max-sm:w-full max-sm:border-t max-sm:border-l-0"
          >
            <div className="flex h-10 shrink-0 items-center gap-2 border-b border-hairline px-3">
              <AppIcon icon={Search01Icon} className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                placeholder="Search models..."
                aria-label="Search models"
                role="combobox"
                aria-expanded={open}
                aria-haspopup="listbox"
                aria-controls="model-picker-listbox"
                aria-autocomplete="list"
                aria-activedescendant={
                  visibleModels[highlightedIndex]
                    ? `model-picker-option-${highlightedIndex}`
                    : undefined
                }
                className="w-full min-w-0 bg-transparent text-base pointer-fine:text-body text-primary outline-none placeholder:text-muted"
              />
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-2 py-1.5">
              {isModelsLoading ? (
                <div className="px-2 py-8 text-center text-caption text-muted">
                  Loading models…
                </div>
              ) : isModelsError ? (
                <div className="flex flex-col items-center gap-2 px-2 py-8 text-center">
                  <span className="text-caption text-muted">
                    Couldn’t load models.
                  </span>
                  <button
                    type="button"
                    onClick={() => void refetchModels()}
                    className="cursor-pointer rounded-sm bg-transparent px-2 py-1 text-caption text-primary outline-none transition-colors hover:bg-fill-ghost-hover focus-visible:bg-fill-ghost-hover"
                  >
                    Retry
                  </button>
                </div>
              ) : visibleModels.length === 0 ? (
                <div className="px-2 py-8 text-center text-caption text-muted">
                  {selectedTab === "favorites" && !isSearching
                    ? "No favorites yet"
                    : "No models found"}
                </div>
              ) : (
                <div
                  id="model-picker-listbox"
                  role="listbox"
                  aria-label="Models"
                  className="flex flex-col gap-0.5"
                >
                  {visibleModels.map((model, index) => {
                    const spec = modelSpecOf(model)
                    const isSelected = Boolean(selectedModel && modelSpecOf(selectedModel) === spec)
                    const isHighlighted = index === highlightedIndex
                    const isFavorite = favorites.has(spec)
                    const favoriteStarOnHover = selectedTab === "favorites" && !isSearching

                    return (
                      <div
                        key={spec}
                        id={`model-picker-option-${index}`}
                        ref={(el) => {
                          itemRefs.current[index] = el
                        }}
                        role="option"
                        aria-selected={isSelected}
                        data-highlighted={isHighlighted ? "" : undefined}
                        onMouseEnter={() => setHighlightedIndex(index)}
                        onClick={() => handleSelectModel(model)}
                        className={cn(
                          "group relative flex h-8 w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-left transition-colors",
                          isHighlighted
                            ? "bg-fill-ghost-hover text-primary"
                            : "text-primary hover:bg-fill-ghost-hover",
                        )}
                      >
                        <ProviderGlyph
                          provider={model.provider}
                          className="size-4 text-secondary"
                        />
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="min-w-0 truncate text-body font-normal text-primary">
                            {model.name}
                          </span>
                          {isSelected ? (
                            <AppIcon icon={Tick02Icon} className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                          ) : null}
                        </div>
                        <button
                          type="button"
                          tabIndex={isHighlighted ? 0 : -1}
                          aria-label={
                            isFavorite ? "Remove from favorites" : "Add to favorites"
                          }
                          title={isFavorite ? "Remove from favorites" : "Add to favorites"}
                          onClick={(event) => {
                            event.stopPropagation()
                            handleToggleFavorite(spec)
                          }}
                          className={cn(
                            "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-muted transition-opacity hover:bg-fill-ghost-selected hover:text-primary focus-visible:opacity-100 focus-visible:outline-none",
                            isFavorite && !favoriteStarOnHover
                              ? "opacity-100"
                              : "opacity-0 group-hover:opacity-100 group-data-[highlighted]:opacity-100 pointer-coarse:opacity-100",
                          )}
                        >
                          <AppIcon icon={StarIcon}
                            className={cn(
                              "size-3.5",
                              isFavorite && "fill-current text-warning",
                            )}
                            aria-hidden="true"
                          />
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Pane 3: Docked Effort column (no permissions footer) */}
          <div
            ref={effortColRef}
            data-model-picker-effort="true"
            onKeyDown={handleEffortKeyDown}
            className="flex min-h-0 w-48 shrink-0 flex-col border-l border-hairline bg-surface-1/40 max-sm:h-52 max-sm:w-full max-sm:border-t max-sm:border-l-0"
          >
            <div className="flex h-10 shrink-0 items-center gap-2 border-b border-hairline px-3">
              <span className="text-body text-secondary">Effort</span>
              <span className="ms-auto min-w-0 truncate text-caption text-secondary">
                {modelLabel}
              </span>
            </div>

            <div
              role="radiogroup"
              aria-label="Reasoning effort"
              className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain px-2 py-2"
            >
              {thinkingLevels.length === 0 ? (
                <div className="flex h-8 items-center px-2 text-caption text-muted">
                  No effort options
                </div>
              ) : (
                thinkingLevels.map((level) => {
                  const isActive = effectiveThinkingLevel === level
                  return (
                    <button
                      key={level}
                      type="button"
                      role="radio"
                      aria-checked={isActive}
                      data-effort-level=""
                      tabIndex={isActive ? 0 : -1}
                      onClick={() => handleSelectThinking(level)}
                      className="flex h-8 w-full shrink-0 cursor-pointer items-center gap-2 rounded-sm border-0 bg-transparent px-2 text-left text-body text-primary outline-none transition-colors hover:bg-fill-ghost-hover focus-visible:bg-fill-ghost-hover"
                    >
                      <span className="min-w-0 flex-1 truncate">{formatEffortLabel(level)}</span>
                      {isActive ? (
                        <AppIcon icon={Tick02Icon} className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                      ) : null}
                    </button>
                  )
                })
              )}
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
})
